import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { QM31 } from '../../packages/core/src/fields/qm31';

export type Words = [number, number, number, number];
export const secure = (words: Words) => QM31.from_u32_unchecked(...words);
export const limbs = (q: QM31) => q.to_m31_array().map(m => m.value);

type Vector<Inputs, K extends keyof Inputs> = {
  [Op in K]: { operation: Op; inputs: Inputs[Op]; intermediates: unknown; output: unknown }
}[K];

// A missing operation, an unknown one, or a truncated fixture fails the suite.
// Every case compares the entire encoded output, including the order of bytes.
export function vectors<Inputs>(
  name: string, modulus: bigint | number, count: number,
  operations: { [K in keyof Inputs]: (inputs: Inputs[K], intermediates: unknown) => unknown },
) {
  const path = new URL('../../test-vectors/' + name + '-test-vectors.json', import.meta.url);
  // Rust serializes these u64 products as bare integers. Read the source
  // token so that adjacent products above 2^53 cannot compare equal.
  const products = new Set(['product_u64', 'ac', 'ad', 'bc', 'bd']);
  const fixture: { field_modulus: string | number; test_vectors: Vector<Inputs, keyof Inputs>[] } =
    JSON.parse(readFileSync(path, 'utf8'), (key, value: unknown, context?: { source?: string }) => {
      if (!products.has(key)) return value;
      if (!context?.source) throw Error('Expected an integer token for ' + key);
      return BigInt(context.source);
    });
  test(name + ' Rust vectors', () => {
    expect(BigInt(fixture.field_modulus)).toBe(BigInt(modulus));
    expect(fixture.test_vectors).toHaveLength(count);
    const seen = new Set<string>();
    function check<K extends keyof Inputs>(v: Vector<Inputs, K>, index: number) {
      const operation = String(v.operation);
      expect(Object.hasOwn(operations, operation), operation).toBeTrue();
      seen.add(operation);
      const result = operations[v.operation](v.inputs, v.intermediates);
      expect(result, name + '.' + operation + ' vector ' + index).toEqual(v.output);
    }
    fixture.test_vectors.forEach(check);
    expect([...seen].sort()).toEqual(Object.keys(operations).sort());
  });
}
