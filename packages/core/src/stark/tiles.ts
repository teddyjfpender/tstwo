import type { Arithmetic } from './plan';
export type Pass = [number, number, number, number];
export type Copy = [Uint32Array, number, number, number];
type Submit = (
  kind: number,
  out: Uint32Array,
  input: Uint32Array,
  passes: Pass[],
  count: number,
  arena?: number,
  inputs?: Copy[],
  save?: Copy[],
  previous?: Copy[],
) => Promise<void>;

// Tile along rows, never across sample groups. Each tile is independent.
// Read back only the four output limbs and (for FRI) the opening frontier.
export async function compute(
  job: Arithmetic,
  limit: number,
  lowMemory: boolean,
  submit: Submit,
  resident?: (col: Uint32Array) => boolean,
) {
  if (job.kind === 'scan') {
    const n = job.n,
      blocks = n / 128;
    const words = 4 * (n + blocks);
    if (lowMemory || n < 128 || words > limit || blocks > 65535) return false;
    const input = new Uint32Array(4 + 4 * n);
    input.set(job.shift);
    job.cols.forEach((col, h) => input.set(col, 4 + h * n));
    const output = new Uint32Array(4 * n);
    const log = Math.log2(n);
    const columns = job.cols.map((_, h) => output.subarray(n * h, n * (h + 1)));
    await submit(
      5,
      output,
      input,
      [
        [blocks, n, log, 0],
        [1, n, log, 1],
        [n, n, log, 2],
      ],
      1,
      4 * words,
      [],
      columns.map((v, h): Copy => [v, 0, h * n, n]),
    );
    job.out.push(...columns);
    return true;
  }
  const header: number[] = [];
  let width: number;
  switch (job.kind) {
    case 'air':
      header.push(...job.shift, 0);
      for (const row of job.coefficients) for (const q of row) header.push(...q);
      for (const w of job.weights) header.push(...w);
      width = job.cols.length + 4;
      break;
    case 'quotient':
      for (const g of job.groups) {
        header.push(...g.x, ...g.y, ...g.slope, ...g.intercept, ...g.power, g.cols.length);
        g.cols.forEach((col, i) => header.push(...g.weights[i]!, col));
      }
      width = job.cols.length + 2;
      break;
    case 'fold':
      header.push(...job.alpha, ...job.alpha2);
      width = 18;
  }
  let n = Math.min(job.n, lowMemory ? 16384 : 1048576, job.kind === 'air' ? job.block : job.n);
  while (n >= 128 && (header.length + n * width > limit || 20 * n > limit)) n /= 2;
  if (n < 128) return false;
  const input = new Uint32Array(header.length + n * width);
  input.set(header);
  const output = new Uint32Array(n * (job.kind === 'fold' ? 4.125 : 4));
  for (let start = 0; start < job.n; start += n) {
    const inputs: Copy[] = [];
    let at = header.length;
    const put = (v: Uint32Array, stride = 1) => {
      if (resident?.(v)) inputs.push([v, start * stride, at, n * stride]);
      else input.set(v.subarray(start * stride, (start + n) * stride), at);
      at += n * stride;
    };
    switch (job.kind) {
      case 'air': {
        input[4] = job.inverse(start);
        for (const col of job.cols) put(col);
        const previous: Copy[] = [];
        for (const [h, col] of job.cols.slice(-4).entries()) {
          if (resident?.(col)) {
            if (job.n !== job.block * 2) return false;
            previous.push([col, start, at + n * h, n]);
          } else for (let i = 0; i < n; i++) input[at + n * h + i] = col[job.previous(start + i)]!;
        }
        await submit(
          2,
          output,
          input,
          [[n, job.fixed, job.coefficients.length, job.step]],
          1,
          undefined,
          inputs,
          job.out.map((v, h): Copy => [v, start, h * n, n]),
          previous,
        );
        if (!resident?.(job.out[0]!))
          job.out.forEach((col, h) => col.set(output.subarray(n * h, n * (h + 1)), start));
        break;
      }
      case 'quotient': {
        put(job.x);
        put(job.y);
        for (const col of job.cols) put(col);
        await submit(
          3,
          output,
          input,
          [[n, job.groups.length, header.length, 0]],
          1,
          output.byteLength + 4,
          inputs,
          [[job.out, 4 * start, 0, 4 * n]],
        );
        if (resident?.(job.out)) break;
        for (let k = 0; k < output.length; k += 4)
          if (output[k] === 2147483647) throw Error('zero denominator');
        job.out.set(output, 4 * start);
        break;
      }
      case 'fold': {
        put(job.line, 8);
        put(job.circle, 8);
        put(job.x);
        put(job.y);
        const passes: Pass[] = [[n, +!!job.line.length, +job.hasCircle, +!!job.circle.length]];
        for (let k = 0; k < 7; k++) passes.push([n >> k, k ? 0 : 4, k ? 16 : 0, 0x80000000 + 4 * n - n / 8]);
        await submit(4, output, input, passes, 1, 20 * n * 4, inputs, [[job.out, 4 * start, 0, 4 * n]]);
        if (!resident?.(job.out)) job.out.set(output.subarray(0, 4 * n), 4 * start);
        job.frontier.set(new Uint8Array(output.buffer, 16 * n, n / 2), start / 2);
        break;
      }
    }
  }
  return true;
}
