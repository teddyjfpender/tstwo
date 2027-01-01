/// <reference lib="dom" />
import '@fontsource-variable/manrope';
import reference from './reference.json';
import scalingReference from './scaling-reference.json';
import { backends, fixtureName, fixtures, laneCount, names, type Failure, type Sample } from './measurements';
import { showProof } from './proof-dialog';
import { drawChart } from './live-chart';
import { drawScalePlot, type Metric } from './scale-plot';
import { sweeps } from './sweep';
import { hardwareLabel } from './protocol';
import type { Backend, BenchmarkRequest, Lanes, WorkerMessage } from './protocol';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const cases = reference.cases as Record<string, Sample[]>;
const scaleCases = scalingReference.cases as Record<string, Sample[]>;
const program = get<HTMLSelectElement>('program'), view = get<HTMLSelectElement>('view');
const metric = get<HTMLSelectElement>('metric'), logScale = get<HTMLButtonElement>('log-scale');
const compare = get<HTMLButtonElement>('compare'), scaling = get<HTMLButtonElement>('scaling');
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
  scaling: { program: 'linear', runs: '2' },
};
const local = () => lastRun === program.value;
const sweep = () => sweeps[program.value];
const sweepIds = (axis: string) => sweeps[axis]!.sizes.map(n => `bitwise-${axis}-${n}`);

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
  'Reference · ' + (sweep() ? scalingReference.machine : reference.machine);
const fixture = () => local() ? view.value : program.value === '*' ? 'all_opcode_components' : program.value;
const records = () => local() ? samples : sweep() ?
  sweepIds(program.value).flatMap(id => scaleCases[id] ?? []) : cases[fixture()] ?? [];
let page = 0, perPage = 1;
const shortNames = { webgpu: 'WebGPU', parallel: 'Parallel', simd: 'SIMD' };

function historyRows() {
  const all = records();
  const area = get('table-area');
  const height = parseFloat(getComputedStyle(area).getPropertyValue('--row-height'));
  perPage = Math.max(1, Math.floor((area.clientHeight - area.querySelector('thead')!.offsetHeight) / height));
  page = Math.min(page, Math.floor(Math.max(0, all.length - 1) / perPage) * perPage);
  const rows = all.slice().reverse().slice(page, page + perPage);
  const table = get('times');
  table.replaceChildren();
  for (const s of rows) {
    const tr = el('tr');
    tr.dataset.backend = s.backend;
    tr.dataset.run = String(s.run);
    const detail = el('button', '↗', 'inspect');
    detail.setAttribute('aria-label', 'Inspect ' + s.id + ' ' + names[s.backend] + ' run ' + s.run);
    tr.onclick = () => showProof(s, source());
    const test = el('td', fixtureName(s.id));
    test.title = test.textContent ?? '';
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
  get('empty').hidden = !!all.length;
  get('empty').textContent = active ? 'Verifying each proof before it appears here…' : 'No completed proofs.';
  get('position').textContent = all.length ? (page + 1) + '–' + (page + rows.length) + ' of ' + all.length : '0 runs';
  get<HTMLButtonElement>('newer').disabled = !page;
  get<HTMLButtonElement>('older').disabled = page + perPage >= all.length;
  get('follow').hidden = page === 0;
  get('hint').hidden = page !== 0;
  get('count').textContent = String(all.length);
  get('history-title').textContent = local() ? 'Run history' : 'Reference runs';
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
  const origin = get('origin');
  origin.replaceChildren(el('span', local() ? 'This device' : source(), 'badge'));
  if (view.hidden) origin.append(el('span', axis?.title ?? fixtureName(id)));
  get('basis').textContent = axis ? 'Input size · log₂ ' + axis.unit :
    shown === 'latest' ? 'Last completed run' : shown === 'warm' ? 'Median of repeats' : 'First run';
  const enabled = local() ? [...new Set(queue.map(q => q.backend))] : backends;
  if (axis) drawScalePlot(data, program.value, shown, metric.value as Metric, enabled,
    s => showProof(s, source()), logScale.getAttribute('aria-pressed') === 'true');
  else drawChart(data, id, shown, enabled);
  historyRows();
  get('failures').hidden = !local() || failures.length === 0;
  get('failures').textContent = failures.length ? failures.length + ' failed · ' + failures.at(-1)!.message + ' ↗' : '';
  download.disabled = !local() || !samples.length;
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
    controls.disabled = compare.disabled = scaling.disabled = false;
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
  const result = {
    started, browser: browserName, hardwareConcurrency: hardware, crossOriginIsolated: globalThis.crossOriginIsolated, queue, samples, failures,
    sweep: axis ? { axis: program.value, ...axis } : undefined,
  };
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.download = 'tstwo-' + started.slice(0, 10) + '.json';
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
  for (const key of ['sweep', 'metric', 'log', 'phase']) url.searchParams.delete(key);
  if (sweep()) {
    url.searchParams.set('sweep', program.value);
    if (metric.value !== 'proveMs') url.searchParams.set('metric', metric.value);
    if (logScale.getAttribute('aria-pressed') === 'true') url.searchParams.set('log', '1');
    if (mode !== 'warm') url.searchParams.set('phase', mode);
  }
  if (url.href === location.href) return;
  try {
    history.replaceState(null, '', url);
  } catch (error) {
    // WebKit limits rapid history changes. Keep the chart interactive.
    if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
  }
}

function changeInput(phase: typeof mode = 'warm') {
  const current = sweep() ? preferences.scaling : preferences.compare;
  current.program = program.value;
  page = 0;
  mode = phase;
  shareView();
  configure();
  render();
}

function chooseMode(scale: boolean, phase?: typeof mode) {
  if (active) return;
  const options = scale ? preferences.scaling : preferences.compare;
  compare.setAttribute('aria-pressed', String(!scale));
  scaling.setAttribute('aria-pressed', String(scale));
  get('program-label').textContent = scale ? 'Vary input size' : 'Program';
  program.replaceChildren();
  if (scale) {
    for (const [key, axis] of Object.entries(sweeps)) {
      const range = axis.sizes[0] + '–' + axis.sizes.at(-1)!.toLocaleString('en-US');
      program.add(new Option(axis.title + ' · ' + range + ' ' + axis.unit, key));
    }
  } else {
    for (const [id, name] of fixtures) program.add(new Option(name, id));
    program.add(new Option('Full suite · 7 programs', '*'));
  }
  program.value = options.program;
  runs.value = options.runs;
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
  (sweep() ? preferences.scaling : preferences.compare).runs = runs.value;
  configure();
};
compare.onclick = () => chooseMode(false);
scaling.onclick = () => chooseMode(true);
metric.onchange = () => { shareView(); render(); };
logScale.onclick = () => {
  logScale.setAttribute('aria-pressed', String(logScale.getAttribute('aria-pressed') !== 'true'));
  shareView();
  render();
};
view.onchange = render;
download.onclick = exportResults;
const params = new URL(location.href).searchParams;
const initial = params.get('sweep');
if (initial && Object.hasOwn(sweeps, initial)) {
  preferences.scaling.program = initial;
  const selected = Array.from(metric.options).find(option => option.value === params.get('metric'));
  if (selected) metric.value = selected.value;
  logScale.setAttribute('aria-pressed', String(params.get('log') === '1'));
  chooseMode(true, modes.find(key => key === params.get('phase')));
} else chooseMode(false);
void checkGpu();
