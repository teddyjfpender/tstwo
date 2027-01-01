// A small Cairo Zero emitter for the all_cairo_stwo proof layout. Cell handles
// are offsets from main's frame pointer, never the values stored in those cells.
export const prime = 2n ** 251n + 17n * 2n ** 192n + 1n;
const builtins = [
  'output', 'pedersen', 'range_check', 'ecdsa', 'bitwise', 'ec_op',
  'keccak', 'poseidon', 'range_check96', 'add_mod', 'mul_mod',
];
type Immediate = number | bigint;
type BuiltinUse = { bitwise?: number; rangeCheck?: number; rangeCheck96?: number };

// Cairo instruction flags above the three biased 16-bit offsets.
const assertEq = 0x4000, advance = 0x800, push = assertEq | advance;
const add = 0x20, multiply = 0x40, immediate = 4;

function word(value: Immediate) {
  const n = BigInt(value) % prime;
  return '0x' + (n < 0n ? n + prime : n).toString(16);
}

function offset(value: number) {
  if (!Number.isInteger(value) || value < -32768 || value > 32767)
    throw Error('Cairo instruction offset out of range: ' + value);
  return BigInt(value + 32768);
}

export class Cairo {
  // Reserve all eleven builtin slots, call main, and park at end (pc = 4).
  private readonly data = [
    '0x40780017fff7fff', '0xb', '0x1104800180018000', '0x4', '0x10780017fff7fff', '0x0',
  ];
  private fixed = 0;
  readonly output = -13;
  readonly rangeCheck = -11;
  readonly bitwise = -9;
  readonly rangeCheck96 = -5;
  ap = 0;

  get pc() { return this.data.length; }

  /** Use FP for the current constant prefix. Later references move with AP in loops. */
  pin() { this.fixed = this.ap; }

  private ref(cell: number) {
    const fp = cell < this.fixed || this.ap - cell > 32768;
    return { fp, offset: fp ? cell : cell - this.ap };
  }

  private emit(flags: number, dst: number, op0: number, op1: number) {
    const d = this.ref(dst), x = this.ref(op0);
    const f = flags | (d.fp ? 1 : 0) | (x.fp ? 2 : 0);
    this.data.push(word((BigInt(f) << 48n) | (offset(op1) << 32n) | (offset(x.offset) << 16n) | offset(d.offset)));
    if (flags & advance) this.ap++;
    return dst;
  }

  private direct(flags: number, dst: number, op0: number, op1: number) {
    const y = this.ref(op1);
    return this.emit(flags | (y.fp ? 8 : 16), dst, op0, y.offset);
  }

  private immediate(flags: number, op0: number, value: Immediate) {
    const result = this.emit(flags | immediate, this.ap, op0, 1);
    this.data.push(word(value));
    return result;
  }

  constant(value: Immediate) { return this.immediate(push, -1, value); }
  copy(a: number) { return this.direct(push, this.ap, -1, a); }
  add(a: number, b: number) { return this.direct(push | add, this.ap, a, b); }
  // Cairo deduces the missing operand in the assertion a = [ap] + b.
  sub(a: number, b: number) {
    const cell = this.ap;
    this.direct(push | add, a, cell, b);
    return cell;
  }
  mul(a: number, b: number) { return this.direct(push | multiply, this.ap, a, b); }
  addImm(a: number, n: Immediate) { return this.immediate(push | add, a, n); }
  mulImm(a: number, n: Immediate) { return this.immediate(push | multiply, a, n); }
  equals(a: number, b: number) { this.direct(assertEq, a, -1, b); }
  read(pointer: number, index: number) { return this.emit(push, this.ap, pointer, index); }
  write(pointer: number, index: number, value: number) { this.emit(assertEq, value, pointer, index); }

  /** The calling frame stored in [fp-2] points thirteen cells below main. */
  stackPointer(cell: number) { return this.addImm(-2, 13 + cell); }

  jumpNonzero(value: number, targetPc: number) {
    const delta = targetPc - this.pc;
    this.emit(0x200 | immediate, value, -1, 1);
    this.data.push(word(delta));
  }

  /** Read the output pointer from [ap], as required by the BLAKE opcode. */
  blake(count: number, state: number, message: number, out: number, final: boolean) {
    this.equals(this.ap, out);
    this.direct((final ? 0x10000 : 0x8000) | advance, count, state, message);
  }

  /** Reserve a contiguous stack buffer for matrix entries or BLAKE results. */
  reserve(count: number) {
    this.emit(0x400 | immediate, -1, -1, 1);
    this.data.push(word(count));
    this.ap += count;
  }

  finish(outputs: number[], used: BuiltinUse = {}) {
    outputs.forEach((cell, index) => this.write(this.output, index, cell));
    return this.complete(outputs.length, used);
  }

  /** Return builtin stop pointers after the program has filled the output segment. */
  complete(outputs: number, used: BuiltinUse = {}) {
    const lengths = [outputs, 0, used.rangeCheck, 0, used.bitwise, 0, 0, 0, used.rangeCheck96, 0, 0];
    lengths.forEach((length, i) => {
      if (length) this.addImm(this.output + i, length);
      else this.copy(this.output + i);
    });
    this.data.push('0x208b7fff7fff7ffe');
    return {
      data: this.data, prime: '0x' + prime.toString(16), builtins: [...builtins],
      identifiers: { '__main__.__start__': { pc: 0 }, '__main__.__end__': { pc: 4 } },
      hints: {},
    };
  }
}
