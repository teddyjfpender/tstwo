/// <reference lib="dom" />
import '@fontsource-variable/manrope';
import reference from './reference.json';
import { backends, fixtures, laneCount, names, summaries, type Failure, type Sample } from './measurements';
import type { BenchmarkRequest, Lanes, WorkerMessage } from './protocol';

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const cases = reference.cases as Record<string, Sample[]>;
const program = get<HTMLSelectElement>('program'), view = get<HTMLSelectElement>('view');
const runs = get<HTMLSelectElement>('runs'), lanes = get<HTMLSelectElement>('lanes');
const controls = get<HTMLFieldSetElement>('controls'), form = get<HTMLFormElement>('config');
const button = get<HTMLButtonElement>('start'), download = get<HTMLButtonElement>('export');
const warm = get<HTMLButtonElement>('warm'), cold = get<HTMLButtonElement>('cold');
const gpu = document.querySelector<HTMLInputElement>('[value="webgpu"]')!;
const parallel = document.querySelector<HTMLInputElement>('[value="parallel"]')!;
const hardware = navigator.hardwareConcurrency || 1;
const capacity = laneCount(hardware, crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
const browser = navigator.userAgent.match(/(Firefox|Edg|Chrome|Version)\/(\d+)/);
const browserName = browser ? browser[1]!.replace('Version', 'Safari').replace('Edg', 'Edge') + ' ' + browser[2] : 'Browser';
const samples: Sample[] = [], failures: Failure[] = [];
let active: AbortController | undefined, useWarm = true, local = false;
let started = '', queue: BenchmarkRequest[] = [];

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
  const ids = program.value === '*' ? [...fixtures.keys()] : [program.value];
  const requested = new FormData(form).getAll('backend');
  const enabled = backends.filter(k => requested.includes(k));
  return ids.flatMap(id => enabled.map(backend => ({
    id, backend, lanes: (backend === 'simd' || capacity < 2 ? 1 : Number(lanes.value)) as Lanes,
    runs: Number(runs.value),
  })));
}

function configure() {
  if (active) return;
  const plan = selection();
  lanes.disabled = capacity < 2 || !plan.some(s => s.backend !== 'simd');
  button.disabled = plan.length === 0;
  const count = plan.length * Number(runs.value);
  get('estimate').textContent = count ? count + (count === 1 ? ' proof' : ' proofs') + ' · Runs locally, one at a time' : 'Select at least one backend.';
  get('limitations').hidden = !gpu.disabled && !parallel.disabled;
  get('limitations').textContent = [
    parallel.disabled ? 'Parallel SIMD needs an isolated browser with at least two threads.' : '',
    gpu.disabled ? 'Hardware WebGPU unavailable. CPU tests still work.' : '',
  ].filter(Boolean).join(' ');
}

async function checkGpu() {
  let ready = false;
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    const info = adapter?.info;
    ready = !!info && info.isFallbackAdapter === false && !/software|swiftshader|llvmpipe|lavapipe/i.test(
      [info.architecture, info.vendor, info.description].join(' '));
  } catch { /* The CPU backends work without WebGPU. */ }
  get('gpu-state').textContent = ready ? 'WebGPU available' : 'WebGPU unavailable';
  get('gpu-dot').classList.toggle('available', ready);
  gpu.disabled = !ready;
  gpu.checked = ready;
  configure();
}

function duration(ms: number) {
  return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms.toFixed(ms < 10 ? 2 : 1) + ' ms';
}

function render() {
  const id = local ? view.value : program.value === '*' ? 'all_opcode_components' : program.value;
  const data = local ? samples : cases[id] ?? [];
  const available = data.some(s => s.id === id && s.run > 1);
  const rows = summaries(data, id, useWarm && available);
  warm.disabled = !available;
  warm.setAttribute('aria-pressed', String(useWarm && available));
  cold.setAttribute('aria-pressed', String(!useWarm || !available));
  view.hidden = !local || view.options.length < 2;
  const source = get('origin');
  source.replaceChildren(el('span', local ? 'This device' : 'Reference', 'badge'),
    el('span', local ? browserName + ' · ' + fixtures.get(id)! : reference.machine + ' · ' + fixtures.get(id)!));
  if (!local && !data.length) source.replaceChildren(el('span', 'Ready to run', 'badge'));
  const chart = get('chart-area'), table = get('times');
  chart.replaceChildren();
  table.replaceChildren();
  get('basis').textContent = (useWarm && available ? 'Median after first run' : 'First call per worker') + ' · Lower is better';
  get('breakdown').hidden = rows.length === 0;
  const min = Math.min(...rows.map(s => s.proveMs)), max = Math.max(...rows.map(s => s.proveMs));
  const current = local ? queue.filter(q => q.id === id).map(q => q.backend) : backends;
  for (const backend of current) {
    const r = rows.find(item => item.backend === backend);
    const label = el('div', '', 'bar-label');
    label.append(el('span', names[backend]));
    if (r && r.lanes > 1) label.append(el('span', r.lanes + ' lanes', 'fine'));
    if (r && rows.length > 1 && r.proveMs === min) label.append(el('span', 'Fastest', 'winner'));
    label.append(el('b', r ? duration(r.proveMs) : '—', 'numbers'));
    const track = el('div', '', 'track');
    if (r) {
      const fill = el('div', '', backend);
      fill.style.width = Math.max(0.6, r.proveMs * 100 / max) + '%';
      track.append(fill);
      const tr = el('tr');
      tr.append(el('td', names[backend]));
      for (const time of [r.vmMs, r.proveMs, r.verifyMs]) tr.append(el('td', duration(time), 'numbers'));
      table.append(tr);
    }
    chart.append(label, track);
  }
  if (rows.length) {
    const first = rows[0]!;
    get('verified').textContent = '✓ Rust match';
    const meta = get('metadata');
    meta.replaceChildren(
      el('p', first.steps.toLocaleString() + ' VM steps · ' + first.bytes.toLocaleString() + ' proof bytes'),
      el('p', 'SHA-256'), el('code', first.sha256),
    );
    const device = rows.find(r => r.backend === 'webgpu');
    if (device) meta.append(el('p', (device.adapter ?? 'WebGPU') + ' · ' +
      (device.upload / 1048576).toFixed(1) + ' MiB uploaded · ' +
      (device.readback / 1048576).toFixed(1) + ' MiB read back'));
    if (!local) meta.append(el('p', 'Reference measured in ' + reference.browser + ' on ' + reference.machine + '.'));
  }
  get('failures').replaceChildren(...failures.filter(e => e.id === id)
    .map(e => el('p', names[e.backend] + ' · ' + e.message)));
  download.disabled = !local || !samples.length;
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
        get('status').textContent = 'Run ' + msg.run + ' of ' + job.runs + ' · ' + msg.stage;
      } else {
        samples.push({ ...msg, backend: job.backend, id: job.id });
        get<HTMLProgressElement>('bar').value = position * job.runs + ++complete;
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
  active = new AbortController();
  started = new Date().toISOString();
  local = true;
  useWarm = true;
  samples.length = failures.length = 0;
  view.replaceChildren(...[...new Set(queue.map(q => q.id))].map(id => new Option(fixtures.get(id), id)));
  get('live').hidden = false;
  const bar = get<HTMLProgressElement>('bar');
  bar.max = queue.length * Number(runs.value);
  bar.value = 0;
  controls.disabled = true;
  button.classList.add('running');
  get('action').textContent = 'Stop benchmark';
  try {
    for (const [i, job] of queue.entries()) {
      view.value = job.id;
      get('run-title').textContent = fixtures.get(job.id)! + ' · ' + names[job.backend];
      get('progress').textContent = (i + 1) + ' / ' + queue.length;
      get('status').textContent = 'Starting worker…';
      render();
      try {
        await runOne(job, i, active.signal);
      } catch (e) {
        failures.push({ id: job.id, backend: job.backend, message: e instanceof Error ? e.message : 'Unexpected error' });
      }
      if (active.signal.aborted) break;
    }
  } finally {
    const stopped = active.signal.aborted;
    active = undefined;
    controls.disabled = false;
    button.classList.remove('running');
    get('action').textContent = 'Run benchmarks';
    get('live').hidden = true;
    get('estimate').textContent = (stopped ? 'Stopped · ' : '') + samples.length + ' of ' + bar.max +
      ' proofs verified' + (failures.length ? ' · ' + failures.length + ' failed tests' : '');
    get('estimate').setAttribute('role', 'status');
    render();
  }
}

function exportResults() {
  const result = {
    started, browser: browserName, hardwareConcurrency: hardware, crossOriginIsolated, queue, samples, failures,
  };
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.download = 'tstwo-' + started.slice(0, 10) + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

terrain();
get('browser').textContent = browserName;
get('threads').textContent = hardware + ' logical ' + (hardware === 1 ? 'core' : 'cores');
for (const [id, name] of fixtures) program.add(new Option(name, id));
program.add(new Option('Full suite · 7 programs', '*'));
parallel.disabled = capacity === 1;
parallel.checked = capacity > 1;
lanes.value = String(Math.max(2, capacity));
get('about').onclick = () => get<HTMLDialogElement>('method').showModal();
form.onsubmit = event => { event.preventDefault(); void start(); };
form.onchange = () => { configure(); if (!local) render(); };
view.onchange = render;
warm.onclick = () => { useWarm = true; render(); };
cold.onclick = () => { useWarm = false; render(); };
download.onclick = exportResults;
configure();
render();
void checkGpu();
