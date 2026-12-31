import { createProver, type DeviceOptions } from '../core/src/stark/webgpu';
import { cairoPlan, type ProvingOptions } from './prove';
import { preprocess, type Preprocessing } from './public';

export { checkCairoExecution } from './prove';
export { enableProverKernels } from '../core/src/stark/accelerator';

/** Use one instance per worker. Reuse only immutable public preprocessing. */
export async function createCairoProver(pedersen = false, options?: DeviceOptions) {
  const prover = await createProver(options);
  let cached: Preprocessing | undefined;
  let closed = false;
  return {
    stats: prover.stats,
    async prove(program: Uint8Array, opts: Pick<ProvingOptions, 'queries' | 'powBits' | 'progress'> = {}) {
      if (closed) throw Error('prover closed');
      cached ??= preprocess({ pedersen });
      return prover.schedule(cairoPlan(program, { ...opts, preprocessed: cached }));
    },
    close() {
      prover.close();
      cached = undefined;
      closed = true;
    },
  };
}
