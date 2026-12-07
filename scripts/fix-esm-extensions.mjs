#!/usr/bin/env node
/**
 * Post-build pass: TypeScript (moduleResolution: bundler) emits extensionless
 * relative specifiers (`from './foo'`), which Node's ESM resolver rejects at
 * runtime. Rewrite every relative import/export specifier in the emitted
 * dist files to carry an explicit `.js` extension:
 *   - './foo'  ->  './foo.js'   (in .js AND .d.ts)
 * TypeScript resolves `from './foo.js'` inside a .d.ts to the sibling
 * `./foo.d.ts`, so `.js` is the correct specifier in both file kinds.
 * Bare (package) specifiers and already-extensioned ones are left untouched.
 * All emitted dist trees are flat with sibling-only relative imports (verified
 * at build time), so no directory -> /index.js rewriting is needed.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const roots = process.argv.slice(2);
if (roots.length === 0) {
  console.error('usage: fix-esm-extensions.mjs <dist-dir> [<dist-dir>...]');
  process.exit(1);
}

function rewrite(file) {
  const src = readFileSync(file, 'utf8');
  const syntax = ts.createSourceFile(file, src, ts.ScriptTarget.Latest);
  const insertions = [];

  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      specifier = node.arguments[0];
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      specifier = node.argument.literal;
    }
    if (
      specifier &&
      (ts.isStringLiteral(specifier) ||
        ts.isNoSubstitutionTemplateLiteral(specifier)) &&
      (specifier.text.startsWith('./') || specifier.text.startsWith('../')) &&
      !/\.(js|mjs|cjs|json|d\.ts|css|wasm)$/.test(specifier.text)
    ) {
      insertions.push(specifier.end - 1);
    }
    ts.forEachChild(node, visit);
  }

  visit(syntax);
  if (insertions.length === 0) return;
  let previous = 0;
  let out = '';
  for (const at of insertions) {
    out += src.slice(previous, at) + '.js';
    previous = at;
  }
  writeFileSync(file, out + src.slice(previous));
}

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (p.endsWith('.js') || p.endsWith('.d.ts')) rewrite(p);
  }
}

for (const root of roots) walk(root);
