// Regression tests for batch P2-A (+ decision D5). Usage: node tests/p2a.test.mjs [repoPath=..] → exit 0 when all pass.
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = []; const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String(e && e.stack || e).slice(0, 300)));
async function test(id, name, fn) {
  const before = unhandled.length;
  try { await fn(); if (unhandled.length > before) throw new Error('unhandled: ' + unhandled.slice(before).join(' | ')); results.push([id, name, 'PASS']); }
  catch (e) { results.push([id, name, 'FAIL', String(e && e.message || e).slice(0, 500)]); }
}
function assert(c, msg) { if (!c) throw new Error(msg); }
const closeRecu = async (w) => { await tick(150); G(w, "closeModal('modalRecu')"); };
const txt = (d, id) => d.getElementById(id).textContent;
const num = (s) => Number(String(s).replace(/[^\d,.-]/g, '').replace(/\s/g, '').replace(',', '.'));

await test('P2-002a', 'a purchase that is not fully paid needs a supplier', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 10, pv: 20, stock: 0 });
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  await acheter(w, d, null, [{ p: P, q: 10, pu: 10 }], 40);
  assert(G(w, 'ACHATS.length') === 0, 'half-paid purchase without supplier was recorded');
  assert(G(w, 'PRODUITS[0].stock') === 0, 'stock moved');
  G(w, 'panierAchat=[]; renderPanierAchat()');
  await acheter(w, d, null, [{ p: P, q: 2, pu: 10 }], 20);
  assert(G(w, 'ACHATS.length') === 1, 'fully paid purchase without supplier refused');
  r.close();
});
await test('P2-002b', 'an existing half-paid purchase without supplier can be paid from its detail', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { produits: [{ id: 'p1', nom: 'P', prixAchat: 10, prixVente: 20, stock: 10 }],
    achats: [{ id: 'a1', date: new Date().toISOString(), fournisseurId: null, items: [{ produitId: 'p1', nom: 'P', qte: 10, prixAchat: 10 }], total: 100, montantPaye: 40, numero: 'A-1' }],
    caisse: [{ id: 'm1', date: new Date().toISOString(), type: 'sortie', montant: 40, motif: 'Achat A-1', lien: { type: 'achat', id: 'a1' } }],
    parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  G(w, "openAchatDetail('a1')"); set(d, 'adMontantPaiement', 60); await G(w, 'payerAchatDepuisHistorique()'); await tick(20);
  const db = await dumpDB(br.idb);
  assert(db.achats[0].montantPaye === 100, 'purchase not paid: ' + db.achats[0].montantPaye);
  assert(G(w, 'soldeCaisseActuel()') === -100, 'cash ' + G(w, 'soldeCaisseActuel()'));
  assert(G(w, 'verifierIntegrite().length') === 0, 'integrity: ' + G(w, 'verifierIntegrite().map(x=>x.code)'));
  r.close();
});
await test('P2-003', 'stock is re-checked when the sale is validated', async () => {
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 5 }); const C = await newClient(w, d, 'C');
  G(w, 'ouvrirModalVente()'); G(w, `choisirClientVente('${C}')`); set(d, 'venteProduitSelect', P); set(d, 'venteQte', 5); set(d, 'ventePU', 10); G(w, 'ajouterLigneVente()');
  G(w, `openProduitModal('${P}')`); set(d, 'pStock', 2); await G(w, 'enregistrerProduit()');
  G(w, "setModePaiement('credit')"); await G(w, 'validerVente()'); await closeRecu(w);
  assert(G(w, 'VENTES.length') === 0, 'sale committed');
  assert(G(w, 'PRODUITS[0].stock') === 2, 'stock ' + G(w, 'PRODUITS[0].stock'));
  assert(/stock/i.test(txt(d, 'toast')), 'no stock message: ' + txt(d, 'toast'));
  assert(G(w, 'panierVente.length') === 1, 'cart lost');
  r.close();
});
await test('P2-005', 'after a full return, chart and seller ranking agree with revenue (net of returns)', async () => {
  const r = await boot(repo); const { w, d } = r;
  await G(w, "majParametre('multiVendeur', true)"); d.getElementById('nouveauVendeurNom').value = 'S'; await G(w, 'ajouterVendeur()');
  const S = G(w, 'VENDEURS[0].id'); G(w, 'remplirSelectVendeurs()');
  const P = await newProduit(w, d, { nom: 'P', pa: 60, pv: 100, stock: 5 }); const C = await newClient(w, d, 'C');
  G(w, 'ouvrirModalVente()'); set(d, 'venteVendeurSelect', S);
  const V = (await vendre(w, d, C, [{ p: P, q: 2, pu: 100 }], 'comptant', 200)).id; await closeRecu(w);
  G(w, `openVenteDetail('${V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); await G(w, 'validerRetourVente()'); await tick(20);
  G(w, "setPeriode('jour')"); G(w, "setGraphMode('semaine')");
  const ca = num(txt(d, 'statVentes')); const chart = G(w, "calculerDonneesGraph('semaine').values.reduce((s,v)=>s+v,0)");
  const rank = G(w, `caParVendeur(debutPeriode('jour'), finPeriode('jour'))['${S}'].total`);
  assert(ca === 100 && chart === 100 && rank === 100, `revenue ${ca}, chart ${chart}, ranking ${rank}`);
  r.close();
});
await test('P2-006', 'a custom period includes the whole last second of its end day', async () => {
  const br = newBrowser();
  const day = new Date(); day.setDate(day.getDate() - 2); day.setHours(23, 59, 59, 500);
  const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const nx = new Date(day.getTime() + 600);   // 00:00:00.100 next day: must be excluded
  await seedDB(br.idb, { ventes: [{ id: 'v1', date: day.toISOString(), clientId: null, items: [{ nom: 'X', qte: 1, prixVente: 80 }], total: 80, montantPaye: 80, numero: 'V-1' },
    { id: 'v2', date: nx.toISOString(), clientId: null, items: [{ nom: 'X', qte: 1, prixVente: 5 }], total: 5, montantPaye: 5, numero: 'V-2' }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  set(d, 'persoDateDebut', ymd); set(d, 'persoDateFin', ymd); G(w, "setPeriode('perso')");
  assert(num(txt(d, 'statVentes')) === 80 && txt(d, 'statNbVentes') === '1', `revenue ${txt(d, 'statVentes')}, count ${txt(d, 'statNbVentes')}`);
  r.close();
});
await test('P2-007', 'D5: opening cash counts in the cash balance; one-time notice', async () => {
  const br = newBrowser();
  await seedDB(br.idb, { caisse: [{ id: 'm0', date: new Date().toISOString(), type: 'entree', categorie: 'solde_initial', montant: 500, motif: 'Ancien fonds', lien: null },
    { id: 'm1', date: new Date().toISOString(), type: 'entree', categorie: 'autre_entree', montant: 20, motif: 'x', lien: null }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  let r = await boot(repo, { browser: br });
  assert(G(r.w, 'soldeCaisseActuel()') === 520, 'cash ' + G(r.w, 'soldeCaisseActuel()'));
  assert(r.d.getElementById('avisFondsCaisse').classList.contains('show'), 'no one-time notice');
  await G(r.w, 'fermerAvisFondsCaisse()'); await tick(20);
  r.close();
  r = await boot(repo, { browser: br });
  assert(!r.d.getElementById('avisFondsCaisse').classList.contains('show'), 'notice shown again');
  r.close();
  const fresh = await boot(repo);
  assert(!fresh.d.getElementById('avisFondsCaisse').classList.contains('show'), 'notice shown without any opening cash');
  fresh.close();
});

for (const [id, name, st, why] of results) console.log(`${st.padEnd(5)} ${id.padEnd(8)} ${name}${why ? '\n        → ' + why : ''}`);
const failed = results.filter((x) => x[2] !== 'PASS').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
