'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { lineSplitter } = require('../launcher/jsonrpc');
const { describe } = require('../launcher/standin');
const { launch, until } = require('./harness');

const buildInfo = {
  repository: 'repo',
  version: '1.0.0',
  digest: null,
  serverInfo: { name: 'graphviz-mcp', title: 'Graphviz', version: '1.0.0' },
  instructions: 'Draw graphs.',
  capabilities: { tools: {}, resources: {}, prompts: {} },
  tools: [{ name: 'dot', inputSchema: { type: 'object' } }],
  resources: [{ uri: 'graphviz://capabilities', name: 'capabilities' }],
  resourceTemplates: [],
  prompts: [{ name: 'fix_dot' }],
};

const fast = { probeMs: 2000, retry: { min: 20, max: 40 } };
const start = (env, extra = {}) => launch(env, { buildInfo, timing: fast, ...extra });
const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } };
const text = (reply) => reply.result.content[0].text;
const DOWN = { FAKE_DAEMON_ERROR: 'Cannot connect to the Docker daemon', FAKE_MCP: '1' };

async function connect(p) {
  const reply = await p.request('initialize', init, 1);
  p.notify('notifications/initialized');
  return reply;
}

async function stop(p) {
  p.stdin.end();
  assert.equal(await p.done, 0);
}

test('lines are reassembled from any chunking, with multi-byte characters intact', () => {
  const bytes = Buffer.from('{"a":"✓é"}\n{"b":2}\n\npartial');
  for (let size = 1; size <= bytes.length; size++) {
    const lines = [];
    const consume = lineSplitter((l) => lines.push(l.toString()));
    for (let i = 0; i < bytes.length; i += size) {
      consume(bytes.subarray(i, i + size));
    }
    assert.deepEqual(lines, ['{"a":"✓é"}\n', '{"b":2}\n', '\n']);
  }
});

test('while Docker is down it lists the real tools, resources and prompts, and calls explain why', async () => {
  const p = start(DOWN);
  assert.equal((await p.request('server/discover', {})).error.code, -32601);
  const hello = (await connect(p)).result;
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.deepEqual(hello.serverInfo, buildInfo.serverInfo);
  assert.deepEqual(hello.capabilities, buildInfo.capabilities);
  assert.match(hello.instructions, /^Draw graphs\.\n\n.*graphviz_status/s);

  assert.deepEqual((await p.request('ping')).result, {});
  assert.deepEqual((await p.request('tools/list')).result.tools.map((t) => t.name), ['dot', 'graphviz_status']);
  assert.deepEqual((await p.request('resources/list')).result.resources, buildInfo.resources);
  assert.deepEqual((await p.request('resources/templates/list')).result.resourceTemplates, []);
  assert.deepEqual((await p.request('prompts/list')).result.prompts, buildInfo.prompts);

  const call = await p.request('tools/call', { name: 'dot', arguments: {} });
  assert.equal(call.result.isError, true);
  assert.match(text(call), /Docker is not running.*sudo systemctl.*Cannot connect.*repo:1\.0\.0/s);
  assert.equal((await p.request('tools/call', { name: 'graphviz_status' })).result.isError, false);
  assert.match((await p.request('prompts/get', { name: 'fix_dot' })).error.message, /not ready/);
  assert.match((await p.request('resources/read', { uri: 'x' })).error.message, /not ready/);
  assert.equal((await p.request('nonsense')).error.code, -32601);
  await stop(p);
  assert.ok(!p.ran('run'));
});

test('an unknown protocol version is answered with the newest', async () => {
  const p = start(DOWN);
  const reply = await p.request('initialize', { ...init, protocolVersion: '2099-01-01' });
  assert.equal(reply.result.protocolVersion, '2025-11-25');
  await stop(p);
});

test('malformed input is rejected without ending the session', async () => {
  const p = start(DOWN);
  p.stdin.write('nope\n[1]\n\n');
  await until(() => p.messages().length === 2);
  assert.deepEqual(p.messages().map((m) => m.error.code), [-32700, -32600]);
  await stop(p);
});

test('once Docker is up it hands over: initialize is repeated, then calls reach the container', async () => {
  const p = start(DOWN);
  await connect(p);
  p.mark('daemon-up');
  await until(() => /handed over/.test(p.errors()));
  assert.match(p.errors(), /notification notifications\/initialized/);

  const call = await p.request('tools/call', { name: 'dot', arguments: {} });
  assert.equal(call.result.from, 'container');
  const status = await p.request('tools/call', { name: 'graphviz_status' });
  assert.equal(text(status), 'Graphviz is ready.');
  // The container's reply to the repeated initialize is not shown to the client.
  assert.equal(p.messages().filter((m) => m.id === 1).length, 1);
  assert.ok(!p.messages().some((m) => String(m.id).startsWith('graphviz-mcp-launcher')));
  await stop(p);
});

test('requests made during the handover are delivered after it, in order', async () => {
  const p = start(DOWN);
  await connect(p);
  p.mark('daemon-up');
  await until(() => /starting the container/.test(p.errors()));
  const replies = await Promise.all([p.request('tools/call', { name: 'dot' }, 7), p.request('prompts/list', {}, 8)]);
  assert.deepEqual(replies.map((r) => r.result.from), ['container', 'container']);
  const order = p.messages().map((m) => m.id).filter((id) => id === 7 || id === 8);
  assert.deepEqual(order, [7, 8]);
  await stop(p);
});

test('no container is started before the client has finished initializing', async () => {
  const p = start({ FAKE_IMAGE_ABSENT: '1', FAKE_MCP: '1' });
  await p.request('initialize', init, 1);
  await until(() => p.calls().filter((c) => c[0] === 'version').length >= 3);
  assert.ok(!p.ran('run'));
  p.notify('notifications/initialized');
  await until(() => /handed over/.test(p.errors()));
  await stop(p);
});

test('a missing image is downloaded once, then used', async () => {
  const p = start({ FAKE_IMAGE_ABSENT: '1', FAKE_MCP: '1' });
  await connect(p);
  await until(() => /handed over/.test(p.errors()));
  assert.deepEqual(p.calls().filter((c) => c[0] === 'pull'), [['pull', 'repo:1.0.0']]);
  await stop(p);
});

test('download progress and failures are reported', async () => {
  const hanging = start({ FAKE_IMAGE_ABSENT: '1', FAKE_PULL: 'hang' });
  await connect(hanging);
  await until(() => hanging.ran('pull'));
  await new Promise((r) => setTimeout(r, 50));
  assert.match(text(await hanging.request('tools/call', { name: 'graphviz_status' })), /Downloaded 1 of 2 layers/);
  await stop(hanging); // stops the download too

  const failing = start({ FAKE_IMAGE_ABSENT: '1', FAKE_PULL: 'fail' });
  await connect(failing);
  await until(() => failing.calls().filter((c) => c[0] === 'pull').length >= 2);
  assert.match(text(await failing.request('tools/call', { name: 'dot' })), /no route to registry/);
  await stop(failing);
});

test('a container that fails to start is reported and retried', async () => {
  const p = start({ ...DOWN, FAKE_RUN_EXIT: '125' });
  await connect(p);
  p.mark('daemon-up');
  await until(() => p.calls().filter((c) => c[0] === 'run').length >= 2);
  assert.equal((await p.request('ping')).error, undefined);
  await stop(p);
});

test('input ending while the container is starting is a clean exit, however docker reports it', async () => {
  const p = start({ FAKE_DAEMON_ERROR: 'down', FAKE_SILENT: '1', FAKE_EOF_EXIT: '125' });
  await connect(p);
  p.mark('daemon-up');
  await until(() => p.ran('run'));
  await stop(p);
});

test('a rejected setting found at handover is fatal', async () => {
  const p = start({ ...DOWN, FAKE_RUN_EXIT: '2' });
  await connect(p);
  p.mark('daemon-up');
  assert.equal(await p.done, 2);
});

test('a container that never answers is removed', async () => {
  const p = start(
    { FAKE_DAEMON_ERROR: 'down', FAKE_IGNORE_EOF: '1', FAKE_SILENT: '1' },
    { timing: { ...fast, handoverMs: 150 } },
  );
  await connect(p);
  p.mark('daemon-up');
  await until(() => p.calls().some((c) => c[0] === 'rm'));
  p.signals.emit('SIGTERM');
  assert.equal(await p.done, 0);
});

for (const [name, finishIt] of [
  ['end of input', (p) => p.stdin.end()],
  ['a signal', (p) => p.signals.emit('SIGTERM')],
]) {
  test(`${name} after the handover ends cleanly`, async () => {
    const p = start(DOWN);
    await connect(p);
    p.mark('daemon-up');
    await until(() => /handed over/.test(p.errors()));
    finishIt(p);
    assert.equal(await p.done, 0);
  });
}

for (const [state, env, extra, expected] of [
  ['docker_missing', {}, { isFile: () => false }, /Docker was not found/],
  ['daemon_down', { FAKE_HANG: 'version' }, { timing: { ...fast, probeMs: 200 } }, /not running/],
  ['permission_denied', { FAKE_DAEMON_ERROR: 'permission denied while trying to connect' }, {}, /may not use Docker/],
  ['windows_containers', { FAKE_SERVER_OS: 'windows' }, {}, /Linux containers/],
]) {
  test(`not ready: ${state}`, async () => {
    const p = start(env, extra);
    await connect(p);
    assert.match(text(await p.request('tools/call', { name: 'graphviz_status' })), expected);
    await stop(p);
    assert.ok(!p.ran('run'));
  });
}

test('every state has advice on every platform', () => {
  const states = [
    'checking', 'docker_missing', 'daemon_down', 'permission_denied', 'windows_containers', 'image_absent',
    'ready', 'starting', 'failed',
  ]; // prettier-ignore
  for (const state of states) {
    for (const platform of ['darwin', 'win32', 'linux']) {
      assert.doesNotMatch(describe({ state, detail: '', image: 'i' }, platform), /undefined/);
    }
  }
});

test('a request sent before the input ends is still answered', async () => {
  const p = start(DOWN);
  p.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init })}\n`);
  assert.equal(await p.done, 0);
  assert.equal(p.messages()[0].id, 1);
});
