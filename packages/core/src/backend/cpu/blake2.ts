import { blake2s } from '../../vcs/digests';

export type Blake2sHash = Uint8Array; // Represents a 32-byte hash

// Helper function to concatenate Uint8Arrays
function concatUint8Arrays(arrays: Uint8Array[]): Uint8Array {
    let totalLength = 0;
    for (const arr of arrays) {
        totalLength += arr.length;
    }
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const arr of arrays) {
        result.set(arr, offset);
        offset += arr.length;
    }
    return result;
}

// Helper function to convert an array of numbers to a little-endian Uint8Array
function numbersToLEUint8Array(nums: number[]): Uint8Array {
    const bytes = new Uint8Array(nums.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < nums.length; i++) {
        view.setUint32(i * 4, nums[i]!, true); // true for little-endian
    }
    return bytes;
}

export function commitOnLayer(
  logSize: number,
  prevLayer: Blake2sHash[] | undefined, // Each Blake2sHash is Uint8Array(32)
  columns: readonly (readonly number[])[], // Each inner array is a column, numbers are BaseField like.
): Blake2sHash[] {
  const size = 1 << logSize;
  const result: Blake2sHash[] = new Array(size);

  for (let i = 0; i < size; i++) {
    let message: Uint8Array;

    if (prevLayer) {
      // Internal node: hash of two children
      if (prevLayer[2 * i]!.length !== 32 || prevLayer[2 * i + 1]!.length !== 32) {
        throw new Error("Child hashes must be 32 bytes long.");
      }
      message = concatUint8Arrays([prevLayer[2 * i]!, prevLayer[2 * i + 1]!]);
    } else {
      // Leaf node: hash of column data
      const leafNumbers: number[] = [];
      for (const column of columns) {
        leafNumbers.push(column[i]! >>> 0); // Ensure it's a u32
      }
      message = numbersToLEUint8Array(leafNumbers);
    }
    
    result[i] = blake2s(message);
  }
  return result;
}
