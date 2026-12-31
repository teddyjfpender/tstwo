import { expect, test } from 'bun:test';

test('sample uses the public workspace exports', async () => {
  const log = console.log, lines: string[] = [];
  try {
    console.log = (line: string) => { lines.push(line); };
    await import('./index');
  } finally { console.log = log; }
  expect(lines).toEqual(['Hello via Bun!', 'Hello, Bun User!', 'Sum of 2 + 3 = 5']);
});
