from pathlib import Path
import sys,re,json
s=(Path(sys.argv[1])/'crates/common/src/preprocessed_consts/poseidon.rs').read_text().split('pub const POSEIDON_ROUND_KEYS:')[1].split('=')[1].split(';')[0]
keys=list(map(int,re.findall(r'\d+',s)))
assert len(keys)==420
values=[sum(x<<(64*j) for j,x in enumerate(keys[i:i+4])) for i in range(0,len(keys),4)]
print(json.dumps([[(values[3*i+j//10]>>(27*(j%10)))&0x7ffffff for j in range(30)] for i in range(35)]))
