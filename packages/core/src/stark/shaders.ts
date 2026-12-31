import { IV, SIGMA } from '../vcs/blake2s_ref';

// One dispatch per FFT stage or Merkle level. Separate passes in the same
// command buffer order dependencies without a host round trip.
const bindings = `
@group(0) @binding(0) var<storage, read_write> data: array<u32>;
@group(0) @binding(1) var<storage, read> aux: array<u32>;
@group(0) @binding(2) var<uniform> p: vec4u;
`;
export const transformShader = bindings + `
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
  let base=8u*(p.x+i);
  let width=p.y+p.z;
  var l=A^vec4u(0x01010020u,0u,0u,0u);
  var r=B;
  for(var k=0u;k<max(width,1u);k+=16u){
    var m:array<u32,16>;
    for(var j=0u;j<16u;j++){
      m[j]=0u; let w=j+k;
      if(w<p.z){m[j]=data[2u*base+w];}
      else if(w<width){m[j]=aux[p.w+i*p.y+w-p.z];}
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
