/// <reference lib="dom" />
import '@fontsource-variable/manrope';
import { bookSweeps } from './book-sweeps';
import { experiment, inputName, inputPoint, proofsPerRun, rangeSizes, sweepIds } from './experiments';
import { browserPlot, metrics, type Metric } from './plot-data';
import { backends, fixtureName, fixtures, laneCount, names, type Failure, type Sample } from './measurements';
import { showProof } from './proof-dialog';
import { drawChart } from './live-chart';
import { drawScalePlot } from './scale-plot';
import { sweeps } from './sweep';
import { hardwareLabel } from './protocol';
import type { Backend, BenchmarkRequest, Lanes, WorkerMessage } from './protocol';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const program = get<HTMLSelectElement>('program'), view = get<HTMLSelectElement>('view');
const metric = get<HTMLSelectElement>('metric'), logScale = get<HTMLButtonElement>('log-scale');
const compare = get<HTMLButtonElement>('compare'), scaling = get<HTMLButtonElement>('scaling');
const lower = get<HTMLSelectElement>('from-size'), upper = get<HTMLSelectElement>('to-size');
const preset = get<HTMLButtonElement>('preset');
const runs = get<HTMLSelectElement>('runs'), lanes = get<HTMLSelectElement>('lanes');
const controls = get<HTMLFieldSetElement>('controls'), form = get<HTMLFormElement>('config');
const button = get<HTMLButtonElement>('start'), download = get<HTMLButtonElement>('export');
const gpu = document.querySelector<HTMLInputElement>('[value="webgpu"]')!;
const parallel = document.querySelector<HTMLInputElement>('[value="parallel"]')!;
const hardware = navigator.hardwareConcurrency || 1;
const capacity = laneCount(hardware, globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
const browser = navigator.userAgent.match(/(Edg)\/(\d+)/) ?? navigator.userAgent.match(/(Firefox|Edg|Chrome|Version)\/(\d+)/);
const browserName = browser ? browser[1]!.replace('Version', 'Safari').replace('Edg', 'Edge') + ' ' + browser[2] : 'Browser';
type Results = {
  started: string;
  queue: BenchmarkRequest[];
  samples: Sample[];
  failures: Failure[];
};
// Results stay in the tab. A new run replaces only its own program and range.
const sessions = new Map<string, Results>();
let current: Results;
let active: AbortController | undefined;
const ranges = new Map<string, number[]>();
const preferences = {
  compare: { program: 'all_opcode_components', runs: '3' },
  scaling: { program: 'fib', runs: '2' },
};
const sweep = () => experiment(program.value);
const selectedSizes = () => ranges.get(program.value) ?? [];
const key = () => [program.value, ...selectedSizes()].join('/');
const newResults = (queue: BenchmarkRequest[] = []): Results =>
  ({ queue, samples: [], failures: [], started: new Date().toISOString() });
const source = 'This device · ' + browserName;
const totalProofs = (jobs: BenchmarkRequest[]) =>
  jobs.reduce((sum, job) => sum + proofsPerRun(job.id) * job.runs, 0);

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
  // Compare every backend at small inputs before advancing to longer runs.
  const ids = sweep() ? sweepIds(program.value, selectedSizes()) :
    program.value === '*' ? [...fixtures.keys()] : [program.value];
  return ids.flatMap(id => enabled.map(backend => job(id, backend)));
}

function configure() {
  if (active) return;
  const plan = selection();
  lanes.disabled = capacity < 2 || !plan.some(s => s.backend !== 'simd');
  button.disabled = plan.length === 0;
  const total = plan.length * Number(runs.value);
  const axis = sweep();
  const sizes = selectedSizes().length;
  const proofs = totalProofs(plan);
  get('action').textContent = axis ? 'Run sweep' : 'Run benchmarks';
  const description = axis ? sizes + (sizes === 1 ? ' size' : ' sizes') :
    (program.value === '*' ? '7 programs' : fixtureName(program.value));
  const cost = proofs === total ? '' : ' · ' + total + ' runs';
  get('estimate').textContent = total ? description + cost + ' · ' + proofs.toLocaleString('en-US') +
    (proofs === 1 ? ' proof' : ' proofs') : 'Select at least one backend.';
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
  if (!active && !current.samples.length) render();
}

const duration = (ms: number) => ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(ms < 10 ? 2 : 1) + ' ms';
let page = 0, perPage = 1;
const shortNames = { webgpu: 'WebGPU', parallel: 'Parallel', simd: 'SIMD' };

function historyRows() {
  const all = current.samples;
  const total = all.length;
  const area = get('table-area');
  get('run-head').firstElementChild!.textContent = sweep() ? 'Input size' : 'Program';
  const height = parseFloat(getComputedStyle(area).getPropertyValue('--row-height'));
  const space = area.getBoundingClientRect().height - area.querySelector('thead')!.getBoundingClientRect().height;
  perPage = Math.max(1, Math.floor(space / height));
  page = Math.min(page, Math.floor(Math.max(0, total - 1) / perPage) * perPage);
  const rows = all.slice().reverse().slice(page, page + perPage);
  const table = get('times');
  table.replaceChildren();
  for (const s of rows) {
    const tr = el('tr');
    tr.dataset.backend = s.backend;
    tr.dataset.run = String(s.run);
    const detail = el('button', '↗', 'inspect');
    detail.setAttribute('aria-label', 'Inspect ' + s.id + ' ' + names[s.backend] + ' run ' + s.run);
    tr.onclick = () => showProof(s, source);
    const input = inputPoint(s.id);
    const test = el('td', input ? inputName(input.axis, input.size) : fixtureName(s.id));
    if (s.parts && s.parts > 1) test.append(el('small', ' · ' + s.parts + ' proofs'));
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
  get('empty').textContent = active ? 'Verifying the first result…' : current.queue.length ?
    'No runs completed.' : 'Your verified runs will appear here.';
  get('position').textContent = total ? (page + 1) + '–' + Math.min(total, page + perPage) + ' of ' + total : '0 runs';
  get<HTMLButtonElement>('newer').disabled = !page;
  get<HTMLButtonElement>('older').disabled = page + perPage >= total;
  get('follow').hidden = page === 0;
  get('hint').hidden = page !== 0 || total === 0;
  get('count').textContent = String(total);
  const max = Math.max(...all.map(s => s.proveMs));
  get('trend').replaceChildren(...all.map(s => {
    const point = el('i', '', s.backend);
    point.style.height = Math.max(10, 100 * s.proveMs / max) + '%';
    point.title = fixtureName(s.id) + ' · ' + names[s.backend] + ' · ' + duration(s.proveMs);
    return point;
  }));
}

const modes = ['latest', 'cold', 'warm'] as const;
let mode: typeof modes[number] = 'latest';
function render() {
  const { queue, samples, failures } = current;
  const id = view.value || program.value, axis = sweep();
  const warm = samples.some(s => (axis || s.id === id) && s.run > 1);
  const shown = mode === 'warm' && !warm ? 'latest' : mode;
  for (const key of modes) get(key).setAttribute('aria-pressed', String(shown === key));
  get<HTMLButtonElement>('warm').disabled = !warm;
  view.hidden = !!axis || view.options.length < 2;
  metric.hidden = logScale.hidden = !axis;
  get('chart-title').hidden = !!axis;
  const title = get('function-title');
  title.hidden = get('direction').hidden = get('reading').hidden = !axis;
  title.textContent = axis?.title ?? '';
  get('direction').textContent = metric.value === 'throughput' ? '↑ Higher is faster' :
    metric.value === 'steps' ? 'Executed VM steps' :
    metric.value === 'bytes' ? '↓ Smaller is better' : '↓ Lower is faster';
  const origin = get('origin');
  origin.replaceChildren(el('span', 'This device', 'badge'));
  if (!axis && view.hidden) origin.append(el('span', fixtureName(id)));
  get('basis').textContent = !samples.length ? 'Runs in this browser' : shown === 'latest' ? 'Last completed run' :
    shown === 'warm' ? 'Warm median' : 'First run';
  const plan = queue.length ? queue : selection();
  const enabled = [...new Set(plan.map(q => q.backend))];
  if (axis) {
    const field = metric.value as Metric;
    const plot = browserPlot(samples, program.value, shown, field, enabled, selectedSizes());
    const empty = active ? 'Waiting for the first verified result…' : samples.length ? 'No measurements for this phase' :
      !plan.length ? 'Select a backend' : 'Run sweep to measure ' + metrics[field].toLowerCase();
    const long = !active && totalProofs(plan) >= 200;
    const hint = long ? (selectedSizes().length === axis.sizes.length ?
      'Full runs can take hours. Choose First 3 sizes for a shorter sweep.' :
      'This range may take hours. Narrow it for a shorter run.') :
      'Each point appears as soon as its run is verified.';
    drawScalePlot(plot, program.value, shown, field, s => showProof(s, source),
      logScale.getAttribute('aria-pressed') === 'true', { empty, hint });
  } else drawChart(samples, id, shown, enabled);
  historyRows();
  get('failures').hidden = failures.length === 0;
  get('failures').textContent = failures.length ? failures.length + ' failed · ' + failures.at(-1)!.message + ' ↗' : '';
  download.disabled = !samples.length;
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
function showProgress(job: BenchmarkRequest, offset: number, run: number, stage: string, part = 1) {
  const [step, label] = checkpoints.get(stage) ?? [0, stage];
  const parts = proofsPerRun(job.id);
  const proof = offset + (run - 1) * parts + part;
  // New or repeated substages within a checkpoint must not rewind the bar.
  bar.value = Math.max(bar.value, (proof - 1) * stepsPerRun + step);
  get('progress').textContent = proof + '/' + bar.max / stepsPerRun;
  get('progress').title = 'Proof ' + proof + ' of ' + bar.max / stepsPerRun;
  get('part-progress').hidden = parts === 1;
  get('part-progress').textContent = 'Part ' + part + '/' + parts;
  get('run-title').textContent = shortNames[job.backend] + ' · ' + fixtureName(job.id);
  get('status').textContent = label;
}

function runOne(job: BenchmarkRequest, offset: number, signal: AbortSignal) {
  const { samples } = current;
  const parts = proofsPerRun(job.id);
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker('/bench/worker.js', { type: 'module' });
    // Thousands of sequential parts can take hours. Time out a stalled
    // worker, never a healthy run which continues to send checkpoints.
    const timeout = () => setTimeout(() => finish('No progress for 15 minutes. Try fewer lanes.'), 900000);
    let timer = timeout();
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
        clearTimeout(timer);
        timer = timeout();
        showProgress(job, offset, msg.run, msg.stage, msg.part);
      } else {
        if ((msg.parts ?? 1) !== parts || msg.run !== complete + 1) return finish('Incomplete input run.');
        const prior = samples.find(s => s.id === job.id);
        if (prior && (msg.sha256 !== prior.sha256 || msg.bytes !== prior.bytes))
          return finish('Proof differs across backends for this input.');
        samples.push({ ...msg, backend: job.backend, id: job.id });
        get('verified').textContent = samples.length + ' verified';
        bar.value = (offset + ++complete * parts) * stepsPerRun;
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
  const queue = selection();
  if (!queue.length) return;
  settings(false);
  active = new AbortController();
  current = newResults(queue);
  sessions.set(key(), current);
  const { samples, failures } = current;
  const total = queue.length * Number(runs.value);
  mode = 'latest';
  shareView();
  page = 0;
  view.replaceChildren(...[...new Set(queue.map(q => q.id))].map(id => new Option(fixtureName(id), id)));
  get('live').hidden = false;
  bar.max = totalProofs(queue) * stepsPerRun;
  bar.value = 0;
  controls.disabled = compare.disabled = scaling.disabled = true;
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
    let offset = 0;
    for (const job of queue) {
      showProgress(job, offset, 1, 'Starting worker');
      try {
        await runOne(job, offset, active.signal);
      } catch (e) {
        failures.push({ id: job.id, backend: job.backend, message: e instanceof Error ? e.message : 'Unexpected error' });
        render();
      }
      if (active.signal.aborted) break;
      offset += proofsPerRun(job.id) * job.runs;
    }
  } finally {
    const stopped = active.signal.aborted;
    clearInterval(timer);
    active = undefined;
    controls.disabled = compare.disabled = scaling.disabled = false;
    button.classList.remove('running');
    document.body.classList.remove('busy');
    get('live').hidden = true;
    configure();
    get('estimate').textContent = (stopped ? 'Stopped · ' : '') + samples.length + ' of ' + total +
      ' verified · ' + ((performance.now() - begin) / 1000).toFixed(1) + ' s';
    render();
  }
}

function exportResults() {
  const axis = sweep();
  const result = {
    ...current, browser: browserName, hardwareConcurrency: hardware, crossOriginIsolated: globalThis.crossOriginIsolated,
    sweep: axis ? { axis: program.value, ...axis, sizes: selectedSizes() } : undefined,
  };
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.download = 'tstwo-' + (program.value === '*' ? 'suite' : program.value) + '-' + current.started.slice(0, 10) + '.json';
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
  dialog.querySelector('div')!.replaceChildren(...current.failures.map(f => el('p', fixtureName(f.id) + ' · ' + names[f.backend] + ' · ' + f.message)));
  dialog.showModal();
};
get('newer').onclick = () => { page = Math.max(0, page - perPage); historyRows(); };
get('older').onclick = () => { page += perPage; historyRows(); };
get('follow').onclick = () => { page = 0; historyRows(); };
new ResizeObserver(historyRows).observe(get('table-area'));
for (const key of modes) get(key).onclick = () => { mode = key; shareView(); render(); };

// A shared URL describes the workload. Samples are never embedded.
function shareView() {
  const url = new URL(location.href);
  for (const name of ['sweep', 'metric', 'log', 'phase', 'source', 'systems', 'program', 'size', 'min', 'max'])
    url.searchParams.delete(name);
  const axis = sweep();
  if (axis) {
    url.searchParams.set('sweep', program.value);
    const sizes = selectedSizes();
    if (sizes[0] !== axis.sizes[0]) url.searchParams.set('min', lower.value);
    if (sizes.at(-1) !== axis.sizes.at(-1)) url.searchParams.set('max', upper.value);
    if (metric.value !== 'proveMs') url.searchParams.set('metric', metric.value);
    if (logScale.getAttribute('aria-pressed') === 'true') url.searchParams.set('log', '1');
    if (mode !== 'latest') url.searchParams.set('phase', mode);
  } else url.searchParams.set('program', program.value);
  if (url.href === location.href) return;
  try {
    history.replaceState(null, '', url);
  } catch (error) {
    // WebKit limits rapid history changes. Keep the chart interactive.
    if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
  }
}

function refresh(phase: typeof mode = 'latest') {
  const axis = sweep();
  if (axis) {
    const sizes = rangeSizes(program.value, +lower.value, +upper.value);
    ranges.set(program.value, sizes);
    preset.textContent = sizes.length === axis.sizes.length ? 'First 3 sizes' : 'Full range';
  }
  current = sessions.get(key()) ?? newResults();
  view.replaceChildren(...[...new Set(current.queue.map(q => q.id))].map(id => new Option(fixtureName(id), id)));
  if (current.samples.length) view.value = current.samples.at(-1)!.id;
  page = 0;
  mode = phase;
  shareView();
  configure();
  render();
}

function changeInput(phase: typeof mode = 'latest') {
  const axis = sweep();
  (axis ? preferences.scaling : preferences.compare).program = program.value;
  const desc = bookSweeps[program.value]?.description;
  get('description').hidden = !desc;
  get('description').textContent = desc ?? '';
  get('input-range').hidden = !axis;
  if (axis) {
    get('range-label').textContent = 'Input range · ' + (program.value === 'mat-mul' ? 'matrix size' : axis.unit);
    for (const select of [lower, upper]) {
      const option = (n: number) => new Option(program.value === 'mat-mul' ? inputName(program.value, n) :
        n.toLocaleString('en-US'), String(n));
      select.replaceChildren(...axis.sizes.map(option));
    }
    const sizes = ranges.get(program.value) ?? axis.sizes;
    lower.value = String(sizes[0]);
    upper.value = String(sizes.at(-1));
  }
  refresh(phase);
}

preset.onclick = () => {
  const sizes = sweep()!.sizes;
  const full = selectedSizes().length === sizes.length;
  lower.selectedIndex = 0;
  upper.selectedIndex = full ? 2 : sizes.length - 1;
  refresh();
};

function chooseMode(tab: 'compare' | 'scaling', phase?: typeof mode) {
  if (active) return;
  const scale = tab === 'scaling';
  document.body.classList.toggle('scaling', scale);
  const options = scale ? preferences.scaling : preferences.compare;
  for (const element of [compare, scaling]) element.setAttribute('aria-pressed', String(tab === element.id));
  get('program-label').textContent = scale ? 'Function' : 'Program';
  program.replaceChildren();
  if (scale) {
    const group = (label: string, list: typeof sweeps) => {
      const options = document.createElement('optgroup');
      options.label = label;
      for (const [key, axis] of Object.entries(list)) options.append(new Option(axis.title, key));
      program.append(options);
    };
    group('Cairo workloads', bookSweeps);
    group('Bitwise experiments', sweeps);
  } else {
    for (const [id, name] of fixtures) program.add(new Option(name, id));
    program.add(new Option('Full suite · 7 programs', '*'));
  }
  program.value = options.program;
  runs.value = options.runs;
  settings(false);
  changeInput(phase);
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
  if (event.target === lower || event.target === upper) {
    if (+lower.value > +upper.value) {
      if (event.target === lower) upper.value = lower.value;
      else lower.value = upper.value;
    }
    return refresh();
  }
  (sweep() ? preferences.scaling : preferences.compare).runs = runs.value;
  configure();
  render();
};
compare.onclick = () => chooseMode('compare');
scaling.onclick = () => chooseMode('scaling');
metric.onchange = () => { shareView(); render(); };
logScale.onclick = () => {
  logScale.setAttribute('aria-pressed', String(logScale.getAttribute('aria-pressed') !== 'true'));
  shareView();
  render();
};
view.onchange = render;
download.onclick = exportResults;
const params = new URL(location.href).searchParams;
const initial = params.get('sweep'), single = params.get('program');
if (single && (fixtures.has(single) || single === '*')) {
  preferences.compare.program = single;
  chooseMode('compare');
} else {
  if (initial && (Object.hasOwn(sweeps, initial) || Object.hasOwn(bookSweeps, initial))) preferences.scaling.program = initial;
  if (Object.hasOwn(metrics, params.get('metric') ?? '')) metric.value = params.get('metric')!;
  const axis = preferences.scaling.program;
  const min = params.has('min') ? Number(params.get('min')) : undefined;
  const max = params.has('max') ? Number(params.get('max')) : undefined;
  ranges.set(axis, rangeSizes(axis, min, max));
  logScale.setAttribute('aria-pressed', String(params.get('log') === '1'));
  chooseMode('scaling', modes.find(key => key === params.get('phase')));
}
void checkGpu();
