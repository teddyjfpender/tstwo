import { backends, medianSample, names, throughput, type Sample } from './measurements';
import type { Backend } from './protocol';
import { sweepPoint, sweeps } from './sweep';
import './scale-plot.css';

type Mode = 'latest' | 'cold' | 'warm';
export type Metric = 'proveMs' | 'verifyMs' | 'vmMs' | 'bytes' | 'steps' | 'throughput';
type Point = { sample: Sample; value: number; size: number };
const short = { simd: 'SIMD', parallel: 'Parallel', webgpu: 'WebGPU' };
const metrics = {
  proveMs: 'proving time', verifyMs: 'verification time', vmMs: 'VM time', bytes: 'proof size',
  steps: 'steps', throughput: 'proving throughput in VM steps per second',
};
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format;
const compact = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 }).format;
const shortRate = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format;

function measure(runs: Sample[], mode: Mode, metric: Metric, size: number): Point | undefined {
  if (!runs.length) return;
  const selected = mode === 'latest' ? [runs.reduce((a, b) => a.run > b.run ? a : b)] : runs;
  const point = medianSample(selected, s => metric === 'throughput' ? throughput(s) : s[metric]);
  return point && { ...point, size };
}

function axisUnits(metric: Metric, max: number) {
  if (metric === 'throughput') return { factor: 1, unit: 'steps/s' };
  if (metric === 'steps') return { factor: 1, unit: 'steps' };
  if (metric === 'bytes') return max >= 1024 ? { factor: 1024, unit: 'KiB' } : { factor: 1, unit: 'B' };
  return max >= 1000 ? { factor: 1000, unit: 's' } : { factor: 1, unit: 'ms' };
}

function linearScale(max: number, metric: Metric, height: number) {
  const { factor, unit } = axisUnits(metric, max);
  const target = (max || 1) / factor / Math.max(2, Math.min(5, Math.floor(height / 30)));
  const base = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 2.5, 5, 10].find(n => n * base >= target)! * base;
  const count = Math.max(1, Math.ceil((max || 1) / (factor * step)));
  const ticks = Array.from({ length: count + 1 }, (_, i) => ({
    value: i * step * factor,
    label: (metric === 'throughput' ? shortRate : number)(i * step) + ' ' + unit,
  }));
  return { ticks, fraction: (value: number) => value / (count * step * factor) };
}

function logLabel(value: number, metric: Metric) {
  if (metric === 'throughput') return shortRate(value) + ' steps/s';
  if (metric === 'steps' || metric === 'bytes') {
    if (value >= 1e6) return number(value / 1e6) + (metric === 'steps' ? 'M steps' : ' MB');
    if (value >= 1e3) return number(value / 1e3) + (metric === 'steps' ? 'k steps' : ' kB');
    return number(value) + (metric === 'steps' ? ' steps' : ' B');
  }
  if (value >= 1000) return number(value / 1000) + ' s';
  if (value < 0.1) return number(value * 1000) + ' µs';
  return number(value) + ' ms';
}

/** Bound the domain with a 1–2–5 sequence so even a single result has a usable scale. */
function logScale(values: number[], metric: Metric, height: number) {
  const min = Math.min(...values), max = Math.max(...values);
  const candidates: number[] = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.floor(Math.log10(max)) + 1; e++) {
    for (const n of [1, 2, 5]) candidates.push(n * 10 ** e);
  }
  const lower = candidates.findLast(t => t <= min) ?? min;
  const upper = candidates.find(t => t >= max && t > lower)!;
  const start = Math.log10(lower), span = Math.log10(upper) - start;
  const fraction = (value: number) => (Math.log10(value) - start) / span;
  // Give powers of ten priority over intermediate ticks on small screens.
  const visible = [lower, upper];
  const decades = candidates.filter((_, i) => i % 3 === 0);
  for (const value of [...decades, ...candidates]) {
    if (value <= lower || value >= upper) continue;
    if (visible.every(t => Math.abs(fraction(value) - fraction(t)) * height >= 22)) visible.push(value);
  }
  const ticks = visible.sort((a, b) => a - b).map(value => ({ value, label: logLabel(value, metric) }));
  return { ticks, fraction };
}

function frame(width: number, height: number, sizes: number[], points: Point[], metric: Metric, mode: Mode, logY: boolean) {
  const bottom = height - 21, top = 11;
  const values = points.map(p => p.value);
  const scale = logY && values.length ? logScale(values, metric, bottom - top)
    : linearScale(Math.max(0, ...values), metric, bottom - top);
  const left = points.length ? Math.max(...scale.ticks.map(t => t.label.length)) * 6.6 + 15 : 20;
  const right = width - Math.max(18, number(sizes.at(-1)!).length * 3.4 + 2);
  const start = Math.log2(sizes[0]!);
  const span = Math.log2(sizes.at(-1)!) - start;
  const x = (size: number) => left + (right - left) * (Math.log2(size) - start) / span;
  const y = (value: number) => bottom - (bottom - top) * scale.fraction(value);
  const rows = points.length ? scale.ticks.map(({ label, value }) => {
    const row = y(value);
    return `<path d="M${left} ${row}H${right}"/><text x="${left - 13}" y="${row + 3}" text-anchor="end">${label}</text>`;
  }).join('') : `<text class="scale-empty" x="${width / 2}" y="${height / 2}">Waiting for ${mode === 'warm' ? 'warm' : 'verified'} results</text>`;

  // Respect uneven spacing on the log scale. Keep both endpoints at narrow widths.
  let next = width;
  const ticks = sizes.slice().reverse().map(size => {
    const half = number(size).length * 3.4;
    const show = size === sizes[0] || (x(size) + half <= next && x(size) - half > left + 14);
    if (show) next = x(size) - half - 8;
    return `<path d="M${x(size)} ${top}V${bottom}" stroke-dasharray="2 4"/>` +
      (show ? `<text x="${x(size)}" y="${height - 4}">${number(size)}</text>` : '');
  }).reverse().join('');
  const grid = `<g class="scale-grid">${ticks}${rows}</g><line y1="${top}" y2="${bottom}"/>`;
  return { grid, x, y };
}

let resize: ResizeObserver | undefined;

/** Plot the complete input domain from the outset, adding only measured points. */
export function drawScalePlot(samples: Sample[], axis: string, mode: Mode, metric: Metric,
  selected: Backend[], inspect: (sample: Sample) => void, logarithmic = false) {
  const chart = document.getElementById('chart-area')!;
  const { title, unit, sizes } = sweeps[axis]!;
  const order = backends.filter(b => selected.includes(b));
  const groups = new Map<number, Sample[]>();
  let newest: number | undefined;
  for (const sample of samples) {
    if (mode !== 'latest' && (sample.run > 1) !== (mode === 'warm')) continue;
    const point = sweepPoint(sample.id);
    if (point?.axis !== axis || !order.includes(sample.backend)) continue;
    newest = point.size;
    if (!groups.has(point.size)) groups.set(point.size, []);
    groups.get(point.size)!.push(sample);
  }
  const series = order.map(backend => sizes.map(size =>
    measure((groups.get(size) ?? []).filter(s => s.backend === backend), mode, metric, size)));
  const points = series.flat().filter((p): p is Point => !!p);
  const logY = logarithmic && points.every(p => p.value > 0);
  const key = ['scale', axis, mode, metric, ...order].join('/');
  const focused = chart.contains(document.activeElement) ? document.activeElement?.getAttribute('data-key') : null;
  const previous = chart.dataset.series === key && (chart.matches(':hover') || focused)
    ? Number(chart.querySelector<HTMLElement>('.scale-plot')?.dataset.size) : undefined;
  let current = previous && groups.has(previous) ? previous : newest;
  chart.dataset.series = key;
  chart.setAttribute('role', 'group');
  const vertical = logY ? 'logarithmic Y axis' : logarithmic
    ? 'linear Y axis because logarithmic scaling cannot display zero' : 'linear Y axis';
  chart.setAttribute('aria-label', `${title}, ${mode} ${metrics[metric]}, logarithmic input size in ${unit}, ${vertical}`);
  const plot = document.createElement('div');
  plot.className = 'scale-plot';
  plot.dataset.yScale = logY ? 'log' : 'linear';
  plot.innerHTML = `<svg></svg><div class="scale-legend">
    <div><span>${unit}</span><b></b></div>
    ${order.map(b => `<button type="button" data-key="${b}" data-backend="${b}">
      <span><i></i><span>${names[b]}</span><small>${short[b]}</small></span><b></b></button>`).join('')}
    </div>`;
  resize?.disconnect();
  chart.replaceChildren(plot);
  const svg = plot.querySelector('svg')!;
  const legend = plot.querySelectorAll('b');
  const buttons = plot.querySelectorAll('button');
  const suffix = metric === 'throughput' ? ' steps/s' : metric === 'bytes' ? ' B' : metric === 'steps' ? '' : ' ms';
  const exact = (p: Point) => number(p.value) + suffix;
  const description = (p: Point) => `${names[p.sample.backend]}, ${number(p.size)} ${unit}, ${exact(p)}` +
    (mode === 'warm' ? ', median · inspect nearest run ' : ' · inspect run ') + p.sample.run;

  let lastWidth = 0, lastHeight = 0;
  function render() {
    const width = svg.clientWidth, height = svg.clientHeight;
    if (!width || !height || (width === lastWidth && height === lastHeight)) return;
    lastWidth = width;
    lastHeight = height;
    const focus = svg.contains(document.activeElement) ? document.activeElement?.getAttribute('data-key') : null;
    const { grid, x, y } = frame(width, height, sizes, points, metric, mode, logY);
    // Leave gaps for unavailable inputs and nest coincident marks from different backends.
    const lines = series.map((row, i) => {
      const path = row.map((p, j) => p ? `${row[j - 1] ? 'L' : 'M'}${x(p.size)} ${y(p.value)}` : '').join('');
      return `<path data-backend="${order[i]}" d="${path}"/>`;
    }).join('');
    const marks = points.map((p, i) => {
      const overlaps = points.slice(i + 1).filter(q => p.size === q.size && Math.abs(y(q.value) - y(p.value)) < 4);
      return `<g tabindex="0" role="button" data-key="${p.size}-${p.sample.backend}" data-backend="${p.sample.backend}"
        aria-label="${description(p)}" transform="translate(${x(p.size)} ${y(p.value)})">
        <circle r="${3.6 + 2.4 * overlaps.length}"/><circle r="10" pointer-events="none"/></g>`;
    }).join('');
    svg.innerHTML = grid + lines + marks;
    const cursor = svg.querySelector('line')!;
    function highlight(size?: number) {
      current = size;
      plot.dataset.size = size ? String(size) : '';
      cursor.style.display = size ? '' : 'none';
      if (size) cursor.setAttribute('transform', `translate(${x(size)})`);
      legend[0]!.textContent = size ? number(size) : '—';
      buttons.forEach((button, i) => {
        const p = series[i]!.find(item => item && item.size === size);
        button.disabled = !p;
        button.title = p ? description(p) : 'No result';
        button.setAttribute('aria-label', p ? button.title : names[order[i]!] + ', no result');
        let label = p ? exact(p) : '—';
        if (p && metric === 'throughput') {
          const formatted = width < 560 ? shortRate(p.value) : compact(p.value);
          label = formatted + (width < 410 ? '/s' : ' steps/s');
        } else if (p && width < 380 && label.length > 10) {
          label = (suffix === ' ms' ? compact(p.value) : String(p.value)) + suffix;
        }
        legend[i + 1]!.textContent = label;
        button.onclick = () => { if (p) inspect(p.sample); };
      });
    }
    highlight(current);
    svg.onpointermove = svg.onpointerdown = event => {
      if (!points.length) return;
      const offset = event.clientX - svg.getBoundingClientRect().left;
      const nearest = points.reduce((a, b) => Math.abs(x(a.size) - offset) < Math.abs(x(b.size) - offset) ? a : b);
      if (current !== nearest.size) highlight(nearest.size);
    };
    // Enlarge touch targets without obstructing nearby marks or the outer rings.
    svg.onclick = event => {
      if (!points.length || (event.target as Element).closest('g[role="button"]')) return;
      const rect = svg.getBoundingClientRect();
      const distance = (p: Point) => Math.hypot(event.clientX - rect.left - x(p.size), event.clientY - rect.top - y(p.value));
      const nearest = points.reduce((a, b) => distance(a) < distance(b) ? a : b);
      if (distance(nearest) <= 11) inspect(nearest.sample);
    };
    svg.querySelectorAll<SVGGElement>('g[role="button"]').forEach((mark, i) => {
      const p = points[i]!;
      mark.onfocus = () => highlight(p.size);
      mark.onclick = () => inspect(p.sample);
      mark.onkeydown = e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        inspect(p.sample);
      };
      if (focus === mark.dataset.key) mark.focus({ preventScroll: true });
    });
  }
  render();
  if (focused) plot.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
  resize = new ResizeObserver((_, observer) => {
    if (plot.isConnected) render();
    else observer.disconnect();
  });
  resize.observe(svg);
}
