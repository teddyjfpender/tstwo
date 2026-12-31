import { Block } from '../stark/hash';
import { IV, round } from './blake2s_ref';

// Leave the last block pending, including when an update ends on a boundary.
abstract class Stream {
  protected bytes = new Uint8Array(64);
  protected used = 0;
  protected abstract flush(): void;
  update(input: Uint8Array) {
    for (let i = 0; i < input.length;) {
      if (this.used === 64) {
        this.flush();
        this.used = 0;
        this.bytes.fill(0);
      }
      const n = Math.min(input.length - i, 64 - this.used);
      this.bytes.set(input.subarray(i, i + n), this.used);
      this.used += n;
      i += n;
    }
    return this;
  }
  protected words() {
    const view = new DataView(this.bytes.buffer);
    return Array.from({ length: 16 }, (_, i) => view.getUint32(i * 4, true));
  }
}

export class Blake2Stream extends Stream {
  private block = new Block();
  private length = 0;
  private out = new Uint8Array(32);
  protected flush(last = false) {
    this.length += this.used;
    const view = new DataView(this.bytes.buffer);
    for (let j = 0; j < 16; j++) this.block.words[j] = view.getUint32(j * 4, true);
    this.block.write(this.length, new DataView(this.out.buffer), 0, last);
  }
  digest() {
    this.flush(true);
    return this.out;
  }
}
export const blake2s = (input: Uint8Array) => new Blake2Stream().update(input).digest();

// Unkeyed BLAKE3-256. A root output uses counter zero and the ROOT flag.
const permutation = [2,6,3,10,7,0,4,13,1,11,12,5,9,14,15,8];
function compress(cv: readonly number[], words: number[], chunk: number, len: number, flags: number) {
  const v = [...cv, ...IV.slice(0, 4), chunk >>> 0, Math.floor(chunk / 2 ** 32), len, flags];
  for (let i = 0; i < 7; i++) {
    round(v, words, 0);
    words = permutation.map(j => words[j]!);
  }
  return v.slice(0, 8).map((x, i) => (x ^ v[i + 8]!) >>> 0);
}
export class Blake3Stream extends Stream {
  private stack: number[][] = [];
  private cv = [...IV];
  private chunk = 0;
  private block = 0;
  private leaf(end: boolean, root: boolean) {
    const flags = (this.block === 0 ? 1 : 0) | (end ? 2 : 0) | (root ? 8 : 0);
    return compress(this.cv, this.words(), this.chunk, this.used, flags);
  }
  protected flush() {
    let value = this.leaf(this.block === 15, false);
    if (++this.block < 16) {
      this.cv = value;
      return;
    }
    for (let n = ++this.chunk; n % 2 === 0; n /= 2)
      value = compress(IV, [...this.stack.pop()!, ...value], 0, 64, 4);
    this.stack.push(value);
    this.block = 0;
    this.cv = [...IV];
  }
  digest() {
    let value = this.leaf(true, !this.stack.length);
    while (this.stack.length) {
      const left = this.stack.pop()!;
      value = compress(IV, [...left, ...value], 0, 64, this.stack.length ? 4 : 12);
    }
    const out = new DataView(new ArrayBuffer(32));
    value.forEach((x, i) => out.setUint32(i * 4, x, true));
    return new Uint8Array(out.buffer);
  }
}
