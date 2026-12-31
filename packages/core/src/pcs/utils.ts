/**
 * A container that holds an element for each commitment tree.
 */
export class TreeVec<T> {
  private constructor(private readonly data: T[]) {
    // Validate input
    if (!Array.isArray(data)) {
      throw new Error('TreeVec: data must be an array');
    }
  }

  /**
   * Create a new TreeVec from a vector.
   * **API hygiene:** Static factory method instead of direct constructor access
   */
  static new<T>(vec: T[]): TreeVec<T> {
    return new TreeVec([...vec]); // Clone for safety
  }

  /** Create an empty TreeVec. */
  static empty<T>(): TreeVec<T> {
    return new TreeVec<T>([]);
  }

  /** Map function over the TreeVec elements. */
  map<U>(f: (value: T) => U): TreeVec<U> {
    return new TreeVec(this.data.map(f));
  }

  /** Zip this TreeVec with another TreeVec. */
  zip<U>(other: TreeVec<U>): TreeVec<[T, U]> {
    const minLength = Math.min(this.data.length, other.data.length);
    const result: [T, U][] = [];

    for (let i = 0; i < minLength; i++) {
      result.push([this.data[i]!, other.data[i]!]);
    }

    return new TreeVec(result);
  }

  /** Zip this TreeVec with another TreeVec, ensuring equal lengths. */
  zipEq<U>(other: TreeVec<U>): TreeVec<[T, U]> {
    if (this.data.length !== other.data.length) {
      throw new Error(`TreeVec.zipEq: length mismatch (${this.data.length} vs ${other.data.length})`);
    }
    return this.zip(other);
  }

  /** Get a reference TreeVec. */
  asRef(): TreeVec<T> {
    return new TreeVec([...this.data]);
  }

  get length(): number {
    return this.data.length;
  }

  /** Get element at index. */
  at(index: number): T | undefined {
    return this.data[index];
  }

  /** Get element at index (throws if out of bounds). */
  get(index: number): T {
    if (index < 0 || index >= this.data.length) {
      throw new Error(`TreeVec.get: index ${index} out of bounds (length: ${this.data.length})`);
    }
    return this.data[index]!;
  }

  /** Set element at index. */
  set(index: number, value: T): void {
    if (index < 0 || index >= this.data.length) {
      throw new Error(`TreeVec.set: index ${index} out of bounds (length: ${this.data.length})`);
    }
    this.data[index] = value;
  }

  /** Iterator over the TreeVec elements. */
  *[Symbol.iterator](): Iterator<T> {
    for (const item of this.data) {
      yield item;
    }
  }

  /** Convert to plain array. */
  toArray(): T[] {
    return [...this.data];
  }

  /** Push an element to the TreeVec. */
  push(value: T): void {
    this.data.push(value);
  }

  /** Check if TreeVec is empty. */
  isEmpty(): boolean {
    return this.data.length === 0;
  }
}
