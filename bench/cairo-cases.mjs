import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

const fixtures = 'packages/cairo/vectors/';
const cases = JSON.parse(brotliDecompressSync(readFileSync(fixtures + 'executions.json.br')));
const proofs = JSON.parse(readFileSync(fixtures + 'proofs.json'));
const iterations = [1, 512, 4096];
const sizes = [1024, 8192];
export const suite = [
  'all_opcode_components', 'range_check_bits_96', 'range_check_bits_128', 'add_mod', 'mul_mod', 'poseidon',
  'bitwise', ...iterations.map(n => 'bitwise-iterations-' + n), ...sizes.map(n => 'bitwise-words-' + n),
  ...sizes.map(n => 'bitwise-linear-' + n),
];

export function cairoCase(fixture) {
  const pinned = cases.find(c => c.name === fixture);
  if (pinned && proofs[fixture]) return { program: pinned.program, expected: proofs[fixture] };
  if (!suite.includes(fixture)) throw Error('unknown Cairo fixture ' + fixture);
  const program = structuredClone(cases.find(c => c.name === 'bitwise').program);
  const [, axis, value] = fixture.split('-');
  const words = program.data;
  // Assert the pinned main entry and the immediate setting its loop count.
  if (words.length !== 52 || words[34] !== '0x400780017fff8000' || words[35] !== '0x32')
    throw Error('bitwise program changed');
  if (axis === 'iterations') words[35] = '0x' + Number(value).toString(16);
  else if (axis === 'linear') {
    // Insert executed two-word "ap += 0" instructions before main's return.
    const ret = words.pop();
    while (words.length < Number(value) - 1) words.push('0x40780017fff7fff', '0x0');
    words.push(ret);
  } else while (words.length < Number(value)) words.push('0x0');
  return { program };
}
