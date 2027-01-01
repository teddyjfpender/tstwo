const powers = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, i) => 2 ** (first + i));

/** Input sizes from the zkSecurity workloads. All execution happens in the browser. */
export const bookSweeps: Record<string, {title: string; unit: string; sizes: number[]; description: string}> = {
  fib: {
    title: 'Fibonacci', unit: 'iterations', sizes: powers(15, 22),
    description: 'Compute the nth Fibonacci number in the Cairo field, starting from 0 and 1.',
  },
  sha2: {
    title: 'SHA-256', unit: 'bytes', sizes: powers(8, 19),
    description: 'Hash one message filled with the byte 0x50.',
  },
  'sha2-chain': {
    title: 'SHA-256 chain', unit: 'hashes', sizes: powers(3, 15),
    description: 'Hash a 32-byte seed, then hash the previous digest each round.',
  },
  sha3: {
    title: 'Keccak-256', unit: 'bytes', sizes: powers(8, 19),
    description: 'Hash a message of little-endian 64-bit words equal to one.',
  },
  'sha3-chain': {
    title: 'Keccak-256 chain', unit: 'hashes', sizes: powers(3, 15),
    description: 'Repeat Keccak on the same 32-byte seed each round.',
  },
  blake: {
    title: 'BLAKE2s-256', unit: 'bytes', sizes: powers(11, 18),
    description: 'Hash a single message using the Cairo BLAKE compression opcode.',
  },
  'blake-chain': {
    title: 'BLAKE2s-256 chain', unit: 'hashes', sizes: powers(7, 14),
    description: 'Apply BLAKE2s-256 repeatedly, starting with a 32-byte seed.',
  },
  'mat-mul': {
    title: 'Matrix multiplication', unit: 'rows', sizes: powers(2, 7),
    description: 'Multiply two n × n matrices filled with ones and twos.',
  },
  ec: {
    title: 'secp256k1 doubling', unit: 'doublings', sizes: powers(8, 15),
    description: 'Double the public secp256k1 generator n times.',
  },
};

const points = new Map<string, { axis: string; size: number }>();
for (const [axis, { sizes }] of Object.entries(bookSweeps))
  for (const size of sizes) points.set(`book-${axis}-${size}`, { axis, size });

export function bookPoint(id: string) {
  return points.get(id);
}
