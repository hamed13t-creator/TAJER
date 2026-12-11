// Boots TAJER index.html in jsdom + fake-indexeddb (real app code, CSP meta stripped for jsdom).
// Usage: import { boot, newBrowser, tick, G } from './harness.mjs'
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import FDBKeyRange from 'fake-indexeddb/lib/FDBKeyRange';

export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
export const G = (w, expr) => w.eval(expr);

/* A "browser" = one IndexedDB + one Web Locks manager + one BroadcastChannel bus shared by its tabs. */
export function newBrowser({ locks = true, bc = true } = {}) {
  const held = new Map();      // name -> owner tab id
  const queues = new Map();    // name -> [{owner, grant}]
  const owners = new Map();    // tab id -> Set(names)
  function grantNext(name) {
    const q = queues.get(name) || [];
    if (held.has(name) || !q.length) return;
    const { owner, run } = q.shift();
    run();
  }
  function lockManager(owner) {
    return {
      request(name, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        return new Promise((resolve, reject) => {
          const run = () => {
            held.set(name, owner);
            (owners.get(owner) || owners.set(owner, new Set()).get(owner)).add(name);
            Promise.resolve().then(() => cb({ name, mode: 'exclusive' })).then((v) => {
              if (held.get(name) === owner) { held.delete(name); owners.get(owner).delete(name); }
              resolve(v); grantNext(name);
            }, (e) => { held.delete(name); reject(e); grantNext(name); });
          };
          if (held.has(name)) {
            if (opts.ifAvailable) { Promise.resolve().then(() => cb(null)).then(resolve, reject); return; }
            (queues.get(name) || queues.set(name, []).get(name)).push({ owner, run });
          } else run();
        });
      },
      query: async () => ({ held: [...held].map(([name, o]) => ({ name, clientId: o })) }),
    };
  }
  const channels = new Set();
  class Channel {
    constructor(name) { this.name = name; this.onmessage = null; this.closed = false; channels.add(this); }
    postMessage(data) {
      for (const c of channels) if (c !== this && c.name === this.name && !c.closed)
        setTimeout(() => c.onmessage && !c.closed && c.onmessage({ data }), 0);
    }
    addEventListener(t, f) { if (t === 'message') this.onmessage = f; }
    close() { this.closed = true; channels.delete(this); }
  }
  return {
    idb: new IDBFactory(), locks, bc, lockManager, Channel,
    closeTab(id) { for (const n of owners.get(id) || []) { if (held.get(n) === id) held.delete(n); grantNext(n); } owners.delete(id); },
    lockHolder: (name) => held.get(name),
  };
}

let tabSeq = 0;
export async function boot(repo, { browser, idb, confirm = () => true, seed, wait = true } = {}) {
  browser = browser || newBrowser();
  if (idb) browser.idb = idb;
  const html = fs.readFileSync(path.join(repo, 'index.html'), 'utf8')
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
  const i18n = {
    fr: fs.readFileSync(path.join(repo, 'i18n/fr.json'), 'utf8'),
    en: fs.readFileSync(path.join(repo, 'i18n/en.json'), 'utf8'),
  };
  const errors = [];
  const tabId = 'tab' + (++tabSeq);
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://tajer.test/index.html',
    beforeParse(w) {
      w.indexedDB = browser.idb; w.IDBKeyRange = FDBKeyRange;
      w.structuredClone = globalThis.structuredClone;
      w.__confirms = []; w.__downloads = []; w.__tabId = tabId;
      w.confirm = (m) => { w.__confirms.push(m); return confirm(m); };
      w.alert = () => {};
      w.fetch = async (u) => {
        const k = String(u).match(/i18n\/(\w+)\.json/);
        if (k && i18n[k[1]]) return { ok: true, json: async () => JSON.parse(i18n[k[1]]) };
        return { ok: false };
      };
      w.matchMedia = () => ({ matches: false, addEventListener() {} });
      w.HTMLElement.prototype.scrollIntoView = () => {};
      const NativeBlob = w.Blob;
      w.Blob = class extends NativeBlob { constructor(parts = [], o) { super(parts, o); this.__t = parts.map(String).join(''); } text() { return Promise.resolve(this.__t); } };
      // downloads: capture Blob text when an <a download> is clicked
      const blobs = new Map(); let n = 0;
      w.URL.createObjectURL = (b) => { const u = 'blob:t/' + (++n); blobs.set(u, b); return u; };
      w.URL.revokeObjectURL = () => {};
      const click = w.HTMLAnchorElement.prototype.click;
      w.HTMLAnchorElement.prototype.click = function () {
        if (this.download && blobs.has(this.href)) { w.__downloads.push({ name: this.download, blob: blobs.get(this.href) }); return; }
        return click.call(this);
      };
      if (browser.locks) Object.defineProperty(w.navigator, 'locks', { value: browser.lockManager(tabId), configurable: true });
      if (browser.bc) w.BroadcastChannel = browser.Channel;
      w.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
      w.console.error = (...a) => errors.push(a.map(String).join(' '));
      if (seed) seed(w);
    },
  });
  const w = dom.window;
  w.__errors = errors;
  if (wait) {
    for (let i = 0; i < 300; i++) {
      await tick(10);
      const l = w.document.getElementById('loadingOverlay');
      if (!l) { await tick(400); break; }                 // very old versions had no loader
      if (l && l.style.opacity === '0') break;
      const inactive = w.document.getElementById('ongletInactif');
      if (inactive && inactive.classList.contains('show')) break;
    }
    await tick(30);
  }
  const close = () => { try { w.eval('typeof db!=="undefined" && db && db.close()'); } catch (e) {} browser.closeTab(tabId); w.close(); };
  return { w, d: w.document, browser, errors, tabId, close,
    booted: !w.document.getElementById('loadingOverlay') || w.document.getElementById('loadingOverlay').style.opacity === '0' };
}

/* Raw IndexedDB seeding (bypasses the app): rows = {store: [objects]} */
export function seedDB(idb, rows, version = 3) {
  const STORES = ['produits', 'clients', 'fournisseurs', 'ventes', 'achats', 'caisse', 'retoursVente', 'retoursAchat', 'parametres', 'vendeurs'];
  return new Promise((resolve, reject) => {
    const req = idb.open('mesventes_db', version);
    req.onupgradeneeded = (e) => { const d = e.target.result; for (const s of STORES) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'id' }); };
    req.onsuccess = (e) => {
      const d = e.target.result; const names = Object.keys(rows);
      if (!names.length) { d.close(); return resolve(); }
      const tx = d.transaction(names, 'readwrite');
      for (const s of names) for (const o of rows[s]) tx.objectStore(s).put(o);
      tx.oncomplete = () => { d.close(); resolve(); }; tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}
export function dumpDB(idb) {
  return new Promise((resolve, reject) => {
    const req = idb.open('mesventes_db');
    req.onsuccess = (e) => {
      const d = e.target.result; const out = {}; const names = [...d.objectStoreNames];
      const tx = d.transaction(names, 'readonly');
      for (const s of names) { const r = tx.objectStore(s).getAll(); r.onsuccess = () => { out[s] = r.result; }; }
      tx.oncomplete = () => { d.close(); resolve(out); }; tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

/* UI drivers (go through the real handlers) */
export const set = (d, id, v) => { d.getElementById(id).value = v; };
export async function newProduit(w, d, { nom, pa = 1, pv = 1, stock = 100, unite = 'piece', autre = '' }) {
  G(w, 'openProduitModal()');
  set(d, 'pNom', nom); set(d, 'pPrixAchat', pa); set(d, 'pPrixVente', pv); set(d, 'pStock', stock);
  set(d, 'pUnite', unite); if (autre) set(d, 'pUniteAutre', autre);
  await G(w, 'enregistrerProduit()');
  return G(w, `(PRODUITS.find(p=>p.nom===${JSON.stringify(nom)})||{}).id`);
}
export async function newClient(w, d, nom, tel = '') {
  G(w, 'openClientModal()'); set(d, 'cNom', nom); set(d, 'cTel', tel); await G(w, 'enregistrerClient()');
  return G(w, `(CLIENTS.find(c=>c.nom===${JSON.stringify(nom)})||{}).id`);
}
export async function newFournisseur(w, d, nom, tel = '') {
  G(w, 'openFournisseurModal()'); set(d, 'fNom', nom); set(d, 'fTel', tel); await G(w, 'enregistrerFournisseur()');
  return G(w, `(FOURNISSEURS.find(c=>c.nom===${JSON.stringify(nom)})||{}).id`);
}
export async function vendre(w, d, clientId, lignes, mode, paye) {
  G(w, 'ouvrirModalVente()');
  G(w, `choisirClientVente('${clientId}')`);
  for (const l of lignes) {
    if (l.libre) { G(w, "setVenteTypeProduit('horsstock')"); set(d, 'venteProduitNomLibre', l.libre); }
    else { G(w, "setVenteTypeProduit('stock')"); set(d, 'venteProduitSelect', l.p); }
    set(d, 'venteQte', l.q); set(d, 'ventePU', l.pu); G(w, 'ajouterLigneVente()');
  }
  G(w, `setModePaiement('${mode}')`);
  if (paye != null) { set(d, 'venteMontantPaye', paye); G(w, 'majStatutPaiementVente()'); }
  await G(w, 'validerVente()');
  return G(w, 'VENTES[VENTES.length-1]');
}
export async function acheter(w, d, fournisseurId, lignes, paye) {
  set(d, 'achatFournisseur', fournisseurId || '');
  for (const l of lignes) { set(d, 'achatProduitSelect', l.p); set(d, 'achatQte', l.q); set(d, 'achatPU', l.pu); G(w, 'ajouterLigneAchat()'); }
  if (paye != null) set(d, 'achatMontantPaye', paye);
  await G(w, 'validerAchat()');
  return G(w, 'ACHATS[ACHATS.length-1]');
}
