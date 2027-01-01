import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { VmOutput } from '@tstwo/cairo';
import { measureParts, publicOutput, type ProgramPart, type ProgramStream } from './proof-parts';

const checksum = (data: Uint8Array) => createHash('sha256').update(data).digest();
const blob = (n: number) => Uint8Array.of(42, n);
const verify = async ({ data }: ProgramPart, part: number) => {
  expect(data).toEqual([String(part)]);
  return { output: [BigInt(part)], bincode: blob(part), steps: part, vmMs: 1, proveMs: 2 * part,
    verifyMs: 3, upload: 4, readback: 5 };
};

function* programs(count: number): ProgramStream {
  for (let i = 1; i <= count; i++) {
    const output = yield { data: [String(i)] };
    expect(output).toEqual([BigInt(i)]);
  }
}

test('one proof keeps its original digest, multiple proofs sum actual work in order', async () => {
  const first = await measureParts(programs(1), 1, verify);
  expect(first.sha256).toBe(checksum(blob(1)).toString('hex'));
  const both = await measureParts(programs(2), 2, verify);
  expect(both).toEqual({
    parts: 2, steps: 3, vmMs: 2, proveMs: 6, verifyMs: 6, upload: 8, readback: 10, bytes: 4,
    sha256: checksum(Buffer.concat([checksum(blob(1)), checksum(blob(2))])).toString('hex'),
  });
});

test('reject incomplete, excess and failed work before returning a result', async () => {
  await rejects(measureParts(programs(1), 2, verify), /Missing proof part/);
  await rejects(measureParts(programs(2), 1, verify), /Unexpected extra proof part/);
  const visited: number[] = [];
  await rejects(measureParts(programs(3), 3, async (program, part) => {
    visited.push(part);
    if (part === 2) throw Error('Replay failed');
    return verify(program, part);
  }), /Replay failed/);
  expect(visited).toEqual([1, 2]);
});

test('only fully public integer output can carry state forward', () => {
  const result: VmOutput = {
    relocatable_memory: [[], [], [{ Int: '0x1' }, { Int: '0x2' }]],
    relocatable_trace: [], public_memory_offsets: { 2: [0, 1] }, builtins_segments: {},
  };
  expect(publicOutput(result)).toEqual([1n, 2n]);
  for (const offsets of [[], [0], [1, 0], [0, 0]])
    expect(() => publicOutput({ ...result, public_memory_offsets: { 2: offsets } })).toThrow('continuation');
  result.relocatable_memory[2]![0] = null;
  expect(() => publicOutput(result)).toThrow('continuation');
});
