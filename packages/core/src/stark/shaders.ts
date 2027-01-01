import { IV, SIGMA } from '../vcs/blake2s_ref';
import { fftTileLog, maxConstraintRegisters, ScanPhase } from './tiles';

// Ordered dispatches in one compute pass avoid host round trips.
const bindings = `
@group(0) @binding(0) var<storage, read_write> data: array<u32>;
@group(0) @binding(1) var<storage, read> aux: array<u32>;
@group(0) @binding(2) var<uniform> p: vec4u;
`;
const field = bindings + `
const P = 2147483647u;
fn reduce(a:u32) -> u32 { return select(a, a-P, a>=P); }
fn add(a:u32,b:u32) -> u32 { return reduce(a+b); }
fn sub(a:u32,b:u32) -> u32 { return reduce(a+P-b); }
// Split at 16 bits. Both cross terms together fit in u32. Since
// 2^31 = 1 in M31, the high product carries a weight of two.
fn mul(a:u32,b:u32) -> u32 {
  let x=a>>16u; let y=b>>16u;
  let u=a&65535u; let v=b&65535u;
  let mid=x*v+y*u;
  let lo=u*v;
  return add(add(reduce((lo&P)+(lo>>31u)),x*y*2u),reduce(((mid&32767u)<<16u)+(mid>>15u)));
}
`;
export const sumShader = field + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i>=p.x){return;}
  if(p.y==0u){data[i]=aux[i];}
  else{data[i]=add(data[i],aux[p.y+i]);}
}`;
// The host has already cleared the sparse columns of the reused arena.
export const scatterShader = bindings + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=p.x){return;}
  let at=p.y+2u*id.x;
  data[aux[at]]=aux[at+1u];
}`;
export const transformShader = field + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=p.x/2u){return;}
  let h=p.y;
  let j=id.x>>firstTrailingBit(h);
  let local=(id.x&~(h-1u))+id.x;
  let forward=p.w==0u || p.w==0xffffffffu;
  let i=select(0u,aux[0],forward)+id.y*p.x+local;
  // Initial forward stage expands the coefficient prefix directly into
  // repeated subtrees. No transfer of coefficients back to the GPU.
  var src=i;
  if(p.w==0xffffffffu){src=id.y*(2u*h)+(local&(2u*h-1u));}
  let t=aux[p.z+j];
  let a=data[src]; let b=data[src+h];
  if(forward){
    let v=mul(t,b);
    data[i]=add(a,v); data[i+h]=sub(a,v);
  }else{
    var u=add(a,b); var v=mul(t,sub(a,b));
    if(p.w!=1u){u=mul(u,p.w);v=mul(v,p.w);}
    data[i]=u; data[i+h]=v;
  }
}`;

// Pair two adjacent global strides in one invocation. Each invocation
// loads a disjoint quartet and stores it once after both butterflies.
export const radix4Shader = field + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=p.x/4u){return;}
  let h=p.y;
  let j=id.x>>firstTrailingBit(h);
  let local=j*4u*h+(id.x&(h-1u));
  let forward=p.w==0u || p.w==0xffffffffu;
  let i=select(0u,aux[0],forward)+id.y*p.x+local;
  var src=i;
  if(p.w==0xffffffffu){src=id.y*4u*h+(local&(4u*h-1u));}
  let a=data[src];let b=data[src+h];let c=data[src+2u*h];let d=data[src+3u*h];
  if(forward){
    let t=aux[p.z+j];
    let off=p.z+p.x/(4u*h)+2u*j;
    let ct=mul(t,c);let dt=mul(t,d);
    let x=add(a,ct);let y=mul(aux[off],add(b,dt));
    let z=sub(a,ct);let w=mul(aux[off+1u],sub(b,dt));
    data[i]=add(x,y);data[i+h]=sub(x,y);
    data[i+2u*h]=add(z,w);data[i+3u*h]=sub(z,w);
  }else{
    let t=aux[p.z+p.x/(2u*h)+j];
    let x=add(a,b);let y=mul(aux[p.z+2u*j],sub(a,b));
    let z=add(c,d);let w=mul(aux[p.z+2u*j+1u],sub(c,d));
    var u=add(x,z);var v=add(y,w);
    var r=mul(t,sub(x,z));var s=mul(t,sub(y,w));
    if(p.w!=1u){u=mul(u,p.w);v=mul(v,p.w);r=mul(r,p.w);s=mul(s,p.w);}
    data[i]=u;data[i+h]=v;data[i+2u*h]=r;data[i+3u*h]=s;
  }
}`;

// A workgroup owns a complete small FFT subtree. Load each value once,
// perform all local stages, then return the tile to the global column.
export const localTransformShader = field + `
const LOG=${fftTileLog}u;
const N=1u<<LOG;
var<workgroup> tile:array<u32,N>;
@compute @workgroup_size(128)
fn main(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) group:vec3u) {
  let inverse=p.w!=0u;
  let base=select(aux[0],0u,inverse)+group.y*p.x+group.x*N;
  for(var i=lane;i<N;i+=128u){tile[i]=data[base+i];}
  var off=p.z;
  for(var k=0u;k<LOG;k++){
    workgroupBarrier();
    let s=select(LOG-1u-k,k,inverse);
    let h=1u<<s;
    for(var pair=lane;pair<N/2u;pair+=128u){
      let i=(pair&~(h-1u))+pair;
      let t=aux[off+((group.x*(N/2u)+pair)>>s)];
      let a=tile[i];let b=tile[i+h];
      if(inverse){
        tile[i]=add(a,b); tile[i+h]=mul(t,sub(a,b));
      }else{
        let v=mul(t,b);
        tile[i]=add(a,v); tile[i+h]=sub(a,v);
      }
    }
    off+=p.x>>(s+1u);
  }
  workgroupBarrier();
  for(var i=lane;i<N;i+=128u){data[base+i]=tile[i];}
}`;

// Vector lanes are the four columns of the BLAKE2s state.
const words = (xs: readonly number[]) => xs.map(n => n + 'u').join(',');
// Generate literal message indices from the same permutation table as the
// scalar and SIMD implementations. The shader compiler can keep each word in
// a register throughout all ten rounds, including the diagonal half-rounds.
const rounds = SIGMA.map(schedule => {
  const gather = (start: number) =>
    'vec4u(' + [0, 2, 4, 6].map(delta => `m[${schedule[start + delta]}]`).join(',') + ')';
  const mix = (start: number) => `
    a+=b+${gather(start)};
    d=rot(d^a,16u); c+=d; b=rot(b^c,12u);
    a+=b+${gather(start + 1)};
    d=rot(d^a,8u); c+=d; b=rot(b^c,7u);`;
  return `${mix(0)}
    b=b.yzwx; c=c.zwxy; d=d.wxyz;
    ${mix(8)}
    b=b.wxyz; c=c.zwxy; d=d.yzwx;`;
}).join('\n');

const blake = `
const A=vec4u(${words(IV.slice(0,4))});
const B=vec4u(${words(IV.slice(4))});
fn rot(x:vec4u,n:u32)->vec4u {return (x>>vec4u(n))|(x<<vec4u(32u-n));}
`;
// Hash the 32-byte transcript digest and little-endian u64 nonce as a
// single final block. Reverse hit offsets so zero denotes no hit and
// atomicMax deterministically selects the first valid nonce in the batch.
export const grindShader = bindings.replace('data: array<u32>', 'data: array<atomic<u32>>') + blake + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i>=p.x){return;}
  let m=array<u32,16>(
    aux[0],aux[1],aux[2],aux[3],aux[4],aux[5],aux[6],aux[7],
    p.z+i,p.y,0u,0u,0u,0u,0u,0u
  );
  let l=A^vec4u(0x01010020u,0u,0u,0u);
  var a=l;var b=B;var c=A;
  var d=B^vec4u(40u,0u,0xffffffffu,0u);
  ${rounds}
  if(((l.x^a.x^c.x)&p.w)==0u){atomicMax(&data[0],p.x-i);}
}`;
export const treeShader = bindings + blake + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i>=p.x){return;}
  // Fused FRI leaves read the folded line directly from the arena.
  let fused = (p.w & 0x80000000u)!=0u;
  let skip=select(0u,p.w&0x7fffffffu,fused);
  let base=skip+8u*(p.x+i);
  let children=min(16u,p.z);
  let width=p.y+children;
  var l=A^vec4u(0x01010020u,0u,0u,0u);
  var r=B;
  for(var k=0u;k<max(width,1u);k+=16u){
    var m:array<u32,16>;
    // The common internal node and fused FRI leaf have fixed lengths.
    // Only rows with attached columns need the generic block loader.
    if(p.y==0u && p.z==16u) {
      let off=2u*base-skip;
      m=array<u32,16>(${Array.from({length:16},(_,i)=>'data[off+'+i+'u]').join(',')});
    }else if(fused){
      m[0]=data[4u*i];m[1]=data[4u*i+1u];m[2]=data[4u*i+2u];m[3]=data[4u*i+3u];
    }else{
      for(var j=0u;j<16u;j++){
        m[j]=0u; let w=j+k;
        if(p.z==32u && w<16u){m[j]=aux[w%8u];}
        else if(w<children){m[j]=data[2u*base-skip+w];}
        else if(w<width){
          let col=w-children;
          m[j]=aux[select(p.w+i*p.y+col,(p.w&0x3fffffffu)+col*p.x+i,(p.w&0x40000000u)!=0u)];
        }
      }
    }
    var a=l;var b=r;var c=A;
    var d=B^vec4u(4u*min(width,k+16u),0u,select(0u,0xffffffffu,k+16u>=width),0u);
    ${rounds}
    l=l^a^c;r=r^b^d;
  }
  for(var j=0u;j<4u;j++){data[base+j]=l[j];data[base+4u+j]=r[j];}
}`;

// Four M31 limbs per QM31. Registers use the same basis as the SIMD kernels.
const extension = field + `
fn plus(a:vec4u,b:vec4u)->vec4u {let v=a+b;return min(v,v-vec4u(P));}
fn minus(a:vec4u,b:vec4u)->vec4u {let v=a+vec4u(P)-b;return min(v,v-vec4u(P));}
fn scale(a:vec4u,b:u32)->vec4u{return vec4u(mul(a.x,b),mul(a.y,b),mul(a.z,b),mul(a.w,b));}
fn prod(a:vec4u,b:vec4u)->vec4u{
 let x=sub(mul(a.z,b.z),mul(a.w,b.w));
 let y=add(mul(a.z,b.w),mul(a.w,b.z));
 return vec4u(add(sub(mul(a.x,b.x),mul(a.y,b.y)),sub(add(x,x),y)),
 add(add(mul(a.x,b.y),mul(a.y,b.x)),add(add(y,y),x)),
 add(sub(mul(a.x,b.z),mul(a.y,b.w)),sub(mul(a.z,b.x),mul(a.w,b.y))),
 add(add(mul(a.x,b.w),mul(a.y,b.z)),add(mul(a.z,b.y),mul(a.w,b.x))));
}
fn q(i:u32)->vec4u{return vec4u(aux[i],aux[i+1u],aux[i+2u],aux[i+3u]);}
fn writeQ(i:u32,v:vec4u){for(var h=0u;h<4u;h++){data[4u*i+h]=v[h];}}
`;

// Interpret the same [opcode, a, b] triples as Program.base for unshifted
// constraints. Tiles never straddle cosets, so the reciprocal is uniform.
export const constraintsShader = extension + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let i=id.x;
  if(i>=p.x){return;}
  var regs:array<u32,${maxConstraintRegisters}>;
  var end=0u;
  for(var pc=1u;pc<p.y;pc+=3u) {
    let a=aux[pc+1u];let b=aux[pc+2u];
    switch aux[pc] {
      case 0u:{regs[end]=aux[p.z+a*p.x+i];}
      case 1u:{regs[end]=a;}
      case 2u:{regs[end]=add(regs[a],regs[b]);}
      case 3u:{regs[end]=sub(regs[a],regs[b]);}
      default:{regs[end]=mul(regs[a],regs[b]);}
    }
    end++;
  }
  var total=vec4u(0u);
  for(var pc=p.y;pc<p.z;pc+=5u) {
    total=plus(total,scale(q(pc+1u),regs[aux[pc]]));
  }
  total=scale(total,aux[0]);
  for(var h=0u;h<4u;h++){data[h*p.x+i]=total[h];}
}`;

// One workgroup per 16K tensor block. The CPU combines only its four sums.
export const sampleShader = extension + `
var<workgroup> sums: array<vec4u,128>;
@compute @workgroup_size(128)
fn main(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) group:vec3u) {
  var v=vec4u(0u);
  for(var i=lane;i<p.y;i+=128u) {
    v=plus(v,scale(q(4u*i),aux[4u*p.y+p.y*group.x+i]));
  }
  sums[lane]=v;
  for(var k=64u;k>0u;k>>=1u) {
    workgroupBarrier();
    if(lane<k){sums[lane]=plus(sums[lane],sums[lane+k]);}
  }
  if(lane==0u){writeQ(group.x,sums[0]);}
}`;

export const foldShader = extension + `
fn fold(pos:u32,tw:u32)->vec4u{
 let a=q(pos); let b=q(pos+4u);
 return plus(plus(a,b),prod(scale(minus(a,b),tw),q(0u)));
}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
 let i=id.x; if(i>=p.x){return;}
 var v=vec4u(0u);var at=8u;
 if(p.y!=0u){
   v=fold(at+8u*i,aux[at+8u*p.x+i]);
   if(p.z!=0u){v=prod(v,q(4u));}
   at+=9u*p.x;
 }
 if(p.w!=0u){v=plus(v,fold(at+8u*i,aux[at+8u*p.x+i]));}
 writeQ(i,v);
}`;

export const quotientShader = extension
  .replace('data: array<u32>', 'data: array<atomic<u32>>')
  .replace('data[4u*i+h]=v[h]', 'atomicStore(&data[4u*i+h],v[h])') + `
fn inv(x:u32)->u32{
 var v=x;for(var k=29;k>=0;k--){v=mul(v,v);if(k!=1){v=mul(v,x);}}return v;
}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if(i>=p.x){return;}
 // Each aligned group of four rows shares x up to sign. Conjugate
 // neighbors share y up to sign. Reuse the first two FFT tables directly.
 let tx=aux[p.z+i/4u];let ty=aux[p.z+p.x/4u+i/2u];
 let X=select(tx,sub(0u,tx),(i&2u)!=0u);
 let Y=select(ty,sub(0u,ty),(i&1u)!=0u);
 let cols=p.z+3u*p.x/4u;
 var v=vec4u(0u);var off=0u;
 for(var g=0u;g<p.y;g++){
   let x=q(off);let y=q(off+4u);let a=sub(x.x,X);let b=sub(y.x,Y);
   let r=sub(sub(mul(a,y.z),mul(x.y,y.w)),sub(mul(b,x.z),mul(y.y,x.w)));
   let s=sub(add(mul(a,y.w),mul(x.y,y.z)),add(mul(b,x.w),mul(y.y,x.z)));
   let norm=add(mul(r,r),mul(s,s));
   if(norm==0u){atomicStore(&data[4u*p.x],1u);return;}
   let d=inv(norm);
   let slope=q(off+8u);let intercept=q(off+12u);
   let power=q(off+16u);let width=aux[off+20u];off+=21u;
   var sum=vec4u(0u);
   for(var j=0u;j<width;j++){
     sum=plus(sum,scale(q(off),aux[cols+aux[off+4u]*p.x+i]));
     off+=5u;
   }
   let num=minus(sum,plus(scale(slope,Y),intercept));
   v=plus(prod(v,power),prod(num,vec4u(mul(r,d),sub(0u,mul(s,d)),0u,0u)));
 }
 writeQ(i,v);
}`;

// One invocation accumulates all LogUp pairs for a multiplicity table.
// No intermediate extension-field columns are written to global memory.
// Load the previous circle row without mapping the four lookup columns.
export const previousShader = bindings + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=p.x){return;}
  let i=p.y+id.x;
  let odd=i&1u;
  let j=(reverseBits(i>>1u)>>p.w)+select(0xffffffffu,1u,odd!=0u);
  data[p.z+id.x]=aux[2u*(reverseBits(j)>>p.w)+odd];
}`;

export const airShader = extension + `
fn denom(off:u32,pos:u32)->vec4u{
 var d=q(off);
 for(var k=0u;k<p.y;k++){d=plus(d,scale(q(off+4u*(1u+k)),aux[pos+k*p.x]));}
 return d;
}
fn vertical(off:u32)->vec4u{return vec4u(aux[off],aux[off+p.x],aux[off+2u*p.x],aux[off+3u*p.x]);}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if(i>=p.x){return;}
 let stride=4u*(1u+p.y);let groups=(p.z+p.w-1u)/p.w;
 let weights=5u+stride*p.z;let pos=weights+4u*groups+i;
 let mult=pos+p.y*p.x;let lookup=mult+p.z*p.x;
 var prev=vec4u(0u);var sum=vec4u(0u);
 for(var j=0u;j<groups;j++){
   let k=j*p.w;
   let cur=vertical(lookup+4u*j*p.x);
   var delta=minus(cur,prev);
   if(j+1u==groups){delta=plus(minus(delta,vertical(lookup+4u*groups*p.x)),q(0u));}
   prev=cur;
   let d=denom(5u+k*stride,pos);
   let a=aux[mult+k*p.x];
   var term=prod(delta,d);
   if(p.w==2u && k+1u<p.z){
     let e=denom(5u+(k+1u)*stride,pos);
     term=plus(prod(term,e),plus(scale(e,a),scale(d,aux[mult+(k+1u)*p.x])));
   }else{term.x=add(term.x,a);}
   sum=plus(sum,prod(term,q(weights+4u*j)));
 }
 let v=scale(sum,aux[4u]);
 for(var h=0u;h<4u;h++){data[h*p.x+i]=v[h];}
}`;

// Scatter sparse inputs into the cleared arena if needed. Scan 128-row
// segments in circle order, prefix totals, then apply each segment's carry.
export const scanShader = extension + `
fn circle(i:u32)->u32 {
 let j=select(i>>1u,p.y-1u-(i>>1u),(i&1u)!=0u);
 return reverseBits(j)>>(32u-p.z);
}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
 let i=id.x;if(i>=p.x){return;}
 let base=4u*p.y;
 if(p.w==${ScanPhase.Scatter}u){
   let off=4u+5u*i;
   let row=aux[off];
   for(var h=0u;h<4u;h++){data[h*p.y+row]=aux[off+1u+h];}
 }else if(p.w==${ScanPhase.Dense}u || p.w==${ScanPhase.Sparse}u){
   var v=vec4u(0u);
   for(var k=0u;k<128u;k++){
     let j=circle(128u*i+k);
     for(var h=0u;h<4u;h++){
       let pos=h*p.y+j;
       var value:u32;
       if(p.w==${ScanPhase.Sparse}u){value=data[pos];}else{value=aux[4u+pos];}
       v[h]=add(v[h],sub(value,aux[h]));
       data[pos]=v[h];
     }
   }
   writeQ(p.y+i,v);
 }else if(p.w==${ScanPhase.Prefix}u){
   var carry=vec4u(0u);
   for(var b=0u;b<p.y/128u;b++){
     for(var h=0u;h<4u;h++){
       let pos=base+4u*b+h;
       let value=data[pos];data[pos]=carry[h];carry[h]=add(carry[h],value);
     }
   }
 }else{
   let j=circle(i);
   for(var h=0u;h<4u;h++){
     let pos=h*p.y+j;
     data[pos]=add(data[pos],data[base+4u*(i/128u)+h]);
   }
 }
}`;
