import type { ProofDigest } from './protocol';

const wordCounts = [64, 256, 1024, 4096, 8192, 16384, 32768];

/** Each series varies one property of the pinned Cairo bitwise program. */
export const sweeps: Record<string, { title: string; unit: string; sizes: number[] }> = {
  linear: { title: 'Executed code', unit: 'words', sizes: wordCounts },
  words: { title: 'Padded program', unit: 'words', sizes: wordCounts },
  // The C VM allocates 4,096 cells for bitwise. Each iteration needs five.
  iterations: { title: 'Bitwise loop', unit: 'iterations', sizes: [1, 2, 4, 8, 16, 32, 64, 128, 256, 512] },
};

const points = new Map<string, { axis: string; size: number }>();
for (const [axis, { sizes }] of Object.entries(sweeps))
  for (const size of sizes) points.set(`bitwise-${axis}-${size}`, { axis, size });

export function sweepPoint(id: string) {
  return points.get(id);
}

export interface Fixture {
  id: string;
  program: { data: string[] };
  expected: ProofDigest;
}

/** Match bench/cairo-cases.mjs without reusing the base program's proof digest. */
export function selectFixture(cases: Fixture[], id: string) {
  const point = sweepPoint(id);
  const selected = cases.find(c => c.id === (point ? 'bitwise' : id));
  if (!selected?.expected) throw Error('No Rust reference for this program');
  if (!point) return selected;
  const { axis, size } = point;
  const data = [...selected.program.data];
  if (data.length !== 52 || data[34] !== '0x400780017fff8000' || data[35] !== '0x32' ||
      data[51] !== '0x208b7fff7fff7ffe') throw Error('The bitwise program changed');
  if (axis === 'iterations') data[35] = '0x' + size.toString(16);
  else if (axis === 'linear') {
    // Execute two-word "ap += 0" instructions just before main returns.
    const ret = data.pop()!;
    while (data.length < size - 1) data.push('0x40780017fff7fff', '0x0');
    data.push(ret);
  } else while (data.length < size) data.push('0x0');
  return { id, program: { ...selected.program, data }, expected: undefined };
}
