/** Bounded browser inputs. The historical CPU report has its own larger domain. */
export const bookSweeps: Record<string, {title: string; unit: string; sizes: number[]; description: string}> = {
  fib: {
    title: 'Fibonacci', unit: 'iterations', sizes: [2048, 4096, 8192, 16384, 32768, 65536],
    description: 'Compute the nth Fibonacci number in the Cairo field, starting from 0 and 1.',
  },
  sha2: {
    title: 'SHA-256', unit: 'bytes', sizes: [32, 64, 128, 256, 512],
    description: 'Hash one message filled with the byte 0x50.',
  },
  'sha2-chain': {
    title: 'SHA-256 chain', unit: 'hashes', sizes: [1, 2, 4, 8],
    description: 'Hash a 32-byte seed, then hash the previous digest each round.',
  },
  sha3: {
    title: 'Keccak-256', unit: 'bytes', sizes: [32, 64, 128, 256, 512],
    description: 'Hash a message of little-endian 64-bit ones. The book calls this SHA3.',
  },
  'sha3-chain': {
    title: 'Keccak-256 chain', unit: 'hashes', sizes: [1, 2, 4, 8],
    description: 'Repeat Keccak on the same 32-byte seed, as in the book’s Stwo SHA3-chain code.',
  },
  blake: {
    title: 'BLAKE2s-256', unit: 'bytes', sizes: [256, 512, 1024, 2048, 4096],
    description: 'Hash a single message using the Cairo BLAKE compression opcode.',
  },
  'blake-chain': {
    title: 'BLAKE2s-256 chain', unit: 'hashes', sizes: [8, 16, 32, 64, 128],
    description: 'Apply BLAKE2s-256 repeatedly, starting with a 32-byte seed.',
  },
  'mat-mul': {
    title: 'Matrix multiplication', unit: 'rows', sizes: [2, 4, 8, 16, 32],
    description: 'Multiply two n × n matrices filled with ones and twos.',
  },
  ec: {
    title: 'secp256k1 doubling', unit: 'doublings', sizes: [16, 32, 64, 128, 256],
    description: 'Double the secp256k1 generator n times. The book calls this elliptic curve addition.',
  },
};

const points = new Map<string, { axis: string; size: number }>();
for (const [axis, { sizes }] of Object.entries(bookSweeps))
  for (const size of sizes) points.set(`book-${axis}-${size}`, { axis, size });

export function bookPoint(id: string) {
  return points.get(id);
}
