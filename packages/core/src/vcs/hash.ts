/**
 * Base interface for hash objects.
 * Port of `vcs/hash.rs` trait `Hash`.
 * See original Rust reference above for trait bounds.
 */
export interface HashLike {
  /** Return the raw bytes for this hash. */
  asBytes(): Uint8Array;

  /** String representation, typically hex encoded. */
  toString(): string;

  /** Compares this hash with another hash for equality. */
  equals(other: HashLike): boolean;
}
