// Regression tests for batch P1-A (data layer, no schema change) + decision D4.
// Usage: node tests/p1a.test.mjs [repoPath=..]   → exit 0 when every case passes.
// Companion suites: p1-faults.test.mjs (--mode=abort|closed) for P1-005, p1-upgrade.test.mjs for P1-001 / D4 on real old builds.
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import FDBObjectStore from 'fake-indexeddb/lib/FDBObjectStore';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
async function test(id, name, fn) {
  const before = unhandled.length;
  try { await fn(); if (unhandled.length > before) throw new Error('unhandled: ' + unhandled.slice(before).join(' | ')); results.push([id, name, 'PASS']); }
  catch (e) { results.push([id, name, 'FAIL', String(e && e.message || e).slice(0, 500)]); }
}
function assert(c, msg) { if (!c) throw new Error(msg); }
const near = (a, b) => Math.abs(a - b) < 1e-6;
const today = (minus = 0) => new Date(Date.now() - minus * 864e5).toISOString();
const codes = (w) => G(w, 'verifierIntegrite().map(r=>r.gravite[0]+":"+r.code)');
const errorsOnly = (w) => codes(w).filter((c) => c.startsWith('e:') || c.endsWith('C1'));
const toastText = (d) => d.getElementById('toast').textContent;
const closeRecu = async (w) => { await tick(150); G(w, "closeModal('modalRecu')"); };

/* ---------------- P1-001 legacy payments: T3 warning, Aligner refuses to raise ---------------- */
await test('P1-001', 'legacy unallocated payment: no T2 error, "Aligner" cannot inflate the debt', async () => {
  const br = newBrowser();
  await seedDB(br.idb, {
    clients: [{ id: 'c1', nom: 'Ali', solde: 10, soldeInitial: 0 }, { id: 'c2', nom: 'Badr', solde: 10, soldeInitial: 0 }],
    ventes: [{ id: 'v1', date: today(5), clientId: 'c1', items: [{ nom: 'X', qte: 1, prixVente: 100 }], total: 100, montantPaye: 0, numero: 'V-1' },
      { id: 'v2', date: today(5), clientId: 'c2', items: [{ nom: 'X', qte: 1, prixVente: 100 }], total: 100, montantPaye: 0, numero: 'V-2' }],
    caisse: [{ id: 'm1', date: today(4), type: 'entree', montant: 90, motif: 'Règlement crédit - Ali', lien: { type: 'client', id: 'c1' } }],
    parametres: [{ id: 'parametres', versionDonnees: 5 }],
  });
  const r = await boot(repo, { browser: br }); const { w } = r;
  const res = G(w, 'verifierIntegrite().map(r=>r.gravite[0]+":"+r.code+":"+r.id)');
  assert(res.includes('a:T3:c1') && !res.includes('e:T2:c1'), 'legacy client must be T3 warning, got ' + res);
  assert(res.includes('e:T2:c2'), 'a real drift without legacy payment must still be T2, got ' + res);
  await G(w, "alignerSolde('clients','c1')"); await tick(40);
  const db = await dumpDB(br.idb);
  assert(db.clients.find((c) => c.id === 'c1').solde === 10, 'Aligner changed the legacy balance to ' + db.clients.find((c) => c.id === 'c1').solde);
  r.close();
});

/* ---------------- P1-002 + P1-016 load failure at boot ---------------- */
await test('P1-002', 'read failure at boot: settings and data version untouched, writes refused, readable export offered', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { clients: [{ id: 'c1', nom: 'A', solde: 50 }], ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ nom: 'X', qte: 1, prixVente: 30 }], total: 30, montantPaye: 0, numero: 'V-1' }],
    parametres: [{ id: 'parametres', versionDonnees: 3, devise: 'DA', langue: 'en', multiVendeur: true, seuilDefaut: 2 }] });
  const getAll = FDBObjectStore.prototype.getAll; let once = true;
  FDBObjectStore.prototype.getAll = function () { if (this.name === 'caisse' && once) { once = false; throw new DOMException('simulated read failure', 'UnknownError'); } return getAll.apply(this, arguments); };
  let r;
  try { r = await boot(repo, { browser: br }); } finally { FDBObjectStore.prototype.getAll = getAll; }
  const { w, d } = r;
  let canWrite; try { await G(w, "put('vendeurs',{id:'zz',nom:'x',actif:true})"); canWrite = true; } catch { canWrite = false; }
  assert(!canWrite, 'writes still allowed after a failed load');
  assert(d.getElementById('ongletInactif').classList.contains('show'), 'blocking error screen not shown');
  const titre = d.getElementById('ongletInactifTitre').textContent;
  assert(titre && !/^[a-z_]+$/.test(titre), 'raw i18n key shown: ' + titre);
  assert(d.getElementById('btnExporterLisible').style.display !== 'none', 'readable-export button hidden');
  await G(w, 'exporterLisible()'); await tick(40);
  const dl = G(w, '__downloads'); assert(dl.length === 1, 'readable export did not download');
  const exp = JSON.parse(await dl[0].blob.text());
  assert(exp.ventes.length === 1 && exp.parametres.devise === 'DA', 'readable export incomplete');
  const db = await dumpDB(br.idb); const p = db.parametres[0];
  assert(p.devise === 'DA' && p.langue === 'en' && p.multiVendeur === true && p.seuilDefaut === 2, 'settings overwritten: ' + JSON.stringify(p));
  assert(p.versionDonnees === 3, 'versionDonnees persisted as ' + p.versionDonnees);
  r.close();
  const r2 = await boot(repo, { browser: br });
  assert(G(r2.w, "CLIENTS[0].soldeInitial") === 20, 'migration v4 did not run on next good boot');
  assert(G(r2.w, 'PARAMETRES.versionDonnees') === 5 && G(r2.w, 'PARAMETRES.devise') === 'DA', 'next boot state wrong');
  r2.close();
});

/* ---------------- P1-003 request error inside a multi-store transaction ---------------- */
await test('P1-003', 'a failing request aborts the whole transaction (no partial commit)', async () => {
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 10 }); const C = await newClient(w, d, 'C');
  const V = (await vendre(w, d, C, [{ p: P, q: 2, pu: 10 }], 'credit')).id; await closeRecu(w);
  const put = FDBObjectStore.prototype.put;
  FDBObjectStore.prototype.put = function (v, k) { return this.name === 'clients' ? this.add(v, k) : put.call(this, v, k); }; // ConstraintError, async
  try { G(w, `openVenteDetail('${V}')`); set(d, 'vdMontantPaiement', 5); await G(w, 'payerVenteDepuisHistorique()'); await tick(80); }
  finally { FDBObjectStore.prototype.put = put; }
  const db = await dumpDB(browser.idb);
  assert(db.ventes.find((x) => x.id === V).montantPaye === 0, 'sale paid amount committed: ' + db.ventes.find((x) => x.id === V).montantPaye);
  assert(db.caisse.length === 0, 'cash row committed');
  assert(G(w, `VENTES.find(x=>x.id==='${V}').montantPaye`) === 0 && G(w, 'CAISSE.length') === 0, 'memory changed');
  assert(/non enregistr/.test(toastText(d)), 'no error shown: ' + toastText(d));
  r.close();
});

/* ---------------- P1-004 two operations at once on the same sale ---------------- */
await test('P1-004', 'payment + return tapped together: nothing lost, books balance', async () => {
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 10 }); const C = await newClient(w, d, 'C');
  const V = (await vendre(w, d, C, [{ p: P, q: 3, pu: 10 }], 'credit')).id; await closeRecu(w);
  G(w, `openVenteDetail('${V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdMontantPaiement', 10); set(d, 'vdQte_0', 1);
  const p1 = G(w, 'payerVenteDepuisHistorique()'); const p2 = G(w, 'validerRetourVente()');
  await Promise.all([p1, p2]); await tick(80);
  const db = await dumpDB(browser.idb); const v = db.ventes[0];
  const paid = db.caisse.filter((m) => m.lien && m.lien.type === 'client').reduce((s, m) => s + m.montant, 0);
  assert(near(paid, v.montantPaye), `cash received ${paid} but sale shows paid ${v.montantPaye}`);
  const ret = db.retoursVente.reduce((s, x) => s + x.montant, 0);
  assert(near(db.clients[0].solde, 30 - paid - ret), `client owes ${db.clients[0].solde}, expected ${30 - paid - ret}`);
  assert(errorsOnly(w).length === 0, 'integrity: ' + errorsOnly(w));
  r.close();
});
await test('P1-004b', 'C1 now detects a payment movement whose allocation is missing on the sale', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { clients: [{ id: 'c1', nom: 'A', solde: 20, soldeInitial: 0 }],
    ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ nom: 'X', qte: 3, prixVente: 10 }], total: 30, montantPaye: 0, numero: 'V-1' }],
    caisse: [{ id: 'm1', date: today(), type: 'entree', montant: 10, motif: 'x', lien: { type: 'client', id: 'c1', ventes: ['V-1'], repartition: { v1: 10 } } }],
    parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br });
  assert(codes(r.w).includes('a:C1'), 'C1 not raised: ' + codes(r.w));
  r.close();
});

/* ---------------- P1-007 version change / waiting tab ---------------- */
await test('P1-007', 'newer version opening the DB: active tab blocks with Reload, writes fail visibly', async () => {
  const br = newBrowser();
  const A = await boot(repo, { browser: br });
  const B = await boot(repo, { browser: br });
  assert(B.d.getElementById('ongletInactif').classList.contains('show'), 'second tab not waiting');
  assert(G(B.w, 'typeof db==="undefined" || !db'), 'waiting tab opened the database');
  await new Promise((res, rej) => { const q = br.idb.open('mesventes_db', 4); q.onsuccess = (e) => { e.target.result.close(); res(); }; q.onerror = () => rej(q.error); q.onblocked = () => rej(new Error('upgrade blocked')); });
  await tick(30);
  const { w, d } = A;
  assert(d.getElementById('ongletInactif').classList.contains('show'), 'active tab not blocked after versionchange');
  assert(d.getElementById('btnRecharger').style.display !== 'none', 'Reload button hidden');
  assert(G(w, 'ecritureAutorisee') === false, 'writes still enabled');
  G(w, 'openProduitModal()'); set(d, 'pNom', 'Z'); await G(w, 'enregistrerProduit()'); await tick(20);
  assert(/non enregistr/.test(toastText(d)), 'silent failure, toast: ' + toastText(d));
  assert(G(w, "PRODUITS.filter(p=>p.nom==='Z').length") === 0, 'memory shows an unsaved product');
  A.close(); B.close();
});

/* ---------------- P1-008 tiers balance ---------------- */
await test('P1-008', 'negative opening balance refused; a client/supplier with a non-zero balance cannot be deleted', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { clients: [{ id: 'c1', nom: 'Neg', solde: -40, soldeInitial: -40 }], fournisseurs: [{ id: 'f1', nom: 'FNeg', solde: -5, soldeInitial: -5 }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  G(w, 'openClientModal()'); set(d, 'cNom', 'X'); set(d, 'cSolde', -40); await G(w, 'enregistrerClient()');
  assert(G(w, "CLIENTS.filter(c=>c.nom==='X').length") === 0, 'negative opening balance accepted');
  G(w, "window._currentClientId='c1'"); await G(w, 'supprimerClient()');
  G(w, "window._currentFournisseurId='f1'"); await G(w, 'supprimerFournisseur()'); await tick(20);
  const db = await dumpDB(br.idb);
  assert(db.clients.length === 1 && db.fournisseurs.length === 1, 'tiers with non-zero balance deleted');
  r.close();
});

/* ---------------- P1-009 import writes data + settings together ---------------- */
await test('P1-009', 'import: settings with the FILE data version in the same transaction; crash before migration is recovered at boot', async () => {
  const r = await boot(repo); const { w, browser } = r;
  G(w, 'window.__tx=[]; const _aw=atomicWrite; window.atomicWrite=(n,f)=>{ __tx.push(n.slice()); return _aw(n,f); }; window.migrerDonnees=async()=>{ throw new Error("crash"); }');
  const file = JSON.stringify({ produits: [], clients: [{ id: 'c1', nom: 'A', solde: 50 }], ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ nom: 'X', qte: 1, prixVente: 30 }], total: 30, montantPaye: 0, numero: 'V-1' }], parametres: { devise: 'DA' } });
  await G(w, 'importerDonnees')({ target: { files: [{ text: async () => file }], value: 'x' } }); await tick(60);
  const tx = G(w, '__tx');
  assert(tx.length === 1 && tx[0].includes('parametres') && tx[0].includes('ventes'), 'import transactions: ' + JSON.stringify(tx));
  r.close();
  const r2 = await boot(repo, { browser });
  assert(G(r2.w, 'CLIENTS[0].soldeInitial') === 20 && G(r2.w, 'PARAMETRES.versionDonnees') === 5 && G(r2.w, 'PARAMETRES.devise') === 'DA', 'migration not replayed at boot');
  r2.close();
});

/* ---------------- P1-010 integrity checker on corrupt records ---------------- */
await test('P1-010', 'integrity check reports X1 instead of crashing', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { ventes: [{ id: 'v1', date: today(), clientId: null, items: 5, total: 5, montantPaye: 0, numero: 'V-1' }],
    retoursVente: [{ id: 'r1', venteId: 'v1', items: 7, montant: 1 }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br });
  let res; try { res = G(r.w, 'verifierIntegrite().map(x=>x.code)'); } catch (e) { throw new Error('throws: ' + e.message); }
  assert(res.includes('X1'), 'no X1: ' + res);
  G(r.w, 'verifierDepuisSecours()');
  assert(r.d.getElementById('modalIntegrite').classList.contains('open'), 'report not opened from safe mode');
  r.close();
});

/* ---------------- D4 / P1-012 allocation policy ---------------- */
await test('P1-012a', 'D4: a client payment settles the opening debt first, then the oldest documents', async () => {
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 100, stock: 10 });
  G(w, 'openClientModal()'); set(d, 'cNom', 'Ali'); set(d, 'cSolde', 30); await G(w, 'enregistrerClient()');
  const C = G(w, "CLIENTS.find(c=>c.nom==='Ali').id");
  const V = (await vendre(w, d, C, [{ p: P, q: 1, pu: 100 }], 'credit')).id; await closeRecu(w);
  G(w, `openClientDetail('${C}')`); set(d, 'cdPaiement', 50); await G(w, 'encaisserPaiementClient()'); await tick(30);
  const db = await dumpDB(browser.idb); const c = db.clients[0]; const v = db.ventes.find((x) => x.id === V);
  const m = db.caisse.find((x) => x.lien && x.lien.type === 'client');
  assert(c.soldeInitial === 0 && v.montantPaye === 20 && c.solde === 80, `soldeInitial ${c.soldeInitial}, sale paid ${v.montantPaye}, solde ${c.solde}`);
  assert(m.lien.initial === 30 && m.lien.repartition[V] === 20, 'movement allocation: ' + JSON.stringify(m.lien));
  assert(errorsOnly(w).length === 0, 'integrity: ' + errorsOnly(w));
  r.close();
});
await test('P1-012b', 'D4: a return on a paid sale first pays the client\'s other open debt; only the excess is refunded in cash', async () => {
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 50, stock: 10 }); const C = await newClient(w, d, 'C');
  const V0 = (await vendre(w, d, C, [{ p: P, q: 2, pu: 50 }], 'comptant', 100)).id; await closeRecu(w);
  const V1 = (await vendre(w, d, C, [{ p: P, q: 1, pu: 30 }], 'credit')).id; await closeRecu(w);
  // return 1 (50): offsets V1 (30), refunds 20
  G(w, `openVenteDetail('${V0}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()'); await tick(30);
  let db = await dumpDB(browser.idb);
  const v0 = db.ventes.find((x) => x.id === V0), v1 = db.ventes.find((x) => x.id === V1);
  const refunds = db.caisse.filter((m) => m.lien && m.lien.type === 'retourVente').reduce((s, m) => s + m.montant, 0);
  assert(v1.montantPaye === 30 && v1.payeParAvoir === 30, 'V1 not settled by the return: ' + JSON.stringify(v1));
  assert(refunds === 20, 'cash refund ' + refunds + ' (expected 20)');
  assert(v0.montantRembourse === 50 && v0.montantCompense === 30, 'V0 fields: ' + JSON.stringify(v0));
  assert(db.clients[0].solde === 0, 'client solde ' + db.clients[0].solde);
  assert(db.retoursVente[0].compense === 30, 'return record lacks compense');
  assert(errorsOnly(w).length === 0, 'integrity: ' + errorsOnly(w));
  assert(G(w, "soldeCaisseActuel()") === 80, 'cash balance ' + G(w, 'soldeCaisseActuel()'));
  r.close();
});
await test('P1-012c', 'D4 on purchases: returning goods to a supplier first reduces what we still owe them', async () => {
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 20, stock: 0 }); const F = await newFournisseur(w, d, 'F');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  const A0 = (await acheter(w, d, F, [{ p: P, q: 4, pu: 10 }], 40)).id;
  const A1 = (await acheter(w, d, F, [{ p: P, q: 3, pu: 10 }], 0)).id;
  G(w, `openAchatDetail('${A0}')`); set(d, 'adQte_0', 2); await G(w, 'validerRetourAchat()'); await tick(30);
  const db = await dumpDB(browser.idb);
  const a1 = db.achats.find((x) => x.id === A1);
  const cashIn = db.caisse.filter((m) => m.lien && m.lien.type === 'retourAchat').reduce((s, m) => s + m.montant, 0);
  assert(a1.montantPaye === 20 && cashIn === 0 && db.fournisseurs[0].solde === 10, `A1 paid ${a1.montantPaye}, cash in ${cashIn}, owed ${db.fournisseurs[0].solde}`);
  assert(errorsOnly(w).length === 0, 'integrity: ' + errorsOnly(w));
  r.close();
});
await test('P1-012d', 'D4 round trip: export → import keeps the new allocation fields valid', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 50, stock: 10 }); const C = await newClient(w, d, 'C');
  const V0 = (await vendre(w, d, C, [{ p: P, q: 2, pu: 50 }], 'comptant', 100)).id; await closeRecu(w);
  await vendre(w, d, C, [{ p: P, q: 1, pu: 30 }], 'credit'); await closeRecu(w);
  G(w, `openVenteDetail('${V0}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()'); await tick(30);
  G(w, `openClientDetail(CLIENTS[0].id)`);
  const errs = G(w, 'validerSchemaImport(JSON.parse(JSON.stringify(donneesExport())))');
  assert(errs.length === 0, 'own export rejected: ' + errs.join(' | '));
  r.close();
});

/* ---------------- P1-006 backup reminder and storage status ---------------- */
await test('P1-006', 'backup reminder: shown with data and no backup, cleared by export, 3-day rule when storage is not protected', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { produits: [{ id: 'p1', nom: 'Riz', prixAchat: 1, prixVente: 2, stock: 3 }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  let r = await boot(repo, { browser: br });
  assert(r.d.getElementById('rappelSauvegarde').classList.contains('show'), 'no reminder without any backup');
  await G(r.w, 'exporterDonnees()'); await tick(30);
  assert(!r.d.getElementById('rappelSauvegarde').classList.contains('show'), 'reminder still shown after export');
  let db = await dumpDB(br.idb);
  assert(db.parametres[0].derniereSauvegarde, 'last backup date not stored');
  r.close();
  r = await boot(repo, { browser: br });
  assert(!r.d.getElementById('rappelSauvegarde').classList.contains('show'), 'reminder shown right after a backup');
  assert(/stockage|storage|sauvegarde|backup/i.test(r.d.getElementById('etatSauvegarde').textContent), 'no backup status line');
  r.close();
  // 4 days old backup + storage not persisted → reminder with the eviction warning
  db = await dumpDB(br.idb);
  await seedDB(br.idb, { parametres: [Object.assign(db.parametres[0], { derniereSauvegarde: today(4) })] });
  const storage = { persisted: async () => false, persist: async () => false };
  r = await boot(repo, { browser: br, seed: (w) => Object.defineProperty(w.navigator, 'storage', { value: storage, configurable: true }) });
  await tick(30);
  assert(r.d.getElementById('rappelSauvegarde').classList.contains('show'), 'no reminder after 4 days on unprotected storage');
  assert(G(r.w, "document.getElementById('rappelSauvegardeTexte').textContent.includes(t('stockage_non_protege'))"), 'eviction warning missing');
  G(r.w, 'reporterRappelSauvegarde()');
  assert(!r.d.getElementById('rappelSauvegarde').classList.contains('show'), '"Later" did not hide it');
  r.close();
});

/* ---------------- P1-015 ids ---------------- */
await test('P1-015', 'uid(): no duplicates in 200 000 tight-loop calls, valid for import', async () => {
  const r = await boot(repo);
  const res = G(r.w, '(()=>{ const s=new Set(); let dup=0, bad=0; for(let i=0;i<2e5;i++){ const u=uid(); if(s.has(u)) dup++; s.add(u); if(!ID_OK.test(u)) bad++; } return {dup, bad}; })()');
  assert(res.dup === 0 && res.bad === 0, JSON.stringify(res));
  r.close();
});

for (const [id, name, st, why] of results) console.log(`${st.padEnd(5)} ${id.padEnd(8)} ${name}${why ? '\n        → ' + why : ''}`);
const failed = results.filter((x) => x[2] !== 'PASS').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
