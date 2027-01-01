import { expect, test } from 'bun:test';
import { Tree, verifyTree, type Positions, type Rows } from '../../src/stark/merkle';

test('packed verification preserves mixed-height sibling order and ignores repeated queries', () => {
  const rows: Rows = new Map([
    [6, i => [i, 2 * i, 3 * i]],
    [4, i => [64 - i]],
    [2, i => [7, 1 + i]],
  ]);
  const tree = new Tree(6, rows);
  const positions: Positions = new Map([[6, [61, 21, 0, 1, 21, 37]], [4, [2, 15, 9, 2]], [2, [1]]]);
  const proof = tree.open(positions);
  expect(proof).toEqual(tree.open(new Map([[6, [0, 1, 21, 37, 61]], [4, [2, 9, 15]], [2, [1]]])));
  const verify = (siblings: Uint8Array[]) => verifyTree(tree.root, 6, rows, positions, siblings);
  verify(proof);
  expect(() => verify(proof.slice(1))).toThrow('missing Merkle sibling');
  expect(() => verify([...proof, proof[0]!])).toThrow('invalid Merkle opening');
  expect(() => verify([proof[0]!.subarray(1), ...proof.slice(1)])).toThrow('missing Merkle sibling');
  expect(() => verify([proof[1]!, proof[0]!, ...proof.slice(2)])).toThrow('invalid Merkle opening');
});

test('openings can start below the leaves and must reach the expected root', () => {
  const rows: Rows = new Map([[5, i => [i]], [3, i => [2 * i]]]);
  const tree = new Tree(5, rows);
  const positions: Positions = new Map([[3, [1, 2, 3, 6]]]);
  const proof = tree.open(positions);
  verifyTree(tree.root, 5, rows, positions, proof);
  expect(() => verifyTree(tree.root, 5, rows, new Map(), [])).toThrow('invalid Merkle opening');
  for (const invalid of [[8], [-1], [0.5], [0, NaN, 5]]) {
    const queries: Positions = new Map([[3, invalid]]);
    expect(() => tree.open(queries)).toThrow('invalid Merkle position');
    expect(() => verifyTree(tree.root, 5, rows, queries, proof)).toThrow('invalid Merkle position');
  }
});
