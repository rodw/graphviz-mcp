'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { ConfigError } = require('../launcher/config');
const docker = require('../launcher/docker');

const only = (...files) => (f) => files.includes(f);

test('POSIX: the first absolute PATH entry holding docker wins; relative entries are skipped', () => {
  const env = { PATH: 'bin:.::/a:/b' };
  const isFile = only('bin/docker', 'docker', '/b/docker');
  assert.equal(docker.findDocker({ env, platform: 'linux', isFile }), '/b/docker');
  assert.equal(docker.findDocker({ env, platform: 'darwin', isFile: only() }), null);
});

test('Windows: finds docker.exe whatever the case of the Path variable', () => {
  const env = { Path: 'relative;C:\\Program Files\\Docker' };
  const exe = 'C:\\Program Files\\Docker\\docker.exe';
  assert.equal(docker.findDocker({ env, platform: 'win32', isFile: only(exe) }), exe);
});

test('a configured path is used as is, and is fatal when unusable', () => {
  const find = (configured, platform, files) =>
    docker.findDocker({ env: { PATH: '/a' }, platform, isFile: only(...files), configured });
  assert.equal(find('/x/docker', 'linux', ['/x/docker', '/a/docker']), '/x/docker');
  assert.throws(() => find('/x/docker', 'linux', ['/a/docker']), ConfigError);
  assert.throws(() => find('docker', 'linux', ['docker']), ConfigError);
  assert.throws(() => find('C:\\d\\docker.cmd', 'win32', ['C:\\d\\docker.cmd']), ConfigError);
});

test('the CLI environment gains a home directory and the docker directory on PATH', () => {
  const posix = docker.dockerEnv({ PATH: '/usr/bin', DOCKER_HOST: 'unix:///s' }, 'linux', '/opt/d/docker', () => '/h');
  assert.deepEqual(posix, { PATH: '/opt/d:/usr/bin', DOCKER_HOST: 'unix:///s', HOME: '/h' });
  const win = docker.dockerEnv({ Path: 'C:\\w' }, 'win32', 'C:\\d\\docker.exe', () => 'C:\\u');
  assert.deepEqual(win, { Path: 'C:\\d;C:\\w', USERPROFILE: 'C:\\u' });
});

test('the run command is hardened, labelled, never pulls, and ends with the image', () => {
  const args = docker.runArgs({ name: 'n', version: '1.2.3', settingsArgs: ['-e', 'GVMCP_X=1'], image: 'img' });
  assert.deepEqual(args, [
    'run', '--rm', '-i', '--pull=never', '--init', '--name', 'n', '--label', `${docker.LABEL}=1.2.3`,
    '--network=none', '--read-only', '--cap-drop=ALL', '--tmpfs', '/tmp:rw,noexec,nosuid,size=256m',
    '--security-opt', 'no-new-privileges', '-e', 'GVMCP_X=1', 'img', '--stdio',
  ]); // prettier-ignore
});
