// Fails (exit 1) if any .ts/.tsx file under src/ lacks the SafeRange file header, or if any exported
// function lacks a JSDoc block with IN:, OUT:, and FAILS-WITH: tags.
//
// Required header (first comment in the file, each label followed by text):
//   PURPOSE:, INPUT:, OUTPUT:, CALLED BY:, CALLS:, IF IT BREAKS CHECK:
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const SRC = join(ROOT, 'src');
const HEADER_LABELS = ['PURPOSE', 'INPUT', 'OUTPUT', 'CALLED BY', 'CALLS', 'IF IT BREAKS CHECK'];
const DOC_TAGS = ['IN', 'OUT', 'FAILS-WITH'];

function listSourceFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listSourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** Labels missing from `text`; a label counts only at a line start (optionally after `*`) and followed by text. */
function missingLabels(text, labels) {
  return labels.filter((label) => !new RegExp(`^[\\s*]*${label.replace(/[-]/g, '\\-')}:[ \\t]*\\S`, 'm').test(text));
}

function leadingJsDoc(sourceText, node) {
  const ranges = ts.getLeadingCommentRanges(sourceText, node.getFullStart()) ?? [];
  const docs = ranges.map((range) => sourceText.slice(range.pos, range.end)).filter((comment) => comment.startsWith('/**'));
  return docs.at(-1) ?? null;
}

function isExported(node) {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/** Exported function declarations and `export const f = () => ...` / `function` expressions. */
function exportedFunctions(sourceFile) {
  const found = [];
  for (const statement of sourceFile.statements) {
    if (!isExported(statement)) continue;
    if (ts.isFunctionDeclaration(statement)) {
      found.push({ node: statement, name: statement.name?.text ?? 'default' });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          found.push({ node: statement, name: declaration.name.getText(sourceFile) });
        }
      }
    }
  }
  return found;
}

function checkFile(path) {
  const problems = [];
  const sourceText = readFileSync(path, 'utf8');
  const sourceFile = ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

  const firstComment = (ts.getLeadingCommentRanges(sourceText, 0) ?? [])[0];
  const header = firstComment ? sourceText.slice(firstComment.pos, firstComment.end) : '';
  const missingHeader = missingLabels(header, HEADER_LABELS);
  if (missingHeader.length > 0) {
    problems.push(`file header missing: ${missingHeader.map((label) => `${label}:`).join(', ')}`);
  }

  for (const { node, name } of exportedFunctions(sourceFile)) {
    const doc = leadingJsDoc(sourceText, node);
    const missingTags = doc === null ? DOC_TAGS : missingLabels(doc, DOC_TAGS);
    if (missingTags.length > 0) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      problems.push(`line ${line}: exported function "${name}" JSDoc missing ${missingTags.map((tag) => `${tag}:`).join(', ')}`);
    }
  }
  return problems;
}

const files = listSourceFiles(SRC);
let failures = 0;
for (const file of files) {
  const problems = checkFile(file);
  const shown = relative(ROOT, file).split(sep).join('/');
  for (const problem of problems) {
    console.error(`${shown}: ${problem}`);
    failures += 1;
  }
}

if (failures > 0) {
  console.error(`\ncheck-headers: ${failures} problem(s) in ${files.length} src file(s).`);
  process.exit(1);
}
console.log(`check-headers: ${files.length} src file(s) OK.`);
