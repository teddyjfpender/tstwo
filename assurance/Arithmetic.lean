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

-- Recovering the carry in mulM31, conditional on the stated floating
-- point error bound. No floating point semantics are assumed by omega.
theorem carry (n approx : Int)
    (e : -768 ≤ approx - n ∧ approx - n ≤ 768) :
    (approx - n % 2147483648 + 1073741824) / 2147483648 = n / 2147483648 := by
  omega

theorem decodeWord (x : Nat) (h : x < 4294967296) :
    x % 256 + x / 256 % 256 * 256 + x / 65536 % 256 * 65536 +
      x / 16777216 % 256 * 16777216 = x := by omega

theorem openingBlock (i n : Nat) (hi : i < 128 * n) :
    let base := i / 128 * 128
    base ≤ i ∧ i < base + 128 ∧ base + 128 ≤ 128 * n := by
  dsimp
  omega
