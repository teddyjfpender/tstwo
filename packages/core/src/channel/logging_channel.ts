import type { Channel, MerkleChannel } from './index';
import type { ChannelTime } from './index';
import type { QM31 as SecureField } from '../fields/qm31';

/**
 * Logger interface for channel operations.
 * This allows for different logging implementations (console, file, etc.)
 */
export interface ChannelLogger {
  logMix<T>(operation: string, state: string, input: T, newState: string): void;
  logDraw<T>(operation: string, state: string, output: T, newState: string): void;
}

/** Default console logger implementation */
export class ConsoleChannelLogger implements ChannelLogger {
  constructor(private readonly enabled: boolean = false) {}

  logMix<T>(operation: string, state: string, input: T, newState: string): void {
    if (this.enabled) {
      console.debug(`[Channel ${operation}] State: ${state}`);
      console.debug(`[Channel ${operation}] Input: ${JSON.stringify(input)}`);
      console.debug(`[Channel ${operation}] New State: ${newState}`);
    }
  }

  logDraw<T>(operation: string, state: string, output: T, newState: string): void {
    if (this.enabled) {
      console.debug(`[Channel ${operation}] State: ${state}`);
      console.debug(`[Channel ${operation}] Output: ${JSON.stringify(output)}`);
      console.debug(`[Channel ${operation}] New State: ${newState}`);
    }
  }
}

/**
 * A channel wrapper that logs all operations for debugging purposes.
 *
 */
export class LoggingChannel<C extends Channel> implements Channel {
  readonly BYTES_PER_HASH: number;

  private constructor(
    private readonly _channel: C,
    private readonly _logger: ChannelLogger
  ) {
    this.BYTES_PER_HASH = _channel.BYTES_PER_HASH;
  }

  /** Factory method for creating new LoggingChannel instances (API hygiene) */
  static create<C extends Channel>(
    channel: C,
    logger: ChannelLogger = new ConsoleChannelLogger()
  ): LoggingChannel<C> {
    return new LoggingChannel(channel, logger);
  }

  /** Factory method for creating LoggingChannel with console logging enabled */
  static withConsoleLogging<C extends Channel>(channel: C): LoggingChannel<C> {
    return new LoggingChannel(channel, new ConsoleChannelLogger(true));
  }

  get channel(): C {
    return this._channel;
  }

  clone(): LoggingChannel<C> {
    return new LoggingChannel(this._channel.clone() as C, this._logger);
  }

  /** Get current channel time (immutable) */
  getChannelTime(): ChannelTime {
    return this._channel.getChannelTime();
  }

  trailing_zeros(): number {
    return this._channel.trailing_zeros();
  }

  mix_felts(felts: readonly SecureField[]): void {
    const initialState = stateOf(this._channel);
    this._channel.mix_felts(felts);
    const newState = stateOf(this._channel);
    this._logger.logMix('mix_felts', initialState, felts, newState);
  }

  mix_u32s(data: readonly number[]): void {
    const initialState = stateOf(this._channel);
    this._channel.mix_u32s(data);
    const newState = stateOf(this._channel);
    this._logger.logMix('mix_u32s', initialState, data, newState);
  }

  mix_u64(value: number | bigint): void {
    const initialState = stateOf(this._channel);
    this._channel.mix_u64(value);
    const newState = stateOf(this._channel);
    this._logger.logMix('mix_u64', initialState, value, newState);
  }

  draw_felt(): SecureField {
    const initialState = stateOf(this._channel);
    const output = this._channel.draw_felt();
    const newState = stateOf(this._channel);
    this._logger.logDraw('draw_felt', initialState, output, newState);
    return output;
  }

  draw_felts(n_felts: number): SecureField[] {
    const initialState = stateOf(this._channel);
    const output = this._channel.draw_felts(n_felts);
    const newState = stateOf(this._channel);
    this._logger.logDraw('draw_felts', initialState, { n_felts, result_length: output.length }, newState);
    return output;
  }

  draw_random_bytes(): Uint8Array {
    const initialState = stateOf(this._channel);
    const output = this._channel.draw_random_bytes();
    const newState = stateOf(this._channel);
    this._logger.logDraw('draw_random_bytes', initialState, { length: output.length }, newState);
    return output;
  }
}

/**
 * A Merkle channel wrapper that logs root mixing operations.
 */
export class LoggingMerkleChannel<Hash> implements MerkleChannel<Hash> {
  private constructor(private readonly _logger: ChannelLogger) {}

  /** Factory method for creating new LoggingMerkleChannel instances */
  static create<Hash>(logger: ChannelLogger = new ConsoleChannelLogger()): LoggingMerkleChannel<Hash> {
    return new LoggingMerkleChannel(logger);
  }

  /** Factory method for creating LoggingMerkleChannel with console logging enabled */
  static withConsoleLogging<Hash>(): LoggingMerkleChannel<Hash> {
    return new LoggingMerkleChannel(new ConsoleChannelLogger(true));
  }

  mix_root(channel: Channel, root: Hash): void {
    const initialState = stateOf(channel);

    // We need to call the actual mix_root implementation
    // This would typically be delegated to the underlying MerkleChannel implementation
    // For now, we'll assume the channel has a mix_root method or similar
    if ('mix_root' in channel && typeof channel.mix_root === 'function') {
      (channel.mix_root as (root: Hash) => void)(root);
    } else {
      // Fallback: treat root as bytes and mix them
      if (root && typeof root === 'object' && 'bytes' in root) {
        const bytes = root.bytes as Uint8Array;
        const u32Array: number[] = [];
        for (let i = 0; i < bytes.length; i += 4) {
          const view = new DataView(bytes.buffer, i, Math.min(4, bytes.length - i));
          u32Array.push(view.getUint32(0, true));
        }
        channel.mix_u32s(u32Array);
      }
    }

    const newState = stateOf(channel);
    this._logger.logMix('mix_root', initialState, root, newState);
  }
}

function stateOf(channel: Channel): string {
  try {
    if ('digest' in channel && typeof channel.digest === 'function') {
      const read = channel.digest as () => unknown;
      const digest = read.call(channel);
      if (digest && typeof digest === 'object') {
        if ('toBigInt' in digest && typeof digest.toBigInt === 'function') {
          const convert = digest.toBigInt as () => bigint;
          return `digest: 0x${convert.call(digest).toString(16)}`;
        }
        if ('bytes' in digest && digest.bytes instanceof Uint8Array)
          return 'digest: ' + Array.from(digest.bytes, b => b.toString(16).padStart(2, '0')).join('');
      }
    }
  } catch { /* Logging must not change the transcript. */ }
  return 'unknown state';
}
