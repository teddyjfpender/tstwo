import { Cairo, prime } from './book-asm';
import { partCount, programPartSize } from './part-count';

// Keep the program small even when the execution trace contains many additions.
// A backwards jump always finds the last two values and counter at AP-3..AP-1.
function fibonacci(n: number, state = [0n, 1n], final = true) {
  const c = new Cairo();
  let a = c.constant(state[0]!), b = c.constant(state[1]!);
  const advance = (count: number) => {
    for (let i = 0; i < count; ++i) [a, b] = [b, c.add(a, b)];
  };
  // An intermediate part advances the pair to F(k+n), F(k+n+1). The
  // last part only needs F(k+n), already in the second cell one step earlier.
  const batch = 32, additions = final ? Math.max(0, n - 1) : n;
  if (additions >= batch) {
    const rounds = c.constant(Math.floor(additions / batch));
    const loop = c.pc;
    advance(batch);
    c.jumpNonzero(c.addImm(rounds, -1), loop);
  }
  advance(additions % batch);
  return c.finish(final ? [n ? b : a] : [a, b]);
}

// Store two matrices in the execution segment and emit a dot product per
// output cell. Neither the dot products nor their sums are computed in JS.
function matrix(n: number, firstRow = 0, rowCount = n) {
  const c = new Cairo();
  const one = c.constant(1), two = c.constant(2);
  c.pin();
  const a = c.ap, b = a + n * n;
  c.reserve(2 * n * n);
  const initA = c.stackPointer(a), initB = c.stackPointer(b), rows = c.constant(n);
  const fill = c.pc;
  for (let k = 0; k < n; k++) {
    c.write(initA, k, one);
    c.write(initB, k, two);
  }
  c.addImm(initA, n);
  c.addImm(initB, n);
  c.jumpNonzero(c.addImm(rows, -1), fill);

  // Each slice points at its actual starting row in A and uses every row of B.
  const row = c.stackPointer(a + firstRow * n), output = c.copy(c.output), remaining = c.constant(rowCount);
  const outer = c.pc;
  const left = c.copy(row), right = c.stackPointer(b), dst = c.copy(output);
  const height = c.copy(remaining), width = c.constant(n);
  const inner = c.pc;
  let sum = c.mul(c.read(left, 0), c.read(right, 0));
  for (let k = 1; k < n; k++) {
    const product = c.mul(c.read(left, k), c.read(right, k * n));
    sum = c.add(sum, product);
  }
  c.write(dst, 0, sum);
  // Carry the five loop variables forward in their original order.
  const currentRow = c.copy(left);
  c.addImm(right, 1);
  const nextOutput = c.addImm(dst, 1), currentHeight = c.copy(height);
  c.jumpNonzero(c.addImm(width, -1), inner);
  c.addImm(currentRow, n);
  c.copy(nextOutput);
  c.jumpNonzero(c.addImm(currentHeight, -1), outer);
  return c.complete(rowCount * n);
}

// BLAKE2s IV with a 32-byte digest, no key, fanout and depth both one.
function initialState(c: Cairo, state?: bigint[]) {
  const base = c.ap;
  for (const value of state ?? [
    0x6a09e667 ^ 0x01010020, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]) c.constant(value);
  return c.stackPointer(base);
}

// The Stwo SHA fixtures use byte 0x50. Use the same deterministic input for
// BLAKE and zero-pad the last block. Each word is little-endian.
function block(c: Cairo, bytes: number, digest?: bigint[]) {
  const base = c.ap;
  for (let i = 0; i < 64; i += 4) {
    const count = Math.min(4, Math.max(0, bytes - i));
    c.constant(digest?.[i / 4] ?? (0x50505050 % (2 ** (8 * count))));
  }
  return c.stackPointer(base);
}

function blake(n: number, stateIn?: bigint[], prefix = 0, final = true) {
  const c = new Cairo();
  // BLAKE's counter includes all preceding parts. Only the last compression
  // of the whole message uses the final-block flag.
  const iv = initialState(c, stateIn), length = c.constant(prefix + n);
  const rounds = Math.max(0, Math.ceil(n / 64) - 1);
  const last = block(c, n - 64 * rounds);
  let state = iv;
  if (rounds) {
    // Full input blocks are identical. Each call still has a distinct
    // chaining state, output buffer and cumulative byte count.
    const message = n % 64 ? block(c, 64) : last;
    c.pin();
    const base = c.ap;
    c.reserve(8 * rounds);
    state = c.copy(iv);
    const dest = c.stackPointer(base), bytes = c.constant(prefix + 64), remaining = c.constant(rounds);
    const loop = c.pc;
    c.blake(bytes, state, message, dest, false);
    state = c.copy(dest);
    c.addImm(dest, 8);
    c.addImm(bytes, 64);
    c.jumpNonzero(c.addImm(remaining, -1), loop);
  }
  c.blake(length, state, last, c.output, final);
  return c.complete(8);
}

function blakeChain(n: number, digest?: bigint[]) {
  const c = new Cairo();
  const iv = initialState(c), bytes = c.constant(32), zero = c.constant(0);
  const seed = block(c, 32, digest);
  c.pin();
  let message = seed;
  if (n) {
    const base = c.ap;
    c.reserve(16 * n);
    message = c.copy(seed);
    const dest = c.stackPointer(base), remaining = c.constant(n);
    const loop = c.pc;
    c.blake(bytes, iv, message, dest, true);
    // The new digest is the first half of the next 64-byte block.
    for (let i = 8; i < 16; i++) c.write(dest, i, zero);
    message = c.copy(dest);
    c.addImm(dest, 16);
    c.jumpNonzero(c.addImm(remaining, -1), loop);
  }
  return c.finish(Array.from({ length: 8 }, (_, i) => c.read(message, i)));
}

/**
 * Compile a deterministic, hint-free Cairo Zero benchmark. Public output
 * (segment 2) contains F(n) as one felt, the row-major n×n product, or
 * eight little-endian u32 words of the BLAKE2s-256 digest.
 */
export function bookProgram(id: string, n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid benchmark size');
  if (id === 'fib' && n <= 262144) return fibonacci(n);
  if (id === 'mat-mul' && n >= 1 && n <= 48) return matrix(n);
  if (id === 'blake' && n <= 262144) return blake(n);
  if (id === 'blake-chain' && n <= 16384) return blakeChain(n);
  throw Error('Unsupported benchmark or input size');
}

function checkState(state: bigint[], width: number, limit: bigint) {
  if (!Array.isArray(state) || state.length !== width) throw Error('Invalid continuation length');
  for (const value of state)
    if (typeof value !== 'bigint' || value < 0n || value >= limit) throw Error('Invalid continuation value');
}

/**
 * Pass each program's verified public output (segment 2) to next(). Fibonacci
 * carries two consecutive felts. The BLAKE byte stream carries the raw state,
 * whereas a hash chain carries the preceding digest. Matrix slices are
 * independent and their public outputs concatenate in row-major order.
 */
export function* programParts(axis: string, n: number): Generator<ReturnType<Cairo['complete']>, void, bigint[]> {
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid benchmark size');
  const parts = partCount(axis, n);
  if (parts === 1 || n === 0) {
    yield bookProgram(axis, n);
    return;
  }
  if (axis === 'mat-mul') {
    const rows = n / parts;
    for (let i = 0; i < parts; i++) yield matrix(n, i * rows, rows);
    return;
  }
  if (axis !== 'fib' && axis !== 'blake' && axis !== 'blake-chain') throw Error('Unsupported benchmark');
  const max = { fib: 4194304, blake: 262144, 'blake-chain': 16384 };
  if (n > max[axis]) throw Error('Input exceeds the benchmark range');
  const limit = programPartSize[axis];
  let state: bigint[] | undefined;
  for (let i = 0; i < parts; i++) {
    const offset = i * limit, size = Math.min(limit, n - offset), final = i === parts - 1;
    if (axis === 'fib') state = yield fibonacci(size, state, final);
    else if (axis === 'blake') state = yield blake(size, state, offset, final);
    else state = yield blakeChain(size, state);
    if (final) return;
    if (axis === 'fib') checkState(state, 2, prime);
    else checkState(state, 8, 1n << 32n);
  }
}
