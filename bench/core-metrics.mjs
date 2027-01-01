// Count physical lines and syntactic decisions, including short circuits.
// This is a source metric. It does not estimate runtime branch coverage.
import ts from 'typescript';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const ref = process.argv[2];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const files = ref
  ? git('ls-tree', '-rz', '--name-only', ref, 'packages/core').split('\0')
  : git('ls-files', '-z', '--cached', '--others', '--exclude-standard', 'packages/core').split('\0').filter(existsSync);
const logic = new Set([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.QuestionQuestionToken]);
for (const scope of ['src', 'test']) {
  let lines = 0, decisions = 0, explicitAny = 0;
  for (const path of files) {
    if (!path.startsWith('packages/core/' + scope + '/') || !path.endsWith('.ts')) continue;
    const code = ref ? git('show', ref + ':' + path) : readFileSync(path, 'utf8');
    lines += code.split('\n').length - Number(code.endsWith('\n'));
    const visit = node => {
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node) ||
          ts.isIterationStatement(node, false) || ts.isCatchClause(node) ||
          (ts.isBinaryExpression(node) && logic.has(node.operatorToken.kind))) decisions++;
      if (node.kind === ts.SyntaxKind.AnyKeyword) explicitAny++;
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, code, ts.ScriptTarget.Latest));
  }
  console.log({scope, lines, decisions, explicitAny});
}
