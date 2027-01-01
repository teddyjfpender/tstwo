import book from './book-data.json';

export const reportSource = book.source;
type Field = 'proveS' | 'verifyMs' | 'proofKB' | 'cycles' | 'memoryGB';
type Series = Record<Field, (number | string | null)[]>;
type Report = { inputs: number[]; series: Record<string, Series> };
const reports = new Map<string, Report>(Object.entries(book.cases));
const fields = new Map<string, Field>([
  ['proveMs', 'proveS'], ['verifyMs', 'verifyMs'], ['bytes', 'proofKB'], ['steps', 'cycles'], ['peakGiB', 'memoryGB'],
]);
const names = new Map([
  ['stwo', 'Stwo'], ['stwo-precompile', 'Stwo BLAKE'], ['sp1', 'SP1'], ['r0', 'RISC Zero'],
  ['jolt', 'Jolt'], ['openvm', 'OpenVM'], ['stone', 'Stone'], ['sp1-precompile', 'SP1 precompile'],
  ['r0-precompile', 'RISC Zero precompile'], ['openvm-precompile', 'OpenVM precompile'],
  ['stone-precompile', 'Stone builtin'],
]);

export function reportInputs(axis: string): number[] {
  return reports.get(axis)?.inputs.slice() ?? [];
}

export function reportSystems(axis: string): string[] {
  const data = reports.get(axis);
  return data ? [...names.keys()].filter(system => Object.hasOwn(data.series, system)) : [];
}

export function systemName(system: string): string {
  return names.get(system) ?? 'Unknown';
}

/** Use the chart's units while keeping execution failures distinct from missing data. */
export function reportValue(axis: string, system: string, metric: string, index: number): number | 'error' | 'oom' | null {
  const data = reports.get(axis);
  const field = fields.get(metric);
  if (!data || !field || !Object.hasOwn(data.series, system) ||
      !Number.isInteger(index) || index < 0 || index >= data.inputs.length) return null;
  const cell = data.series[system]![field][index];
  if (typeof cell !== 'number') return cell === 'error' || cell === 'oom' ? cell : null;
  // Seconds and decimal KB were published to at most three decimal places.
  // Peak memory already uses GiB despite the report's GB heading.
  return field === 'proveS' || field === 'proofKB' ? Math.round(cell * 1000) : cell;
}

/** Export the selected tables in their original units alongside the source citation. */
export function reportExport(axis: string) {
  const selected = reports.get(axis);
  return { source: reportSource, cases: selected ? { [axis]: selected } : {} };
}
