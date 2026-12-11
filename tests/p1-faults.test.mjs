// P1: fault injection on every write site + closed-DB (versionchange) + load failure at boot.
// For each user operation: build a fresh shop, prepare the UI, make the NEXT readwrite transaction(s)
// abort (as QuotaExceeded / disk errors do), run the operation, then check:
//   (1) the database is unchanged, (2) in-memory state == database, (3) the user saw an error, (4) no unhandled rejection.
// Usage: node tests/p1-faults.test.mjs [repo=..] [--mode=abort|closed]
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import FDBDatabase from 'fake-indexeddb/lib/FDBDatabase';
import FDBObjectStore from 'fake-indexeddb/lib/FDBObjectStore';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = process.argv.find((a, i) => i >= 2 && !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODE = (process.argv.find((a) => a.startsWith('--mode=')) || '--mode=abort').slice(7);

// ---- injection: abort every readwrite transaction while FAIL is on ----
let FAIL = false;
const T = FDBDatabase.prototype.transaction;
FDBDatabase.prototype.transaction = function (names, mode) {
  const tx = T.apply(this, arguments);
  if (FAIL && mode === 'readwrite') queueMicrotask(() => { try { tx.abort(); } catch (e) {} });
  return tx;
};
const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.message || e).slice(0, 100)));

const STORES = { produits: 'PRODUITS', clients: 'CLIENTS', fournisseurs: 'FOURNISSEURS', ventes: 'VENTES', achats: 'ACHATS', caisse: 'CAISSE', retoursVente: 'RETOURS_VENTE', retoursAchat: 'RETOURS_ACHAT', vendeurs: 'VENDEURS' };
const norm = (a) => JSON.stringify((a || []).slice().sort((x, y) => (x.id < y.id ? -1 : 1)));
async function divergence(w, idb) {
  const db = await dumpDB(idb); const out = [];
  for (const [s, v] of Object.entries(STORES)) if (norm(db[s]) !== norm(JSON.parse(JSON.stringify(G(w, v))))) out.push(s);
  const p = (db.parametres || [])[0] || {}; const mem = JSON.parse(JSON.stringify(G(w, 'PARAMETRES')));
  for (const k of ['devise', 'multiVendeur', 'vibration', 'langue', 'theme', 'seuilDefaut']) if (p[k] !== undefined && JSON.stringify(p[k]) !== JSON.stringify(mem[k])) { out.push('parametres.' + k); break; }
  return { db, out };
}
async function shop() {
  const r = await boot(repo);
  const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 5, pv: 10, stock: 50 });
  const C = await newClient(w, d, 'C'); const C2 = await newClient(w, d, 'C2');
  const F = await newFournisseur(w, d, 'F');
  const V = (await vendre(w, d, C, [{ p: P, q: 3, pu: 10 }], 'credit')).id;
  const V2 = (await vendre(w, d, C, [{ p: P, q: 1, pu: 10 }], 'comptant', 10)).id;
  const A = (await acheter(w, d, F, [{ p: P, q: 4, pu: 5 }], 0)).id;
  G(w, 'openMouvementModal()'); set(d, 'mvtMontant', 100); await G(w, 'enregistrerMouvement()');
  const M = G(w, 'CAISSE.find(m=>!m.lien).id');
  set(d, 'nouveauVendeurNom', 'S'); await G(w, 'ajouterVendeur()'); const S = G(w, 'VENDEURS[0].id');
  await tick(150); G(w, "closeModal('modalRecu')");
  return { ...r, ids: { P, C, C2, F, V, V2, A, M, S } };
}
const OPS = [
  ['enregistrerProduit (new)', (w, d) => { G(w, 'openProduitModal()'); set(d, 'pNom', 'Neuf'); set(d, 'pPrixVente', 3); }, 'enregistrerProduit()'],
  ['enregistrerProduit (edit stock)', (w, d, i) => { G(w, `openProduitModal('${i.P}')`); set(d, 'pStock', 7); }, 'enregistrerProduit()'],
  ['supprimerProduit', (w) => { G(w, "openProduitModal(PRODUITS.find(p=>p.nom==='X').id)"); }, null, async (w, d) => { G(w, 'openProduitModal()'); set(d, 'pNom', 'X'); await G(w, 'enregistrerProduit()'); }, 'supprimerProduit()'],
  ['enregistrerClient (new)', (w, d) => { G(w, 'openClientModal()'); set(d, 'cNom', 'Nv'); }, 'enregistrerClient()'],
  ['enregistrerClient (edit)', (w, d, i) => { G(w, `openClientModal('${i.C2}')`); set(d, 'cTel', '0555'); }, 'enregistrerClient()'],
  ['supprimerClient', (w, d, i) => { G(w, `openClientDetail('${i.C2}')`); }, 'supprimerClient()'],
  ['enregistrerFournisseur (edit)', (w, d, i) => { G(w, `openFournisseurModal('${i.F}')`); set(d, 'fTel', '0666'); }, 'enregistrerFournisseur()'],
  ['validerVente', (w, d, i) => { G(w, 'ouvrirModalVente()'); G(w, `choisirClientVente('${i.C}')`); set(d, 'venteProduitSelect', i.P); set(d, 'venteQte', 2); set(d, 'ventePU', 10); G(w, 'ajouterLigneVente()'); G(w, "setModePaiement('comptant')"); set(d, 'venteMontantPaye', 5); G(w, 'majStatutPaiementVente()'); }, 'validerVente()'],
  ['validerAchat', (w, d, i) => { set(d, 'achatFournisseur', i.F); set(d, 'achatProduitSelect', i.P); set(d, 'achatQte', 2); set(d, 'achatPU', 5); G(w, 'ajouterLigneAchat()'); set(d, 'achatMontantPaye', 4); }, 'validerAchat()'],
  ['encaisserPaiementClient (FIFO)', (w, d, i) => { G(w, `openClientDetail('${i.C}')`); set(d, 'cdPaiement', 12); }, 'encaisserPaiementClient()'],
  ['payerFournisseur', (w, d, i) => { G(w, `openFournisseurDetail('${i.F}')`); set(d, 'fdPaiement', 5); }, 'payerFournisseur()'],
  ['payerVenteDepuisHistorique', (w, d, i) => { G(w, `openVenteDetail('${i.V}')`); set(d, 'vdMontantPaiement', 4); }, 'payerVenteDepuisHistorique()'],
  ['validerRetourVente', (w, d, i) => { G(w, `openVenteDetail('${i.V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); }, 'validerRetourVente()'],
  ['enregistrerModifLigneVente', (w, d, i) => { G(w, `openVenteDetail('${i.V}')`); G(w, "setVdLignesMode('modifier')"); set(d, 'vdEditQte_0', 2); }, 'enregistrerModifLigneVente(0)'],
  ['ajouterProduitAVente', (w, d, i) => { G(w, `openVenteDetail('${i.V}')`); set(d, 'vdProduitSelect', i.P); set(d, 'vdAjoutQte', 1); set(d, 'vdAjoutPU', 10); }, 'ajouterProduitAVente()'],
  ['supprimerVente', (w, d, i) => { G(w, `openVenteDetail('${i.V2}')`); }, 'supprimerVente()'],
  ['validerRetourAchat', (w, d, i) => { G(w, `openAchatDetail('${i.A}')`); set(d, 'adQte_0', 1); }, 'validerRetourAchat()'],
  ['supprimerAchat', (w, d, i) => { G(w, `openAchatDetail('${i.A}')`); }, 'supprimerAchat()'],
  ['enregistrerMouvement', (w, d) => { G(w, 'openMouvementModal()'); set(d, 'mvtMontant', 9); }, 'enregistrerMouvement()'],
  ['enregistrerModifMouvement', (w, d, i) => { G(w, `openMouvementDetail('${i.M}')`); set(d, 'mvdMontant', 42); }, 'enregistrerModifMouvement()'],
  ['supprimerMouvement', (w, d, i) => { G(w, `openMouvementDetail('${i.M}')`); }, 'supprimerMouvement()'],
  ['ajouterVendeur', (w, d) => { set(d, 'nouveauVendeurNom', 'S2'); }, 'ajouterVendeur()'],
  ['toggleVendeurActif', () => {}, (i) => `toggleVendeurActif('${i.S}')`],
  ['supprimerVendeur', () => {}, (i) => `supprimerVendeur('${i.S}')`],
  ['majParametre(devise)', () => {}, "majParametre('devise','DZD')"],
  ['alignerSolde (T2)', () => {}, (i) => `alignerSolde('clients','${i.C}')`],
  ['importerDonnees', () => {}, 'IMPORT'],
];

const rows = [];
for (const op of OPS) {
  const [name, prep] = op;
  let pre2 = null, expr = op[2];
  if (op.length === 5) { pre2 = op[3]; expr = op[4]; }
  const r = await shop(); const { w, d, browser, ids } = r;
  if (name.startsWith('alignerSolde')) { const db0 = await dumpDB(browser.idb); const c = db0.clients.find((x) => x.id === ids.C); c.solde = 1; G(w, `CLIENTS.find(x=>x.id==='${ids.C}').solde=1`); await seedDB(browser.idb, { clients: [c] }); }
  if (pre2) await pre2(w, d, ids);
  prep(w, d, ids);
  const toast = d.getElementById('toast'); toast.textContent = '';
  const before = await dumpDB(browser.idb);
  const u0 = unhandled.length;
  if (MODE === 'closed') G(w, 'db.close()'); else FAIL = true;
  try {
    if (expr === 'IMPORT') {
      const text = JSON.stringify({ produits: [], clients: [], ventes: [] });
      await G(w, 'importerDonnees')({ target: { files: [{ text: async () => text }], value: 'x' } });
    } else await G(w, typeof expr === 'function' ? expr(ids) : expr);
  } catch (e) { /* thrown to the caller = also unhandled in the browser */ unhandled.push('thrown: ' + e.message); }
  await tick(80);
  FAIL = false;
  const { db, out } = await divergence(w, browser.idb);
  const changed = Object.keys(STORES).concat('parametres').filter((s) => norm(before[s]) !== norm(db[s]));
  rows.push({ op: name, dbChanged: changed.join(',') || '-', memoryDiverged: out.join(',') || '-', userSaw: toast.textContent.slice(0, 60) || '(nothing)', unhandled: unhandled.length > u0 ? unhandled.slice(u0).join(' | ').slice(0, 60) : '-' });
  r.close();
}
console.log(`mode=${MODE}`);
console.table(rows);
const bad = rows.filter((r) => r.dbChanged !== '-' || r.memoryDiverged !== '-' || r.unhandled !== '-' || r.userSaw === '(nothing)' || /✓/.test(r.userSaw));
console.log(`${rows.length - bad.length}/${rows.length} operations fail safely`);
process.exit(bad.length ? 1 : 0);
