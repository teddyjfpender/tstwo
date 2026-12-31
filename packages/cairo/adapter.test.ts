import { test, expect } from 'bun:test';
import { adaptCairo, encodeCairoInput, type VmOutput } from './adapter';
import { assertProgram } from './proof';

function output(): VmOutput {
  const pc = (offset: number) => ({ segment_index: 0, offset });
  return {
    relocatable_trace: [
      { pc: pc(0), ap: 2, fp: 2 },
      { pc: pc(2), ap: 13, fp: 2 },
    ],
    relocatable_memory: [
      [{ Int: '0x40780017fff7fff' }, { Int: '0xb' }, { Int: '0x10780017fff7fff' }, { Int: '0x0' }],
      [null, { RelocatableValue: pc(2) }, { Int: '0x1000000000000000000' }],
      [{ Int: '0x7' }],
    ],
    public_memory_offsets: { 0: [0, 1, 2, 3], 1: [1] },
    builtins_segments: { 2: 'range_check' },
  };
}
test('relocation preserves full-width integers, builtin padding and trace boundaries', () => {
  const vm = output();
  const witness = adaptCairo(vm);
  expect(vm.relocatable_memory[2]!.length).toBe(1);
  expect(witness.public_memory_addresses).toEqual([1, 2, 3, 4, 6]);
  expect(witness.builtins_segments.range_check_bits_128).toEqual({ begin_addr: 8, stop_ptr: 24 });
  expect(witness.state_transitions.casm_states_by_opcode.add_ap_opcode).toEqual([
    { pc: 1, ap: 7, fp: 7 },
  ]);
  expect(witness.state_transitions.final_state).toEqual({ pc: 3, ap: 18, fp: 7 });
  expect(witness.memory.f252_values).toEqual([[0, 0, 256, 0, 0, 0, 0, 0]]);
  expect(witness.memory.address_to_id.slice(8)).toEqual(Array(16).fill(5));
  expect(encodeCairoInput(witness)).toContain('"small_max":4722366482869645213695');
});
test('malformed VM output fails before invoking the prover', () => {
  const bad = output();
  bad.relocatable_memory[0]![0] = { Int: '0x20000000000000000' };
  expect(() => adaptCairo(bad)).toThrow('invalid Cairo extension');
  bad.relocatable_memory[0]![0] = { Int: "0x10580017fff7fff" };
  expect(() => adaptCairo(bad)).toThrow("invalid jump");
  const seg = output();
  seg.relocatable_memory[2]![0] = null;
  expect(() => adaptCairo(seg)).toThrow('invalid builtin segment');
  const felt = output();
  felt.relocatable_memory[1]![0] = { Int: String(1n << 252n) };
  expect(() => adaptCairo(felt)).toThrow('noncanonical Cairo felt');
  const invalid = output();
  invalid.public_memory_offsets[0]!.push(4);
  expect(() => adaptCairo(invalid)).toThrow('public address out of bounds');
});
test('the public Cairo program is bound limb for limb', () => {
  const program = (v: string) => Buffer.from(JSON.stringify({ data: [v] }));
  const proof = Buffer.from(
    JSON.stringify({
      claim: { public_data: { public_memory: { program: [[0, [7, 0, 1, 0, 0, 0, 0, 0]]] } } },
    }),
  );
  assertProgram(program('0x10000000000000007'), proof);
  expect(() => assertProgram(program('0x10000000000000008'), proof)).toThrow('wrong Cairo program');
});
