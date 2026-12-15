// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

'use strict';
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

if (!isMainThread) {
  parentPort.postMessage(42);
} else {
  async function main() {
    function hot(value) {
      if (value === -1) %DeoptimizeNow();
      return value + 1;
    }
    %PrepareFunctionForOptimization(hot);
    for (let i = 0; i < 10000; ++i) assert.equal(hot(i), i + 1);
    %OptimizeFunctionOnNextCall(hot);
    assert.equal(hot(41), 42);
    // V8's kOptimized bit distinguishes tier-up from an interpreted result.
    assert.ok(%GetOptimizationStatus(hot) & (1 << 3));
    assert.equal(hot(-1), 0);
    assert.equal(%GetOptimizationStatus(hot) & (1 << 3), 0);
    assert.equal(hot('deopt'), 'deopt1');

    const sentinel = new Error('deep unwind');
    function deep(depth) {
      if (depth === 0) throw sentinel;
      return deep(depth - 1);
    }
    for (let i = 0; i < 256; ++i) {
      assert.throws(() => deep(1000), (error) => error === sentinel);
    }
    console.log('tier-up/deopt/unwind: PASS');

    await new Promise((resolve, reject) => {
      const worker = new Worker(__filename);
      let received = false;
      worker.on('message', (message) => {
        try { assert.equal(message, 42); received = true; } catch (error) { reject(error); }
      });
      worker.on('error', reject);
      worker.on('exit', (code) => {
        if (code !== 0 || !received) reject(new Error('Worker round trip failed'));
        else resolve();
      });
    });
    console.log('worker: PASS');

    const wasm = await WebAssembly.instantiate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127,
      3, 2, 1, 0, 7, 10, 1, 6, 97, 110, 115, 119, 101, 114, 0, 0,
      10, 6, 1, 4, 0, 65, 42, 11,
    ]));
    assert.equal(wasm.instance.exports.answer(), 42);
    console.log('wasm: PASS');

    const inspector = require('node:inspector');
    try {
      inspector.open(0, '127.0.0.1');
      assert.match(inspector.url(), /^ws:\/\/127\.0\.0\.1:/);
    } finally { inspector.close(); }
    console.log('inspector: PASS');

    const addon = require('./cet_addon.node');
    assert.equal(addon.anonymousMainPath, '__node_anonymous_main');
    for (let i = 0; i < 100; ++i) {
      assert.equal(addon.echo('old-style addon').toString(), 'old-style addon');
    }
    assert.throws(() => addon.echo(42), TypeError);
    global.gc();
    console.log('addon: PASS');
    console.log('probes: PASS');
  }
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
