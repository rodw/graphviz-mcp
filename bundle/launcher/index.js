'use strict';
// Entry point of the extension. Claude Desktop's built-in Node cannot start another Node process, so the launcher
// only ever spawns docker.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { run } = require('./run');

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Written by scripts/build_mcpb.py; absent when running from the source tree. */
function readBuildInfo() {
  const file = path.join(__dirname, 'build-info.json');
  return isFile(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

run({
  env: process.env,
  platform: process.platform,
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  signals: process,
  spawn,
  isFile,
  buildInfo: readBuildInfo(),
}).then(
  (code) => {
    process.exitCode = code;
    process.stdin.destroy(); // let the process end once output has drained
  },
  (error) => {
    process.stderr.write(`${JSON.stringify({ level: 'ERROR', msg: 'launcher failed', exc: error.stack })}\n`);
    process.exit(1);
  },
);
