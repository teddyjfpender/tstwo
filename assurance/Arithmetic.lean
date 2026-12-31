import Std

-- Canonical limb arithmetic. x and y denote the unsigned input words.
def P : Nat := 2147483647

theorem reduce (s : Nat) (hs : s < 2 * P) :
    (if s < P then s else s - P) = s % P := by
  unfold P at *
  split <;> omega

theorem add (x y : Nat) (hx : x < P) (hy : y < P) :
    (if x + y < P then x + y else x + y - P) = (x + y) % P := by
  apply reduce
  omega

theorem sub (x y : Nat) (hx : x < P) (hy : y < P) :
    (if x < y then x + P - y else x - y) = (x + P - y) % P := by
  unfold P at *
  split <;> omega

-- The product splits into a low 31-bit word and its carry. This also
-- covers the all-ones low word, which is not itself a canonical operand.
theorem mul (x y : Nat) (hx : x < P) (hy : y < P) :
    let lo := (x*y) % 2147483648
    let hi := (x*y) / 2147483648
    (if lo + hi < P then lo + hi else lo + hi - P) = (x*y) % P := by
  have bound := Nat.mul_le_mul (Nat.le_of_lt hx) (Nat.le_of_lt hy)
  unfold P at *
  dsimp
  split <;> omega

theorem decodeWord (x : Nat) (h : x < 4294967296) :
    x % 256 + x / 256 % 256 * 256 + x / 65536 % 256 * 65536 +
      x / 16777216 % 256 * 16777216 = x := by omega

theorem openingBlock (i n : Nat) (hi : i < 128 * n) :
    let base := i / 128 * 128
    base ≤ i ∧ i < base + 128 ∧ base + 128 ≤ 128 * n := by
  dsimp
  omega

-- Binary64 nearest-even rounding on nonnegative integer intermediates.
-- The spacing is one up to 53 significant bits, then doubles per exponent.
def round53 (n : Nat) : Nat :=
  let step := 2 ^ (n.log2 - 52)
  let r := n % step
  if 2*r < step ∨ (2*r = step ∧ n / step % 2 = 0)
    then n - r else n + (step - r)

theorem roundingError (n : Nat) (h : n < 2^62) :
    round53 n ≤ n + 256 ∧ n ≤ round53 n + 256 := by
  by_cases hn : n = 0
  · subst n; simp [round53]
  have hl := (Nat.log2_lt (k := 62) hn).mpr h
  have hs : 2 ^ (n.log2 - 52) ≤ 2 ^ 9 :=
    Nat.pow_le_pow_right (by decide) (by omega)
  have hr := Nat.mod_lt n (Nat.pow_pos (n := n.log2 - 52) (a := 2) (by decide))
  unfold round53
  dsimp
  split <;> omega

-- All three rounded operations in the TypeScript high-word calculation.
-- Scaling by 2^-31 is exact. The quotient is below the signed i32 limit.
theorem highWord (x y : Nat) (hx : x < P) (hy : y < P) :
    let lo := x*y % 2147483648
    let hi := round53 (round53 (round53 (x*y) - lo) + 1073741824) / 2147483648
    hi = x*y / 2147483648 ∧ hi < 2147483648 := by
  have bound := Nat.mul_le_mul (Nat.le_of_lt hx) (Nat.le_of_lt hy)
  unfold P at *
  have e₁ := roundingError (x*y) (by omega)
  have e₂ := roundingError (round53 (x*y) - x*y % 2147483648) (by omega)
  have e₃ := roundingError (round53 (round53 (x*y) - x*y % 2147483648) + 1073741824) (by omega)
  dsimp
  omega

theorem roundedMul (x y : Nat) (hx : x < P) (hy : y < P) :
    let lo := x*y % 2147483648
    let hi := round53 (round53 (round53 (x*y) - lo) + 1073741824) / 2147483648
    let s := lo + hi
    (if s < P then s else s - P) = x*y % P := by
  dsimp
  rw [(highWord x y hx hy).1]
  exact mul x y hx hy
