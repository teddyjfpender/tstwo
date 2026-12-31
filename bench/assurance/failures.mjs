import { isMainThread, parentPort, workerData, BroadcastChannel } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { rejects, throws } from 'node:assert/strict';
import { parallelPreprocess, parallelHashing } from '../../packages/cairo/parallel';
import { enableProverKernels, fastLevel } from '../../packages/core/src/stark/accelerator';

if (isMainThread) {
  // The same SIMD implementation compiled with a two-page memory ceiling.
  // Both worker protocols must surface allocation failure to the coordinator.
  const small = readFileSync('coverage/small.wasm');
  enableProverKernels(readFileSync('kernels/target/stwo.wasm'));
  await rejects(parallelPreprocess(small, 1), /memory|grow/i);
  const channel = new BroadcastChannel('hash-failure');
  const saved = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('hash worker did not finish')), 30000);
    channel.onmessage = () => { clearTimeout(timer); resolve(); };
  });
  const stop = await parallelHashing(small, 2);
  try {
    throws(() => fastLevel(262144, 1, undefined, i => [i]), /Merkle worker failed/);
    // Do not terminate the worker while its final message listener is saving counters.
    await saved;
  } finally { channel.close(); await stop(); }
} else if (workerData.cairoHash) {
  parentPort.once('message', () => setImmediate(() => {
    const channel = new BroadcastChannel('hash-failure');
    channel.postMessage('handled');
    channel.close();
  }));
}
