import type { VmOutput } from './adapter';
import { createProverWithTables, type DeviceOptions } from '@tstwo/core/protocol/webgpu';
import { cairoPlan, checkPublicRoot, type ProvingOptions } from './prove';
import { preprocess, frontierBytes, loadPages, type PublicReader, type Preprocessing } from './public';

export { checkCairoExecution } from './prove';
export {
  enableProverKernels,
  enableParallelKernels,
  disableProverKernels,
} from '@tstwo/core/compact';

/** Use one instance per worker. Reuse only immutable public preprocessing. */
export async function createCairoProver(
  pedersen = false,
  options?: DeviceOptions & { frontier?: Uint8Array; readPublic?: PublicReader },
) {
  const readPublic = options?.readPublic;
  if (readPublic && (pedersen || options.frontier)) throw Error('incompatible public data options');
  const immutable = new WeakSet<Uint32Array>();
  const prover = await createProverWithTables(options, immutable);
  let cached: Preprocessing | undefined;
  let closed = false, busy = false;
  return {
    stats: prover.stats,
    async prove(
      program: Uint8Array | VmOutput,
      opts: Pick<ProvingOptions, 'queries' | 'powBits' | 'progress'> = {},
    ) {
      if (closed) throw Error('prover closed');
      if (busy) throw Error('prover busy');
      busy = true;
      try {
        if (!cached) {
          const frontier = readPublic ? await readPublic(0, frontierBytes) : options?.frontier;
          // A failed range read can return a full-length but incorrect
          // index. Publish only authenticated preprocessing to the session.
          const prepared = preprocess({ pedersen, frontier, readPublic });
          checkPublicRoot(prepared);
          // Only session-owned extensions are eligible for device reuse.
          // Query pages and witness columns have proof-local lifetimes.
          for (const v of prepared.ext) immutable.add(v);
          cached = prepared;
          opts.progress?.('public data ready');
        }
        const preprocessed = cached;
        return await prover.schedule(cairoPlan(program, { ...opts, preprocessed }), true,
          readPublic ? (qs, max) => loadPages(preprocessed, readPublic, qs, max) : undefined);
      } finally {
        cached?.pages?.clear();
        busy = false;
      }
    },
    close() {
      if (busy) throw Error('prover busy');
      prover.close();
      cached = undefined;
      closed = true;
    },
  };
}
