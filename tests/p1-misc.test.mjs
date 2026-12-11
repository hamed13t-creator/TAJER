// P1: atomicity under request errors, in-tab concurrency, ids, integrity-checker robustness,
// migration idempotence, load failure at boot, large-import cost, prototype keys.
// Usage: node tests/p1-misc.test.mjs [repo=..]
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, vendre } from './harness.mjs';
import FDBObjectStore from 'fake-indexeddb/lib/FDBObjectStore';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = {};
const unhandled = []; process.on('unhandledRejection', (e) => unhandled.push(String(e && e.message || e).slice(0, 120)));
const today = () => new Date().toISOString();

// A. atomicWrite: an asynchronous request error inside a multi-store transaction
{
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 10 }); const C = await newClient(w, d, 'C');
  const V = (await vendre(w, d, C, [{ p: P, q: 2, pu: 10 }], 'credit')).id;
  const put = FDBObjectStore.prototype.put;
  FDBObjectStore.prototype.put = function (v, k) { return this.name === 'clients' ? this.add(v, k) : put.call(this, v, k); }; // ConstraintError, async
  G(w, `openVenteDetail('${V}')`); set(d, 'vdMontantPaiement', 5);
  await G(w, 'payerVenteDepuisHistorique()'); await tick(80);
  FDBObjectStore.prototype.put = put;
  const db = await dumpDB(browser.idb);
  out.A_partialCommit = { venteMontantPayeInDB: db.ventes.find((x) => x.id === V).montantPaye, caisseRowsInDB: db.caisse.length, clientSoldeInDB: db.clients[0].solde,
    memory: { montantPaye: G(w, `VENTES.find(x=>x.id==='${V}').montantPaye`), solde: G(w, 'CLIENTS[0].solde'), caisse: G(w, 'CAISSE.length') }, toast: d.getElementById('toast').textContent };
  r.close();
}
// B. two operations in flight on the same sale (payment button + return button), no await between taps
{
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 10 }); const C = await newClient(w, d, 'C');
  const V = (await vendre(w, d, C, [{ p: P, q: 3, pu: 10 }], 'credit')).id;
  G(w, `openVenteDetail('${V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdMontantPaiement', 10); set(d, 'vdQte_0', 1);
  const p1 = G(w, 'payerVenteDepuisHistorique()'); const p2 = G(w, 'validerRetourVente()');
  await Promise.all([p1, p2]); await tick(80);
  const db = await dumpDB(browser.idb);
  const v = db.ventes[0];
  out.B_concurrentOps = { montantPaye: v.montantPaye, qteRetournee: v.items[0].qteRetournee, retours: db.retoursVente.length, caissePaiements: db.caisse.filter((m) => m.lien && m.lien.type === 'client').reduce((s, m) => s + m.montant, 0),
    clientSolde: db.clients[0].solde, expected: 'paid 10 + returned 1 (10) → montantPaye 10, qteRetournee 1, solde 10', integrity: G(w, 'verifierIntegrite().map(x=>x.code)') };
  r.close();
}
// C. uid(): collisions and length over 1e6 calls in a tight loop
{
  const r = await boot(repo); const { w } = r;
  out.C_uid = G(w, `(()=>{ const s=new Set(); let dup=0, short=0; for(let i=0;i<1e6;i++){ const u=uid(); if(s.has(u)) dup++; s.add(u); if(u.length<13) short++; } return {calls:1e6, duplicates:dup, shorterThan13:short}; })()`);
  r.close();
}
// D. integrity checker on structurally corrupt records (what safe mode offers to run)
{
  const br = newBrowser();
  await seedDB(br.idb, { ventes: [{ id: 'v1', date: today(), clientId: null, items: 5, total: 5, montantPaye: 0, numero: 'V-1' }],
    retoursVente: [{ id: 'r1', venteId: 'v1', items: null, montant: 1 }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br });
  let res; try { res = G(r.w, 'verifierIntegrite().map(x=>x.code)'); } catch (e) { res = 'THROWS: ' + e.message; }
  G(r.w, 'verifierDepuisSecours()');
  out.D_integrityOnCorrupt = { verifierIntegrite: res, safeModeBanner: r.d.getElementById('modeSecours').classList.contains('show'), toast: r.d.getElementById('toast').textContent };
  r.close();
}
// E. data migrations v4/v5: idempotence (run twice from version 3)
{
  const br = newBrowser();
  await seedDB(br.idb, {
    clients: [{ id: 'c1', nom: 'A', solde: 130 }], produits: [{ id: 'p1', nom: 'P', stock: 5, prixAchat: 1, prixVente: 10 }],
    ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ produitId: 'p1', nom: 'P', qte: 10, prixVente: 10, qteRetournee: 2 }], total: 100, montantPaye: 50, numero: 'V-1' }],
    retoursVente: [{ id: 'r1', date: today(), venteId: 'v1', clientId: 'c1', items: [{ produitId: 'p1', nom: 'P', qte: 2, prixVente: 10 }], montant: 20 }],
    caisse: [{ id: 'm1', date: today(), type: 'sortie', montant: 20, lien: { type: 'retourVente', id: 'v1' } }],
    parametres: [{ id: 'parametres', versionDonnees: 3 }],
  });
  const r = await boot(repo, { browser: br });
  const once = await dumpDB(br.idb);
  G(r.w, 'PARAMETRES.versionDonnees = 3'); await G(r.w, 'migrerDonnees()');
  const twice = await dumpDB(br.idb);
  out.E_migrations = { afterFirst: { soldeInitial: once.clients[0].soldeInitial, montantRembourse: once.ventes[0].montantRembourse },
    idempotent: JSON.stringify(once.clients) === JSON.stringify(twice.clients) && JSON.stringify(once.ventes) === JSON.stringify(twice.ventes),
    integrity: G(r.w, 'verifierIntegrite().map(x=>x.code)') };
  r.close();
}
// F. load failure at boot (one getAll fails) on data still at versionDonnees 3
{
  const br = newBrowser();
  await seedDB(br.idb, { clients: [{ id: 'c1', nom: 'A', solde: 50 }], ventes: [{ id: 'v1', date: today(), clientId: 'c1', items: [{ nom: 'X', qte: 1, prixVente: 50 }], total: 50, montantPaye: 0, numero: 'V-1' }],
    parametres: [{ id: 'parametres', versionDonnees: 3, devise: 'DA', langue: 'en', multiVendeur: true, seuilDefaut: 2 }] });
  const getAll = FDBObjectStore.prototype.getAll; let once = true;
  FDBObjectStore.prototype.getAll = function () { if (this.name === 'caisse' && once) { once = false; throw new DOMException('simulated read failure', 'UnknownError'); } return getAll.apply(this, arguments); };
  const r = await boot(repo, { browser: br });
  FDBObjectStore.prototype.getAll = getAll;
  const memVentes = G(r.w, 'VENTES.length');
  let canWrite; try { await G(r.w, "put('vendeurs',{id:'zz',nom:'x',actif:true})"); canWrite = true; } catch { canWrite = false; }
  const db = await dumpDB(br.idb);
  const toastF = r.d.getElementById('toast').textContent;
  r.close();
  const r2 = await boot(repo, { browser: br });
  out.F_loadFailure = { toast: toastF, ventesInMemoryAfterFailedLoad: memVentes, writesStillAllowed: canWrite,
    persistedVersionDonnees: db.parametres[0].versionDonnees, persistedSettings: { devise: db.parametres[0].devise, langue: db.parametres[0].langue, multiVendeur: db.parametres[0].multiVendeur, seuilDefaut: db.parametres[0].seuilDefaut }, soldeInitialAfterNextBoot: G(r2.w, 'CLIENTS[0].soldeInitial'), integrityNextBoot: G(r2.w, 'verifierIntegrite().map(x=>x.code)') };
  r2.close();
}
// G. large backup: size, parse + validation time (100k sales, 2k products, 1k clients)
{
  const r = await boot(repo); const { w } = r;
  const produits = Array.from({ length: 2000 }, (_, i) => ({ id: 'p' + i, nom: 'Produit ' + i, prixAchat: 1, prixVente: 2, stock: 100, unite: 'piece' }));
  const clients = Array.from({ length: 1000 }, (_, i) => ({ id: 'c' + i, nom: 'Client ' + i, solde: 0, soldeInitial: 0 }));
  const ventes = Array.from({ length: 100000 }, (_, i) => ({ id: 'v' + i, date: new Date(Date.now() - i * 60000).toISOString(), clientId: 'c' + (i % 1000), items: [{ produitId: 'p' + (i % 2000), nom: 'Produit', qte: 2, prixVente: 2, prixAchat: 1, unite: 'piece' }, { produitId: 'p' + ((i + 1) % 2000), nom: 'Produit', qte: 1, prixVente: 2, prixAchat: 1, unite: 'piece' }], total: 6, montantPaye: 6, numero: 'V-' + i, mode: 'comptant' }));
  const text = JSON.stringify({ produits, clients, ventes }, null, 2);
  const t0 = performance.now(); const data = JSON.parse(text); const t1 = performance.now();
  const errs = G(w, 'validerSchemaImport')(data); const t2 = performance.now();
  out.G_largeImport = { sizeMB: +(text.length / 1e6).toFixed(1), parseMs: Math.round(t1 - t0), validateMs: Math.round(t2 - t1), errors: errs.length, note: 'desktop CPU; expect ~5-10x on a low-end Android' };
  r.close();
}
// H. prototype keys inside store records survive import without polluting prototypes
{
  const r = await boot(repo); const { w } = r;
  const text = '{"produits":[{"id":"p1","nom":"P","__proto__":{"polluted":1},"constructor":{"prototype":{"x":1}}}],"clients":[],"ventes":[]}';
  await G(w, 'importerDonnees')({ target: { files: [{ text: async () => text }], value: 'x' } }); await tick(60);
  out.H_protoKeys = { objectProtoPolluted: G(w, '({}).polluted') === 1 || G(w, 'Object.prototype.x') === 1, produitProtoChanged: G(w, 'Object.getPrototypeOf(PRODUITS[0]) !== Object.prototype'), imported: G(w, 'PRODUITS.length') };
  r.close();
}
// I. orphans: delete a client we owe money to (negative balance), and a client whose paid sale is later returned
{
  const r = await boot(repo); const { w, d, browser } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 10 });
  const A = await newClient(w, d, 'Avance'); const B = await newClient(w, d, 'Paye');
  G(w, `(()=>{ const c=CLIENTS.find(x=>x.id==='${A}'); c.solde=-40; c.soldeInitial=-40; return put('clients', c); })()`); await tick(30);
  const Vx = await vendre(w, d, B, [{ p: P, q: 2, pu: 10 }], 'comptant', 20); if (!Vx) throw new Error('sale not created: ' + d.getElementById('toast').textContent); const V = Vx.id;
  for (const id of [A, B]) { G(w, `window._currentClientId='${id}'`); await G(w, 'supprimerClient()'); await tick(30); }
  const afterDelete = (await dumpDB(browser.idb)).clients.map((c) => c.nom);
  G(w, `openVenteDetail('${V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1);
  let err = null; try { await G(w, 'validerRetourVente()'); } catch (e) { err = e.message; } await tick(60);
  const db = await dumpDB(browser.idb);
  out.I_orphans = { clientsLeft: afterDelete, advanceOf40Deleted: !afterDelete.includes('Avance'), returnOnOrphanSale: { thrown: err, retours: db.retoursVente.length, refund: db.caisse.filter((m) => m.lien && m.lien.type === 'retourVente').reduce((s, m) => s + m.montant, 0), clientRecreated: db.clients.map((c) => c.nom), toast: d.getElementById('toast').textContent },
    integrity: G(w, 'verifierIntegrite().map(x=>x.code)') };
  r.close();
}
out.unhandled = unhandled;
console.log(JSON.stringify(out, null, 1));
process.exit(0);
