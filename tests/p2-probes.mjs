// P2 targeted probes (diagnostic, prints JSON). Usage: node tests/p2-probes.mjs [repo=..]
import { boot, newBrowser, seedDB, dumpDB, tick, G, set, newProduit, newClient, newFournisseur, vendre, acheter } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = {};
const closeRecu = async (w) => { await tick(150); G(w, "closeModal('modalRecu')"); };
const txt = (d, id) => d.getElementById(id).textContent;

// A. purchase without supplier, half paid: where does the unpaid half go?
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 10, pv: 20, stock: 0 });
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  const a = await acheter(w, d, null, [{ p: P, q: 10, pu: 10 }], 40);
  G(w, 'renderBilan()');
  if (!a) { out.A_purchaseNoSupplier = { refused: true, toast: d.getElementById('toast').textContent }; r.close(); }
  else out.A_purchaseNoSupplier = { total: a.total, paid: a.montantPaye, unpaid: a.total - a.montantPaye, fournisseurId: a.fournisseurId,
    appearsIn: { sumSupplierBalances: G(w, 'FOURNISSEURS.reduce((s,f)=>s+(f.solde||0),0)'), integrity: G(w, 'verifierIntegrite().map(x=>x.code)'), payable: G(w, `planPaiement(DOC.achat, null, 10, '${a.id}').err || 'ok'`) } };
  if (a) r.close();
}
// B. cash sale paid more than the total (customer hands 200 for 150)
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 150, stock: 5 }); const C = await newClient(w, d, 'C');
  G(w, 'ouvrirModalVente()'); G(w, `choisirClientVente('${C}')`); set(d, 'venteProduitSelect', P); set(d, 'venteQte', 1); set(d, 'ventePU', 150); G(w, 'ajouterLigneVente()');
  G(w, "setModePaiement('comptant')"); set(d, 'venteMontantPaye', 200); G(w, 'majStatutPaiementVente()');
  out.B_overpay = { fieldAfterTyping: d.getElementById('venteMontantPaye').value, changeShown: /rendu|monnaie|change/i.test(d.getElementById('paiementCard').textContent) };
  await G(w, 'validerVente()'); await closeRecu(w);
  out.B_overpay.cashIn = G(w, 'soldeCaisseActuel()');
  r.close();
}
// C. analytics after a full return: revenue, chart, seller ranking, profit
{
  const r = await boot(repo); const { w, d } = r;
  await G(w, "majParametre('multiVendeur', true)"); d.getElementById('nouveauVendeurNom').value = 'S'; await G(w, 'ajouterVendeur()');
  const S = G(w, 'VENDEURS[0].id'); G(w, 'remplirSelectVendeurs()');
  const P = await newProduit(w, d, { nom: 'P', pa: 60, pv: 100, stock: 5 }); const C = await newClient(w, d, 'C');
  G(w, 'ouvrirModalVente()'); set(d, 'venteVendeurSelect', S);
  const V = (await vendre(w, d, C, [{ p: P, q: 1, pu: 100 }, { libre: 'Service', q: 1, pu: 50 }], 'comptant', 150)).id; await closeRecu(w);
  G(w, "setPeriode('jour')");
  const before = { ca: txt(d, 'statVentes'), profit: txt(d, 'statBenefice') };
  G(w, `openVenteDetail('${V}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_0', 1); set(d, 'vdQte_1', 1); await G(w, 'validerRetourVente()'); await tick(20);
  G(w, "setPeriode('jour')"); G(w, "setGraphMode('semaine')");
  out.C_analyticsAfterFullReturn = { before, after: { ca: txt(d, 'statVentes'), profit: txt(d, 'statBenefice'), chartWeekTotal: txt(d, 'graphTotalInfo'), sellerRanking: d.getElementById('classementVendeursCard').textContent.replace(/\s+/g, ' ').trim() } };
  r.close();
}
// D. period boundary: a sale at 23:59:59.500 on the custom end day
{
  const br = newBrowser();
  const day = new Date(); day.setDate(day.getDate() - 2); day.setHours(23, 59, 59, 500);
  const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  await seedDB(br.idb, { ventes: [{ id: 'v1', date: day.toISOString(), clientId: null, items: [{ nom: 'X', qte: 1, prixVente: 80 }], total: 80, montantPaye: 80, numero: 'V-1' }], parametres: [{ id: 'parametres', versionDonnees: 5 }] });
  const r = await boot(repo, { browser: br }); const { w, d } = r;
  set(d, 'persoDateDebut', ymd); set(d, 'persoDateFin', ymd); G(w, "setPeriode('perso')");
  out.D_periodEndBoundary = { saleAt: day.toString(), customPeriod: ymd, revenueShown: txt(d, 'statVentes'), salesCount: txt(d, 'statNbVentes') };
  r.close();
}
// E. cost: buy 10 @10 then 10 @20, sell 10 → stock value and margin basis
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 10, pv: 30, stock: 0 }); const F = await newFournisseur(w, d, 'F'); const C = await newClient(w, d, 'C');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  await acheter(w, d, F, [{ p: P, q: 10, pu: 10 }], 100); await acheter(w, d, F, [{ p: P, q: 10, pu: 20 }], 200);
  const stockValue = G(w, 'PRODUITS[0].stock*PRODUITS[0].prixAchat');
  await vendre(w, d, C, [{ p: P, q: 10, pu: 30 }], 'comptant', 300); await closeRecu(w);
  G(w, "setPeriode('jour')");
  out.E_costing = { prixAchatAfterBuys: G(w, 'PRODUITS[0].prixAchat'), stockValue20units: stockValue, wacValue: 300, saleLineCost: G(w, 'VENTES[0].items[0].prixAchat'), profitShown: txt(d, 'statBenefice'), profitWAC: 300 - 150, profitFIFO: 300 - 100 };
  r.close();
}
// F. P0-007: stock lowered while a cart is pending → validation still commits
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 10, stock: 5 }); const C = await newClient(w, d, 'C');
  G(w, 'ouvrirModalVente()'); G(w, `choisirClientVente('${C}')`); set(d, 'venteProduitSelect', P); set(d, 'venteQte', 5); set(d, 'ventePU', 10); G(w, 'ajouterLigneVente()');
  G(w, `openProduitModal('${P}')`); set(d, 'pStock', 2); await G(w, 'enregistrerProduit()');
  G(w, "setModePaiement('credit')"); await G(w, 'validerVente()'); await closeRecu(w);
  out.F_negativeStock = { stockAfter: G(w, 'PRODUITS[0].stock'), integrity: G(w, 'verifierIntegrite().map(x=>x.code)') };
  r.close();
}
// G. purchase line price edit vs product cost; purchase return keeps last price
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pa: 10, pv: 30, stock: 0 }); const F = await newFournisseur(w, d, 'F');
  G(w, "switchView('achats'); switchAchatsTab('nouvel')");
  const A = (await acheter(w, d, F, [{ p: P, q: 4, pu: 12 }], 48)).id;
  G(w, `openAchatDetail('${A}')`); set(d, 'adEditQte_0', 4); set(d, 'adEditPU_0', 15); await G(w, 'enregistrerModifLigneAchat(0)'); await tick(10);
  out.G_purchaseEdit = { linePrice: G(w, 'ACHATS[0].items[0].prixAchat'), productCost: G(w, 'PRODUITS[0].prixAchat') };
  r.close();
}
// H. extreme inputs at the sale form
{
  const r = await boot(repo); const { w, d } = r;
  const P = await newProduit(w, d, { nom: 'P', pv: 1, stock: 1e6, unite: 'piece' }); const C = await newClient(w, d, 'C');
  const tryLine = (q, pu) => { G(w, 'ouvrirModalVente()'); set(d, 'venteProduitSelect', P); set(d, 'venteQte', q); set(d, 'ventePU', pu); const n0 = G(w, 'panierVente.length'); G(w, 'ajouterLigneVente()'); const ok = G(w, 'panierVente.length') > n0; G(w, 'panierVente=[]; renderPanierVente()'); return ok; };
  out.H_inputs = { halfPiece: tryLine(0.5, 1), zeroPrice: tryLine(1, 0), hugePrice: tryLine(1, 1e16), sciNotation: tryLine('1e2', 1), negativeQty: tryLine(-1, 1) };
  r.close();
}
console.log(JSON.stringify(out, null, 1));
process.exit(0);
