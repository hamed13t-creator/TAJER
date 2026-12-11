// P3–P9 audit probes in real Chromium (Playwright). Measures, does not fix.
// Usage: NODE_PATH=$(npm root -g) node tests/p3-9.audit.mjs [repo=..] [--ventes=60000] [--cpu=4]
//  X  : stored-XSS sweep — a VALID backup (passes the import validator) with payloads in every
//       free-text field, imported through the real file input, then every screen/modal is opened.
//  P  : performance with a realistic multi-year shop (seeded straight into IndexedDB), CPU throttled.
//  M  : mobile layout 360×740 — horizontal overflow, tap targets < 40 px, text < 12 px.
//  I  : i18n — French text left visible after switching to English.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = await import('playwright')); }

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const repo = path.resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const NV = Number(args.ventes || 60000), CPU = Number(args.cpu || 4);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.join(repo, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(repo) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://localhost:${server.address().port}/index.html`;
const out = [];
const log = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };

/* ---------- data generator (shape copied from records the app itself writes) ---------- */
let seq = 0; const id = (p) => `${p}${(++seq).toString(36)}x${Math.random().toString(36).slice(2, 10)}`;
function gen({ np, nc, nf, nv, na, txt = (s) => s }) {
  const t0 = Date.now() - 3 * 365 * 864e5;
  const produits = Array.from({ length: np }, (_, i) => ({ id: id('p'), nom: txt('P' + i), prixAchat: 50 + (i % 90), prixVente: 80 + (i % 120), stock: 500, seuilAlerte: 5, unite: i % 7 ? 'piece' : txt('sachet') }));
  const clients = Array.from({ length: nc }, (_, i) => ({ id: id('c'), nom: txt('C' + i), tel: txt('0555' + i), solde: 0, soldeInitial: 0, caInitial: 0 }));
  const fournisseurs = Array.from({ length: nf }, (_, i) => ({ id: id('f'), nom: txt('F' + i), tel: txt('0666' + i), solde: 0, soldeInitial: 0, caInitial: 0 }));
  const ventes = [], caisse = [], achats = [], retoursVente = [];
  for (let i = 0; i < nv; i++) {
    const items = [0, 1, 2].map((k) => { const p = produits[(i * 7 + k * 13) % np]; return { produitId: p.id, nom: p.nom, qte: 1 + (k % 3), prixVente: p.prixVente, prixAchat: p.prixAchat, unite: p.unite, horsStock: false }; });
    const total = items.reduce((s, l) => s + l.qte * l.prixVente, 0);
    const credit = i % 4 === 0; const c = credit || i % 2 ? clients[i % nc] : null;
    const date = new Date(t0 + (i / nv) * 3 * 365 * 864e5).toISOString();
    const v = { id: id('v'), date, clientId: c ? c.id : null, vendeurId: null, items, total, montantPaye: credit ? 0 : total, mode: credit ? 'credit' : txt('especes'), numero: 'V-' + String(i).padStart(8, '0') };
    ventes.push(v);
    if (credit) c.solde += total;
    else caisse.push({ id: id('k'), date, type: 'entree', montant: total, motif: txt('Vente ' + v.numero), categorie: txt('vente'), lien: { type: 'vente', id: v.id } });
  }
  for (let i = 0; i < na; i++) {
    const p = produits[i % np]; const total = 20 * p.prixAchat; const f = fournisseurs[i % nf];
    const date = new Date(t0 + (i / na) * 3 * 365 * 864e5).toISOString();
    achats.push({ id: id('a'), date, fournisseurId: f.id, items: [{ produitId: p.id, nom: p.nom, qte: 20, prixAchat: p.prixAchat, unite: p.unite }], total, montantPaye: total, numero: 'A-' + String(i).padStart(8, '0') });
    caisse.push({ id: id('k'), date, type: 'sortie', montant: total, motif: txt('Achat'), categorie: txt('achat'), lien: { type: 'achat', id: achats[i].id } });
  }
  if (nv) { const v = ventes[1]; retoursVente.push({ id: id('r'), date: v.date, venteId: v.id, clientId: v.clientId, items: [{ produitId: v.items[0].produitId, nom: v.items[0].nom, qte: 1, prixVente: v.items[0].prixVente }], montant: v.items[0].prixVente }); v.items[0].qteRetournee = 1; }
  return { produits, clients, fournisseurs, ventes, achats, caisse, retoursVente, retoursAchat: [], vendeurs: [{ id: id('s'), nom: txt('S1'), actif: true }],
    parametres: { id: 'parametres', vibration: false, multiVendeur: true, theme: 'clair', devise: 'DA', seuilDefaut: 5, langue: 'fr', versionDonnees: 5 } };
}

const browser = await chromium.launch();
const errs = [];
async function page(ctxOpts = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block', ...ctxOpts });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  p.on('dialog', (d) => d.accept());
  return { ctx, p };
}
const ready = (p, timeout = 180000) => p.waitForFunction(() => {
  const l = document.getElementById('loadingOverlay'); return l && l.style.opacity === '0';
}, null, { timeout });

/* ---------------- X: stored XSS through a valid backup ---------------- */
{
  const PAY = `"><img src=x onerror="__pwn++">'-__pwn++-'</textarea><svg onload=__pwn++>`;
  const data = gen({ np: 4, nc: 3, nf: 2, nv: 6, na: 2, txt: (s) => s + PAY });
  data.caisse.push({ id: id('k'), date: new Date().toISOString(), type: 'sortie', montant: 5, motif: PAY, categorie: PAY, lien: { type: PAY, id: null } });
  data.parametres.devise = '<b>DA</b>';
  const f = '/tmp/tajer-xss.json'; fs.writeFileSync(f, JSON.stringify(data));
  const { ctx, p } = await page();
  await p.addInitScript(() => { window.__pwn = 0; });
  await p.goto(url); await ready(p);
  await p.setInputFiles('#importFile', f);
  await p.waitForFunction(() => VENTES.length > 0, null, { timeout: 10000 });
  const stats = await p.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const done = [];
    const tryit = async (n, fn) => { try { await fn(); done.push(n); } catch (e) { done.push(n + '!' + e.message.slice(0, 40)); } await wait(30); };
    for (const v of ['vente', 'clients', 'achats', 'historique', 'bilan']) await tryit('view:' + v, () => switchView(v));
    for (const tab of ['ventes', 'achats']) await tryit('hist:' + tab, () => { switchHistTab(tab); renderHistorique(); });
    await tryit('caisse', () => { switchView('bilan'); toggleHistoriqueCaisse(); });
    for (const c of CLIENTS) await tryit('client', () => openClientDetail(c.id));
    for (const f of FOURNISSEURS) await tryit('fourn', () => openFournisseurDetail(f.id));
    for (const v of VENTES) { await tryit('vente', () => openVenteDetail(v.id)); await tryit('recu', () => afficherRecuVente(v)); }
    for (const a of ACHATS) await tryit('achat', () => openAchatDetail(a.id));
    for (const m of CAISSE) await tryit('mvt', () => openMouvementDetail(m.id));
    for (const pr of PRODUITS) await tryit('produit', () => openProduitModal(pr.id));
    await tryit('vendeurs', () => ouvrirGestionVendeurs());
    await tryit('integrite', () => ouvrirRapportIntegrite());
    await tryit('params', () => openParametres());
    const s = document.getElementById('rechercheGlobale'); s.value = 'P1'; s.dispatchEvent(new Event('input', { bubbles: true })); await wait(400);
    s.value = 'C1'; s.dispatchEvent(new Event('input', { bubbles: true })); await wait(400);
    await tryit('vente-panier', () => { ouvrirModalVente(); choisirClientVente(CLIENTS[0].id); });
    document.querySelectorAll('[onclick*="afficherJourDetail"]').forEach((e) => e.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await wait(300);
    return { escaped: document.body.innerHTML.split('&lt;img src=x').length - 1, pwn: window.__pwn, imgs: document.querySelectorAll('img[src="x"],svg[onload]').length, done: done.filter((x) => x.includes('!')) };
  });
  log(`X  stored-XSS sweep: payloads shown as text=${stats.escaped} executions=${stats.pwn} injected-elements=${stats.imgs} failedOpeners=${JSON.stringify(stats.done.slice(0, 5))}`);
  await ctx.close();
}

/* ---------------- P: performance ---------------- */
{
  const data = gen({ np: 1500, nc: 800, nf: 60, nv: NV, na: Math.round(NV / 15) });
  const counts = Object.fromEntries(Object.entries(data).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  log(`P  dataset ${JSON.stringify(counts)} · backup JSON ${(JSON.stringify(data).length / 1e6).toFixed(1)} MB · CPU ×${CPU}`);
  const { ctx, p } = await page();
  await p.goto(url); await ready(p);
  // seed straight into IndexedDB (same stores the app reads), then reload = a shop with years of history
  await p.evaluate(async (data) => {
    await new Promise((res, rej) => { const tx = db.transaction(Object.keys(data).filter((k) => k !== 'parametres').concat('parametres'), 'readwrite');
      for (const [k, v] of Object.entries(data)) { if (k === 'parametres') tx.objectStore('parametres').put(v); else for (const o of v) tx.objectStore(k).put(o); }
      tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  }, data);
  const cdp = await ctx.newCDPSession(p);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
  const t0 = Date.now(); await p.reload(); await ready(p, 600000); const boot = Date.now() - t0;
  const heap = await p.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : -1);
  log(`P  cold boot to usable: ${boot} ms · JS heap ${heap} MB`);
  const timings = await p.evaluate(async () => {
    const r = {}; const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const time = async (n, fn) => { const a = performance.now(); try { await fn(); } catch (e) { r[n] = 'ERR ' + e.message.slice(0, 60); return; } await new Promise(requestAnimationFrame); r[n] = Math.round(performance.now() - a); await wait(50); };
    await time('switch historique (render all)', () => switchView('historique'));
    r['historique DOM nodes'] = document.getElementById('historiqueListCard').querySelectorAll('*').length;
    await time('switch clients', () => switchView('clients'));
    const big = CLIENTS.slice().sort((a, b) => b.solde - a.solde)[0];
    await time('client detail (biggest)', () => openClientDetail(big.id)); closeModal('modalClientDetail');
    await time('switch bilan', () => switchView('bilan'));
    await time('renderBilan', () => renderBilan());
    await time('renderVentesChart', () => renderVentesChart());
    await time('verifierIntegrite', () => verifierIntegrite());
    const s = document.getElementById('rechercheGlobale');
    await time('global search keystroke', () => { s.value = 'C12'; rechercheGlobaleInput(); });
    const h = document.getElementById('historiqueSearch');
    await time('history search keystroke', () => { switchView('historique'); h.value = 'c3'; renderHistorique(); });
    h.value = ''; switchView('vente');
    // one real sale through the UI handlers (cash, 1 line)
    await time('validate one sale (end to end)', async () => {
      ouvrirModalVente(); choisirClientVente(CLIENTS[0].id); setVenteTypeProduit('stock');
      const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
      set('venteProduitSelect', PRODUITS[0].id); set('venteQte', 1); set('ventePU', 100); ajouterLigneVente(); setModePaiement('comptant'); set('venteVendeurSelect', VENDEURS[0].id); set('venteMontantPaye', 100); majStatutPaiementVente();
      const n = VENTES.length; await validerVente(); if (VENTES.length !== n + 1) throw new Error('sale not saved: ' + document.getElementById('toast').textContent + ' panier=' + panierVente.length);
    });
    await time('export backup (JSON build)', () => JSON.stringify(donneesExport()).length);
    // where does boot go? (same calls init() makes)
    for (const st of ['ventes', 'caisse', 'achats', 'produits', 'clients']) await time('boot: getAll ' + st, () => getAll(st));
    await time('boot: migrerDonnees', () => migrerDonnees());
    for (const f of ['applyTranslations', 'remplirSelectProduits', 'renderBilan', 'renderVentesChart', 'renderHomeWidgets']) await time('boot: ' + f, () => window[f]());
    return r;
  });
  for (const [k, v] of Object.entries(timings)) log(`P  ${k}: ${v}${typeof v === 'number' && !k.includes('nodes') ? ' ms' : ''}`);
  await ctx.close();
}

/* ---------------- M + I: mobile layout and English leftovers ---------------- */
{
  const data = gen({ np: 30, nc: 20, nf: 5, nv: 200, na: 10 });
  const { ctx, p } = await page({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
  await p.goto(url); await ready(p);
  await p.evaluate(async (data) => { await new Promise((res) => { const tx = db.transaction(Object.keys(data), 'readwrite'); for (const [k, v] of Object.entries(data)) { if (k === 'parametres') tx.objectStore(k).put(v); else for (const o of v) tx.objectStore(k).put(o); } tx.oncomplete = res; }); }, data);
  await p.reload(); await ready(p);
  const fr = JSON.parse(fs.readFileSync(path.join(repo, 'i18n/fr.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(repo, 'i18n/en.json'), 'utf8'));
  const frOnly = Object.entries(fr).filter(([k, v]) => typeof v === 'string' && v.length > 3 && en[k] !== v).map(([, v]) => v.replace(/<[^>]+>/g, '').trim()).filter((v) => v.length > 3);
  const res = await p.evaluate(async (frOnly) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const scan = () => {
      const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const overflow = document.documentElement.scrollWidth > innerWidth + 1;
      const small = [...document.querySelectorAll('button,[role=button],a,input,select')].filter((e) => vis(e) && !e.closest('.modal:not(.show)')).filter((e) => { const r = e.getBoundingClientRect(); return r.height < 40 || r.width < 40; });
      const tiny = [...document.querySelectorAll('body *')].filter((e) => e.childNodes.length && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && vis(e) && parseFloat(getComputedStyle(e).fontSize) < 12);
      return { overflow, small: small.length, smallEx: small.slice(0, 3).map((e) => (e.id || e.className || e.tagName) + ':' + Math.round(e.getBoundingClientRect().height)), tiny: tiny.length, tinyEx: tiny.slice(0, 3).map((e) => e.textContent.trim().slice(0, 20) + '@' + getComputedStyle(e).fontSize) };
    };
    const m = {};
    for (const v of ['vente', 'clients', 'achats', 'historique', 'bilan']) { switchView(v); await wait(150); m[v] = scan(); }
    ouvrirModalVente(); await wait(200); m['modal vente'] = scan(); closeModal('modalNouvelleVente');
    // English leftovers
    const sel = document.getElementById('paramLangue');
    if (sel) { sel.value = 'en'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    await wait(600);
    const left = new Set();
    for (const v of ['vente', 'clients', 'achats', 'historique', 'bilan']) {
      switchView(v); await wait(150);
      const txt = document.body.innerText;
      for (const f of frOnly) if (txt.includes(f)) left.add(f);
      for (const w of ['Aujourd', 'Vente', 'Achat', 'Caisse', 'Clients', 'Fournisseur', 'Payé', 'Reste', 'Crédit', 'Espèces', 'Pièce']) if (new RegExp('\\b' + w).test(txt) && !left.has(w)) left.add('~' + w);
    }
    return { m, lang: document.documentElement.lang, left: [...left].slice(0, 25) };
  }, frOnly);
  await p.reload(); await ready(p);
  const left2 = await p.evaluate(async (frOnly) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const left = new Set();
    for (const v of ['vente', 'clients', 'achats', 'historique', 'bilan']) { switchView(v); await wait(150); const txt = document.body.innerText; for (const f of frOnly) if (txt.includes(f)) left.add(f); }
    ouvrirModalVente(); await wait(150); for (const f of frOnly) if (document.body.innerText.includes(f)) left.add(f);
    return [...left];
  }, frOnly);
  for (const [k, v] of Object.entries(res.m)) log(`M  ${k}: overflowX=${v.overflow} targets<40px=${v.small} ${JSON.stringify(v.smallEx)} text<12px=${v.tiny} ${JSON.stringify(v.tinyEx)}`);
  log(`I  after switching to English (lang=${res.lang}) French still visible: ${JSON.stringify(res.left)}`);
  log(`I  after reload in English, French still visible: ${JSON.stringify(left2)}`);
  await p.screenshot({ path: '/tmp/tajer-360-en.png' });
  await ctx.close();
}
log(`page errors: ${errs.length} ${JSON.stringify(errs.slice(0, 5))}`);
fs.writeFileSync('/tmp/p3-9-results.txt', out.join('\n') + '\n');
await browser.close(); server.close();
