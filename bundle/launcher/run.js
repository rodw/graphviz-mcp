'use strict';
// Startup decision. When Docker and the image are ready (the fast path), run the container and pass bytes through
// untouched in both directions; otherwise answer with the stand-in until they are.

const { buildConfig, ConfigError } = require('./config');
const { startContainer } = require('./container');
const docker = require('./docker');
const { createLogger } = require('./log');
const { standIn } = require('./standin');

const CONFIG_EXIT = 2; // the server uses the same code for a bad setting
const DEFAULT_TIMING = {
  probeMs: 8000, // the checks before the first reply
  recheckMs: 30_000, // the checks made by the stand-in, which keeps answering meanwhile
  graceMs: 2000, // from the end of input to removing a container that has not exited
  handoverMs: 30_000,
  retry: { min: 5000, max: 30_000 },
};
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function imageReference(buildInfo, override) {
  if (override !== undefined) {
    return override;
  }
  if (!buildInfo) {
    throw new ConfigError('no build-info.json (running from source): set GVMCP_BUNDLE_IMAGE to the image to run');
  }
  const { repository, digest, version } = buildInfo;
  return digest ? `${repository}@${digest}` : `${repository}:${version}`;
}

/** Relay between the client and a container until one of them ends. */
function fastPath({ container, stdin, stdout, early, inputEnded, hooks }) {
  const { child } = container;
  child.stdout.pipe(stdout, { end: false });
  for (const chunk of early) {
    child.stdin.write(chunk);
  }
  hooks.onStop = container.remove;
  if (inputEnded) {
    container.end();
  } else {
    hooks.onInputEnd = container.end;
    stdin.pipe(child.stdin, { end: false });
  }
  // Having removed the container ourselves is a success, however the CLI reports it. A server that exits on its own
  // keeps its exit code, so that a rejected setting (2) stays visible.
  return container.closed.then(({ code, removed }) => (removed ? 0 : code));
}

/**
 * @param {object} deps `env`, `platform`, `stdin`, `stdout`, `stderr`, `signals` (an emitter of process signals),
 *   `spawn`, `isFile`, `buildInfo`; optionally `timing` to override parts of DEFAULT_TIMING.
 * @returns {Promise<number>} the exit code
 */
async function run(deps) {
  const { env, platform, stdin, stdout, stderr, signals, spawn, isFile, buildInfo } = deps;
  const timing = { ...DEFAULT_TIMING, ...deps.timing };
  const log = createLogger(stderr);
  const stopping = new AbortController();

  // Read from the start so that nothing is lost, and an early end of input is noticed, while Docker is probed.
  const early = [];
  let inputEnded = false;
  const hooks = { onStop: () => {}, onInputEnd: () => {} };
  const buffer = (chunk) => early.push(chunk);
  stdin.on('data', buffer);
  stdin.once('end', () => {
    inputEnded = true;
    hooks.onInputEnd();
  });

  const stop = () => {
    stopping.abort();
    hooks.onStop();
  };
  for (const s of SIGNALS) {
    signals.on(s, stop);
  }
  stdout.on('error', stop); // EPIPE: the client has gone

  try {
    const config = buildConfig(env, { isFile });
    for (const name of config.dropped) {
      log.warn('setting ignored: it does not apply to this extension', { name });
    }
    const image = imageReference(buildInfo, config.image);
    if (config.image !== undefined) {
      log.warn('using the image from GVMCP_BUNDLE_IMAGE', { image });
    }
    const version = buildInfo?.version ?? 'dev';

    // Looked up on every check: Docker may be installed while we wait.
    let cli = null;
    let childEnv = env;
    const check = async (deadlineMs) => {
      cli = docker.findDocker({ env, platform, isFile, configured: config.dockerPath });
      if (cli === null) {
        return { state: 'docker_missing', detail: 'no docker program on PATH' };
      }
      childEnv = docker.dockerEnv(env, platform, cli);
      return docker.probe({ spawn, docker: cli, env: childEnv, image, deadlineMs, signal: stopping.signal });
    };
    const containerOptions = () => ({
      spawn, cli, env: childEnv, image, version, settingsArgs: config.runArgs, log, stderr, graceMs: timing.graceMs,
    }); // prettier-ignore

    const status = await check(timing.probeMs);
    if (stopping.signal.aborted || (inputEnded && early.length === 0)) {
      return 0;
    }
    stdin.off('data', buffer);

    if (status.state === 'ready') {
      const container = startContainer(containerOptions());
      return await fastPath({ container, stdin, stdout, early, inputEnded, hooks });
    }

    log.warn('Graphviz is not ready; answering in its place', { state: status.state, detail: status.detail, image });
    const server = standIn({
      stdout, log, platform, image, version, status, buildInfo, containerOptions, stopping,
      check: () => check(timing.recheckMs),
      pull: (onProgress) =>
        docker.pull({ spawn, docker: cli, env: childEnv, image, signal: stopping.signal, onProgress }),
      retryMs: timing.retry,
      handoverTimeoutMs: timing.handoverMs,
    }); // prettier-ignore
    hooks.onStop = server.stop;
    for (const chunk of early) {
      server.write(chunk);
    }
    if (inputEnded) {
      server.end();
    } else {
      hooks.onInputEnd = server.end;
      stdin.on('data', server.write);
      server.start();
    }
    return await server.done;
  } catch (error) {
    if (!(error instanceof ConfigError)) {
      throw error;
    }
    log.error(error.message);
    return CONFIG_EXIT;
  } finally {
    for (const s of SIGNALS) {
      signals.off(s, stop);
    }
    stdout.off('error', stop);
  }
}

module.exports = { CONFIG_EXIT, imageReference, run };
