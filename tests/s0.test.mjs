// Regression tests for the S0 batch (P0-001 … P0-005).
// Usage: node tests/s0.test.mjs [repoPath=..]   → exit 0 when every case passes.
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
process.on('uncaughtException', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
async function test(id, name, fn) {
  const before = unhandled.length;
  try { await fn(); if (unhandled.length > before) throw new Error('unhandled: ' + unhandled.slice(before).join(' | ')); results.push([id, name, 'PASS']); }
  catch (e) { results.push([id, name, 'FAIL', String(e && e.message || e).slice(0, 400)]); }
}
function assert(c, msg) { if (!c) throw new Error(msg); }
const today = () => new Date().toISOString();
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const importText = async (w, text) => { await G(w, 'importerDonnees')({ target: { files: [{ text: async () => text }], value: 'x' } }); await tick(60); };
const xssCount = (d) => d.querySelectorAll('.xss, [onerror]').length;

/* ---------------- P0-001 hostile import ---------------- */
const baseRows = () => ({
  produits: [{ id: 'p1', nom: 'Riz', prixAchat: 2, prixVente: 3, stock: 10, seuilAlerte: 5, unite: 'kg' }],
  clients: [{ id: 'c1', nom: 'Ali', tel: '', solde: 3, soldeInitial: 0, caInitial: 0 }],
  ventes: [{ id: 'v1', date: today(), clientId: 'c1', vendeurId: null, items: [{ produitId: 'p1', nom: 'Riz', qte: 1, prixVente: 3, prixAchat: 2, unite: 'kg', horsStock: false }], total: 3, montantPaye: 0, mode: 'credit', numero: 'V-00000001' }],
  parametres: [{ id: 'parametres', vibration: true, multiVendeur: false, theme: 'auto', devise: 'DA', seuilDefaut: 5, langue: 'fr', versionDonnees: 5 }],
});
const v = (extra) => JSON.stringify(Object.assign({ version: 3, produits: [], clients: [], ventes: [] }, extra));
const goodVente = (o = {}) => Object.assign({ id: 'vx', date: today(), clientId: null, items: [{ produitId: null, nom: 'X', qte: 1, prixVente: 2, prixAchat: null, unite: '' }], total: 2, montantPaye: 0, numero: 'V-1' }, o);
const HOSTILE = {
  'items not array': v({ ventes: [goodVente({ items: 'abc' })] }),
  'line qte string': v({ ventes: [goodVente({ items: [{ nom: 'X', qte: '2', prixVente: 1 }] })] }),
  'line missing price': v({ ventes: [goodVente({ items: [{ nom: 'X', qte: 1 }] })] }),
  'line negative qte': v({ ventes: [goodVente({ items: [{ nom: 'X', qte: -1, prixVente: 1 }] })] }),
  'line nom number': v({ ventes: [goodVente({ items: [{ nom: 5, qte: 1, prixVente: 1 }] })] }),
  'total string': v({ ventes: [goodVente({ total: '5' })] }),
  'total null': v({ ventes: [goodVente({ total: null })] }),
  'montantPaye string': v({ ventes: [goodVente({ montantPaye: 'x' })] }),
  'bad date': v({ ventes: [goodVente({ date: 'not a date' })] }),
  'numero missing': v({ ventes: [goodVente({ numero: undefined })] }),
  'numero object': v({ ventes: [goodVente({ numero: {} })] }),
  'ventes object': v({ ventes: {} }),
  'produit nom number': v({ produits: [{ id: 'p', nom: 42 }] }),
  'produit stock string': v({ produits: [{ id: 'p', nom: 'a', stock: '3' }] }),
  'client solde string': v({ clients: [{ id: 'c', nom: 'a', solde: 'abc' }] }),
  'client tel number': v({ clients: [{ id: 'c', nom: 'a', tel: 555 }] }),
  'caisse type bogus': v({ caisse: [{ id: 'm', date: today(), type: 'bogus', montant: 1 }] }),
  'caisse montant negative': v({ caisse: [{ id: 'm', date: today(), type: 'entree', montant: -5 }] }),
  'caisse lien.ventes not array': v({ caisse: [{ id: 'm', date: today(), type: 'entree', montant: 1, lien: { type: 'client', id: 'c', ventes: 'V-1' } }] }),
  'retour items not array': v({ ventes: [goodVente()], retoursVente: [{ id: 'r', venteId: 'vx', items: 'x', montant: 1, date: today() }] }),
  'vendeur nom array': v({ vendeurs: [{ id: 'z', nom: ['a'] }] }),
  'parametres not object': v({ parametres: [1] }),
  'empty object (not a backup)': '{}',
  'unrelated json object': '{"foo":1}',
  'core store missing': JSON.stringify({ produits: [], clients: [] }),
  'top-level array': '[]',
  'top-level null': 'null',
  'top-level string': '"x"',
  'id with quote': v({ produits: [{ id: "a'b", nom: 'x' }] }),
  'not json': '{"ventes":[',
};
await test('T1.1', 'P0-001 hostile imports are rejected, old data kept, app still boots', async () => {
  const fails = [];
  for (const [label, text] of Object.entries(HOSTILE)) {
    const br = newBrowser(); await seedDB(br.idb, baseRows());
    const a = await boot(repo, { browser: br });
    await importText(a.w, text);
    const db = await dumpDB(br.idb);
    a.close();
    const b = await boot(repo, { browser: br });
    const ok = db.ventes.length === 1 && db.ventes[0].id === 'v1' && db.produits.length === 1 && db.clients[0].solde === 3 && b.booted;
    if (!ok) fails.push(label);
    b.close();
  }
  assert(!fails.length, 'not rejected or app broken for: ' + fails.join(', '));
});
await test('T1.2', 'P0-001 own export round-trips through validation and import unchanged', async () => {
  const a = await boot(repo);
  const { w, d } = a;
  const p = await newProduit(w, d, { nom: 'Huile', pa: 4, pv: 6.5, stock: 20, unite: 'autre', autre: 'bidon' });
  const c = await newClient(w, d, 'Karim', '0555');
  const f = await newFournisseur(w, d, 'Grossiste');
  await vendre(w, d, c, [{ p, q: 2, pu: 6.5 }, { libre: 'Sac', q: 1, pu: 1 }], 'comptant', 5);
  await vendre(w, d, c, [{ p, q: 1, pu: 6.5 }], 'credit');
  await acheter(w, d, f, [{ p, q: 5, pu: 4 }], 10);
  G(w, `openClientDetail('${c}')`); set(d, 'cdPaiement', 3); await G(w, 'encaisserPaiementClient()');
  const v0 = G(w, 'VENTES[0].id');
  G(w, `openVenteDetail('${v0}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()');
  G(w, 'openMouvementModal()'); set(d, 'mvtMontant', 100); await G(w, 'enregistrerMouvement()');
  await G(w, 'exporterDonnees()');
  assert(w.__downloads.length === 1, 'no export download');
  const text = await w.__downloads[0].blob.text();
  const errs = G(w, 'validerSchemaImport')(JSON.parse(text));
  assert(errs.length === 0, 'own export rejected: ' + errs.slice(0, 3).join(' · '));
  const before = await dumpDB(a.browser.idb);
  a.close();
  const b = await boot(repo);
  await importText(b.w, text);
  const after = await dumpDB(b.browser.idb);
  for (const s of ['produits', 'clients', 'fournisseurs', 'ventes', 'achats', 'caisse', 'retoursVente', 'retoursAchat', 'vendeurs']) {
    const norm = (arr) => JSON.stringify(arr.slice().sort((x, y) => x.id < y.id ? -1 : 1));
    assert(norm(before[s]) === norm(after[s]), 'store differs after round-trip: ' + s);
  }
  b.close();
});
await test('T1.3', 'P0-001 corrupt data already in IndexedDB: app reaches UI in safe mode, export works', async () => {
  const br = newBrowser();
  const rows = baseRows(); rows.ventes[0].items = 'abc';
  await seedDB(br.idb, rows);
  const a = await boot(repo, { browser: br });
  assert(a.booted, 'loader never hidden (app bricked)');
  const banner = a.d.getElementById('modeSecours');
  assert(banner && banner.classList.contains('show'), 'no safe-mode banner');
  await G(a.w, 'exporterDonnees()');
  assert(a.w.__downloads.length === 1, 'export unavailable in safe mode');
  a.close();
});
await test('T1.4', 'P0-001 a valid import first downloads a snapshot of the current data', async () => {
  const br = newBrowser(); await seedDB(br.idb, baseRows());
  const a = await boot(repo, { browser: br });
  await importText(a.w, v({ produits: [{ id: 'pz', nom: 'Neuf', prixAchat: 1, prixVente: 2, stock: 1 }] }));
  const snap = a.w.__downloads.find((x) => /avant-import/.test(x.name));
  assert(snap, 'no pre-import snapshot download');
  const data = JSON.parse(await snap.blob.text());
  assert(data.ventes.length === 1 && data.ventes[0].id === 'v1', 'snapshot does not contain the old data');
  assert(G(a.w, 'PRODUITS.length') === 1 && G(a.w, 'PRODUITS[0].id') === 'pz', 'valid import did not apply');
  a.close();
});
await test('T1.5', 'P0-001 imported parametres are whitelisted (no __proto__, id forced)', async () => {
  const a = await boot(repo);
  await importText(a.w, '{"produits":[],"clients":[],"ventes":[],"parametres":{"id":"autre","__proto__":{"pollue":1},"devise":"DA","inconnu":1,"langue":{},"theme":5}}');
  assert(G(a.w, 'PARAMETRES.langue') === 'fr' && G(a.w, 'PARAMETRES.theme') === 'auto', 'invalid setting values applied');
  assert(G(a.w, 'Object.getPrototypeOf(PARAMETRES)===Object.prototype'), 'PARAMETRES prototype changed');
  assert(G(a.w, 'PARAMETRES.pollue') === undefined && G(a.w, 'PARAMETRES.inconnu') === undefined, 'unknown keys kept');
  const db = await dumpDB(a.browser.idb);
  assert(db.parametres.length === 1 && db.parametres[0].id === 'parametres' && db.parametres[0].devise === 'DA', 'settings row not saved under id parametres');
  a.close();
});

/* ---------------- P0-002 two tabs ---------------- */
await test('T2.1', 'P0-002 second tab is blocked; takeover moves the single writer; no lost update', async () => {
  const br = newBrowser();
  const A = await boot(repo, { browser: br });
  const p = await newProduit(A.w, A.d, { nom: 'P', pv: 10, stock: 10 });
  const c = await newClient(A.w, A.d, 'C');
  const B = await boot(repo, { browser: br });
  const ov = B.d.getElementById('ongletInactif');
  assert(ov && ov.classList.contains('show'), 'tab B not blocked');
  await vendre(A.w, A.d, c, [{ p, q: 2, pu: 10 }], 'credit');               // A: stock 8, solde 20
  await G(B.w, 'utiliserIci()'); await tick(150);                           // B takes over, loads fresh state
  assert(!B.d.getElementById('ongletInactif').classList.contains('show'), 'B still blocked after takeover');
  assert(A.d.getElementById('ongletInactif').classList.contains('show'), 'A not blocked after takeover');
  await vendre(A.w, A.d, c, [{ p, q: 1, pu: 10 }], 'credit');               // A is stale: must not write
  await vendre(B.w, B.d, c, [{ p, q: 3, pu: 10 }], 'credit');               // B: stock 5, solde 50
  const db = await dumpDB(br.idb);
  assert(db.produits[0].stock === 5, 'stock ' + db.produits[0].stock + ' (expected 5)');
  assert(db.clients[0].solde === 50, 'solde ' + db.clients[0].solde + ' (expected 50)');
  assert(db.ventes.length === 2, 'ventes ' + db.ventes.length + ' (expected 2)');
  A.close(); B.close();
});

/* ---------------- P0-003 / P0-004 stored XSS ---------------- */
const PAY = '<img src=x class=xss onerror=1>';
const PAY2 = '"><img class=xss src=x onerror=1>';
function openEverything(w) {
  const run = (e) => { try { G(w, e); } catch (err) { /* view may legitimately be empty */ } };
  for (const v of ['vente', 'clients', 'achats', 'historique', 'bilan']) run(`switchView('${v}')`);
  run("switchAchatsTab('stock')"); run("switchAchatsTab('fournisseurs')"); run("switchHistTab('achats')"); run("switchHistTab('ventes')");
  run('toggleHistoriqueCaisse()'); run('ouvrirRapportIntegrite()'); run('ouvrirGestionVendeurs()');
  run('CLIENTS.forEach(c=>openClientDetail(c.id))'); run('FOURNISSEURS.forEach(f=>openFournisseurDetail(f.id))');
  run("VENTES.forEach(v=>{openVenteDetail(v.id); setVdLignesMode('modifier'); setVdLignesMode('retour'); reimprimerVente();})");
  run('ACHATS.forEach(a=>openAchatDetail(a.id))');
  run('ouvrirModalVente()'); run("document.getElementById('venteClientSearch').value=''; filtrerClientVente()");
  run('renderPanierVente()'); run('renderPanierAchat()'); run('updateMiniCartBar()');
  run("document.getElementById('rechercheGlobale').value='a'; rechercheGlobaleInput()");
  run("document.getElementById('rechercheGlobale').value='v-'; rechercheGlobaleInput()");
  run('renderVentesChart()'); run("afficherJourDetail({currentTarget:document.querySelector('#ventesChartBox rect'),clientX:10}, 'x', 1, 1)");
}
await test('T3.1', 'P0-003 user-typed text (unit, currency, names, phone, motif, seller) never becomes markup', async () => {
  const { w, d, close } = await boot(repo);
  G(w, "majParametre('multiVendeur', true)");
  G(w, 'openParametres()'); await G(w, `majParametre('devise', ${JSON.stringify(PAY)})`);
  const p = await newProduit(w, d, { nom: PAY2, unite: 'autre', autre: PAY, pv: 5 });
  const c = await newClient(w, d, PAY, PAY2);
  const f = await newFournisseur(w, d, PAY2, PAY);
  set(d, 'nouveauVendeurNom', PAY); await G(w, 'ajouterVendeur()');
  set(d, 'venteVendeurSelect', G(w, 'VENDEURS[0].id'));
  await vendre(w, d, c, [{ p, q: 1, pu: 5 }, { libre: PAY, q: 1, pu: 1 }], 'comptant', 2);
  await acheter(w, d, f, [{ p, q: 2, pu: 1 }], 1);
  G(w, 'openMouvementModal()'); set(d, 'mvtMontant', 5); set(d, 'mvtMotif', PAY); await G(w, 'enregistrerMouvement()');
  // a sale left in the cart so the cart / mini-cart render it
  G(w, 'ouvrirModalVente()'); set(d, 'venteProduitSelect', p); set(d, 'venteQte', 1); set(d, 'ventePU', 5); G(w, 'ajouterLigneVente()');
  G(w, "setVenteTypeProduit('horsstock')"); set(d, 'venteProduitNomLibre', PAY2); set(d, 'venteQte', 1); set(d, 'ventePU', 1); G(w, 'ajouterLigneVente()');
  set(d, 'achatProduitSelect', p); set(d, 'achatQte', 1); set(d, 'achatPU', 1); G(w, 'ajouterLigneAchat()');
  openEverything(w);
  G(w, "document.getElementById('rechercheGlobale').value=" + JSON.stringify(PAY) + '; rechercheGlobaleInput()');
  G(w, "document.getElementById('historiqueSearch').value=" + JSON.stringify(PAY) + '; renderHistorique()');
  assert(xssCount(d) === 0, xssCount(d) + ' injected element(s)');
  close();
});
await test('T3.2', 'P0-004 document fields already stored (numero, payment refs, labels) never become markup', async () => {
  const br = newBrowser();
  await seedDB(br.idb, {
    clients: [{ id: 'c1', nom: 'A', solde: 5, soldeInitial: 0 }],
    fournisseurs: [{ id: 'f1', nom: 'F', solde: 0, soldeInitial: 0 }],
    produits: [{ id: 'p1', nom: 'P', prixAchat: 1, prixVente: 2, stock: 3, unite: PAY }],
    ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ produitId: 'p1', nom: 'P', qte: 1, prixVente: 5, prixAchat: 1, unite: PAY }], total: 5, montantPaye: 0, numero: PAY }],
    achats: [{ id: 'a1', date: today(), fournisseurId: 'f1', items: [{ produitId: 'p1', nom: 'P', qte: 1, prixAchat: 1, unite: PAY2 }], total: 1, montantPaye: 1, numero: PAY2 }],
    caisse: [{ id: 'm1', date: today(), type: 'entree', montant: 1, motif: PAY, lien: { type: 'client', id: 'c1', ventes: [PAY] } },
      { id: 'm2', date: today(), type: 'sortie', montant: 1, motif: 'x', lien: { type: 'fournisseur', id: 'f1', achats: [PAY2] } }],
    vendeurs: [{ id: 'z1', nom: PAY, actif: true }],
    parametres: [{ id: 'parametres', devise: PAY2, multiVendeur: true, versionDonnees: 5, langue: 'fr' }],
  });
  const { w, d, close, booted } = await boot(repo, { browser: br });
  assert(booted, 'app did not boot');
  openEverything(w);
  assert(xssCount(d) === 0, xssCount(d) + ' injected element(s)');
  close();
});
await test('T3.3', 'P0-004 import rejects markup in numero', async () => {
  const br = newBrowser(); await seedDB(br.idb, baseRows());
  const a = await boot(repo, { browser: br });
  await importText(a.w, v({ ventes: [goodVente({ numero: PAY })] }));
  const db = await dumpDB(br.idb);
  assert(db.ventes.length === 1 && db.ventes[0].id === 'v1', 'import with markup numero was accepted');
  a.close();
});

/* ---------------- P0-005 linked cash movements ---------------- */
await test('T4.1', 'P0-005 linked cash movements cannot be edited or deleted', async () => {
  const { w, d, browser, close } = await boot(repo);
  const p = await newProduit(w, d, { nom: 'P', pv: 10 }); const c = await newClient(w, d, 'C');
  const vt = await vendre(w, d, c, [{ p, q: 1, pu: 10 }], 'comptant', 10);
  const id = G(w, `CAISSE.find(m=>m.lien&&m.lien.id==='${vt.id}').id`);
  G(w, `openMouvementDetail('${id}')`);
  const hidden = (x) => { const e = d.getElementById(x); return e.disabled || e.style.display === 'none'; };
  assert(hidden('btnSupprimerMouvement') && hidden('btnEnregistrerModifMouvement'), 'edit/delete buttons still usable');
  set(d, 'mvdMontant', 1); await G(w, 'enregistrerModifMouvement()');
  await G(w, 'supprimerMouvement()');
  const db = await dumpDB(browser.idb);
  const m = db.caisse.find((x) => x.id === id);
  assert(m && m.montant === 10, 'linked movement changed in DB: ' + JSON.stringify(m));
  assert(G(w, `CAISSE.find(x=>x.id==='${id}').montant`) === 10, 'linked movement changed in memory');
  // free movements stay editable
  G(w, 'openMouvementModal()'); set(d, 'mvtMontant', 7); await G(w, 'enregistrerMouvement()');
  const free = G(w, 'CAISSE.find(m=>!m.lien).id');
  G(w, `openMouvementDetail('${free}')`); set(d, 'mvdMontant', 8); await G(w, 'enregistrerModifMouvement()');
  assert(G(w, `CAISSE.find(x=>x.id==='${free}').montant`) === 8, 'free movement no longer editable');
  close();
});
await test('T4.2', 'P0-005 integrity check flags a document whose cash movement was removed or altered', async () => {
  const br = newBrowser();
  const A = await boot(repo, { browser: br });
  const p = await newProduit(A.w, A.d, { nom: 'P', pv: 10 }); const c = await newClient(A.w, A.d, 'C');
  const vt = await vendre(A.w, A.d, c, [{ p, q: 2, pu: 10 }], 'comptant', 20);
  G(A.w, `openVenteDetail('${vt.id}')`); G(A.w, "setVdLignesMode('retour')"); set(A.d, 'vdQte_0', 1); await G(A.w, 'validerRetourVente()');
  assert(!G(A.w, 'verifierIntegrite().some(r=>r.code==="C1")'), 'C1 false positive on clean data');
  const db = await dumpDB(br.idb);
  A.close();
  const pay = db.caisse.find((m) => m.lien && m.lien.type === 'vente');
  const ref = db.caisse.find((m) => m.lien && m.lien.type === 'retourVente');
  // simulate legacy corruption: payment deleted, refund edited
  const br2 = newBrowser();
  await seedDB(br2.idb, Object.assign({}, db, { caisse: [Object.assign({}, ref, { montant: 1 })] }));
  const B = await boot(repo, { browser: br2 });
  const codes = G(B.w, 'verifierIntegrite().filter(r=>r.code==="C1").length');
  assert(codes >= 1, 'C1 not raised');
  B.close();
});
await test('T4.3', 'P0-005 seeded random operations: no integrity errors and no C1 on clean data', async () => {
  for (const seed of [1, 2, 3]) {
    const rnd = mulberry32(seed); const pick = (a) => a[Math.floor(rnd() * a.length)];
    const { w, d, close } = await boot(repo);
    const prods = []; for (let i = 0; i < 3; i++) prods.push(await newProduit(w, d, { nom: 'P' + i, pv: 1 + i * 0.5, pa: 0.5 + i * 0.25, stock: 500 }));
    const cls = []; for (let i = 0; i < 3; i++) cls.push(await newClient(w, d, 'C' + i));
    const fr = await newFournisseur(w, d, 'F');
    for (let k = 0; k < 40; k++) {
      const op = rnd();
      if (op < 0.35) {
        const n = 1 + Math.floor(rnd() * 2); const lignes = [];
        for (let j = 0; j < n; j++) lignes.push({ p: pick(prods), q: 1 + Math.floor(rnd() * 4), pu: [1, 1.5, 2, 2.25][Math.floor(rnd() * 4)] });
        const tot = lignes.reduce((s, l) => s + l.q * l.pu, 0);
        if (rnd() < 0.5) await vendre(w, d, pick(cls), lignes, 'credit'); else await vendre(w, d, pick(cls), lignes, 'comptant', Math.max(0.5, Math.round(tot * rnd() * 4) / 4));
      } else if (op < 0.5) {
        await acheter(w, d, fr, [{ p: pick(prods), q: 1 + Math.floor(rnd() * 5), pu: 1 }], rnd() < 0.5 ? 0 : 2);
      } else if (op < 0.65) {
        const c = pick(cls); G(w, `openClientDetail('${c}')`); set(d, 'cdPaiement', 1 + Math.floor(rnd() * 5)); await G(w, 'encaisserPaiementClient()');
      } else if (op < 0.75) {
        const vs = G(w, 'VENTES.map(v=>v.id)'); if (!vs.length) continue; const vid = pick(vs);
        G(w, `openVenteDetail('${vid}')`); if (G(w, `soldeRestantVente(VENTES.find(v=>v.id==='${vid}'))`) > 0) { set(d, 'vdMontantPaiement', 1); await G(w, 'payerVenteDepuisHistorique()'); }
      } else if (op < 0.88) {
        const vs = G(w, 'VENTES.map(v=>v.id)'); if (!vs.length) continue; const vid = pick(vs);
        G(w, `openVenteDetail('${vid}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()');
      } else if (op < 0.95) {
        const vs = G(w, 'VENTES.map(v=>v.id)'); if (!vs.length) continue; const vid = pick(vs);
        G(w, `openVenteDetail('${vid}')`); await G(w, 'supprimerVente()');
      } else {
        const as = G(w, 'ACHATS.map(a=>a.id)'); if (!as.length) continue; const aid = pick(as);
        G(w, `openAchatDetail('${aid}')`); set(d, 'adQte_0', 1); await G(w, 'validerRetourAchat()');
      }
    }
    const bad = G(w, "verifierIntegrite().filter(r=>r.gravite==='erreur' || r.code==='C1').map(r=>r.code+':'+r.id)");
    close();
    assert(!bad.length, `seed ${seed}: ` + bad.join(', '));
  }
});

/* ---------------- report ---------------- */
let failed = 0;
for (const [id, name, st, msg] of results) { if (st !== 'PASS') failed++; console.log(`${st}  ${id}  ${name}${msg ? '\n      → ' + msg : ''}`); }
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
