/** Interface for a channel capable of providing random bytes. */
export interface QueryChannel {
  draw_random_bytes(): Uint8Array;
}

export const UPPER_BOUND_QUERY_BYTES = 4 as const;

/**
 * An ordered set of query positions.
 */
export class Queries {
  private static readonly _constructorKey = Symbol('Queries.constructor');

  private constructor(
    key: symbol,
    private readonly _positions: readonly number[],
    private readonly _logDomainSize: number
  ) {
    if (key !== Queries._constructorKey) {
      throw new Error('Queries constructor is private. Use factory methods.');
    }

    QueryUtils.validateLogDomainSize(_logDomainSize);
    const maxQuery = (2 ** _logDomainSize) - 1;
    for (let i = 0; i < _positions.length; i++) {
      const pos = _positions[i]!;
      if (!Number.isInteger(pos) || pos < 0 || pos > maxQuery) {
        throw new TypeError(`Invalid position at index ${i}: ${pos}`);
      }
      if (i > 0 && _positions[i - 1]! > pos) {
        throw new TypeError('Positions must be sorted in ascending order');
      }
    }
  }

  static generate(
    channel: QueryChannel,
    logDomainSize: number,
    nQueries: number,
  ): Queries {
    QueryUtils.validateLogDomainSize(logDomainSize);
    QueryUtils.validateNQueries(nQueries);
    const queries = new Set<number>();
    const maxQuery = (2 ** logDomainSize) - 1;

    // Rust counts draws before deduplicating. Duplicate positions consume a draw.
    let draws = 0;
    while (draws < nQueries) {
      const bytes = channel.draw_random_bytes();
      if (bytes.length < 4) throw new Error("query channel must supply at least one u32");
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i + UPPER_BOUND_QUERY_BYTES <= bytes.length; i += UPPER_BOUND_QUERY_BYTES) {
        const bits = view.getUint32(i, true); // Little-endian
        queries.add(bits & maxQuery);
        if (++draws === nQueries) break;
      }
    }

    return new Queries(
      Queries._constructorKey,
      Array.from(queries).sort((a, b) => a - b),
      logDomainSize
    );
  }

  static fromPositions(positions: readonly number[], logDomainSize: number): Queries {
    return new Queries(Queries._constructorKey, [...positions], logDomainSize);
  }

  /**
   * Calculates the matching query indices in a folded domain.
   * Each domain point is doubled given `this` (the queries of the original domain)
   * and the number of folds between domains.
   */
  fold(nFolds: number): Queries {
    if (!Number.isInteger(nFolds) || nFolds < 0) {
      throw new TypeError('nFolds must be a non-negative integer');
    }
    if (nFolds > this._logDomainSize) {
      throw new Error('nFolds too large');
    }

    const folded = Array.from(new Set(this._positions.map((q) => q >> nFolds)));
    // Shifting sorted non-negative positions preserves order.

    return new Queries(
      Queries._constructorKey,
      folded,
      this._logDomainSize - nFolds
    );
  }

  get positions(): readonly number[] {
    return this._positions;
  }

  get log_domain_size(): number {
    return this._logDomainSize;
  }

  get length(): number {
    return this._positions.length;
  }

  /** Iterator support for positions */
  [Symbol.iterator](): Iterator<number> {
    return this._positions[Symbol.iterator]();
  }

  clone(): Queries {
    return new Queries(Queries._constructorKey, [...this._positions], this._logDomainSize);
  }

  /** Check equality with another Queries instance */
  equals(other: Queries): boolean {
    return (
      this._logDomainSize === other._logDomainSize &&
      this._positions.length === other._positions.length &&
      this._positions.every((pos, i) => pos === other._positions[i])
    );
  }

  /** Convert to a plain object for serialization */
  toJSON(): { positions: number[]; logDomainSize: number } {
    return {
      positions: [...this._positions],
      logDomainSize: this._logDomainSize,
    };
  }

  /** Create from a plain object (for deserialization) */
  static fromJSON(data: { positions: number[]; logDomainSize: number }): Queries {
    return Queries.fromPositions(data.positions, data.logDomainSize);
  }
}

/**
 * Utility namespace for query operations with type safety and validation.
 * **API Hygiene:** Centralized validation and utility functions
 */
export namespace QueryUtils {
  /** Maximum safe log domain size for JavaScript */
  export const MAX_LOG_DOMAIN_SIZE = 31 as const;

  /** Minimum log domain size */
  export const MIN_LOG_DOMAIN_SIZE = 0 as const;

  /**
   * Validates log domain size parameter for type safety.
   * @throws TypeError if logDomainSize is not a valid non-negative integer
   */
  export function validateLogDomainSize(logDomainSize: number): void {
    if (!Number.isInteger(logDomainSize)) {
      throw new TypeError('logDomainSize must be an integer');
    }
    if (logDomainSize < MIN_LOG_DOMAIN_SIZE) {
      throw new TypeError(`logDomainSize must be at least ${MIN_LOG_DOMAIN_SIZE}`);
    }
    if (logDomainSize > MAX_LOG_DOMAIN_SIZE) {
      throw new TypeError(`logDomainSize must be at most ${MAX_LOG_DOMAIN_SIZE}`);
    }
  }

  /**
   * Validates number of queries parameter for type safety.
   * @throws TypeError if nQueries is not a valid non-negative integer
   */
  export function validateNQueries(nQueries: number): void {
    if (!Number.isInteger(nQueries)) {
      throw new TypeError('nQueries must be an integer');
    }
    if (nQueries < 0) {
      throw new TypeError('nQueries must be non-negative');
    }
  }

  /** Type guard to check if a value is a valid query channel. */
  export function isValidQueryChannel(channel: unknown): channel is QueryChannel {
    return (
      typeof channel === 'object' &&
      channel !== null &&
      'draw_random_bytes' in channel &&
      typeof channel.draw_random_bytes === 'function'
    );
  }

  /**
   * Validates that a channel implements the required interface.
   * @throws TypeError if channel doesn't implement QueryChannel interface
   */
  export function validateQueryChannel(channel: unknown): void {
    if (!isValidQueryChannel(channel)) {
      throw new TypeError('channel must implement QueryChannel interface');
    }
  }
}
