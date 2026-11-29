'use strict';
// Turns GVMCP_* variables into `docker run` arguments. Only settings the launcher itself consumes are validated
// here; the server validates everything that is forwarded to it (src/graphviz_mcp/config.py).

const PREFIX = 'GVMCP_';
const PLACEHOLDER = /^\$\{user_config\.[^}]*\}$/; // what Claude Desktop passes for a blank setting with no default

// Meaningless over stdio, or paths that only make sense inside the image.
const DROPPED = ['HOST', 'PORT', 'ALLOWED_HOSTS', 'GRAPHVIZ_BIN', 'TMP_DIR'].map((n) => PREFIX + n);
// Consumed by the launcher, never forwarded as they are.
const LAUNCHER_ONLY = ['DOCKER_PATH', 'CONTAINER_MEMORY', 'CONTAINER_PIDS_LIMIT', 'BUNDLE_IMAGE', 'ATTR_POLICY_FILE'].map(
  (n) => PREFIX + n,
);

const DEFAULT_CONTAINER_MEMORY = '5g';
const DEFAULT_PIDS_LIMIT = '512';
const SERVER_MEMORY_MB = 4096; // the server's own GVMCP_MEMORY_MB default
const OVERHEAD_MB = 768; // the 256 MB /tmp tmpfs plus about 0.5 GB for the server
const MIN_MEMORY_MB = 256;
const POLICY_TARGET = '/etc/graphviz-mcp-policy.toml';

class ConfigError extends Error {}

/** The GVMCP_* variables that actually hold a value, trimmed. */
function readSettings(env) {
  const settings = {};
  for (const [name, raw] of Object.entries(env)) {
    if (!name.startsWith(PREFIX) || raw === undefined) {
      continue;
    } else {
      const value = raw.trim();
      if (value !== '' && !PLACEHOLDER.test(value)) {
        settings[name] = value;
      }
    }
  }
  return settings;
}

function toMegabytes(size) {
  const m = /^([1-9]\d*)([mg])$/i.exec(size);
  if (!m) {
    throw new ConfigError(`${PREFIX}CONTAINER_MEMORY must be a size such as 5g or 2048m, got ${JSON.stringify(size)}`);
  }
  return Number(m[1]) * (m[2].toLowerCase() === 'g' ? 1024 : 1);
}

/** The GVMCP_MEMORY_MB to pass, checked against the container's memory. */
function memoryCap(requested, containerMem, containerMemMb) {
  const room = containerMemMb - OVERHEAD_MB;
  if (requested === undefined) {
    if (room >= SERVER_MEMORY_MB) {
      return undefined;
    }
    if (room < MIN_MEMORY_MB) {
      throw new ConfigError(
        `${PREFIX}CONTAINER_MEMORY=${containerMem} is too small: use at least ${MIN_MEMORY_MB + OVERHEAD_MB}m`,
      );
    }
    return String(room);
  }
  // A value that is not a whole number is forwarded so that the server rejects it with its own message.
  if (/^\d+$/.test(requested) && Number(requested) > 0 && Number(requested) > room) {
    throw new ConfigError(
      `${PREFIX}MEMORY_MB=${requested} does not fit in ${PREFIX}CONTAINER_MEMORY=${containerMem}: ` +
        `it must be at most ${Math.max(room, 0)} (the container needs ${OVERHEAD_MB} MB more than the cap)`,
    );
  }
  return requested;
}

/**
 * @returns {{dockerPath: string|undefined, image: string|undefined, runArgs: string[], dropped: string[]}}
 *   `runArgs` are the `docker run` options that depend on settings.
 */
function buildConfig(env, { isFile }) {
  const settings = readSettings(env);
  const containerMem = settings.GVMCP_CONTAINER_MEMORY ?? DEFAULT_CONTAINER_MEMORY;
  const containerMemMb = toMegabytes(containerMem);
  const pids = settings.GVMCP_CONTAINER_PIDS_LIMIT ?? DEFAULT_PIDS_LIMIT;
  if (!/^[1-9]\d*$/.test(pids)) {
    throw new ConfigError(`${PREFIX}CONTAINER_PIDS_LIMIT must be a positive integer, got ${JSON.stringify(pids)}`);
  }

  const forwarded = {};
  const dropped = [];
  for (const name of Object.keys(settings).sort()) {
    if (DROPPED.includes(name)) {
      dropped.push(name);
    } else if (!LAUNCHER_ONLY.includes(name)) {
      forwarded[name] = settings[name];
    }
  }
  const cap = memoryCap(settings.GVMCP_MEMORY_MB, containerMem, containerMemMb);
  if (cap !== undefined) {
    forwarded.GVMCP_MEMORY_MB = cap;
  }

  const runArgs = ['--pids-limit', pids, '--memory', containerMem, '--memory-swap', containerMem];
  const policyFile = settings.GVMCP_ATTR_POLICY_FILE;
  if (policyFile !== undefined) {
    if (!isFile(policyFile)) {
      throw new ConfigError(`${PREFIX}ATTR_POLICY_FILE: no such file: ${policyFile}`);
    }
    if (/[,"]/.test(policyFile)) {
      throw new ConfigError(`${PREFIX}ATTR_POLICY_FILE: Docker cannot mount a path containing a comma or quote`);
    }
    runArgs.push('--mount', `type=bind,source=${policyFile},target=${POLICY_TARGET},readonly`);
    forwarded.GVMCP_ATTR_POLICY_FILE = POLICY_TARGET;
  }
  for (const [name, value] of Object.entries(forwarded)) {
    runArgs.push('-e', `${name}=${value}`);
  }

  return { dockerPath: settings.GVMCP_DOCKER_PATH, image: settings.GVMCP_BUNDLE_IMAGE, runArgs, dropped };
}

module.exports = {
  ConfigError,
  DEFAULT_CONTAINER_MEMORY,
  DEFAULT_PIDS_LIMIT,
  DROPPED,
  LAUNCHER_ONLY,
  buildConfig,
  readSettings,
};
