'use strict';
// The stand-in MCP server, used while Docker or the image is not ready.
//
// Claude Desktop does not re-read the tool list during a chat, so the stand-in lists the real tools, resources and
// prompts (captured from the image when the bundle was built) plus `graphviz_status`. Calls explain what is wrong.
// Meanwhile it keeps checking Docker and downloads the image. Once ready it starts the container, repeats the
// client's `initialize` to it, and relays every later message.

const { startContainer } = require('./container');
const { encode, lineSplitter, parse } = require('./jsonrpc');

// The protocol versions with an `initialize` handshake that the server accepts, newest last.
const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const STATUS_TOOL = 'graphviz_status';
const HANDOVER_ID = 'graphviz-mcp-launcher-initialize';
const NOT_READY = -32000;

const STATUS_DEFINITION = {
  name: STATUS_TOOL,
  title: 'Graphviz status',
  description: 'Report whether Graphviz is ready to use and, if it is not, what the user needs to do.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/** What to tell the user, for one state of Docker. */
function describe(status, platform) {
  const desktop = platform !== 'linux';
  const advice = {
    checking: 'Checking Docker. Try again in a few seconds.',
    docker_missing:
      `Docker was not found. Install ${desktop ? 'Docker Desktop' : 'Docker Engine or Docker Desktop'}. ` +
      'If it is installed, set "Docker program" in the extension settings to its full path, then turn the ' +
      'extension off and on.',
    daemon_down: desktop
      ? 'Docker is not running. Start Docker Desktop (or your Docker-compatible app).'
      : 'Docker is not running. Start it, for example with `sudo systemctl start docker`, or start Docker Desktop.',
    permission_denied:
      'This user may not use Docker. Give the user access (on Linux, membership of the `docker` group, which is ' +
      'equivalent to root access), then log in again.',
    windows_containers: 'Docker is set to Windows containers. Switch Docker Desktop to Linux containers.',
    image_absent: 'The Graphviz image is being downloaded. This is only needed the first time and after an update.',
    starting: 'Graphviz is starting. Try again in a few seconds.',
    ready: 'Graphviz is starting. Try again in a few seconds.',
    failed: 'The Graphviz container could not be started. It will be tried again.',
  };
  const lines = [`Graphviz is not ready yet. ${advice[status.state]}`];
  if (status.progress?.total) {
    lines.push(`Downloaded ${status.progress.done} of ${status.progress.total} layers seen so far.`);
  }
  if (status.detail) {
    lines.push(`Docker said: ${status.detail}`);
  }
  lines.push(`Image: ${status.image}`, 'Nothing needs to be reinstalled: call the tool again once this is resolved.');
  return lines.join('\n');
}

/**
 * @returns {{done: Promise<number>, stop: () => void}} `done` resolves to the exit code; `stop` ends at once.
 */
function standIn(ctx) {
  const { stdout, log, platform, image, version, check, pull, buildInfo, containerOptions, retryMs } = ctx;
  const { handoverTimeoutMs, stopping } = ctx;
  const catalog = {
    tools: [], resources: [], resourceTemplates: [], prompts: [], instructions: '',
    capabilities: { tools: {}, resources: {}, prompts: {} },
    ...buildInfo,
  }; // prettier-ignore

  let status = { ...ctx.status, image };
  let phase = 'waiting'; // 'waiting' -> 'handover' -> 'relay'; a failed handover goes back to 'waiting'
  let initializeParams; // the client's, repeated to the container
  let initialized = false;
  let container = null;
  let queue = [];
  let delay = retryMs.min;
  let timer;
  let checking = false;
  let finished = false;
  let pullError = ''; // from the last attempt, shown while the next one runs
  let closing = false; // the client closed its end
  let resolveDone;
  const done = new Promise((resolve) => (resolveDone = resolve));

  const send = (message) => stdout.write(encode(message));
  const reply = (id, result) => send({ id, result });
  const fail = (id, code, message) => send({ id, error: { code, message } });
  const text = (value, isError) => ({ content: [{ type: 'text', text: value }], isError });
  const isStatusCall = (m) => m?.method === 'tools/call' && m.params?.name === STATUS_TOOL && m.id !== undefined;

  function finish(code) {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    stopping.abort();
    resolveDone(code);
  }

  function answer(message) {
    const { id, method, params } = message;
    if (method === 'notifications/initialized') {
      initialized = true;
      maybeHandOver();
      return;
    }
    // other notifications, and replies we never asked for
    if (id === undefined || method === undefined) {
      return;
    }
    switch (method) {
      case 'initialize': {
        initializeParams = params;
        const asked = params?.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS.at(-1),
          capabilities: catalog.capabilities,
          serverInfo: catalog.serverInfo ?? { name: 'graphviz-mcp', version },
          instructions:
            `${catalog.instructions}\n\nIf a call reports that Graphviz is not ready, tell the user what it says ` +
            `to do; \`${STATUS_TOOL}\` reports progress.`.trimStart(),
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: [...catalog.tools, STATUS_DEFINITION] });
      case 'resources/list':
        return reply(id, { resources: catalog.resources });
      case 'resources/templates/list':
        return reply(id, { resourceTemplates: catalog.resourceTemplates });
      case 'prompts/list':
        return reply(id, { prompts: catalog.prompts });
      case 'tools/call':
        retryNow();
        return reply(id, text(describe(status, platform), params?.name !== STATUS_TOOL));
      case 'resources/read':
      case 'prompts/get':
        retryNow();
        return fail(id, NOT_READY, describe(status, platform));
      default:
        // Includes `server/discover`: the client then falls back to `initialize`.
        return fail(id, -32601, 'Method not found');
    }
  }

  function fromClient(line) {
    const message = parse(line);
    if (phase === 'relay') {
      if (isStatusCall(message)) {
        reply(message.id, text('Graphviz is ready.', false));
      } else {
        container.child.stdin.write(line);
      }
      return;
    }
    if (message === undefined) {
      if (line.toString().trim() !== '') {
        fail(null, -32700, 'Parse error');
      }
      return;
    }
    if (Array.isArray(message) || typeof message !== 'object' || message === null) {
      return void fail(null, -32600, 'Invalid request');
    }
    if (phase === 'handover' && message.method !== 'ping') {
      queue.push(line);
    } else {
      answer(message);
    }
  }

  function maybeHandOver() {
    if (finished || phase !== 'waiting' || status.state !== 'ready' || !initialized || !initializeParams) {
      return;
    }
    phase = 'handover';
    status = { state: 'starting', detail: '', image };
    clearTimeout(timer);
    const current = startContainer(containerOptions());
    container = current;
    const timeout = setTimeout(current.remove, handoverTimeoutMs);
    current.child.stdout.on(
      'data',
      lineSplitter((line) => {
        if (phase === 'relay') {
          return void stdout.write(line);
        }
        const message = parse(line);
        if (message?.id !== HANDOVER_ID) {
          return void stdout.write(line);
        }
        clearTimeout(timeout);
        if (message.error) {
          log.error('the server refused to initialize', { detail: message.error.message });
          return current.remove();
        }
        current.child.stdin.write(encode({ method: 'notifications/initialized' }));
        phase = 'relay';
        log.info('handed over to the container');
        const waiting = queue;
        queue = [];
        waiting.forEach(fromClient);
      }),
    );
    current.child.stdin.write(encode({ id: HANDOVER_ID, method: 'initialize', params: initializeParams }));
    current.closed.then(({ code, removed }) => {
      clearTimeout(timeout);
      if (finished || closing) {
        return;
      }
      if (phase === 'relay') {
        return finish(removed ? 0 : code);
      }
      if (code === 2 && !removed) {
        return finish(2);
      }
      log.error('the container did not start', { code });
      phase = 'waiting';
      container = null;
      status = { state: 'failed', detail: `docker exited with code ${code}`, image };
      const waiting = queue;
      queue = [];
      waiting.forEach(fromClient);
      schedule();
    });
  }

  function schedule() {
    clearTimeout(timer);
    if (finished) {
      return;
    }
    timer = setTimeout(refresh, delay);
    delay = Math.min(delay * 2, retryMs.max);
  }

  /** Someone is waiting: check again now rather than after the back-off. */
  function retryNow() {
    delay = retryMs.min;
    if (!checking && phase === 'waiting') {
      refresh();
    }
  }

  /** Look at Docker again, download the image if that is all that is missing, and hand over when ready. */
  async function refresh() {
    if (finished || checking || phase !== 'waiting') {
      return;
    }
    checking = true;
    clearTimeout(timer);
    try {
      let next = await check();
      if (finished) {
        return;
      }
      if (next.state === 'image_absent') {
        status = { state: 'image_absent', detail: pullError, image };
        log.info('downloading the image', { image });
        const result = await pull((progress) => (status = { ...status, progress }));
        if (finished) {
          return;
        }
        pullError = result.ok ? '' : result.detail;
        if (result.ok) {
          next = await check();
        } else {
          log.warn('the download failed', { detail: result.detail });
          next = { state: 'image_absent', detail: result.detail };
        }
        if (finished) {
          return;
        }
      }
      if (next.state !== status.state) {
        log.info('Docker status', { state: next.state, detail: next.detail });
      }
      status = { ...next, image };
    } catch (error) {
      checking = false;
      log.error(error.message);
      return finish(error.exitCode ?? 1);
    }
    checking = false;
    if (status.state === 'ready') {
      maybeHandOver();
    }
    if (phase === 'waiting') {
      schedule();
    }
  }

  const consume = lineSplitter(fromClient);

  return {
    done,
    /** Feed bytes from the client. */
    write: consume,
    start: refresh,
    /** The client closed its end. */
    end() {
      closing = true;
      if (!container) {
        return finish(0);
      }
      // A server that was relaying keeps its exit code. One still starting was abandoned by the client, so however
      // it ends is not a failure.
      const relaying = phase === 'relay';
      container.end();
      container.closed.then(({ code, removed }) => finish(relaying && !removed ? code : 0));
    },
    /** A signal, or nobody left to write to. */
    stop() {
      container?.remove();
      finish(0);
    },
  };
}

module.exports = { PROTOCOL_VERSIONS, STATUS_TOOL, describe, standIn };
