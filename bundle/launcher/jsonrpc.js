'use strict';
// Newline-delimited JSON-RPC framing. Lines are cut on the byte 0x0A, so a multi-byte character split between
// chunks is never decoded in halves.

/** Returns a chunk consumer that calls `onLine` with each complete line (a Buffer including its newline). */
function lineSplitter(onLine) {
  let parts = [];
  return (chunk) => {
    let from = 0;
    for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10, from)) {
      parts.push(chunk.subarray(from, i + 1));
      from = i + 1;
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = [];
      onLine(line);
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
    }
  };
}

/** The parsed line, or undefined when it is not JSON. */
function parse(line) {
  try {
    return JSON.parse(line.toString('utf8'));
  } catch {
    return undefined;
  }
}

const encode = (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

module.exports = { encode, lineSplitter, parse };
