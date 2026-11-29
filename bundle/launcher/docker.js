'use strict';
// Finding and driving the Docker CLI. Always an absolute executable and an argv array, never a shell.

const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { ConfigError } = require('./config');
const HARDENING = require('./hardening.json');

const LABEL = 'io.github.rodw.graphviz-mcp.launcher';

const pathApi = (platform) => (platform === 'win32' ? path.win32 : path.posix);

/** The name of the PATH variable in `env`; Windows usually spells it "Path". */
function pathKey(env, platform) {
  if (platform !== 'win32') {
    return 'PATH';
  }
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path';
}

/** The configured CLI, else the first `docker` in an absolute PATH entry, else null. */
function findDocker({ env, platform, isFile, configured }) {
  const p = pathApi(platform);
  if (configured !== undefined) {
    if (!p.isAbsolute(configured) || !isFile(configured)) {
      throw new ConfigError(`GVMCP_DOCKER_PATH must be the full path of the docker program, got ${configured}`);
    }
    if (platform === 'win32' && !configured.toLowerCase().endsWith('.exe')) {
      throw new ConfigError(`GVMCP_DOCKER_PATH must name an .exe file, got ${configured}`);
    }
    return configured;
  }
  const name = platform === 'win32' ? 'docker.exe' : 'docker';
  for (const dir of (env[pathKey(env, platform)] ?? '').split(p.delimiter)) {
    if (!p.isAbsolute(dir)) {
      continue;
    }
    const candidate = p.join(dir, name);
    if (isFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** The environment for the CLI: ours, with a home directory and with docker's directory on PATH. */
function dockerEnv(env, platform, docker, homedir = os.homedir) {
  const p = pathApi(platform);
  const out = { ...env };
  const home = platform === 'win32' ? 'USERPROFILE' : 'HOME';
  if (!out[home]) {
    out[home] = homedir();
  }
  const key = pathKey(out, platform);
  // Credential helpers (docker-credential-*) are looked up on PATH and are installed beside the CLI.
  out[key] = [p.dirname(docker), out[key]].filter(Boolean).join(p.delimiter);
  return out;
}

/** Run a short docker command; never rejects. */
function capture(spawn, docker, args, { env, timeoutMs, signal }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    const finish = (code, extra = {}) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), ...extra });
    };
    const abort = () => {
      child?.kill('SIGKILL');
      finish(null, { aborted: true });
    };
    const timer = setTimeout(() => {
      child?.kill('SIGKILL');
      finish(null, { timedOut: true });
    }, timeoutMs);
    try {
      child = spawn(docker, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      stderr = error.message;
      finish(null);
      return;
    }
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (error) => {
      stderr ||= error.message;
      finish(null);
    });
    child.on('close', (code) => finish(code));
    if (signal?.aborted) {
      abort();
    } else {
      signal?.addEventListener('abort', abort);
    }
  });
}

/**
 * Whether the image can be run right now.
 * @returns {Promise<{state: 'ready'|'daemon_down'|'permission_denied'|'windows_containers'|'image_absent',
 *   detail: string}>}
 */
async function probe({ spawn, docker, env, image, deadlineMs, signal, now = Date.now }) {
  const end = now() + deadlineMs;
  const run = (args) => capture(spawn, docker, args, { env, signal, timeoutMs: Math.max(end - now(), 1) });
  const failure = (r) => (r.timedOut ? 'Docker did not answer in time' : r.stderr.slice(-500));

  const version = await run(['version', '--format', '{{.Server.Os}}']);
  if (version.code !== 0) {
    const state = /permission denied/i.test(version.stderr) ? 'permission_denied' : 'daemon_down';
    return { state, detail: failure(version) };
  }
  if (version.stdout !== 'linux') {
    return { state: 'windows_containers', detail: `Docker is running ${version.stdout} containers` };
  }
  const inspect = await run(['image', 'inspect', '--format', '{{.Id}}', image]);
  if (inspect.code !== 0) {
    // A timeout says nothing about the image, so do not report it as missing.
    return { state: inspect.timedOut ? 'daemon_down' : 'image_absent', detail: failure(inspect) };
  }
  return { state: 'ready', detail: '' };
}

/**
 * Download the image. `onProgress({done, total})` counts layers.
 * @returns {Promise<{ok: boolean, detail: string}>} never rejects; an abort kills the download.
 */
function pull({ spawn, docker, env, image, signal, onProgress = () => {} }) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      return resolve({ ok: false, detail: 'stopped' });
    }
    const layers = new Set();
    const complete = new Set();
    let stderr = '';
    let partial = '';
    const child = spawn(docker, ['pull', image], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const abort = () => child.kill();
    const finish = (ok, detail) => {
      signal.removeEventListener('abort', abort);
      resolve({ ok, detail });
    };
    signal.addEventListener('abort', abort);
    child.stdout.on('data', (data) => {
      const lines = (partial + data).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const m = /^([0-9a-f]{12,}): (.*)$/.exec(line.trim());
        if (!m) {
          continue;
        }
        layers.add(m[1]);
        if (/^(Pull complete|Already exists)/.test(m[2])) {
          complete.add(m[1]);
        }
        onProgress({ done: complete.size, total: layers.size });
      }
    });
    child.stderr.on('data', (data) => (stderr = (stderr + data).slice(-500)));
    child.on('error', (error) => finish(false, error.message));
    child.on('close', (code) => finish(code === 0, stderr.trim()));
  });
}

const containerName = () => `graphviz-mcp-desktop-${crypto.randomBytes(6).toString('hex')}`;

function runArgs({ name, version, settingsArgs, image }) {
  return [
    'run', '--rm', '-i', '--pull=never', '--init',
    '--name', name,
    '--label', `${LABEL}=${version}`,
    ...HARDENING,
    ...settingsArgs,
    image, '--stdio',
  ]; // prettier-ignore
}

/** Remove a container without waiting; survives this process being killed straight afterwards. */
function forceRemove({ spawn, docker, env, name }) {
  const child = spawn(docker, ['rm', '-f', name], { env, stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

module.exports = { LABEL, containerName, dockerEnv, findDocker, forceRemove, pathKey, probe, pull, runArgs };
