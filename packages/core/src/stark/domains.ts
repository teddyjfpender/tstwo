import { Domain } from './math';

// The largest reusable FFT has 2^22 points. Smaller FFTs borrow its x
// stages and own just their y stage. At most 48 MiB of forward and inverse
// twiddles live here. Larger domains belong to one proof only.
const maxLog = 22;
export function createDomainCache() {
  const shared = new Map<number, Domain>();
  let largest: Domain | undefined;

  /** Only the prover's canonical tables may back persistent device buffers. */
  function reusableDomain(domain: Domain) {
    return shared.get(domain.log) === domain;
  }

  function provingDomain(log: number, peakLog = log): Domain {
    if (log > maxLog) return new Domain(log);
    const top = Math.max(log, Math.min(maxLog, peakLog));
    if (!largest || largest.log < top) {
      largest = new Domain(top);
      shared.clear();
      shared.set(top, largest);
    }
    const found = shared.get(log);
    if (found) return found;
    const smaller = new Domain(log, largest);
    shared.set(log, smaller);
    return smaller;
  }

  // The peak log grows monotonically. A change replaces all twiddle
  // identities, including those of smaller domains in the tower.
  return { provingDomain, reusableDomain, get peakLog() { return largest?.log; } };
}

export const domainCache = createDomainCache();
export const { provingDomain, reusableDomain } = domainCache;
