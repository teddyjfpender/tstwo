import type { VmOutput } from './adapter';
import { createProver, type DeviceOptions } from '../core/src/stark/webgpu';
import { cairoPlan, type ProvingOptions } from './prove';
import { preprocess, type Preprocessing } from './public';

export { checkCairoExecution } from './prove';
export {
  enableProverKernels,
  enableParallelKernels,
  disableProverKernels,
} from '../core/src/stark/accelerator';

/** Use one instance per worker. Reuse only immutable public preprocessing. */
export async function createCairoProver(
  pedersen = false,
  options?: DeviceOptions & { frontier?: Uint8Array },
) {
  const prover = await createProver(options);
  let cached: Preprocessing | undefined;
  let closed = false;
  return {
    stats: prover.stats,
    async prove(
      program: Uint8Array | VmOutput,
      opts: Pick<ProvingOptions, 'queries' | 'powBits' | 'progress'> = {},
    ) {
      if (closed) throw Error('prover closed');
      if (!cached) {
        cached = preprocess({ pedersen, frontier: options?.frontier });
        opts.progress?.('public data ready');
      }
      return prover.schedule(cairoPlan(program, { ...opts, preprocessed: cached }), true);
    },
    close() {
      prover.close();
      cached = undefined;
      closed = true;
    },
  };
}
