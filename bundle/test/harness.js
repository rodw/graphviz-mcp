'use strict';
// Runs the launcher in-process against the fake docker CLI.

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { run } = require('../launcher/run');

const FAKE = path.join(__dirname, 'fake-docker.js');
const TMP = path.join(__dirname, '..', '..', 'build', 'test-bundle'); // kept inside the project
let counter = 0;

function launch(env = {}, extra = {}) {
  const dir = path.join(TMP, `${process.pid}-${counter++}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'calls.log');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = [];
  let err = '';
  stdout.on('data', (d) => out.push(d));
  stderr.on('data', (d) => (err += d));
  const signals = new EventEmitter();
  const done = run({
    env: { ...process.env, PATH: '/fake', Path: '/fake', FAKE_LOG: logFile, FAKE_DIR: dir, ...env },
    platform: 'linux',
    stdin,
    stdout,
    stderr,
    signals,
    isFile: (f) => f === '/fake/docker',
    spawn: (_cli, args, options) => childProcess.spawn(process.execPath, [FAKE, ...args], options),
    buildInfo: { repository: 'repo', version: '1.0.0', digest: null },
    ...extra,
  });
  const calls = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const output = () => Buffer.concat(out);
  const messages = () => output().toString().split('\n').filter(Boolean).map(JSON.parse);

  /** Send a request and wait for its reply. */
  let nextId = 100;
  const request = async (method, params, id = nextId++) => {
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    await until(() => messages().some((m) => m.id === id));
    return messages().find((m) => m.id === id);
  };
  const notify = (method) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);

  return {
    done, stdin, stdout, stderr, signals, calls, output, messages, request, notify,
    errors: () => err,
    mark: (name) => fs.writeFileSync(path.join(dir, name), ''),
    ran: (command) => calls().some((c) => c[0] === command),
  }; // prettier-ignore
}

async function until(condition) {
  for (let i = 0; i < 500; i++) {
    if (condition()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('timed out');
}

module.exports = { launch, until };
