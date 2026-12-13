// Imprim 3D — modèles (Printables / Thingiverse / MakerWorld / liens) → aperçu 3D
// → tranchage CuraEngine (WASM) profil Ender 3 → envoi OctoPrint.
import { SOURCES, allSources, parseLink, downloadModel } from './sources.js';
import { loadModel, prepare, bounds, bestFlatRotation, toBinarySTL, concat, isZip, extractZip, modelAxis, zipReadme, rotateWorld, rotFaceDown, analyze, autoOrient, initialRotation, MIN_CONTACT } from './mesh.js';
import { curaSettings, filamentGrams, MATERIALS, QUALITIES, DEFAULT_OPTS } from './slicer-settings.js';
import { OctoPrint } from './octoprint.js';
import { makePlug, haBackup, haUrl } from './plug.js';
import * as bio from './bio.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const Cap = window.Capacitor;
const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());

// ---------------- réglages ----------------
const CFG_KEY = 'imprim3d:cfg';
const cfg = Object.assign({
  octoUrl: '', octoKey: '', cam: '', tvToken: '', bed: 220,   // adresses saisies dans ⚙️ (aucune IP dans le code)
  extruder: 'direct',   // direct drive par défaut (rétraction courte) ; Bowden dans ⚙️ Tranchage
  // Prise de l'imprimante : Home Assistant par défaut (« Aucune » dans ⚙️ pour masquer le bouton).
  plugType: 'ha', plugEntity: 'switch.prise_imprimante_3d',
  slice: { ...DEFAULT_OPTS },
}, (() => { try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch (e) { return {}; } })());
// Réparation : prise « Tasmota » sans adresse (choix fait par erreur dans ⚙️) =
// aucune prise pilotable → retour à la prise Home Assistant par défaut.
if (cfg.plugType === 'tasmota' && !String(cfg.plugUrl || '').trim()) {
  cfg.plugType = 'ha';
  if (!String(cfg.plugEntity || '').trim()) cfg.plugEntity = 'switch.prise_imprimante_3d';
  try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) { /* rien */ }
}
const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) { /* stockage indisponible */ } };
// ---- accès hors de la maison : Home Assistant via Nabu Casa ----
// HA local injoignable (sondé toutes les 60 s) + adresse Nabu Casa saisie dans ⚙️ →
// OctoPrint passe par le relais HA /api/octo_relay (custom_components/octo_relay),
// caméra et prise par l'adresse Nabu Casa. Toujours avec le jeton HA, verrouillé
// par l'empreinte : pas d'accès à distance sans déverrouillage.
const haExt = () => String(cfg.haExtUrl || '').trim().replace(/\/+$/, '');
const NET = { remote: false, at: 0, busy: null };
async function probeLocalHa() {
  const u = haUrl(cfg);
  if (!u) return false;
  let timer;
  try {
    const r = await Promise.race([
      fetch(u + '/manifest.json?_=' + Date.now()),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('délai')), 3500); }),
    ]);
    return r.status > 0 && r.status < 500;
  } catch (e) { return false; } finally { clearTimeout(timer); }
}
async function netCheck(force) {
  if (!haExt()) { NET.remote = false; return NET; }
  if (!force && Date.now() - NET.at < 60000) return NET;
  if (!NET.busy) NET.busy = probeLocalHa().then(ok => { NET.remote = !ok; NET.at = Date.now(); }).finally(() => { NET.busy = null; });
  await NET.busy;
  return NET;
}
const remoteOn = () => NET.remote && !!haExt();
const haBase = () => (remoteOn() ? haExt() : haUrl(cfg));
const haTok = () => (bioOn() ? bio.token() : plainHaToken());
const octo = () => (remoteOn()
  ? new OctoPrint(haExt() + '/api/octo_relay', '', { bearer: haTok() || '', remote: true })
  : new OctoPrint(cfg.octoUrl, cfg.octoKey));

function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
const fmtSize = b => b > 1e6 ? (b / 1e6).toFixed(1) + ' Mo' : Math.max(1, Math.round(b / 1e3)) + ' ko';
const fmtDur = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; };
const htmlToText = h => { const d = new DOMParser().parseFromString(String(h || ''), 'text/html'); d.querySelectorAll('br,p,li,h1,h2,h3,h4').forEach(e => e.append('\n')); return (d.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim(); };

// ---------------- onglets ----------------
let curTab = 'models';
document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(t) {
  curTab = t;
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + t));
  if (t === 'library') { libFilter = null; renderLibrary(); showLibView(); renderFavs(); }
  if (t === 'printer') refreshPrinter(true);
}

// Bouton retour Android : ferme la feuille ouverte au lieu de quitter.
const sheets = [];
// replace : la feuille remplace celle du dessus (une seule entrée d'historique).
function openSheet(id, replace = false) {
  if (replace && sheets.length) { const top = sheets.pop(); $(top).hidden = true; if (top === 'atelier') atelierClose(); }
  $(id).hidden = false;
  if (!sheets.includes(id)) sheets.push(id);
  if (replace) history.replaceState({ sheet: id }, ''); else history.pushState({ sheet: id }, '');
}
// Fermer par ← ou ✕ : history.back() retire l'entrée d'historique de la feuille ;
// le popstate qui en résulte ne doit pas fermer aussi la feuille du dessous.
let ownBack = 0;
function closeSheet(id, fromPop = false) {
  $(id).hidden = true;
  const i = sheets.indexOf(id);
  if (i >= 0) sheets.splice(i, 1);
  if (id === 'atelier') atelierClose();
  if (id === 'lightbox') lb3dStop();
  if (id === 'zipPick') zipPickDone(null);
  if (!fromPop) { ownBack++; history.back(); }
}
// Attend la fin du retour en arrière (avant d'ouvrir une autre feuille).
const historySettled = () => new Promise(r => { if (!ownBack) r(); else { const t = setTimeout(r, 400); window.addEventListener('popstate', () => { clearTimeout(t); setTimeout(r, 0); }, { once: true }); } });
window.addEventListener('popstate', () => {
  if (ownBack) { ownBack--; return; }
  const id = sheets[sheets.length - 1]; if (id) closeSheet(id, true);
});
document.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); closeSheet(b.closest('.sheet, .lightbox').id); }));

// ---------------- bibliothèque locale (IndexedDB) ----------------
const DB = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('imprim3d', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('models', { keyPath: 'id' });
      r.onsuccess = () => { this._db = r.result; res(this._db); };
      r.onerror = () => rej(r.error);
    });
  },
  async tx(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('models', mode);
      const st = t.objectStore('models');
      const out = fn(st);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  },
  put(m) { return this.tx('readwrite', s => s.put(m)); },
  del(id) { return this.tx('readwrite', s => s.delete(id)); },
  get(id) { return this.tx('readonly', s => s.get(id)); },
  all() { return this.tx('readonly', s => s.getAll()); },
};
async function keepFile(name, data, meta = {}) {
  const id = (meta.src || 'local') + ':' + (meta.fileId || name) + ':' + data.byteLength;
  await DB.put({ id, name, data, size: data.byteLength, date: Date.now(), ...meta });
  if (curTab === 'library') renderLibrary();
  return id;
}

// Fichier reçu (import, lien, partage, téléchargement) : une archive ZIP est
// ouverte et ses .stl / .3mf sont extraits ; un vrai .3mf est gardé tel quel.
// → [{ name, data, path? }]
async function unpack(name, data) {
  if (/\.3mf$/i.test(name) || !isZip(data)) return [{ name, data }];
  const list = await extractZip(data);
  if (!list) return [{ name: name.replace(/\.zip$/i, '') + (/\.zip$/i.test(name) || !/\.[a-z0-9]{1,5}$/i.test(name) ? '.3mf' : ''), data }];
  if (!list.length) throw new Error(`Aucun fichier .stl / .3mf dans ${name}`);
  return list;
}
// unpack + keepFile. Les fichiers d'une même archive gardent leur chemin dans
// l'identifiant (deux « part.stl » dans des dossiers différents restent distincts).
// Archive à plusieurs fichiers : l'utilisateur choisit lesquels importer.
async function keepAll(name, data, meta = {}) {
  const all = await unpack(name, data);
  const zipped = all.length > 1 || all[0].path;
  const files = all.length > 1 ? await pickZipFiles(name, all) : all;
  for (const f of files) {
    f.id = await keepFile(f.name, f.data, zipped ? { ...meta, fileId: (meta.fileId || name) + '/' + f.path, zip: name } : meta);
  }
  return files;
}
// ---- choix des fichiers d'une archive ----
// Feuille listant les fichiers du ZIP (cases à cocher, vignette 3D, taille).
// Résout avec la sélection ; annuler (← ou retour Android) lève une erreur « cancel ».
let zipPickResolve = null, zipPickFiles = [], zipPickGen = 0;
function zipPickDone(sel) {
  const r = zipPickResolve;
  zipPickResolve = null;
  zipPickGen++;
  if (r) r(sel);
}
async function pickZipFiles(name, files) {
  if (zipPickResolve) zipPickDone(null);
  zipPickFiles = files;
  $('zpTitle').textContent = name;
  $('zpList').innerHTML = files.map((f, i) => {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    return `<label class="item zp-item">
      <input type="checkbox" checked data-i="${i}">
      <div class="ph" data-i="${i}">⏳</div>
      <div class="body"><div class="name">${esc(f.name)}</div><div class="meta">${dir ? '📁 ' + esc(dir) + ' · ' : ''}${fmtSize(f.data.byteLength)}</div></div>
    </label>`;
  }).join('');
  zpCount();
  $('toast').hidden = true;
  openSheet('zipPick');
  zpThumbs(zipPickGen);
  const sel = await new Promise(r => { zipPickResolve = r; });
  await historySettled();
  if (!sel || !sel.length) { const e = new Error('Import annulé'); e.cancel = true; throw e; }
  return sel;
}
function zpChecked() { return [...$('zpList').querySelectorAll('input:checked')].map(c => zipPickFiles[+c.dataset.i]); }
function zpCount() {
  const n = zpChecked().length, tot = zipPickFiles.length;
  $('zpGo').textContent = n ? `📥 Importer ${n} fichier${n > 1 ? 's' : ''}` : 'Choisis au moins un fichier';
  $('zpGo').disabled = !n;
  $('zpAll').textContent = n === tot ? 'Aucun' : 'Tout';
  $('zpInfo').textContent = `${tot} fichiers 3D dans l'archive · ${n} sélectionné${n > 1 ? 's' : ''}`;
}
// Vignettes 3D, une à la fois (s'arrête si la feuille est fermée).
async function zpThumbs(gen) {
  let renderThumb;
  try { ({ renderThumb } = await import('./thumb.js')); } catch (e) { renderThumb = null; }
  for (let i = 0; i < zipPickFiles.length; i++) {
    if (gen !== zipPickGen) return;
    const ph = $('zpList').querySelector(`.ph[data-i="${i}"]`);
    let url = '';
    try { if (renderThumb && zipPickFiles[i].data.byteLength < 40e6) url = await renderThumb(zipPickFiles[i].name, zipPickFiles[i].data, 160); } catch (e) { /* illisible */ }
    if (gen !== zipPickGen || !ph) return;
    ph.outerHTML = url ? `<img src="${url}" alt="">` : '<div class="ph">🧊</div>';
    await new Promise(r => setTimeout(r, 30));
  }
}
$('zpList').addEventListener('change', zpCount);
$('zpAll').addEventListener('click', () => {
  const on = zpChecked().length !== zipPickFiles.length;
  $('zpList').querySelectorAll('input').forEach(c => { c.checked = on; });
  zpCount();
});
$('zpGo').addEventListener('click', () => {
  const sel = zpChecked();
  if (!sel.length) return;
  zipPickDone(sel);
  closeSheet('zipPick');
});
const errMsg = (err, what = '') => err.cancel ? 'Import annulé' : '⚠️ ' + (what ? what + ' : ' : '') + err.message;
const extractedMsg = (files, name) => `📦 ${files.length} fichier${files.length > 1 ? 's' : ''} extrait${files.length > 1 ? 's' : ''} de ${name}`;

// libFilter : n'afficher que les fichiers extraits d'un favori ({ key, name }).
let libFilter = null;
// Fichiers extraits d'une même archive regroupés sous un bloc dépliable
// (clé : favori + nom du ZIP) ; les autres restent à plat. Ordre : le plus
// récent d'abord, un groupe prenant la date de son fichier le plus récent.
const libGroupsOpen = new Set();
const libItemHTML = m => `
    <div class="item${libSel && libSel.has(m.id) ? ' sel' : ''}" data-id="${esc(m.id)}">${libSel ? `<span class="libchk">${libSel.has(m.id) ? '✓' : ''}</span>` : ''}
      ${m.preview ? `<img src="${esc(m.preview)}" alt="" loading="lazy" data-zoom title="Agrandir">` : `<div class="ph" data-zoom title="Vue 3D">${m.noThumb ? '🧊' : '⏳'}</div>`}
      <div class="body"><div class="name">${esc(m.name)}</div>
        <div class="meta">${esc(m.model || '')}${m.model ? ' · ' : ''}${fmtSize(m.size)} · ${new Date(m.date).toLocaleDateString('fr-FR')}</div></div>
      <div class="acts"><button data-act="open" class="primary">✂️</button><button data-act="del">🗑️</button></div>
    </div>`;
function libHTML(all) {
  if (libFilter) return all.map(libItemHTML).join('');   // déjà filtré sur un favori
  const rows = [], groups = new Map();
  for (const m of all) {
    if (!m.zip) { rows.push({ date: m.date, m }); continue; }
    const k = (m.fav || '') + '|' + m.zip;
    let g = groups.get(k);
    if (!g) { g = { k, date: m.date, files: [], name: m.model || m.zip.replace(/\.zip$/i, ''), zip: m.zip }; groups.set(k, g); rows.push(g); }
    g.files.push(m);
    g.date = Math.max(g.date, m.date);
  }
  rows.sort((a, b) => b.date - a.date);
  return rows.map(r => {
    if (r.m) return libItemHTML(r.m);
    if (r.files.length === 1) return libItemHTML(r.files[0]);
    const size = r.files.reduce((t, m) => t + (m.size || 0), 0);
    const thumbs = r.files.filter(m => m.preview).slice(0, 3).map(m => `<img src="${esc(m.preview)}" alt="">`).join('');
    return `<details class="zgroup" data-g="${esc(r.k)}"${libGroupsOpen.has(r.k) ? ' open' : ''}>
      <summary><span class="zthumbs">${thumbs || '<span class="ph">📦</span>'}</span>
        <span class="body"><span class="name">📦 ${esc(r.name)}</span>
        <span class="meta">${r.files.length} fichiers · ${fmtSize(size)}${r.name !== r.zip.replace(/\.zip$/i, '') ? ' · ' + esc(r.zip) : ''}</span></span>
        <button type="button" class="zdel" data-gdel="${esc(r.k)}" title="Supprimer tout le groupe">🗑️</button></summary>
      ${r.files.map(libItemHTML).join('')}
    </details>`;
  }).join('');
}
// 🧩 Plusieurs pièces : cocher des fichiers puis « Trancher ensemble » → un seul
// plateau, chaque pièce posée à plat, tournée pour tenir le moins de place,
// placement optimisé (voir shelfPack).
let libSel = null;
function libSelBar() {
  $('libSelBar').hidden = !libSel;
  $('libMultiBtn').classList.toggle('on', !!libSel);
  $('libList').classList.toggle('selecting', !!libSel);
  if (!libSel) return;
  $('libSelN').textContent = libSel.size ? `${libSel.size} fichier${libSel.size > 1 ? 's' : ''} coché${libSel.size > 1 ? 's' : ''}` : 'Coche les fichiers à imprimer ensemble';
  $('libSelGo').disabled = libSel.size < 1;
}
async function sliceTogether() {
  const ids = [...libSel];
  const ms = (await Promise.all(ids.map(id => DB.get(id)))).filter(Boolean);
  if (!ms.length) return;
  $('libSelGo').disabled = true; $('libSelGo').textContent = '⏳ Préparation…';
  try {
    const items = [];
    for (const m of ms.slice(0, -1)) {
      const { objects } = await loadModel(m.name, m.data);
      const raw = objects.length > 1 ? concat(objects.map(o => o.tris)) : objects[0].tris;
      const rot = m.src === 'litho' ? [0, 0, 0] : initialRotation(raw);
      let tris = prepare(raw, { rot, scale: [100, 100, 100] });
      const az = compactRotZ(tris);
      if (az) { rot[2] = normDeg((rot[2] || 0) + az); tris = prepare(raw, { rot, scale: [100, 100, 100] }); }
      const sz = bounds(tris).size, lim = bedLim();
      if (sz.some((d, k) => d > lim[k] + 0.05)) { toast(`⚠️ « ${m.name} » trop grand pour le plateau : ignoré`, 4000); continue; }
      items.push({ name: m.name, tris, count: 1, data: m.data, model: m.model, litho: m.src === 'litho', rot, scale: [100, 100, 100], sel: objects.length > 1 ? -1 : 0 });
    }
    const last = ms[ms.length - 1];
    libSel = null; libSelBar(); renderLibrary();
    plateCarry = items.length ? items : null;
    openAtelier(last.name, last.data, last.model || '', { litho: last.src === 'litho' });
    if (items.length) toast(`🧩 ${items.length + 1} pièces sur le plateau, placement optimisé`, 3500);
  } catch (e) {
    toast('⚠️ ' + e.message, 5000);
  } finally {
    $('libSelGo').disabled = false; $('libSelGo').textContent = '✂️ Trancher ensemble';
  }
}
$('libMultiBtn').addEventListener('click', () => { libSel = libSel ? null : new Set(); libSelBar(); renderLibrary(); });
$('libSelCancel').addEventListener('click', () => { libSel = null; libSelBar(); renderLibrary(); });
$('libSelGo').addEventListener('click', sliceTogether);

async function renderLibrary() {
  let all = [];
  try { all = (await DB.all()).sort((a, b) => b.date - a.date); } catch (e) { toast('Stockage local indisponible'); }
  $('nFiles').textContent = all.length ? `(${all.length})` : '';
  if (libFilter) all = all.filter(m => m.fav === libFilter.key);
  $('libFilter').hidden = !libFilter;
  if (libFilter) $('libFilterName').textContent = `📦 ${libFilter.name} · ${all.length} fichier${all.length > 1 ? 's' : ''}`;
  $('libEmpty').hidden = all.length > 0;
  $('libList').innerHTML = libHTML(all);
  makeMissingThumbs(all.filter(m => !m.preview && !m.noThumb));
}

// Fichiers sans image (import local, lien direct…) : rendu 3D de la pièce, une
// à la fois, mémorisé dans la bibliothèque.
let thumbBusy = false;
async function makeMissingThumbs(list) {
  if (thumbBusy || !list.length) return;
  thumbBusy = true;
  try {
    const { renderThumb } = await import('./thumb.js');
    for (const m of list) {
      let preview = '';
      try { if (m.size < 60e6) preview = await renderThumb(m.name, m.data); } catch (e) { /* fichier illisible */ }
      const cur = await DB.get(m.id);
      if (!cur) continue;
      if (preview) cur.preview = preview; else cur.noThumb = true;
      await DB.put(cur);
      const ph = $('libList').querySelector(`.item[data-id="${CSS.escape(m.id)}"] .ph`);
      if (ph) ph.outerHTML = preview ? `<img src="${preview}" alt="" data-zoom title="Agrandir">` : '<div class="ph" data-zoom title="Vue 3D">🧊</div>';
      await new Promise(r => setTimeout(r, 50));
    }
  } catch (e) { /* rendu 3D indisponible (WebGL) */ }
  thumbBusy = false;
}
$('libFilterOff').addEventListener('click', () => { libFilter = null; renderLibrary(); });
$('libList').addEventListener('toggle', e => {
  const d = e.target.closest && e.target.closest('details.zgroup');
  if (d) { if (d.open) libGroupsOpen.add(d.dataset.g); else libGroupsOpen.delete(d.dataset.g); }
}, true);
$('libList').addEventListener('click', async e => {
  // mode « 🧩 Plusieurs pièces » : un appui coche / décoche le fichier
  if (libSel) {
    const it = e.target.closest('.item');
    if (it && !e.target.closest('[data-gdel]')) {
      e.preventDefault(); e.stopPropagation();
      const id = it.dataset.id;
      if (libSel.has(id)) libSel.delete(id); else libSel.add(id);
      it.classList.toggle('sel', libSel.has(id));
      const c = it.querySelector('.libchk'); if (c) c.textContent = libSel.has(id) ? '✓' : '';
      libSelBar();
      return;
    }
  }
  const gd = e.target.closest('[data-gdel]');
  if (gd) {
    e.preventDefault(); e.stopPropagation();
    const k = gd.dataset.gdel;
    const files = (await DB.all()).filter(m => m.zip && (m.fav || '') + '|' + m.zip === k);
    if (!files.length || !confirm(`Supprimer les ${files.length} fichiers de cette archive ?`)) return;
    for (const m of files) await DB.del(m.id);
    libGroupsOpen.delete(k);
    renderLibrary();
    refreshFavCounts();
    toast(`🗑️ ${files.length} fichiers supprimés`);
    return;
  }
  const z = e.target.closest('[data-zoom]');
  if (z) {
    const items = [...$('libList').querySelectorAll('[data-zoom]')];
    openLightbox(items.map(i => ({ src: i.src || '', model: i.closest('.item').dataset.id, cap: i.closest('.item').querySelector('.name').textContent })), items.indexOf(z));
    return;
  }
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.closest('.item').dataset.id;
  if (b.dataset.act === 'del') {
    if (!confirm('Supprimer ce fichier de l\'appli ?')) return;
    await DB.del(id);
    renderLibrary();
    refreshFavCounts();
  } else {
    const m = await DB.get(id);
    if (m) openAtelier(m.name, m.data, m.model || '', { litho: m.src === 'litho' });
  }
});
$('fileInput').addEventListener('change', async e => {
  const fromDetail = !$('detail').hidden;
  const one = e.target.files.length === 1;
  if (fromDetail) { showTab('library'); if (!one) closeSheet('detail'); }
  const d = fromDetail && curDetail;
  const meta = d ? { src: d.src, model: d.name, preview: d.images[0] || '', url: d.url, ...(isFav(d.src, d.id) ? { fav: favKey(d.src, d.id) } : {}) } : { src: 'local' };
  for (const f of e.target.files) {
    try {
      const files = await keepAll(f.name, await f.arrayBuffer(), meta);
      if (files.length > 1 || files[0].path) toast(extractedMsg(files, f.name), 4000);
      if (one && files.length === 1) openAtelier(files[0].name, files[0].data, '', { replace: fromDetail });
      else if (one && fromDetail) closeSheet('detail');
    } catch (err) { toast(errMsg(err, f.name), 5000); }
  }
  e.target.value = '';
  renderLibrary();
  if (meta.fav) { const fav = favs.find(x => favKey(x.src, x.id) === meta.fav); if (fav) { fav.files = (await DB.all()).filter(m => m.fav === meta.fav).length; saveFavs(); renderFavs(); } }
});

// ---------------- visionneuse plein écran ----------------
// Zoom à deux doigts ou double appui, glisser pour déplacer, ‹ › pour changer d'image.
const LB = { list: [], i: 0, s: 1, x: 0, y: 0, mode: 'img' };
// Élément : { src, cap, model? } — model = id d'un fichier de la bibliothèque → vue 3D possible.
function openLightbox(list, i = 0) {
  LB.list = list; LB.i = Math.max(0, i);
  LB.mode = list[LB.i] && (list[LB.i].model || list[LB.i].tris) ? '3d' : 'img';   // un fichier 3D s'ouvre en 3D
  showLb();
  openSheet('lightbox');
}
function showLb() {
  const it = LB.list[LB.i];
  $('lbImg').src = it.src || '';
  $('lbCap').textContent = (it.cap || '') + (LB.list.length > 1 ? `  ·  ${LB.i + 1}/${LB.list.length}` : '');
  $('lbPrev').hidden = $('lbNext').hidden = LB.list.length < 2;
  const has3d = !!(it.model || it.tris);
  $('lbMode').hidden = !has3d || !it.src;
  if (!has3d) LB.mode = 'img';
  if (!it.src && has3d) LB.mode = '3d';
  $('lbMode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.mode === LB.mode));
  $('lbStage').hidden = LB.mode !== 'img';
  $('lb3d').hidden = LB.mode !== '3d';
  lbSet(1, 0, 0);
  if (LB.mode === '3d') lb3dShow(it); else lb3dStop();
}
$('lbMode').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  LB.mode = b.dataset.mode;
  showLb();
});

// Vue 3D dynamique : rotation au doigt, zoom à deux doigts, rotation auto jusqu'au premier geste.
let lbViewer = null, lbLoad = 0;
async function lb3dShow(it) {
  const n = ++lbLoad;
  $('lb3dMsg').hidden = false;
  $('lb3dMsg').textContent = '⏳ Chargement de la pièce…';
  try {
    let tris = it.tris;   // atelier : pièce déjà orientée / mise à l'échelle
    if (!tris) {
      const m = await DB.get(it.model);
      if (!m) throw new Error('Fichier introuvable');
      const { objects } = await loadModel(m.name, m.data);
      if (n !== lbLoad) return;
      const raw = objects.length > 1 ? concat(objects.map(o => o.tris)) : objects[0].tris;
      tris = prepare(raw, { rot: m.src === 'litho' ? [0, 0, 0] : initialRotation(raw) });
    }
    if (!lbViewer) {
      const { Viewer } = await import('./viewer.js');
      if (n !== lbLoad) return;
      lbViewer = new Viewer($('lb3dView'), cfg.bed);
      lbViewer.controls.autoRotateSpeed = 2.5;
      lbViewer.controls.addEventListener('start', () => { lbViewer.controls.autoRotate = false; });
    }
    lbViewer.resize();
    const [bx, by, bz] = bounds(tris).size;
    lbViewer.show(tris, bx > cfg.bed || by > cfg.bed || bz > 250);
    // En portrait, le champ horizontal est étroit : reculer pour que la pièce tienne en largeur.
    const v = lbViewer, el = $('lb3dView'), asp = (el.clientWidth || 1) / (el.clientHeight || 1);
    const k = Math.max(1.15, 1.15 / asp);
    v.camera.position.sub(v.controls.target).multiplyScalar(k).add(v.controls.target);
    v.controls.update();
    lbViewer.controls.autoRotate = true;
    const [x, y, z] = bounds(tris).size;
    $('lb3dMsg').textContent = `${x.toFixed(1)} × ${y.toFixed(1)} × ${z.toFixed(1)} mm · tourne au doigt, zoome à deux doigts`;
    setTimeout(() => { if (n === lbLoad) $('lb3dMsg').hidden = true; }, 4000);
  } catch (e) {
    if (n === lbLoad) $('lb3dMsg').textContent = '⚠️ ' + e.message;
  }
}
function lb3dStop() {
  lbLoad++;
  if (lbViewer) { lbViewer.dispose(); lbViewer = null; }
}
function lbSet(s, x, y) {
  LB.s = Math.min(6, Math.max(1, s));
  if (LB.s === 1) { x = 0; y = 0; }
  LB.x = x; LB.y = y;
  $('lbImg').style.transform = `translate(${x}px, ${y}px) scale(${LB.s})`;
}
const lbStep = d => { LB.i = (LB.i + d + LB.list.length) % LB.list.length; showLb(); };
$('lbPrev').addEventListener('click', () => lbStep(-1));
$('lbNext').addEventListener('click', () => lbStep(1));
(() => {
  const st = $('lbStage');
  let pts = new Map(), start = null, lastTap = 0, moved = false;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  st.addEventListener('pointerdown', e => {
    st.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = false;
    start = { s: LB.s, x: LB.x, y: LB.y, px: e.clientX, py: e.clientY, d: pts.size === 2 ? dist() : 0 };
  });
  st.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId) || !start) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      if (!start.d) start = { ...start, d: dist(), s: LB.s };
      lbSet(start.s * dist() / start.d, LB.x, LB.y);
      moved = true;
    } else if (pts.size === 1) {
      const dx = e.clientX - start.px, dy = e.clientY - start.py;
      if (Math.abs(dx) + Math.abs(dy) > 8) moved = true;
      if (LB.s > 1) lbSet(LB.s, start.x + dx, start.y + dy);
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (pts.size) { const [p] = [...pts.values()]; start = { s: LB.s, x: LB.x, y: LB.y, px: p.x, py: p.y, d: 0 }; return; }
    const dx = e.clientX - (start ? start.px : e.clientX);
    if (LB.s === 1 && moved && Math.abs(dx) > 60 && LB.list.length > 1) { lbStep(dx < 0 ? 1 : -1); return; }   // balayage
    if (!moved) {
      const now = Date.now();
      if (now - lastTap < 300) { lbSet(LB.s > 1 ? 1 : 2.5, 0, 0); lastTap = 0; }                   // double appui
      else { lastTap = now; if (e.target === st && LB.s === 1) setTimeout(() => { if (lastTap === now) closeSheet('lightbox'); }, 320); }
    }
    start = null;
  };
  st.addEventListener('pointerup', up);
  st.addEventListener('pointercancel', up);
  st.addEventListener('wheel', e => { e.preventDefault(); lbSet(LB.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15), LB.x, LB.y); }, { passive: false });
})();

// ---------------- favoris ----------------
// Modèles mis de côté (pas les fichiers) : { src, id, name, img, author, date }.
const FAV_KEY = 'imprim3d:favs';
let favs = [];
try { favs = JSON.parse(localStorage.getItem(FAV_KEY) || '[]'); } catch (e) { favs = []; }
const favKey = (src, id) => src + ':' + id;
const isFav = (src, id) => favs.some(f => favKey(f.src, f.id) === favKey(src, id));
function saveFavs() { try { localStorage.setItem(FAV_KEY, JSON.stringify(favs)); } catch (e) { toast('Stockage local indisponible'); } }
// La description (texte), les photos et le lien du modèle sont gardés dans le
// favori : la fiche reste lisible même si le site ne répond plus ou hors ligne.
const DESC_MAX = 20000;
const descOf = d => htmlToText(d.html).slice(0, DESC_MAX);
function favInfo(fav, d) {
  if (d.name) fav.name = d.name;
  if (d.author) fav.author = d.author;
  if (d.url) fav.url = d.url;
  if (d.images && d.images.length) { fav.images = d.images.slice(0, 8); if (!fav.img) fav.img = d.images[0]; }
  const desc = descOf(d);
  if (desc) fav.desc = desc;
}
function toggleFav(it) {
  const k = favKey(it.src, it.id);
  if (isFav(it.src, it.id)) { favs = favs.filter(f => favKey(f.src, f.id) !== k); toast('☆ Retiré des favoris'); }
  else {
    const fav = { src: it.src, id: String(it.id), name: it.name || '', img: it.img || '', author: it.author || '', date: Date.now() };
    if (it.detail) favInfo(fav, it.detail);
    favs.unshift(fav);
    toast('⭐ Ajouté aux favoris (📂 Mes fichiers → ⭐ Favoris)');
    if (!it.detail) fetchFavInfo(fav);
  }
  saveFavs();
  // met à jour toutes les étoiles visibles de ce modèle
  document.querySelectorAll(`[data-fav="${CSS.escape(k)}"]`).forEach(el => { const on = isFav(it.src, it.id); el.textContent = on ? '⭐' : '☆'; el.classList.toggle('on', on); });
  if (curDetail && favKey(curDetail.src, curDetail.id) === k) setDetailFav();
  renderFavs();
}
// Favori ajouté depuis une vignette : la fiche n'a pas été chargée → la
// récupérer en arrière-plan pour garder sa description.
async function fetchFavInfo(fav) {
  const S = SOURCES[fav.src];
  if (!S || !S.detail || fav.src === 'all') return;
  try {
    const d = await S.detail(fav.id, { token: cfg.tvToken });
    const cur = favs.find(x => favKey(x.src, x.id) === favKey(fav.src, fav.id));
    if (!cur) return;
    favInfo(cur, d);
    saveFavs();
    renderFavs();
  } catch (e) { /* site injoignable : réessayé à la prochaine ouverture de la fiche */ }
}
const favMark = it => { const on = isFav(it.src, it.id); return `<span class="fav${on ? ' on' : ''}" role="button" aria-label="Favori" data-fav="${esc(favKey(it.src, it.id))}">${on ? '⭐' : '☆'}</span>`; };
// inFavs : carte de l'onglet Favoris → bouton 📦 (ajouter un ZIP) et lien vers les fichiers extraits.
function cardHTML(it, showSite, inFavs = false) {
  const k = esc(favKey(it.src, it.id));
  const site = it.src === 'zip' ? '📦 ZIP' : (DIRECT.has(it.src) ? '⬇️ ' : '') + (SOURCES[it.src]?.label || it.src);
  return `
      <button class="mcard${inFavs && favSel && favSel.has(favKey(it.src, it.id)) ? ' sel' : ''}" data-src="${esc(it.src)}" data-id="${esc(it.id)}">
        ${favMark(it)}
        ${inFavs ? `<span class="zipb" role="button" aria-label="Ajouter un ZIP" title="Ajouter un ZIP : les .stl sont extraits dans Mes fichiers" data-zip="${k}">📦</span>` : ''}
        ${it.img ? `<img src="${esc(it.img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="noimg">${it.src === 'zip' ? '📦' : '🧊'}</span>`}
        <span class="t">${esc(it.name)}</span>
        <span class="m">${showSite ? `<i class="badge">${esc(site)}</i> ` : ''}${esc(it.author)}${it.likes != null ? ' · ❤️ ' + it.likes : ''}</span>
        ${inFavs && it.desc ? `<span class="d">${esc(it.desc.slice(0, 200))}</span>` : ''}
        ${inFavs && it.files ? `<span class="m"><i class="badge files" role="button" data-favfiles="${k}">📂 ${it.files} fichier${it.files > 1 ? 's' : ''}</i></span>` : ''}
        ${inFavs ? `<span class="selmark" aria-hidden="true">${favSel && favSel.has(favKey(it.src, it.id)) ? '✓' : ''}</span>` : ''}
      </button>`;
}
// Garde les infos des vignettes affichées, pour ajouter un favori sans refaire de requête.
const shown = new Map();
function onCardClick(e) {
  const f = e.target.closest('[data-fav]');
  const c = e.target.closest('.mcard');
  if (!c) return;
  const k = favKey(c.dataset.src, c.dataset.id);
  if (favSel && c.closest('#favGrid')) { e.stopPropagation(); favSelToggle(k); return; }
  if (f) { e.stopPropagation(); toggleFav(shown.get(k) || favs.find(x => favKey(x.src, x.id) === k)); return; }
  const fav = favs.find(x => favKey(x.src, x.id) === k);
  if (e.target.closest('[data-zip]')) { e.stopPropagation(); pickZip(fav); return; }
  if (e.target.closest('[data-favfiles]')) { e.stopPropagation(); showFavFiles(fav || { src: c.dataset.src, id: c.dataset.id, name: '' }); return; }
  openDetail(c.dataset.src, c.dataset.id);
}
function renderFavs() {
  $('nFavs').textContent = favs.length ? `(${favs.length})` : '';
  $('favEmpty').hidden = favs.length > 0;
  if (favSel) for (const k of [...favSel]) if (!favs.some(f => favKey(f.src, f.id) === k)) favSel.delete(k);
  $('favGrid').classList.toggle('selecting', !!favSel);
  $('favGrid').innerHTML = favs.map(f => cardHTML(f, true, true)).join('');
  favSelBar();
}

// ---- suppression multiple ----
// « ☑️ Sélectionner » : un appui coche / décoche une carte ; « 🗑️ Supprimer »
// retire les favoris cochés (et, sur demande, les fichiers extraits de leurs ZIP).
let favSel = null;
function favSelBar() {
  const on = !!favSel;
  $('favTools').hidden = on;
  $('favSelBar').hidden = !on;
  if (!on) return;
  const n = favSel.size;
  $('favSelN').textContent = n ? `${n} sélectionné${n > 1 ? 's' : ''}` : 'Touche les favoris à supprimer';
  $('favSelAll').textContent = n === favs.length && n ? 'Aucun' : 'Tout';
  $('favSelDel').disabled = !n;
}
function favSelToggle(k) {
  if (favSel.has(k)) favSel.delete(k); else favSel.add(k);
  const card = [...$('favGrid').children].find(c => favKey(c.dataset.src, c.dataset.id) === k);
  if (card) { card.classList.toggle('sel', favSel.has(k)); card.querySelector('.selmark').textContent = favSel.has(k) ? '✓' : ''; }
  favSelBar();
}
function favSelMode(on) { favSel = on ? new Set() : null; renderFavs(); }
$('favSelBtn').addEventListener('click', () => favSelMode(true));
$('favSelCancel').addEventListener('click', () => favSelMode(false));
$('favSelAll').addEventListener('click', () => {
  favSel = favSel.size === favs.length ? new Set() : new Set(favs.map(f => favKey(f.src, f.id)));
  renderFavs();
});
$('favSelDel').addEventListener('click', async () => {
  const keys = new Set(favSel);
  if (!keys.size) return;
  const n = keys.size;
  if (!confirm(`Retirer ${n} favori${n > 1 ? 's' : ''} ?`)) return;
  let files = [];
  try { files = (await DB.all()).filter(m => m.fav && keys.has(m.fav)); } catch (e) { /* stockage indisponible */ }
  let delFiles = false;
  if (files.length) delFiles = confirm(`Supprimer aussi les ${files.length} fichier${files.length > 1 ? 's' : ''} extrait${files.length > 1 ? 's' : ''} de leurs ZIP (📂 Fichiers) ?\n\nOK = supprimer · Annuler = les garder`);
  favs = favs.filter(f => !keys.has(favKey(f.src, f.id)));
  saveFavs();
  if (delFiles) for (const m of files) await DB.del(m.id);
  else for (const m of files) { delete m.fav; await DB.put(m); }   // fichiers gardés, détachés du favori
  favSel = null;
  renderFavs();
  renderLibrary();
  document.querySelectorAll('[data-fav]').forEach(el => { const k = el.dataset.fav; if (keys.has(k)) { el.textContent = '☆'; el.classList.remove('on'); } });
  if (curDetail && keys.has(favKey(curDetail.src, curDetail.id))) setDetailFav();
  toast(`🗑️ ${n} favori${n > 1 ? 's' : ''} retiré${n > 1 ? 's' : ''}` + (delFiles ? ` et ${files.length} fichier${files.length > 1 ? 's' : ''} supprimé${files.length > 1 ? 's' : ''}` : ''));
});

// ---- ZIP dans les favoris ----
// 📦 sur un favori : le ZIP (téléchargé depuis Printables, Thingiverse…) est
// rattaché à ce modèle. « Importer un ZIP » sans favori : le ZIP devient un favori.
// Dans les deux cas, les .stl / .3mf sont extraits dans Mes fichiers.
let zipTarget = null;
function pickZip(fav) { zipTarget = fav || null; $('zipInput').click(); }
$('zipBtn').addEventListener('click', () => pickZip(null));
$('zipInput').addEventListener('change', async e => {
  const target = zipTarget;
  zipTarget = null;
  for (const f of [...e.target.files]) {
    try { await importZipToFav(f.name, await f.arrayBuffer(), target); } catch (err) { toast(errMsg(err, f.name), 5000); }
  }
  e.target.value = '';
});
async function importZipToFav(name, data, target) {
  toast('⏳ Extraction de ' + name + '…', 60000);
  let files = await unpack(name, data);
  if (!files.some(f => f.path)) {
    if (!isZip(data)) throw new Error('ce n\'est pas une archive ZIP');
    files = files.map(f => ({ ...f, path: f.name }));   // ZIP qui est en fait un .3mf
  }
  if (files.length > 1) files = await pickZipFiles(name, files);
  let fav = target && favs.find(x => favKey(x.src, x.id) === favKey(target.src, target.id));
  if (!fav) {
    fav = { src: 'zip', id: name + ':' + data.byteLength, name: name.replace(/\.zip$/i, ''), img: '', author: '', date: Date.now() };
    const old = favs.find(x => favKey(x.src, x.id) === favKey(fav.src, fav.id));
    if (old) fav = old; else favs.unshift(fav);
  }
  const k = favKey(fav.src, fav.id);
  const meta = { src: fav.src === 'zip' ? 'zip' : fav.src, model: fav.name, fav: k, preview: fav.img || '' };
  for (const f of files) f.id = await keepFile(f.name, f.data, { ...meta, fileId: k + '/' + name + '/' + f.path, zip: name });
  // Compte les fichiers réellement rangés pour ce favori (un ZIP réimporté ne double pas).
  fav.files = (await DB.all()).filter(m => m.fav === k).length;
  fav.zip = name;
  if (!fav.desc) { const r = await zipReadme(data); if (r) fav.desc = (r.html ? htmlToText(r.text) : r.text.trim()).slice(0, DESC_MAX); }
  if (fav.src === 'zip') fav.author = `${fav.files} fichier${fav.files > 1 ? 's' : ''} 3D`;
  saveFavs();
  renderFavs();
  toast(extractedMsg(files, name) + ' → 📂 Mes fichiers', 4000);
  // Favori sans image : rendu 3D du premier fichier.
  if (!fav.img) {
    try {
      const { renderThumb } = await import('./thumb.js');
      const f = files.find(x => x.data.byteLength < 60e6);
      if (f) { fav.img = await renderThumb(f.name, f.data, 400); saveFavs(); renderFavs(); }
    } catch (err) { /* rendu 3D indisponible */ }
  }
}
// Après suppression d'un fichier : remet à jour « 📂 N fichiers » des favoris.
async function refreshFavCounts() {
  if (!favs.some(f => f.files)) return;
  const all = await DB.all();
  let changed = false;
  for (const f of favs) {
    if (!f.files) continue;
    const n = all.filter(m => m.fav === favKey(f.src, f.id)).length;
    if (n !== f.files) { f.files = n; if (f.src === 'zip') f.author = `${n} fichier${n > 1 ? 's' : ''} 3D`; changed = true; }
  }
  if (changed) { saveFavs(); renderFavs(); }
}
function showFavFiles(fav) {
  libFilter = { key: favKey(fav.src, fav.id), name: fav.name || fav.zip || 'Favori' };
  cfg.libView = 'files'; saveCfg();
  showLibView();
  renderLibrary();
}
$('favGrid').addEventListener('click', onCardClick);
$('libSeg').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  cfg.libView = b.dataset.view; saveCfg();
  if (favSel) favSelMode(false);
  if (libFilter) { libFilter = null; renderLibrary(); }
  showLibView();
});
function showLibView() {
  const v = cfg.libView === 'favs' ? 'favs' : 'files';
  $('libSeg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.view === v));
  $('libFiles').hidden = v !== 'files';
  $('libFavs').hidden = v !== 'favs';
  if (v === 'favs') renderFavs();
}
function setDetailFav() {
  const on = curDetail && isFav(curDetail.src, curDetail.id);
  $('dFav').textContent = on ? '⭐' : '☆';
  $('dFav').classList.toggle('on', !!on);
  $('dFav').title = on ? 'Retirer des favoris' : 'Ajouter aux favoris';
}
$('dFav').addEventListener('click', () => {
  if (!curDetail) return;
  toggleFav({ src: curDetail.src, id: curDetail.id, name: curDetail.name, img: curDetail.images[0] || '', author: curDetail.author, detail: curDetail.offline ? null : curDetail });
});

// ---------------- parcourir les sources ----------------
SOURCES.all = allSources(() => cfg.tvToken);
// Dernière recherche (site, tri, mots) reprise au lancement de l'appli.
const last = cfg.browse || {};
const lastSrc = SOURCES[last.src] ? last.src : 'all';
const browse = { src: lastSrc, mode: SOURCES[lastSrc].modes.some(m => m[0] === last.mode) ? last.mode : null, cat: last.cat || null, query: last.query || '', next: null, loading: false };
const saveBrowse = () => { cfg.browse = { src: browse.src, mode: browse.mode, cat: browse.cat, query: browse.query }; saveCfg(); };
$('searchInput').value = browse.query;
$('srcSeg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.src === browse.src));
$('srcSeg').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  browse.src = b.dataset.src;
  browse.mode = null;
  browse.cat = null;
  $('srcSeg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  loadList(true);
});
$('modeChips').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  browse.mode = b.dataset.mode;
  browse.query = '';
  $('searchInput').value = '';
  loadList(true);
});
// ---- catégories ----
// Chargées une fois par site (Printables : catégories du site ; Thingiverse :
// API avec jeton ; Thangs : thèmes). Une catégorie s'applique hors recherche.
const catCache = {};
async function renderCats() {
  const S = SOURCES[browse.src], sel = $('catSel');
  if (!S.cats) { sel.hidden = true; return; }
  let cats = catCache[browse.src];
  if (!cats) {
    try { cats = await S.cats({ token: cfg.tvToken }); } catch (e) { cats = []; }
    if (cats.length) catCache[browse.src] = cats;
  }
  if (!cats.length) { sel.hidden = true; return; }
  const opt = c => `<option value="${esc(c.id)}"${String(c.id) === String(browse.cat) ? ' selected' : ''}>${esc(c.label)}</option>`;
  const groups = [...new Set(cats.map(c => c.group).filter(Boolean))];
  sel.innerHTML = `<option value="">🗂️ Toutes les catégories</option>` + (groups.length
    ? groups.map(g => `<optgroup label="${esc(g)}">${cats.filter(c => c.group === g).map(opt).join('')}</optgroup>`).join('')
    : cats.map(opt).join(''));
  sel.disabled = !!browse.query;
  sel.hidden = false;
}
$('catSel').addEventListener('change', () => {
  browse.cat = $('catSel').value || null;
  browse.query = '';
  $('searchInput').value = '';
  loadList(true);
});

$('searchForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = $('searchInput').value.trim();
  if (/^https?:\/\//i.test(v) || /\.(com|org)\//i.test(v)) { handleLink(v); return; }
  search(v);
});
function search(v) {
  browse.query = v;
  $('searchInput').value = v;
  $('searchInput').blur();
  rememberSearch(v);
  loadList(true);
}

// ---- recherches récentes ----
// Les 15 dernières, la plus récente d'abord, sans doublon (casse ignorée).
// Gardées dans les réglages, donc aussi dans la sauvegarde Home Assistant.
const MAX_SEARCHES = 15;
if (!Array.isArray(cfg.searches)) cfg.searches = [];
function rememberSearch(v) {
  if (!v) return;
  cfg.searches = [v, ...cfg.searches.filter(x => x.toLowerCase() !== v.toLowerCase())].slice(0, MAX_SEARCHES);
  saveCfg();
  renderSearches();
}
function renderSearches() {
  const list = cfg.searches;
  $('recentChips').hidden = !list.length;
  $('recentChips').innerHTML = list.length ? '<span class="lbl">🕘</span>' + list.map((q, i) => `
    <span class="rchip${q === browse.query ? ' on' : ''}" data-i="${i}"><button type="button" data-act="go">${esc(q)}</button><button type="button" data-act="rm" aria-label="Oublier" title="Oublier">✕</button></span>`).join('')
    + '<button type="button" class="rclear" data-act="clear">Tout effacer</button>' : '';
  $('searchHist').innerHTML = list.map(q => `<option value="${esc(q)}">`).join('');
}
$('recentChips').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  const i = +(b.closest('[data-i]')?.dataset.i ?? -1);
  if (b.dataset.act === 'go') search(cfg.searches[i]);
  else if (b.dataset.act === 'rm') { cfg.searches.splice(i, 1); saveCfg(); renderSearches(); }
  else if (b.dataset.act === 'clear' && confirm('Effacer les recherches récentes ?')) { cfg.searches = []; saveCfg(); renderSearches(); }
});
renderSearches();
$('pasteBtn').addEventListener('click', () => askLink());
$('linkBtn').addEventListener('click', () => askLink({ toLibrary: true }));
$('moreBtn').addEventListener('click', () => loadList(false));
// Défilement infini : charge la suite quand le bas de la liste approche.
if ('IntersectionObserver' in window) {
  // Au plus une page toutes les 1,5 s, pour ne pas déclencher les protections anti-robot des sites.
  new IntersectionObserver(es => {
    if (es.some(e => e.isIntersecting) && browse.next != null && !browse.loading && Date.now() - (browse.last || 0) > 1500) loadList(false);
  },
    { rootMargin: '600px' }).observe($('moreBtn'));
}

const DIRECT = new Set(['printables', 'thingiverse']);   // téléchargement sans quitter l'appli
function renderModes() {
  const S = SOURCES[browse.src];
  if (!browse.mode) browse.mode = S.modes[0][0];
  $('modeChips').innerHTML = S.modes.map(([k, l]) => `<button data-mode="${k}" class="${!browse.query && k === browse.mode ? 'on' : ''}">${l}</button>`).join('');
  renderCats();
  const note = $('srcNote');
  if (browse.src === 'thingiverse' && !cfg.tvToken) {
    note.hidden = false;
    note.innerHTML = 'Thingiverse : jeton gratuit à saisir dans ⚙️ Réglages, ou passe par le site :<br><button class="ghost" id="tvSite">🌐 Chercher sur Thingiverse</button>';
    $('tvSite').onclick = openThingiverse;
  } else if (browse.src === 'makerworld' || browse.src === 'thangs') {
    note.hidden = false;
    note.textContent = `${SOURCES[browse.src].label} : parcourir sans compte, modèles gratuits uniquement. Le téléchargement exige un compte : la fiche explique comment récupérer le fichier.`;
  } else if (browse.src === 'all' && isNative) {
    note.hidden = false;
    note.textContent = 'Modèles gratuits de Printables, MakerWorld, Thangs' + (cfg.tvToken ? ', Thingiverse' : '') + '. ⬇️ = téléchargement direct dans l\'appli.';
  } else if (!isNative) {
    note.hidden = false;
    note.textContent = 'Version web : les sites de modèles refusent les requêtes du navigateur (CORS). Les sources marchent dans l\'appli Android ; ici, importe un fichier depuis 📂 Mes fichiers.';
  } else note.hidden = true;
}

async function loadList(reset) {
  if (reset) { saveBrowse(); renderSearches(); }   // même si une liste charge encore
  if (browse.loading) { if (reset) browse.pending = true; return; }   // relancée à la fin du chargement en cours
  browse.pending = false;
  renderModes();
  const S = SOURCES[browse.src];
  if (reset) { browse.next = null; $('grid').innerHTML = ''; }
  $('gridEmpty').hidden = true;
  $('moreBtn').hidden = true;
  browse.loading = true;
  browse.last = Date.now();
  const ph = document.createElement('p');
  ph.className = 'empty';
  ph.textContent = '⏳ Chargement…';
  $('grid').after(ph);
  try {
    if (browse.src === 'thingiverse' && !cfg.tvToken) { browse.next = null; return; }
    const r = await S.list({ mode: browse.mode, query: browse.query, cat: browse.query ? null : browse.cat, page: browse.next, token: cfg.tvToken });
    if (browse.pending) return;                     // recherche changée entre-temps : résultat périmé
    browse.next = r.next;
    const seen = new Set([...$('grid').children].map(c => c.dataset.src + c.dataset.id));
    r.items = r.items.filter(it => !seen.has(it.src + it.id));
    r.items.forEach(it => shown.set(favKey(it.src, it.id), it));
    $('grid').insertAdjacentHTML('beforeend', r.items.map(it => cardHTML(it, browse.src === 'all')).join(''));
    $('moreBtn').hidden = !r.next;
    if (!$('grid').children.length) { $('gridEmpty').hidden = false; $('gridEmpty').textContent = 'Aucun résultat.'; }
  } catch (e) {
    $('gridEmpty').hidden = false;
    $('gridEmpty').innerHTML = `⚠️ ${esc(e.message)}<br><button class="ghost" id="retryBtn">🔄 Réessayer</button>`
      + (browse.src === 'thingiverse' ? ' <button class="ghost" id="tvSite2">🌐 Chercher sur Thingiverse</button>' : '');
    $('retryBtn').onclick = () => loadList(!$('grid').children.length);
    if ($('tvSite2')) $('tvSite2').onclick = openThingiverse;
  } finally {
    ph.remove();
    browse.loading = false;
    if (browse.pending) loadList(true);
  }
}
$('grid').addEventListener('click', onCardClick);

// ---------------- fiche modèle ----------------
let curDetail = null;
async function openDetail(src, id) {
  openSheet('detail');
  curDetail = null;
  setDetailFav();
  $('dTitle').textContent = '⏳';
  $('dGallery').innerHTML = '';
  $('dFiles').innerHTML = '<p class="muted small">Chargement…</p>';
  $('dDesc').textContent = '';
  $('dAuthor').textContent = '';
  $('dExternal').hidden = true;
  $('dOpen').hidden = false;
  const fav = favs.find(x => favKey(x.src, x.id) === favKey(src, String(id)));
  if (src === 'zip' || !SOURCES[src]) { if (fav) showFavOffline(fav); return; }
  try {
    const d = await SOURCES[src].detail(id, { token: cfg.tvToken });
    curDetail = d;
    setDetailFav();
    if (fav) { favInfo(fav, d); saveFavs(); }   // garde la description à jour
    $('dTitle').textContent = d.name;
    $('dAuthor').textContent = (d.author ? 'par ' + d.author + ' · ' : '') + SOURCES[src].label;
    $('dGallery').innerHTML = d.images.slice(0, 12).map(u => `<img src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer">`).join('');
    $('dGallery').onclick = e => {
      const im = e.target.closest('img');
      if (im) openLightbox(d.images.slice(0, 12).map(src => ({ src, cap: d.name })), [...$('dGallery').children].indexOf(im));
    };
    $('dDesc').textContent = htmlToText(d.html) || '—';
    if (d.external) {
      $('dExternal').hidden = false;
      const site = SOURCES[src].label, acct = src === 'makerworld' ? 'Bambu' : site;
      $('dExternal').innerHTML = `<b>${site} ne donne pas le fichier sans compte ${acct} (gratuit).</b>
        <ol class="steps">
          <li>Touche <b>Ouvrir sur ${site}</b> et connecte-toi si besoin.</li>
          <li>Touche <b>Télécharger</b> sur le site : le fichier (.3mf / .stl) va dans <b>Téléchargements</b>.</li>
          <li>Reviens ici et touche <b>Importer le fichier téléchargé</b>.</li>
        </ol>
        <div class="btns"><button class="primary" id="dOpen2">↗️ 1. Ouvrir sur ${site}</button>
        <button id="dImport2">📂 3. Importer le fichier téléchargé</button></div>`;
      $('dOpen2').onclick = () => openExternal(d.url);
      $('dImport2').onclick = () => $('fileInput').click();
      $('dFiles').innerHTML = '';
    } else {
      $('dFiles').innerHTML = d.files.length ? d.files.map((f, i) => `
        <div class="item" data-i="${i}">
          ${f.preview ? `<img src="${esc(f.preview)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<div class="ph">🧊</div>'}
          <div class="body"><div class="name">${esc(f.name)}</div><div class="meta">${f.size ? fmtSize(f.size) : ''}</div></div>
          <div class="acts"><button data-act="open" class="primary">✂️</button><button data-act="keep">💾</button></div>
        </div>`).join('') : '<p class="muted small">Aucun fichier .stl / .3mf dans ce modèle.</p>';
    }
  } catch (e) {
    if (fav) { showFavOffline(fav, e.message); return; }
    $('dTitle').textContent = 'Erreur';
    $('dFiles').innerHTML = `<p class="note">⚠️ ${esc(e.message)}</p>`;
  }
}
// Fiche d'un favori à partir des infos gardées (ZIP importé, site injoignable).
function showFavOffline(fav, err = '') {
  const imgs = (fav.images && fav.images.length ? fav.images : [fav.img]).filter(Boolean);
  curDetail = { src: fav.src, id: fav.id, name: fav.name, author: fav.author, url: fav.url || '', images: imgs, files: [], html: '', offline: true };
  setDetailFav();
  $('dTitle').textContent = fav.name;
  $('dAuthor').textContent = fav.src === 'zip' ? '📦 ZIP importé' + (fav.zip ? ' · ' + fav.zip : '') : (fav.author ? 'par ' + fav.author + ' · ' : '') + (SOURCES[fav.src]?.label || fav.src);
  $('dOpen').hidden = !fav.url;
  $('dGallery').innerHTML = imgs.map(u => `<img src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer">`).join('');
  $('dGallery').onclick = e => {
    const im = e.target.closest('img');
    if (im) openLightbox(imgs.map(src => ({ src, cap: fav.name })), [...$('dGallery').children].indexOf(im));
  };
  $('dDesc').textContent = fav.desc || '—';
  $('dDesc').closest('details').open = !!fav.desc;
  if (/failed to fetch|network|load failed/i.test(err)) err = 'Site injoignable (hors ligne ?)';
  $('dFiles').innerHTML = (err ? `<p class="note">⚠️ ${esc(err)}<br>Fiche affichée à partir des infos enregistrées dans le favori.</p>` : '')
    + (fav.files ? `<button class="primary" id="dFavFiles">📂 Voir les ${fav.files} fichier${fav.files > 1 ? 's' : ''} extrait${fav.files > 1 ? 's' : ''}</button>` : (err ? '' : '<p class="muted small">Aucun fichier.</p>'));
  if (fav.files) $('dFavFiles').onclick = () => { closeSheet('detail'); showFavFiles(fav); };
}
$('dOpen').addEventListener('click', () => curDetail && openExternal(curDetail.url));
$('dFiles').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b || !curDetail) return;
  const f = curDetail.files[+b.closest('.item').dataset.i];
  const old = b.textContent;
  b.disabled = true;
  b.textContent = '⏳';
  try {
    const data = await f.get();
    const meta = { src: curDetail.src, fileId: f.id, model: curDetail.name, preview: f.preview || curDetail.images[0] || '', url: curDetail.url };
    const files = await keepAll(f.name, data, meta);
    if (files.length > 1) toast(extractedMsg(files, f.name) + ' → 📂 Mes fichiers', 4000);
    else if (b.dataset.act === 'keep') toast('💾 Gardé dans Mes fichiers');
    else openAtelier(files[0].name, files[0].data, curDetail.name);
  } catch (err) {
    toast(errMsg(err), 5000);
  } finally {
    b.disabled = false;
    b.textContent = old;
  }
});

// Thingiverse par le site (API souvent bloquée par Cloudflare) : le fichier
// téléchargé revient par « Partager → Imprim 3D » ou 📂 Importer.
function openThingiverse() {
  const q = browse.query || '';
  openExternal(q ? `https://www.thingiverse.com/search?q=${encodeURIComponent(q)}&type=things&sort=relevant` : 'https://www.thingiverse.com/');
  toast('Télécharge le fichier sur Thingiverse, puis Partager → Imprim 3D', 6000);
}
async function openExternal(url) {
  const B = Cap && Cap.Plugins && Cap.Plugins.Browser;
  if (B) { try { await B.open({ url }); return; } catch (e) { /* repli */ } }
  window.open(url, '_blank');
}

// ---------------- liens collés / partagés ----------------
// toLibrary : import depuis Mes fichiers → les fichiers sont rangés dans la
// collection sans passer par la fiche du modèle ni l'atelier.
async function handleLink(text, { toLibrary = false } = {}) {
  const l = parseLink(text);
  if (!l) { toast('Aucun lien reconnu'); return; }
  if (l.src && !toLibrary) { openDetail(l.src, l.id); return; }
  toast('⏳ Téléchargement…', 60000);
  try {
    if (l.src) {
      const d = await SOURCES[l.src].detail(l.id, { token: cfg.tvToken });
      if (d.external) { toast(SOURCES[l.src].label + ' : suis les étapes', 2500); openDetail(l.src, l.id); return; }
      if (!d.files.length) { toast('Aucun fichier .stl / .3mf dans ce modèle', 5000); return; }
      let n = 0;
      for (const f of d.files) {
        toast(`⏳ ${++n}/${d.files.length} · ${f.name}`, 60000);
        const data = await f.get();
        try { await keepAll(f.name, data, { src: d.src, fileId: f.id, model: d.name, preview: f.preview || d.images[0] || '', url: d.url }); }
        catch (err) { if (!err.cancel) throw err; n--; }
      }
      toast(`💾 ${n} fichier${n > 1 ? 's' : ''} ajouté${n > 1 ? 's' : ''} : ${d.name}`);
      return;
    }
    const { name, data } = await downloadModel(l.direct);
    const files = await keepAll(name, data, { src: 'lien', url: l.direct });
    if (files.length > 1) toast(extractedMsg(files, name) + ' → 📂 Mes fichiers', 4000);
    else if (toLibrary) toast('💾 Ajouté à Mes fichiers : ' + files[0].name);
    else openAtelier(files[0].name, files[0].data);
  } catch (e) { toast(errMsg(e), 5000); }
}

async function askLink(opts) {
  let t = '';
  try { t = await navigator.clipboard.readText(); } catch (e) { /* refusé */ }
  if (!parseLink(t)) t = prompt('Colle le lien du modèle (Printables, Thingiverse, MakerWorld, Thangs, ou lien vers un .stl / .3mf : Dropbox, Google Drive, GitHub…) :', '') || '';
  if (t) handleLink(t, opts);
}

// Partage Android → Imprim 3D (texte/lien ou fichier .stl/.3mf).
async function onShare(ev) {
  try {
    for (const f of ev.files || []) {
      const path = f.uri.startsWith('file:') || f.uri.startsWith('content:') ? f.uri : 'file://' + f.uri;
      const data = await (await fetch(Cap.convertFileSrc(path))).arrayBuffer();
      const name = /\.(stl|3mf|zip)$/i.test(f.name) ? f.name : (f.name || 'modele') + (isZip(data) ? '.zip' : '.stl');
      const files = await keepAll(name, data, { src: 'partage' });
      if (files.length > 1) { toast(extractedMsg(files, name), 4000); showTab('library'); }
      else openAtelier(files[0].name, files[0].data);
      return;
    }
    const t = (ev.texts || []).join(' ') || ev.title || '';
    if (t) handleLink(t);
  } catch (e) { toast(errMsg(e, 'Partage'), 5000); }
}
const ST = Cap && Cap.Plugins && Cap.Plugins.CapacitorShareTarget;
if (ST) ST.addListener('shareReceived', onShare);

// ---------------- lithophane ----------------
const L = { img: null, name: '', mod: null, timer: 0 };
cfg.litho = { width: 100, minT: 0.8, maxT: 3.0, frame: 3, res: 0.25, shape: 'flat', angle: 120, negative: false, mirror: false, smooth: true, upright: true, ...cfg.litho };
const lithoOpts = () => ({ ...cfg.litho, frameT: Math.max(cfg.litho.maxT, cfg.litho.frame ? cfg.litho.maxT + 1 : 0) });
function lithoForm() {
  const o = cfg.litho;
  $('lWidth').value = o.width; $('lWidthV').textContent = o.width + ' mm';
  $('lAngle').value = o.angle; $('lAngleV').textContent = o.angle + '°';
  $('lMin').value = o.minT; $('lMinV').textContent = (+o.minT).toFixed(1) + ' mm';
  $('lMax').value = o.maxT; $('lMaxV').textContent = (+o.maxT).toFixed(1) + ' mm';
  $('lFrame').value = o.frame; $('lFrameV').textContent = o.frame ? o.frame + ' mm' : 'aucun';
  $('lRes').value = String(o.res); $('lNeg').checked = o.negative; $('lMirror').checked = o.mirror; $('lSmooth').checked = o.smooth; $('lUpright').checked = o.upright;
  $('lShape').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.shape === o.shape));
  $('lAngleWrap').hidden = o.shape !== 'curved';
  $('lUprightWrap').hidden = o.shape === 'curved';
}
function lithoRead() {
  const o = cfg.litho;
  o.width = +$('lWidth').value; o.angle = +$('lAngle').value; o.minT = +$('lMin').value;
  o.maxT = Math.max(+$('lMax').value, o.minT + 0.4); o.frame = +$('lFrame').value; o.res = +$('lRes').value;
  o.negative = $('lNeg').checked; o.mirror = $('lMirror').checked; o.smooth = $('lSmooth').checked; o.upright = $('lUpright').checked;
  saveCfg();
  lithoForm();
  clearTimeout(L.timer);
  L.timer = setTimeout(lithoPreview, 150);
}
async function lithoPreview() {
  if (!L.img) return;
  if (!L.mod) L.mod = await import('./lithophane.js');
  // Aperçu à résolution réduite (rapide), même calcul que le modèle final.
  const o = lithoOpts();
  const map = L.mod.thicknessMap(L.img, { ...o, res: Math.max(o.res, o.width / 300) });
  L.mod.backlitPreview(map, $('lPrev'));
  $('lPrevWrap').hidden = false;
  const w = map.w, h = map.h;
  const cells = Math.round((w / o.res) * (h / o.res));
  const curved = o.shape === 'curved';
  const tooBig = w > cfg.bed * (curved ? 3 : 1) || h > (curved || o.upright ? 250 : cfg.bed);
  $('lInfo').innerHTML = `${w.toFixed(0)} × ${h.toFixed(0)} mm` + (curved ? ` · arc ${o.angle}°` : '') +
    ` · ~${(cells * 2 / 1000).toFixed(0)} k triangles` + (tooBig ? ' · <b class="bad-txt">trop grand pour le plateau</b>' : '');
  $('lMake').disabled = tooBig;
}
function loadLithoImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => { L.img = img; L.name = file.name.replace(/\.[^.]+$/, '') || 'photo'; lithoPreview(); };
  img.onerror = () => { URL.revokeObjectURL(url); toast('⚠️ Image illisible'); };
  img.src = url;
}
$('lithoBtn').addEventListener('click', () => { lithoForm(); openSheet('litho'); if (!L.img) $('lImg').click(); });
$('lImg').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadLithoImage(f); e.target.value = ''; });
['lWidth', 'lAngle', 'lMin', 'lMax', 'lFrame'].forEach(id => $(id).addEventListener('input', lithoRead));
['lRes', 'lNeg', 'lMirror', 'lSmooth', 'lUpright'].forEach(id => $(id).addEventListener('change', lithoRead));
$('lShape').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  cfg.litho.shape = b.dataset.shape;
  lithoForm(); lithoRead();
});
$('lMake').addEventListener('click', async () => {
  if (!L.img) return;
  const b = $('lMake');
  b.disabled = true; b.textContent = '⏳ Calcul du relief…';
  await new Promise(r => setTimeout(r, 30));
  try {
    if (!L.mod) L.mod = await import('./lithophane.js');
    const o = lithoOpts();
    const { tris } = L.mod.buildMesh(L.mod.thicknessMap(L.img, o), o);
    const data = toBinarySTL(tris);
    const name = `${L.name}-lithophane.stl`;
    const thumb = (() => { try { return $('lPrev').toDataURL('image/jpeg', 0.7); } catch (e) { return ''; } })();
    await keepFile(name, data, { src: 'litho', fileId: name + Date.now(), model: 'Lithophane', preview: thumb });
    showTab('library');
    openAtelier(name, data, 'Lithophane', { litho: true, replace: true });
  } catch (e) {
    toast('⚠️ ' + e.message, 5000);
  } finally {
    b.disabled = false; b.textContent = '🧊 Créer le lithophane';
  }
});

// ---------------- atelier : aperçu + tranchage ----------------
const A = { name: '', objects: [], sel: -1, rot: [0, 0, 0], scale: [100, 100, 100], tris: null, viewer: null, gcode: null, meta: null };

// Plateau à plusieurs pièces : « ➕ Ajouter une autre pièce » range la pièce
// en cours (orientation, échelle, copies figées) dans plateCarry, puis la
// prochaine pièce ouverte dans l'atelier les reprend dans A.others.
let plateCarry = null;
async function openAtelier(name, data, model = '', { litho = false, replace = false, restore = null } = {}) {
  openSheet('atelier', replace);
  A.others = plateCarry || []; plateCarry = null; showCarry();
  A.data = data; A.litho = litho;
  $('aTitle').textContent = name;
  $('aResult').hidden = true;
  $('aProg').hidden = true;
  $('aSize').textContent = '⏳ Lecture du fichier…';
  A.name = name; A.model = model; A.gcode = null; A.rot = [0, 0, 0]; A.scale = [100, 100, 100]; A.copies = 1;
  showScale();
  try {
    const { objects } = await loadModel(name, data);
    A.objects = objects;
    A.sel = -1;
    $('aObjWrap').hidden = objects.length < 2;
    $('aObj').innerHTML = (objects.length > 1 ? '<option value="-1">Tous les objets</option>' : '') +
      objects.map((o, i) => `<option value="${i}">${esc(o.name || 'Objet ' + (i + 1))}</option>`).join('');
    if (!A.viewer) {
      const { Viewer } = await import('./viewer.js');
      A.viewer = new Viewer($('viewer'), cfg.bed);
      // Flèches sur la pièce : même rotation que les boutons → prise en compte au tranchage.
      A.viewer.enableGizmo((axis, deg) => {
        if (!A.tris) return;
        A.rot = rotateWorld(A.rot, axis, deg);
        A.rot[2] = normDeg(A.rot[2]);
        updateMesh();
      });
      A.viewer.setGizmo(cfg.gizmo !== false);
      $('aOverBtn').classList.toggle('on', cfg.overhang !== false);
      $('aGizmo').classList.toggle('on', cfg.gizmo !== false);
    }
    A.sel = objects.length > 1 ? -1 : 0;
    $('aObj').value = String(A.sel);
    // Pièces mécaniques : plus grande face à plat, sauf si l'orientation du
    // fichier tient mieux au plateau. Lithophane : orientation voulue (debout).
    A.rot = litho ? [0, 0, 0] : initialRotation(currentRaw());
    if (!litho && A.others.length && !restore) {
      const az = compactRotZ(prepare(currentRaw(), { rot: A.rot, scale: A.scale }));
      if (az) A.rot[2] = normDeg((A.rot[2] || 0) + az);
    }
    if (litho) applyLithoPreset();
    if (restore) { A.rot = [...restore.rot]; A.scale = [...restore.scale]; A.copies = restore.copies || 1; A.sel = restore.sel ?? A.sel; $('aObj').value = String(A.sel); }
    updateMesh();
  } catch (e) {
    $('aSize').textContent = '⚠️ ' + e.message;
  }
}
// Réglages lithophane le temps de l'atelier, puis retour aux réglages habituels.
function applyLithoPreset() {
  if (!A.savedSlice) A.savedSlice = { ...DEFAULT_OPTS, ...cfg.slice };
  cfg.slice = { ...A.savedSlice, quality: 'fine', infill: 100, walls: 2, support: 'none', adhesion: 'brim' };
  loadSliceForm();
  toast('🖼️ Réglages lithophane : fin 0,12 mm, 100 %, bordure', 4000);
}
function atelierClose() {
  if (A.savedSlice) { cfg.slice = A.savedSlice; A.savedSlice = null; saveCfg(); loadSliceForm(); }
  if (A.viewer) { A.viewer.dispose(); A.viewer = null; }
  A.objects = []; A.tris = null; A.plate = null; A.gcode = null; A.others = []; A.data = null;
}
const currentRaw = () => A.sel < 0 ? concat(A.objects.map(o => o.tris)) : A.objects[A.sel].tris;

const MAX_Z = 250;
// Volume utile : plateau moins 2 mm de marge par côté (jupe), hauteur 250 mm.
const bedLim = () => [cfg.bed - 4, cfg.bed - 4, MAX_Z];
// Facteur max (proportions gardées) pour que la pièce, telle qu'orientée,
// tienne sur le plateau.
const fitFactor = () => (A.size ? Math.min(...A.size.map((d, k) => (d > 0 ? bedLim()[k] / d : Infinity))) : Infinity);
// Échelle uniforme maximale en %, d'après la taille actuelle.
const maxPct = () => { const f = fitFactor(); return isFinite(f) ? A.scale[0] * f : Infinity; };
// Applique une nouvelle échelle (ramenée au plateau par updateMesh).
function setScale(next) { A.scale = next; updateMesh(); }
// Copies : n exemplaires de la pièce en grille sur le plateau, 5 mm d'écart
// (jupe autour de l'ensemble). Le nombre est plafonné à ce qui tient.
const COPY_GAP = 5;
const fitN = (L, a) => (a > L ? 0 : Math.floor((L + COPY_GAP) / (a + COPY_GAP)));
// Placement mixte : k rangées (ou colonnes) dans le sens normal (w × h), puis la
// bande restante remplie de copies tournées de 90° (h × w). Toutes les valeurs
// de k et les deux sens de découpe sont essayés ; k = 0 / k = max = grilles pures.
// → { n, slots: [{ x, y, r90 }] } (centres, repère du plateau, ensemble à recentrer)
function mixedLayout(w, h, mixed = true) {
  const W = cfg.bed - 4, g = COPY_GAP;
  let best = { n: 0, slots: [] };
  const consider = slots => { if (slots.length > best.n) best = { n: slots.length, slots }; };
  const grid = (cols, rows, cw, ch, x0, y0, r90) => {
    const out = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ x: x0 + c * (cw + g) + cw / 2, y: y0 + r * (ch + g) + ch / 2, r90 });
    return out;
  };
  // uniforme (référence)
  consider(grid(fitN(W, w), fitN(W, h), w, h, 0, 0, false));
  if (!mixed) return best;
  consider(grid(fitN(W, h), fitN(W, w), h, w, 0, 0, true));
  // découpe en rangées : k rangées normales en haut, tournées dessous
  for (let k = 1; k < fitN(W, h); k++) {
    const used = k * (h + g), R = W - used;
    consider([...grid(fitN(W, w), k, w, h, 0, 0, false), ...grid(fitN(W, h), fitN(R, w), h, w, 0, used, true)]);
  }
  // découpe en colonnes : k colonnes normales à gauche, tournées à droite
  for (let k = 1; k < fitN(W, w); k++) {
    const used = k * (w + g), R = W - used;
    consider([...grid(k, fitN(W, h), w, h, 0, 0, false), ...grid(fitN(R, h), fitN(W, w), h, w, used, 0, true)]);
  }
  return best;
}
const copiesAt = (w, h) => mixedLayout(w, h, cfg.copyAutoRot !== false).n;
// Copies : n exemplaires sur le plateau, 5 mm d'écart (jupe autour de
// l'ensemble). Grille uniforme compacte si elle suffit, sinon placement mixte.
function layoutCopies(tris, n) {
  const [w, h] = bounds(tris).size;
  const uni = mixedLayout(w, h, false), mix = mixedLayout(w, h, cfg.copyAutoRot !== false);
  const max = Math.max(1, mix.n);
  n = Math.max(1, Math.min(n, max));
  if (n === 1) return { tris, n, max };
  let slots;
  if (n <= uni.n) {
    // grille compacte et centrée : ~carrée, dans les limites de la grille pleine
    const maxCols = fitN(cfg.bed - 4, w), maxRows = fitN(cfg.bed - 4, h);
    let cols = Math.min(maxCols, Math.ceil(Math.sqrt(n))), rows = Math.ceil(n / cols);
    if (rows > maxRows) { cols = maxCols; rows = Math.ceil(n / cols); }
    slots = [];
    for (let i = 0; i < n; i++) slots.push({ x: (i % cols) * (w + COPY_GAP), y: -Math.floor(i / cols) * (h + COPY_GAP), r90: false });
  } else slots = mix.slots.slice(0, n);
  const parts = slots.map(({ x, y, r90 }) => {
    const o = new Float32Array(tris.length);
    for (let k = 0; k < tris.length; k += 3) {
      const px = tris[k], py = tris[k + 1];
      // tournée de 90° autour de son centre (la pièce est centrée en 0,0 par prepare)
      o[k] = (r90 ? -py : px) + x; o[k + 1] = (r90 ? px : py) + y; o[k + 2] = tris[k + 2];
    }
    return o;
  });
  // recentrage de l'ensemble sur le plateau
  const all = concat(parts), bb = bounds(all);
  const cx = (bb.min[0] + bb.max[0]) / 2, cy = (bb.min[1] + bb.max[1]) / 2;
  for (let k = 0; k < all.length; k += 3) { all[k] -= cx; all[k + 1] -= cy; }
  return { tris: all, n, max, mixed: slots.some(sl => sl.r90) };
}
// Rotation auto des copies : essaie la pièce tournée sur le plateau (0-175°,
// pas de 5°) et calcule combien d'exemplaires tiennent en grille à chaque angle.
// Renvoie le plus petit angle qui loge `need` copies, sinon celui qui en loge le plus.
function bestCopyAngle(tris, need) {
  // sous-échantillonnage : au plus ~60 000 sommets suffisent pour l'emprise
  const step = Math.max(1, Math.floor(tris.length / 3 / 60000)) * 3;
  let best = null;
  for (let a = 0; a < 180; a += 5) {
    const r = a * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < tris.length; i += step) {
      const x = tris[i] * c - tris[i + 1] * sn, y = tris[i] * sn + tris[i + 1] * c;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const n = copiesAt(x1 - x0, y1 - y0);
    const off = a > 90 ? a - 180 : a;   // angle signé le plus court
    const cand = { angle: off, max: n };
    if (!best) { best = cand; continue; }
    const okC = n >= need, okB = best.max >= need;
    if (okC && !okB) best = cand;
    else if (okC === okB && (okC ? Math.abs(off) < Math.abs(best.angle) : n > best.max || (n === best.max && Math.abs(off) < Math.abs(best.angle)))) best = cand;
  }
  return best;
}
function showCopies() {
  $('aCopyN').textContent = A.copies;
  $('aCopyMax').textContent = A.maxCopies > 1 ? `max ${A.maxCopies}` : 'une seule tient sur le plateau';
  $('aCopyMinus').disabled = A.copies <= 1;
  $('aCopyPlus').disabled = A.copies >= (A.maxCopiesAny || A.maxCopies || 1);
  if (A.maxCopiesAny > A.maxCopies) $('aCopyMax').textContent = `max ${A.maxCopiesAny} (en tournant)`;
  $('aCopyRot').checked = cfg.copyAutoRot !== false;
}
$('aCopyRot').addEventListener('change', () => { cfg.copyAutoRot = $('aCopyRot').checked; saveCfg(); if (A.tris) updateMesh(); });
const setCopies = n => { if (!A.tris) return; A.copies = n; updateMesh(); };
$('aCopyMinus').addEventListener('click', () => setCopies((A.copies || 1) - 1));
$('aCopyPlus').addEventListener('click', () => setCopies((A.copies || 1) + 1));
$('aCopyMax').addEventListener('click', () => { const m = A.maxCopiesAny || A.maxCopies; if (m > 1) setCopies(m); });

// ---- plateau à plusieurs pièces ----
const plateCount = () => (A.copies || 1) + (A.others || []).reduce((t, o) => t + o.count, 0);
// Rangement en étagères : pièces triées par profondeur, posées en rangées de
// gauche à droite (5 mm d'écart). Essaie pièces telles quelles, toutes « en
// largeur » puis toutes « en profondeur » (tournées de 90°). null si ça déborde.
function shelfPack(rects, strict = true) {
  const W = cfg.bed - 4, g = COPY_GAP;
  const cands = [];
  // a) étagères (pièces telles quelles / toutes en largeur / toutes en profondeur)
  for (const turn of [r => false, r => r.h > r.w, r => r.w > r.h]) {
    const rs = rects.map(r => (turn(r) ? { ...r, w: r.h, h: r.w, r90: true } : { ...r, r90: false }))
      .sort((a, b) => b.h - a.h || b.w - a.w);
    let x = 0, y = 0, rowH = 0, ok = true;
    const out = [];
    for (const r of rs) {
      if (x > 0 && x + r.w > W) { y += rowH + g; x = 0; rowH = 0; }
      if (r.w > W) ok = false;
      out.push({ ...r, x, y });
      x += r.w + g; rowH = Math.max(rowH, r.h);
    }
    cands.push({ out, depth: y + rowH, ok: ok && y + rowH <= W });
  }
  // b) « skyline » : chaque pièce à la position la plus basse puis la plus à gauche,
  // en essayant les deux sens (0° / 90°) ; plusieurs ordres de pose.
  const orders = [
    (a, b) => b.w * b.h - a.w * a.h,
    (a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h),
    (a, b) => b.h - a.h,
    (a, b) => b.w - a.w,
  ];
  for (const ord of orders) {
    const rs = [...rects].sort(ord);
    let sky = [{ x: 0, w: W + g, y: 0 }], ok = true, depth = 0;
    const out = [];
    for (const r of rs) {
      let best = null;
      for (const [rw0, rh0, r90] of [[r.w, r.h, false], [r.h, r.w, true]]) {
        const rw = rw0 + g, rh = rh0 + g;
        for (let i = 0; i < sky.length; i++) {
          const x = sky[i].x;
          if (x + rw > W + g + 1e-6) break;
          let y = 0, j = i, cov = 0;
          while (cov < rw - 1e-6 && j < sky.length) { y = Math.max(y, sky[j].y); cov = sky[j].x + sky[j].w - x; j++; }
          if (cov < rw - 1e-6) continue;
          const sc = [y + rh, x];
          if (!best || sc[0] < best.sc[0] - 1e-6 || (Math.abs(sc[0] - best.sc[0]) < 1e-6 && sc[1] < best.sc[1])) best = { x, y, rw, rh, r90, sc, w: rw0, h: rh0 };
        }
      }
      if (!best) { ok = false; break; }
      out.push({ ...r, x: best.x, y: best.y, w: best.w, h: best.h, r90: best.r90 });
      depth = Math.max(depth, best.y + best.rh - g);
      // mise à jour de la ligne d'horizon
      const nx0 = best.x, nx1 = best.x + best.rw, ns = [];
      for (const sg of sky) {
        const s0 = sg.x, s1 = sg.x + sg.w;
        if (s1 <= nx0 || s0 >= nx1) { ns.push(sg); continue; }
        if (s0 < nx0) ns.push({ x: s0, w: nx0 - s0, y: sg.y });
        if (s1 > nx1) ns.push({ x: nx1, w: s1 - nx1, y: sg.y });
      }
      ns.push({ x: nx0, w: best.rw, y: best.y + best.rh });
      ns.sort((a, b) => a.x - b.x);
      sky = [];
      for (const sg of ns) { const l = sky[sky.length - 1]; if (l && Math.abs(l.y - sg.y) < 1e-6) l.w += sg.w; else sky.push({ ...sg }); }
    }
    if (out.length === rects.length) cands.push({ out, depth, ok: ok && depth <= W });
  }
  const fit = cands.filter(c => c.ok).sort((a, b) => a.depth - b.depth);
  if (fit.length) return fit[0].out;
  return strict ? null : cands.sort((a, b) => a.depth - b.depth)[0].out;
}
// Pièce ajoutée au plateau : angle sur le plateau (pas de 5°) qui réduit son emprise.
function compactRotZ(tris) {
  const step = Math.max(1, Math.floor(tris.length / 3 / 30000)) * 3;
  let best = { a: 0, area: Infinity };
  for (let a = 0; a < 90; a += 5) {
    const r = a * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < tris.length; i += step) {
      const x = tris[i] * c - tris[i + 1] * sn, y = tris[i] * sn + tris[i + 1] * c;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const area = (x1 - x0) * (y1 - y0);
    if (area < best.area * 0.97) best = { a, area };   // garde 0° sauf gain réel (> 3 %)
  }
  return best.a;
}
const footprint = tris => { const b = bounds(tris); return { w: b.size[0], h: b.size[1] }; };
function placeParts(placed) {
  const parts = placed.map(({ tris, x, y, r90 }) => {
    const o = new Float32Array(tris.length);
    for (let k = 0; k < tris.length; k += 3) {
      o[k] = r90 ? -tris[k + 1] : tris[k]; o[k + 1] = r90 ? tris[k] : tris[k + 1]; o[k + 2] = tris[k + 2];
    }
    const b = bounds(o), dx = x - b.min[0], dy = y - b.min[1];
    for (let k = 0; k < o.length; k += 3) { o[k] += dx; o[k + 1] += dy; }
    return o;
  });
  const all = concat(parts), bb = bounds(all);
  const cx = (bb.min[0] + bb.max[0]) / 2, cy = (bb.min[1] + bb.max[1]) / 2;
  for (let k = 0; k < all.length; k += 3) { all[k] -= cx; all[k + 1] -= cy; }
  return all;
}
// Pièce en cours (A.copies exemplaires) + pièces ajoutées, sur un même plateau.
function layoutMulti() {
  const cur = { tris: A.tris, ...footprint(A.tris) };
  const others = [];
  for (const o of A.others) { const fp = footprint(o.tris); for (let i = 0; i < o.count; i++) others.push({ tris: o.tris, ...fp }); }
  const rectsFor = n => [...Array(n).fill(cur), ...others];
  let n = Math.max(1, A.copies || 1), placed = shelfPack(rectsFor(n));
  while (!placed && n > 1) placed = shelfPack(rectsFor(--n));
  if (!placed) return { tris: placeParts(shelfPack(rectsFor(1), false)), n: 1, max: 1, fail: true };
  let max = n;
  while (max < 60 && shelfPack(rectsFor(max + 1))) max++;
  return { tris: placeParts(placed), n, max };
}
function showOthers() {
  const el = $('aOthers'), list = A.others || [];
  el.hidden = !list.length;
  if (!list.length) return;
  el.innerHTML = '<b>🧩 Aussi sur ce plateau</b>' + (A.plateFail ? ' <span class="bad">— ne tient pas !</span>' : '') +
    list.map((o, i) => `<div class="oth"><span>${esc(o.name)}${o.count > 1 ? ' ×' + o.count : ''}</span><button type="button" class="linkish" data-oth="${i}" title="Retirer du plateau">✕</button></div>`).join('');
  el.querySelectorAll('[data-oth]').forEach(b => b.onclick = () => { A.others.splice(+b.dataset.oth, 1); updateMesh(); });
}
function showCarry() {
  const c = plateCarry || [];
  $('carryBar').hidden = !c.length;
  if (c.length) $('carryName').textContent = `🧩 Plateau en cours : ${c.reduce((t, o) => t + o.count, 0)} pièce(s) — ${c.map(o => o.name).join(', ')}`;
}
$('aAddPiece').addEventListener('click', () => {
  if (!A.tris || !A.data) return;
  if (A.plateFail) { toast('🧩 Le plateau est déjà plein : retire une pièce ou réduis la taille', 3500); return; }
  plateCarry = [...(A.others || []), { name: A.name, tris: A.tris, count: A.copies || 1, data: A.data, model: A.model, litho: A.litho, rot: [...A.rot], scale: [...A.scale], sel: A.sel }];
  closeSheet('atelier');
  showCarry();
  showTab('library');
  toast('➕ Choisis la pièce à ajouter sur le plateau', 3500);
});
// ↩️ : rouvre la dernière pièce gardée, telle qu'elle était, avec les autres.
$('carryBack').addEventListener('click', async () => {
  if (!plateCarry || !plateCarry.length) return showCarry();
  const last = plateCarry.pop();
  await historySettled();
  openAtelier(last.name, last.data, last.model || '', { litho: last.litho, restore: last });
});
$('carryDrop').addEventListener('click', () => { if (confirm('Abandonner le plateau en cours ?')) { plateCarry = null; showCarry(); } });

// La pièce est toujours posée (Z = 0) et centrée par prepare() ; si elle dépasse
// le volume d'impression (chargement, rotation, échelle, cotes), elle est
// réduite d'office pour tenir sur le plateau, proportions gardées.
function updateMesh() {
  A.tris = prepare(currentRaw(), { rot: A.rot, scale: A.scale });
  let b = bounds(A.tris);
  const lim = bedLim();
  const f = Math.min(...b.size.map((d, k) => (d > 0 ? lim[k] / d : Infinity)));
  if (f < 0.9995) {
    A.scale = A.scale.map(v => v * f * 0.9999);
    A.tris = prepare(currentRaw(), { rot: A.rot, scale: A.scale });
    b = bounds(A.tris);
    toast(`📏 Pièce ramenée sur le plateau : ${b.size.map(d => d.toFixed(0)).join(' × ')} mm (${Math.round(A.scale[0] * 10) / 10} %)`, 4000);
  }
  const [x, y, z] = b.size;
  A.size = b.size;
  const big = x > cfg.bed + 0.05 || y > cfg.bed + 0.05 || z > MAX_Z + 0.05;
  const pct = A.scale.every(v => Math.abs(v - A.scale[0]) < 1e-6) ? '' : ' · étiré';
  $('aSize').textContent = `${x.toFixed(1)} × ${y.toFixed(1)} × ${z.toFixed(1)} mm${pct}` + (big ? ' — trop grand pour le plateau !' : '');
  $('aSize').classList.toggle('bad', big);
  ['aDimX', 'aDimY', 'aDimZ'].forEach((id, k) => { if (document.activeElement !== $(id)) $(id).value = b.size[k].toFixed(1); });
  showRotZ();
  showScale();
  const mp = maxPct();
  $('aScale').max = isFinite(mp) ? Math.max(1, Math.floor(mp)) : 400;
  showScale();
  $('aScaleMax').textContent = isFinite(mp) ? `max ${Math.floor(mp).toLocaleString('fr-FR')} % (plateau)` : '';
  $('aSlice').disabled = big;
  // Plusieurs copies + rotation auto : tourner la pièce si un autre angle en loge davantage.
  let maxAny = null;
  if ((A.copies || 1) > 1 && cfg.copyAutoRot !== false && !A._rotating && !(A.others && A.others.length)) {
    const best = bestCopyAngle(A.tris, A.copies);
    maxAny = best.max;
    const [bx, by] = bounds(A.tris).size, curMax = copiesAt(bx, by);
    // seulement si l'orientation actuelle ne loge pas le nombre demandé
    if (best.angle && curMax < A.copies && best.max > curMax) {
      A.rot = [...A.rot]; A.rot[2] = normDeg((A.rot[2] || 0) + best.angle);
      A._rotating = true;
      try { updateMesh(); } finally { A._rotating = false; }
      toast(`🔄 Pièce tournée de ${best.angle}° pour loger ${Math.min(A.copies, best.max)} copies`, 3500);
      return;
    }
  }
  const multi = A.others && A.others.length;
  const L = multi ? layoutMulti() : layoutCopies(A.tris, A.copies || 1);
  if (L.fail) toast('🧩 Les pièces ne tiennent pas toutes sur le plateau : retire une pièce ou réduis la taille', 4500);
  else if (L.n < (A.copies || 1)) toast(`🧩 ${L.n} copie${L.n > 1 ? 's' : ''} au plus sur le plateau à cette taille`, 3500);
  A.copies = L.n; A.maxCopies = L.max; A.plate = L.tris;
  if (L.mixed && !A._mixedShown) { A._mixedShown = true; toast('🧩 Placement mixte : une partie des copies tournée de 90°', 3000); }
  if (!L.mixed) A._mixedShown = false;
  // « max » vise ce que permet la meilleure orientation (rotation auto)
  A.maxCopiesAny = multi || cfg.copyAutoRot === false ? L.max : Math.max(L.max, maxAny ?? (A.tris ? bestCopyAngle(A.tris, 1e6).max : 1));
  if (A.copies > 1) $('aSize').textContent += ` · 🧩 ×${A.copies}`;
  if (multi) $('aSize').textContent += ` · plateau de ${plateCount()} pièces`;
  A.plateFail = !!L.fail;
  if (L.fail) $('aSlice').disabled = true;
  showOthers();
  showCopies();
  A.ana = analyze(A.tris);   // une pièce : surplombs, appui, hauteur
  hideLayers();
  if (A.viewer) {
    A.viewer.overhang = cfg.overhang !== false;
    A.viewer.show(A.plate, big || !!L.fail);
  }
  showOverhang();
  $('aCmp').hidden = true;
  A.gcode = null;
  $('aResult').hidden = true;
}
// Curseur d'échelle : % uniforme ; « — » si la pièce a été étirée sur un axe.
function showScale() {
  const [a, b, c] = A.scale;
  const uni = Math.abs(a - b) < 1e-6 && Math.abs(a - c) < 1e-6;
  $('aScale').value = Math.round(uni ? a : (a + b + c) / 3);
  $('aScaleV').textContent = uni ? (Math.round(a * 10) / 10).toLocaleString('fr-FR') + ' %' : `${fmtPct(a)} / ${fmtPct(b)} / ${fmtPct(c)} %`;
  if (document.activeElement !== $('aScaleN')) $('aScaleN').value = uni ? Math.round(a * 10) / 10 : '';
  $('aScaleSum').textContent = $('aScaleV').textContent + (A.size ? ' · ' + A.size.map(v => v.toFixed(0)).join(' × ') + ' mm' : '');
}
const fmtPct = v => Math.round(v).toString();
// Rotation autour de l'axe vertical (pivoter la pièce à plat sur le plateau),
// affichée entre -180° et 180°.
const normDeg = d => { d = ((d % 360) + 540) % 360 - 180; return Math.abs(d) < 1e-9 ? 0 : d; };
function showRotZ() {
  const d = normDeg(A.rot[2] || 0);
  $('aRotZ').value = Math.round(d);
  $('aRotZV').textContent = (Math.round(d * 10) / 10).toLocaleString('fr-FR') + '°';
  if (document.activeElement !== $('aRotZN')) $('aRotZN').value = Math.round(d * 10) / 10;
  // résumé du menu fermé : rotations 90° X/Y + angle sur le plateau
  const rx = normDeg(A.rot[0] || 0), ry = normDeg(A.rot[1] || 0);
  $('aRotSum').textContent = (rx || ry ? `X ${Math.round(rx)}° · Y ${Math.round(ry)}° · ` : '') + `plateau ${(Math.round(d * 10) / 10).toLocaleString('fr-FR')}°`;
}
const setRotZ = d => { A.rot = [...A.rot]; A.rot[2] = normDeg(d); updateMesh(); };
$('aRotZ').addEventListener('input', () => { $('aRotZV').textContent = $('aRotZ').value + '°'; });
$('aRotZ').addEventListener('change', () => setRotZ(+$('aRotZ').value));
$('aRotZN').addEventListener('change', () => {
  const v = parseFloat(String($('aRotZN').value).replace(',', '.'));
  $('aRotZN').blur();
  if (!A.tris || !isFinite(v)) { updateMesh(); return; }
  setRotZ(v);
});
document.querySelectorAll('[data-rotz]').forEach(b => b.addEventListener('click', () => {
  if (!A.tris) return;
  const k = +b.dataset.rotz;
  setRotZ(k ? (A.rot[2] || 0) + k : 0);
}));
// « Poser sur une face » (comme Cura / PrusaSlicer) : toucher une face de la pièce
// la met à plat sur le plateau. Rotation monde : Z pour amener la normale dans le
// plan XZ, Y pour la pointer vers le bas, puis Z inverse (garde l'orientation).
function faceDown(n) {
  A.rot = rotFaceDown(A.rot, n);
  A.rot[2] = normDeg(A.rot[2]);
}
$('aFace').addEventListener('click', () => {
  if (!A.viewer || !A.tris) return;
  if ($('aFace').classList.contains('on')) { A.viewer.pickFace(null); $('aFace').classList.remove('on'); return; }
  if ((A.copies || 1) > 1) { A.copies = 1; updateMesh(); }
  $('aFace').classList.add('on');
  toast('📐 Touche la face à poser sur le plateau', 3000);
  A.viewer.pickFace(n => {
    $('aFace').classList.remove('on');
    faceDown(n);
    updateMesh();
    toast('📐 Face posée sur le plateau', 2000);
  });
});
// Surplombs en rouge : surface à soutenir (pour une copie) et conseil de supports.
// + conseil de bordure (brim) si la base est petite pour la hauteur, comme
// les avertissements d'adhérence des trancheurs.
const cm2 = a => (a / 100).toLocaleString('fr-FR', { maximumFractionDigits: 1 });
function needBrim(a) {
  if (!a || a.height < 10) return false;
  return a.contact < 150 || a.height / Math.sqrt(Math.max(a.contact, 1)) > 2.5;
}
function setSliceOpt(id, v, msg) {
  $(id).value = v; $(id).dispatchEvent(new Event('change')); showOverhang(); toast(msg, 2500);
}
function showOverhang() {
  const el = $('aOver'), a = A.ana, lines = [];
  const sl = cfg.slice || {};
  if (a && cfg.overhang !== false && a.overhang >= 20) {   // < 0,2 cm² : négligeable
    lines.push(`🟥 Surplombs : ${cm2(a.overhang)} cm² à soutenir` + ((sl.support || 'none') === 'none'
      ? ' — <button type="button" class="linkish" data-fix="sup">activer les supports</button> ou <button type="button" class="linkish" data-fix="auto">🧭 auto-orienter</button>'
      : ' · supports activés ✓'));
  }
  if (a && a.height > 5 && a.contact < MIN_CONTACT) {
    lines.push(`⚠️ Pièce posée sur une pointe (${a.contact < 1 ? 'moins de 1' : a.contact.toFixed(0)} mm² au contact) : elle va se décrocher en cours d'impression — <button type="button" class="linkish" data-fix="auto">🧭 auto-orienter</button> ou 📐 poser sur une face`);
  }
  if (a && needBrim(a)) {
    lines.push(`🧲 Petite base (${cm2(a.contact)} cm² pour ${a.height.toFixed(0)} mm de haut) : risque de décollement` + (sl.adhesion !== 'brim'
      ? ' — <button type="button" class="linkish" data-fix="brim">mettre une bordure (brim)</button>'
      : ' · bordure activée ✓'));
  }
  el.hidden = !lines.length;
  el.innerHTML = lines.join('<br>');
  el.querySelectorAll('[data-fix]').forEach(b => b.onclick = () => {
    const f = b.dataset.fix;
    if (f === 'sup') setSliceOpt('sSupport', 'buildplate', '🧱 Supports depuis le plateau activés');
    else if (f === 'brim') setSliceOpt('sAdhesion', 'brim', '🧲 Bordure (brim) activée');
    else doAutoOrient();
  });
}
$('sAdhesion').addEventListener('change', () => setTimeout(showOverhang));

// 🧭 Auto-orienter (comme PrusaSlicer / Bambu Studio) : moins de surplombs,
// puis moins haut, puis meilleure base.
function orientCands() {
  const raw = currentRaw();
  const lim = bedLim();
  return autoOrient(raw).map(c => {
    const tris = prepare(raw, { rot: c.rot, scale: A.scale });
    const sz = bounds(tris).size;
    return { ...c, tris, fits: sz.every((d, k) => d <= lim[k] + 0.05), a: analyze(tris) };
  }).filter(c => c.fits);
}
function doAutoOrient() {
  if (!A.tris) return;
  const best = orientCands()[0];
  if (!best) { toast('🧭 Aucune orientation ne tient sur le plateau à cette taille', 3500); return; }
  const before = A.ana;
  A.rot = [...best.rot]; A.rot[2] = normDeg(A.rot[2]);
  if (A.viewer) A.viewer._keep = false;
  updateMesh();
  toast(`🧭 Orientée : ${A.ana.height.toFixed(0)} mm de haut, ${A.ana.overhang >= 20 ? cm2(A.ana.overhang) + ' cm² de surplombs' : 'sans surplomb'}` +
    (before && before.overhang >= 20 && A.ana.overhang < before.overhang ? ` (avant ${cm2(before.overhang)} cm²)` : ''), 4000);
}
$('aAuto').addEventListener('click', doAutoOrient);
$('aAuto2').addEventListener('click', doAutoOrient);
$('aOverBtn').addEventListener('click', () => {
  cfg.overhang = cfg.overhang === false; saveCfg();
  $('aOverBtn').classList.toggle('on', cfg.overhang);
  toast(cfg.overhang ? '🟥 Surplombs en rouge affichés' : 'Surplombs masqués', 2000);
  if (A.tris) updateMesh();
});
$('sSupport').addEventListener('change', () => setTimeout(showOverhang));
$('aCmpBtn').addEventListener('click', compareOrients);
$('rLayersBtn').addEventListener('click', () => (layerData ? hideLayers() : showLayers()));
$('aLayerR').addEventListener('input', () => setLayerUI(+$('aLayerR').value));
$('aLayerX').addEventListener('click', hideLayers);
$('aGizmo').addEventListener('click', () => {
  cfg.gizmo = cfg.gizmo === false; saveCfg();
  $('aGizmo').classList.toggle('on', cfg.gizmo);
  A.viewer && A.viewer.setGizmo(cfg.gizmo);
  toast(cfg.gizmo ? '🎯 Flèches de rotation affichées' : 'Flèches de rotation masquées', 2000);
});
$('aFull').addEventListener('click', () => {
  if (A.tris) openLightbox([{ tris: A.plate || A.tris, cap: A.name + (A.copies > 1 ? ' ×' + A.copies : '') }], 0);
});
$('aObj').addEventListener('change', () => { A.sel = +$('aObj').value; A.rot = initialRotation(currentRaw()); updateMesh(); });
document.querySelectorAll('[data-rot]').forEach(b => b.addEventListener('click', () => {
  const k = +b.dataset.rot;
  A.rot = [...A.rot];
  A.rot[k] = (A.rot[k] + 90) % 360;
  updateMesh();
}));
$('aFlat').addEventListener('click', () => { A.rot = bestFlatRotation(currentRaw()); updateMesh(); });
$('aReset').addEventListener('click', () => { A.rot = [0, 0, 0]; A.scale = [100, 100, 100]; updateMesh(); });
$('aScale').addEventListener('input', () => { $('aScaleV').textContent = $('aScale').value + ' %'; });
$('aScale').addEventListener('change', () => { const v = +$('aScale').value; setScale([v, v, v]); });
// Champ libre : n'importe quelle valeur (ex. 500 %), ramenée au plateau.
$('aScaleN').addEventListener('change', () => {
  const v = parseFloat(String($('aScaleN').value).replace(',', '.'));
  $('aScaleN').blur();
  if (!A.tris || !(v > 0)) { updateMesh(); return; }
  setScale([v, v, v]);
});
// Cotes en mm (axes du plateau) : proportionnel, ou un seul axe si 🔗 décoché.
['aDimX', 'aDimY', 'aDimZ'].forEach((id, axis) => $(id).addEventListener('change', () => {
  const v = parseFloat(String($(id).value).replace(',', '.'));
  const cur = A.size && A.size[axis];
  if (!A.tris || !cur || !(v > 0)) { updateMesh(); return; }
  const f = v / cur;
  let next;
  if ($('aLock').checked) next = A.scale.map(s => s * f);
  else { const m = modelAxis(axis, A.rot); next = [...A.scale]; next[m] *= f; }
  $(id).blur();
  setScale(next);
}));
// Taille max : agrandit / réduit (proportions gardées) pour remplir le volume
// d'impression, avec 2 mm de marge pour la jupe.
$('aFit').addEventListener('click', () => {
  if (!A.tris || !A.size) return;
  const f = fitFactor();
  if (!isFinite(f)) return;
  A.scale = A.scale.map(s => s * f);
  updateMesh();
  toast('⤢ Taille max : ' + A.size.map(d => d.toFixed(0)).join(' × ') + ' mm');
});

// Formulaire de tranchage (mémorise les derniers choix)
$('sQuality').innerHTML = Object.entries(QUALITIES).map(([k, q]) => `<option value="${k}">${q.label}</option>`).join('');
$('sMaterial').innerHTML = Object.entries(MATERIALS).map(([k, m]) => `<option value="${k}">${m.label}</option>`).join('');
function loadSliceForm() {
  const s = { ...DEFAULT_OPTS, ...cfg.slice };
  $('sQuality').value = s.quality; $('sMaterial').value = s.material; $('sInfill').value = s.infill;
  $('sInfillV').textContent = s.infill + ' %'; $('sWalls').value = s.walls; $('sSupport').value = s.support; $('sAdhesion').value = s.adhesion;
}
function readSliceForm() {
  cfg.slice = {
    quality: $('sQuality').value, material: $('sMaterial').value, infill: +$('sInfill').value,
    walls: +$('sWalls').value, support: $('sSupport').value, adhesion: $('sAdhesion').value,
  };
  saveCfg();
  return { ...cfg.slice, bed: cfg.bed, extruder: cfg.extruder };
}
['sQuality', 'sMaterial', 'sWalls', 'sSupport', 'sAdhesion'].forEach(id => $(id).addEventListener('change', () => { readSliceForm(); A.gcode = null; $('aResult').hidden = true; }));
$('sInfill').addEventListener('input', () => { $('sInfillV').textContent = $('sInfill').value + ' %'; });
$('sInfill').addEventListener('change', () => { readSliceForm(); A.gcode = null; $('aResult').hidden = true; });
loadSliceForm();

let curaMod = null, enderDef = null;
// Tranche des triangles avec les réglages opts ; onProg(%) pendant le calcul.
async function runSlice(tris, opts, onProg) {
  if (!curaMod) curaMod = await import('./vendor/cura-wasm.es.js');
  if (!enderDef) enderDef = await (await fetch('vendor/ender3.def.json')).json();
  const { overrides, layerHeight } = curaSettings(opts);
  const slicer = new curaMod.CuraWASM({ definition: JSON.parse(JSON.stringify(enderDef)), overrides, transfer: true, verbose: false });
  try {
    if (onProg) slicer.on('progress', onProg);
    const { gcode, metadata } = await slicer.slice(toBinarySTL(tris), 'stl');
    return { g: new TextDecoder().decode(gcode), metadata, layerHeight };
  } finally {
    slicer.destroy().catch(() => {});
  }
}

// ⚖️ Comparer : l'orientation actuelle et les 2 meilleures orientations auto,
// tranchées pour de vrai (1 pièce) → durée, filament, hauteur, surplombs.
async function compareOrients() {
  if (!A.tris || A.comparing) return;
  const base = readSliceForm();
  const same = (p, q) => Math.abs(p.height - q.height) < 0.05 && Math.abs(p.overhang - q.overhang) < 1;
  const list = [{ label: 'Actuelle', rot: [...A.rot], tris: A.tris, a: A.ana }];
  for (const c of orientCands()) {
    if (list.length >= 3) break;
    if (!list.some(l => same(l.a, c.a))) list.push({ label: '🧭 Auto ' + list.length, rot: c.rot, tris: c.tris, a: c.a });
  }
  if (list.length < 2) { toast('⚖️ Pas d\'autre orientation intéressante', 3000); return; }
  A.comparing = true;
  $('aCmpBtn').disabled = $('aSlice').disabled = true;
  $('aProg').hidden = false;
  const box = $('aCmp');
  box.hidden = true;
  try {
    for (const [i, l] of list.entries()) {
      // surplombs sans supports demandés → supports ajoutés pour comparer honnêtement
      l.sup = base.support === 'none' && l.a.overhang >= 20;
      const opts = { ...base, support: l.sup ? 'buildplate' : base.support };
      $('aProgTxt').textContent = `Comparaison ${i + 1}/${list.length}…`;
      const r = await runSlice(l.tris, opts, p => {
        $('aBar').style.width = ((i + p / 100) / list.length * 100).toFixed(0) + '%';
        $('aProgTxt').textContent = `Comparaison ${i + 1}/${list.length} · ${p.toFixed(0)} %`;
      });
      l.time = r.metadata.printTime; l.grams = filamentGrams(r.metadata.filamentUsage, opts.material);
    }
    const bestT = Math.min(...list.map(l => l.time));
    box.innerHTML = '<b>⚖️ Comparaison (1 pièce)</b>' + list.map((l, i) => `
      <div class="cmp-row${l.time === bestT ? ' best' : ''}">
        <div><b>${l.label}</b><span class="small muted">${l.a.height.toFixed(0)} mm de haut · ${l.a.overhang >= 20 ? cm2(l.a.overhang) + ' cm² surplombs' : 'sans surplomb'}${l.sup ? ' · + supports' : ''}</span></div>
        <div class="cmp-v"><b>${fmtDur(l.time)}</b><span class="small">${l.grams.toFixed(1)} g</span></div>
        ${i ? `<button type="button" data-cmp="${i}">Choisir</button>` : '<span class="small muted">actuelle</span>'}
      </div>`).join('');
    box.hidden = false;
    box.querySelectorAll('[data-cmp]').forEach(b => b.onclick = () => {
      const l = list[+b.dataset.cmp];
      A.rot = [...l.rot]; A.rot[2] = normDeg(A.rot[2]);
      if (l.sup) { $('sSupport').value = 'buildplate'; readSliceForm(); }
      updateMesh();
      toast(`✅ ${l.label} choisie` + (l.sup ? ' (supports activés)' : ''), 2500);
    });
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    toast('⚠️ Comparaison : ' + (e.message || e), 6000);
  } finally {
    A.comparing = false;
    $('aCmpBtn').disabled = false; $('aSlice').disabled = !!$('aSize').classList.contains('bad');
    $('aProg').hidden = true;
  }
}

// 🍰 Aperçu des couches du G-code tranché (curseur de couche).
let layerData = null, gcodePrev = null;
async function showLayers() {
  if (!A.gcode || !A.viewer) return;
  if (!gcodePrev) gcodePrev = await import('./gcode-preview.js');
  layerData = gcodePrev.parseGcode(A.gcode, cfg.bed);
  if (!layerData.layerEnd.length) { layerData = null; toast('Aucune couche lisible dans le G-code', 3000); return; }
  A.viewer.showLayers(layerData);
  const n = layerData.layerEnd.length;
  $('aLayerR').max = n - 1; $('aLayerR').value = n - 1;
  $('aLayerLeg').innerHTML = gcodePrev.LEGEND.map(([t, c]) => `<span><i style="background:${c}"></i>${t}</span>`).join('');
  $('aLayers').hidden = false;
  $('rLayersBtn').textContent = '🧊 Revenir à la pièce';
  setLayerUI(n - 1);
  $('viewer').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function setLayerUI(k) {
  if (!layerData) return;
  A.viewer.setLayer(k);
  $('aLayerV').textContent = `Couche ${k + 1} / ${layerData.layerEnd.length} · ${layerData.layerZ[k].toFixed(2)} mm`;
}
function hideLayers() {
  if (A.viewer) A.viewer.hideLayers();
  layerData = null;
  $('aLayers').hidden = true;
  $('rLayersBtn').textContent = '🍰 Aperçu des couches';
}

async function slice() {
  if (!A.tris) return;
  if (A.plateFail) { toast('🧩 Les pièces ne tiennent pas toutes sur le plateau', 3500); return; }
  const opts = readSliceForm();
  $('aSlice').disabled = true;
  $('aProg').hidden = false;
  $('aResult').hidden = true;
  $('aBar').style.width = '0%';
  $('aProgTxt').textContent = 'Chargement du trancheur…';
  const t0 = Date.now();
  hideLayers();
  try {
    const r = await runSlice(A.plate || A.tris, opts, p => {   // toutes les copies
      $('aBar').style.width = p.toFixed(0) + '%';
      $('aProgTxt').textContent = `Tranchage… ${p.toFixed(0)} %`;
    });
    const { metadata, layerHeight } = r;
    let g = r.g;
    const grams = filamentGrams(metadata.filamentUsage, opts.material);
    // En-tête : CuraEngine laisse des valeurs factices que le Cura de bureau remplace.
    g = g.replace(/^;TIME:\d+/m, ';TIME:' + Math.round(metadata.printTime))
      .replace(/^;Filament used: .*$/m, `;Filament used: ${(metadata.filamentUsage / 1000).toFixed(3)}m`);
    const layers = +(g.match(/^;LAYER_COUNT:(\d+)/m) || [])[1] || 0;
    A.gcode = g;
    A.meta = { time: metadata.printTime, grams, mm: metadata.filamentUsage, layers, opts, layerHeight };
    $('rTime').textContent = fmtDur(metadata.printTime);
    $('rFil').textContent = `${grams.toFixed(1)} g · ${(metadata.filamentUsage / 1000).toFixed(2)} m`;
    $('rLayers').textContent = layers;
    $('rMsg').textContent = `Tranché en ${((Date.now() - t0) / 1000).toFixed(0)} s · ${MATERIALS[opts.material].label} ${MATERIALS[opts.material].nozzle}/${MATERIALS[opts.material].bed} °C`;
    $('aResult').hidden = false;
    $('aResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    toast('⚠️ Tranchage : ' + (e.message || e), 6000);
  } finally {
    $('aProg').hidden = true;
    $('aSlice').disabled = false;
  }
}
$('aSlice').addEventListener('click', slice);

function gcodeName() {
  const base = (A.name || 'modele').replace(/\.(stl|3mf)$/i, '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').slice(0, 50);
  const o = A.meta.opts;
  const multi = A.others && A.others.length;
  return `${base}${multi ? '_plateau' + plateCount() : A.copies > 1 ? '_x' + A.copies : ''}_${o.material}_${A.meta.layerHeight}mm_${o.infill}pc.gcode`;
}
// ---- nivellement du plateau (BLTouch, maillage bilinéaire 5×5) ----
// Recommandations Marlin (G29 bilinéaire / M420) : maillage enregistré en EEPROM
// (M500) et rechargé à chaque impression par M420 S1 après G28, avec fondu de la
// correction sur 10 mm (M420 Z10) ; G29 complet de temps en temps seulement
// (temps, usure de la sonde), plateau à température. Cura chauffe le plateau
// (M190) avant le G-code de démarrage, donc le G29 se fait plateau chaud.
const LEVEL_DEF = { mode: 'auto', days: 7, prints: 10 };
const levelCfg = () => ({ ...LEVEL_DEF, ...(cfg.level || {}) });
function levelDue() {
  const L = levelCfg(), m = cfg.mesh;
  if (L.mode === 'never') return null;
  if (L.mode === 'always') return 'à chaque impression';
  if (!m || !m.at) return 'premier maillage';
  const days = (Date.now() - m.at) / 864e5;
  if (days >= L.days) return `dernier maillage il y a ${Math.floor(days)} j`;
  if ((m.prints || 0) >= L.prints) return `${m.prints} impressions depuis le dernier maillage`;
  return null;
}
const FADE = 'M420 S1 Z10 ; maillage enregistré, correction fondue sur 10 mm';
function withLeveling(g, why) {
  const block = why
    ? `G29 ; nivellement complet du plateau (Imprim 3D : ${why})\nM500 ; mémorise le maillage\n${FADE}`
    : FADE;
  if (/^M420 S1\b.*$/m.test(g)) return g.replace(/^M420 S1\b.*$/m, block);
  return g.replace(/^G28\b.*$/m, m => m + '\n' + block);
}
function levelInfo() {
  const m = cfg.mesh, L = levelCfg();
  const last = m && m.at ? `dernier maillage : ${new Date(m.at).toLocaleDateString('fr-FR')} · ${m.prints || 0} impression${(m.prints || 0) > 1 ? 's' : ''} depuis` : 'aucun maillage fait par l\'appli';
  const rule = L.mode === 'never' ? 'jamais (maillage enregistré seulement)' : L.mode === 'always' ? 'avant chaque impression' : `tous les ${L.days} j ou ${L.prints} impressions`;
  return `🧭 Nivellement complet : ${rule} — ${last}`;
}
function showLevelInfo() { const t = levelInfo(); if ($('levelInfo')) $('levelInfo').textContent = t; if ($('cfgLevelInfo')) $('cfgLevelInfo').textContent = t; }

// ▶️ Imprimer = tout le processus : prise allumée si besoin, attente du
// démarrage, connexion d'OctoPrint à l'imprimante (Octo4a rate parfois
// l'autoconnexion), puis envoi + lancement. Chaque étape s'affiche dans rMsg.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const prFlags = st => (st && st.printer && st.printer.state && st.printer.state.flags) || null;
// OctoPrint muet : Home Assistant (s'il est déjà déverrouillé) dit si l'on est
// bien à la maison et si le téléphone OctoPrint est vivant (batterie, dernier signe).
async function octoDownWhy() {
  const base = 'OctoPrint injoignable (' + cfg.octoUrl + ')';
  const away = base + ' : le téléphone n\'est pas sur le Wi-Fi de la maison ? Hors de chez toi, active le VPN WireGuard puis ▶️ Relancer';
  const p = plug();
  if (!p || p.locked || !p.phone) return away;
  let ph;
  try { ph = await p.phone(); } catch (e) { return away; }
  if (ph === null) {
    // HA répond (sinon phone() aurait levé) mais pas de capteur batterie : au moins, on est à la maison.
    try { await p.state(); } catch (e) { return away; }
    return base + ' alors que Home Assistant répond : le téléphone OctoPrint est éteint, hors Wi-Fi ou l\'appli Octo4a est arrêtée. Vérifie-le puis ▶️ Relancer';
  }
  const ago = ph.seen ? Math.round((Date.now() - ph.seen) / 60000) : null;
  const seen = ago === null ? '' : ago < 2 ? ', vu à l\'instant' : ago < 120 ? `, dernier signe il y a ${ago} min` : `, dernier signe il y a ${Math.round(ago / 60)} h`;
  if (ph.unavailable) return base + ' : le téléphone OctoPrint ne donne plus de nouvelles à Home Assistant' + seen + ' — batterie vide ou éteint ? Branche-le / rallume-le, ouvre Octo4a, puis ▶️ Relancer';
  const bat = isFinite(ph.level) ? ` (batterie ${Math.round(ph.level)} %${ph.charging ? ', en charge' : ''}${seen})` : seen;
  if (isFinite(ph.level) && ph.level <= 5 && !ph.charging) return base + ' : batterie du téléphone OctoPrint presque vide' + bat + '. Mets-le en charge, ouvre Octo4a, puis ▶️ Relancer';
  return base + ' alors que son téléphone est allumé' + bat + ' : l\'appli Octo4a (serveur OctoPrint) est sans doute arrêtée, ou le téléphone a changé d\'adresse IP. Ouvre Octo4a sur ce téléphone puis ▶️ Relancer';
}
// 📶 Wi-Fi du téléphone (APK) : OctoPrint est sur le réseau local. Pas en Wi-Fi
// (et pas de VPN WireGuard) → proposer de l'activer (panneau Wi-Fi d'Android),
// attendre la connexion puis continuer. « Annuler » = on tente quand même.
const wifiPlug = () => { const C = window.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.WifiPlugin; };
async function ensureWifi(step) {
  const W = wifiPlug();
  if (!W) return;
  let s;
  try { s = await W.status(); } catch (e) { return; }
  if (s.wifi || s.vpn) return;
  if (haExt() && (await netCheck(true)).remote) return;   // accès via Nabu Casa
  if (!confirm('📶 Ton téléphone n\'est pas connecté au Wi-Fi' + (s.enabled ? '' : ' (Wi-Fi désactivé)') +
    '.\nOctoPrint n\'est joignable que sur le Wi-Fi de la maison (ou via le VPN WireGuard).\n\nActiver le Wi-Fi maintenant ?')) return;
  try { await W.openPanel(); } catch (e) { toast('⚠️ ' + e.message, 4000); return; }
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    await sleep(1500);
    try { s = await W.status(); } catch (e) { return; }
    if (s.wifi || s.vpn) {
      step('📶 Wi-Fi connecté, reprise…');
      await sleep(2500);   // adresse IP / routes du Wi-Fi qui se mettent en place
      return;
    }
    step(`📶 En attente du Wi-Fi… ${Math.round((Date.now() - t0) / 1000)} s (active-le dans le panneau)`);
  }
  step('📶 Toujours pas de Wi-Fi : on essaie quand même…');
}
// sendOnly (📤 Envoyer) : même préparation qu'Imprimer (prise, connexion), mais une
// impression en cours n'est pas une erreur (le fichier est seulement déposé).
async function readyPrinter(op, step, { sendOnly = false } = {}) {
  // 0) OctoPrint joignable ? (téléphone hors Wi-Fi maison = échec immédiat, pas 2 min d'attente)
  step('🔎 Contact avec OctoPrint…');
  let st;
  try { st = await op.state(); } catch (e) {
    if (e.status) throw e;   // OctoPrint répond mais refuse (clé API…)
    // Wi-Fi qui se réveille : une seconde chance avant de conclure.
    step('🔎 OctoPrint ne répond pas, nouvel essai…');
    await sleep(3000);
    try { st = await op.state(); } catch (e2) {
      if (e2.status) throw e2;
      throw new Error(await octoDownWhy());
    }
  }
  let f = prFlags(st);
  if (f && (f.printing || f.paused)) { if (sendOnly) return; throw new Error('une impression est déjà en cours'); }
  // 1) prise de l'imprimante — vérifiée MÊME si OctoPrint dit « Operational » :
  // le câble USB du téléphone alimente la carte, l'imprimante semble prête
  // alors que le secteur (chauffe, moteurs) est coupé.
  // Accès à Home Assistant = empreinte (verrou bio.js) : un refus arrête tout.
  let p = plug();
  if (!p && cfg.plugType) throw new Error('prise de l\'imprimante non réglée : ⚙️ Réglages › Prise (' + plugMissing() + ')');
  if (p && p.locked) {
    step('🔐 Empreinte : accès à Home Assistant pour allumer l\'imprimante…');
    try { await unlockHa(); } catch (e) { throw new Error('accès à Home Assistant refusé (' + e.message + ')'); }
    p = plug();
    if (!p || p.locked) throw new Error('accès à Home Assistant non déverrouillé');
  }
  if (p) {
    let on = null;
    try { on = await p.state(); } catch (e) {
      throw new Error('prise de l\'imprimante : ' + e.message);
    }
    if (on !== true) {
      step('⏻ Allumage de l\'imprimante…');
      try { await p.set(true); } catch (e) { throw new Error('prise non allumée (' + e.message + ')'); }
      refreshPlug();
      for (let i = 15; i > 0; i--) { step(`⏳ Démarrage de l'imprimante… ${i} s`); await sleep(1000); }
      f = null;   // carte relancée par le secteur : connexion à revérifier
    }
  }
  if (f && f.operational) return;
  // 2) connexion OctoPrint ↔ imprimante (2 min au plus, connect relancé toutes les 20 s)
  const t0 = Date.now();
  let lastTry = 0;
  while (Date.now() - t0 < 120000) {
    let s2;
    try { s2 = await op.state(); } catch (e) { throw new Error('OctoPrint ne répond plus (Wi-Fi ?)'); }
    f = prFlags(s2);
    if (f && (f.printing || f.paused)) { if (sendOnly) return; throw new Error('une impression est déjà en cours'); }
    if (f && f.operational) return;
    if (Date.now() - lastTry > 20000) { lastTry = Date.now(); await op.connect().catch(() => {}); }
    step(`🔌 Connexion d'OctoPrint à l'imprimante… ${Math.round((Date.now() - t0) / 1000)} s`);
    await sleep(3000);
  }
  throw new Error('l\'imprimante ne répond pas à OctoPrint (prise allumée ? câble USB du téléphone ?)');
}

// ---- impression non lancée : sauvegarde du G-code (base locale à part) ----
const PEND = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('imprim3d-pending', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(this.db); };
      r.onerror = () => rej(r.error);
    });
  },
  async op(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
    });
  },
  get() { return this.op('readonly', s => s.get('last')); },
  set(v) { return this.op('readwrite', s => s.put(v, 'last')); },
  clear() { return this.op('readwrite', s => s.delete('last')); },
};
async function savePending(err) {
  try { await PEND.set({ name: A.name, model: A.model || '', gcode: A.gcode, meta: A.meta, err, at: Date.now() }); } catch (e) { return; }
  showPending();
}
async function clearPending() { try { await PEND.clear(); } catch (e) { /* rien */ } showPending(); }
async function showPending() {
  const p = await PEND.get().catch(() => null);
  $('pendingBar').hidden = !p;
  if (!p) return;
  $('pendingName').textContent = '🔁 Impression non lancée : ' + p.name;
  $('pendingInfo').textContent = `${fmtDur(p.meta.time)} · ${p.meta.grams.toFixed(1)} g · tranché le ${new Date(p.at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}`;
  $('pendingMsg').textContent = p.err ? '⚠️ ' + p.err : '';
}
$('pendingRetry').addEventListener('click', async () => {
  const p = await PEND.get().catch(() => null);
  if (!p) return showPending();
  A.name = p.name; A.model = p.model; A.gcode = p.gcode; A.meta = p.meta;
  await send(true, $('pendingMsg'));
});
$('pendingSave').addEventListener('click', async () => {
  const p = await PEND.get().catch(() => null);
  if (!p) return;
  A.name = p.name; A.gcode = p.gcode; A.meta = p.meta;
  $('rSave').click();
});
$('pendingDrop').addEventListener('click', () => { if (confirm('Oublier ce G-code tranché ?')) clearPending(); });
showPending();

let printBusy = 0;   // horodatage du lancement en cours (0 = libre)
async function send(print, msg = $('rMsg')) {
  if (!A.gcode) { toast('⚠️ Aucun G-code à envoyer : retranche le modèle'); return; }
  // Lancement déjà en cours : on le dit (avant : appui ignoré sans rien afficher).
  // Au-delà de 3 min, il est considéré comme bloqué et on repart.
  if (printBusy && Date.now() - printBusy < 300000) { toast('⏳ Envoi déjà en cours… (voir le message sous les boutons)'); return; }
  const op = octo();
  if (!op.ok) { toast(op.remote ? '🔒 Déverrouille d\'abord avec ton empreinte (🔓 de la prise)' : 'Règle OctoPrint dans ⚙️ Réglages'); return; }
  const why = levelDue();
  if (print && !confirm(`Lancer l'impression de « ${A.name} » (${fmtDur(A.meta.time)}) ?\nPlateau propre et filament ${A.meta.opts.material} chargé ?`
    + '\n\nL\'appli allume l\'imprimante si besoin, la connecte à OctoPrint, envoie le fichier et lance l\'impression.'
    + (why ? `\n\n🧭 Nivellement complet du plateau avant l'impression (${why}) : environ 2 min de plus.` : ''))) return;
  printBusy = Date.now();
  // Boutons laissés actifs : un appui pendant un lancement affiche « ⏳ Lancement
  // déjà en cours » (un bouton grisé ne disait rien, vu 13/12/2026).
  ['rSend', 'rPrint'].forEach(id => { $(id).classList.add('busy'); });
  try {
    // Imprimer touche à Home Assistant (prise) : empreinte à chaque lancement
    // quand le verrou est actif (déverrouille l'accès HA au passage).
    if (print && bioOn()) {
      msg.textContent = '🔐 Empreinte pour lancer l\'impression…';
      try {
        if (!bio.unlocked()) await unlockHa();
        await bio.verify('Lancer l\'impression 3D');
      } catch (e) { throw new Error('empreinte refusée (' + e.message + ')'); }
    }
    const step = t => { msg.textContent = t; };
    await ensureWifi(step);
    // Envoyer aussi : imprimante allumée + connectée à OctoPrint, prête à lancer.
    // Échec de préparation sur un simple envoi : on dépose quand même le fichier.
    let prepErr = '';
    if (print) await readyPrinter(op, step);
    else {
      try { await readyPrinter(op, step, { sendOnly: true }); } catch (e) { prepErr = e.message; }
    }
    msg.textContent = '⏳ Envoi du fichier à OctoPrint…';
    const name = gcodeName();
    try { await op.upload(name, withLeveling(A.gcode, why), print); }
    catch (e) { throw prepErr ? new Error(prepErr) : e; }   // diagnostic détaillé (OctoPrint muet…)
    // Compteur : seulement pour une impression lancée (un fichier juste envoyé
    // garde le G29 s'il était dû, sans remettre le compteur à zéro).
    if (print) { cfg.mesh = why ? { at: Date.now(), prints: 1 } : { ...(cfg.mesh || {}), prints: ((cfg.mesh && cfg.mesh.prints) || 0) + 1 }; saveCfg(); showLevelInfo(); }
    msg.textContent = print ? `▶️ Impression lancée : ${name} — chauffe puis impression (suivi dans 🖨️ Imprimante)` : (prepErr ? `📤 Envoyé : ${name} — ⚠️ imprimante non préparée : ${prepErr}` : `📤 Envoyé : ${name} — imprimante allumée et connectée à OctoPrint`);
    toast(print ? '▶️ Impression lancée' : '📤 Envoyé à OctoPrint');
    if (print) setTimeout(() => refreshPrinter(true), 3000);
    if (print) clearPending();
  } catch (e) {
    msg.textContent = '⚠️ ' + (print ? 'Impression non lancée : ' : '') + e.message;
    // garde le G-code tranché : « Relancer » sans retrancher (même appli fermée)
    if (print) savePending(e.message);
  } finally {
    printBusy = 0;
    ['rSend', 'rPrint'].forEach(id => { $(id).classList.remove('busy'); $(id).disabled = false; });
  }
}
$('rSend').addEventListener('click', () => send(false));
$('rPrint').addEventListener('click', () => send(true));
$('rSave').addEventListener('click', async () => {
  if (!A.gcode) return;
  const name = gcodeName();
  const FS = Cap && Cap.Plugins && Cap.Plugins.Filesystem;
  if (isNative && FS) {
    try {
      await FS.writeFile({ path: 'Imprim3D/' + name, data: A.gcode, directory: 'DOCUMENTS', encoding: 'utf8', recursive: true });
      toast('💾 Documents/Imprim3D/' + name, 5000);
    } catch (e) { toast('⚠️ ' + e.message, 5000); }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([A.gcode], { type: 'text/x-gcode' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---------------- imprimante ----------------
let prTimer = null, prBusy = false, camTimer = null;
let awayAt = 0;
let lastPr = { active: false, tool: 0 };
// ---- vue 3D de l'avancement réel ----
// Le G-code en cours est relu depuis OctoPrint, puis dessiné jusqu'à l'octet
// qu'OctoPrint a réellement envoyé à l'imprimante (progress.filepos) : la pièce
// se construit à l'écran comme sur le plateau (rafraîchi toutes les 6 s).
const LIVE = { path: null, data: null, viewer: null, loading: false, err: '' };
function stopLive() {
  if (LIVE.viewer) { try { LIVE.viewer.dispose(); } catch (e) { /* déjà libérée */ } LIVE.viewer = null; }
  LIVE.path = null; LIVE.data = null; LIVE.err = ''; LIVE.viewErr = ''; LIVE.creating = false;
  $('liveWrap').hidden = true; $('liveInfo').hidden = true;
}
async function updateLive(op, job) {
  const f = job?.job?.file;
  if (!f || f.origin !== 'local' || !f.path) return stopLive();
  if (LIVE.path !== f.path) {
    stopLive();
    LIVE.path = f.path;
  }
  $('liveInfo').hidden = false;
  if (!LIVE.data) {
    if (LIVE.err && Date.now() - (LIVE.errAt || 0) > 60000) LIVE.err = '';   // nouvel essai après 1 min
    if (LIVE.loading || LIVE.err) { if (LIVE.err) $('liveInfo').textContent = '⚠️ Vue 3D indisponible : ' + LIVE.err; return; }
    LIVE.loading = true;
    $('liveInfo').textContent = '⏳ Chargement du G-code pour la vue 3D…';
    try {
      if (!gcodePrev) gcodePrev = await import('./gcode-preview.js');
      const text = await op.download(f.path);
      const d = gcodePrev.parseGcode(text, cfg.bed);
      if (LIVE.path !== f.path) return;
      if (!d.layerEnd.length) throw new Error('aucune couche lisible');
      LIVE.data = d;
    } catch (e) { LIVE.err = e.message; LIVE.errAt = Date.now(); $('liveInfo').textContent = '⚠️ Vue 3D indisponible : ' + e.message; return; }
    finally { LIVE.loading = false; }
  }
  const d = LIVE.data;
  // Vue 3D créée une seule fois (verrou : deux rafraîchissements de 6 s pouvaient
  // la créer en double) ; une erreur est affichée au lieu de disparaître en silence.
  if (!LIVE.viewer && !LIVE.creating && !LIVE.viewErr && curTab === 'printer') {
    LIVE.creating = true;
    $('liveWrap').hidden = false;
    try {
      const { Viewer } = await import('./viewer.js');
      if (LIVE.data !== d) return;
      $('liveViewer').innerHTML = '';
      const v = new Viewer($('liveViewer'), cfg.bed);
      v.showLive(d);
      LIVE.viewer = v;
    } catch (e) {
      LIVE.viewErr = (e && e.message) || String(e);
    } finally { LIVE.creating = false; }
  }
  $('liveWrap').hidden = !LIVE.viewer;
  if (LIVE.viewErr) { $('liveInfo').textContent = '⚠️ Affichage 3D impossible : ' + LIVE.viewErr; return; }
  const pos = job?.progress?.filepos || 0;
  const nv = gcodePrev.vertsAt(d, pos);
  if (LIVE.viewer) LIVE.viewer.setDrawCount(nv);
  let k = 0;
  while (k < d.layerEnd.length - 1 && d.layerEnd[k] < nv) k++;
  const pct = d.pos.length ? (nv * 3 / d.pos.length) * 100 : 0;
  $('liveInfo').textContent = `🧱 Couche ${k + 1} / ${d.layerEnd.length} · ${d.layerZ[k].toFixed(2)} mm · ${pct.toFixed(0)} % du dépôt (position réelle de la buse dans le fichier)`;
}

async function refreshPrinter(force) {
  await netCheck();
  if (curTab === 'printer') refreshPlug();
  const op = octo();
  $('prRemote').hidden = !op.remote;
  $('prNotConf').textContent = op.remote
    ? '🔒 Hors de la maison : déverrouille avec ton empreinte (bouton 🔓 Déverrouiller de la prise) pour accéder à l\'imprimante via Home Assistant.'
    : 'OctoPrint n\'est pas configuré : ⚙️ Réglages → OctoPrint.';
  $('prNotConf').hidden = op.ok;
  if (!op.ok) { setChip('bad', op.remote ? '🔒' : 'Non réglé'); return; }
  if (prBusy && !force) return;
  prBusy = true;
  try {
    const { printer, job, conn } = await op.state();
    $('prAway').hidden = true; awayAt = 0;
    const flags = printer?.state?.flags || {};
    const stText = printer?.state?.text || conn?.current?.state || 'Déconnectée';
    $('prState').textContent = stText;
    const t = printer?.temperature || {};
    const fmtT = x => x ? `${Math.round(x.actual)} / ${Math.round(x.target || 0)} °C` : '—';
    $('prTool').textContent = fmtT(t.tool0);
    $('prBed').textContent = fmtT(t.bed);
    const active = flags.printing || flags.paused;
    lastPr = { active: !!active, tool: t.tool0?.actual || 0, at: Date.now() };
    $('prJob').hidden = !active;
    if (active) {
      const pct = job?.progress?.completion || 0;
      $('prJobName').textContent = job?.job?.file?.display || job?.job?.file?.name || '';
      $('prBar').style.width = pct.toFixed(1) + '%';
      $('prPct').textContent = pct.toFixed(1) + ' %';
      $('prLeft').textContent = job?.progress?.printTimeLeft ? 'reste ' + fmtDur(job.progress.printTimeLeft) : '';
      // erreurs affichées (avant : avalées, la vue n'apparaissait simplement pas)
      updateLive(op, job).catch(e => { $('liveInfo').hidden = false; $('liveInfo').textContent = '⚠️ Vue 3D : ' + (e && e.message || e); });
    } else if (LIVE.path) stopLive();
    $('prConnect').hidden = !!printer;
    $('prPause').textContent = flags.paused ? '▶️ Reprendre' : '⏸️ Pause';
    $('prPause').disabled = !active;
    $('prCancel').disabled = !active;
    setChip(active ? 'busy' : printer ? 'ok' : 'bad', active ? `${(job?.progress?.completion || 0).toFixed(0)} %` : printer ? 'Prête' : 'Déconnectée');
    if (curTab === 'printer') {
      const files = await op.files(true).catch(() => null);
      renderOpFiles(files);
    }
  } catch (e) {
    $('prState').textContent = '⚠️ ' + e.message;
    setChip('bad', 'Hors ligne');
    $('prAway').hidden = false;
    // Diagnostic via Home Assistant : une fois par minute au plus.
    if (!e.status && curTab === 'printer' && Date.now() - awayAt > 60000) {
      awayAt = Date.now();
      octoDownWhy().then(t => { if (!$('prAway').hidden) $('prAway').textContent = '🌍 ' + t.replace(/ puis ▶️ Relancer$/, ' puis 🔄'); }).catch(() => {});
    }
  } finally { prBusy = false; }
}
// Caméra : image rafraîchie toutes les 2 s, indépendamment d'OctoPrint.
// L'image suivante n'est demandée qu'une fois la précédente chargée (ou en échec).
let camBusy = false, camFails = 0;
// Caméra seulement pendant une impression (ou une pause) : le téléphone
// OctoPrint n'est pas sollicité le reste du temps. État vieux de > 20 s = arrêt.
// Caméra LSC du caisson via Home Assistant (par défaut si HA est réglé) :
// l'appli lit l'attribut entity_picture de la caméra (/api/camera_proxy/…?token=…),
// un jeton propre à la caméra que HA renouvelle toutes les 5 min (l'ancien reste
// valable 5 min de plus). Le jeton HA, lui, vient du verrou empreinte : il ne sert
// qu'à relire cet attribut, au plus toutes les 4 min ; sans lui (verrouillé),
// l'image continue tant que le jeton caméra vaut, puis 👆 redemande l'empreinte.
// Caméra du caisson (flux local). La version tournée par HA (ffmpeg) relançait
// une connexion à chaque image et cassait l'affichage : retour à l'entité d'origine,
// quart de tour fait ici en CSS (.cam-rot).
const CAM_ENTITY = 'camera.imprimante_3d_locale';
if (cfg.camEntity === 'camera.imprimante_3d_tournee') { cfg.camEntity = CAM_ENTITY; saveCfg(); }
const camSrc = () => cfg.camSrc || (haUrl(cfg) ? 'ha' : 'url');
let haCam = { url: '', at: 0 }, haCamBusy = false;
async function haCamRefresh() {
  const tok = bioOn() ? bio.token() : plainHaToken();
  const url = haBase();
  if (!url) throw new Error('adresse Home Assistant manquante (⚙️ Réglages › Prise)');
  if (!tok) return false;
  const ent = String(cfg.camEntity || CAM_ENTITY).trim();
  // délai max 10 s (CapacitorHttp ignore AbortSignal) : une requête perdue, par
  // ex. pendant un redémarrage de HA, bloquait la caméra sur « Chargement… »
  let timer;
  const r = await Promise.race([
    fetch(url + '/api/states/' + encodeURIComponent(ent), { headers: { Authorization: 'Bearer ' + tok } }),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Home Assistant ne répond pas (caméra)')), 10000); }),
  ]).finally(() => clearTimeout(timer));
  if (r.status === 404) throw new Error(`caméra « ${ent} » introuvable dans Home Assistant (⚙️ Réglages › OctoPrint)`);
  if (!r.ok) throw new Error('Home Assistant : erreur ' + r.status);
  const pic = (await r.json())?.attributes?.entity_picture;
  if (!pic) throw new Error('la caméra ne donne pas d\'image (mode privé ?)');
  haCam = { url: url + pic, at: Date.now() };
  return true;
}
function camAskUnlock() {
  $('camImg').removeAttribute('src');
  $('camMsg').innerHTML = '🔒 Caméra verrouillée — <button type="button" class="linkish" id="camUnlock">👆 Voir la caméra</button>';
  $('camUnlock').onclick = async () => {
    try {
      await unlockHa();
      $('camMsg').textContent = '📷 Chargement…';
      if (!(await haCamRefresh())) throw new Error('jeton Home Assistant manquant (⚙️ Réglages › Prise)');
      camFails = 0; refreshCam();
    } catch (e) { $('camMsg').textContent = '⚠️ ' + e.message; }
  };
}
function camSource() {
  if (camSrc() !== 'ha') return cfg.cam;
  const age = Date.now() - haCam.at;
  if (age > 9 * 60e3) haCam.url = '';                 // jeton caméra sûrement périmé
  if ((!haCam.url || age > 4 * 60e3) && !haCamBusy) {
    haCamBusy = true;
    haCamRefresh()
      .then(ok => { if (!ok && !$('camUnlock')) camAskUnlock(); else if (ok) $('camMsg').textContent = '📷 Chargement de l\'image…'; })
      .catch(e => { $('camMsg').textContent = '⚠️ ' + e.message; })
      .finally(() => { haCamBusy = false; });
  }
  return haCam.url;
}
// Dans l'APK, l'image est lue en natif (CapacitorHttp, jeton en en-tête) puis
// affichée en data: URL — la balise <img> de la WebView n'arrivait pas à
// charger l'adresse /api/camera_proxy de HA (« Chargement de l'image… » sans fin).
const capHttp = () => { const C = window.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.CapacitorHttp; };
async function camNativeShot() {
  const tok = bioOn() ? bio.token() : plainHaToken();
  const url = haBase();
  if (!url) throw new Error('adresse Home Assistant manquante (⚙️ Réglages › Prise)');
  if (!tok) { if (!$('camUnlock')) camAskUnlock(); return null; }
  const ent = String(cfg.camEntity || CAM_ENTITY).trim();
  let timer;
  const r = await Promise.race([
    capHttp().request({ url: url + '/api/camera_proxy/' + encodeURIComponent(ent) + '?_=' + Date.now(), method: 'GET',
      headers: { Authorization: 'Bearer ' + tok }, responseType: 'blob', connectTimeout: 10000, readTimeout: 15000 }),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('pas de réponse de Home Assistant en 20 s')), 20000); }),
  ]).finally(() => clearTimeout(timer));
  if (r.status === 404) throw new Error(`caméra « ${ent} » introuvable dans Home Assistant (⚙️ Réglages › OctoPrint)`);
  if (r.status === 401) throw new Error('jeton Home Assistant refusé (⚙️ Réglages › Prise)');
  if (r.status !== 200) throw new Error('Home Assistant : erreur ' + r.status + ' (mode privé ?)');
  const b64 = typeof r.data === 'string' ? r.data.replace(/\s+/g, '') : '';
  if (b64.length < 1000) throw new Error('image vide reçue');
  return 'data:image/jpeg;base64,' + b64;
}
function refreshCamNative() {
  camBusy = true;
  camNativeShot()
    .then(src => { if (!src) return; camFails = 0; $('camImg').src = src; $('camMsg').textContent = '🔴 en direct · ' + new Date().toLocaleTimeString('fr-FR'); })
    .catch(e => { camFails++; $('camMsg').textContent = '⚠️ Caméra : ' + ((e && e.message) || e) + (camFails > 1 ? ` (essai ${camFails})` : ''); })
    .finally(() => { camBusy = false; });
}
function refreshCam() {
  const printing = lastPr.active && Date.now() - (lastPr.at || 0) < 20000;
  const show = curTab === 'printer' && (camSrc() === 'ha' || !!cfg.cam) && printing;
  $('camCard').hidden = !show;
  if (!show && $('camImg').src) { $('camImg').removeAttribute('src'); $('camMsg').textContent = '📷 Chargement…'; }
  if (!show || document.hidden || camBusy) return;
  if (camSrc() === 'ha' && capHttp()) return refreshCamNative();
  const src = camSource();
  if (!src) return;
  camBusy = true;
  const im = new Image();
  const stop = setTimeout(() => im.onerror(), 8000);
  im.onload = () => { clearTimeout(stop); camBusy = false; camFails = 0; $('camImg').src = im.src; $('camMsg').textContent = '🔴 en direct · ' + new Date().toLocaleTimeString('fr-FR'); };
  im.onerror = () => { clearTimeout(stop); camBusy = false; im.onload = im.onerror = null;
    if (camFails === 0) $('camMsg').textContent = '📷 Image pas encore reçue, nouvel essai…';
    if (++camFails >= 2) {
    if (camSrc() === 'ha' && haCam.url === src) { haCam.url = ''; haCam.at = 0; return; }   // jeton caméra périmé → relu (ou 👆)
    $('camMsg').textContent = camSrc() === 'ha' ? '⚠️ Caméra injoignable (mode privé, ou hors de la maison sans VPN ?)' : '⚠️ Caméra injoignable (téléphone à la maison ou VPN actif ?)';
  } };
  im.src = src + (src.includes('?') ? '&' : '?') + '_=' + Date.now();
}
$('camImg').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else if ($('camCard').requestFullscreen) $('camCard').requestFullscreen().catch(() => {});
});
function setChip(cls, txt) {
  const c = $('printerChip');
  c.querySelector('.dot').className = 'dot ' + cls;
  c.querySelector('span').textContent = txt;
}
// Fichiers OctoPrint : les impressions réussies sont rangées par Home Assistant
// dans le dossier « imprimes/ » → masquées de la liste, retrouvées par la recherche.
let opFilesAll = null;
const flatFiles = list => (list || []).flatMap(f => (f.type === 'folder' ? flatFiles(f.children) : [f]));
function renderOpFiles(r) {
  if (r) opFilesAll = flatFiles(r.files).filter(f => f.type === 'machinecode');
  const q = ($('opSearch').value || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const all = opFilesAll || [];
  const files = all.filter(f => q
    ? (f.display || f.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(q)
    : !f.path.includes('/'))
    .sort((a, b) => (b.date || 0) - (a.date || 0)).slice(0, q ? 60 : 30);
  const archived = all.filter(f => f.path.startsWith('imprimes/')).length;
  $('opFiles').innerHTML = (files.length ? files.map(f => `
    <div class="item" data-path="${esc(f.path)}">
      <div class="ph">📄</div>
      <div class="body"><div class="name">${esc(f.display || f.name)}</div>
        <div class="meta">${f.path.startsWith('imprimes/') ? '✅ imprimé · ' : ''}${f.gcodeAnalysis?.estimatedPrintTime ? fmtDur(f.gcodeAnalysis.estimatedPrintTime) + ' · ' : ''}${f.date ? new Date(f.date * 1000).toLocaleDateString('fr-FR') : ''}</div></div>
      <div class="acts"><button data-act="print">▶️</button><button data-act="del">🗑️</button></div>
    </div>`).join('') : `<p class="muted small">${q ? 'Aucun fichier trouvé.' : 'Aucun fichier en attente.'}</p>`)
    + (!q && archived ? `<p class="muted small">✅ ${archived} impression${archived > 1 ? 's' : ''} réussie${archived > 1 ? 's' : ''} rangée${archived > 1 ? 's' : ''} : utilise la recherche pour les retrouver.</p>` : '');
}
$('opSearch').addEventListener('input', () => renderOpFiles(null));
$('opFiles').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b) return;
  const path = b.closest('.item').dataset.path;
  try {
    if (b.dataset.act === 'print') {
      if (!confirm('Imprimer « ' + path + ' » ?')) return;
      await octo().printFile(path);
      toast('▶️ Impression lancée');
    } else {
      if (!confirm('Supprimer « ' + path + ' » d\'OctoPrint ?')) return;
      await octo().deleteFile(path);
    }
    refreshPrinter(true);
  } catch (err) { toast('⚠️ ' + err.message, 5000); }
});
$('prRefresh').addEventListener('click', () => refreshPrinter(true));
$('printerChip').addEventListener('click', () => showTab('printer'));
$('prConnect').addEventListener('click', async () => { try { await octo().connect(); toast('🔌 Connexion…'); setTimeout(() => refreshPrinter(true), 3000); } catch (e) { toast('⚠️ ' + e.message); } });
$('prPause').addEventListener('click', async () => { try { await octo().jobCmd('pause', 'toggle'); refreshPrinter(true); } catch (e) { toast('⚠️ ' + e.message); } });
$('prCancel').addEventListener('click', async () => {
  if (!confirm('Annuler l\'impression en cours ?')) return;
  try { await octo().jobCmd('cancel'); refreshPrinter(true); } catch (e) { toast('⚠️ ' + e.message); }
});
document.querySelectorAll('[data-heat]').forEach(b => b.addEventListener('click', async () => {
  const m = MATERIALS[b.dataset.heat];
  try { await octo().preheat(m ? m.nozzle : 0, m ? m.bed : 0); toast(m ? `🔥 Chauffe ${m.nozzle}/${m.bed} °C` : '❄️ Chauffe coupée'); setTimeout(() => refreshPrinter(true), 1500); }
  catch (e) { toast('⚠️ ' + e.message); }
}));
// « Niveler maintenant » : plateau à 60 °C, test de répétabilité de la sonde
// (M48, résultat dans le terminal OctoPrint ; écart type attendu ≲ 0,02 mm),
// G29 complet, M500, puis plateau coupé.
$('prLevel').addEventListener('click', async () => {
  const op = octo();
  if (!op.ok) { toast(op.remote ? '🔒 Déverrouille d\'abord avec ton empreinte (🔓 de la prise)' : 'Règle OctoPrint dans ⚙️ Réglages'); return; }
  const st = await op.state().catch(() => null);
  const f = st && st.printer && st.printer.state && st.printer.state.flags;
  if (!f || !f.operational) { toast('⚠️ Imprimante non connectée à OctoPrint'); return; }
  if (f.printing || f.paused) { toast('Une impression est en cours'); return; }
  if (!confirm('Niveler le plateau maintenant ?\nChauffe du plateau à 60 °C, test de la sonde (M48), maillage 5×5 (G29) puis mémorisation. Environ 4 min ; plateau propre et rien dessus.')) return;
  try {
    await op.command(['M190 S60', 'G28', 'M48 P10 X110 Y110 V2', 'G28', 'G29', 'M500', FADE.split(' ;')[0], 'G1 Z10 F600', 'M140 S0', 'M117 Nivellement OK']);
    cfg.mesh = { at: Date.now(), prints: 0 }; saveCfg(); showLevelInfo();
    toast('🧭 Nivellement lancé (suivi dans le terminal OctoPrint)', 5000);
  } catch (e) { toast('⚠️ ' + e.message, 5000); }
});

// ---- prise commandée ----
// Verrou empreinte (bio.js) : actif par défaut pour Home Assistant. Sans verrou,
// jeton des réglages ou de la sauvegarde automatique.
const bioOn = () => cfg.plugType === 'ha' && cfg.haBio !== false;
const plainHaToken = () => cfg.haToken || haBackup().token || '';
const plug = () => makePlug({ ...cfg, haUrl: haBase() }, octo, haTok);
let plugOn = null, plugBusy = false;

// Déverrouille l'accès à HA. APK : jeton lu dans le coffre (empreinte) ; au
// premier passage, le jeton des réglages (v1.12) ou de la sauvegarde y est rangé
// et retiré des réglages.
async function unlockHa() {
  if (!bioOn() || bio.unlocked()) return;
  const av = await bio.available();
  if (!av.ok) throw new Error(av.why + ' — ou désactive le verrou dans ⚙️ Réglages');
  if (bio.isNativeBio() && !(await bio.hasStoredToken())) {
    const t = plainHaToken();
    if (!t) throw new Error('Jeton Home Assistant manquant : saisis-le dans ⚙️ Réglages');
    await bio.storeToken(t);
    if (cfg.haToken) { delete cfg.haToken; saveCfg(); loadCfgForm(); }
    return;
  }
  await bio.unlock('Déverrouiller la prise de l\'imprimante', plainHaToken);
}

function showPlug(on, txt) {
  plugOn = on;
  $('plugState').textContent = txt || (on === true ? '🟢 allumée' : on === false ? '⚫ éteinte' : '—');
  $('plugBtn').textContent = on === true ? '⏻ Éteindre' : '⏻ Allumer';
  $('plugBtn').className = on === true ? 'danger' : 'primary';
}
function showLocked() {
  plugOn = null;
  $('plugState').textContent = '🔒 verrouillée';
  $('plugBtn').textContent = '🔓 Déverrouiller';
  $('plugBtn').className = 'primary';
}
// Carte toujours visible tant qu'une commande est choisie : s'il manque un
// réglage, le bouton mène à ⚙️ au lieu de disparaître.
function showPlugSetup(why) {
  plugOn = null;
  $('plugState').textContent = '⚙️ ' + why;
  $('plugBtn').textContent = '⚙️ Régler';
  $('plugBtn').className = '';
}
function plugMissing() {
  if (cfg.plugType === 'ha') return !String(cfg.plugEntity || '').trim() ? 'entité HA à saisir' : 'adresse Home Assistant à saisir';
  if (cfg.plugType === 'psu') return 'OctoPrint à régler';
  if (cfg.plugType === 'tasmota') return 'adresse de la prise à saisir';
  return '';
}
async function refreshPlug() {
  const p = plug();
  $('plugCard').hidden = !cfg.plugType;
  if (!p) { if (cfg.plugType) showPlugSetup(plugMissing()); return; }
  if (plugBusy) return;
  if (p.locked) { showLocked(); return; }
  try {
    const on = await p.state();
    if (on === true && p.pending && await p.pending()) showPlug(on, '⏳ refroidissement puis extinction');
    else showPlug(on);
  } catch (e) { showPlug(null, '⚠️ ' + e.message); }
  showPhone(p);
}
// 📱 Batterie du téléphone OctoPrint + charge intelligente (via HA).
async function showPhone(p) {
  const el = $('phoneBat');
  const ph = p && p.phone ? await p.phone().catch(() => null) : null;
  el.hidden = !ph;
  if (!ph) return;
  if (!isFinite(ph.level)) { el.innerHTML = '📱 Téléphone OctoPrint : batterie inconnue (appli HA du téléphone muette ?)'; return; }
  const ico = ph.level < 15 ? '🪫' : ph.charging ? '⚡' : '🔋';
  const smart = ph.smart === 'on';
  el.innerHTML = `📱 Téléphone OctoPrint : <b>${ico} ${Math.round(ph.level)} %</b>${ph.charging ? ' · en charge' : ''}` +
    (isFinite(ph.temp) && ph.temp > 0 ? ` · ${Math.round(ph.temp)} °C` : '') +
    `<br><span class="small muted">${smart ? `🧠 Charge intelligente ${isFinite(ph.lo) ? Math.round(ph.lo) : '?'}–${isFinite(ph.hi) ? Math.round(ph.hi) : '?'} % (plus pendant une impression)` : '⚠️ Charge intelligente coupée : chargeur toujours piloté à la main'}</span> ` +
    `<button type="button" class="linkish small" id="phoneSmart">${smart ? 'couper' : 'activer'}</button>`;
  $('phoneSmart').onclick = async () => {
    try { await p.setSmart(!smart); toast(smart ? 'Charge intelligente coupée' : '🧠 Charge intelligente activée', 2500); } catch (e) { toast('⚠️ ' + e.message, 4000); }
    showPhone(p);
  };
}
$('plugBtn').addEventListener('click', async () => {
  let p = plug();
  if (!p && cfg.plugType) { showTab('settings'); setTimeout(() => $('cfgPlugType').scrollIntoView({ behavior: 'smooth', block: 'center' }), 50); return; }
  if (!p || plugBusy) return;
  if (p.locked) {
    try { await unlockHa(); } catch (e) { toast('⚠️ ' + e.message, 5000); return; }
    return refreshPlug();
  }
  const on = plugOn !== true;
  if (!on) {
    if (p.safeOff) {
      if (lastPr.active) { toast('⛔ Impression en cours : extinction refusée. Annule d\'abord l\'impression.', 5000); return; }
      if (!confirm(lastPr.tool > 50
        ? `Éteindre l'imprimante ?\nLa buse est à ${Math.round(lastPr.tool)} °C : Home Assistant attend qu'elle passe sous 50 °C, puis coupe la prise.`
        : 'Éteindre l\'imprimante ?')) return;
    } else {
      if (lastPr.active && !confirm('⚠️ Une impression est en cours !\nCouper la prise l\'arrêtera net. Couper quand même ?')) return;
      if (!lastPr.active && lastPr.tool > 50 && !confirm(`La buse est encore à ${Math.round(lastPr.tool)} °C : mieux vaut attendre qu'elle refroidisse (ventilateur de la tête). Couper quand même ?`)) return;
      if (!lastPr.active && lastPr.tool <= 50 && !confirm('Éteindre l\'imprimante ?')) return;
    }
  }
  plugBusy = true;
  $('plugBtn').disabled = true;
  try {
    if (bioOn()) {
      await bio.verify(on ? 'Allumer l\'imprimante 3D' : 'Éteindre l\'imprimante 3D');
      p = plug();
      if (p.locked) throw new Error('Accès Home Assistant reverrouillé, réessaie');
    }
    showPlug(plugOn, on ? '⏳ allumage…' : '⏳ extinction…');
    await p.set(on);
    toast(on ? '⏻ Imprimante allumée' : p.safeOff ? '⏻ Extinction demandée à Home Assistant' : '⏻ Imprimante éteinte');
    plugBusy = false;
    await new Promise(r => setTimeout(r, 1500));
    await refreshPlug();
    // Le temps que l'imprimante démarre et que le téléphone OctoPrint la voie en
    // USB (Home Assistant retente aussi à +45 s).
    if (on && octo().ok) setTimeout(async () => {
      try { await octo().connect(); toast('🔌 Connexion d\'OctoPrint à l\'imprimante…'); } catch (e) { /* OctoPrint injoignable */ }
      setTimeout(() => refreshPrinter(true), 4000);
    }, 15000);
    else refreshPrinter(true);
  } catch (e) {
    toast('⚠️ ' + e.message, 5000);
    plugBusy = false;
    refreshPlug();
  } finally { plugBusy = false; $('plugBtn').disabled = false; }
});
document.addEventListener('visibilitychange', () => { if (document.hidden && bioOn()) showLocked(); });

function startPolling() {
  clearInterval(prTimer);
  prTimer = setInterval(() => { if (!document.hidden) refreshPrinter(false); }, 6000);
  clearInterval(camTimer);
  camTimer = setInterval(refreshCam, 2000);
  refreshCam();
}

// ---------------- réglages ----------------
function loadCfgForm() {
  $('cfgOctoUrl').value = cfg.octoUrl; $('cfgOctoKey').value = cfg.octoKey; $('cfgCam').value = cfg.cam; $('cfgCamSrc').value = camSrc(); $('cfgCamEntity').value = cfg.camEntity || CAM_ENTITY;
  $('cfgTvToken').value = cfg.tvToken; $('cfgBed').value = cfg.bed; $('cfgExtruder').value = cfg.extruder;
  { const L = levelCfg(); $('cfgLevelMode').value = L.mode; $('cfgLevelDays').value = L.days; $('cfgLevelPrints').value = L.prints; $('cfgLevelAuto').hidden = L.mode !== 'auto'; }
  showLevelInfo();
  $('cfgPlugType').value = cfg.plugType || ''; $('cfgPlugEntity').value = cfg.plugEntity || '';
  $('cfgHaUrl').value = cfg.haUrl || ''; $('cfgHaExtUrl').value = cfg.haExtUrl || ''; $('cfgHaToken').value = cfg.haToken || ''; $('cfgPlugUrl').value = cfg.plugUrl || '';
  $('cfgPlugOffScript').value = cfg.plugOffScript ?? 'script.imprimante_3d_eteindre';
  $('cfgHaBio').checked = cfg.haBio !== false;
  showPlugFields();
  showTokenHint();
}
async function showTokenHint() {
  const inp = $('cfgHaToken');
  if (bioOn() && bio.isNativeBio() && await bio.hasStoredToken()) {
    inp.value = ''; inp.placeholder = '🔒 rangé dans le coffre du téléphone (saisir pour remplacer)';
  } else inp.placeholder = 'celui de la sauvegarde, sinon : Profil → Sécurité → Jetons';
}
function showPlugFields() {
  const t = $('cfgPlugType').value;
  $('cfgPlugHa').hidden = t !== 'ha';
  $('cfgPlugTasmota').hidden = t !== 'tasmota';
  $('cfgPlugTest').hidden = !t;
}
[['cfgPlugType', 'plugType'], ['cfgPlugEntity', 'plugEntity'], ['cfgHaUrl', 'haUrl'], ['cfgHaExtUrl', 'haExtUrl'], ['cfgPlugUrl', 'plugUrl'], ['cfgPlugOffScript', 'plugOffScript']].forEach(([id, k]) =>
  $(id).addEventListener('change', () => { cfg[k] = $(id).value.trim(); saveCfg(); showPlugFields(); refreshPlug(); }));
// Jeton : avec le verrou dans l'APK, il part dans le coffre (empreinte), jamais
// dans les réglages (donc ni dans localStorage ni dans la sauvegarde).
$('cfgHaToken').addEventListener('change', async () => {
  const t = $('cfgHaToken').value.trim();
  const m = $('cfgPlugMsg');
  try {
    if (bioOn() && bio.isNativeBio()) {
      if (!t) return;
      await bio.storeToken(t);
      delete cfg.haToken; saveCfg();
      m.textContent = '🔒 Jeton rangé dans le coffre du téléphone';
    } else {
      if (bioOn()) await bio.verify('Modifier le jeton Home Assistant');
      cfg.haToken = t; saveCfg(); bio.lock();
    }
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
  loadCfgForm(); refreshPlug();
});
// Verrou : le retirer demande l'empreinte (sauf capteur absent) ; dans l'APK le
// jeton sort alors du coffre pour revenir dans les réglages, et inversement.
$('cfgHaBio').addEventListener('change', async () => {
  const want = $('cfgHaBio').checked;
  const m = $('cfgPlugMsg');
  try {
    if (!want) {
      if (!confirm('Retirer le verrou empreinte ? N\'importe qui ayant le téléphone déverrouillé pourra alors allumer ou couper l\'imprimante.')) throw new Error('Verrou conservé');
      const av = await bio.available();
      let tok = '';
      if (av.ok) {
        tok = bio.isNativeBio() && await bio.hasStoredToken()
          ? await bio.unlock('Retirer le verrou empreinte', plainHaToken)
          : (await bio.verify('Retirer le verrou empreinte'), '');
      }
      if (bio.isNativeBio()) { await bio.storeToken(''); if (tok) cfg.haToken = tok; }
      cfg.haBio = false; bio.lock();
      m.textContent = '🔓 Verrou retiré' + (bio.isNativeBio() && !tok ? ' — ressaisis le jeton' : '');
    } else {
      cfg.haBio = true;
      if (bio.isNativeBio()) {
        const t = plainHaToken();
        if (t) await bio.storeToken(t);
        delete cfg.haToken;
      }
      m.textContent = '🔒 Verrou empreinte activé';
    }
    saveCfg();
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
  loadCfgForm(); refreshPlug();
});
// Liste des switch / light / input_boolean de HA : évite de deviner le nom de l'entité.
$('cfgPlugPick').addEventListener('click', async () => {
  const m = $('cfgPlugMsg');
  if (!haUrl(cfg)) { m.textContent = '⚠️ Saisis d\'abord l\'adresse Home Assistant.'; return; }
  if (!String(cfg.plugEntity || '').trim()) { cfg.plugEntity = 'switch.prise_imprimante_3d'; saveCfg(); }
  if (plug() && plug().locked) {
    try { await unlockHa(); } catch (e) { m.textContent = '⚠️ ' + e.message; return; }
  }
  const p = plug();
  if (!p || p.locked || !p.candidates) { m.textContent = '⚠️ Jeton Home Assistant manquant.'; return; }
  m.textContent = '⏳ Lecture des entités Home Assistant…';
  try {
    const list = await p.candidates();
    if (!list.length) { m.textContent = '⚠️ Aucune entité switch / light / input_boolean dans Home Assistant.'; return; }
    const sel = $('cfgPlugPickSel');
    sel.innerHTML = '<option value="">— choisir —</option>' + list.map(e =>
      `<option value="${esc(e.id)}"${e.id === cfg.plugEntity ? ' selected' : ''}>${e.score >= 2 ? '⭐ ' : ''}${esc(e.name || e.id)} · ${esc(e.id)} (${esc(e.state)})</option>`).join('');
    $('cfgPlugPickWrap').hidden = false;
    m.textContent = `${list.length} entité(s) trouvée(s) — ⭐ = ressemble à la prise de l'imprimante.`;
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
});
$('cfgPlugPickSel').addEventListener('change', () => {
  const v = $('cfgPlugPickSel').value;
  if (!v) return;
  cfg.plugEntity = v; saveCfg();
  $('cfgPlugEntity').value = v;
  $('cfgPlugPickWrap').hidden = true;
  $('cfgPlugMsg').textContent = '✅ Entité choisie : ' + v + ' — touche ✅ Tester.';
  refreshPlug();
});
$('cfgPlugTest').addEventListener('click', async () => {
  const m = $('cfgPlugMsg');
  if (plug() && plug().locked) {
    try { await unlockHa(); } catch (e) { m.textContent = '⚠️ ' + e.message; return; }
  }
  const p = plug();
  if (!p || p.locked) {
    m.textContent = '⚠️ ' + ({ ha: 'Entité, adresse ou jeton Home Assistant manquant.', psu: 'OctoPrint (adresse + clé) doit être réglé.', tasmota: 'Adresse de la prise manquante.' }[cfg.plugType] || 'Choisis une commande.');
    return;
  }
  m.textContent = '⏳ Test…';
  try {
    const on = await p.state();
    m.textContent = `✅ ${p.label} : prise ${on === true ? 'allumée' : on === false ? 'éteinte' : 'état inconnu'}`;
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
});
[['cfgOctoUrl', 'octoUrl'], ['cfgOctoKey', 'octoKey'], ['cfgCam', 'cam'], ['cfgTvToken', 'tvToken'], ['cfgCamSrc', 'camSrc'], ['cfgCamEntity', 'camEntity']].forEach(([id, k]) =>
  $(id).addEventListener('change', () => {
    cfg[k] = $(id).value.trim(); saveCfg();
    if (k.startsWith('cam')) { haCam = { url: '', at: 0 }; camFails = 0; }
    if (k.startsWith('octo')) refreshPrinter(true);
  }));
[['cfgLevelMode', 'mode'], ['cfgLevelDays', 'days'], ['cfgLevelPrints', 'prints']].forEach(([id, k]) => $(id).addEventListener('change', () => {
  const v = $(id).value;
  cfg.level = { ...levelCfg(), [k]: k === 'mode' ? v : Math.max(1, Math.min(365, Math.round(+v) || LEVEL_DEF[k])) };
  saveCfg(); loadCfgForm();
}));
$('cfgLevelReset').addEventListener('click', () => {
  if (!confirm('Refaire un maillage complet à la prochaine impression ? (à faire après avoir touché aux molettes du plateau ou à l\'offset Z)')) return;
  cfg.mesh = null; saveCfg(); showLevelInfo();
});
$('cfgExtruder').addEventListener('change', () => { cfg.extruder = $('cfgExtruder').value; saveCfg(); A.gcode = null; $('aResult').hidden = true; });
$('cfgBed').addEventListener('change', () => { cfg.bed = Math.max(150, Math.min(300, +$('cfgBed').value || 220)); saveCfg(); });
$('cfgTest').addEventListener('click', async () => {
  const m = $('cfgOctoMsg');
  m.textContent = '⏳ Test…';
  try {
    const v = await octo().version();
    m.textContent = `✅ ${v.text || 'OctoPrint'} (API ${v.api})`;
    refreshPrinter(true);
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
});
$('cfgAskKey').addEventListener('click', async () => {
  const m = $('cfgOctoMsg');
  cfg.octoUrl = $('cfgOctoUrl').value.trim();
  saveCfg();
  try {
    const key = await new OctoPrint(cfg.octoUrl, '').requestKey('Imprim 3D', i => {
      m.textContent = `🔑 Ouvre OctoPrint (${cfg.octoUrl}) sur un ordinateur et accepte « Imprim 3D »… ${i * 2} s`;
    });
    cfg.octoKey = key;
    saveCfg();
    $('cfgOctoKey').value = key;
    m.textContent = '✅ Clé reçue et enregistrée';
    refreshPrinter(true);
  } catch (e) { m.textContent = '⚠️ ' + e.message; }
});

// ---------------- version / mise à jour manuelle ----------------
function cmpVer(a, b) {
  const x = String(a).replace(/^v/, '').split('.'), y = String(b).replace(/^v/, '').split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
    if (d) return d;
  }
  return 0;
}
async function installApkUpdate(apkUrl, statusEl, onEnd) {
  const UP = Cap && Cap.Plugins && Cap.Plugins.UpdatePlugin;
  if (UP && apkUrl) {
    if (statusEl) statusEl.textContent = '⏳ Téléchargement…';
    try { await UP.downloadAndInstall({ url: apkUrl }); }
    catch (e) {
      const msg = (e && e.message) || String(e);
      alert(/permission/i.test(msg) ? 'Autorise « Installer des applis inconnues » pour Imprim 3D dans les réglages Android, puis réessaie.' : 'Échec de la mise à jour : ' + msg);
      if (onEnd) onEnd();
    }
    return;
  }
  window.open(apkUrl, '_blank');
  if (onEnd) onEnd();
}
window.installApkUpdate = installApkUpdate;
$('checkUpd').addEventListener('click', async () => {
  const st = $('updState');
  st.textContent = ' · vérification…';
  try {
    const r = await fetch('https://api.github.com/repos/' + window.UPDATE_REPO + '/releases/latest?_=' + Date.now(), { headers: { Accept: 'application/vnd.github+json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const rel = await r.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    if (cmpVer(latest, window.APP_VERSION) > 0) {
      const apk = (rel.assets || []).find(a => /\.apk$/i.test(a.name));
      st.innerHTML = ` · <b style="color:#22c55e">v${esc(latest)} disponible</b> `;
      const b = document.createElement('button');
      b.textContent = '⬇️ Installer';
      b.onclick = () => installApkUpdate(apk ? apk.browser_download_url : rel.html_url, st);
      st.append(b);
    } else st.textContent = ' · à jour';
  } catch (e) { st.textContent = ' · ⚠️ ' + e.message; }
});

// ---------------- démarrage ----------------
$('appVersion').textContent = 'v' + window.APP_VERSION;
$('verChip').textContent = 'v' + window.APP_VERSION;
loadCfgForm();
loadList(true);
refreshPrinter(true);
startPolling();
if ('serviceWorker' in navigator && !isNative) navigator.serviceWorker.register('sw.js').catch(() => {});
