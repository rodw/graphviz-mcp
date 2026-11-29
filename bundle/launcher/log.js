'use strict';
// JSON lines on stderr, in the shape the server uses. stdout is the protocol channel. Never pass message contents.

function createLogger(stderr) {
  const write = (level, msg, extra = {}) => {
    const record = { ts: Date.now() / 1000, level, logger: 'graphviz_mcp.launcher', msg, ...extra };
    stderr.write(`${JSON.stringify(record)}\n`);
  };
  return {
    info: (msg, extra) => write('INFO', msg, extra),
    warn: (msg, extra) => write('WARNING', msg, extra),
    error: (msg, extra) => write('ERROR', msg, extra),
  };
}

module.exports = { createLogger };
