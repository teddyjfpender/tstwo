import { IV, SIGMA } from '../vcs/blake2s_ref';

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
  else{data[i]=add(data[i],aux[p.x+i]);}
}`;
export const transformShader = field + `
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
  if(id.x>=p.x/2u){return;}
  let h=p.y;
  let j=id.x/h;
  let local=j*h+id.x;
  let forward=p.w==0u || p.w==0xffffffffu;
  let i=select(0u,aux[0],forward)+id.y*p.x+local;
  // Initial forward stage expands the coefficient prefix directly into
  // repeated subtrees. No transfer of coefficients back to the GPU.
  var src=i;
  if(p.w==0xffffffffu){src=id.y*(2u*h)+(local%(2u*h));}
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

// Vector lanes are the four columns of the BLAKE2s state.
const words = (xs: readonly number[]) => xs.map(n => n + 'u').join(',');
export const treeShader = bindings + `
const A=vec4u(${words(IV.slice(0,4))});
const B=vec4u(${words(IV.slice(4))});
const S=array<u32,160>(${words(SIGMA.flat())});
fn rot(x:vec4u,n:u32)->vec4u {return (x>>vec4u(n))|(x<<vec4u(32u-n));}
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
    for(var j=0u;j<16u;j++){
      m[j]=0u; let w=j+k;
      if(p.z==32u && w<16u){m[j]=aux[w%8u];}
      else if(w<children){m[j]=data[2u*base-skip+w];}
      else if(fused && w<width){m[j]=data[4u*i+w];}
      else if(w<width){
        let col=w-children;
        m[j]=aux[select(p.w+i*p.y+col,(p.w&0x3fffffffu)+col*p.x+i,(p.w&0x40000000u)!=0u)];
      }
    }
    var a=l;var b=r;var c=A;
    var d=B^vec4u(4u*min(width,k+16u),0u,select(0u,0xffffffffu,k+16u>=width),0u);
    for(var s=0u;s<160u;s+=8u){
      a+=b+vec4u(m[S[s]],m[S[s+2u]],m[S[s+4u]],m[S[s+6u]]);
      d=rot(d^a,16u); c+=d; b=rot(b^c,12u);
      a+=b+vec4u(m[S[s+1u]],m[S[s+3u]],m[S[s+5u]],m[S[s+7u]]);
      d=rot(d^a,8u); c+=d; b=rot(b^c,7u);
      if((s&8u)==0u){b=b.yzwx;c=c.zwxy;d=d.wxyz;}
      else{b=b.wxyz;c=c.zwxy;d=d.yzwx;}
    }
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
 var v=vec4u(0u);
 if(p.y!=0u){
   v=fold(8u+8u*i,aux[8u+16u*p.x+i]);
   if(p.z!=0u){v=prod(v,q(4u));}
 }
 if(p.w!=0u){v=plus(v,fold(8u+8u*(p.x+i),aux[8u+17u*p.x+i]));}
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
 let X=aux[p.z+i];let Y=aux[p.z+p.x+i];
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
     sum=plus(sum,scale(q(off),aux[p.z+(2u+aux[off+4u])*p.x+i]));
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

// Three dispatches over one storage buffer. Scan 128-row segments in
// circle order, prefix their totals, then add each segment's carry.
export const scanShader = extension + `
fn circle(i:u32)->u32 {
 let j=select(i>>1u,p.y-1u-(i>>1u),(i&1u)!=0u);
 return reverseBits(j)>>(32u-p.z);
}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id:vec3u) {
 let i=id.x;if(i>=p.x){return;}
 let base=4u*p.y;
 if(p.w==0u){
   var v=vec4u(0u);
   for(var k=0u;k<128u;k++){
     let j=circle(128u*i+k);
     for(var h=0u;h<4u;h++){
       let pos=h*p.y+j;
       v[h]=add(v[h],sub(aux[4u+pos],aux[h]));
       data[pos]=v[h];
     }
   }
   writeQ(p.y+i,v);
 }else if(p.w==1u){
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
