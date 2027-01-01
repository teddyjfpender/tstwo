/// <reference lib="dom" />
import { fixtureName, names, throughput, type Sample } from './measurements';
import { inputPoint } from './experiments';
import './proof-dialog.css';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

/** Show one verified call, keeping its timings stable as new results arrive. */
export function showProof(sample: Sample, origin: string): void {
  const dialog = node('dialog', '', 'proof-dialog');
  dialog.setAttribute('aria-labelledby', 'proof-title');
  const close = node('button', '×', 'proof-close');
  close.setAttribute('aria-label', 'Close proof details');
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right ||
        event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  };

  const title = node('h2', fixtureName(sample.id));
  title.id = 'proof-title';
  const run = sample.run === 1 ? 'Cold' : 'Warm';
  dialog.append(close, node('div', origin, 'proof-source'), title,
    node('div', `${names[sample.backend]} · Run ${sample.run} · ${run}`, 'proof-subtitle'));

  const timing = node('div', '', 'proof-timing');
  const stages = [
    ['Cairo VM', sample.vmMs], ['Prove', sample.proveMs], ['Verify', sample.verifyMs],
  ] as const;
  const total = stages.reduce((sum, [, ms]) => sum + ms, 0);
  const heading = node('div', 'Total timed', 'proof-line');
  heading.append(node('strong', total.toFixed(2) + ' ms'));
  const stack = node('div', '', 'proof-stack');
  stack.setAttribute('aria-hidden', 'true');
  timing.append(heading, stack);
  for (const [i, [label, ms]] of stages.entries()) {
    const share = total ? 100 * ms / total : 0;
    const segment = node('span', '', 'proof-phase-' + i);
    segment.style.width = share + '%';
    stack.append(segment);
    const row = node('div', '', 'proof-phase');
    row.append(node('span', '', segment.className), node('span', label),
      node('span', share > 0 && share < 0.1 ? '<0.1%' : share.toFixed(1) + '%'),
      node('strong', ms.toFixed(3) + ' ms'));
    timing.append(row);
  }

  const facts = node('dl', '', 'proof-facts');
  const add = (key: string, value: string) => facts.append(node('dt', key), node('dd', value));
  add('SIMD lanes', String(sample.lanes));
  add('VM steps', sample.steps.toLocaleString());
  const rate = throughput(sample);
  add('Steps proved / s', rate === undefined ? '—' : rate.toLocaleString('en-US', { maximumFractionDigits: 1 }));
  const multiple = (sample.parts ?? 1) > 1;
  if (multiple) add('Verified proofs', sample.parts!.toLocaleString() + ' · timings summed');
  add(multiple ? 'Total proof size' : 'Proof size', sample.bytes.toLocaleString() + ' bytes');
  if (sample.backend === 'webgpu') {
    add('GPU adapter', sample.adapter ?? 'Hardware WebGPU');
    add('Upload', (sample.upload / 1048576).toFixed(2) + ' MiB');
    add('Readback', (sample.readback / 1048576).toFixed(2) + ' MiB');
  }

  const digest = node('code', sample.sha256);
  const copy = node('button', 'Copy hash', 'proof-copy');
  copy.setAttribute('aria-live', 'polite');
  const copyHash = async () => {
    try {
      await navigator.clipboard.writeText(sample.sha256);
      copy.textContent = 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(digest);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      copy.textContent = 'Copy manually';
    }
  };
  copy.onclick = () => { void copyHash(); };
  const hash = node('div', '', 'proof-hash');
  const label = node('div', multiple ? 'Proof list SHA-256' : 'SHA-256', 'proof-line');
  label.append(node('span', inputPoint(sample.id) ? '✓ Replay verified' : '✓ Rust match'), copy);
  hash.append(label, digest);
  const body = node('div', '', 'proof-body');
  body.append(timing, facts, hash);
  dialog.append(body);
  document.body.append(dialog);
  dialog.showModal();
}
