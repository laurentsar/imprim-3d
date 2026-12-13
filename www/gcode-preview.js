// Aperçu couche par couche du G-code (comme l'onglet Aperçu de Cura / PrusaSlicer) :
// extrait les traits extrudés, couche par couche, colorés selon ;TYPE: (Cura).
// Repère : origine au centre du plateau (comme la pièce dans l'aperçu 3D).
const COLORS = {
  'WALL-OUTER': [0.98, 0.45, 0.09], 'WALL-INNER': [0.92, 0.70, 0.03], SKIN: [0.23, 0.51, 0.96],
  FILL: [0.13, 0.77, 0.37], SUPPORT: [0.85, 0.27, 0.94], 'SUPPORT-INTERFACE': [0.85, 0.27, 0.94],
  SKIRT: [0.58, 0.64, 0.72], BRIM: [0.58, 0.64, 0.72], 'PRIME-TOWER': [0.58, 0.64, 0.72],
};
export const LEGEND = [['Paroi extérieure', '#f97316'], ['Paroi intérieure', '#eab308'], ['Dessus / dessous', '#3b82f6'],
  ['Remplissage', '#22c55e'], ['Supports', '#d946ef'], ['Jupe / bordure', '#94a3b8']];

export function parseGcode(text, bed = 220) {
  const off = bed / 2;
  let pos = new Float32Array(1 << 18), col = new Float32Array(1 << 18), n = 0;
  const grow = () => {
    const p = new Float32Array(pos.length * 2); p.set(pos); pos = p;
    const c = new Float32Array(col.length * 2); c.set(col); col = c;
  };
  const layerEnd = [];   // nombre de sommets à la fin de chaque couche
  // Octet de fin de ligne de chaque trait : relie la position d'OctoPrint dans le
  // fichier (progress.filepos) au dernier trait réellement imprimé.
  let segByte = new Uint32Array(1 << 17), ns = 0, bytes = 0;
  const nonAscii = /[^\x00-\x7f]/, enc = new TextEncoder();
  const layerZ = [];
  let x = 0, y = 0, z = 0, zE = 0, e = 0, absXYZ = true, absE = true, color = [1, 1, 1], layer = -1;
  let i = 0;
  const L = text.length;
  while (i < L) {
    let j = text.indexOf('\n', i); if (j < 0) j = L;
    const line = text.slice(i, j); i = j + 1;
    bytes += (nonAscii.test(line) ? enc.encode(line).length : line.length) + 1;
    const c0 = line.charCodeAt(0);
    if (c0 === 59) {   // ;
      if (line.startsWith(';LAYER:')) {
        if (layer >= 0) { layerEnd.push(n / 3); layerZ.push(zE); }
        layer = +line.slice(7);
      } else if (line.startsWith(';TYPE:')) color = COLORS[line.slice(6).trim()] || [0.9, 0.9, 0.9];
      continue;
    }
    if (c0 !== 71 && c0 !== 77) continue;   // G / M
    const k = line.indexOf(';');
    const w = (k >= 0 ? line.slice(0, k) : line).trim().split(/\s+/);
    const cmd = w[0];
    if (cmd === 'G90') { absXYZ = true; absE = true; continue; }
    if (cmd === 'G91') { absXYZ = false; absE = false; continue; }
    if (cmd === 'M82') { absE = true; continue; }
    if (cmd === 'M83') { absE = false; continue; }
    if (cmd === 'G92') { for (const p of w.slice(1)) if (p[0] === 'E') e = +p.slice(1); continue; }
    if (cmd !== 'G0' && cmd !== 'G1') continue;
    let nx = x, ny = y, nz = z, de = 0;
    for (const p of w.slice(1)) {
      const v = +p.slice(1);
      switch (p[0]) {
        case 'X': nx = absXYZ ? v : x + v; break;
        case 'Y': ny = absXYZ ? v : y + v; break;
        case 'Z': nz = absXYZ ? v : z + v; break;
        case 'E': if (absE) { de = v - e; e = v; } else { de = v; e += v; } break;
      }
    }
    if (layer >= 0 && de > 0 && (nx !== x || ny !== y)) {
      if (n + 6 > pos.length) grow();
      pos[n] = x - off; pos[n + 1] = y - off; pos[n + 2] = nz;
      pos[n + 3] = nx - off; pos[n + 4] = ny - off; pos[n + 5] = nz;
      col[n] = col[n + 3] = color[0]; col[n + 1] = col[n + 4] = color[1]; col[n + 2] = col[n + 5] = color[2];
      n += 6; zE = nz;
      if (ns >= segByte.length) { const b = new Uint32Array(segByte.length * 2); b.set(segByte); segByte = b; }
      segByte[ns++] = bytes;
    }
    x = nx; y = ny; z = nz;
  }
  if (layer >= 0) { layerEnd.push(n / 3); layerZ.push(zE); }
  return { pos: pos.slice(0, n), col: col.slice(0, n), layerEnd, layerZ, segByte: segByte.slice(0, ns) };
}

// Nombre de sommets imprimés quand OctoPrint a lu `filepos` octets du fichier.
export function vertsAt(d, filepos) {
  const a = d.segByte;
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= filepos) lo = m + 1; else hi = m; }
  return lo * 2;
}
