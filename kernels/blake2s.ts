import { hashWidths } from '../packages/core/src/stark/kernel-ops';
import { IV, SIGMA } from '../packages/core/src/vcs/blake2s_ref';

/** Emit a fixed ten-round SIMD schedule for independent BLAKE2s messages.
 * Keep this generator deterministic and independent of the build driver. */
export function blake2sKernels() {
  const code: string[] = [];
  const emit = (source: string) => code.push(source);
  function transpose(source: string, word: number, width: number, assign = false) {
    for (let j = 0; j < 4; j++)
      emit(`let u${word}_${j}=v128.load(${source}+${word * 4 + j * 4 * width});`);
    transpose4(
      Array.from({ length: 4 }, (_, j) => 'u' + word + '_' + j),
      'm',
      word,
      assign,
    );
  }
  // Two ZIP passes transpose four rows. Pair rows 0 and 2 first so
  // each shuffle can lower to a native interleave instruction.
  function transpose4(v: string[], name: string, word: number, assign = false) {
    const zip = (src: string[], prefix: string, offset: number, declaration = 'let ') =>
      Array.from({ length: 4 }, (_, i) => {
        const j = i >> 1, k = 2 * (i % 2), dst = prefix + (offset + i);
        emit(`${declaration}${dst}=i32x4.shuffle(${src[j]},${src[j + 2]},${k},${k + 4},${k + 1},${k + 5});`);
        return dst;
      });
    const pairs = zip(v, name + 't' + word + '_', 0);
    zip(pairs, name, word, assign ? '' : 'let ');
  }
  function mix(a: number, b: number, c: number, d: number, x: number, y: number) {
    for (const [word, left, right] of [
      [x, 16, 12],
      [y, 8, 7],
    ] as const) {
      // Add the independent message word while the preceding rotation
      // of b is still on the critical path. The arithmetic wraps at 32 bits.
      emit(`v${a}=i32x4.add(i32x4.add(v${a},m${word}),v${b});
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

  // Share the rounds across all mixed heights. The first 16 words come
  // directly from the two child digests when present. Later blocks read
  // four adjacent values per column, four packed FRI words, or arbitrary
  // host-interleaved rows. Only the last partial block needs zero padding.
  emit(`export function hashRows(src:usize,dst:usize,n:u32,words:usize):void {
    hashMixed(src,dst,n,words,0,0);
  }
  function hashMixed(src:usize,dst:usize,n:u32,width:usize,columns:usize,children:usize):void {
    const prefix:usize=children?16:0,words=width+prefix,stride=width*4;
    for(let row:u32=0;row<n;row+=4){`);
  init.forEach((v, i) => emit(`let h${i}=i32x4.splat(${v});`));
  emit(`for(let offset:usize=0;offset<words;offset+=16){
    const count=min<usize>(words-offset,16);
    const final=offset+count==words;`);
  for (let j = 0; j < 16; j++) emit(`let m${j}=i32x4.splat(0);`);
  emit('if(children && !offset){');
  for (let j = 0; j < 16; j += 4) transpose('children', j, 16, true);
  emit('}else if(columns){const ptr=src+(offset-prefix)*columns;');
  for (let j = 0; j < 16; j++) emit(`if(count>${j})m${j}=v128.load(ptr+${j}*columns);`);
  emit('}else if(children){');
  transpose('src', 0, 4, true);
  emit('}else{const ptr=src+4*offset;');
  for (let j = 0; j < 16; j++) emit(`m${j}=hashWord(ptr,stride,${j},count);`);
  emit('}');
  init.forEach((_, i) => emit(`let v${i}=h${i};`));
  IV.forEach((v, i) => {
    const flag = i === 4 ? '^i32((offset+count)*4)' : i === 6 ? '^(final?-1:0)' : '';
    emit(`let v${i + 8}=i32x4.splat(${v | 0}${flag});`);
  });
  rounds();
  emit('}');
  storeDigests();
  emit('if(children)children+=256;src+=columns?16:4*stride;dst+=128;}}');

  for (const width of hashWidths) emitHash(width, 'rows');
  emitHash(10, 'grind');
  emitHash(16, 'columns');
  emitHash(32, 'columns');
  emitHash(20, 'prefix');

  function emitHash(width: number, layout: 'rows' | 'grind' | 'columns' | 'prefix') {
    const grind = layout === 'grind', prefix = layout === 'prefix', columns = layout === 'columns';
    // Keep the original kernel exports for existing workers. Only the
    // busiest single-block leaves and binary parents need a separate copy
    // of the ten rounds. Mixed heights share the variable-width loop.
    if (layout === 'rows' && width !== 1 && width !== 4 && width !== 16) {
      emit(`export function hash${width}(src:usize,dst:usize,n:u32):void {
        hashRows(src,dst,n,${width});
      }`);
      return;
    }
    if (grind)
      emit(`export function grindRange(first:u32,last:u32,src:usize,hi:u32,lo:u32,mask:u32):u32 {
      const slot=src+32+4*(first/(last-first));
      store<u32>(slot,0xffffffff);
      for(let row:u32=first;row<last;row+=4){`);
    else if (prefix)
      emit('export function hashPrefix(src:usize,dst:usize,n:u32,child:usize):void { if(!n)return;');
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
        // Spill the common state to the first output slot, then reload it
        // before any output is written. Some WASM compilers otherwise sink
        // this whole compression into the row loop. All four lanes agree.
        init.forEach((_, i) => emit(`v128.store32_lane(dst+${4 * i},h${i},0);`));
        init.forEach((_, i) => emit(`const saved${i}=v128.load32_splat(dst+${4 * i});`));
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
        for (let j = 0; j < count; j++) emit(`let m${j}=v128.load(src+${block + j}*stride);`);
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
      return;
    }
    storeDigests();
    emit(`src+=${prefix ? 64 : columns ? 16 : 16 * width};dst+=128;}}`);
  }
  return code.join('\n');
}
