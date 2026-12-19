import { Blake2sChannel } from '../../../packages/core/src/channel/blake2';
import { FriConfig } from '../../../packages/core/src/fri';
import { traceCommitment } from '../../../packages/core/src/stark';
import { mix } from '../../../packages/core/src/stark/fri';
import { emptyRoot } from '../../../packages/core/src/stark/merkle';
import {
  DEFAULT_TABLE_CONFIG,
  fromSpreadsheetToTracePolynomials,
} from './02_from_spreadsheet_to_trace_polynomials';
export { DEFAULT_TABLE_CONFIG, type TableConfig } from './02_from_spreadsheet_to_trace_polynomials';

// Matches PcsConfig::default at the pinned revision. For testing only.
export const options = { powBits: 5, logBlowup: 1, logLast: 0, queries: 3, mixLogSize: true };

export function commitColumns(columns: Uint32Array[], logNumRows: number) {
  const channel = Blake2sChannel.create();
  const friConfig = FriConfig.new(options.logLast, options.logBlowup, options.queries);
  const config = {
    powBits: options.powBits,
    friConfig,
    securityBits: () => options.powBits + friConfig.security_bits(),
  };
  const preprocessed = emptyRoot();
  mix(channel, preprocessed);
  channel.mix_u64(logNumRows);
  const traceRoot = traceCommitment(columns, options.logBlowup);
  mix(channel, traceRoot);
  const commitments = [preprocessed, traceRoot].map((v) => Buffer.from(v).toString('hex'));
  const twidleDomainLogSize = logNumRows + 1 + options.logBlowup;
  return {
    channel,
    config,
    traceRoot,
    commitmentScheme: { config, commitments },
    twidleDomainLogSize,
    twidleDomainSize: 2 ** twidleDomainLogSize,
  };
}

export function committingToTheTracePolynomials(input = DEFAULT_TABLE_CONFIG) {
  const table = fromSpreadsheetToTracePolynomials(input);
  const columns = table.trace.map((t) => Uint32Array.from(t.values, (v) => v.value));
  const pcs = commitColumns(columns, table.logNumRows);
  const expectedValues = {
    numRows: table.numRows,
    logNumRows: table.logNumRows,
    traceLength: columns.length,
    domainSize: table.domain.size(),
    domainLogSize: table.domain.logSize(),
    constraintBlowupFactor: 1,
    col1Values: Array.from(columns[0]!.slice(0, 2)),
    col2Values: Array.from(columns[1]!.slice(0, 2)),
    configPowBits: options.powBits,
    configFriLogBlowup: options.logBlowup,
    configFriLastLayerBound: options.logLast,
    configFriQueries: options.queries,
    commitments: pcs.commitmentScheme.commitments,
  };
  return { ...table, ...pcs, columns, expectedValues };
}
