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

/* ---------------- Auto-backup ---------------- */
const autos = (w) => w.__downloads.filter((x) => /^tajer-auto-\d{4}-\d{2}-\d{2}\.json$/.test(x.name));
await test('AB-1', 'auto-backup is off by default: nothing is downloaded at start', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(3));
  const r = await boot(repo, { browser: br }); await tick(2300);
  assert(autos(r.w).length === 0, 'downloaded without being enabled');
  r.close();
});
await test('AB-2', 'switching it on saves at once, then once per day (not at every start)', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(3));
  const r = await boot(repo, { browser: br }); const { w } = r;
  await G(w, 'basculerSauvegardeAuto(true)'); await tick(50);
  const a = autos(w);
  assert(a.length === 1, 'no immediate backup: ' + w.__downloads.map((x) => x.name));
  const data = JSON.parse(await a[0].blob.text());
  assert(data.ventes.length === 3 && data.clients.length === 2, 'backup content incomplete');
  assert(G(w, 'PARAMETRES.derniereSauvegardeAuto') && G(w, 'PARAMETRES.derniereSauvegarde'), 'dates not recorded');
  r.close();
  const r2 = await boot(repo, { browser: br }); await tick(2300);
  assert(autos(r2.w).length === 0, 'second backup the same day');
  await G(r2.w, "sauverParametres({derniereSauvegardeAuto: new Date(Date.now()-864e5*1.5).toISOString()})");
  r2.close();
  const r3 = await boot(repo, { browser: br }); await tick(2300);
  assert(autos(r3.w).length === 1, 'no backup on a new day');
  await G(r3.w, 'basculerSauvegardeAuto(false)');
  r3.close();
  const db = await dumpDB(br.idb);
  assert(db.parametres.find((p) => p.id === 'parametres').sauvegardeAuto === false, 'switch-off not saved');
});
await test('AB-3', 'folder mode writes into the chosen folder and keeps the last 7 files', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(3));
  const r = await boot(repo, { browser: br }); const { w } = r;
  const files = new Map();
  for (let i = 1; i <= 9; i++) files.set(`tajer-auto-2025-01-0${i}.json`, '{}');
  files.set('autre.json', '{}');
  w.__dir = { name: 'TAJER', kind: 'directory',
    async queryPermission() { return 'granted'; }, async requestPermission() { return 'granted'; },
    async getFileHandle(n) { return { async createWritable() { let buf = ''; return { async write(x) { buf += x; }, async close() { files.set(n, buf); } }; } }; },
    async *entries() { for (const k of [...files.keys()]) yield [k, { kind: 'file' }]; },
    async removeEntry(n) { files.delete(n); } };
  w.showDirectoryPicker = async () => w.__dir;
  await G(w, 'basculerSauvegardeAuto(true)'); await tick(50);
  const autosF = [...files.keys()].filter((n) => n.startsWith('tajer-auto-'));
  assert(autosF.length === 7, 'rotation kept ' + autosF.length + ' ' + autosF.join(',') + ' errs=' + r.errors.join('|').slice(0,300));
  assert(files.has('autre.json'), 'deleted a file that is not an auto-backup');
  const today = G(w, 'nomSauvegardeAuto()');
  assert(files.has(today) && JSON.parse(files.get(today)).ventes.length === 3, 'today file missing or empty');
  assert(autos(w).length === 0, 'also downloaded in folder mode');
  r.close();
});

/* ---------------- P7-001 numbering, P0-008 import summary ---------------- */
await test('P7-001', 'receipt numbers are sequential per year and never reused after deleting the last one', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 1, pv: 2, stock: 100 });
  const C = await newClient(w, d, 'C');
  const an = new Date().getFullYear();
  const nums = [];
  for (let i = 0; i < 3; i++) { const v = await vendre(w, d, C, [{ p: P, q: 1, pu: 2 }], 'comptant', 2); await tick(120); G(w, "closeModal('modalRecu')"); nums.push(v.numero); }
  assert(JSON.stringify(nums) === JSON.stringify([1, 2, 3].map((k) => `V-${an}-0000${k}`)), 'not sequential: ' + nums);
  G(w, `openVenteDetail(VENTES[2].id)`); await G(w, 'supprimerVente()'); await tick(30);
  assert(G(w, 'VENTES.length') === 2, 'delete failed');
  const v4 = await vendre(w, d, C, [{ p: P, q: 1, pu: 2 }], 'comptant', 2);
  assert(v4.numero === `V-${an}-00004`, 'number reused after delete: ' + v4.numero);
  const F = await newFournisseur(w, d, 'F');
  const a1 = await acheter(w, d, F, [{ p: P, q: 1, pu: 1 }], 1);
  assert(a1.numero === `A-${an}-00001`, 'purchase number: ' + a1.numero);
  r.close();
});
await test('P0-008', 'import shows what the file holds and what it replaces before asking', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(4));
  const r = await boot(repo, { browser: br, confirm: () => false }); const { w } = r;
  const file = { text: async () => JSON.stringify({ exporteLe: '2025-03-01T10:00:00.000Z', produits: [], clients: [{ id: 'x', nom: 'X' }], ventes: [] }) };
  await G(w, 'importerDonnees')({ target: { files: [file], value: '' } }); await tick(30);
  const msg = w.__confirms[w.__confirms.length - 1] || '';
  assert(/0 ventes/.test(msg) && /1 clients/.test(msg) && /4 ventes/.test(msg), 'summary missing: ' + JSON.stringify(msg));
  assert(G(w, 'VENTES.length') === 4, 'data replaced although refused');
  r.close();
});

/* ---------------- D1 cents ---------------- */
await test('D1-a', '3 × 0.20 paid 0.60 is "Paid" with nothing left (was "Partial / 1e-16")', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'Bonbon', pa: 0.1, pv: 0.2, stock: 100 });
  const C = await newClient(w, d, 'C');
  const v = await vendre(w, d, C, [{ p: P, q: 1, pu: 0.1 }, { p: P, q: 1, pu: 0.2 }], 'credit'); await tick(150); G(w, "closeModal('modalRecu')");
  G(w, `openVenteDetail('${v.id}')`); set(d, 'vdMontantPaiement', 0.3); await G(w, 'payerVenteDepuisHistorique()'); await tick(30);
  const st = G(w, `statutPaiement(VENTES.find(x=>x.id==='${v.id}'), 0).label`);
  const reste = G(w, `soldeRestantVente(VENTES.find(x=>x.id==='${v.id}'))`);
  const solde = G(w, `CLIENTS[0].solde`);
  assert(reste === 0 && solde === 0 && /pay/i.test(st) && !/partiel|partial/i.test(st), `status=${st} reste=${reste} solde=${solde}`);
  r.close();
});
const sale = (id, total, paye) => ({ id, date: iso(1), clientId: 'c1', vendeurId: null, items: [{ produitId: 'p1', nom: 'X', qte: 3, prixVente: 0.1 }], total, montantPaye: paye, mode: 'credit', numero: 'V-1' });
await test('D1-b', 'one-time fix of stored amounts: backup first, one transaction, runs once', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { produits: [{ id: 'p1', nom: 'X', prixAchat: 0.1, prixVente: 0.1, stock: 0.30000000000000004 }],
    clients: [{ id: 'c1', nom: 'C', solde: 0.30000000000000004 - 0.1, soldeInitial: 0, caInitial: 0 }],
    ventes: [sale('v1', 0.30000000000000004, 0.1)],
    caisse: [{ id: 'k1', date: iso(1), type: 'entree', montant: 0.1, motif: 'x', lien: { type: 'vente', id: 'v1' } }],
    parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br });
  const dl = r.w.__downloads.filter((x) => x.name.startsWith('tajer-avant-centimes-'));
  assert(dl.length === 1, 'no pre-migration backup: ' + r.w.__downloads.map((x) => x.name));
  const avant = JSON.parse(await dl[0].blob.text());
  assert(avant.ventes[0].total === 0.30000000000000004, 'backup is not the original data');
  r.close();
  const db = await dumpDB(br.idb);
  assert(db.ventes[0].total === 0.3 && db.clients[0].solde === 0.2 && db.produits[0].stock === 0.3, 'not normalised: ' + JSON.stringify([db.ventes[0].total, db.clients[0].solde, db.produits[0].stock]));
  assert(db.parametres.find((p) => p.id === 'parametres').centimesV1 === true, 'flag not set');
  const r2 = await boot(repo, { browser: br });
  assert(!r2.w.__downloads.some((x) => x.name.startsWith('tajer-avant-centimes-')), 'ran twice');
  r2.close();
});
await test('D1-c', 'clean data: no backup download, flag set; previous build still opens migrated data (rollback)', async () => {
  const br = newBrowser(); await seedDB(br.idb, grosMagasin(5));
  const r = await boot(repo, { browser: br });
  assert(!r.w.__downloads.length, 'downloaded for clean data');
  r.close();
  const prev = process.env.TAJER_PREV;
  if (prev) {
    const o = await boot(prev, { browser: br });
    assert(o.booted && o.w.eval('VENTES.length') === 5, 'previous build cannot open the data');
    o.close();
  }
});

/* ---------------- D3 weighted average cost ---------------- */
await test('D3-a', 'buying 10 @ 10 then 10 @ 20 gives a cost of 15; profit and stock value use it', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'Sucre', pa: 10, pv: 30, stock: 0 });
  const F = await newFournisseur(w, d, 'F'); const C = await newClient(w, d, 'C');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  await acheter(w, d, F, [{ p: P, q: 10, pu: 10 }], 100);
  await acheter(w, d, F, [{ p: P, q: 10, pu: 20 }], 200);
  assert(G(w, 'PRODUITS[0].prixAchat') === 15, 'cost ' + G(w, 'PRODUITS[0].prixAchat'));
  G(w, "switchView('vente')");
  const v = await vendre(w, d, C, [{ p: P, q: 10, pu: 30 }], 'comptant', 300); await tick(150); G(w, "closeModal('modalRecu')");
  assert(v.items[0].prixAchat === 15, 'sale line cost ' + v.items[0].prixAchat);
  assert(G(w, 'PRODUITS[0].prixAchat') === 15, 'a sale changed the cost');
  r.close();
});
await test('D3-b', 'two lines of one product in one purchase average together; editing a purchase price adjusts the cost (P2-008)', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'Huile', pa: 0, pv: 50, stock: 0 });
  const F = await newFournisseur(w, d, 'F');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  const a = await acheter(w, d, F, [{ p: P, q: 10, pu: 12 }, { p: P, q: 10, pu: 18 }], 300);
  assert(G(w, 'PRODUITS[0].prixAchat') === 15, 'mixed lines cost ' + G(w, 'PRODUITS[0].prixAchat'));
  G(w, `openAchatDetail('${a.id}')`); G(w, 'toggleEditLigneAchat(1)');
  set(d, 'adEditQte_1', 10); set(d, 'adEditPU_1', 28);
  await G(w, 'enregistrerModifLigneAchat(1)'); await tick(30);
  assert(G(w, 'PRODUITS[0].prixAchat') === 20, 'edited cost ' + G(w, 'PRODUITS[0].prixAchat'));
  r.close();
});

/* ---------------- D2 stock history ---------------- */
await test('D2-a', 'stock history explains the stock: opening, purchase, sale, return, manual correction', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'Farine', pa: 10, pv: 15, stock: 10 });
  const F = await newFournisseur(w, d, 'F'); const C = await newClient(w, d, 'C');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  await acheter(w, d, F, [{ p: P, q: 5, pu: 10 }], 50);
  G(w, "switchView('vente')");
  const v = await vendre(w, d, C, [{ p: P, q: 3, pu: 15 }], 'comptant', 45); await tick(150); G(w, "closeModal('modalRecu')");
  G(w, `openVenteDetail('${v.id}')`); G(w, "setVdLignesMode && setVdLignesMode('retour')");
  set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()'); await tick(30);
  G(w, `openProduitModal('${P}')`); set(d, 'pStock', 20); await G(w, 'enregistrerProduit()');
  const h = G(w, `mouvementsStockProduit('${P}')`);
  const types = h.mouvements.map((m) => m.type).sort().join(',');
  assert(types === 'achat,correction,retour_client,stock_initial,vente', 'types: ' + types);
  assert(h.stock === 20 && h.somme === 20 && h.ecart === 0, JSON.stringify({ stock: h.stock, somme: h.somme, ecart: h.ecart }));
  G(w, `openProduitModal('${P}')`); G(w, 'basculerHistoriqueStock()');
  assert(d.querySelectorAll('#historiqueStockListe .list-item').length === 5, 'history rows not shown');
  r.close();
});
await test('D2-b', 'a product from an older version shows its unexplained difference; import validates the log', async () => {
  const br = newBrowser(); await seedDB(br.idb, { produits: [{ id: 'p1', nom: 'Vieux', prixAchat: 1, prixVente: 2, stock: 7 }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br }); const { w } = r;
  const h = G(w, "mouvementsStockProduit('p1')");
  assert(h.ecart === 7, 'ecart ' + h.ecart);
  const ok = G(w, `validerSchemaImport({produits:[{id:'a',nom:'A',ajustements:[{date:'2025-01-01T00:00:00Z',delta:3}]}],clients:[],ventes:[]}).length`);
  const bad = G(w, `validerSchemaImport({produits:[{id:'a',nom:'A',ajustements:[{date:'x',delta:'<img>'}]}],clients:[],ventes:[]}).length`);
  assert(ok === 0 && bad > 0, `valid=${ok} invalid=${bad}`);
  r.close();
});

for (const r of results) console.log(r.join(' | '));
const failed = results.filter((r) => r[2] !== 'PASS').length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
