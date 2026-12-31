export function bitReverseIndex(idx: number, logSize: number): number {
  let rev = 0;
  for (let i = 0; i < logSize; i++) {
    rev = (rev << 1) | (idx & 1);
    idx >>>= 1;
  }
  return rev;
}
