// Preserve real import paths for fixtures and workspaces.
import { plugin } from 'bun';
import { afterAll } from 'bun:test';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';

plugin({
  name: 'instrument',
  setup(build) {
    build.onLoad({ filter: /\/packages\/(core|app|cairo)\/.*\.ts$/ }, ({path}) => {
      const copy = 'coverage/subject/' + relative(process.cwd(), path);
      return { contents: readFileSync(existsSync(copy) ? copy : path, 'utf8'), loader: 'ts' };
    });
  },
});
afterAll(() => writeFileSync(process.env.COVERAGE_FILE, JSON.stringify(globalThis.__coverage__)));
