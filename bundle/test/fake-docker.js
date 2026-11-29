'use strict';
// A stand-in for the docker CLI. Behavior comes from FAKE_* variables; each invocation is appended to FAKE_LOG.
// FAKE_DIR holds markers that change state during a test: `daemon-up` and `image`.

const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_LOG) {
  fs.appendFileSync(env.FAKE_LOG, `${JSON.stringify(args)}\n`);
}

const marker = (name) => env.FAKE_DIR && path.join(env.FAKE_DIR, name);
const has = (name) => Boolean(marker(name)) && fs.existsSync(marker(name));

function exit(code, out = '', err = '') {
  process.stdout.write(out);
  process.stderr.write(err);
  process.exitCode = code;
}

/** A minimal MCP server: answers every request, echoing what it was asked. */
function mcpServer() {
  let buffer = '';
  process.stdin.on('data', (data) => {
    const lines = (buffer + data).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) {
        process.stderr.write(`notification ${method}\n`);
        continue;
      }
      process.stdout.write('{"jsonrpc":"2.0","method":"notifications/message","params":{}}\n');
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: { from: 'container', method, params } })}\n`);
    }
  });
}

switch (args[0]) {
  case 'version':
    if (env.FAKE_HANG === 'version') {
      setInterval(() => {}, 1000);
    } else if (env.FAKE_DAEMON_ERROR && !has('daemon-up')) {
      exit(1, '', env.FAKE_DAEMON_ERROR);
    } else {
      exit(0, `${env.FAKE_SERVER_OS ?? 'linux'}\n`);
    }
    break;
  case 'image':
    if (env.FAKE_IMAGE_ABSENT && !has('image')) {
      exit(1, '', 'Error: No such image');
    } else {
      exit(0, 'sha256:abc\n');
    }
    break;
  case 'pull':
    process.stdout.write('0123456789ab: Pulling fs layer\nba9876543210: Pulling fs layer\n0123456789ab: Pull complete\n');
    if (env.FAKE_PULL === 'hang') {
      setInterval(() => {}, 1000);
    } else if (env.FAKE_PULL === 'fail') {
      exit(1, '', 'no route to registry');
    } else {
      fs.writeFileSync(marker('image'), '');
      exit(0, 'ba9876543210: Pull complete\n');
    }
    break;
  case 'rm':
    exit(0);
    break;
  case 'run':
    if (env.FAKE_RUN_EXIT) {
      exit(Number(env.FAKE_RUN_EXIT), '', 'configuration error\n');
      break;
    }
    process.stderr.write('server ready\n');
    if (env.FAKE_MCP) {
      mcpServer();
    } else if (env.FAKE_SILENT) {
      process.stdin.resume();
    } else {
      process.stdin.pipe(process.stdout); // echo: enough to check that bytes pass through
    }
    if (env.FAKE_IGNORE_EOF) {
      setInterval(() => {}, 1000); // ignore the end of input
    }
    if (env.FAKE_EOF_EXIT) {
      process.stdin.on('end', () => (process.exitCode = Number(env.FAKE_EOF_EXIT)));
    }
    break;
  default:
    exit(64, '', `unexpected command ${args[0]}`);
}
