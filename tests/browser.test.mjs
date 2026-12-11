// Real-browser checks (Chromium via Playwright): boot, real XSS execution, two-tab lock, offline reload.
// Usage: node tests/browser.test.mjs [repoPath=..]   (needs `playwright` resolvable; Chromium installed)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = await import('playwright')); }

const repo = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(repo) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://localhost:${server.address().port}/index.html`;
const results = [];
const check = (id, name, ok, info = '') => results.push([id, name, ok ? 'PASS' : 'FAIL', info]);

const browser = await chromium.launch();
const ctx = await browser.newContext();
const errs = [];
const open = async () => {
  const p = await ctx.newPage(); p.on('pageerror', (e) => errs.push(String(e)));
  p.on('dialog', (d) => d.accept());
  await p.goto(url);
  return p;
};
const ready = (p) => p.waitForFunction(() => {
  const l = document.getElementById('loadingOverlay');
  const o = document.getElementById('ongletInactif');
  return (l && l.style.opacity === '0') || (o && o.classList.contains('show'));
}, null, { timeout: 15000 });

const A = await open(); await ready(A);
check('B1', 'app boots to the home screen without page errors', await A.evaluate(() => document.getElementById('loadingOverlay').style.opacity === '0') && !errs.length, errs.join(' | '));

// B2: real execution of a stored payload (unit "Autre…" + currency) under the shipped CSP
await A.evaluate(async () => {
  openProduitModal();
  document.getElementById('pNom').value = 'Test';
  document.getElementById('pUnite').value = 'autre';
  document.getElementById('pUniteAutre').value = '<img src=x onerror="window.__pwn=(window.__pwn||0)+1">';
  await enregistrerProduit();
  await majParametre('devise', '<img src=x onerror="window.__pwn=(window.__pwn||0)+1">');
  switchView('achats'); switchAchatsTab('stock');
});
await A.waitForTimeout(800);
const pwn = await A.evaluate(() => window.__pwn || 0);
check('B2', 'P0-003 stored payload does not execute in a real browser', pwn === 0, 'executions=' + pwn);

// B3: second tab is blocked; "Use here" moves the writer
const Bp = await open(); await ready(Bp);
const bBlocked = await Bp.evaluate(() => { const o = document.getElementById('ongletInactif'); return !!o && o.classList.contains('show'); });
check('B3', 'P0-002 second tab is blocked by the real Web Locks API', bBlocked);
if (bBlocked) {
  await Bp.click('#btnUtiliserIci');
  await Bp.waitForFunction(() => document.getElementById('loadingOverlay').style.opacity === '0' && !document.getElementById('ongletInactif').classList.contains('show'), null, { timeout: 15000 }).catch(() => {});
  const aPaused = await A.evaluate(() => document.getElementById('ongletInactif').classList.contains('show'));
  const bActive = await Bp.evaluate(() => !document.getElementById('ongletInactif').classList.contains('show') && PRODUITS.length === 1);
  check('B4', 'P0-002 takeover: old tab paused, new tab active with fresh data', aPaused && bActive, `aPaused=${aPaused} bActive=${bActive}`);
  const write = await A.evaluate(async () => { try { await put('vendeurs', { id: 'zz', nom: 'x', actif: true }); return 'written'; } catch (e) { return 'refused'; } });
  check('B5', 'P0-002 paused tab cannot write', write === 'refused', write);
}

// B6: offline cold start still works with the bumped service worker
await Bp.evaluate(() => navigator.serviceWorker.ready.then(() => true));
await Bp.waitForTimeout(500);
await A.close();
await ctx.setOffline(true);
await Bp.reload();
await ready(Bp).catch(() => {});
const offlineOk = await Bp.evaluate(() => document.getElementById('loadingOverlay').style.opacity === '0' && typeof PRODUITS !== 'undefined');
const swv = await Bp.evaluate(async () => (await caches.keys()).join(','));
check('B6', 'offline reload boots from the service-worker cache', offlineOk, swv);
await ctx.setOffline(false);

// B7 (P1-007): a newer build opens the database with a higher version → the active tab stops writing and asks to reload
{
  const other = await ctx.newPage();
  await other.goto(url.replace('index.html', 'manifest.json'));
  const upgraded = await other.evaluate(() => new Promise((res) => { const q = indexedDB.open('mesventes_db', 4); q.onsuccess = (e) => { e.target.result.close(); res('ok'); }; q.onerror = () => res('error ' + q.error); q.onblocked = () => res('blocked'); }));
  await Bp.waitForTimeout(300);
  const st = await Bp.evaluate(() => ({ overlay: document.getElementById('ongletInactif').classList.contains('show'), reload: document.getElementById('btnRecharger').style.display !== 'none', titre: document.getElementById('ongletInactifTitre').textContent, ecriture: ecritureAutorisee }));
  check('B7', 'P1-007 newer DB version: active tab blocked with Reload, writes off', upgraded === 'ok' && st.overlay && st.reload && st.ecriture === false, `${upgraded} · ${st.titre}`);
  // B8 (P1-002): this build cannot open the newer database → error screen, not a silent empty app
  await Bp.reload(); await ready(Bp).catch(() => {});
  const st2 = await Bp.evaluate(() => ({ overlay: document.getElementById('ongletInactif').classList.contains('show'), titre: document.getElementById('ongletInactifTitre').textContent, exp: document.getElementById('btnExporterLisible').style.display !== 'none' }));
  check('B8', 'P1-002 unreadable database at boot: blocking error screen with export', st2.overlay && st2.exp, st2.titre);
}

await browser.close(); server.close();
let failed = 0;
for (const [id, n, st, info] of results) { if (st !== 'PASS') failed++; console.log(`${st}  ${id}  ${n}${info ? '  [' + info + ']' : ''}`); }
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
