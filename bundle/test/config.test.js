'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { buildConfig, ConfigError } = require('../launcher/config');

const build = (env, files = []) => buildConfig(env, { isFile: (f) => files.includes(f) });

const passed = (config) =>
  Object.fromEntries(
    config.runArgs.flatMap((a, i, all) => (all[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2)] : [])),
  );

const flag = (config, name) => config.runArgs[config.runArgs.indexOf(name) + 1];

test('defaults: container limits only, nothing forwarded', () => {
  const config = build({ HOME: '/h', PATH: '/usr/bin' });
  assert.deepEqual(config.runArgs, ['--pids-limit', '512', '--memory', '5g', '--memory-swap', '5g']);
  assert.deepEqual(passed(config), {});
});

test('blank values and unsubstituted placeholders count as unset', () => {
  const config = build({
    GVMCP_TIMEOUT_S: '  ',
    GVMCP_DOCKER_PATH: '${user_config.GVMCP_DOCKER_PATH}',
    GVMCP_ATTR_POLICY_FILE: '${user_config.GVMCP_ATTR_POLICY_FILE}',
    GVMCP_CONTAINER_MEMORY: '',
  });
  assert.equal(config.dockerPath, undefined);
  assert.deepEqual(passed(config), {});
  assert.equal(flag(config, '--memory'), '5g');
});

test('server settings, known or not, are forwarded unchanged', () => {
  const env = { GVMCP_TIMEOUT_S: ' 60 ', GVMCP_ATTR_POLICY: 'unrestricted', GVMCP_SOMETHING_NEW: 'a=b c' };
  assert.deepEqual(passed(build(env)), {
    GVMCP_ATTR_POLICY: 'unrestricted',
    GVMCP_SOMETHING_NEW: 'a=b c',
    GVMCP_TIMEOUT_S: '60',
  });
});

test('HTTP and in-image settings are dropped; launcher settings are consumed', () => {
  const config = build({
    GVMCP_HOST: '0.0.0.0',
    GVMCP_TMP_DIR: '/x',
    GVMCP_BUNDLE_IMAGE: 'img:1',
    GVMCP_CONTAINER_PIDS_LIMIT: '64',
  });
  assert.deepEqual(config.dropped, ['GVMCP_HOST', 'GVMCP_TMP_DIR']);
  assert.deepEqual(passed(config), {});
  assert.equal(config.image, 'img:1');
  assert.equal(flag(config, '--pids-limit'), '64');
});

test('a smaller container lowers the per-call memory cap to fit', () => {
  const config = build({ GVMCP_CONTAINER_MEMORY: '2g' });
  assert.equal(flag(config, '--memory-swap'), '2g');
  assert.equal(passed(config).GVMCP_MEMORY_MB, '1280');
  assert.equal(passed(build({ GVMCP_CONTAINER_MEMORY: '1024m' })).GVMCP_MEMORY_MB, '256');
  assert.equal(passed(build({ GVMCP_CONTAINER_MEMORY: '8g' })).GVMCP_MEMORY_MB, undefined);
});

test('an explicit cap is kept when it fits, and 0 still disables it', () => {
  assert.equal(passed(build({ GVMCP_MEMORY_MB: '0', GVMCP_CONTAINER_MEMORY: '1g' })).GVMCP_MEMORY_MB, '0');
  assert.equal(passed(build({ GVMCP_MEMORY_MB: '4352' })).GVMCP_MEMORY_MB, '4352');
  assert.equal(passed(build({ GVMCP_MEMORY_MB: 'lots' })).GVMCP_MEMORY_MB, 'lots'); // the server rejects it
});

for (const [name, env] of [
  ['unreadable container memory', { GVMCP_CONTAINER_MEMORY: '5 GB' }],
  ['container too small', { GVMCP_CONTAINER_MEMORY: '1023m' }],
  ['cap larger than the container allows', { GVMCP_MEMORY_MB: '4353' }],
  ['bad PID limit', { GVMCP_CONTAINER_PIDS_LIMIT: '0' }],
  ['missing policy file', { GVMCP_ATTR_POLICY_FILE: '/nope.toml' }],
]) {
  test(`fatal: ${name}`, () => {
    assert.throws(() => build(env), (e) => e instanceof ConfigError && /GVMCP_/.test(e.message));
  });
}

test('a policy file is mounted read-only and the server is given the path inside the container', () => {
  const file = 'C:\\Users\\a b\\policy.toml';
  const config = build({ GVMCP_ATTR_POLICY_FILE: file }, [file]);
  assert.equal(flag(config, '--mount'), `type=bind,source=${file},target=/etc/graphviz-mcp-policy.toml,readonly`);
  assert.equal(passed(config).GVMCP_ATTR_POLICY_FILE, '/etc/graphviz-mcp-policy.toml');
});

test('a policy path Docker cannot express is fatal', () => {
  assert.throws(() => build({ GVMCP_ATTR_POLICY_FILE: '/a,b.toml' }, ['/a,b.toml']), ConfigError);
});
