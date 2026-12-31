import type { Channel } from './channel';
export type ColumnVec<T> = T[];
export class FriConfig {
    private static readonly LOG_MIN_LAST_LAYER_DEGREE_BOUND = 0;
    private static readonly LOG_MAX_LAST_LAYER_DEGREE_BOUND = 10;
    private static readonly LOG_MIN_BLOWUP_FACTOR = 1;
    private static readonly LOG_MAX_BLOWUP_FACTOR = 16;

    public readonly log_blowup_factor: number;
    public readonly log_last_layer_degree_bound: number;
    public readonly n_queries: number;

    /**
     * Creates a new FRI configuration.
     * 
     * @throws Error if parameters are out of valid ranges
     */
    constructor(log_last_layer_degree_bound: number, log_blowup_factor: number, n_queries: number) {
        if (![log_last_layer_degree_bound, log_blowup_factor, n_queries].every(Number.isSafeInteger) || n_queries <= 0) {
            throw new Error("invalid FRI parameters");
        }
        if (log_last_layer_degree_bound < FriConfig.LOG_MIN_LAST_LAYER_DEGREE_BOUND ||
            log_last_layer_degree_bound > FriConfig.LOG_MAX_LAST_LAYER_DEGREE_BOUND) {
            throw new Error(`log_last_layer_degree_bound must be between ${FriConfig.LOG_MIN_LAST_LAYER_DEGREE_BOUND} and ${FriConfig.LOG_MAX_LAST_LAYER_DEGREE_BOUND}`);
        }
        if (log_blowup_factor < FriConfig.LOG_MIN_BLOWUP_FACTOR ||
            log_blowup_factor > FriConfig.LOG_MAX_BLOWUP_FACTOR) {
            throw new Error(`log_blowup_factor must be between ${FriConfig.LOG_MIN_BLOWUP_FACTOR} and ${FriConfig.LOG_MAX_BLOWUP_FACTOR}`);
        }
        this.log_last_layer_degree_bound = log_last_layer_degree_bound;
        this.log_blowup_factor = log_blowup_factor;
        this.n_queries = n_queries;
    }

    /**
     * Creates a new FRI configuration (Rust-style static constructor).
     * 
     * @throws Error if parameters are out of valid ranges
     */
    static new(log_last_layer_degree_bound: number, log_blowup_factor: number, n_queries: number): FriConfig {
        return new FriConfig(log_last_layer_degree_bound, log_blowup_factor, n_queries);
    }

    last_layer_domain_size(): number {
        return 1 << (this.log_last_layer_degree_bound + this.log_blowup_factor);
    }

    security_bits(): number {
        return this.log_blowup_factor * this.n_queries;
    }

    mixInto(channel: Channel): void {
        channel.mix_u64(this.log_blowup_factor);
        channel.mix_u64(this.n_queries);
        channel.mix_u64(this.log_last_layer_degree_bound);
    }

    // TypeScript-style method aliases for compatibility
    lastLayerDomainSize(): number {
        return this.last_layer_domain_size();
    }

    securityBits(): number {
        return this.security_bits();
    }
}
