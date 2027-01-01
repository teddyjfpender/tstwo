import { reportInputs, reportSystems, reportValue, systemName } from './book-report';
import { experiment, inputPoint } from './experiments';
import { backends, names, medianSample, throughput, type Sample } from './measurements';
import type { Backend } from './protocol';

export type Mode = 'latest' | 'cold' | 'warm';
export const metrics = {
  proveMs: 'Proving time', verifyMs: 'Verification time', vmMs: 'VM execution time',
  bytes: 'Proof size', steps: 'VM steps', throughput: 'Steps proved per second', peakGiB: 'Peak memory',
};
export type Metric = keyof typeof metrics;
export type Status = 'error' | 'oom' | null;
export type Point = { size: number; value: number; sample?: Sample };
export type Series = {
  key: string; name: string; short: string; color: Backend;
  values: (Point | Status)[];
};
export type Plot = {
  sizes: number[]; series: Series[]; newest?: number;
};

export const measured = (p: Point | Status | undefined): p is Point => typeof p === 'object' && p !== null;
const short = { simd: 'SIMD', parallel: 'Parallel', webgpu: 'WebGPU' };

export function browserPlot(samples: Sample[], axis: string, mode: Mode, metric: Metric, selected: Backend[]): Plot {
  const { sizes } = experiment(axis)!;
  const groups = new Map<number, Sample[]>();
  let newest: number | undefined;
  for (const sample of samples) {
    if (mode !== 'latest' && (sample.run > 1) !== (mode === 'warm')) continue;
    const point = inputPoint(sample.id);
    if (point?.axis !== axis || !selected.includes(sample.backend)) continue;
    newest = point.size;
    if (!groups.has(point.size)) groups.set(point.size, []);
    groups.get(point.size)!.push(sample);
  }
  const series = backends.filter(b => selected.includes(b)).map(backend => {
    const values = sizes.map(size => {
      const runs = (groups.get(size) ?? []).filter(s => s.backend === backend);
      if (!runs.length || metric === 'peakGiB') return null;
      const set = mode === 'latest' ? runs.slice(-1) : runs;
      const point = medianSample(set, s => metric === 'throughput' ? throughput(s) : s[metric]);
      return point ? { ...point, size } : null;
    });
    return { key: backend, name: names[backend], short: short[backend], color: backend, values };
  });
  return { sizes, series, newest };
}

export function publishedPlot(axis: string, metric: Metric, systems: string[]): Plot {
  const sizes = reportInputs(axis);
  const colors: Backend[] = ['webgpu', 'parallel', 'simd'];
  const series = systems.map((key, i) => {
    const name = systemName(key);
    const values = sizes.map((size, index) => {
      const value = reportValue(axis, key, metric, index);
      return typeof value === 'number' ? { size, value } : value;
    });
    const short = name.replace(/ (precompile|builtin|BLAKE)$/, '*');
    return { key, name, short, color: colors[i]!, values };
  });
  return { sizes, series, newest: sizes.findLast((_, i) => series.some(s => measured(s.values[i]))) };
}

/** Only show a published comparison at an exact shared input and metric.
 * In particular, the book's cycle count and Cairo VM step count differ. */
export function bookMatch(axis: string, metric: Metric, size: number): Point | undefined {
  if (metric !== 'proveMs' && metric !== 'verifyMs' && metric !== 'bytes') return;
  const index = reportInputs(axis).indexOf(size);
  if (index < 0) return;
  const value = reportValue(axis, reportSystems(axis)[0]!, metric, index);
  return typeof value === 'number' ? { value, size } : undefined;
}

const brief = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 }).format;
const narrow = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format;
const full = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format;
export function formatPoint(p: Point | Status | undefined, metric: Metric, format: 'exact' | 'normal' | 'small' = 'normal') {
  const small = format === 'small';
  if (!measured(p)) return p === 'oom' ? (small ? 'OOM' : 'Out of memory') : p === 'error' ? 'Error' : '—';
  const v = p.value;
  if (format === 'exact') return full(v) + (metric === 'throughput' ? ' steps/s' :
    metric === 'bytes' ? ' B' : metric === 'steps' ? '' : metric === 'peakGiB' ? ' GiB' : ' ms');
  if (metric === 'throughput') return (small ? narrow(v) + '/s' : brief(v) + ' steps/s');
  if (metric === 'steps') return small ? narrow(v) : full(v);
  if (metric === 'peakGiB') return brief(v) + ' GiB';
  if (metric === 'bytes') {
    if (v >= 1e6) return brief(v / 1e6) + ' MB';
    return v >= 1000 ? brief(v / 1000) + ' kB' : v + ' B';
  }
  if (v >= 1000) return (small ? narrow(v / 1000) : brief(v / 1000)) + ' s';
  return (small ? narrow(v) : brief(v)) + ' ms';
}
