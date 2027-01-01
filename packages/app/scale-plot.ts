import { experiment, inputLabel, inputName } from './experiments';
import { bookMatch, formatPoint, measured, metrics, type Metric, type Mode, type Plot, type Point, type Series } from './plot-data';
import type { Sample } from './measurements';
import './scale-plot.css';

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format;
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format;

function vertical(values: number[], metric: Metric, height: number, log: boolean) {
  const max = Math.max(0, ...values) || 1;
  const count = Math.max(2, Math.min(6, Math.round(height / 30)));
  const [factor, unit] = metric === 'throughput' ? [1, 'steps/s'] as const :
    metric === 'steps' ? [1, ''] as const : metric === 'peakGiB' ? [1, 'GiB'] as const :
    metric === 'bytes' ? [1000, 'kB'] as const : max >= 1000 ? [1000, 's'] as const : [1, 'ms'] as const;
  const tick = (v: number) => v / factor >= 10000 ? compact(v / factor) : number(v / factor);

  if (log && values.length) {
    const min = Math.min(...values);
    const possible: number[] = [];
    for (let e = Math.floor(Math.log10(min)); e <= Math.floor(Math.log10(max)) + 1; e++)
      for (const n of [1, 2, 5]) possible.push(n * 10 ** e);
    const bottom = possible.findLast(v => v <= min) ?? min;
    const top = possible.find(v => v >= max && v > bottom)!;
    const fraction = (v: number) => Math.log(v / bottom) / Math.log(top / bottom);
    const ticks = [bottom, top];
    // Label the endpoints and then decades, skipping crowded ticks.
    for (const value of [...possible.filter((_, i) => i % 3 === 0), ...possible])
      if (value > bottom && value < top && ticks.every(t => Math.abs(fraction(t) - fraction(value)) * height >= 22))
        ticks.push(value);
    return { ticks, fraction, unit, tick };
  }

  const target = max / factor / count;
  const base = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 2.5, 5, 10].find(n => n * base >= target)! * base * factor;
  const length = Math.ceil(max / step);
  const ticks = Array.from({ length: length + 1 }, (_, i) => i * step);
  return { ticks, fraction: (v: number) => v / (step * length), unit, tick };
}

function frame(width: number, height: number, axis: string, sizes: number[],
  values: number[], metric: Metric, title: string, log: boolean) {
  const bottom = height - 42, top = 12;
  const { ticks, fraction, unit, tick } = vertical(values, metric, bottom - top, log);
  const left = 33 + Math.max(...ticks.map(n => tick(n).length)) * 6.6;
  const right = width - Math.max(16, number(sizes.at(-1)!).length * 3.4 + 2);
  const first = Math.log2(sizes[0]!);
  const span = Math.log2(sizes.at(-1)!) - first;
  const x = (size: number) => left + (right - left) * (Math.log2(size) - first) / span;
  const y = (v: number) => bottom - (bottom - top) * fraction(v);
  const rows = ticks.map(n =>
    '<path d="M' + left + ' ' + y(n) + 'H' + right + '"/><text text-anchor="end" x="' + (left - 9) +
    '" y="' + (y(n) + 3.5) + '">' + tick(n) + '</text>').join('');
  // Prefer the largest and smallest inputs. Keep ticks for intermediate sizes,
  // even when their complete labels cannot fit without collision.
  let next = width;
  const columns = sizes.slice().reverse().map(size => {
    const text = number(size), half = text.length * 3.35;
    const visible = size === sizes[0] || (x(size) + half <= next && x(size) - half > left + number(sizes[0]!).length * 3.35 + 6);
    if (visible) next = x(size) - half - 8;
    return '<path d="M' + x(size) + ' ' + top + 'V' + bottom + '" stroke-dasharray="2 4"/>' +
      (visible ? '<text data-tick="' + size + '" x="' + x(size) + '" y="' + (bottom + 15) + '">' + text + '</text>' : '');
  }).join('');
  const short = { proveMs: 'Prove', verifyMs: 'Verify', vmMs: 'VM', bytes: 'Size',
    steps: title === 'Cycle count' ? 'Cycles' : 'Steps', throughput: '', peakGiB: 'RAM' };
  const name = height < (metric === 'throughput' ? 185 : 164) ? short[metric] : metric === 'throughput' ? 'Throughput' : title;
  const yTitle = name ? name + (unit ? ' (' + unit + ')' : '') : unit;
  const middle = height < 120 ? height / 2 : (top + bottom) / 2;
  const axes = '<text class="scale-y-title" transform="translate(14 ' + middle + ') rotate(-90)">' +
    yTitle + '</text><text class="scale-x-title" x="' + (left + right) / 2 + '" y="' + (height - 5) +
    '">' + inputLabel(axis) + ' · log₂</text>';
  const grid = '<g class="scale-grid">' + columns + rows + axes + '</g>' +
    '<line y1="' + top + '" y2="' + bottom + '"/>';
  return { grid, x, y };
}

function symbol(series: Series, r: number) {
  if (series.color === 'webgpu') return '<circle r="' + r + '"/>';
  if (series.color === 'parallel') return '<rect x="-' + r + '" y="-' + r + '" width="' + r * 2 + '" height="' + r * 2 + '" rx="1"/>';
  return '<path d="M0 -' + r * 1.3 + 'L' + r * 1.3 + ' 0 0 ' + r * 1.3 + ' -' + r * 1.3 + ' 0Z"/>';
}

let resize: ResizeObserver | undefined;

export function drawScalePlot(data: Plot, axis: string, phase: Mode | 'book', metric: Metric,
  inspect: (sample: Sample) => void, inspectPublished: (size: number) => void, logarithmic: boolean) {
  const chart = document.getElementById('chart-area')!;
  const { title, unit } = experiment(axis)!;
  const { sizes, series, newest } = data;
  const points = series.flatMap(s => s.values.filter(measured).map(p => ({ p, s })));
  const log = logarithmic && points.every(({ p }) => p.value > 0);
  const yTitle = metric === 'steps' && phase === 'book' ? 'Cycle count' : metrics[metric];
  const key = ['scale', axis, phase, metric, ...series.map(s => s.key)].join('/');
  const focus = chart.contains(document.activeElement) ? document.activeElement?.getAttribute('data-key') : null;
  const previous = chart.dataset.series === key && (chart.matches(':hover') || focus)
    ? Number(chart.querySelector<HTMLElement>('.scale-plot')?.dataset.size) : undefined;
  let current = previous && points.some(({ p }) => p.size === previous) ? previous : newest;
  chart.dataset.series = key;
  chart.setAttribute('role', 'group');
  chart.setAttribute('aria-label', title + ' · ' + yTitle + ' by ' + inputLabel(axis) + ', ' +
    (phase === 'book' ? 'published CPU results' : phase) + ', logarithmic input size, ' +
    (log ? 'logarithmic' : 'linear') + ' vertical axis');
  const plot = document.createElement('div');
  plot.className = 'scale-plot';
  plot.dataset.yScale = log ? 'log' : 'linear';
  // Strings interpolated into markup here are fixed program and series metadata.
  plot.innerHTML = '<svg></svg><div class="scale-legend"><div><span>' +
    (axis === 'mat-mul' ? 'Matrix' : unit) + '</span><b></b></div>' +
    series.map(s => '<button type="button" data-backend="' + s.key + '" data-color="' + s.color +
      '" data-key="' + s.key + '"><span><i></i><span>' + s.name + '</span><small>' + s.short +
      '</small></span><b></b></button>').join('') + '</div>';
  resize?.disconnect();
  chart.replaceChildren(plot);
  const svg = plot.querySelector('svg')!;
  const legend = plot.querySelectorAll('b');
  const buttons = plot.querySelectorAll('button');
  const summary = document.getElementById('takeaway')!;
  const match = document.getElementById('book-match')!;
  const describe = (p: Point, s: Series) => s.name + ', ' + inputName(axis, p.size) + ', ' + formatPoint(p, metric, 'exact') +
    (p.sample ? (phase === 'warm' ? ', median · inspect nearest run ' : ' · inspect run ') + p.sample.run : ' · show table row');
  const open = (p: Point) => p.sample ? inspect(p.sample) : inspectPublished(p.size);

  function highlightText(index: number) {
    const results = series.flatMap(s => {
      const p = s.values[index];
      return measured(p) ? [{ p, s }] : [];
    });
    if (!results.length) return phase === 'book' ? 'No measurement was published at this size.' :
      'Each verified result appears as it finishes.';
    const prefix = 'At ' + inputName(axis, sizes[index]!) + ', ';
    const samePhase = results.every(({ p }) => (p.sample?.run === 1) === (results[0]!.p.sample?.run === 1));
    if (!samePhase) return 'Latest includes cold and warm runs. Select a phase to compare.';
    const values = results.map(({ p }) => p.value);
    if (results.length > 1 && Math.max(...values) === Math.min(...values))
      return prefix + 'all ' + results.length + ' series match. The lines overlap.';
    const descending = metric === 'throughput';
    results.sort((a, b) => (a.p.value - b.p.value) * (descending ? -1 : 1));
    const best = results[0]!;
    const baseline = results.find(v => v.s.key === 'simd') ?? results.at(-1)!;
    if (best !== baseline && best.p.value && baseline.p.value && phase !== 'book' && ['proveMs', 'verifyMs', 'vmMs', 'throughput'].includes(metric)) {
      const factor = descending ? best.p.value / baseline.p.value : baseline.p.value / best.p.value;
      return prefix + best.s.short + ' is ' + factor.toFixed(2) + '× as fast as ' + baseline.s.short + '.';
    }
    return prefix + best.s.name + ' measures ' + formatPoint(best.p, metric) + (metric === 'steps' ? (phase === 'book' ? ' cycles' : ' steps') : '') + '.';
  }

  let lastWidth = 0, lastHeight = 0;
  function render() {
    const width = svg.clientWidth, height = svg.clientHeight;
    if (!width || !height || (width === lastWidth && height === lastHeight)) return;
    lastWidth = width;
    lastHeight = height;
    const focused = svg.contains(document.activeElement) ? document.activeElement?.getAttribute('data-key') : null;
    const { grid, x, y } = frame(width, height, axis, sizes, points.map(({ p }) => p.value), metric, yTitle, log);
    const lines = series.map(s => {
      // A missing or failed input breaks the path.
      const path = s.values.map((p, j, row) => measured(p) ?
        (measured(row[j - 1]) ? 'L' : 'M') + x(p.size) + ' ' + y(p.value) : '').join('');
      return '<path data-color="' + s.color + '" class="curve" d="' + path + '"/>';
    }).join('');
    const marks = points.map(({ p, s }, i) => {
      const overlaps = points.slice(i + 1).filter(({ p: q }) => p.size === q.size && Math.abs(y(q.value) - y(p.value)) < 4);
      return '<g tabindex="0" role="button" data-key="' + p.size + '-' + s.key + '" data-size="' + p.size +
        '" data-color="' + s.color + '" data-backend="' + s.key + '" aria-label="' + describe(p, s) +
        '" transform="translate(' + x(p.size) + ' ' + y(p.value) + ')">' + symbol(s, 3.9 + 2.5 * overlaps.length) +
        '<circle r="10" pointer-events="none"/></g>';
    }).join('');
    svg.innerHTML = grid + lines + marks;
    const cursor = svg.querySelector('line')!;
    function highlight(size?: number) {
      current = size;
      const index = size ? sizes.indexOf(size) : -1;
      plot.dataset.size = size ? String(size) : '';
      cursor.style.display = size ? '' : 'none';
      if (size) cursor.setAttribute('transform', 'translate(' + x(size) + ')');
      svg.querySelectorAll('[data-size],[data-tick]').forEach(el =>
        el.classList.toggle('active', (el.getAttribute('data-size') ?? el.getAttribute('data-tick')) === String(size)));
      const sizeLabel = width < 420 && size && size >= 1000000 ? compact : number;
      legend[0]!.textContent = size ? axis === 'mat-mul' ? size + (width < 420 ? '×' : ' × ') + size : sizeLabel(size) : '—';
      legend[0]!.title = size ? inputName(axis, size) : '';
      summary.textContent = highlightText(index);
      const ref = phase !== 'book' && size ? bookMatch(axis, metric, size) : undefined;
      match.hidden = !ref;
      if (ref) {
        match.textContent = 'Stwo book CPU · ' + formatPoint(ref, metric) + ' →';
        match.title = 'Open the Stwo book at ' + inputName(axis, ref.size) + ' · different hardware and proof settings';
        match.dataset.size = String(ref.size);
      }
      buttons.forEach((button, i) => {
        const s = series[i]!, p = s.values[index];
        button.disabled = !measured(p);
        button.title = measured(p) ? describe(p, s) : s.name + ' · ' + (p ? formatPoint(p, metric) : 'No result');
        button.setAttribute('aria-label', button.title);
        legend[i + 1]!.textContent = formatPoint(p, metric, width < 535 ? 'small' : 'normal');
        button.onclick = () => { if (measured(p)) open(p); };
      });
    }
    highlight(current);
    svg.onpointermove = svg.onpointerdown = event => {
      const offset = event.clientX - svg.getBoundingClientRect().left;
      const domain = phase === 'book' ? sizes : points.map(({ p }) => p.size);
      if (!domain.length) return;
      const nearest = domain.reduce((a, b) => Math.abs(x(a) - offset) < Math.abs(x(b) - offset) ? a : b);
      if (current !== nearest) highlight(nearest);
    };
    svg.onclick = event => {
      if (!points.length || (event.target as Element).closest('g[role="button"]')) return;
      const rect = svg.getBoundingClientRect();
      const distance = (p: Point) => Math.hypot(event.clientX - rect.left - x(p.size), event.clientY - rect.top - y(p.value));
      const { p } = points.reduce((a, b) => distance(a.p) < distance(b.p) ? a : b);
      if (distance(p) <= 12) open(p);
    };
    const nodes = svg.querySelectorAll<SVGGElement>('g[role="button"]');
    nodes.forEach((mark, i) => {
      const { p, s } = points[i]!;
      mark.onfocus = () => highlight(p.size);
      mark.onclick = () => open(p);
      mark.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(p); }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          const next = i + (e.key === 'ArrowLeft' ? -1 : 1);
          if (points[next]?.s === s) nodes[next]!.focus();
        }
      };
      if (focused === mark.dataset.key) mark.focus({ preventScroll: true });
    });
  }
  render();
  if (focus) plot.querySelector<HTMLElement>('[data-key="' + focus + '"]')?.focus({ preventScroll: true });
  resize = new ResizeObserver((_, observer) => {
    if (plot.isConnected) render();
    else observer.disconnect();
  });
  resize.observe(svg);
}
