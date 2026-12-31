import { poseidonHashMany, poseidonHash } from './hades';
import type { Channel , ChannelTime} from './index';
import { MutableChannelTime, ChannelUtils } from './index';
import { M31 as BaseField } from '../fields/m31';
import { QM31 as SecureField, SECURE_EXTENSION_DEGREE } from '../fields/qm31';

export const BYTES_PER_FELT252 = 31 as const; // Math.floor(252 / 8)
export const FELTS_PER_HASH = 8 as const;

// Pre-computed constants for performance
const STARKNET_PRIME = 0x800000000000011000000000000000000000000000000000000000000000001n;
const SHIFT_31 = 1n << 31n;
const SHIFT_32 = 1n << 32n;
const SHIFT_8 = 1n << 8n;
const MAX_U32 = 0xffffffffn;
const MAX_U8 = 0xffn;

/**
 * Represents a 252-bit field element compatible with Starknet's field.
 */
export class FieldElement252 {
  private constructor(private readonly value: bigint) {
    if (value < 0n || value >= STARKNET_PRIME) {
      throw new TypeError(`Value must be in range [0, ${STARKNET_PRIME})`);
    }
  }

  /** Factory method for creating zero element */
  static zero(): FieldElement252 {
    return new FieldElement252(0n);
  }

  /** Factory method for creating from bigint/number */
  static from(value: bigint | number): FieldElement252 {
    const v = typeof value === 'bigint' ? value : BigInt(value);
    return new FieldElement252(v % STARKNET_PRIME);
  }

  /** Factory method for creating from hex string */
  static fromHexBe(hex: string): FieldElement252 | null {
    try {
      const cleanHex = hex.startsWith('0x') ? hex : `0x${hex}`;
      return new FieldElement252(BigInt(cleanHex) % STARKNET_PRIME);
    } catch {
      return null;
    }
  }

  /** Addition operation */
  add(other: FieldElement252): FieldElement252 {
    return new FieldElement252((this.value + other.value) % STARKNET_PRIME);
  }

  /** Subtraction operation */
  sub(other: FieldElement252): FieldElement252 {
    return new FieldElement252((this.value - other.value + STARKNET_PRIME) % STARKNET_PRIME);
  }

  /** Multiplication operation */
  mul(other: FieldElement252): FieldElement252 {
    return new FieldElement252((this.value * other.value) % STARKNET_PRIME);
  }

  /** Floor division operation */
  floorDiv(other: FieldElement252): FieldElement252 {
    if (other.value === 0n) {
      throw new Error('Division by zero');
    }
    return new FieldElement252(this.value / other.value);
  }

  /** Get underlying bigint value */
  toBigInt(): bigint {
    return this.value;
  }

  /** Convert to big-endian bytes */
  toBytesBe(): Uint8Array {
    const bytes = new Uint8Array(32);
    let val = this.value;
    for (let i = 31; i >= 0; i--) {
      bytes[i] = Number(val & MAX_U8);
      val = val >> 8n;
    }
    return bytes;
  }

  /** Equality check */
  equals(other: FieldElement252): boolean {
    return this.value === other.value;
  }

  /** Try to convert to u32 */
  tryIntoU32(): number | null {
    return this.value <= MAX_U32 ? Number(this.value) : null;
  }

  /** Try to convert to u8 */
  tryIntoU8(): number | null {
    return this.value <= MAX_U8 ? Number(this.value) : null;
  }
}

/**
 * A channel that can be used to draw random elements from a Poseidon252 hash.
 *
 */
export class Poseidon252Channel implements Channel {
  readonly BYTES_PER_HASH = BYTES_PER_FELT252;
  private static readonly _constructorKey = Symbol('Poseidon252Channel.constructor');

  private constructor(
    key: symbol,
    private _digest: FieldElement252,
    private readonly _channelTime: MutableChannelTime
  ) {
    if (key !== Poseidon252Channel._constructorKey) {
      throw new Error('Poseidon252Channel constructor is private. Use factory methods.');
    }
  }

  /** Factory method for creating new Poseidon252Channel instances (API hygiene) */
  static create(): Poseidon252Channel {
    return new Poseidon252Channel(
      Poseidon252Channel._constructorKey,
      FieldElement252.zero(), // Default to zero field element
      new MutableChannelTime()
    );
  }

  /** Factory method for creating Poseidon252Channel from existing state (for cloning) */
  static fromState(
    digest: FieldElement252,
    channelTime: ChannelTime
  ): Poseidon252Channel {
    return new Poseidon252Channel(
      Poseidon252Channel._constructorKey,
      digest,
      channelTime.toMutable()
    );
  }

  clone(): Poseidon252Channel {
    return Poseidon252Channel.fromState(
      this._digest,
      this.getChannelTime()
    );
  }

  /** Current digest of the channel (immutable access) */
  digest(): FieldElement252 {
    return this._digest;
  }

  /** Get current channel time (immutable) */
  getChannelTime(): ChannelTime {
    return this._channelTime.toImmutable();
  }

  /** Updates the digest and increments the challenge counter */
  updateDigest(newDigest: FieldElement252): void {
    this._digest = newDigest;
    this._channelTime.inc_challenges();
  }

  /** Draw a felt252 value */
  private drawFelt252(): FieldElement252 {
    const res = FieldElement252.from(poseidonHash(
      this._digest.toBigInt(),
      BigInt(this._channelTime.n_sent)
    ));
    this._channelTime.inc_sent();
    return res;
  }

  /**
   * Generates a close-to uniform random vector of BaseField elements.
   * TODO(shahars): Understand if we really need uniformity here.
   */
  private drawBaseFelts(): [BaseField, BaseField, BaseField, BaseField, BaseField, BaseField, BaseField, BaseField] {
    let cur = this.drawFelt252();
    const u32s: number[] = [];

    for (let i = 0; i < 8; i++) {
      const next = cur.floorDiv(FieldElement252.from(SHIFT_31));
      const res = cur.sub(next.mul(FieldElement252.from(SHIFT_31)));
      cur = next;
      const u32Val = res.tryIntoU32();
      if (u32Val === null) {
        throw new Error('Failed to convert to u32');
      }
      u32s.push(u32Val);
    }

    const baseFields = u32s.map(x => BaseField.reduce(x));
    if (baseFields.length !== 8) {
      throw new Error('Expected exactly 8 base fields');
    }
    return baseFields as [BaseField, BaseField, BaseField, BaseField, BaseField, BaseField, BaseField, BaseField];
  }

  trailing_zeros(): number {
    // Rust takes the least significant 128 bits of the field element.
    let val = BigInt.asUintN(128, this._digest.toBigInt());

    // Count trailing zeros efficiently
    if (val === 0n) return 128;

    let count = 0;
    while ((val & 1n) === 0n && count < 128) {
      count++;
      val = val >> 1n;
    }

    return count;
  }

  mix_felts(felts: readonly SecureField[]): void {
    const res: bigint[] = [];
    res.push(this._digest.toBigInt());

    // Process felts in chunks of 2
    for (let i = 0; i < felts.length; i += 2) {
      const chunk = felts.slice(i, i + 2);
      let accumulator = FieldElement252.zero();

      for (const felt of chunk) {
        const m31Array = felt.to_m31_array();
        for (const m31 of m31Array) {
          accumulator = accumulator.mul(FieldElement252.from(SHIFT_31))
                                  .add(FieldElement252.from(m31.value));
        }
      }
      res.push(accumulator.toBigInt());
    }

    // TODO(shahars): do we need length padding?
    const newDigest = FieldElement252.from(poseidonHashMany(res));
    this.updateDigest(newDigest);
  }

  mix_u32s(data: readonly number[]): void {
    ChannelUtils.validateU32Array(data);

    const paddingLen = 6 - ((data.length + 6) % 7);

    // Pad data to multiple of 7
    const paddedData: number[] = [...data];
    for (let i = 0; i < paddingLen; i++) {
      paddedData.push(0);
    }

    const felts: bigint[] = [];

    // Process in chunks of 7
    for (let i = 0; i < paddedData.length; i += 7) {
      const chunk = paddedData.slice(i, i + 7);
      let accumulator = FieldElement252.zero();

      for (const val of chunk) {
        accumulator = accumulator.mul(FieldElement252.from(SHIFT_32))
                                .add(FieldElement252.from(val));
      }
      felts.push(accumulator.toBigInt());
    }

    // TODO(shahars): do we need length padding?
    const allFelts = [this._digest.toBigInt(), ...felts];
    const newDigest = FieldElement252.from(poseidonHashMany(allFelts));
    this.updateDigest(newDigest);
  }

  mix_u64(value: number | bigint): void {
    if (!ChannelUtils.isValidU64(value)) {
      throw new TypeError(`Invalid u64 value: ${value}`);
    }

    const val = typeof value === 'bigint' ? value : BigInt(value);

    // Split value to 32-bit limbs representing a big endian felt252
    const high = Number((val >> 32n) & MAX_U32);
    const low = Number(val & MAX_U32);
    this.mix_u32s([0, 0, 0, 0, 0, high, low]);
  }

  draw_felt(): SecureField {
    const felts = this.drawBaseFelts();
    return SecureField.from_m31_array([felts[0], felts[1], felts[2], felts[3]]);
  }

  draw_felts(nFelts: number): SecureField[] {
    ChannelUtils.validateFeltCount(nFelts);

    if (nFelts === 0) return [];

    const result: SecureField[] = [];
    let feltBuffer: BaseField[] = [];

    while (result.length < nFelts) {
      if (feltBuffer.length < SECURE_EXTENSION_DEGREE) {
        const newFelts = this.drawBaseFelts();
        feltBuffer.push(...newFelts);
      }

      const secureFelt = SecureField.from_m31_array([
        feltBuffer.shift()!,
        feltBuffer.shift()!,
        feltBuffer.shift()!,
        feltBuffer.shift()!,
      ]);
      result.push(secureFelt);
    }

    return result;
  }

  draw_random_bytes(): Uint8Array {
    let cur = this.drawFelt252();
    const bytes = new Uint8Array(31);

    for (let i = 0; i < 31; i++) {
      const next = cur.floorDiv(FieldElement252.from(SHIFT_8));
      const res = cur.sub(next.mul(FieldElement252.from(SHIFT_8)));
      cur = next;
      const byteVal = res.tryIntoU8();
      if (byteVal === null) {
        throw new Error('Failed to convert to u8');
      }
      bytes[i] = byteVal;
    }

    return bytes;
  }
}
