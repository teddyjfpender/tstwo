import { experiment, inputPoint } from './experiments';
import { backends, names, medianSample, throughput, type Sample } from './measurements';
import type { Backend } from './protocol';

export type Mode = 'latest' | 'cold' | 'warm';
export const metrics = {
  proveMs: 'Proving time', verifyMs: 'Verification time', vmMs: 'VM execution time',
  bytes: 'Proof size', steps: 'VM steps', throughput: 'Steps proved per second',
};
export type Metric = keyof typeof metrics;
export type Point = { size: number; value: number; sample: Sample };
export type Series = {
  key: Backend; name: string; short: string;
  values: (Point | null)[];
};
export type Plot = {
  sizes: number[]; series: Series[]; newest?: number;
};

export const measured = (p: Point | null | undefined): p is Point => p !== null && p !== undefined;
const short = { simd: 'SIMD', parallel: 'Parallel', webgpu: 'WebGPU' };

export function browserPlot(samples: Sample[], axis: string, mode: Mode, metric: Metric, selected: Backend[],
  sizes = experiment(axis)!.sizes): Plot {
  const groups = new Map<number, Sample[]>();
  let newest: number | undefined;
  for (const sample of samples) {
    if (mode !== 'latest' && (sample.run > 1) !== (mode === 'warm')) continue;
    const point = inputPoint(sample.id);
    if (point?.axis !== axis || !sizes.includes(point.size) || !selected.includes(sample.backend)) continue;
    newest = point.size;
    if (!groups.has(point.size)) groups.set(point.size, []);
    groups.get(point.size)!.push(sample);
  }
  const series = backends.filter(b => selected.includes(b)).map(backend => {
    const values = sizes.map(size => {
      const runs = (groups.get(size) ?? []).filter(s => s.backend === backend);
      if (!runs.length) return null;
      const set = mode === 'latest' ? runs.slice(-1) : runs;
      const point = medianSample(set, s => metric === 'throughput' ? throughput(s) : s[metric]);
      return point ? { ...point, size } : null;
    });
    return { key: backend, name: names[backend], short: short[backend], values };
  });
  return { sizes, series, newest };
}

const brief = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 }).format;
const narrow = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format;
const full = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format;
export function formatPoint(p: Point | null | undefined, metric: Metric, format: 'exact' | 'normal' | 'small' = 'normal') {
  const small = format === 'small';
  if (!measured(p)) return '—';
  const v = p.value;
  if (format === 'exact') return full(v) + (metric === 'throughput' ? ' steps/s' :
    metric === 'bytes' ? ' B' : metric === 'steps' ? '' : ' ms');
  if (metric === 'throughput') return (small ? narrow(v) + '/s' : brief(v) + ' steps/s');
  if (metric === 'steps') return small ? narrow(v) : full(v);
  if (metric === 'bytes') {
    if (v >= 1e6) return brief(v / 1e6) + ' MB';
    return v >= 1000 ? brief(v / 1000) + ' kB' : v + ' B';
  }
  if (v >= 3600000) return brief(v / 3600000) + ' h';
  if (v >= 60000) return brief(v / 60000) + ' min';
  if (v >= 1000) return (small ? narrow(v / 1000) : brief(v / 1000)) + ' s';
  return (small ? narrow(v) : brief(v)) + ' ms';
}
