// Regression tests for the "GO everything" batches after P3–P9 (P8-A speed, P5-A printer, auto-backup,
// numbering, D1 cents, D3 average cost, D2 stock history…). Usage: node tests/go.test.mjs [repoPath=..] [--only=ID,ID]
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const repo = argv.find((a) => !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const only = (argv.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const results = []; const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
async function test(id, name, fn) {
  if (only.length && !only.some((o) => id.startsWith(o))) return;
  const before = unhandled.length;
  try { await fn(); if (unhandled.length > before) throw new Error('unhandled: ' + unhandled.slice(before).join(' | ')); results.push([id, name, 'PASS']); }
  catch (e) { results.push([id, name, 'FAIL', String(e && e.message || e).slice(0, 500)]); }
}
function assert(c, msg) { if (!c) throw new Error(msg); }
const iso = (i) => new Date(Date.UTC(2025, 0, 1) + i * 36e5).toISOString();

function grosMagasin(n) {
  const produits = [{ id: 'p1', nom: 'Riz', prixAchat: 50, prixVente: 80, stock: 1e6, seuilAlerte: 5, unite: 'piece' }];
  const clients = [{ id: 'c1', nom: 'Ali', tel: '', solde: 0, soldeInitial: 0, caInitial: 0 }, { id: 'c2', nom: 'Omar', tel: '', solde: 0, soldeInitial: 0, caInitial: 0 }];
  const ventes = []; const caisse = [];
  for (let i = 0; i < n; i++) {
    const v = { id: 'v' + i, date: iso(i), clientId: i % 2 ? 'c1' : 'c2', vendeurId: null, items: [{ produitId: 'p1', nom: 'Riz', qte: 1, prixVente: 80, prixAchat: 50, unite: 'piece' }], total: 80, montantPaye: 80, mode: 'comptant', numero: 'V-' + String(i).padStart(8, '0') };
    ventes.push(v); caisse.push({ id: 'k' + i, date: v.date, type: 'entree', montant: 80, motif: 'Vente', lien: { type: 'vente', id: v.id } });
  }
  return { produits, clients, ventes, caisse, parametres: [{ id: 'parametres', versionDonnees: 5, langue: 'fr' }] };
}

/* ---------------- P8-A ---------------- */
await test('P8-001a', 'boot does not draw the sales history; opening it draws one page', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(500));
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  const rows = () => d.querySelectorAll('#historiqueListCard .list-item').length;
  assert(rows() === 0, 'history drawn at boot: ' + rows() + ' rows');
  G(w, "switchView('historique')");
  assert(rows() === 50, 'first page should be 50 rows, got ' + rows());
  assert(d.querySelector('#historiqueListCard .name').textContent.includes('V-00000499'), 'newest sale not first');
  G(w, 'historiquePlus()');
  assert(rows() === 100, 'show more → 100, got ' + rows());
  r.close();
});
await test('P8-001b', 'operations while history is hidden do not redraw it; it is fresh when reopened', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(60));
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  G(w, "switchView('vente')");
  const p = 'p1';
  await vendre(w, d, 'c1', [{ p, q: 1, pu: 99 }], 'comptant', 99); await tick(150); G(w, "closeModal('modalRecu')");
  assert(d.querySelectorAll('#historiqueListCard .list-item').length === 0, 'hidden history was redrawn');
  G(w, "switchView('historique')");
  assert(d.querySelector('#historiqueListCard .amount').textContent.includes('99'), 'new sale missing from reopened history');
  r.close();
});
await test('P8-001c', 'history search is debounced and finds by client name', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(120));
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  G(w, "switchView('historique')");
  const s = d.getElementById('historiqueSearch'); s.value = 'omar';
  s.dispatchEvent(new w.Event('input', { bubbles: true }));
  await tick(400);
  const names = [...d.querySelectorAll('#historiqueListCard .name')].map((e) => e.textContent);
  assert(names.length === 50 && names.every((n) => n.includes('Omar')), 'search result wrong: ' + names.length);
  r.close();
});
await test('P6-001', 'switching to English leaves no French in the backup panel or seller list', async () => {
  const br = newBrowser(); await seedDB(br.idb, { parametres: [{ id: 'parametres', versionDonnees: 5, langue: 'fr', multiVendeur: true }], vendeurs: [{ id: 's1', nom: 'S', actif: true }] });
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  await G(w, "majParametreLangue('en')"); await tick(100);
  const etat = d.getElementById('etatSauvegarde').textContent;
  const opt = d.querySelector('#venteVendeurSelect option').textContent;
  assert(!/jamais|Dernière/.test(etat), 'backup state still French: ' + etat);
  assert(!/Choisir/.test(opt), 'seller select still French: ' + opt);
  r.close();
});

/* ---------------- P5-A printer ---------------- */
function mockBLE(w, { props = { writeWithoutResponse: true }, maxChunk = 1e9, service = '49535343-fe7d-4ae5-8fa9-9fafd205e455', cancel = false } = {}) {
  const log = { requests: 0, opts: null, writes: [], mode: new Set() };
  const ch = { properties: props,
    writeValueWithoutResponse: async (b) => { log.mode.add('noresp'); if (b.length > maxChunk) throw new Error('GATT write failed'); log.writes.push(...b); },
    writeValueWithResponse: async (b) => { log.mode.add('resp'); log.writes.push(...b); } };
  const device = { gatt: { connected: false, async connect() { this.connected = true; return this; },
    async getPrimaryServices() { return log.opts.optionalServices.includes(service) ? [{ uuid: service, getCharacteristics: async () => [ch] }] : []; } } };
  Object.defineProperty(w.navigator, 'bluetooth', { configurable: true, value: { requestDevice: async (o) => { log.requests++; log.opts = o; if (cancel) { const e = new Error('cancelled'); e.name = 'NotFoundError'; throw e; } return device; } } });
  return log;
}
const ESC_CMDS = (bytes) => bytes; // body check below skips the first command bytes
await test('P5-001a', 'receipt bytes are plain ASCII by default: no U+202F space, no ’ (black squares)', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'Huile d’olive extra très longue désignation', pa: 1000, pv: 12345.5, stock: 10 });
  const C = await newClient(w, d, 'Rachid l’épicier');
  await vendre(w, d, C, [{ p: P, q: 1, pu: 12345.5 }], 'comptant', 12345.5); await tick(150);
  const log = mockBLE(w);
  await G(w, 'imprimerRawBT()'); await tick(50);
  const body = log.writes.slice(2);                       // after ESC @
  const bad = body.filter((b) => b > 0x7E || (b < 0x20 && b !== 0x0A && b !== 0x1D && b !== 0x56 && b !== 0x42 && b !== 0x00));
  assert(log.writes.length > 50, 'nothing printed (' + log.writes.length + ' bytes)');
  assert(bad.length === 0, 'non-ASCII bytes sent: ' + [...new Set(bad)].map((b) => b.toString(16)).join(','));
  const text = String.fromCharCode(...body);
  assert(text.includes("Rachid l'epicier") && text.includes('12 345,5'), 'transliteration wrong: ' + text.slice(0, 200));
  r.close();
});
await test('P5-001b', 'accents option sends ESC t 19 and CP858 bytes (é = 0x82)', async () => {
  const r = await boot(repo); const { w } = r;
  await G(w, "majParametre('ticketEncodage','cp858')");
  const b = [...G(w, "texteVersESCPOS('é à ç €')")];
  assert(b[2] === 0x1B && b[3] === 0x74 && b[4] === 19, 'no ESC t 19: ' + b.slice(0, 6));
  assert(b.includes(0x82) && b.includes(0x85) && b.includes(0x87) && b.includes(0xD5), 'CP858 bytes missing: ' + b.join(','));
  r.close();
});
await test('P5-002', 'common printer services are requested; a write-only characteristic is written with response', async () => {
  const r = await boot(repo); const { w } = r;
  const log = mockBLE(w, { props: { write: true }, service: '0000ff00-0000-1000-8000-00805f9b34fb' });
  G(w, "window._dernierRecu='Bonjour'"); const ok = await G(w, "imprimerRawBT()");
  assert(log.writes.length > 7, 'print failed');
  assert(log.mode.has('resp') && !log.mode.has('noresp'), 'wrong write mode: ' + [...log.mode]);
  r.close();
});
await test('P5-003', 'a rejected large chunk falls back to 20-byte chunks', async () => {
  const r = await boot(repo); const { w } = r;
  const log = mockBLE(w, { maxChunk: 20 });
  G(w, "window._dernierRecu='x'.repeat(300)"); await G(w, "imprimerRawBT()"); const ok = true;
  assert(ok === true && log.writes.filter((b) => b === 0x78).length === 300, 'not all bytes printed: ' + log.writes.length);
  r.close();
});
await test('P5-004', 'the printer is remembered; cancelling the picker does not jump to RawBT', async () => {
  const r = await boot(repo); const { w } = r;
  const log = mockBLE(w);
  G(w, "window._dernierRecu='a'"); await G(w, "imprimerRawBT()"); await G(w, "imprimerRawBT()");
  assert(log.requests === 1, 'picker opened ' + log.requests + ' times');
  r.close();
  const r2 = await boot(repo); const w2 = r2.w;
  mockBLE(w2, { cancel: true });
  const href = w2.location.href;
  G(w2, "window._dernierRecu='a'"); await G(w2, "imprimerRawBT()"); await tick(30);
  assert(w2.location.href === href, 'navigated after cancel');
  assert(/annul/i.test(r2.d.getElementById('toast').textContent), 'no cancel message: ' + r2.d.getElementById('toast').textContent);
  r2.close();
});
await test('P5-005', 'receipt fits 32 columns, shows the shop header and right-aligns amounts', async () => {
  const r = await boot(repo); const { w, d } = r;
  await G(w, "majParametre('boutiqueNom','Épicerie El Baraka')"); await G(w, "majParametre('boutiqueTel','0555 12 34 56')");
  const P = await newProduit(w, d, { nom: 'Lessive concentrée pour machine à laver 5 kg parfum lavande', pa: 100, pv: 1250, stock: 10 });
  const C = await newClient(w, d, 'Samir');
  await vendre(w, d, C, [{ p: P, q: 2, pu: 1250 }], 'comptant', 2500); await tick(150);
  const lines = d.getElementById('recuTexte').textContent.split('\n').filter((l) => l.length);
  const long = lines.filter((l) => l.length > 32);
  assert(!long.length, 'lines wider than 32: ' + JSON.stringify(long));
  assert(lines[0].includes('Épicerie El Baraka') && lines.some((l) => l.includes('0555 12 34 56')), 'no shop header: ' + lines.slice(0, 3));
  const tot = lines.find((l) => l.startsWith('TOTAL'));
  if (!tot) throw new Error(JSON.stringify(lines));
  assert(tot && tot.length === 32 && /2\D?500/.test(tot.slice(-10)), 'total not right-aligned: ' + JSON.stringify(tot));
  r.close();
});

for (const r of results) console.log(r.join(' | '));
const failed = results.filter((r) => r[2] !== 'PASS').length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
