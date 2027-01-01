import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';

// The bundler accepts extensionless imports in workspace sources. TypeScript
// preserves them in declarations, where NodeNext requires explicit ESM paths.
// Resolve against the emitted declarations, including directory entry points.
for (const name of readdirSync('dist', { recursive: true })) {
  if (!name.endsWith('.d.ts')) continue;
  const path = join('dist', name);
  const source = readFileSync(path, 'utf8');
  let result = source;
  // TypeScript also finds import("...") types in inferred return signatures.
  // Work backwards so each source position stays valid after insertion.
  for (const { fileName, pos, end } of ts.preProcessFile(source).importedFiles.reverse()) {
    if (!/^\.\.?\//.test(fileName) || fileName.endsWith('.js')) continue;
    const target = join(dirname(path), fileName);
    const suffix = existsSync(target + '.d.ts') ? '.js'
      : existsSync(join(target, 'index.d.ts')) ? '/index.js' : undefined;
    if (!suffix || source.slice(pos + 1, end + 1) !== fileName)
      throw Error(`Unresolved declaration import ${fileName} in ${path}`);
    result = result.slice(0, end + 1) + suffix + result.slice(end + 1);
  }
  if (result !== source) writeFileSync(path, result);
}
