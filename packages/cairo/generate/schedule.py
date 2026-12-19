from pathlib import Path
import re,sys
root=Path(sys.argv[1])
src=Path(__file__).with_suffix('.rs').read_text()
calls=[]
for f in sorted((root/'crates/cairo-air/src/components').glob('*.rs')):
 s=f.read_text()
 if f.stem in ('memory_address_to_id','memory_id_to_big','range_check_vector'): continue
 m=re.search(r'pub struct Eval \{(.*?)\}',s,re.S)
 if not m:continue
 fields=[]
 for k,t in re.findall(r'pub (\w+): ([\w:]+)',m[1]):
  if t=='Claim':
   claim=re.search(r'pub struct Claim \{(.*?)\}',s,re.S)[1]
   args=','.join(n+':'+('13' if n=='log_size' else '123456789') for n in re.findall(r'pub (\w+): u32',claim))
   fields.append(f'{k}:{f.stem}::Claim{{{args}}}')
  else:fields.append(k+':'+t+'::dummy()')
 calls.append(f'record("{f.stem}",{f.stem}::Eval{{'+','.join(fields)+'});')
(root/'crates/dev_utils/src/bin/tstwo_schedule.rs').write_text(src.replace('// GENERATED','\n'.join(calls)))
