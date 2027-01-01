import { P, addM31, subM31, mulM31 } from '../fields/m31';
import { check, plus, minus, times, type Q } from './math';

const opcode = { input: 0, const: 1, add: 2, sub: 3, mul: 4 } as const;
type Op = keyof typeof opcode;
type Instruction = [Op, number, number];

/** Algebraic expressions are recorded once, then evaluated over M31 and QM31. */
export class Expr {
  constructor(
    private readonly ops: Instruction[],
    readonly id: number,
    readonly degree: number,
  ) {}
  belongsTo(ops: Instruction[]) {
    return this.ops === ops;
  }
  clone() {
    return this;
  }
  private binary(op: 'add' | 'sub' | 'mul', rhs: Expr): Expr {
    check(this.ops === rhs.ops, 'unrelated AIR expressions');
    const degree = op === 'mul' ? this.degree + rhs.degree : Math.max(this.degree, rhs.degree);
    return new Expr(this.ops, this.ops.push([op, this.id, rhs.id]) - 1, degree);
  }
  add(rhs: Expr) {
    return this.binary('add', rhs);
  }
  sub(rhs: Expr) {
    return this.binary('sub', rhs);
  }
  mul(rhs: Expr) {
    return this.binary('mul', rhs);
  }
  square() {
    return this.mul(this);
  }
}

export interface Row {
  /** Consume a new column, at the current row. */
  nextTraceMask(): Expr;
  /** Consume a new column, sampled at these cyclic trace offsets. */
  nextMask(offsets: readonly number[]): Expr[];
  /** A public column, in first-use order. Repeated IDs reuse the same column. */
  preprocessed(id: string): Expr;
  constant(value: number): Expr;
  /** Register a LogUp fraction with a named, transcript-derived denominator. */
  addRelation(id: string, values: readonly Expr[], multiplicity: Expr): void;
  addConstraint(value: Expr): void;
}
export interface Air {
  lookupBatchSize?: 1 | 2;
  logSize(): number;
  maxConstraintLogDegreeBound(): number;
  evaluate(row: Row): unknown;
}

export function compile(air: Air) {
  const log = air.logSize(),
    comp = air.maxConstraintLogDegreeBound(),
    batchSize = air.lookupBatchSize ?? 2;
  check(batchSize === 1 || batchSize === 2, 'invalid lookup batch size');
  check(
    Number.isInteger(log) && log >= 2 && log < 30 && Number.isInteger(comp) && comp > log && comp <= 30,
    'invalid AIR size',
  );
  const offsets: number[][] = [],
    ops: Instruction[] = [],
    constraints: number[] = [];
  const relations: { id: string; values: number[]; multiplicity: number }[] = [];
  const fixedIds: string[] = [];
  const row: Row = {
    preprocessed(id) {
      let i = fixedIds.indexOf(id);
      if (i === -1) i = fixedIds.push(id) - 1;
      return new Expr(ops, ops.push(['input', -1 - i, 0]) - 1, 1);
    },
    nextTraceMask() {
      return this.nextMask([0])[0]!;
    },
    nextMask(mask) {
      check(mask.length > 0, 'empty mask');
      const column = offsets.length;
      offsets.push(
        mask.map((m) => {
          check(Number.isSafeInteger(m), 'invalid offset');
          return ((m % 2 ** log) + 2 ** log) % 2 ** log;
        }),
      );
      return mask.map((_, j) => new Expr(ops, ops.push(['input', column, j]) - 1, 1));
    },
    constant(n) {
      check(Number.isInteger(n) && n >= 0 && n < P, 'noncanonical constant');
      return new Expr(ops, ops.push(['const', n, 0]) - 1, 0);
    },
    addRelation(id, values, multiplicity) {
      check(id.length && values.length, 'empty relation');
      check(
        multiplicity.belongsTo(ops) && values.every((v) => v.belongsTo(ops)),
        'unrelated AIR expressions',
      );
      check(
        values.every((v) => v.degree <= 1) && multiplicity.degree <= 1,
        'expected linear LogUp terms',
      );
      relations.push({ id, values: values.map((v) => v.id), multiplicity: multiplicity.id });
    },
    addConstraint(expr) {
      check(expr.belongsTo(ops), 'unrelated AIR expressions');
      // Dividing by the degree-N trace vanishing polynomial removes one factor of N.
      check(expr.degree <= 1 + 2 ** (comp - log), 'constraint exceeds declared degree');
      constraints.push(expr.id);
    },
  };
  air.evaluate(row);
  check((constraints.length || relations.length) && offsets.length, 'empty AIR');
  const fixed = fixedIds.length;
  if (fixed) {
    offsets.unshift(...fixedIds.map(() => [0]));
    for (const op of ops) if (op[0] === 'input') op[1] = op[1] < 0 ? -op[1] - 1 : op[1] + fixed;
  }
  // Pack after public column remapping. Both the row interpreter and SIMD
  // kernel consume [opcode, a, b] with the instruction index as destination.
  const bytecode = new Uint32Array(3 * ops.length);
  for (let i = 0; i < ops.length; i++) {
    const [op, a, b] = ops[i]!;
    bytecode[3 * i] = opcode[op];
    bytecode[3 * i + 1] = a;
    bytecode[3 * i + 2] = b;
  }
  const regs = new Uint32Array(ops.length);
  function base(get: (col: number, mask: number) => number) {
    for (let i = 0, pc = 0; pc < bytecode.length; i++, pc += 3) {
      const op = bytecode[pc]!, a = bytecode[pc + 1]!, b = bytecode[pc + 2]!;
      if (op === opcode.input) regs[i] = get(a, b);
      else if (op === opcode.const) regs[i] = a;
      else if (op === opcode.add) regs[i] = addM31(regs[a]!, regs[b]!);
      else if (op === opcode.sub) regs[i] = subM31(regs[a]!, regs[b]!);
      else regs[i] = mulM31(regs[a]!, regs[b]!);
    }
    return regs;
  }
  function secureRegs(samples: Q[][]) {
    const values: Q[] = [];
    for (const [op, a, b] of ops) {
      switch (op) {
        case 'input':
          values.push(samples[a]![b]!);
          break;
        case 'const':
          values.push([a, 0, 0, 0]);
          break;
        case 'add':
          values.push(plus(values[a]!, values[b]!));
          break;
        case 'sub':
          values.push(minus(values[a]!, values[b]!));
          break;
        case 'mul':
          values.push(times(values[a]!, values[b]!));
          break;
      }
    }
    return values;
  }
  function secure(samples: Q[][]) {
    const values = secureRegs(samples);
    return constraints.map((i) => values[i]!);
  }
  return {
    batchSize,
    log,
    comp,
    fixed,
    fixedIds,
    offsets,
    constraints,
    ops,
    bytecode,
    base,
    secure,
    secureRegs,
    relations,
  };
}
export type Program = ReturnType<typeof compile>;
