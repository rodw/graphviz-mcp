'use strict';
// One running server container and how it is stopped.

const docker = require('./docker');

/**
 * @returns {{child, end: () => void, remove: () => void, closed: Promise<{code: number, removed: boolean}>}}
 *   `end` closes the server's input so that it can exit by itself, removing the container if it has not done so
 *   within `graceMs`. `remove` removes it at once. `removed` says whether we had to.
 */
function startContainer({ spawn, cli, env, image, version, settingsArgs, log, stderr, graceMs }) {
  const name = docker.containerName();
  log.info('starting the container', { image, container: name });
  const args = docker.runArgs({ name, version, settingsArgs, image });
  const child = spawn(cli, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  let timer;
  let removed = false;
  let exited = false;
  const remove = () => {
    if (removed || exited) {
      return;
    }
    removed = true;
    log.warn('removing the container', { container: name });
    docker.forceRemove({ spawn, docker: cli, env, name });
    child.kill();
  };
  const end = () => {
    child.stdin.end();
    if (!exited) {
      timer ??= setTimeout(remove, graceMs);
    }
  };
  const closed = new Promise((resolve) => {
    const done = (code) => {
      exited = true;
      clearTimeout(timer);
      resolve({ code, removed });
    };
    child.on('error', (error) => {
      log.error('could not run docker', { detail: error.message });
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
  child.stdin.on('error', () => {}); // the container exited while we were writing; 'close' reports it
  child.stderr.pipe(stderr, { end: false });
  return { child, end, remove, closed };
}

module.exports = { startContainer };
