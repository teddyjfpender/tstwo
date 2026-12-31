import type { VmOutput } from './adapter';
import { createProver, type DeviceOptions } from '../core/src/stark/webgpu';
import { cairoPlan, type ProvingOptions } from './prove';
import { preprocess, frontierBytes, loadPages, type PublicReader, type Preprocessing } from './public';

export { checkCairoExecution } from './prove';
export {
  enableProverKernels,
  enableParallelKernels,
  disableProverKernels,
} from '../core/src/stark/accelerator';

/** Use one instance per worker. Reuse only immutable public preprocessing. */
export async function createCairoProver(
  pedersen = false,
  options?: DeviceOptions & { frontier?: Uint8Array; readPublic?: PublicReader },
) {
  const readPublic = options?.readPublic;
  if (readPublic && (pedersen || options.frontier)) throw Error('incompatible public data options');
  const prover = await createProver(options);
  let cached: Preprocessing | undefined;
  let closed = false, preparing = false;
  return {
    stats: prover.stats,
    async prove(
      program: Uint8Array | VmOutput,
      opts: Pick<ProvingOptions, 'queries' | 'powBits' | 'progress'> = {},
    ) {
      if (closed) throw Error('prover closed');
      if (preparing) throw Error('prover busy');
      if (!cached) {
        preparing = true;
        try {
          const frontier = readPublic ? await readPublic(0, frontierBytes) : options?.frontier;
          cached = preprocess({ pedersen, frontier, readPublic });
        } finally {
          preparing = false;
        }
        opts.progress?.('public data ready');
      }
      const preprocessed = cached;
      return prover.schedule(cairoPlan(program, { ...opts, preprocessed }), true,
        readPublic ? (qs, max) => loadPages(preprocessed, readPublic, qs, max) : undefined);
    },
    close() {
      if (preparing) throw Error('prover busy');
      prover.close();
      cached = undefined;
      closed = true;
    },
  };
}
