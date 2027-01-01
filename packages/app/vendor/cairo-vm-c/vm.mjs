const prime = 2n ** 251n + 17n * 2n ** 192n + 1n;
const builtins =
  'output pedersen range_check ecdsa bitwise ec_op keccak poseidon range_check96 add_mod mul_mod';
const range = (n, base = 0) => Array.from({ length: n }, (_, i) => base + i);

export function execute(module, p) {
  if (
    BigInt(p.prime) !== prime ||
    p.identifiers?.['__main__.__start__']?.pc !== 0 ||
    p.identifiers?.['__main__.__end__']?.pc !== 4 ||
    JSON.stringify(p.builtins) !== JSON.stringify(builtins.split(' ')) ||
    !Array.isArray(p.data) ||
    p.data.length > 524288
  )
    throw Error('Unsupported Cairo Zero layout');
  const vm = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: {
      random_get(ptr, len) {
        crypto.getRandomValues(new Uint8Array(vm.memory.buffer, ptr, len));
        return 0;
      },
    },
  }).exports;
  vm._initialize?.();
  // TStwo also ships a larger benchmark build. Check the module's bound
  // before creating an input view over the fixed-size word buffer.
  if (p.data.length > (vm.maxWords?.() ?? 65536)) throw Error('Cairo program exceeds VM capacity');
  const words = new BigUint64Array(vm.memory.buffer, vm.words(), 4 * p.data.length);
  p.data.forEach((word, i) => {
    if (typeof word !== 'string') throw Error('Expected string word');
    const v = BigInt(word);
    if (v < 0n || v >= prime) throw Error('Invalid felt');
    for (let j = 0; j < 4; j++) words[i * 4 + j] = v >> BigInt(j * 64);
  });
  const hints = new Uint8Array(vm.memory.buffer, vm.hints(), p.data.length);
  for (const [pc, list] of Object.entries(p.hints ?? {})) {
    if (!/^(0|[1-9]\d*)$/.test(pc) || +pc >= hints.length || !Array.isArray(list))
      throw Error('Invalid hints');
    if (list.length !== 1 || list[0].code.trim() !== 'memory[ap] = segments.add()') hints[pc] = 2;
    else hints[pc] = 1;
  }
  const n = vm.run(p.data.length);
  if (n <= 0) throw Error('Cairo VM error ' + -n);
  const view = new DataView(vm.memory.buffer);
  function number(at) {
    const x = Number(view.getBigUint64(at, true));
    if (!Number.isSafeInteger(x)) throw Error('Invalid coordinate');
    return x;
  }
  const address = (at) => ({ segment_index: number(at), offset: number(at + 8) });
  const relocatable_trace = range(n).map((i) => {
    const at = vm.trace() + 32 * i;
    return { pc: address(at), ap: number(at + 16), fp: number(at + 24) };
  });
  const relocatable_memory = range(vm.segmentCount()).map((s) =>
    range(vm.length(s)).map((i) => {
      const at = vm.readCell(s, i);
      switch (view.getUint32(at, true)) {
        case 0:
          return null;
        case 2:
          return { RelocatableValue: address(at + 8) };
        case 1: {
          let v = 0n;
          for (let k = 4; k; k--) v = (v << 64n) + view.getBigUint64(at + 8 * k, true);
          return { Int: '0x' + v.toString(16) };
        }
        default:
          throw Error('Invalid cell');
      }
    }),
  );
  const public_memory_offsets = Object.fromEntries(range(11).map((i) => [i, []]));
  public_memory_offsets[0] = range(p.data.length);
  public_memory_offsets[1] = [...range(13), ...range(11, relocatable_trace.at(-1).ap - 11)];
  public_memory_offsets[2] = range(relocatable_memory[2].length);
  return {
    relocatable_trace,
    relocatable_memory,
    public_memory_offsets,
    builtins_segments: {
      3: 'pedersen',
      4: 'range_check',
      5: 'bitwise',
      6: 'poseidon',
      7: 'range_check96',
      8: 'add_mod',
      9: 'mul_mod',
    },
  };
}
