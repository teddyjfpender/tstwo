import { backends, fixtures, names, summaries, type Sample } from './measurements';
import type { Backend } from './protocol';
import './live-chart.css';

type Mode = 'latest' | 'cold' | 'warm';

function time(ms: number) {
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(ms < 10 ? 2 : 1) + ' ms';
}

function makeRow(backend: Backend) {
  const row = document.createElement('div');
  row.className = 'latency-row';
  row.dataset.backend = backend;
  row.setAttribute('role', 'listitem');
  row.innerHTML = `
    <div class="latency-caption">
      <span>${names[backend]}</span><small></small>
      <span class="latency-best">Fastest</span>
      <span class="latency-ratio"></span><b></b>
    </div>
    <div class="latency-track" aria-hidden="true"><div></div></div>`;
  return row;
}

/** Use one scale for all visible bars. Only compare like phases, even in
 * Latest mode while one worker has just started and another has warmed up. */
export function drawChart(samples: Sample[], id: string, mode: Mode, selected: Backend[]) {
  const chart = document.getElementById('chart-area')!;
  const order = backends.filter(key => selected.includes(key));
  const rows = new Map<Backend, Sample>();
  const data = mode === 'latest' ? samples : summaries(samples, id, mode === 'warm');
  for (const sample of data) {
    if (sample.id !== id || !order.includes(sample.backend)) continue;
    if (sample.run > (rows.get(sample.backend)?.run ?? 0)) rows.set(sample.backend, sample);
  }
  const values = [...rows.values()];
  const max = Math.max(0, ...values.map(r => r.proveMs));
  const min = Math.min(...values.map(r => r.proveMs));
  const comparable = values.length > 1 && values.every(r => (r.run === 1) === (values[0]!.run === 1));
  const baseline = rows.get('simd');
  chart.setAttribute('role', 'list');
  chart.setAttribute('aria-label', (fixtures.get(id) ?? id) + ' proving times, ' + mode);
  // Keep the marks in place between results so a change to one job
  // updates the common scale without restarting the entire chart.
  const key = id + '/' + order.join('/');
  if (chart.dataset.series !== key) {
    chart.replaceChildren(...order.map(makeRow));
    chart.dataset.series = key;
  }
  for (const [i, backend] of order.entries()) {
    const row = chart.children[i]!;
    const sample = rows.get(backend);
    const best = row.querySelector<HTMLElement>('.latency-best')!;
    const ratio = row.querySelector<HTMLElement>('.latency-ratio')!;
    const fill = row.querySelector<HTMLElement>('.latency-track div')!;
    best.hidden = !sample || !comparable || min === max || sample.proveMs !== min;
    row.querySelector('b')!.textContent = sample ? time(sample.proveMs) : '—';
    const detail = sample ? [sample.lanes + (sample.lanes === 1 ? ' lane' : ' lanes')] : [];
    if (sample && mode === 'latest') detail.push(sample.run === 1 ? 'Cold' : 'Run ' + sample.run);
    row.querySelector('small')!.textContent = detail.join(' · ');
    const relative = baseline && sample && baseline.proveMs > 0 && sample.proveMs > 0 &&
      backend !== 'simd' && (baseline.run === 1) === (sample.run === 1)
      ? baseline.proveMs / sample.proveMs : undefined;
    ratio.textContent = relative ? relative.toFixed(2) + '×' : '';
    ratio.title = relative ? ratio.textContent + ' the proving speed of single-lane WASM SIMD' : '';
    ratio.setAttribute('aria-label', ratio.title);
    fill.style.width = sample && max ? (100 * sample.proveMs / max) + '%' : '0';
  }
}
