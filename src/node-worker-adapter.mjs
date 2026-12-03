'use strict';
// Node Worker adapter: exposes the same post/onMessage/terminate surface the
// browser Worker wrapper uses, so parallel-engine.js runs unchanged in tests.
// A single pair of listeners is attached once and forwarded to a swappable
// handler, so repeated onMessage assignments don't stack EventEmitter listeners.

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createNodeWorker() {
  const worker = new Worker(path.join(__dirname, 'node-worker-entry.mjs'));
  let messageHandler = null;
  let errorHandler = null;
  worker.on('message', (msg) => {
    if (messageHandler) messageHandler(msg);
  });
  const forwardError = (err) => {
    if (errorHandler) errorHandler(err);
  };
  worker.on('error', forwardError);
  worker.on('messageerror', forwardError);
  return {
    post: (msg) => worker.postMessage(msg),
    set onMessage(fn) { messageHandler = fn; },
    set onerror(fn) { errorHandler = fn; },
    terminate: () => worker.terminate(),
    _native: worker,
  };
}
