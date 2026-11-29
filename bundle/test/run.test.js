'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { imageReference } = require('../launcher/run');
const { launch, until } = require('./harness');

const removed = (p) => () => p.calls().some((c) => c[0] === 'rm' && c[1] === '-f');

test('the image is pinned by digest when known, never "latest"', () => {
  const info = { repository: 'r', version: '2.0.0', digest: 'sha256:d' };
  assert.equal(imageReference(info), 'r@sha256:d');
  assert.equal(imageReference({ ...info, digest: null }), 'r:2.0.0');
  assert.equal(imageReference(info, 'other'), 'other');
  assert.throws(() => imageReference(null), /GVMCP_BUNDLE_IMAGE/);
});

test('bytes pass through untouched, including input sent before the container started', async () => {
  const p = launch();
  const payload = Buffer.concat([Buffer.from('{"early":"✓"}\n'), Buffer.from([0, 255, 10, 13])]);
  p.stdin.write(payload);
  await until(() => p.output().length === payload.length);
  const later = Buffer.alloc(3_000_000, 'x');
  p.stdin.end(later);
  assert.equal(await p.done, 0);
  assert.ok(p.output().equals(Buffer.concat([payload, later])));
  assert.match(p.errors(), /server ready/);
  assert.deepEqual(p.calls().map((c) => c[0]), ['version', 'image', 'run']);
});

test('input that has already ended is still delivered', async () => {
  const p = launch();
  p.stdin.end('one-shot\n');
  assert.equal(await p.done, 0);
  assert.equal(p.output().toString(), 'one-shot\n');
});

test('a container that ignores the end of input is removed', async () => {
  const p = launch({ FAKE_IGNORE_EOF: '1' }, { timing: { graceMs: 100 } });
  p.stdin.write('x\n');
  await until(() => p.output().length > 0);
  p.stdin.end();
  assert.equal(await p.done, 0);
  await until(removed(p));
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${signal} removes the container`, async () => {
    const p = launch({ FAKE_IGNORE_EOF: '1' });
    p.stdin.write('x\n');
    await until(() => p.output().length > 0);
    p.signals.emit(signal);
    assert.equal(await p.done, 0);
    await until(removed(p));
    assert.equal(p.signals.listenerCount(signal), 0);
  });
}

test('a broken output pipe removes the container', async () => {
  const p = launch({ FAKE_IGNORE_EOF: '1' });
  p.stdin.write('x\n');
  await until(() => p.output().length > 0);
  p.stdout.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
  assert.equal(await p.done, 0);
  await until(removed(p));
});

test("the server's own exit code is passed on", async () => {
  const p = launch({ FAKE_RUN_EXIT: '2' });
  p.stdin.write('x\n');
  assert.equal(await p.done, 2);
  assert.match(p.errors(), /configuration error/);
});

test('a bad launcher setting exits 2 before docker is touched', async () => {
  const p = launch({ GVMCP_CONTAINER_MEMORY: 'huge' });
  assert.equal(await p.done, 2);
  assert.match(p.errors(), /GVMCP_CONTAINER_MEMORY/);
  assert.deepEqual(p.calls(), []);
});

test('a signal during the checks stops at once', async () => {
  const p = launch({ FAKE_HANG: 'version' });
  setTimeout(() => p.signals.emit('SIGTERM'), 50);
  assert.equal(await p.done, 0);
});
