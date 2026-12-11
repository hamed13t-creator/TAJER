// TAJER baseline static checks. Usage: node tests/check.mjs <path-to-repo>
// Needs: npm i acorn
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';

const repo = process.argv[2] || '.';
const html = fs.readFileSync(path.join(repo, 'index.html'), 'utf8');
const lines = html.split('\n');
const out = { pass: [], fail: [], info: {} };
const ok = (c, msg) => (c ? out.pass : out.fail).push(msg);

// 1. Extract inline <script> and syntax-check
const m = html.match(/<script>([\s\S]*?)<\/script>/);
const jsStartLine = html.slice(0, m.index).split('\n').length; // line of <script>
const js = m[1];
let ast;
try { ast = acorn.parse(js, { ecmaVersion: 'latest', locations: true }); ok(true, 'JS syntax OK'); }
catch (e) { ok(false, 'JS syntax: ' + e.message); }
for (const f of ['service-worker.js']) {
  try { acorn.parse(fs.readFileSync(path.join(repo, f), 'utf8'), { ecmaVersion: 'latest' }); ok(true, f + ' syntax OK'); }
  catch (e) { ok(false, f + ': ' + e.message); }
}
for (const f of ['manifest.json', 'i18n/fr.json', 'i18n/en.json']) {
  try { JSON.parse(fs.readFileSync(path.join(repo, f), 'utf8')); ok(true, f + ' JSON OK'); }
  catch (e) { ok(false, f + ': ' + e.message); }
}

// 2. Function inventory (top-level + nested named/arrow assigned to const)
const fns = [];
(function walk(node, depth) {
  if (!node || typeof node.type !== 'string') return;
  const L = (n) => n.loc.start.line + jsStartLine - 1;
  const E = (n) => n.loc.end.line + jsStartLine - 1;
  if (node.type === 'FunctionDeclaration') fns.push({ name: node.id.name, start: L(node), end: E(node), depth });
  if (node.type === 'VariableDeclarator' && node.init && /Function/.test(node.init.type))
    fns.push({ name: node.id.name, start: L(node), end: E(node), depth });
  if (node.type === 'Property' && node.value && /Function/.test(node.value.type) && node.key)
    fns.push({ name: (node.key.name || node.key.value) + ' (method)', start: L(node), end: E(node), depth });
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => walk(c, depth + (node.type.includes('Function') ? 1 : 0)));
    else if (v && typeof v.type === 'string' && k !== 'loc') walk(v, depth + (node.type.includes('Function') ? 1 : 0));
  }
})(ast, 0);
out.info.functions = fns.length;
const declared = new Set(fns.map((f) => f.name));
// globals declared via let/const at top level
const topNames = new Set();
for (const st of ast.body) {
  if (st.type === 'FunctionDeclaration') topNames.add(st.id.name);
  if (st.type === 'VariableDeclaration') st.declarations.forEach((d) => d.id.name ? topNames.add(d.id.name) : d.id.elements && d.id.elements.forEach(e => e && topNames.add(e.name)));
}

// 3. Duplicate IDs in static HTML
const ids = [...html.matchAll(/\sid="([^"$]+)"/g)].map((x) => x[1]);
const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
ok(dup.length === 0, 'Duplicate static ids: ' + (dup.join(',') || 'none'));

// 4. getElementById targets resolve (static literal ids only)
const gets = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((x) => x[1]);
const idSet = new Set(ids);
const dynamicPrefixes = ['vdEditLigne_', 'vdEditQte_', 'vdEditPU_', 'vdEditSave_', 'adEditLigne_', 'adEditQte_', 'adEditPU_', 'adEditSave_', 'vdQte_', 'adQte_', 'swUpdate', 'view-', 'periode'];
const missingIds = [...new Set(gets)].filter((g) => !idSet.has(g) && !dynamicPrefixes.some((p) => g === p || g.startsWith(p)));
ok(missingIds.length === 0, 'getElementById unresolved: ' + (missingIds.join(',') || 'none'));
out.info.getElementByIdLiterals = new Set(gets).size;

// 5. Inline handlers resolve to top-level functions (static HTML + JS template strings)
const handlerRe = /on(click|change|input|focus|blur|mousedown)="([^"]+)"/g;
const called = new Set();
for (const src of [html]) for (const h of src.matchAll(handlerRe)) for (const c of h[2].matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) called.add(c[1]);
const builtins = new Set(['setTimeout', 'parseFloat', 'if', 'click', 'stopPropagation', 'getElementById', 'majParametre']);
const unresolved = [...called].filter((c) => !topNames.has(c) && !builtins.has(c) && !['document', 'event'].includes(c));
ok(unresolved.length === 0, 'Inline handler functions unresolved: ' + (unresolved.join(',') || 'none'));
out.info.inlineHandlerFns = called.size;

// 6. HTML tag balance (non-void elements, static markup outside <script>/<style>)
const markup = html.replace(/<script>[\s\S]*?<\/script>/, '').replace(/<style>[\s\S]*?<\/style>/, '').replace(/<!--[\s\S]*?-->/g, '');
const VOID = new Set(['meta', 'link', 'input', 'br', 'img', 'hr', 'stop', 'circle', 'polygon', 'path', 'rect', '!doctype']);
const stack = []; const bal = [];
for (const t of markup.matchAll(/<\/?([a-zA-Z!][\w-]*)([^>]*)>/g)) {
  const name = t[1].toLowerCase(); const closing = t[0][1] === '/'; const selfc = /\/\s*$/.test(t[2]);
  if (VOID.has(name) || selfc) continue;
  if (!closing) stack.push(name); else { const top = stack.pop(); if (top !== name) bal.push(`expected </${top}> got </${name}>`); }
}
ok(bal.length === 0 && stack.length === 0, 'HTML tag balance: ' + (bal.concat(stack.map((s) => 'unclosed ' + s)).slice(0, 5).join('; ') || 'OK'));

// 7. i18n parity + key usage
const fr = JSON.parse(fs.readFileSync(path.join(repo, 'i18n/fr.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(repo, 'i18n/en.json'), 'utf8'));
const frK = Object.keys(fr), enK = Object.keys(en);
const onlyFr = frK.filter((k) => !(k in en)), onlyEn = enK.filter((k) => !(k in fr));
ok(!onlyFr.length && !onlyEn.length, `FR/EN parity (fr=${frK.length}, en=${enK.length}) onlyFr=[${onlyFr}] onlyEn=[${onlyEn}]`);
const emptyVals = frK.filter((k) => !fr[k]).concat(enK.filter((k) => !en[k]).map((k) => 'en:' + k));
ok(!emptyVals.length, 'Empty i18n values: ' + (emptyVals.join(',') || 'none'));
const used = new Set();
for (const x of html.matchAll(/data-i18n(?:-ph)?="([^"]+)"/g)) used.add(x[1]);
for (const x of js.matchAll(/\bt\('([^']+)'\)/g)) used.add(x[1]);
// keys referenced indirectly via DOC config / maps
for (const x of js.matchAll(/(?:err|errStock|errRetourStock|motif\w*|confirm\w*):'([a-z_0-9]+)'/g)) used.add(x[1]);
for (const x of js.matchAll(/'(mvt_motif_[a-z_]+)'/g)) used.add(x[1]);
for (const x of js.matchAll(/\{err:'([a-z_0-9]+)'/g)) used.add(x[1]);
for (const x of js.matchAll(/suite:'([a-z_0-9]+)'/g)) used.add(x[1]);
for (const u of ['piece', 'kg', 'g', 'litre', 'ml', 'carton', 'sac', 'boite']) used.add('unite_' + u);
for (const c of ['S1', 'N1', 'R2', 'R3', 'D1', 'D2', 'D3', 'D4', 'D5', 'T1', 'T2', 'T3', 'C1', 'X1']) used.add('integrite_' + c);
// any quoted literal in the JS that is exactly an i18n key counts as used (keys passed through variables)
for (const x of js.matchAll(/'([a-z][a-z0-9_]+)'/g)) if (x[1] in JSON.parse(fs.readFileSync(path.join(repo, 'i18n/fr.json'), 'utf8'))) used.add(x[1]);
const missingKeys = [...used].filter((k) => !(k in fr) || !(k in en));
ok(!missingKeys.length, 'Used keys missing from FR or EN: ' + (missingKeys.join(',') || 'none'));
const unused = frK.filter((k) => !used.has(k));
out.info.i18nKeys = frK.length; out.info.i18nUsed = used.size; out.info.i18nUnused = unused;

// 8. SW precache files exist
const sw = fs.readFileSync(path.join(repo, 'service-worker.js'), 'utf8');
const swFiles = [...sw.matchAll(/'\.\/([^']+)'/g)].map((x) => x[1]);
const missingFiles = swFiles.filter((f) => !fs.existsSync(path.join(repo, f)));
ok(!missingFiles.length, 'SW precache files exist: ' + (missingFiles.join(',') || 'all'));
out.info.swVersion = (sw.match(/VERSION = '([^']+)'/) || [])[1];
const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'manifest.json'), 'utf8'));
const mIcons = [...manifest.icons, ...manifest.shortcuts.flatMap((s) => s.icons)].map((i) => i.src);
const missingIcons = mIcons.filter((f) => !fs.existsSync(path.join(repo, f)));
ok(!missingIcons.length, 'Manifest icons exist: ' + (missingIcons.join(',') || 'all'));
const notPrecached = [...new Set(mIcons)].filter((f) => !swFiles.includes(f));
ok(!notPrecached.length, 'Manifest icons precached: ' + (notPrecached.join(',') || 'all'));

out.info.lines = lines.length; out.info.jsLines = js.split('\n').length;
if (process.argv.includes('--inventory')) { console.log(JSON.stringify(fns)); process.exit(0); }
console.log(JSON.stringify(out, null, 1));
process.exit(out.fail.length ? 1 : 0);
