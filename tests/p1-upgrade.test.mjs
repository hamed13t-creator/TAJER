// P1: upgrade paths. Real data is produced by OLD app versions (their own code, driven through
// their UI functions), then the CURRENT app opens the same IndexedDB.
// Usage: node tests/p1-upgrade.test.mjs [repo=..] [oldDir=/home/user/old]
//   oldDir/<commit>/index.html (+ i18n/) extracted with `git show <commit>:index.html`.
import { boot, newBrowser, dumpDB, tick, G } from './harness.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = process.argv[2] || path.join(here, '..');
const oldDir = process.argv[3] || '/home/user/old';
const VERSIONS = [
  ['20bb2ba', 'DB v2, Jul 2026'], ['ab6b434', 'DB v3, Aug 17'], ['2ffd7bc', 'DB v3, Aug 29'], ['682e418', 'DB v3 + data v5, Nov 13'],
].filter(([c]) => fs.existsSync(path.join(oldDir, c, 'index.html')));

const S = (d, id, v) => { const e = d.getElementById(id); if (e) e.value = v; return !!e; };
const has = (w, f) => G(w, `typeof ${f}==='function'`);
const call = async (w, expr) => { try { return await G(w, expr); } catch (e) { return 'ERR ' + e.message; } };

async function scenario(w, d) {
  const prod = async (nom, pa, pv, stock) => {
    await call(w, 'openProduitModal()'); S(d, 'pNom', nom); S(d, 'pPrixAchat', pa); S(d, 'pPrixVente', pv); S(d, 'pStock', stock);
    await call(w, 'enregistrerProduit()'); return G(w, `PRODUITS.find(p=>p.nom==='${nom}').id`);
  };
  const cli = async (nom, solde) => {
    await call(w, 'openClientModal()'); S(d, 'cNom', nom); S(d, 'cSolde', solde); await call(w, 'enregistrerClient()');
    return G(w, `CLIENTS.find(c=>c.nom==='${nom}').id`);
  };
  const vente = async (c, lignes, mode, paye) => {
    await call(w, 'ouvrirModalVente()');
    if (has(w, 'choisirClientVente')) await call(w, `choisirClientVente('${c}')`); else S(d, 'venteClient', c);
    for (const [p, q, pu] of lignes) { if (has(w, 'setVenteTypeProduit')) await call(w, "setVenteTypeProduit('stock')"); S(d, 'venteProduitSelect', p); S(d, 'venteQte', q); S(d, 'ventePU', pu); await call(w, 'ajouterLigneVente()'); }
    await call(w, `setModePaiement('${mode}')`); S(d, 'venteMontantPaye', paye);
    if (has(w, 'majStatutPaiementVente')) await call(w, 'majStatutPaiementVente()');
    await call(w, 'validerVente()'); await tick(120);
    if (has(w, 'closeModal')) await call(w, "closeModal('modalRecu')");
    return G(w, 'VENTES[VENTES.length-1].id');
  };
  const P1 = await prod('Riz', 50, 100, 20), P2 = await prod('Huile', 10, 25, 50);
  const A = await cli('Ali', 30), B = await cli('Badr', 0);
  await call(w, 'openFournisseurModal()'); S(d, 'fNom', 'Gros'); await call(w, 'enregistrerFournisseur()');
  const F = G(w, "FOURNISSEURS[0].id");
  const vA1 = await vente(A, [[P1, 2, 100]], 'credit', 0);
  await vente(A, [[P2, 4, 25]], 'comptant', 100);
  await vente(B, [[P1, 1, 100]], 'comptant', 40);
  await call(w, `openClientDetail('${A}')`); S(d, 'cdPaiement', 120); await call(w, 'encaisserPaiementClient()');
  await call(w, `openVenteDetail('${vA1}')`); if (has(w, 'setVdLignesMode')) await call(w, "setVdLignesMode('retour')");
  S(d, 'vdQte_0', 1); await call(w, 'validerRetourVente()');
  if (has(w, 'switchAchatsTab')) await call(w, "switchView('achats'); switchAchatsTab('nouvel')");
  S(d, 'achatFournisseur', F); S(d, 'achatProduitSelect', P2); S(d, 'achatQte', 10); S(d, 'achatPU', 10); await call(w, 'ajouterLigneAchat()');
  S(d, 'achatMontantPaye', 50); await call(w, 'validerAchat()');
  await call(w, `openFournisseurDetail('${F}')`); S(d, 'fdPaiement', 30); await call(w, 'payerFournisseur()');
  await call(w, 'openMouvementModal()'); S(d, 'mvtCategorie', 'investissement'); S(d, 'mvtMontant', 1000); await call(w, 'enregistrerMouvement()');
  return { P1, P2, A, B, F };
}
// Independent oracle for the scenario above (what the shop owner actually owes / is owed)
const ORACLE = { soldeA: 30 + 200 - 120 - 100, soldeB: 60, soldeF: 100 - 50 - 30, stockP1: 20 - 2 - 1 + 1, stockP2: 50 - 4 + 10, caisse: 100 + 40 + 120 - 50 - 30 + 1000 };

const rows = [];
let current = null;
for (const [commit, label] of VERSIONS) {
  const br = newBrowser();
  const old = await boot(path.join(oldDir, commit), { browser: br });
  const ids = await scenario(old.w, old.d);
  const before = await dumpDB(br.idb);
  const oldErrors = old.errors.length;
  old.close();
  const cur = await boot(repo, { browser: br });
  const w = cur.w;
  const after = await dumpDB(br.idb);
  const count = (db) => Object.fromEntries(Object.entries(db).map(([k, v]) => [k, v.length]));
  const lost = Object.entries(count(before)).filter(([k, n]) => (count(after)[k] || 0) < n).map(([k]) => k);
  const integ = G(w, 'verifierIntegrite().map(r=>r.code+":"+r.store+":"+(r.info&&r.info.attendu!=null?r.info.attendu:""))');
  const x = (id, store) => G(w, `(${store}.find(o=>o.id==='${id}')||{})`);
  const attenduA = G(w, `(CLIENTS.find(c=>c.id==='${ids.A}').soldeInitial||0) + (restantParTiers(DOC.vente).get('${ids.A}')||0)`);
  const attenduF = G(w, `(FOURNISSEURS.find(c=>c.id==='${ids.F}').soldeInitial||0) + (restantParTiers(DOC.achat).get('${ids.F}')||0)`);
  rows.push({
    version: `${commit} (${label})`, booted: cur.booted, oldPageErrors: oldErrors, storesLostRecords: lost,
    soldeA: [x(ids.A, 'CLIENTS').solde, ORACLE.soldeA], soldeB: [x(ids.B, 'CLIENTS').solde, ORACLE.soldeB], soldeF: [x(ids.F, 'FOURNISSEURS').solde, ORACLE.soldeF],
    stock: [[x(ids.P1, 'PRODUITS').stock, ORACLE.stockP1], [x(ids.P2, 'PRODUITS').stock, ORACLE.stockP2]],
    caisse: [G(w, 'soldeCaisseActuel()'), ORACLE.caisse],
    versionDonnees: G(w, 'PARAMETRES.versionDonnees'),
    integrity: integ,
    alignerWouldSet: { A: attenduA, F: attenduF },
    // P1-001: actually press "Aligner" on both tiers (confirm accepted) and read the stored balances back
    afterAligner: await (async () => { await G(w, `alignerSolde('clients','${ids.A}')`); await G(w, `alignerSolde('fournisseurs','${ids.F}')`); await tick(40);
      const db = await dumpDB(br.idb); return { A: db.clients.find((c) => c.id === ids.A).solde, F: db.fournisseurs.find((f) => f.id === ids.F).solde }; })(),
  });
  cur.close();
}
// The current build itself, on a fresh database: must match the oracle exactly (D4: oldest debt first).
{
  const r = await boot(repo);
  await scenario(r.w, r.d);
  const ids = { A: G(r.w, "CLIENTS.find(c=>c.nom==='Ali').id"), B: G(r.w, "CLIENTS.find(c=>c.nom==='Badr').id"), F: G(r.w, 'FOURNISSEURS[0].id'),
    P1: G(r.w, "PRODUITS.find(p=>p.nom==='Riz').id"), P2: G(r.w, "PRODUITS.find(p=>p.nom==='Huile').id") };
  const x = (id, store) => G(r.w, `(${store}.find(o=>o.id==='${id}')||{})`);
  current = { soldeA: x(ids.A, 'CLIENTS').solde, soldeB: x(ids.B, 'CLIENTS').solde, soldeF: x(ids.F, 'FOURNISSEURS').solde,
    stockP1: x(ids.P1, 'PRODUITS').stock, stockP2: x(ids.P2, 'PRODUITS').stock, caisse: G(r.w, 'soldeCaisseActuel()'),
    integrity: G(r.w, 'verifierIntegrite().map(r=>r.code)') };
  r.close();
}
console.log(JSON.stringify(rows, null, 1));
console.log('current build, fresh DB:', JSON.stringify(current));
// Assertions: no data lost, boots, balances preserved, and "Aligner" (T2 repair) never moves a balance away from the oracle
const fails = [];
for (const r of rows) {
  if (!r.booted) fails.push(r.version + ': did not boot');
  if (r.storesLostRecords.length) fails.push(r.version + ': lost records in ' + r.storesLostRecords);
  // The old build's recorded balances are the truth for its own data (its policy at the time). Upgrading must not
  // flag them as errors, and "Aligner" must leave them unchanged.
  if (r.integrity.some((c) => c.startsWith('T2'))) fails.push(`${r.version}: T2 error on a correct balance (${r.integrity})`);
  if (r.afterAligner.A !== r.soldeA[0] || r.afterAligner.F !== r.soldeF[0])
    fails.push(`${r.version}: "Aligner" changed A ${r.soldeA[0]}→${r.afterAligner.A}, F ${r.soldeF[0]}→${r.afterAligner.F}`);
}
for (const k of ['soldeA', 'soldeB', 'soldeF', 'stockP1', 'stockP2', 'caisse'])
  if (current[k] !== ORACLE[k]) fails.push(`current build: ${k} = ${current[k]}, oracle ${ORACLE[k]}`);
if (current.integrity.length) fails.push('current build: integrity ' + current.integrity);
console.log(fails.length ? 'FAIL\n' + fails.join('\n') : 'PASS');
process.exit(fails.length ? 1 : 0);
