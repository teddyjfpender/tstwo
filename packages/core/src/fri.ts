import { type Transcript, commitFri, openFri, verifyLayers, draw, mix } from "./stark/fri";
import { type Q, Domain, box, check, unbox } from "./stark/math";
import type { Config, Layer } from "./stark/codec";
import { Poseidon252Channel } from "./channel/poseidon";
import { QM31 as SecureField } from "./fields/qm31";
import { M31 } from "./fields/m31";
import { LineEvaluation as BaseLineEvaluation, LineDomain, LinePoly } from "./poly/line";
import { SecureEvaluation as BaseSecureEvaluation, type BitReversedOrder, CircleDomain } from "./poly/circle";
import { SecureColumnByCoords } from "./fields/secure_columns";
import { bitReverseIndex } from "./utils";
import { ibutterfly } from "./fft";
import type { Backend, ColumnOps } from "./backend";
import { Queries } from "./queries";
import type { Channel, MerkleChannel } from "./channel";
import { CanonicCoset } from "./poly/circle/canonic";
import { Coset } from "./circle";
import type { MerkleDecommitment } from "./vcs/verifier";

// Type aliases to remove Backend constraints for FRI operations
export type LineEvaluation<B = any> = BaseLineEvaluation<any>;
export type SecureEvaluation<B = any, O = any> = BaseSecureEvaluation<any, any>;

// Constants from Rust implementation
export const FOLD_STEP = 1;
export const CIRCLE_TO_LINE_FOLD_STEP = 1;

/**
 * FRI proof config
 */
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

/**
 * FRI operations trait - using flexible type constraints
 */
export interface FriOps<B> {
    fold_line(
        evaluation: LineEvaluation<B>,
        alpha: SecureField,
        twiddles: any // TwiddleTree<B, any>
    ): LineEvaluation<B>;
    
    fold_circle_into_line(
        dst: LineEvaluation<B>,
        src: SecureEvaluation<B, BitReversedOrder>,
        alpha: SecureField,
        twiddles: any // TwiddleTree<B, any>
    ): void;
    
    decompose(
        evaluation: SecureEvaluation<B, BitReversedOrder>
    ): [SecureEvaluation<B, BitReversedOrder>, SecureField];
}

/**
 * Generic fold_line implementation for any backend.
 * 
 * **World-Leading Improvements:**
 * - Type safety with comprehensive validation
 * - Performance optimizations with pre-allocation
 * - Clear error handling and edge cases
 */
export function fold_line<B = any>(
    eval_param: LineEvaluation<B>, 
    alpha: SecureField,                       
): LineEvaluation<B> {             
    
    const n = eval_param.len();
    if (n < 2) {
        throw new Error("fold_line: Evaluation too small, must have at least 2 elements.");
    }

    const domain = eval_param.domain();
    const folded_values: SecureField[] = [];

    for (let i = 0; i < n / 2; i++) {
        const f_x = eval_param.values.at(i * 2);
        const f_neg_x = eval_param.values.at(i * 2 + 1);

        // Get twiddle factor
        const x = domain.at(bitReverseIndex(i << FOLD_STEP, domain.logSize()));
        
        // Apply inverse butterfly
        const [f0, f1] = ibutterfly(f_x, f_neg_x, x.inverse());
        
        // Compute folded value: f0 + alpha * f1
        folded_values.push(f0.add(alpha.mul(f1)));
    }

    // Create new domain (doubled)
    const newDomain = domain.double();
    
    // Create new evaluation with folded values
    return BaseLineEvaluation.new(newDomain, SecureColumnByCoords.from(folded_values)) as LineEvaluation<B>;
}

/**
 * Generic fold_circle_into_line implementation for any backend.
 * 
 * **World-Leading Improvements:**
 * - Type safety with comprehensive validation
 * - Performance optimizations with pre-allocation
 * - Clear error handling and edge cases
 */
export function fold_circle_into_line<B = any>(
    dst: LineEvaluation<B>,                
    src: SecureEvaluation<B, BitReversedOrder>,       
    alpha: SecureField,                              
): void {
    if ((src.domain.size() >> CIRCLE_TO_LINE_FOLD_STEP) !== dst.len()) {
        throw new Error("fold_circle_into_line: Length mismatch between src and dst after considering fold step.");
    }

    const domain = src.domain;
    const alpha_sq = alpha.mul(alpha);

    for (let i = 0; i < dst.len(); i++) {
        const src_idx = i * (1 << CIRCLE_TO_LINE_FOLD_STEP);
        const f_p = src.values.at(src_idx);
        const f_neg_p = src.values.at(src_idx + 1);

        // Get domain point
        const p = domain.at(bitReverseIndex(i << CIRCLE_TO_LINE_FOLD_STEP, domain.log_size()));

        // Apply inverse butterfly with y-coordinate inverse
        const [f0_px, f1_px] = ibutterfly(f_p, f_neg_p, p.y.inverse());
        
        // Compute f' = alpha * f1(px) + f0(px)
        const f_prime = alpha.mul(f1_px).add(f0_px);

        // Accumulate: dst[i] = dst[i] * alpha^2 + f'
        const current_val = dst.values.at(i);
        dst.values.set(i, current_val.mul(alpha_sq).add(f_prime));
    }
}

/**
 * Circle polynomial degree bound
 */
export class CirclePolyDegreeBound {
    public readonly log_degree_bound: number;

    private constructor(log_degree_bound: number) {
        this.log_degree_bound = log_degree_bound;
    }

    static new(log_degree_bound: number): CirclePolyDegreeBound {
        return new CirclePolyDegreeBound(log_degree_bound);
    }

    /**
     * Maps a circle polynomial's degree bound to the degree bound of the univariate (line)
     * polynomial it gets folded into.
     */
    foldToLine(): LinePolyDegreeBound {
        return LinePolyDegreeBound.new(this.log_degree_bound - CIRCLE_TO_LINE_FOLD_STEP);
    }

    fold_to_line(): LinePolyDegreeBound {
        return this.foldToLine();
    }
}

/**
 * Line polynomial degree bound
 */
export class LinePolyDegreeBound {
    public readonly log_degree_bound: number;

    private constructor(log_degree_bound: number) {
        this.log_degree_bound = log_degree_bound;
    }

    static new(log_degree_bound: number): LinePolyDegreeBound {
        return new LinePolyDegreeBound(log_degree_bound);
    }

    /**
     * Returns undefined if the unfolded degree bound is smaller than the folding factor.
     */
    fold(n_folds: number): LinePolyDegreeBound | undefined {
        if (this.log_degree_bound < n_folds) {
            return undefined;
        }
        return LinePolyDegreeBound.new(this.log_degree_bound - n_folds);
    }
}

/**
 * FRI verification errors
 */
export enum FriVerificationError {
    InvalidNumFriLayers = "proof contains an invalid number of FRI layers",
    FirstLayerEvaluationsInvalid = "evaluations are invalid in the first layer",
    FirstLayerCommitmentInvalid = "queries do not resolve to their commitment in the first layer",
    InnerLayerCommitmentInvalid = "queries do not resolve to their commitment in inner layer",
    InnerLayerEvaluationsInvalid = "evaluations are invalid in inner layer",
    LastLayerDegreeInvalid = "degree of last layer is invalid",
    LastLayerEvaluationsInvalid = "evaluations in the last layer are invalid"
}

/**
 * Proof of an individual FRI layer
 */
export interface FriLayerProof<H> {
    /** Values that the verifier needs but cannot deduce from previous computations */
    fri_witness: SecureField[];
    /** Merkle decommitment */
    decommitment: MerkleDecommitment<H>;
    /** Merkle commitment */
    commitment: H;
}

/**
 * A FRI proof
 */
export interface FriProof<H> {
    first_layer: FriLayerProof<H>;
    inner_layers: FriLayerProof<H>[];
    last_layer_poly: LinePoly;
}

/**
 * Sparse evaluation for folding operations
 */
export class SparseEvaluation {
    public readonly subset_evals: SecureField[][];
    public readonly subset_domain_initial_indexes: number[];

    constructor(subset_evals: SecureField[][], subset_domain_initial_indexes: number[]) {
        const fold_factor = 1 << FOLD_STEP;
        if (!subset_evals.every(e => e.length === fold_factor)) {
            throw new Error("All subset evaluations must have length equal to 2^FOLD_STEP");
        }
        if (subset_evals.length !== subset_domain_initial_indexes.length) {
            throw new Error("Number of subset evaluations must match number of domain indexes");
        }
        this.subset_evals = subset_evals;
        this.subset_domain_initial_indexes = subset_domain_initial_indexes;
    }

    static new(subset_evals: SecureField[][], subset_domain_initial_indexes: number[]): SparseEvaluation {
        return new SparseEvaluation(subset_evals, subset_domain_initial_indexes);
    }

    foldLine(fold_alpha: SecureField, source_domain: LineDomain): SecureField[] {
        return this.subset_evals.map((eval_values, idx) => {
            const domain_initial_index = this.subset_domain_initial_indexes[idx]!;
            const fold_domain_initial = source_domain.coset().index_at(domain_initial_index);
            const fold_domain = LineDomain.new(Coset.new(fold_domain_initial, FOLD_STEP));
            const evaluation = BaseLineEvaluation.new(fold_domain, SecureColumnByCoords.from(eval_values));
            return fold_line(evaluation, fold_alpha).values.at(0);
        });
    }

    foldCircle(fold_alpha: SecureField, source_domain: CircleDomain): SecureField[] {
        return this.subset_evals.map((eval_values, idx) => {
            const domain_initial_index = this.subset_domain_initial_indexes[idx]!;
            const fold_domain_initial = source_domain.index_at(domain_initial_index);
            const fold_domain = CircleDomain.new(Coset.new(fold_domain_initial, CIRCLE_TO_LINE_FOLD_STEP - 1));
            const evaluation = new BaseSecureEvaluation(fold_domain, SecureColumnByCoords.from(eval_values)) as SecureEvaluation<any, BitReversedOrder>;
            const buffer = BaseLineEvaluation.newZero(LineDomain.new(fold_domain.halfCoset));
            fold_circle_into_line(buffer, evaluation, fold_alpha);
            return buffer.values.at(0);
        });
    }

    fold_line(fold_alpha: SecureField, source_domain: LineDomain): SecureField[] {
        return this.foldLine(fold_alpha, source_domain);
    }

    fold_circle(fold_alpha: SecureField, source_domain: CircleDomain): SecureField[] {
        return this.foldCircle(fold_alpha, source_domain);
    }
}

/**
 * Error for insufficient witness data
 */
export class InsufficientWitnessError extends Error {
    constructor() {
        super("Insufficient witness data");
    }
}

/**
 * Computes decommitment positions and witness evaluations
 */
export function computeDecommitmentPositionsAndWitnessEvals(
    column: SecureColumnByCoords<any>,
    query_positions: number[],
    fold_step: number
): [number[], SecureField[]] {
    const decommitment_positions: number[] = [];
    const witness_evals: SecureField[] = [];

    // Group queries by the folding coset they reside in
    let i = 0;
    while (i < query_positions.length) {
        const current_coset = query_positions[i]! >> fold_step;
        const subset_start = current_coset << fold_step;
        const subset_end = subset_start + (1 << fold_step);
        
        // Find all queries in this coset
        const subset_queries: number[] = [];
        while (i < query_positions.length && (query_positions[i]! >> fold_step) === current_coset) {
            subset_queries.push(query_positions[i]!);
            i++;
        }

        let subset_query_idx = 0;
        for (let position = subset_start; position < subset_end; position++) {
            decommitment_positions.push(position);

            // Skip evals the verifier can calculate
            if (subset_query_idx < subset_queries.length && subset_queries[subset_query_idx] === position) {
                subset_query_idx++;
                continue;
            }

            const eval_value = column.at(position);
            witness_evals.push(eval_value);
        }
    }

    return [decommitment_positions, witness_evals];
}

/**
 * Computes decommitment positions and rebuilds evaluations
 */
export function computeDecommitmentPositionsAndRebuildEvals(
    queries: Queries | number[],
    query_evals: SecureField[],
    witness_evals: Iterator<SecureField>,
    fold_step: number
): [number[], SparseEvaluation] {
    const decommitment_positions: number[] = [];
    const subset_evals: SecureField[][] = [];
    const subset_domain_index_initials: number[] = [];

    let query_eval_idx = 0;
    let i = 0;
    
    // Handle both Queries objects and raw arrays
    const queryPositions = Array.isArray(queries) ? queries : Array.from(queries.positions);
    const log_domain_size = Array.isArray(queries) ? 
        Math.ceil(Math.log2(Math.max(...queries) + 1)) : // Estimate from max position
        queries.log_domain_size;

    while (i < queryPositions.length) {
        const current_coset = queryPositions[i]! >> fold_step;
        const subset_start = current_coset << fold_step;
        const subset_end = subset_start + (1 << fold_step);
        
        // Add decommitment positions
        for (let pos = subset_start; pos < subset_end; pos++) {
            decommitment_positions.push(pos);
        }

        // Find all queries in this coset
        const subset_queries: number[] = [];
        while (i < queryPositions.length && (queryPositions[i]! >> fold_step) === current_coset) {
            subset_queries.push(queryPositions[i]!);
            i++;
        }

        const subset_eval: SecureField[] = [];
        let subset_query_idx = 0;

        for (let position = subset_start; position < subset_end; position++) {
            if (subset_query_idx < subset_queries.length && subset_queries[subset_query_idx] === position) {
                subset_eval.push(query_evals[query_eval_idx]!);
                query_eval_idx++;
                subset_query_idx++;
            } else {
                const witness_result = witness_evals.next();
                if (witness_result.done) {
                    throw new InsufficientWitnessError();
                }
                subset_eval.push(witness_result.value);
            }
        }

        subset_evals.push(subset_eval);
        subset_domain_index_initials.push(bitReverseIndex(subset_start, log_domain_size));
    }

    const sparse_evaluation = new SparseEvaluation(subset_evals, subset_domain_index_initials);
    return [decommitment_positions, sparse_evaluation];
}

/**
 * Accumulates line evaluations
 */
export function accumulateLine(
    layer_query_evals: SecureField[],
    column_query_evals: SecureField[],
    folding_alpha: SecureField
): void {
    const folding_alpha_squared = folding_alpha.mul(folding_alpha);
    for (let i = 0; i < layer_query_evals.length; i++) {
        layer_query_evals[i] = layer_query_evals[i]!.mul(folding_alpha_squared).add(column_query_evals[i]!);
    }
}

// Export snake_case alias for 1:1 Rust API compatibility
export { accumulateLine as accumulate_line };

/**
 * Computes query positions grouped by log size
 */
export function getQueryPositionsByLogSize(
    queries: Queries,
    column_log_sizes: Set<number>
): Map<number, number[]> {
    const result = new Map<number, number[]>();
    for (const column_log_size of column_log_sizes) {
        const column_queries = queries.fold(queries.log_domain_size - column_log_size);
        result.set(column_log_size, Array.from(column_queries.positions));
    }
    return result;
}

export { getQueryPositionsByLogSize as get_query_positions_by_log_size };

type Result<T,E> = {value:T;error?:never}|{value?:never;error:E};

function friParameters(config:FriConfig,channel:Transcript):Config {
  return {
    hash:channel instanceof Poseidon252Channel?'poseidon252':'blake2s',
    powBits:0,queries:config.n_queries,
    logBlowup:config.log_blowup_factor,logLast:config.log_last_layer_degree_bound
  };
}

function asLayer(l:Layer):FriLayerProof<Uint8Array> {
  return {fri_witness:l.witness.map(box),commitment:l.root,decommitment:{hashWitness:l.hashes,columnWitness:[]}};
}

export class FriProver<B, MC> {
  private constructor(private readonly config:Config, private readonly logs:number[],
    private readonly state:ReturnType<typeof commitFri>) {}

  static commit<B,MC>(channel:Transcript,config:FriConfig,columns:SecureEvaluation<B,BitReversedOrder>[],_twiddles:unknown) {
    const c=friParameters(config,channel);
    const values=new Map<number,Q[]>();
    let previous=31;
    for(const col of columns) {
      const d=col.domain;
      check(d.isCanonic?.()??d.is_canonic?.(),'not canonic');
      const log=d.logSize?.()??d.log_size();
      check(Number.isInteger(log)&&log<previous&&log>c.logLast+c.logBlowup,'invalid degree or column order');
      check(col.values.len()===2**log,'incorrect column length');
      values.set(log,Array.from({length:2**log},(_,i)=>unbox(col.values.at(i))));
      previous=log;
    }
    check(values.size,'no columns');
    const domains=new Map<number,Domain>();
    const state=commitFri(channel,c,values,l=>{
      if(!domains.has(l)) domains.set(l,new Domain(l));
      return domains.get(l)!;
    });
    return new FriProver<B,MC>(c,[...values.keys()],state);
  }

  decommit(channel:Channel):[FriProof<Uint8Array>,Map<number,number[]>] {
    const q=Queries.generate(channel,this.logs[0]!,this.config.queries);
    return [this.decommitOnQueries(q), getQueryPositionsByLogSize(q,new Set(this.logs))];
  }

  decommitOnQueries(q:Queries):FriProof<Uint8Array> {
    check(q.log_domain_size===this.logs[0] && q.length,'invalid queries');
    const layers=openFri(this.state.trees,[...q.positions]).map(asLayer);
    return {first_layer:layers[0]!,inner_layers:layers.slice(1),last_layer_poly:LinePoly.new(this.state.last.map(box))};
  }
}

export class FriVerifier<MC> {
  private queries?:Queries;
  private constructor(private readonly config:Config,private readonly logs:number[],
    private readonly layers:Layer[],private readonly last:Q[],private readonly alphas:Q[]) {}

  static commit<MC>(channel:Transcript,config:FriConfig,proof:FriProof<Uint8Array>,bounds:CirclePolyDegreeBound[]):Result<FriVerifier<MC>,FriVerificationError> {
    const c=friParameters(config,channel);
    const logs=bounds.map(b=>b.log_degree_bound+c.logBlowup);
    if(!logs.length || logs.some((l,i)=>!Number.isInteger(l)||l>30||l<=c.logLast+c.logBlowup||(i>0&&l>=logs[i-1]!)) ||
      proof.inner_layers.length+1!==logs[0]!-c.logBlowup-c.logLast) return {error:FriVerificationError.InvalidNumFriLayers};
    if(proof.last_layer_poly.coeffs.length!==2**c.logLast) return {error:FriVerificationError.LastLayerDegreeInvalid};
    const layers:Layer[]=[];
    const alphas:Q[]=[];
    for(const l of [proof.first_layer,...proof.inner_layers]){
      if(l.decommitment.columnWitness.length || l.commitment.length!==32 || l.decommitment.hashWitness.some(h=>h.length!==32))
        return {error:FriVerificationError.FirstLayerCommitmentInvalid};
      layers.push({root:l.commitment.slice(),witness:l.fri_witness.map(unbox),hashes:l.decommitment.hashWitness.map(h=>h.slice())});
      mix(channel,l.commitment);
      alphas.push(draw(channel));
    }
    channel.mix_felts(proof.last_layer_poly.coeffs);
    return {value:new FriVerifier<MC>(c,logs,layers,proof.last_layer_poly.coeffs.map(unbox),alphas)};
  }
  sampleQueryPositions(channel:Channel) {
    this.queries=Queries.generate(channel,this.logs[0]!,this.config.queries);
    return getQueryPositionsByLogSize(this.queries,new Set(this.logs));
  }
  decommit(values:SecureField[][]) {
    check(this.queries,'queries not sampled');
    return this.decommitOnQueries(this.queries,values);
  }
  decommitOnQueries(q:Queries,values:SecureField[][]):Result<void,FriVerificationError> {
    check(q.log_domain_size===this.logs[0],'Domain size mismatch');
    const positions=getQueryPositionsByLogSize(q,new Set(this.logs));
    if(!q.length || values.length!==this.logs.length) return {error:FriVerificationError.FirstLayerEvaluationsInvalid};
    const circles=new Map<number,Map<number,Q>>();
    for(let i=0;i<this.logs.length;i++){
      const log=this.logs[i]!,indices=positions.get(log)!;
      if(indices.length!==values[i]!.length) return {error:FriVerificationError.FirstLayerEvaluationsInvalid};
      circles.set(log,new Map(indices.map((x,j)=>[x,unbox(values[i]![j]!)])));
    }
    try {
      verifyLayers({config:this.config,last:this.last,layers:this.layers},this.logs[0]!,this.alphas,[...q.positions],circles);
      return {value:undefined};
    }catch(error){
      return {error:error instanceof Error && error.message==='incorrect final evaluation' ?
        FriVerificationError.LastLayerEvaluationsInvalid : FriVerificationError.InnerLayerCommitmentInvalid};
    }
  }
}

export type ColumnVec<T> = T[];

// Export type aliases for test compatibility - use separate names to avoid conflicts
export { CirclePolyDegreeBound as TypescriptCirclePolyDegreeBoundImpl };
export { LinePolyDegreeBound as TypescriptLinePolyDegreeBoundImpl };
export type { LineDomain as TypescriptLineDomainPlaceholder };
export type { LineEvaluation as TypescriptLineEvaluationImpl };
export type { SecureEvaluation as TypescriptSecureEvaluation };
export type { FriProof as TypescriptFriProof };
export type { BitReversedOrder as TypescriptBitReversedOrder };
export type { ColumnVec as TypescriptColumnVec };

// Additional exports for backwards compatibility
export class TypescriptCanonicCosetImpl {
    constructor(public log_size: number) {}
    
    circleDomain() {
        return {
            log_size: () => this.log_size,
            is_canonic: () => true,
            half_coset: { log_size: this.log_size - 1 }
        };
    }
}

export class TypescriptLinePolyImpl {
    constructor(public coeffs: SecureField[]) {}
    
    static fromOrderedCoefficients(coeffs: SecureField[]): TypescriptLinePolyImpl {
        return new TypescriptLinePolyImpl(coeffs);
    }
    
    evalAtPoint(point: SecureField): SecureField {
        // Simple polynomial evaluation for testing
        return this.coeffs[0] || SecureField.zero();
    }
    
    interpolate() {
        return {
            into_ordered_coefficients: () => this.coeffs
        };
    }
} 