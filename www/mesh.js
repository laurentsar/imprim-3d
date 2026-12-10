// Lecture STL (binaire/ASCII) et 3MF → triangles (Float32Array, 9 floats par
// triangle), transformations (rotation, échelle, mise à plat), écriture STL.
//
// Le tranchage exige que la pièce soit centrée autour de l'origine en X/Y et
// posée sur Z=0 : CuraEngine en ligne de commande place l'origine du maillage au
// centre du plateau (vérifié : un cube 0..20 sortait en 110..130, pas centré).

export function detectFormat(name, buf) {
  const n = (name || '').toLowerCase();
  if (n.endsWith('.3mf')) return '3mf';
  if (n.endsWith('.stl')) return 'stl';
  const b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  if (b[0] === 0x50 && b[1] === 0x4b) return '3mf';   // « PK » = zip
  return 'stl';
}

// ---------- archives ZIP ----------
// « PK\3\4 » : archive ZIP (un .3mf en est une aussi).
export function isZip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  return b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;
}

// Extrait les .stl / .3mf d'une archive ZIP (dossiers et ZIP imbriqués compris,
// fichiers cachés macOS ignorés). Renvoie null si l'archive est en fait un .3mf.
// → [{ name, path, data }]
export async function extractZip(buf, depth = 0) {
  const zip = await window.JSZip.loadAsync(buf);
  const names = Object.keys(zip.files).filter(n => !zip.files[n].dir && !/(^|\/)(__MACOSX\/|\._)/.test(n));
  if (names.some(n => /^3D\/[^/]+\.model$/i.test(n))) return null;
  const out = [];
  for (const path of names.sort((a, b) => a.localeCompare(b, 'fr', { numeric: true }))) {
    const name = path.split('/').pop();
    if (/\.(stl|3mf)$/i.test(name)) out.push({ name, path, data: await zip.files[path].async('arraybuffer') });
    else if (/\.zip$/i.test(name) && depth < 3) {
      const sub = await extractZip(await zip.files[path].async('arraybuffer'), depth + 1);
      if (sub) out.push(...sub.map(f => ({ ...f, path: path + '/' + f.path })));
      else out.push({ name: name.replace(/\.zip$/i, '.3mf'), path, data: await zip.files[path].async('arraybuffer') });
    }
  }
  return out;
}

// Texte de présentation d'une archive (README, description, lisez-moi…) ou ''.
export async function zipReadme(buf) {
  try {
    const zip = await window.JSZip.loadAsync(buf);
    const hit = Object.keys(zip.files)
      .filter(n => !zip.files[n].dir && !/(^|\/)(__MACOSX\/|\._)/.test(n) && /(^|\/)(readme|description|lisez[-_ ]?moi|info)[^/]*\.(txt|md|html?)$/i.test(n))
      .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0];
    return hit ? { text: await zip.files[hit].async('string'), html: /\.html?$/i.test(hit) } : null;
  } catch (e) { return null; }
}

// ---------- STL ----------
export function parseSTL(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + n * 50 === buf.byteLength) return parseBinary(dv, n);
  }
  // ASCII (ou binaire mal formé commençant par « solid »)
  const txt = new TextDecoder().decode(buf);
  if (/^\s*solid/.test(txt) && /facet/.test(txt)) return parseAscii(txt);
  if (buf.byteLength >= 84) return parseBinary(dv, Math.floor((buf.byteLength - 84) / 50));
  throw new Error('Fichier STL illisible');
}

function parseBinary(dv, n) {
  const out = new Float32Array(n * 9);
  for (let i = 0; i < n; i++) {
    const o = 84 + i * 50 + 12;
    for (let k = 0; k < 9; k++) out[i * 9 + k] = dv.getFloat32(o + k * 4, true);
  }
  return out;
}

function parseAscii(txt) {
  const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  const v = [];
  let m;
  while ((m = re.exec(txt))) v.push(+m[1], +m[2], +m[3]);
  return new Float32Array(v.slice(0, v.length - (v.length % 9)));
}

// ---------- 3MF ----------
// Gère : objets maillés, composants (objet = assemblage d'autres objets), fichiers
// d'objets séparés (extension « production » de Bambu/Prusa : 3D/Objects/*.model),
// transformations des composants et des éléments de « build ».
// Renvoie [{ name, tris }] : un élément par objet posé sur le plateau.
export async function parse3MF(buf) {
  const zip = await window.JSZip.loadAsync(buf);
  const files = Object.keys(zip.files);
  const rootPath = files.find(f => /^3D\/3dmodel\.model$/i.test(f))
    || files.find(f => /\.model$/i.test(f));
  if (!rootPath) throw new Error('3MF sans modèle 3D');
  const docs = {};                       // chemin → { objects: Map(id → obj), build }
  const parser = new DOMParser();

  async function load(path) {
    path = path.replace(/^\//, '');
    if (docs[path]) return docs[path];
    const f = zip.file(path) || zip.file(files.find(x => x.toLowerCase() === path.toLowerCase()) || '');
    if (!f) return (docs[path] = { objects: new Map(), build: [] });
    const xml = parser.parseFromString(await f.async('string'), 'application/xml');
    const doc = { objects: new Map(), build: [] };
    docs[path] = doc;
    for (const o of byTag(xml, 'object')) {
      const id = o.getAttribute('id');
      const obj = { name: o.getAttribute('name') || '', tris: null, comps: [] };
      const mesh = byTag(o, 'mesh')[0];
      if (mesh) {
        const vs = byTag(mesh, 'vertex');
        const pts = new Float32Array(vs.length * 3);
        vs.forEach((v, i) => {
          pts[i * 3] = +v.getAttribute('x'); pts[i * 3 + 1] = +v.getAttribute('y'); pts[i * 3 + 2] = +v.getAttribute('z');
        });
        const ts = byTag(mesh, 'triangle');
        const tris = new Float32Array(ts.length * 9);
        ts.forEach((t, i) => {
          ['v1', 'v2', 'v3'].forEach((a, k) => {
            const j = +t.getAttribute(a) * 3;
            tris[i * 9 + k * 3] = pts[j]; tris[i * 9 + k * 3 + 1] = pts[j + 1]; tris[i * 9 + k * 3 + 2] = pts[j + 2];
          });
        });
        obj.tris = tris;
      }
      for (const c of byTag(o, 'component')) {
        obj.comps.push({
          id: c.getAttribute('objectid'),
          path: attrNS(c, 'path') || path,
          m: parseMatrix(c.getAttribute('transform')),
        });
      }
      doc.objects.set(id, obj);
    }
    for (const it of byTag(xml, 'item')) {
      doc.build.push({ id: it.getAttribute('objectid'), path: attrNS(it, 'path') || path, m: parseMatrix(it.getAttribute('transform')) });
    }
    return doc;
  }

  async function flatten(path, id, m, depth = 0) {
    if (depth > 16) return [];
    const doc = await load(path);
    const obj = doc.objects.get(id);
    if (!obj) return [];
    const parts = [];
    if (obj.tris) parts.push(applyMatrix(obj.tris, m));
    for (const c of obj.comps) parts.push(...await flatten(c.path, c.id, mulMatrix(m, c.m), depth + 1));
    return parts;
  }

  const root = await load(rootPath);
  const items = root.build.length ? root.build : [...root.objects.keys()].map(id => ({ id, path: rootPath, m: null }));
  const out = [];
  for (const it of items) {
    const parts = await flatten(it.path, it.id, it.m || identity());
    const tris = concat(parts);
    if (tris.length) out.push({ name: (await load(it.path)).objects.get(it.id)?.name || ('Objet ' + it.id), tris });
  }
  if (!out.length) throw new Error('Aucun maillage dans ce 3MF');
  return out;
}

function byTag(node, tag) {
  // Les 3MF utilisent un espace de noms par défaut : getElementsByTagNameNS('*').
  return [...node.getElementsByTagNameNS('*', tag)];
}
function attrNS(el, local) {
  for (const a of el.attributes) if (a.localName === local) return a.value;
  return null;
}
// Matrice 3MF « m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32 » (vecteur ligne).
function parseMatrix(s) {
  if (!s) return identity();
  const a = s.trim().split(/\s+/).map(Number);
  return a.length === 12 ? a : identity();
}
function identity() { return [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; }
function mulMatrix(p, c) {
  // point' = (point · C) · P  → composition C puis P
  const r = new Array(12);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++)
    r[i * 3 + j] = c[i * 3] * p[j] + c[i * 3 + 1] * p[3 + j] + c[i * 3 + 2] * p[6 + j];
  for (let j = 0; j < 3; j++)
    r[9 + j] = c[9] * p[j] + c[10] * p[3 + j] + c[11] * p[6 + j] + p[9 + j];
  return r;
}
function applyMatrix(tris, m) {
  const o = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    o[i] = x * m[0] + y * m[3] + z * m[6] + m[9];
    o[i + 1] = x * m[1] + y * m[4] + z * m[7] + m[10];
    o[i + 2] = x * m[2] + y * m[5] + z * m[8] + m[11];
  }
  return o;
}
export function concat(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const o = new Float32Array(n);
  let k = 0;
  for (const p of parts) { o.set(p, k); k += p.length; }
  return o;
}

// ---------- chargement unifié ----------
// Renvoie { objects: [{ name, tris }] }.
export async function loadModel(name, buf) {
  if (detectFormat(name, buf) === '3mf') return { objects: await parse3MF(buf) };
  return { objects: [{ name: name || 'Modèle', tris: parseSTL(buf) }] };
}

// ---------- transformations ----------
export function bounds(tris) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = tris[i + k];
      if (v < mn[k]) mn[k] = v;
      if (v > mx[k]) mx[k] = v;
    }
  }
  return { min: mn, max: mx, size: [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]] };
}

// Rotation d'un point (degrés, ordre X puis Y puis Z), comme dans prepare().
export function rotateVec([x, y, z], rot) {
  const r = rot.map(d => d * Math.PI / 180);
  let t = y * Math.cos(r[0]) - z * Math.sin(r[0]); z = y * Math.sin(r[0]) + z * Math.cos(r[0]); y = t;   // X
  t = x * Math.cos(r[1]) + z * Math.sin(r[1]); z = -x * Math.sin(r[1]) + z * Math.cos(r[1]); x = t;      // Y
  t = x * Math.cos(r[2]) - y * Math.sin(r[2]); y = x * Math.sin(r[2]) + y * Math.cos(r[2]); x = t;       // Z
  return [x, y, z];
}

// Axe du modèle (0 X, 1 Y, 2 Z) qui se retrouve sur l'axe « axis » du plateau
// après rotation (rotations par multiples de 90°).
export function modelAxis(axis, rot) {
  let best = axis, bv = -1;
  for (let m = 0; m < 3; m++) {
    const v = Math.abs(rotateVec([m === 0 ? 1 : 0, m === 1 ? 1 : 0, m === 2 ? 1 : 0], rot)[axis]);
    if (v > bv) { bv = v; best = m; }
  }
  return best;
}

// rot = [rx, ry, rz] en degrés (multiples de 90 dans l'UI) ; scale en % :
// un nombre (uniforme) ou [sx, sy, sz] selon les axes du modèle (avant rotation).
// Résultat : centré en X/Y sur 0, posé sur Z = 0.
export function prepare(tris, { rot = [0, 0, 0], scale = 100 } = {}) {
  const s = (Array.isArray(scale) ? scale : [scale, scale, scale]).map(v => v / 100);
  const r = rot.map(d => d * Math.PI / 180);
  const [cx, sx] = [Math.cos(r[0]), Math.sin(r[0])];
  const [cy, sy] = [Math.cos(r[1]), Math.sin(r[1])];
  const [cz, sz] = [Math.cos(r[2]), Math.sin(r[2])];
  const o = new Float32Array(tris.length);
  for (let i = 0; i < tris.length; i += 3) {
    let x = tris[i] * s[0], y = tris[i + 1] * s[1], z = tris[i + 2] * s[2];
    let t = y * cx - z * sx; z = y * sx + z * cx; y = t;           // X
    t = x * cy + z * sy; z = -x * sy + z * cy; x = t;              // Y
    t = x * cz - y * sz; y = x * sz + y * cz; x = t;               // Z
    o[i] = x; o[i + 1] = y; o[i + 2] = z;
  }
  const b = bounds(o);
  const dx = (b.min[0] + b.max[0]) / 2, dy = (b.min[1] + b.max[1]) / 2, dz = b.min[2];
  for (let i = 0; i < o.length; i += 3) { o[i] -= dx; o[i + 1] -= dy; o[i + 2] -= dz; }
  return o;
}

// Rotation qui pose la plus grande face plane sur le plateau (« mise à plat »).
// Cherche, parmi les normales des triangles, celle qui cumule la plus grande
// surface, et renvoie la rotation (multiples de 90°) la plus proche qui l'oriente
// vers -Z. Suffisant pour les pièces mécaniques typiques.
export function bestFlatRotation(tris) {
  const acc = new Map();
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i + 3] - tris[i], ay = tris[i + 4] - tris[i + 1], az = tris[i + 5] - tris[i + 2];
    const bx = tris[i + 6] - tris[i], by = tris[i + 7] - tris[i + 1], bz = tris[i + 8] - tris[i + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (!len) continue;
    const ux = nx / len, uy = ny / len, uz = nz / len;
    let key = null;
    if (Math.abs(ux) > 0.98) key = ux > 0 ? '+x' : '-x';
    else if (Math.abs(uy) > 0.98) key = uy > 0 ? '+y' : '-y';
    else if (Math.abs(uz) > 0.98) key = uz > 0 ? '+z' : '-z';
    if (key) acc.set(key, (acc.get(key) || 0) + len / 2);
  }
  let best = '-z', area = -1;
  for (const [k, a] of acc) if (a > area) { area = a; best = k; }
  return { '-z': [0, 0, 0], '+z': [180, 0, 0], '+x': [0, 90, 0], '-x': [0, -90, 0], '+y': [-90, 0, 0], '-y': [90, 0, 0] }[best];
}

// Orientation au chargement : la plus grande face plate alignée au sol
// (bestFlatRotation), SAUF si l'orientation du fichier tient mieux au plateau.
// Vécu 2026-12-06 : zero-point-sprite préparé posé sur sa base (47 mm²) →
// bestFlatRotation le retournait sur une pointe (0 mm²) → spaghetti.
export function initialRotation(raw) {
  const flat = bestFlatRotation(raw);
  if (!flat.some(v => v)) return flat;
  const cFile = analyze(prepare(raw, { rot: [0, 0, 0] })).contact;
  const cFlat = analyze(prepare(raw, { rot: flat })).contact;
  return cFile >= cFlat * 0.8 && cFile >= MIN_CONTACT ? [0, 0, 0] : flat;
}

// En dessous (mm²), la pièce est « posée sur une pointe » : elle se décroche.
export const MIN_CONTACT = 25;

export function toBinarySTL(tris) {
  const n = tris.length / 9;
  const buf = new ArrayBuffer(84 + n * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, n, true);
  for (let i = 0; i < n; i++) {
    const o = 84 + i * 50;
    const t = i * 9;
    const ax = tris[t + 3] - tris[t], ay = tris[t + 4] - tris[t + 1], az = tris[t + 5] - tris[t + 2];
    const bx = tris[t + 6] - tris[t], by = tris[t + 7] - tris[t + 1], bz = tris[t + 8] - tris[t + 2];
    let nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const l = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / l, true); dv.setFloat32(o + 4, ny / l, true); dv.setFloat32(o + 8, nz / l, true);
    for (let k = 0; k < 9; k++) dv.setFloat32(o + 12 + k * 4, tris[t + k], true);
  }
  return buf;
}

// Rotation de deg degrés autour d'un axe du PLATEAU (0 X, 1 Y, 2 Z) appliquée
// après rot = [rx, ry, rz] (ordre X puis Y puis Z de prepare) ; renvoie les
// nouveaux angles. Sert aux flèches posées sur la pièce : « vers l'avant »
// reste vers l'avant quelle que soit l'orientation déjà donnée.
export function rotateWorld(rot, axis, deg) {
  if (axis === 2) return [rot[0], rot[1], (rot[2] || 0) + deg];
  const R = a => { const r = a * Math.PI / 180; return [Math.cos(r), Math.sin(r)]; };
  const mul = (A, B) => A.map((row, i) => B[0].map((_, j) => row.reduce((s, _, k) => s + A[i][k] * B[k][j], 0)));
  const Rx = a => { const [c, s] = R(a); return [[1, 0, 0], [0, c, -s], [0, s, c]]; };
  const Ry = a => { const [c, s] = R(a); return [[c, 0, s], [0, 1, 0], [-s, 0, c]]; };
  const Rz = a => { const [c, s] = R(a); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; };
  const M = mul(axis === 0 ? Rx(deg) : Ry(deg), mul(Rz(rot[2] || 0), mul(Ry(rot[1] || 0), Rx(rot[0] || 0))));
  const d = r => r * 180 / Math.PI;
  const snap = v => { const n = Math.round(v); return Math.abs(v - n) < 1e-6 ? n + 0 : v; };
  const sb = Math.max(-1, Math.min(1, -M[2][0]));
  let a, b = Math.asin(sb), c;
  if (Math.abs(Math.cos(b)) > 1e-6) { a = Math.atan2(M[2][1], M[2][2]); c = Math.atan2(M[1][0], M[0][0]); }
  else { c = 0; a = Math.atan2(-M[1][2], M[1][1]); }
  return [snap(d(a)), snap(d(b)), snap(d(c))];
}

// Rotation (après rot) qui pose sur le plateau la face de normale n = {x, y, z}
// (repère plateau) : Z pour amener n dans le plan XZ, Y pour la pointer vers le
// bas, puis Z inverse (l'orientation sur le plateau est gardée).
export function rotFaceDown(rot, n) {
  const phi = -Math.atan2(n.y, n.x) * 180 / Math.PI;
  const alpha = Math.atan2(Math.hypot(n.x, n.y), n.z) * 180 / Math.PI;
  let r = rotateWorld(rot, 2, phi);
  r = rotateWorld(r, 1, 180 - alpha);
  return rotateWorld(r, 2, -phi);
}

// Analyse d'une pièce posée (sortie de prepare) : surface en surplomb à
// soutenir (> 50° de la verticale, comme support_angle), surface d'appui sur le
// plateau, hauteur, surface totale (mm², mm).
export function analyze(t) {
  const lim = Math.sin(50 * Math.PI / 180);
  let overhang = 0, contact = 0, total = 0, h = 0;
  for (let i = 2; i < t.length; i += 3) if (t[i] > h) h = t[i];
  for (let i = 0; i < t.length; i += 9) {
    const ax = t[i + 3] - t[i], ay = t[i + 4] - t[i + 1], az = t[i + 5] - t[i + 2];
    const bx = t[i + 6] - t[i], by = t[i + 7] - t[i + 1], bz = t[i + 8] - t[i + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (!len) continue;
    const a = len / 2, down = -nz / len;
    total += a;
    const zmin = Math.min(t[i + 2], t[i + 5], t[i + 8]), zmax = Math.max(t[i + 2], t[i + 5], t[i + 8]);
    if (down > 0.99 && zmax < 0.3) contact += a;
    else if (down > lim && zmin > 0.3) overhang += a;
  }
  return { overhang, contact, height: h, total };
}

// Orientation automatique (comme « Auto-orienter » de PrusaSlicer / Bambu) :
// essaie les grandes faces planes et les 6 axes posés sur le plateau ; score =
// surplombs d'abord, puis hauteur, puis surface d'appui. Renvoie les candidats
// triés [{ rot, score, a: analyze }], le meilleur en tête.
export function autoOrient(raw, { max = 18 } = {}) {
  // regroupe les normales (≈ 5°) en cumulant la surface
  const groups = [];
  for (let i = 0; i < raw.length; i += 9) {
    const ax = raw[i + 3] - raw[i], ay = raw[i + 4] - raw[i + 1], az = raw[i + 5] - raw[i + 2];
    const bx = raw[i + 6] - raw[i], by = raw[i + 7] - raw[i + 1], bz = raw[i + 8] - raw[i + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz);
    if (!len) continue;
    const x = nx / len, y = ny / len, z = nz / len;
    let g = groups.find(q => q.x * x + q.y * y + q.z * z > 0.996);
    if (!g) { if (groups.length > 400) continue; g = { x, y, z, a: 0 }; groups.push(g); }
    g.a += len / 2;
  }
  groups.sort((p, q) => q.a - p.a);
  const cands = groups.slice(0, max - 6).map(g => ({ x: g.x, y: g.y, z: g.z }));
  for (const n of [[0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]])
    if (!cands.some(c => c.x * n[0] + c.y * n[1] + c.z * n[2] > 0.996)) cands.push({ x: n[0], y: n[1], z: n[2] });
  const out = [];
  for (const n of cands) {
    const rot = rotFaceDown([0, 0, 0], n);
    const a = analyze(prepare(raw, { rot }));
    const S = Math.max(1, a.total), L = Math.sqrt(S);
    // posée sur une pointe = pire que des surplombs : forte pénalité
    const point = a.height > 5 && a.contact < MIN_CONTACT ? 40 : 0;
    const score = a.overhang / S * 100 + a.height / L * 4 - Math.min(a.contact / S, 0.3) * 30 + point;
    out.push({ rot, score, a });
  }
  out.sort((p, q) => p.score - q.score);
  // écarte les doublons (même pose à une rotation sur le plateau près)
  return out.filter((c, i) => !out.slice(0, i).some(d => Math.abs(d.a.height - c.a.height) < 0.05 && Math.abs(d.a.overhang - c.a.overhang) < 1));
}
