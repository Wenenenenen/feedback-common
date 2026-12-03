'use strict';
// Node worker-thread entry: bridges parentPort to the shared worker module.

import { parentPort } from 'node:worker_threads';
import { handleWorkerMessage } from './worker.js';

parentPort.on('message', (msg) => {
  handleWorkerMessage(msg, (reply) => {
    // transfer lists are ignored by node's postMessage structured clone when
    // ArrayBuffer views are passed directly; ownership semantics differ but
    // correctness is identical for our message boundaries.
    parentPort.postMessage(reply);
  });
});
