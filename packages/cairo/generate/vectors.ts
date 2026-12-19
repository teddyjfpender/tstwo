// Keep executable program fields and hashes of independent Rust outputs.
// No reference trace or proof is loaded by the standalone prover.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync } from 'node:zlib';
const [ref, tmp] = process.argv.slice(2);
const cases = [
  'range_check_bits_128',
  'range_check_bits_96',
  'bitwise',
  'add_mod',
  'mul_mod',
  'poseidon',
  'pedersen',
  'all_opcode_components',
  'all_builtins',
];
const result = cases.map((name) => {
  const dir = 'test_prove_verify_' + name + (name.startsWith('all') ? '' : '_builtin');
  const { data, prime, builtins, identifiers, hints } = JSON.parse(
    readFileSync(ref + '/test_data/' + dir + '/compiled.json', 'utf8'),
  );
  const program = {
    data,
    prime,
    builtins,
    identifiers: Object.fromEntries(
      ['__main__.__start__', '__main__.__end__'].map((k) => [k, { pc: identifiers[k].pc }]),
    ),
    hints: Object.fromEntries(
      Object.keys(hints).map((k) => [k, hints[k].map(({ code }: { code: string }) => ({ code }))]),
    ),
  };
  const hash = (suffix: string) =>
    createHash('sha256')
      .update(readFileSync(tmp + '/' + name + suffix))
      .digest('hex');
  return { name, program, vm: hash('.vm'), claim: hash('.adapt.claim'), trace: hash('.adapt.trace') };
});
writeFileSync('packages/cairo/vectors/executions.json.br', brotliCompressSync(JSON.stringify(result)));
