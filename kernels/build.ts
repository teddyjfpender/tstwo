import { hashWidths } from '../packages/core/src/stark/kernel-ops';
import { IV, SIGMA } from '../packages/core/src/vcs/blake2s_ref';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Generate a fixed ten-round SIMD schedule. Each lane is an independent row.
// Include single-column leaves, mixed-height parents and the 10-word PoW input.
let code = ['field', 'domain', 'transform', 'air', 'table', 'scan', 'sampling', 'quotient', 'fri', 'merkle']
  .map(name => readFileSync(`kernels/${name}.asc`, 'utf8')).join('\n');
const emit = (s: string) => {
  code += '\n' + s;
};
function transpose(source: string, word: number, width: number) {
  for (let j = 0; j < 4; j++)
    emit(`let u${word}_${j}=v128.load(${source}+${word * 4 + j * 4 * width});`);
  transpose4(
    Array.from({ length: 4 }, (_, j) => 'u' + word + '_' + j),
    'm',
    word,
  );
}
function transpose4(v: string[], name: string, word: number) {
  for (let i = 0; i < 4; i++) {
    const k = 2 * (i % 2),
      j = i < 2 ? 0 : 2;
    emit(
      `let ${name}t${word}_${i}=i32x4.shuffle(${v[j]},${v[j + 1]},${k},${k + 1},${k + 4},${k + 5});`,
    );
  }
  for (let i = 0; i < 4; i++) {
    const t = name + 't' + word + '_',
      j = i >> 1,
      k = i % 2;
    emit(
      `let ${name}${word + i}=i32x4.shuffle(${t}${j},${t}${j + 2},${k},${k + 2},${k + 4},${k + 6});`,
    );
  }
}
function mix(a: number, b: number, c: number, d: number, x: number, y: number) {
  for (const [word, left, right] of [
    [x, 16, 12],
    [y, 8, 7],
  ] as const) {
    emit(`v${a}=i32x4.add(i32x4.add(v${a},v${b}),m${word});
        v${d}=rot${left}(v128.xor(v${d},v${a}));
        v${c}=i32x4.add(v${c},v${d});
        v${b}=rot${right}(v128.xor(v${b},v${c}));`);
  }
}
// Eight- and sixteen-bit rotations fit in a single SIMD byte shuffle.
for (const n of [8, 16]) {
  const bytes = Array.from({ length: 16 }, (_, j) => (j & ~3) + ((j + n / 8) % 4));
  emit(`@inline function rot${n}(v:v128):v128 {return i8x16.shuffle(v,v,${bytes.join(',')});}`);
}
for (const n of [7, 12])
  emit(
    `@inline function rot${n}(v:v128):v128 {return v128.or(i32x4.shr_u(v,${n}),i32x4.shl(v,${32 - n}));}`,
  );
const init = IV.map((x, i) => (x ^ (i === 0 ? 0x1010020 : 0)) | 0);
function rounds() {
  for (const schedule of SIGMA) {
    for (let j = 0; j < 8; j++) {
      const i = j % 4,
        d = j >> 2;
      mix(
        i,
        4 + ((i + d) % 4),
        8 + ((i + 2 * d) % 4),
        12 + ((i + 3 * d) % 4),
        schedule[j * 2]!,
        schedule[j * 2 + 1]!,
      );
    }
  }
  init.forEach((_, i) => emit(`h${i}=v128.xor(h${i},v128.xor(v${i},v${i + 8}));`));
}
function storeDigests() {
  for (let j = 0; j < 8; j += 4) {
    transpose4(
      Array.from({ length: 4 }, (_, i) => 'h' + (i + j)),
      'r',
      j,
    );
    for (let i = 0; i < 4; i++) emit(`v128.store(dst+${i * 32 + 4 * j},r${i + j});`);
  }
}

// Uncommon mixed-height nodes have arbitrary row widths. Keep a single
// compression loop for them, with zero padding only in the final block.
emit(`export function hashRows(src:usize,dst:usize,n:u32,words:usize):void {
  const stride=words*4;
  for(let row:u32=0;row<n;row+=4){`);
init.forEach((v, i) => emit(`let h${i}=i32x4.splat(${v});`));
emit(`for(let offset:usize=0;offset<words;offset+=16){
  const count=min<usize>(words-offset,16),ptr=src+4*offset;
  const final=offset+count==words;`);
for (let j = 0; j < 16; j++) emit(`const m${j}=hashWord(ptr,stride,${j},count);`);
init.forEach((_, i) => emit(`let v${i}=h${i};`));
IV.forEach((v, i) => {
  const flag = i === 4 ? '^i32((offset+count)*4)' : i === 6 ? '^(final?-1:0)' : '';
  emit(`let v${i + 8}=i32x4.splat(${v | 0}${flag});`);
});
rounds();
emit('}');
storeDigests();
emit('src+=4*stride;dst+=128;}}');

emit('function hashTile(words:usize,src:usize,dst:usize,n:u32):void {');
for (const w of hashWidths) emit(`if(words==${w}) return hash${w}(src,dst,n);`);
emit('hashRows(src,dst,n,words);}');
for (const size of [...hashWidths, -10, -16, -32, -20]) {
  const width = Math.abs(size);
  const grind = size === -10, prefix = size === -20, columns = size === -16 || size === -32;
  // Keep the original kernel exports for existing workers. Only the
  // busiest single-block leaves and binary parents need a separate copy
  // of the ten rounds. Mixed heights share the variable-width loop.
  if (size > 0 && size !== 1 && size !== 4 && size !== 16) {
    emit(`export function hash${size}(src:usize,dst:usize,n:u32):void {
      hashRows(src,dst,n,${size});
    }`);
    continue;
  }
  if (grind)
    emit(`export function grindRange(first:u32,last:u32,src:usize,hi:u32,lo:u32,mask:u32):u32 {
    const slot=src+32+4*(first/(last-first));
    store<u32>(slot,0xffffffff);
    for(let row:u32=first;row<last;row+=4){`);
  else if (prefix)
    emit('export function hashPrefix(src:usize,dst:usize,n:u32,child:usize):void {');
  else
    emit(`export function hash${columns ? 'Cols' : ''}${width}(src:usize,dst:usize,n:u32${columns ? ',stride:usize' : ''}):void {
   for(let row:u32=0;row<n;row+=4){`);
  init.forEach((v, i) => emit(`let h${i}=i32x4.splat(${v});`));
  for (let block = 0; block < width; block += 16) {
    const count = Math.min(16, width - block);
    const final = block + count === width;
    // In sparse FRI trees the first dense layer has one repeated pair
    // of child digests. Compress the common block just once per lane.
    if (prefix && block) {
      init.forEach((_, i) => emit(`const saved${i}=h${i};`));
      emit('for(let row:u32=0;row<n;row+=4){');
      init.forEach((_, i) => emit(`h${i}=saved${i};`));
    }
    emit('{');
    if (prefix && !block) {
      for (let j = 0; j < 16; j++) emit(`let m${j}=v128.load32_splat(child+${4 * (j % 8)});`);
    } else if (prefix) transpose('src', 0, 4);
    else if (grind) {
      for (let j = 0; j < 8; j++) emit(`let m${j}=i32x4.splat(load<u32>(src+${4 * j}));`);
      emit('let m8=i32x4.add(i32x4.splat(lo+row),i32x4(0,1,2,3)); let m9=i32x4.splat(hi);');
    } else if (columns) {
      for (let j = 0; j < count; j++) emit(`let m${j}=v128.load(src+${block+j}*stride);`);
    } else {
      for (let j = 0; j + 4 <= count; j += 4) transpose('src+' + 4 * block, j, width);
      for (let j = count - (count % 4); j < count; j++) {
        const word = (lane: number) => `load<i32>(src+${(lane * width + block + j) * 4})`;
        emit(`let m${j}=i32x4.splat(${word(0)});`);
        for (let lane = 1; lane < 4; lane++)
          emit(`m${j}=i32x4.replace_lane(m${j},${lane},${word(lane)});`);
      }
    }
    for (let j = count; j < 16; j++) emit(`const m${j}=i32x4.splat(0);`);
    const iv = IV.map((x, i) => x ^ (i === 4 ? 4 * (block + count) : i === 6 && final ? -1 : 0));
    init.forEach((_, i) => emit(`let v${i}=h${i};`));
    iv.forEach((v, i) => emit(`let v${i + 8}=i32x4.splat(${v});`));
    rounds();
    emit('}');
  }
  if (grind) {
    emit(`const matches=i32x4.bitmask(i32x4.eq(v128.and(h0,i32x4.splat(mask)),i32x4.splat(0)));
      if(matches!=0){store<u32>(slot,row+ctz<u32>(matches));break;}
    }return 1;}`);
    continue;
  }
  storeDigests();
  emit(`src+=${prefix ? 64 : columns ? 16 : 16 * width};dst+=128;}}`);
}
mkdirSync('kernels/target', { recursive: true });
writeFileSync('kernels/target/assembly.ts', code);
execFileSync(
  'node_modules/.bin/asc',
  [
    'kernels/target/assembly.ts',
    '--enable',
    'simd',
    '--runtime',
    'stub',
    '--optimize',
    '--noAssert',
    '-o',
    'kernels/target/stwo.wasm',
  ],
  { stdio: 'inherit' },
);
if (process.env.STWO_THREADS) {
  execFileSync(
    'node_modules/.bin/asc',
    [
      'kernels/target/assembly.ts',
      '--enable',
      'simd',
      '--enable',
      'threads',
      '--sharedMemory',
      '--importMemory',
      '--maximumMemory',
      '8192',
      '--runtime',
      'stub',
      '--optimize',
      '--noAssert',
      '-o',
      'kernels/target/threads.wasm',
    ],
    { stdio: 'inherit' },
  );
}
