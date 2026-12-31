import { test, expect } from 'bun:test';
import { blake2s } from '@noble/hashes/blake2.js';
import { Queries } from '../src/queries';
import { Tree, verifyTree, type Rows } from '../src/stark/merkle';

const seed = Number(process.env.SEED ?? 37293), runs = Number(process.env.RUNS ?? 32);
if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(runs) || runs < 1) throw Error('invalid SEED or RUNS');
function random() {
  let state = seed;
  return (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state * n / 2 ** 32);
  };
}

test(`query state machine, SEED=${seed} RUNS=${runs}`, () => {
  const draw = random();
  for (let i = 0; i < runs; i++) {
    let log = draw(32);
    const words = Array.from({length: draw(48)}, () => draw(2 ** 32));
    let cursor = 0;
    let actual = Queries.generate({ draw_random_bytes() {
      // Nonzero view offset, variable packet boundaries and a partial trailing word.
      const packet = new Uint8Array(4 * (1 + draw(8)) + 2);
      const view = new DataView(packet.buffer);
      for (let j = 1; j + 4 <= packet.length; j += 4)
        view.setUint32(j, words[cursor++] ?? 0, true);
      return packet.subarray(1);
    }}, log, words.length);
    for (let step = 0; step < 12; step++) {
      const expected = [...new Set(words.map(v => v % 2 ** log))].sort((a,b) => a - b);
      expect([...actual]).toEqual(expected);
      expect(actual.log_domain_size).toBe(log);
      expect(actual.length).toBe(expected.length);
      const action = draw(3);
      if (action === 0) actual = actual.clone();
      else if (action === 1) actual = Queries.fromJSON(actual.toJSON());
      else {
        const folds = draw(log + 1);
        actual = actual.fold(folds);
        log -= folds;
        for (let j = 0; j < words.length; j++) words[j] = Math.floor(words[j]! / 2 ** folds);
      }
      expect(actual.equals(actual.clone())).toBeTrue();
    }
  }
});

test(`partitioned Merkle frontier vs independent BLAKE2s tree, SEED=${seed} RUNS=${runs}`, () => {
  const draw = random();
  for (let i = 0; i < runs; i++) {
    const log = 1 + draw(7), keep = draw(log + 1);
    const rows: Rows = new Map();
    let level: Uint8Array[] = [];
    for (let l = log; l >= 0; l--) {
      const width = l === log ? 1 + draw(18) : draw(4);
      const values = Array.from({length: 2 ** l}, () => Uint32Array.from({length: width}, () => draw(2147483647)));
      if (width) rows.set(l, j => values[j]!);
      level = values.map((row, j) => {
        const bytes = new Uint8Array(row.byteLength + (level.length ? 64 : 0));
        if (level.length) {
          bytes.set(level[2*j]!);
          bytes.set(level[2*j+1]!, 32);
        }
        const view = new DataView(bytes.buffer);
        row.forEach((v,k) => view.setUint32(bytes.length - row.byteLength + 4*k, v, true));
        return blake2s(bytes);
      });
    }
    const roots = new Uint8Array(32 * 2 ** keep), split = draw(2 ** keep + 1);
    Tree.fillFrontier(log, keep, rows, roots, split);
    Tree.fillFrontier(log, keep, rows, roots, 0, split);
    const tree = Tree.fromFrontier(log, keep, rows, roots);
    const positions = new Map([[log, [draw(2 ** log)]], [log - 1, [draw(2 ** (log - 1))]]]);
    expect(tree.root).toEqual(level[0]!);
    const witness = tree.open(positions);
    const stored = new Tree(log, rows, 'blake2s', log, (_, bytes) => bytes.slice());
    const bounded = new Tree(log, rows, 'blake2s', log, { keep, allocate: n => new Uint32Array(n) });
    expect(stored.root).toEqual(level[0]!);
    expect(bounded.root).toEqual(level[0]!);
    expect(witness).toEqual(stored.open(positions));
    expect(witness).toEqual(bounded.open(positions));
    verifyTree(tree.root, log, rows, positions, witness);
  }
});
