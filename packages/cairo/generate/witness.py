"""Lower straight-line SIMD witness row expressions to a scalar instruction DAG.
Regeneration requires tree-sitter 0.27.0 and tree-sitter-rust 0.24.2."""
from tree_sitter import Language,Parser
import tree_sitter_rust
from pathlib import Path
import re,sys,json
parser=Parser(Language(tree_sitter_rust.language()))
def txt(n): return n.text.decode().strip()
def walk(n):
 yield n
 for c in n.named_children:yield from walk(c)
def compile_row(f):
 src=f.read_bytes()
 ast=parser.parse(src)
 if b'*row[' not in src:return
 stmt=next(n for n in walk(ast.root_node) if n.type=='assignment_expression' and txt(n).startswith('*row['))
 block=stmt.parent.parent
 deps={};bindings={};outputs={};ops=[];codes={}
 def emit(*parts):
  if parts not in codes:
   codes[parts]=len(ops)
   ops.append(parts)
  return codes[parts]
 def const(v):return emit('c',v)
 def ref(n):
  s=txt(n);t=n.type;cs=n.named_children
  if t=='identifier':
   if s in bindings:
    val=bindings[s]
    if type(val)==int:return val
    v=ref(val);bindings[s]=v;return v
   if s.startswith(('Felt252_','BigUInt_')):
    return emit('big',str(sum(int(x)<<(64*j) for j,x in enumerate(s.split('_')[1 if s.startswith('Felt') else 4:]))))
   if s.endswith('_segment_start'):return emit('start')
   if s.endswith('_input'):return emit('input')
   if s in ('seq','row_index'):return emit('i')
   m=re.fullmatch(r'(?:M31|UInt16|UInt32|UInt64)_(\d+)',s)
   if m:return const(int(m[1]))
   raise ValueError(s)
  if t=='integer_literal':return const(int(s))
  if t in ('parenthesized_expression','reference_expression'):return ref(cs[-1])
  if t in ('tuple_expression','array_expression'):return emit('tuple',*map(ref,cs))
  if t in ('field_expression','index_expression'):
   x=ref(cs[0]);k=txt(cs[1])
   if t=='field_expression':return emit('get',x,{'pc':0,'ap':1,'fp':2}.get(k,int(k) if k.isdigit() else -1))
   return emit('get',x,int(k))
  if t=='binary_expression':
   op=txt(n.child_by_field_name('operator'))
   return emit(op,ref(cs[0]),ref(cs[1]))
  if t=='unary_expression':return ref(cs[-1]) if s.startswith('*') else emit('neg',ref(cs[-1]))
  if t=='call_expression':
   fn=cs[0];args=cs[-1].named_children
   if fn.type=='field_expression':
    a,b=fn.named_children;method=txt(b)
    if method=='deduce_output':return emit(txt(a).replace('_state',''),*map(ref,args))
    if method=='packed_at':return emit('en' if txt(a)=='enabler_col' else 'i')
    if method=='unwrap_or':return emit('mult')
    if method=='as_m31':return ref(a)
    return emit(method,ref(a),*map(ref,args))
   name=txt(fn)
   if name in ['PackedUInt16::from_m31','PackedUInt32::from_m31','PackedM31::broadcast','M31::from','PackedBool::from_m31']:return ref(args[0])
   return emit(name,*map(ref,args))
  raise ValueError(t+':'+s[:60])
 for x in block.named_children:
  if x.type=='let_declaration':
   name=txt(x.child_by_field_name('pattern'))
   bindings[name]=x.child_by_field_name('value')
  if x.type=='expression_statement' and txt(x).startswith('*row['):
   a,b=x.named_children[0].named_children
   outputs[int(txt(a)[5:-1])]=ref(b)
  if x.type=='expression_statement' and txt(x).startswith('*sub_component_inputs.'):
   a,b=x.named_children[0].named_children
   name,index=re.fullmatch(r'\*sub_component_inputs\.(\w+)\[(\d+)\]',txt(a)).groups()
   if name in ['blake_round','triple_xor_32','blake_g','poseidon_full_round_chain','poseidon_3_partial_rounds_chain','cube_252','range_check_felt_252_width_27','partial_ec_mul']:
    deps.setdefault(name,{})[int(index)]=ref(b)
 if outputs:return [ops,[outputs[i] for i in range(len(outputs))],{k:[v[i] for i in range(len(v))] for k,v in deps.items()}]
root=Path(sys.argv[1])
for f in sorted((root/'crates/prover/src/witness/components').glob('*.rs')):
 try:
  p=compile_row(f)
  if p:print(json.dumps([f.stem,*p],separators=(',',':')))
 except Exception as ex:raise ValueError(f.stem) from ex
