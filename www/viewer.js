// Aperçu 3D (three.js) : pièce sur un plateau 220×220 quadrillé, rotation au doigt.
import * as THREE from 'three';
import { OrbitControls } from './vendor/three/OrbitControls.js';

// couleurs de pièce (converties en linéaire par THREE.Color, comme le reste)
const ORANGE = new THREE.Color(0xf59e0b), RED = new THREE.Color(0xef4444);

export class Viewer {
  constructor(container, bed = 220) {
    this.el = container;
    this.bed = bed;
    const w = container.clientWidth || 320, h = container.clientHeight || 320;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.setSize(w, h);
    container.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    // Repère imprimante : Z vers le haut.
    this.camera = new THREE.PerspectiveCamera(40, w / h, 1, 5000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(bed * 0.9, -bed * 1.1, bed * 0.8);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.6));
    const d = new THREE.DirectionalLight(0xffffff, 1.6);
    d.position.set(150, -200, 300);
    this.scene.add(d);
    this._bed();
    this.mesh = null;
    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(container);
    this._loop = () => {
      if (this._dead) return;
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(this._loop);
    };
    this._loop();
  }

  _bed() {
    const b = this.bed;
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(b, b),
      new THREE.MeshBasicMaterial({ color: 0x1b2433, transparent: true, opacity: 0.9 })
    );
    this.scene.add(plate);
    const grid = new THREE.GridHelper(b, b / 10, 0x3b4a63, 0x2a3547);
    grid.rotation.x = Math.PI / 2;
    grid.position.z = 0.05;
    this.scene.add(grid);
    const edge = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(b, b, 250)),
      new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.25 })
    );
    edge.position.z = 125;
    this.scene.add(edge);
  }

  // tris : Float32Array déjà centré/posé (cf. mesh.prepare)
  show(tris, tooBig = false) {
    this.hideLayers();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(tris, 3));
    g.computeVertexNormals();
    const over = this.overhang !== false && !tooBig;
    if (over) g.setAttribute('color', new THREE.BufferAttribute(this._overhangColors(tris), 3));
    this.mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({
      color: over ? 0xffffff : tooBig ? 0xef4444 : 0xf59e0b, vertexColors: over, roughness: 0.55, metalness: 0.05,
    }));
    this.scene.add(this.mesh);
    g.computeBoundingBox();
    if (this._gz) this._buildGizmo(g.boundingBox);
    g.computeBoundingSphere();
    // Après un geste sur les flèches : garder le point de vue.
    if (this._keep) { this._keep = false; return; }
    // cadrage : la pièce, et ses flèches si affichées
    const r = Math.max(30, g.boundingSphere.radius, this._gz && this._gz.on ? this._gz.extent * 0.85 : 0);
    const c = g.boundingSphere.center;
    this.controls.target.set(c.x, c.y, c.z);
    const dist = r * 3.2;
    this.camera.position.set(c.x + dist * 0.6, c.y - dist * 0.75, c.z + dist * 0.55);
    this.controls.update();
  }

  // ---------- flèches de rotation posées sur la pièce ----------
  // onRotate(axe 0/1/2, degrés) : touche d'une flèche (rouge X / vert Y ±90°,
  // bleu Z ±15°) ; anneau bleu glissé = rotation libre sur le plateau (pas 5°).
  enableGizmo(onRotate) {
    this._gz = { on: true, onRotate, group: null, hits: [] };
    this._ray = new THREE.Raycaster();
    const el = this.renderer.domElement;
    const ndc = e => {
      const r = el.getBoundingClientRect();
      return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    };
    const pick = e => {
      if (!this._gz.on || !this._gz.group || this._layers) return null;
      this._ray.setFromCamera(ndc(e), this.camera);
      // les pointes passent avant l'anneau (elles le chevauchent)
      const hs = this._ray.intersectObjects(this._gz.hits, false);
      const h = hs.find(x => !x.object.userData.ring) || hs[0];
      if (!h) return null;
      // l'anneau caché derrière la pièce ne compte pas (ni en mode « face »)
      if (h.object.userData.ring) {
        if (this._faceCb) return null;
        const m = this.mesh && this._ray.intersectObject(this.mesh, false)[0];
        if (m && m.distance < h.distance) return null;
      }
      return h.object.userData;
    };
    const ringAngle = e => {
      this._ray.setFromCamera(ndc(e), this.camera);
      const g = this._gz, p = new THREE.Vector3();
      if (!this._ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), -g.ringZ), p)) return null;
      return Math.atan2(p.y - g.c.y, p.x - g.c.x) * 180 / Math.PI;
    };
    let down = null;
    // Capture sur le conteneur : passe AVANT OrbitControls (écouteur du canvas).
    this.el.addEventListener('pointerdown', e => {
      const u = pick(e);
      down = { x: e.clientX, y: e.clientY, u, id: e.pointerId };
      if (u && u.ring) {
        const a0 = ringAngle(e);
        if (a0 == null) return;
        down.drag = { a0, d: 0 };
        this.controls.enabled = false;
        el.setPointerCapture?.(e.pointerId);
        e.stopPropagation();
      }
    }, true);
    this.el.addEventListener('pointermove', e => {
      if (!down || !down.drag || e.pointerId !== down.id) return;
      const a = ringAngle(e);
      if (a == null) return;
      let d = a - down.drag.a0;
      d = ((d % 360) + 540) % 360 - 180;
      d = Math.round(d / 5) * 5;
      down.drag.d = d;
      const r = d * Math.PI / 180;
      // aperçu : la pièce et la flèche pivotent autour du centre
      this.mesh.position.set(this._gz.c.x - (this._gz.c.x * Math.cos(r) - this._gz.c.y * Math.sin(r)),
        this._gz.c.y - (this._gz.c.x * Math.sin(r) + this._gz.c.y * Math.cos(r)), 0);
      this.mesh.rotation.z = r;
      this._gz.zArrows.rotation.z = r;
      this._tip(`${d > 0 ? '↺' : d < 0 ? '↻' : ''} ${Math.abs(d)}°`);
      e.stopPropagation();
    }, true);
    const up = e => {
      if (!down || e.pointerId !== down.id) return;
      const dn = down; down = null;
      if (dn.drag) {
        this.controls.enabled = true;
        this._tip('');
        e.stopPropagation();
        if (dn.drag.d) { this._keep = true; this._gz.onRotate(2, dn.drag.d); }
        else { this.mesh.rotation.z = 0; this.mesh.position.set(0, 0, 0); this._gz.zArrows.rotation.z = 0; }
        return;
      }
      // touche courte sur une flèche
      if (Math.hypot(e.clientX - dn.x, e.clientY - dn.y) > 8) return;
      const u = pick(e);
      // mode « poser sur une face » : la face touchée part sur le plateau
      if (this._faceCb && !(u && u.axis != null) && this.mesh && !this._layers) {
        this._ray.setFromCamera(ndc(e), this.camera);
        const h = this._ray.intersectObject(this.mesh, false)[0];
        if (h && h.face) { this._keep = true; const cb = this._faceCb; this._faceCb = null; cb(h.face.normal.clone()); }
        return;
      }
      if (u && u.axis != null && dn.u && dn.u.axis === u.axis && dn.u.sign === u.sign && !u.ring) {
        this._keep = true;
        this._gz.onRotate(u.axis, u.sign * (u.axis === 2 ? 15 : 90));
      }
    };
    this.el.addEventListener('pointerup', up, true);
    this.el.addEventListener('pointercancel', e => { if (down && down.drag) { this.controls.enabled = true; this._tip(''); } down = null; }, true);
    if (this.mesh) { this.mesh.geometry.computeBoundingBox(); this._buildGizmo(this.mesh.geometry.boundingBox); }
  }

  // Prochaine touche sur la pièce → cb(normale de la face touchée) ; null = annuler.
  pickFace(cb) { this._faceCb = cb; }

  setGizmo(on) {
    if (!this._gz) return;
    this._gz.on = on;
    if (this._gz.group) this._gz.group.visible = on;
  }

  _tip(t) {
    if (!this._tipEl) {
      this._tipEl = document.createElement('div');
      this._tipEl.className = 'viewer-tip';
      this.el.appendChild(this._tipEl);
    }
    this._tipEl.textContent = t;
    this._tipEl.hidden = !t;
  }

  _buildGizmo(bb) {
    const g = this._gz;
    if (g.group) {
      this.scene.remove(g.group);
      g.group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    }
    const c = new THREE.Vector3(); bb.getCenter(c);
    const sz = new THREE.Vector3(); bb.getSize(sz);
    g.c = c;
    const grp = new THREE.Group();
    g.group = grp; g.hits = [];
    const R0 = Math.max(18, Math.hypot(sz.x, sz.y) / 2 + 8);
    const t = Math.max(0.9, R0 * 0.025);      // épaisseur du trait
    const head = Math.max(6, R0 * 0.16);       // longueur de la pointe
    const mat = col => new THREE.MeshBasicMaterial({ color: col, depthTest: false, transparent: true, opacity: 0.95 });
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    // arc de centre o, base (u, v) avec u×v = axe : θ croissant = rotation +
    const arc = (axis, o, u, v, R, a0, a1, col, { ring = false, heads = [[a1, 1], [a0, -1]] } = {}) => {
      const sub = new THREE.Group();
      const P = th => { const r = th * Math.PI / 180; return o.clone().addScaledVector(u, R * Math.cos(r)).addScaledVector(v, R * Math.sin(r)); };
      const T = th => { const r = th * Math.PI / 180; return u.clone().multiplyScalar(-Math.sin(r)).addScaledVector(v, Math.cos(r)).normalize(); };
      const pts = [];
      for (let i = 0; i < (ring ? 48 : 49); i++) pts.push(P(a0 + (a1 - a0) * i / 48));
      const curve = new THREE.CatmullRomCurve3(pts, ring);
      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 96, t, 8, ring), mat(col));
      tube.renderOrder = 10;
      sub.add(tube);
      if (ring) {
        const hit = new THREE.Mesh(new THREE.TubeGeometry(curve, 64, t * 5, 6, true), hitMat);
        hit.userData = { axis, ring: true };
        sub.add(hit); g.hits.push(hit);
      }
      for (const [th, sign] of heads) {
        const dir = T(th).multiplyScalar(sign);
        const base = P(th);
        const cone = new THREE.Mesh(new THREE.ConeGeometry(head * 0.45, head, 16), mat(col));
        cone.position.copy(base).addScaledVector(dir, head / 2);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        cone.renderOrder = 11;
        sub.add(cone);
        // zone de touche large (doigt)
        const hit = new THREE.Mesh(new THREE.SphereGeometry(head * 0.9, 10, 8), hitMat);
        hit.position.copy(cone.position);
        hit.userData = { axis, sign };
        sub.add(hit); g.hits.push(hit);
      }
      grp.add(sub);
      return sub;
    };
    const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
    // Bleu : anneau au sol autour de la pièce (pivot sur le plateau), pointes devant.
    g.ringZ = Math.max(0.6, t);
    g.zArrows = new THREE.Group();
    const zArc = arc(2, new THREE.Vector3(0, 0, g.ringZ), X, Y, R0, -180, 180, 0x3b82f6, { ring: true, heads: [[-60, 1], [-120, -1]] });
    grp.remove(zArc); g.zArrows.add(zArc); grp.add(g.zArrows);
    g.zArrows.position.set(c.x, c.y, 0);
    // Rouge (axe X) : arc vertical sur le côté droit ; vert (axe Y) : arc devant.
    const h = Math.max(sz.z, 10);
    const Rx = Math.max(14, Math.hypot(sz.y, h) / 2 + 6);
    arc(0, new THREE.Vector3(c.x + sz.x / 2 + 4, c.y, h / 2), Y, Z, Rx, 30, 150, 0xef4444);
    const Ry = Math.max(14, Math.hypot(sz.x, h) / 2 + 6);
    arc(1, new THREE.Vector3(c.x, c.y - sz.y / 2 - 4, h / 2), Z, X, Ry, -60, 60, 0x22c55e);
    g.extent = Math.max(R0, sz.x / 2 + 4 + Rx, sz.y / 2 + 4 + Ry, h) + head;
    grp.visible = g.on;
    this.scene.add(grp);
  }

  // Surplombs (comme Cura) : faces tournées vers le bas à plus de 50° de la
  // verticale (support_angle du tranchage) et pas posées sur le plateau → rouge.
  // this.overhangArea = surface concernée en mm².
  _overhangColors(t) {
    const col = new Float32Array(t.length);
    const lim = Math.sin(50 * Math.PI / 180);
    let area = 0;
    for (let i = 0; i < t.length; i += 9) {
      const ax = t[i + 3] - t[i], ay = t[i + 4] - t[i + 1], az = t[i + 5] - t[i + 2];
      const bx = t[i + 6] - t[i], by = t[i + 7] - t[i + 1], bz = t[i + 8] - t[i + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const len = Math.hypot(nx, ny, nz);
      const zmin = Math.min(t[i + 2], t[i + 5], t[i + 8]);
      const bad = len > 0 && -nz / len > lim && zmin > 0.3;
      if (bad) area += len / 2;
      const c = bad ? RED : ORANGE;
      for (let k = 0; k < 9; k += 3) { col[i + k] = c.r; col[i + k + 1] = c.g; col[i + k + 2] = c.b; }
    }
    this.overhangArea = area;
    return col;
  }

  // ---------- aperçu des couches du G-code ----------
  showLayers(d) {
    this.hideLayers();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(d.pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(d.col, 3));
    this._layers = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
    this._layersData = d;
    this.scene.add(this._layers);
    if (this.mesh) this.mesh.visible = false;
    if (this._gz && this._gz.group) this._gz.group.visible = false;
    this.setLayer(d.layerEnd.length - 1);
  }
  setLayer(k) {
    if (!this._layers) return;
    const d = this._layersData;
    this._layers.geometry.setDrawRange(0, d.layerEnd[Math.max(0, Math.min(k, d.layerEnd.length - 1))] || 0);
  }
  // Avancement réel : tout le G-code en fantôme, la partie déjà imprimée en
  // couleurs, point rouge = position de la buse.
  showLive(d) {
    this.showLayers(d);
    const gg = new THREE.BufferGeometry();
    gg.setAttribute('position', this._layers.geometry.getAttribute('position'));
    this._ghost = new THREE.LineSegments(gg, new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.12 }));
    this.scene.add(this._ghost);
    this._nozzle = new THREE.Mesh(new THREE.SphereGeometry(2.2, 12, 8), new THREE.MeshBasicMaterial({ color: 0xef4444 }));
    this.scene.add(this._nozzle);
    this.setDrawCount(0);
  }
  setDrawCount(nv) {
    if (!this._layers) return;
    const p = this._layersData.pos;
    nv = Math.max(0, Math.min(nv, p.length / 3));
    this._layers.geometry.setDrawRange(0, nv);
    if (this._nozzle) {
      this._nozzle.visible = nv > 0;
      if (nv > 0) this._nozzle.position.set(p[nv * 3 - 3], p[nv * 3 - 2], p[nv * 3 - 1]);
    }
  }
  hideLayers() {
    if (this._ghost) { this.scene.remove(this._ghost); this._ghost.material.dispose(); this._ghost = null; }
    if (this._nozzle) { this.scene.remove(this._nozzle); this._nozzle.geometry.dispose(); this._nozzle.material.dispose(); this._nozzle = null; }
    if (!this._layers) return;
    this.scene.remove(this._layers);
    this._layers.geometry.dispose(); this._layers.material.dispose();
    this._layers = null; this._layersData = null;
    if (this.mesh) this.mesh.visible = true;
    if (this._gz && this._gz.group) this._gz.group.visible = this._gz.on;
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  dispose() {
    this._dead = true;
    this._ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.el.innerHTML = '';
  }
}
