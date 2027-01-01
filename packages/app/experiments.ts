import { bookPoint, bookSweeps } from './book-sweeps';
import { partCount } from './part-count';
import { sweepPoint, sweeps } from './sweep';

export function experiment(axis: string) {
  return bookSweeps[axis] ?? sweeps[axis];
}

export function inputPoint(id: string) {
  return bookPoint(id) ?? sweepPoint(id);
}

/** Only select a contiguous range of actual input sizes, including both ends. */
export function rangeSizes(axis: string, first?: number, last?: number) {
  const { sizes } = experiment(axis)!;
  const start = first === undefined ? 0 : sizes.indexOf(first);
  const end = last === undefined ? sizes.length - 1 : sizes.indexOf(last);
  return start < 0 || end < start ? sizes.slice() : sizes.slice(start, end + 1);
}

export function sweepIds(axis: string, sizes = experiment(axis)!.sizes) {
  const prefix = bookSweeps[axis] ? 'book' : 'bitwise';
  return sizes.map(n => prefix + '-' + axis + '-' + n);
}

export function proofsPerRun(id: string) {
  const input = bookPoint(id);
  return input ? partCount(input.axis, input.size) : 1;
}

export function inputName(axis: string, size: number) {
  const unit = experiment(axis)!.unit;
  if (axis === 'mat-mul') return size + ' × ' + size;
  return size.toLocaleString('en-US') + ' ' + (size === 1 ? (unit === 'hashes' ? 'hash' : unit.slice(0, -1)) : unit);
}

const labels: Record<string, string> = {
  fib: 'Fibonacci iterations', sha2: 'Message length (bytes)', sha3: 'Message length (bytes)',
  blake: 'Message length (bytes)', 'sha2-chain': 'Chained hashes', 'sha3-chain': 'Repeated hashes',
  'blake-chain': 'Chained hashes', 'mat-mul': 'Matrix side length (n × n)', ec: 'Point doublings',
  words: 'Padded program length (words)', linear: 'Program length (words)', iterations: 'Loop iterations',
};

export function inputLabel(axis: string) {
  return labels[axis] ?? 'Input size';
}
