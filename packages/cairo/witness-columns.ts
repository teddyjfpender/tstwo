import { P, addM31, subM31, mulM31, inv, check } from '@tstwo/core/protocol';
import type { cairoProgram, RowProgram } from './schedule';

interface Source {
  ids: number[];
  limb(id: number, k: number): number;
}

const tile = 256;
const binaryOps = { add: '+', sub: '-', mul: '*' } as const;
type Step = (offset: number) => void;
type Register = 'state' | Register[] | { id: Uint32Array } | Uint32Array;

// Dispatch once per tile, keeping the innermost loop over contiguous words.
function binary(op: string, dst: Uint32Array, x: Uint32Array, y: Uint32Array): Step | undefined {
  switch (op) {
    case '+': return () => {
      for (let i = 0; i < tile; i++) dst[i] = addM31(x[i]!, y[i]!);
    };
    case '-': return () => {
      for (let i = 0; i < tile; i++) dst[i] = subM31(x[i]!, y[i]!);
    };
    case '*': return () => {
      for (let i = 0; i < tile; i++) dst[i] = mulM31(x[i]!, y[i]!);
    };
    case '&': return () => {
      for (let i = 0; i < tile; i++) dst[i] = x[i]! & y[i]!;
    };
    case '^': return () => {
      for (let i = 0; i < tile; i++) dst[i] = x[i]! ^ y[i]!;
    };
    case '<<': return () => {
      for (let i = 0; i < tile; i++) dst[i] = x[i]! << y[i]!;
    };
    case '>>': return () => {
      for (let i = 0; i < tile; i++) dst[i] = x[i]! >>> y[i]!;
    };
    case 'eq': return () => {
      for (let i = 0; i < tile; i++) dst[i] = Number(x[i] === y[i]);
    };
    default: return;
  }
}

// One inversion per tile. The scalar schedule defines inverse(0) = 0,
// so leave zeros out of the prefix products.
function invert(input: Uint32Array, output: Uint32Array) {
  let product = 1;
  for (let i = 0; i < tile; i++) {
    output[i] = product;
    if (input[i]) product = mulM31(product, input[i]!);
  }
  let acc = inv(product);
  for (let i = tile - 1; i >= 0; i--) {
    const x = input[i]!;
    output[i] = x ? mulM31(acc, output[i]!) : 0;
    if (x) acc = mulM31(acc, x);
  }
}

// Resolve static tuple projections and memory limb indices before the row
// loop. Only ordinary opcodes and the bitwise builtin have these inputs.
// The 512-instruction limit bounds scratch to 512 KiB per component.
// Schedules with transfers, wider integers or other deductions fall back
// to the scalar interpreter before any row is evaluated.
export function wordColumns(
  [name, ops, outs, targets]: RowProgram,
  inputs: unknown[],
  n: number,
  size: number,
  start: number,
  source: Source,
) {
  if (size < 1024 || size % tile || ops.length > 512 || Object.keys(targets).length ||
      (!name.includes('_opcode') && name !== 'bitwise_builtin')) return;
  const states = inputs as [number, number, number][];
  const scratch = new Uint32Array(tile * ops.length);
  const regs: Register[] = [], steps: Step[] = [];
  for (const [j, inst] of ops.entries()) {
    const [op, a, b] = inst;
    const x = regs[a!], y = regs[b!];
    const dst = scratch.subarray(j * tile, (j + 1) * tile);
    regs[j] = dst;
    if (op === 'input') regs[j] = 'state';
    else if (op === 'tuple') regs[j] = inst.slice(1).map(k => regs[Number(k)]!);
    else if (op === 'get') {
      if (Array.isArray(x)) regs[j] = x[b!]!;
      else if (x === 'state' && b! < 3) steps.push(offset => {
        for (let i = 0; i < tile; i++) dst[i] = states[offset + i < n ? offset + i : 0]![b!]!;
      });
      else return;
    } else if (op === 'c') dst.fill(a!);
    else if (op === 'start') dst.fill(start);
    else if (op === 'i') steps.push(offset => {
      for (let i = 0; i < tile; i++) dst[i] = offset + i;
    });
    else if (op === 'en') steps.push(offset => {
      const enabled = Math.max(0, Math.min(tile, n - offset));
      dst.fill(1, 0, enabled);
      dst.fill(0, enabled);
    });
    else if (op === 'get_m31') {
      if (!x || typeof x !== 'object' || !('id' in x) || ops[b!]![0] !== 'c') return;
      const limb = ops[b!]![1]!;
      steps.push(() => {
        for (let i = 0; i < tile; i++) dst[i] = source.limb(x.id[i]!, limb);
      });
    } else if (!(x instanceof Uint32Array)) return;
    else if (op === 'memory_id_to_big') regs[j] = { id: x };
    else if (op === 'memory_address_to_id') steps.push(() => {
      for (let i = 0; i < tile; i++) {
        const address = x[i]!;
        check(address < source.ids.length, 'operand outside memory');
        dst[i] = source.ids[address]!;
      }
    });
    else if (op === 'inverse') steps.push(() => invert(x, dst));
    else if (op === 'low') steps.push(() => {
      for (let i = 0; i < tile; i++) dst[i] = x[i]! & 65535;
    });
    else {
      if (!(y instanceof Uint32Array)) return;
      const step = binary(op, dst, x, y);
      if (!step) return;
      steps.push(step);
    }
  }
  const output = outs.map(r => regs[r]);
  if (!output.every((v): v is Uint32Array => v instanceof Uint32Array)) return;
  const cols = outs.map(() => new Uint32Array(size));
  for (let offset = 0; offset < size; offset += tile) {
    for (const step of steps) step(offset);
    for (let k = 0; k < output.length; k++) {
      const col = output[k]!;
      for (let i = 0; i < tile; i++) if (col[i]! >= P) throw Error('invalid witness ' + name + ' col ' + k);
      cols[k]!.set(col, offset);
    }
  }
  return cols;
}

// Check wide traces against the compiled AIR in the same bounded tiles.
// Each register owns one contiguous tile. The caller still evaluates all
// constraints and accounts for every lookup multiplicity.
export function airColumns(
  p: ReturnType<typeof cairoProgram>,
  cols: Uint32Array[],
  fixed: { value: (i: number) => number }[],
) {
  if (cols[0]!.length < 1024 || p.ops.length > 512) return;
  const regs = new Uint32Array(tile * p.ops.length);
  const views = p.ops.map((_, i) => regs.subarray(i * tile, (i + 1) * tile));
  const steps: Step[] = [];
  for (const [j, [op, a, b]] of p.ops.entries()) {
    const dst = views[j]!;
    if (op === 'const') dst.fill(a);
    else if (op === 'input') {
      if (a < fixed.length) {
        const read = fixed[a]!.value;
        steps.push(offset => {
          for (let i = 0; i < tile; i++) dst[i] = read(offset + i);
        });
      } else {
        const input = cols[a - fixed.length]!;
        steps.push(offset => dst.set(input.subarray(offset, offset + tile)));
      }
    } else {
      steps.push(binary(binaryOps[op], dst, views[a]!, views[b]!)!);
    }
  }
  return {
    width: tile,
    read(offset: number) {
      for (const step of steps) step(offset);
      return regs;
    },
  };
}
