// P2: seeded random operation sequences driven through the REAL UI handlers, checked after every step
// against an independent oracle written from the business rules (integer cents), plus app invariants.
// Usage: node tests/p2-fuzz.test.mjs [repo=..] [--seeds=20] [--ops=60] [--seed0=1]
// Exit 0 = no divergence. Each failure prints seed, step, op and the first diverging quantity.
import { boot, tick, G, set } from './harness.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = process.argv.find((a, i) => i >= 2 && !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? Number(a.split('=')[1]) : d; };
const SEEDS = arg('seeds', 20), OPS = arg('ops', 60), SEED0 = arg('seed0', 1);
const TOLERANT = process.argv.includes('--tolerant');   // count float-residue status errors (P0-006) and keep going, to find other bugs
let floatIncidents = 0;

function rng(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const PRICES = [10, 20, 30, 70, 115, 250, 333, 999, 1000, 1999, 5]; // cents
const C = (x) => Math.round(x * 100);           // app number → cents
const E = (c) => c / 100;                        // cents → app input

/* ---------------- oracle (independent re-implementation of the rules, integer cents) ---------------- */
function newOracle() { return { stock: {}, tiers: {}, docs: [], cash: 0 }; }
const restant = (d) => d.lines.reduce((s, l) => s + (l.q - l.ret) * l.p, 0) - d.paidNet;   // q, ret in units (integers here)
function oSolde(o, tid) { const t = o.tiers[tid]; return t.opening + o.docs.filter((d) => d.tiers === tid).reduce((s, d) => s + Math.max(0, restant(d)), 0); }
function allocate(o, kind, tid, amount, excludeId) {          // D4: opening first, then oldest open documents
  const t = o.tiers[tid]; let left = amount;
  const a0 = Math.min(left, t.opening); t.opening -= a0; left -= a0;
  for (const d of o.docs.filter((x) => x.kind === kind && x.tiers === tid && x.id !== excludeId && restant(x) > 0)) {
    if (left <= 0) break; const a = Math.min(left, restant(d)); d.paidNet += a; left -= a;
  }
  return left;
}

/* ---------------- run one seed ---------------- */
async function runSeed(seed) {
  const R = rng(seed); const pick = (a) => a[Math.floor(R() * a.length)]; const chance = (p) => R() < p;
  const r = await boot(repo); const { w, d } = r;
  const o = newOracle(); const log = [];
  const fail = (step, op, what) => ({ seed, step, op, what, log: log.slice(-6) });
  // setup: 3 products, 3 clients (one with opening debt), 2 suppliers
  const prods = [];
  for (let i = 0; i < 3; i++) {
    const stock = 5 + Math.floor(R() * 10);
    G(w, 'openProduitModal()'); set(d, 'pNom', 'P' + i); set(d, 'pPrixAchat', E(pick(PRICES))); set(d, 'pPrixVente', E(pick(PRICES))); set(d, 'pStock', stock); set(d, 'pUnite', 'piece');
    await G(w, 'enregistrerProduit()'); const id = G(w, `PRODUITS.find(p=>p.nom==='P${i}').id`); prods.push(id); o.stock[id] = stock;
  }
  const clients = [];
  for (let i = 0; i < 3; i++) {
    const opening = i === 0 ? pick(PRICES) * 3 : 0;
    G(w, 'openClientModal()'); set(d, 'cNom', 'C' + i); set(d, 'cSolde', E(opening)); await G(w, 'enregistrerClient()');
    const id = G(w, `CLIENTS.find(c=>c.nom==='C${i}').id`); clients.push(id); o.tiers[id] = { opening };
  }
  const sups = [];
  for (let i = 0; i < 2; i++) {
    G(w, 'openFournisseurModal()'); set(d, 'fNom', 'F' + i); await G(w, 'enregistrerFournisseur()');
    const id = G(w, `FOURNISSEURS.find(f=>f.nom==='F${i}').id`); sups.push(id); o.tiers[id] = { opening: 0 };
  }
  const docOf = (id) => o.docs.find((x) => x.id === id);
  const lastId = (arr) => G(w, `(${arr}[${arr}.length-1]||{}).id`);
  const counts = () => G(w, '[VENTES.length, ACHATS.length, RETOURS_VENTE.length, RETOURS_ACHAT.length, CAISSE.length].join()');

  for (let step = 0; step < OPS; step++) {
    const kind = pick(['sale', 'sale', 'sale', 'purchase', 'purchase', 'payFifo', 'payDoc', 'payDocA', 'return', 'return', 'returnA', 'edit', 'editA', 'add', 'addA', 'del', 'delA', 'payF', 'mvt']);
    let op = { kind };
    try {
      if (kind === 'sale') {
        const cl = pick(clients); const lines = []; const tmp = { ...o.stock };
        for (let n = 1 + Math.floor(R() * 3); n > 0; n--) {
          if (chance(0.2)) { lines.push({ libre: 'L' + n, q: 1 + Math.floor(R() * 2), p: pick(PRICES) }); continue; }
          const pid = pick(prods); const q = 1 + Math.floor(R() * 2); if (tmp[pid] < q) continue; tmp[pid] -= q; lines.push({ pid, q, p: pick(PRICES) });
        }
        if (!lines.length) continue;
        const total = lines.reduce((s, l) => s + l.q * l.p, 0);
        const mode = chance(0.5) ? 'comptant' : 'credit';
        const paye = mode === 'comptant' ? (chance(0.6) ? total : Math.max(1, Math.floor(total * R()))) : 0;
        op = { kind, cl, lines, mode, paye };
        G(w, 'ouvrirModalVente()'); G(w, `choisirClientVente('${cl}')`);
        for (const l of lines) {
          if (l.libre) { G(w, "setVenteTypeProduit('horsstock')"); set(d, 'venteProduitNomLibre', l.libre); } else { G(w, "setVenteTypeProduit('stock')"); set(d, 'venteProduitSelect', l.pid); }
          set(d, 'venteQte', l.q); set(d, 'ventePU', E(l.p)); G(w, 'ajouterLigneVente()');
        }
        G(w, `setModePaiement('${mode}')`); if (mode === 'comptant') { set(d, 'venteMontantPaye', E(paye)); G(w, 'majStatutPaiementVente()'); }
        await G(w, 'validerVente()'); await tick(100); G(w, "closeModal('modalRecu')");
        const id = lastId('VENTES');
        o.docs.push({ id, kind: 'v', tiers: cl, lines: lines.map((l) => ({ pid: l.pid || null, q: l.q, p: l.p, ret: 0 })), paidNet: paye });
        for (const l of lines) if (l.pid) o.stock[l.pid] -= l.q;
        o.cash += paye;
      } else if (kind === 'purchase') {
        const f = pick(sups); const lines = [];
        for (let n = 1 + Math.floor(R() * 2); n > 0; n--) lines.push({ pid: pick(prods), q: 1 + Math.floor(R() * 4), p: pick(PRICES) });
        const total = lines.reduce((s, l) => s + l.q * l.p, 0); const paye = chance(0.5) ? total : Math.floor(total * R());
        op = { kind, f, lines, paye };
        G(w, "switchView('achats'); switchAchatsTab('nouvel')"); set(d, 'achatFournisseur', f);
        for (const l of lines) { set(d, 'achatProduitSelect', l.pid); set(d, 'achatQte', l.q); set(d, 'achatPU', E(l.p)); G(w, 'ajouterLigneAchat()'); }
        set(d, 'achatMontantPaye', E(paye)); await G(w, 'validerAchat()'); await tick(20);
        const id = lastId('ACHATS');
        o.docs.push({ id, kind: 'a', tiers: f, lines: lines.map((l) => ({ pid: l.pid, q: l.q, p: l.p, ret: 0 })), paidNet: paye });
        for (const l of lines) o.stock[l.pid] += l.q;
        o.cash -= paye;
      } else if (kind === 'payFifo' || kind === 'payF') {
        const isF = kind === 'payF'; const tid = pick(isF ? sups : clients); const due = oSolde(o, tid);
        const amount = chance(0.3) ? due : chance(0.5) ? Math.floor(due * R()) : due + 50;  // sometimes exact, partial, or overpay
        op = { kind, tid, amount, due };
        if (isF) { G(w, `openFournisseurDetail('${tid}')`); set(d, 'fdPaiement', E(amount)); await G(w, 'payerFournisseur()'); }
        else { G(w, `openClientDetail('${tid}')`); set(d, 'cdPaiement', E(amount)); await G(w, 'encaisserPaiementClient()'); }
        await tick(10);
        const m = Math.min(amount, due);
        if (m > 0) { allocate(o, isF ? 'a' : 'v', tid, m, null); o.cash += isF ? -m : m; }
      } else if (kind === 'payDoc' || kind === 'payDocA') {
        const k = kind === 'payDoc' ? 'v' : 'a';
        const cands = o.docs.filter((x) => x.kind === k && restant(x) > 0); if (!cands.length) continue;
        const doc = pick(cands); const amount = chance(0.5) ? restant(doc) : Math.max(1, Math.floor(restant(doc) * R()));
        op = { kind, doc: doc.id, amount };
        if (k === 'v') { G(w, `openVenteDetail('${doc.id}')`); set(d, 'vdMontantPaiement', E(amount)); await G(w, 'payerVenteDepuisHistorique()'); }
        else { G(w, `openAchatDetail('${doc.id}')`); set(d, 'adMontantPaiement', E(amount)); await G(w, 'payerAchatDepuisHistorique()'); }
        await tick(10);
        const m = Math.min(amount, restant(doc)); doc.paidNet += m; o.cash += k === 'v' ? m : -m;
      } else if (kind === 'return' || kind === 'returnA') {
        const k = kind === 'return' ? 'v' : 'a';
        const cands = o.docs.filter((x) => x.kind === k && x.lines.some((l) => l.q - l.ret > 0)); if (!cands.length) continue;
        const doc = pick(cands); const i = doc.lines.findIndex((l) => l.q - l.ret > 0); const l = doc.lines[i];
        const q = 1 + Math.floor(R() * (l.q - l.ret));
        if (k === 'a' && l.pid && o.stock[l.pid] < q) continue;        // would be refused (stock guard), tested elsewhere
        op = { kind, doc: doc.id, line: i, q };
        if (k === 'v') { G(w, `openVenteDetail('${doc.id}')`); G(w, "setVdLignesMode('retour')"); set(d, 'vdQte_' + i, q); await G(w, 'validerRetourVente()'); }
        else { G(w, `openAchatDetail('${doc.id}')`); set(d, 'adQte_' + i, q); await G(w, 'validerRetourAchat()'); }
        await tick(10);
        const M = q * l.p; const annul = Math.min(M, Math.max(0, restant(doc)));
        l.ret += q;                                   // restant(doc) drops by M; then the surplus leaves the document
        const surplus = M - annul; doc.paidNet -= surplus;
        const other = oSolde(o, doc.tiers);           // remaining debt of the tiers (this doc now at 0)
        const comp = Math.min(surplus, other); if (comp > 0) allocate(o, k, doc.tiers, comp, doc.id);
        const cashBack = surplus - comp; o.cash += k === 'v' ? -cashBack : cashBack;
        if (l.pid) o.stock[l.pid] += k === 'v' ? q : -q;
      } else if (kind === 'edit' || kind === 'editA') {
        const k = kind === 'edit' ? 'v' : 'a'; const sg = k === 'v' ? 1 : -1;   // stock sign of a quantity increase
        const cands = o.docs.filter((x) => x.kind === k); if (!cands.length) continue;
        const doc = pick(cands); const i = Math.floor(R() * doc.lines.length); const l = doc.lines[i];
        const nq = Math.max(l.ret || 1, l.q + pick([-1, 0, 1, 2])); const np = chance(0.5) ? l.p : pick(PRICES);
        op = { kind, doc: doc.id, line: i, nq, np };
        const L = k === 'v' ? 'VENTES' : 'ACHATS';
        if (k === 'v') { G(w, `openVenteDetail('${doc.id}')`); G(w, "setVdLignesMode('modifier')"); set(d, 'vdEditQte_' + i, nq); set(d, 'vdEditPU_' + i, E(np)); }
        else { G(w, `openAchatDetail('${doc.id}')`); set(d, 'adEditQte_' + i, nq); set(d, 'adEditPU_' + i, E(np)); }
        const before = counts() + '|' + G(w, `JSON.stringify(${L}.find(v=>v.id==='${doc.id}').items)`);
        await G(w, k === 'v' ? `enregistrerModifLigneVente(${i})` : `enregistrerModifLigneAchat(${i})`); await tick(10);
        const after = counts() + '|' + G(w, `JSON.stringify(${L}.find(v=>v.id==='${doc.id}').items)`);
        const delta = (nq - l.ret) * np - (l.q - l.ret) * l.p;
        const newNet = doc.lines.reduce((s, x) => s + (x.q - x.ret) * x.p, 0) + delta;
        const stockOk = !l.pid || o.stock[l.pid] - sg * (nq - l.q) >= 0;
        const expectAccept = nq >= l.ret && !(l.ret > 0 && np !== l.p && nq === l.ret) && newNet >= doc.paidNet && stockOk && (nq !== l.q || np !== l.p);
        const accepted = before !== after;
        if (accepted !== expectAccept) return fail(step, op, `edit accepted=${accepted}, oracle expected ${expectAccept}`);
        if (accepted) {
          const q0 = l.q;
          if (l.ret > 0 && np !== l.p) doc.lines.splice(i, 1, { ...l, q: l.ret }, { pid: l.pid, q: nq - l.ret, p: np, ret: 0 });
          else { l.q = nq; l.p = np; }
          if (l.pid) o.stock[l.pid] -= sg * (nq - q0);
        }
      } else if (kind === 'add' || kind === 'addA') {
        const k = kind === 'add' ? 'v' : 'a';
        const cands = o.docs.filter((x) => x.kind === k); if (!cands.length) continue;
        const doc = pick(cands); const pid = pick(prods); const q = 1; const p = pick(PRICES);
        if (k === 'v' && o.stock[pid] < q) continue;
        op = { kind, doc: doc.id, pid, q, p };
        if (k === 'v') { G(w, `openVenteDetail('${doc.id}')`); G(w, 'resetVdAjoutProduit()'); set(d, 'vdProduitSelect', pid); set(d, 'vdAjoutQte', q); set(d, 'vdAjoutPU', E(p)); await G(w, 'ajouterProduitAVente()'); }
        else { G(w, `openAchatDetail('${doc.id}')`); G(w, 'resetAdAjoutProduit()'); set(d, 'adProduitSelect', pid); set(d, 'adAjoutQte', q); set(d, 'adAjoutPU', E(p)); await G(w, 'ajouterProduitAAchat()'); }
        await tick(10);
        doc.lines.push({ pid, q, p, ret: 0 }); o.stock[pid] += k === 'v' ? -q : q;
      } else if (kind === 'del' || kind === 'delA') {
        const k = kind === 'del' ? 'v' : 'a';
        const cands = o.docs.filter((x) => x.kind === k); if (!cands.length) continue;
        const doc = pick(cands); op = { kind, doc: doc.id };
        const hasRet = doc.lines.some((l) => l.ret > 0);
        const need = {}; for (const l of doc.lines) if (l.pid) need[l.pid] = (need[l.pid] || 0) + l.q;
        const stockOk = k === 'v' || Object.entries(need).every(([pid, q]) => o.stock[pid] >= q);
        if (k === 'v') { G(w, `openVenteDetail('${doc.id}')`); await G(w, 'supprimerVente()'); } else { G(w, `openAchatDetail('${doc.id}')`); await G(w, 'supprimerAchat()'); }
        await tick(10);
        const gone = !G(w, `${k === 'v' ? 'VENTES' : 'ACHATS'}.some(v=>v.id==='${doc.id}')`);
        const expect = !hasRet && stockOk;
        if (gone !== expect) return fail(step, op, `delete ${gone ? 'accepted' : 'refused'}; oracle expected ${expect ? 'accept' : 'refuse'} (returns=${hasRet}, stockOk=${stockOk})`);
        if (gone) {
          o.cash += k === 'v' ? -doc.paidNet : doc.paidNet;     // the app gives back what was paid on the document
          for (const l of doc.lines) if (l.pid) o.stock[l.pid] += k === 'v' ? l.q : -l.q;
          o.docs.splice(o.docs.indexOf(doc), 1);
        }
      } else if (kind === 'mvt') {
        const cat = pick(['investissement', 'charges', 'autre_entree', 'autre_sortie', 'fonds_roulement_ajout']); const m = pick(PRICES);
        op = { kind, cat, m };
        G(w, 'openMouvementModal()'); set(d, 'mvtCategorie', cat); set(d, 'mvtMontant', E(m)); await G(w, 'enregistrerMouvement()'); await tick(5);
        o.cash += ['investissement', 'autre_entree', 'fonds_roulement_ajout'].includes(cat) ? m : -m;
      }
    } catch (e) { return fail(step, op, 'threw: ' + e.message); }
    log.push(op);
    // ---------------- checks ----------------
    for (const pid of prods) { const s = G(w, `PRODUITS.find(p=>p.id==='${pid}').stock`); if (Math.abs(s - o.stock[pid]) > 1e-9) return fail(step, op, `stock ${pid}: app ${s}, oracle ${o.stock[pid]}`); }
    for (const tid of [...clients, ...sups]) {
      const s = G(w, `((CLIENTS.find(x=>x.id==='${tid}')||FOURNISSEURS.find(x=>x.id==='${tid}')).solde)`);
      if (C(s) !== oSolde(o, tid)) return fail(step, op, `balance ${tid}: app ${s}, oracle ${E(oSolde(o, tid))}`);
    }
    const cash = G(w, 'soldeCaisseActuel()'); if (Math.abs(cash * 100 - o.cash) > 0.5) return fail(step, op, `cash: app ${cash}, oracle ${E(o.cash)}`);
    const integ = G(w, 'verifierIntegrite().map(r=>r.code+":"+r.store+":"+r.id)'); if (integ.length) return fail(step, op, 'integrity: ' + integ.join(' '));
    for (const doc of o.docs) {
      const app = G(w, `(()=>{ const K = '${doc.kind}'==='v' ? DOC.vente : DOC.achat; const x = K.liste().find(y=>y.id==='${doc.id}'); return x ? {r: soldeRestantDoc(K, x), pn: payeNet(x), st: statutPaiement(x, montantRetourne(K, x.id)).cls} : null; })()`);
      if (!app) return fail(step, op, 'document missing ' + doc.id);
      if (C(app.r) !== Math.max(0, restant(doc))) return fail(step, op, `doc ${doc.id} remaining: app ${app.r}, oracle ${E(restant(doc))}`);
      const net = doc.lines.reduce((s, l) => s + (l.q - l.ret) * l.p, 0);
      const stOracle = net <= 0 || restant(doc) <= 0 ? 'ok' : doc.paidNet > 0 ? 'warn' : 'credit';
      if (app.st !== stOracle) {
        if (TOLERANT && ((stOracle === 'ok' && app.r > 0 && app.r < 1e-6) || (doc.paidNet === 0 && Math.abs(app.pn) < 1e-6))) { floatIncidents++; continue; }
        return fail(step, op, `doc ${doc.id} status: app ${app.st}, oracle ${stOracle} (remaining ${app.r})`);
      }
    }
  }
  r.close();
  return null;
}

const failures = [];
for (let s = SEED0; s < SEED0 + SEEDS; s++) { const f = await runSeed(s); if (f) failures.push(f); }
for (const f of failures) console.log(`FAIL seed=${f.seed} step=${f.step} ${JSON.stringify(f.op)}\n   → ${f.what}`);
console.log(`\n${SEEDS - failures.length}/${SEEDS} seeds clean (${OPS} ops each)${TOLERANT ? ` · float-residue status errors tolerated: ${floatIncidents}` : ''}`);
process.exit(failures.length ? 1 : 0);
