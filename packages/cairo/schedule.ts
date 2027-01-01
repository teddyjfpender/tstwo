import components from '#cairo-components';
import { compile, type Expr, check, P } from '@tstwo/core/protocol';

type Formula = number | string | ['+' | '-' | '*', Formula, Formula];
export type Rule = [
  string,
  number,
  boolean,
  Record<string, Formula>,
  Formula[],
  [string, Formula, Formula[]][],
];
export type RowProgram = [string, [string, ...number[]][], number[], Record<string, number[]>];
const [rules, rows]: [Rule[], RowProgram[]] = components;
const definitions = new Map(rules.map((r) => [r[0], r]));
export const rowPrograms = new Map(rows.map((r) => [r[0], r]));

// The upstream table generators are generic over log heights. Instantiate
// their relation arguments from the actual table shape in the statement.
function table(name: string, log: number): Rule {
  const seq = 'seq_' + log;
  if (name === 'addresses')
    return [
      name,
      16,
      true,
      {},
      [],
      Array.from({ length: 8 }, (_, i) => [
        'MemoryAddressToId',
        ['-', 0, 't' + (i * 2 + 1)],
        [['+', seq, 1 + i * 2 ** log], 't' + 2 * i],
      ]),
    ];
  if (name === 'big' || name === 'small') {
    const n = name === 'big' ? 28 : 8;
    const r: Rule = [name, n + 1, n === 28, {}, [], []];
    for (let i = 0; i < n; i += 2) r[5].push(['RangeCheck_9_9', 1, ['t' + i, 't' + (i + 1)]]);
    r[5].push([
      'MemoryIdToBig',
      ['-', 0, 't' + n],
      [n === 28 ? ['+', seq, 0x40000000] : seq, ...Array.from({ length: n }, (_, i) => 't' + i)],
    ]);
    return r;
  }
  check(name.startsWith('rc_'), 'unknown component ' + name);
  const suffix = name.slice(3),
    bits = suffix.split('_');
  return [
    name,
    1,
    false,
    {},
    [],
    [
      [
        'RangeCheck_' + suffix,
        ['-', 0, 't0'],
        bits.length === 1 ? [seq] : bits.map((_, i) => 'range_check_' + suffix + '_column_' + i),
      ],
    ],
  ];
}
export function cairoProgram(name: string, log: number, start = 0) {
  const [, width, pairs, variables, constraints, relations] = definitions.get(name) ?? table(name, log);
  return compile({
    logSize: () => log,
    maxConstraintLogDegreeBound: () => log + 1,
    lookupBatchSize: pairs ? 2 : 1,
    evaluate(row) {
      const env = new Map<string, Expr>();
      // The generated formulas repeat many limb products. Share registers
      // within this component, preserving the order of reads and constraints.
      const shared = new Map<string | number, Expr>();
      for (let j = 0; j < width; j++) env.set('t' + j, row.nextTraceMask());
      function expr(f: Formula): Expr {
        if (typeof f === 'string') {
          if (!env.has(f))
            env.set(
              f,
              variables[f] !== undefined
                ? expr(variables[f])
                : row.preprocessed(f === 'seq_13' ? 'seq_' + log : f),
            );
          return env.get(f)!;
        }
        if (typeof f === 'number') {
          const n = f === 123456789 ? start : f % P;
          if (!shared.has(n)) shared.set(n, row.constant(n));
          return shared.get(n)!;
        }
        const op = f[0], a = expr(f[1]), b = expr(f[2]);
        const key = op !== '-' && a.id > b.id ? b.id + op + a.id : a.id + op + b.id;
        if (!shared.has(key)) shared.set(key, op === '+' ? a.add(b) : op === '-' ? a.sub(b) : a.mul(b));
        return shared.get(key)!;
      }
      for (const f of constraints) {
        const x = expr(f);
        if (x.degree > 3) throw Error(name + ' ' + x.degree);
        row.addConstraint(x);
      }
      for (const [id, m, args] of relations) row.addRelation(id, args.map(expr), expr(m));
    },
  });
}
