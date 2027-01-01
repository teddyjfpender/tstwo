/// <reference lib="dom" />
import '@fontsource-variable/manrope';
import reference from './reference.json';
import scalingReference from './scaling-reference.json';
import bookReference from './book-reference.json';
import { bookSweeps } from './book-sweeps';
import { reportExport, reportInputs, reportSource, reportSystems, systemName } from './book-report';
import { experiment, inputName, inputPoint, sweepIds } from './experiments';
import { browserPlot, formatPoint, metrics, publishedPlot, type Metric, type Plot } from './plot-data';
import { backends, fixtureName, fixtures, laneCount, names, type Failure, type Sample } from './measurements';
import { showProof } from './proof-dialog';
import { drawChart } from './live-chart';
import { drawScalePlot } from './scale-plot';
import { sweeps } from './sweep';
import { hardwareLabel } from './protocol';
import type { Backend, BenchmarkRequest, Lanes, WorkerMessage } from './protocol';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const cases = reference.cases as Record<string, Sample[]>;
const scaleCases = { ...scalingReference.cases, ...bookReference.cases } as Record<string, Sample[]>;
const program = get<HTMLSelectElement>('program'), view = get<HTMLSelectElement>('view');
const metric = get<HTMLSelectElement>('metric'), logScale = get<HTMLButtonElement>('log-scale');
const compare = get<HTMLButtonElement>('compare'), scaling = get<HTMLButtonElement>('scaling');
const published = get<HTMLButtonElement>('published');
const match = get<HTMLButtonElement>('book-match');
const systemA = get<HTMLSelectElement>('system-a'), systemB = get<HTMLSelectElement>('system-b');
let book = false;
let bookChart: Plot | undefined, selectedSize: number | undefined;
const runs = get<HTMLSelectElement>('runs'), lanes = get<HTMLSelectElement>('lanes');
const controls = get<HTMLFieldSetElement>('controls'), form = get<HTMLFormElement>('config');
const button = get<HTMLButtonElement>('start'), download = get<HTMLButtonElement>('export');
const gpu = document.querySelector<HTMLInputElement>('[value="webgpu"]')!;
const parallel = document.querySelector<HTMLInputElement>('[value="parallel"]')!;
const hardware = navigator.hardwareConcurrency || 1;
const capacity = laneCount(hardware, globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
const browser = navigator.userAgent.match(/(Edg)\/(\d+)/) ?? navigator.userAgent.match(/(Firefox|Edg|Chrome|Version)\/(\d+)/);
const browserName = browser ? browser[1]!.replace('Version', 'Safari').replace('Edg', 'Edge') + ' ' + browser[2] : 'Browser';
const samples: Sample[] = [], failures: Failure[] = [];
let active: AbortController | undefined;
let lastRun = '';
let started = '', queue: BenchmarkRequest[] = [];
const preferences = {
  compare: { program: 'all_opcode_components', runs: '3' },
  scaling: { program: 'fib', runs: '2' },
};
const local = () => !book && lastRun === program.value;
const sweep = () => experiment(program.value);
const chartMetric = () => metric.value as Metric;
const seriesKeys = () => [reportSystems(program.value)[0]!, systemA.value, systemB.value];

function el(tag: string, text = '', cls = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  return node;
}

// A static wireframe keeps the GPU idle while the benchmark runs.
function terrain() {
  const svg = get('mesh');
  for (let i = 0; i < 55; i++) {
    const t = i / 54;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const points = Array.from({ length: 131 }, (_, j) => {
      const x = j / 130;
      const high = Math.exp(-20 * ((x - 0.63) ** 2 + (t - 0.44) ** 2 * 0.32));
      const low = Math.exp(-40 * ((x - 0.27) ** 2 + (t - 0.62) ** 2 * 0.35));
      const y = 94 + t * 84 + Math.sin(x * 4 + t * 3) * 14 - high * 116 - low * 48;
      return (j ? 'L' : 'M') + (12 + x * 346 + t * 74).toFixed(1) + ' ' + y.toFixed(1);
    });
    line.setAttribute('d', points.join(''));
    line.setAttribute('stroke', 'hsl(' + (14 + 8 * t) + ' 89% ' + (46 + 12 * t) + '%)');
    svg.append(line);
  }
}

function selection() {
  const requested = new FormData(form).getAll('backend');
  const enabled = [...backends].reverse().filter(k => requested.includes(k));
  const job = (id: string, backend: Backend) => ({
    id, backend, lanes: (backend === 'simd' || capacity < 2 ? 1 : Number(lanes.value)) as Lanes,
    runs: Number(runs.value),
  });
  // Fill the fastest available curve first so the shape is visible early.
  if (sweep()) return enabled.flatMap(backend => sweepIds(program.value).map(id => job(id, backend)));
  const ids = program.value === '*' ? [...fixtures.keys()] : [program.value];
  return ids.flatMap(id => enabled.map(backend => job(id, backend)));
}

function configure() {
  if (active) return;
  if (book) {
    button.disabled = false;
    get('action').textContent = 'Try in browser';
    get('estimate').textContent = 'zkSecurity · AMD EPYC CPU · July 2025';
    return;
  }
  const plan = selection();
  lanes.disabled = capacity < 2 || !plan.some(s => s.backend !== 'simd');
  button.disabled = plan.length === 0;
  const total = plan.length * Number(runs.value);
  const axis = sweep();
  const description = axis ? axis.sizes.length + ' sizes · ' + axis.title :
    (program.value === '*' ? '7 programs' : fixtureName(program.value));
  get('action').textContent = axis ? 'Run sweep' : 'Run benchmarks';
  get('estimate').textContent = total ? 'Run ' + total + (total === 1 ? ' proof' : ' proofs') +
    ' · ' + description
    : 'Select at least one backend.';
  get('limitations').hidden = !gpu.disabled && !parallel.disabled;
  get('limitations').textContent = parallel.disabled ? 'Only single-lane SIMD is supported.' : 'Hardware WebGPU unavailable';
}

async function checkGpu() {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (adapter && hardwareLabel(adapter)) {
      gpu.disabled = false;
      gpu.checked = !active;
    }
  } catch { /* Keep the CPU options even if the GPU probe fails. */ }
  get('gpu-state').textContent = gpu.disabled ? 'CPU only' : 'WebGPU available';
  get('gpu-dot').classList.toggle('available', !gpu.disabled);
  configure();
}

const duration = (ms: number) => ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(ms < 10 ? 2 : 1) + ' ms';
const source = () => local() ? 'This device · ' + browserName :
  'Reference · ' + (bookSweeps[program.value] ? bookReference.machine : sweep() ? scalingReference.machine : reference.machine);
const fixture = () => local() ? view.value : program.value === '*' ? 'all_opcode_components' : program.value;
const records = () => book ? [] : local() ? samples : sweep() ?
  sweepIds(program.value).flatMap(id => scaleCases[id] ?? []) : cases[fixture()] ?? [];
let page = 0, perPage = 1;
const shortNames = { webgpu: 'WebGPU', parallel: 'Parallel', simd: 'SIMD' };

function reportRows(data: Plot) {
  const header = get('report-head');
  const matrix = program.value === 'mat-mul';
  header.replaceChildren(el('th', matrix ? 'Matrix' : sweep()!.unit));
  for (const series of data.series) {
    const cell = el('th', series.short);
    cell.title = series.name;
    cell.prepend(el('i', '', 'swatch ' + series.color));
    header.append(cell);
  }
  const table = get('times');
  for (const [i, size] of data.sizes.entries()) {
    if (i < page || i >= page + perPage) continue;
    const row = el('tr');
    row.dataset.size = String(size);
    row.classList.toggle('selected', size === selectedSize);
    const label = el('td', matrix ? inputName(program.value, size) : size.toLocaleString('en-US'));
    label.title = inputName(program.value, size);
    row.append(label);
    for (const series of data.series) {
      const point = series.values[i];
      const cell = el('td', formatPoint(point, chartMetric(), innerWidth < 760 ? 'small' : 'normal'), 'numbers');
      cell.title = series.name + ' · ' + (point ? formatPoint(point, chartMetric(), 'exact') : 'Not reported');
      row.append(cell);
    }
    table.append(row);
  }
}

function historyRows() {
  const all = records();
  const total = bookChart?.sizes.length ?? all.length;
  const area = get('table-area');
  get('run-head').hidden = book;
  get('run-head').firstElementChild!.textContent = sweep() ? 'Input size' : 'Program';
  get('report-head').hidden = !book;
  get('trend').hidden = book;
  const height = parseFloat(getComputedStyle(area).getPropertyValue('--row-height'));
  const space = area.getBoundingClientRect().height - area.querySelector('thead')!.getBoundingClientRect().height;
  const previous = perPage;
  perPage = Math.max(1, Math.floor(space / height));
  if (bookChart && selectedSize && previous !== perPage)
    page = Math.floor(bookChart.sizes.indexOf(selectedSize) / perPage) * perPage;
  page = Math.min(page, Math.floor(Math.max(0, total - 1) / perPage) * perPage);
  const rows = all.slice().reverse().slice(page, page + perPage);
  const table = get('times');
  table.replaceChildren();
  if (bookChart) reportRows(bookChart);
  for (const s of rows) {
    const tr = el('tr');
    tr.dataset.backend = s.backend;
    tr.dataset.run = String(s.run);
    const detail = el('button', '↗', 'inspect');
    detail.setAttribute('aria-label', 'Inspect ' + s.id + ' ' + names[s.backend] + ' run ' + s.run);
    tr.onclick = () => showProof(s, source());
    const input = inputPoint(s.id);
    const test = el('td', input ? inputName(input.axis, input.size) : fixtureName(s.id));
    test.title = fixtureName(s.id);
    const backend = el('td', shortNames[s.backend]);
    backend.prepend(el('i', '', 'swatch ' + s.backend));
    if (s.lanes > 1) backend.append(el('small', ' ×' + s.lanes));
    tr.append(test, backend, el('td', s.run === 1 ? 'Cold' : 'Warm ' + (s.run - 1)));
    for (const ms of [s.vmMs, s.proveMs, s.verifyMs]) tr.append(el('td', duration(ms), 'numbers'));
    const proof = el('td');
    proof.append(el('span', '✓ Verified', 'match'));
    const last = el('td');
    last.append(detail);
    tr.append(proof, last);
    table.append(tr);
  }
  get('empty').hidden = !!total;
  get('empty').textContent = active ? 'Verifying each proof before it appears here…' : 'No completed proofs.';
  get('position').textContent = total ? (page + 1) + '–' + Math.min(total, page + perPage) + ' of ' + total : '0 runs';
  get<HTMLButtonElement>('newer').disabled = !page;
  get<HTMLButtonElement>('older').disabled = page + perPage >= total;
  get('follow').hidden = book || page === 0;
  get('hint').hidden = !book && page !== 0;
  get('hint').textContent = book ? 'Select a point to find its row. OOM = out of memory. * = precompile or builtin. — = no data.' : 'Select a run to inspect its proof and timings.';
  get('count').textContent = String(total);
  get('history-title').textContent = book ? (metric.selectedOptions[0]!.textContent ?? '') : local() ? 'Run history' : 'Reference runs';
  if (book) return;
  const max = Math.max(...all.map(s => s.proveMs));
  get('trend').replaceChildren(...all.map(s => {
    const point = el('i', '', s.backend);
    point.style.height = Math.max(10, 100 * s.proveMs / max) + '%';
    point.title = fixtureName(s.id) + ' · ' + names[s.backend] + ' · ' + duration(s.proveMs);
    return point;
  }));
}

const modes = ['latest', 'cold', 'warm'] as const;
let mode: typeof modes[number] = 'warm';
function render() {
  const id = fixture(), data = records(), axis = sweep();
  const available = data.some(s => (axis || s.id === id) && s.run > 1);
  const shown = mode === 'warm' && !available ? 'latest' : mode;
  for (const key of modes) get(key).setAttribute('aria-pressed', String(shown === key));
  get<HTMLButtonElement>('warm').disabled = !available;
  view.hidden = !!axis || !local() || view.options.length < 2;
  metric.hidden = logScale.hidden = !axis;
  get('chart-title').hidden = !!axis;
  get('phases').hidden = book;
  get('book-source').hidden = !book;
  const title = get('function-title');
  title.hidden = get('direction').hidden = get('reading').hidden = !axis;
  title.textContent = axis?.title ?? '';
  get('direction').textContent = metric.value === 'throughput' ? '↑ Higher is faster' :
    metric.value === 'steps' ? (book ? 'zkVM cycles' : 'Executed VM steps') :
    metric.value === 'bytes' || metric.value === 'peakGiB' ? '↓ Smaller is better' : '↓ Lower is faster';
  const origin = get('origin');
  origin.replaceChildren(el('span', book ? 'Stwo book · CPU' : local() ? 'This device' : source(), 'badge'));
  if (!axis && view.hidden) origin.append(el('span', fixtureName(id)));
  get('basis').textContent = book ? 'Published · July 2025' : shown === 'latest' ? 'Last completed run' :
    shown === 'warm' ? 'Warm median' : 'First run';
  const enabled = local() ? [...new Set(queue.map(q => q.backend))] : backends;
  bookChart = book ? publishedPlot(program.value, chartMetric(), seriesKeys()) : undefined;
  if (bookChart && selectedSize) bookChart.newest = selectedSize;
  match.disabled = !!active;
  if (axis) {
    const plot = bookChart ?? browserPlot(data, program.value, shown, chartMetric(), enabled);
    drawScalePlot(plot, program.value, book ? 'book' : shown, chartMetric(), s => showProof(s, source()), size => {
      selectedSize = size;
      page = Math.floor(plot.sizes.indexOf(size) / perPage) * perPage;
      shareView();
      historyRows();
    }, logScale.getAttribute('aria-pressed') === 'true');
  } else drawChart(data, id, shown, enabled);
  historyRows();
  get('failures').hidden = !local() || failures.length === 0;
  get('failures').textContent = failures.length ? failures.length + ' failed · ' + failures.at(-1)!.message + ' ↗' : '';
  download.disabled = !book && (!local() || !samples.length);
  download.title = book ? 'Export all published results for this function' : 'Export local results as JSON';
}

// Each value follows a completed checkpoint from the actual worker. Stage
// widths indicate protocol progress and make no prediction of time remaining.
const checkpoints = new Map<string, [number, string]>([
  ['Loading benchmark assets', [0, 'Loading assets']],
  ['Preparing the prover', [1, 'Starting prover']],
  ['Running Cairo VM', [2, 'Executing Cairo']],
  ['Preparing public data', [3, 'Preparing public tables']],
  ['public data ready', [4, 'Building witness']],
  ['Proving', [4, 'Building witness']],
  ['witness', [5, 'Preparing trace']],
  ['preprocessing', [6, 'Committing trace']],
  ['trace committed', [7, 'Proof of work']],
  ['grind', [8, 'Generating lookups']],
  ['logup', [9, 'Committing lookups']],
  ['interaction', [10, 'Evaluating constraints']],
  ['table', [10, 'Evaluating constraints']],
  ['evaluated', [10, 'Committing constraints']],
  ['composition', [11, 'Sampling polynomials']],
  ['samples', [12, 'Computing quotients']],
  ['quotients', [13, 'Folding FRI layers']],
  ['fri', [14, 'Serializing proof']],
  ['Verifying execution', [15, 'Checking execution and proof']],
  ['Checking proof digest', [16, 'Checking proof digest']],
]);
const stepsPerRun = 17;
const bar = get<HTMLProgressElement>('bar');
function showProgress(job: BenchmarkRequest, position: number, run: number, stage: string) {
  const [step, label] = checkpoints.get(stage) ?? [0, stage];
  const current = position * job.runs + run;
  // New or repeated substages within a checkpoint must not rewind the bar.
  bar.value = Math.max(bar.value, (current - 1) * stepsPerRun + step);
  get('progress').textContent = current + '/' + bar.max / stepsPerRun;
  get('run-title').textContent = shortNames[job.backend] + ' · ' + fixtureName(job.id);
  get('status').textContent = label;
}

function runOne(job: BenchmarkRequest, position: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker('/bench/worker.js', { type: 'module' });
    const timer = setTimeout(() => finish('Test timed out. Try fewer lanes or close other tabs.'), 900000);
    const cancel = () => finish();
    const finish = (message?: string) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      worker.terminate();
      if (message) reject(new Error(message));
      else resolve();
    };
    signal.addEventListener('abort', cancel, { once: true });
    worker.onerror = e => finish(e.message || 'Worker stopped. Check available memory.');
    worker.onmessageerror = () => finish('Could not receive the proof result.');
    let complete = 0;
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const msg = event.data;
      if (msg.type === 'error') return finish(msg.message);
      if (msg.type === 'done') return finish(complete === job.runs ? undefined : 'Incomplete benchmark.');
      if (msg.type === 'progress') {
        showProgress(job, position, msg.run, msg.stage);
      } else {
        const prior = samples.find(s => s.id === job.id);
        if (prior && (msg.sha256 !== prior.sha256 || msg.bytes !== prior.bytes))
          return finish('Proof differs across backends for this input.');
        samples.push({ ...msg, backend: job.backend, id: job.id });
        get('verified').textContent = samples.length + ' verified';
        bar.value = (position * job.runs + ++complete) * stepsPerRun;
        if (page) page++;
        if (!view.matches(':focus')) view.value = job.id;
        render();
      }
    };
    worker.postMessage(job);
  });
}

async function start() {
  if (active) { active.abort(); return; }
  if (book) { chooseMode('scaling'); return; }
  queue = selection();
  if (!queue.length) return;
  settings(false);
  active = new AbortController();
  started = new Date().toISOString();
  lastRun = program.value;
  mode = 'latest';
  shareView();
  page = 0;
  samples.length = failures.length = 0;
  view.replaceChildren(...[...new Set(queue.map(q => q.id))].map(id => new Option(fixtureName(id), id)));
  get('live').hidden = false;
  bar.max = queue.length * Number(runs.value) * stepsPerRun;
  bar.value = 0;
  controls.disabled = compare.disabled = scaling.disabled = published.disabled = true;
  button.classList.add('running');
  document.body.classList.add('busy');
  get('action').textContent = 'Stop';
  const begin = performance.now();
  const count = el('span', '0 verified'), elapsed = el('span');
  count.id = 'verified';
  get('estimate').replaceChildren(count, ' · ', elapsed);
  const tick = () => { elapsed.textContent = ((performance.now() - begin) / 1000).toFixed(1) + ' s elapsed'; };
  tick();
  const timer = setInterval(tick, 200);
  try {
    render();
    for (const [i, job] of queue.entries()) {
      showProgress(job, i, 1, 'Starting worker');
      try {
        await runOne(job, i, active.signal);
      } catch (e) {
        failures.push({ id: job.id, backend: job.backend, message: e instanceof Error ? e.message : 'Unexpected error' });
        render();
      }
      if (active.signal.aborted) break;
    }
  } finally {
    const stopped = active.signal.aborted;
    clearInterval(timer);
    active = undefined;
    controls.disabled = compare.disabled = scaling.disabled = published.disabled = false;
    button.classList.remove('running');
    document.body.classList.remove('busy');
    get('live').hidden = true;
    configure();
    get('estimate').textContent = (stopped ? 'Stopped · ' : '') + samples.length + ' of ' + bar.max / stepsPerRun +
      ' verified · ' + ((performance.now() - begin) / 1000).toFixed(1) + ' s';
    render();
  }
}

function exportResults() {
  const axis = sweep();
  const result = book ? reportExport(program.value) : {
    started, browser: browserName, hardwareConcurrency: hardware, crossOriginIsolated: globalThis.crossOriginIsolated, queue, samples, failures,
    sweep: axis ? { axis: program.value, ...axis } : undefined,
  };
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.download = (book ? 'stwo-book-' + program.value : 'tstwo-' + started.slice(0, 10)) + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function settings(open: boolean) {
  get('settings').classList.toggle('open', open);
  get('settings-toggle').setAttribute('aria-expanded', String(open));
  if (open) program.focus();
}
get('settings-toggle').onclick = () => settings(!get('settings').classList.contains('open'));
get('settings-apply').onclick = () => settings(false);
document.addEventListener('keydown', e => { if (e.key === 'Escape') settings(false); });
get('failures').onclick = () => {
  const dialog = get<HTMLDialogElement>('errors');
  dialog.querySelector('div')!.replaceChildren(...failures.map(f => el('p', fixtureName(f.id) + ' · ' + names[f.backend] + ' · ' + f.message)));
  dialog.showModal();
};
get('newer').onclick = () => { page = Math.max(0, page - perPage); historyRows(); };
get('older').onclick = () => { page += perPage; historyRows(); };
get('follow').onclick = () => { page = 0; historyRows(); };
new ResizeObserver(historyRows).observe(get('table-area'));
for (const key of modes) get(key).onclick = () => { mode = key; shareView(); render(); };

// A link restores a reference chart. Device information and results stay local.
function shareView() {
  const url = new URL(location.href);
  for (const key of ['sweep', 'metric', 'log', 'phase', 'source', 'systems', 'program', 'size']) url.searchParams.delete(key);
  if (sweep()) {
    url.searchParams.set('sweep', program.value);
    if (book) {
      url.searchParams.set('source', 'book');
      if (selectedSize) url.searchParams.set('size', String(selectedSize));
      const selected = seriesKeys().slice(1).join(',');
      if (selected !== 'sp1,r0') url.searchParams.set('systems', selected);
    }
    if (metric.value !== 'proveMs') url.searchParams.set('metric', metric.value);
    if (logScale.getAttribute('aria-pressed') === 'true') url.searchParams.set('log', '1');
    else if (book) url.searchParams.set('log', '0');
    if (!book && mode !== 'warm') url.searchParams.set('phase', mode);
  } else url.searchParams.set('program', program.value);
  if (url.href === location.href) return;
  try {
    history.replaceState(null, '', url);
  } catch (error) {
    // WebKit limits rapid history changes. Keep the chart interactive.
    if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
  }
}

function setSystems(wanted: string[]) {
  const [base, ...others] = reportSystems(program.value);
  get('compare-label').textContent = 'Compare ' + systemName(base!) + ' with';
  for (const select of [systemA, systemB])
    select.replaceChildren(...others.map(key => new Option(systemName(key), key)));
  systemA.value = others.includes(wanted[0] ?? '') ? wanted[0]! : others[0]!;
  systemB.value = others.includes(wanted[1] ?? '') && wanted[1] !== systemA.value ? wanted[1]! :
    others.find(key => key !== systemA.value)!;
  for (const [a, b] of [[systemA, systemB], [systemB, systemA]] as const)
    for (const option of Array.from(a.options)) option.disabled = option.value === b.value;
}

function changeInput(phase: typeof mode = 'warm', systems?: string[], size?: number) {
  const current = sweep() ? preferences.scaling : preferences.compare;
  current.program = program.value;
  if (book) setSystems(systems ?? [systemA.value, systemB.value]);
  const desc = bookSweeps[program.value]?.description;
  get('description').hidden = !desc;
  get('description').textContent = desc ?? '';
  const index = book && size ? reportInputs(program.value).indexOf(size) : -1;
  page = index === -1 ? 0 : Math.floor(index / perPage) * perPage;
  selectedSize = index === -1 ? undefined : size;
  mode = phase;
  shareView();
  configure();
  render();
}

function chooseMode(tab: 'compare' | 'scaling' | 'published', phase?: typeof mode, systems?: string[], size?: number) {
  if (active) return;
  const scale = tab !== 'compare';
  if (book !== (tab === 'published')) logScale.setAttribute('aria-pressed', String(!book));
  book = tab === 'published';
  document.body.classList.toggle('published', book);
  document.body.classList.toggle('scaling', scale);
  const options = scale ? preferences.scaling : preferences.compare;
  for (const element of [compare, scaling, published]) element.setAttribute('aria-pressed', String(tab === element.id));
  get('config-title').textContent = book ? 'Published comparisons' : 'Run settings';
  get('program-label').textContent = scale ? 'Function' : 'Program';
  get('browser-options').hidden = book;
  get('book-options').hidden = !book;
  get('newer').setAttribute('aria-label', book ? 'Smaller inputs' : 'Newer runs');
  get('older').setAttribute('aria-label', book ? 'Larger inputs' : 'Older runs');
  for (const option of Array.from(metric.options)) {
    option.hidden = book ? ['vmMs', 'throughput'].includes(option.value) : option.value === 'peakGiB';
    option.disabled = option.hidden;
    if (option.value === 'steps') option.textContent = book ? 'Cycle count' : 'VM steps';
  }
  if (metric.selectedOptions[0]?.disabled) metric.value = 'proveMs';
  program.replaceChildren();
  if (scale) {
    const group = (label: string, list: typeof sweeps) => {
      const options = document.createElement('optgroup');
      options.label = label;
      for (const [key, axis] of Object.entries(list)) options.append(new Option(axis.title, key));
      program.append(options);
    };
    group('Stwo book functions', bookSweeps);
    if (!book) group('Bitwise experiments', sweeps);
  } else {
    for (const [id, name] of fixtures) program.add(new Option(name, id));
    program.add(new Option('Full suite · 7 programs', '*'));
  }
  program.value = book && !bookSweeps[options.program] ? 'fib' : options.program;
  runs.value = options.runs;
  settings(false);
  changeInput(phase, systems, size);
}

terrain();
get('browser').textContent = browserName;
get('threads').textContent = hardware + ' logical ' + (hardware === 1 ? 'core' : 'cores');
parallel.disabled = capacity === 1;
parallel.checked = capacity > 1;
lanes.value = String(Math.max(2, capacity));
get('about').onclick = () => get<HTMLDialogElement>('method').showModal();
form.onsubmit = event => { event.preventDefault(); void start(); };
form.onchange = event => {
  if (event.target === program) return changeInput();
  if (book) return changeInput(mode, undefined, selectedSize);
  (sweep() ? preferences.scaling : preferences.compare).runs = runs.value;
  configure();
};
compare.onclick = () => chooseMode('compare');
scaling.onclick = () => chooseMode('scaling');
published.onclick = () => chooseMode('published');
match.onclick = () => chooseMode('published', undefined, undefined, Number(match.dataset.size));
metric.onchange = () => { shareView(); render(); };
logScale.onclick = () => {
  logScale.setAttribute('aria-pressed', String(logScale.getAttribute('aria-pressed') !== 'true'));
  shareView();
  render();
};
view.onchange = render;
download.onclick = exportResults;
get<HTMLAnchorElement>('book-source').href = reportSource.url;
const params = new URL(location.href).searchParams;
const initial = params.get('sweep'), single = params.get('program');
if (single && (fixtures.has(single) || single === '*')) {
  preferences.compare.program = single;
  chooseMode('compare');
} else {
  if (initial && (Object.hasOwn(sweeps, initial) || Object.hasOwn(bookSweeps, initial))) preferences.scaling.program = initial;
  if (Object.hasOwn(metrics, params.get('metric') ?? '')) metric.value = params.get('metric')!;
  const fromBook = params.get('source') === 'book';
  book = fromBook;
  logScale.setAttribute('aria-pressed', String(params.get('log') === '1' || (fromBook && !params.has('log'))));
  chooseMode(fromBook ? 'published' : 'scaling', modes.find(key => key === params.get('phase')),
    params.get('systems')?.split(','), Number(params.get('size')));
}
void checkGpu();
