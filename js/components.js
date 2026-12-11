// =====================================================================
// components.js  —  the A-Frame 3D components (Entity-Component-System)
// ---------------------------------------------------------------------
// A-Frame uses ECS: an <a-entity> is an empty object, and COMPONENTS give
// it looks and behaviour. We register our own components with
// AFRAME.registerComponent(). The AI never draws anything itself: the
// SceneBridge just changes component DATA (e.g. status: 'danger'), and
// each component's update() redraws itself. That is the "ECS bridge".
//
//   container-stack  procedural container stack, clickable, shows status
//   quay-crane       ship-to-shore crane with a status light
//   agv              Automated Guided Vehicle that follows an A* path
//   sprinkler        fire-suppression water particles
//   hazard-zone      pulsing red isolation volume around a hazard block
//   lane-overlay     red/white stripes on a revoked (closed) lane
//   canvas-label     floating text label (works offline, no font files)
//   xai-board        the floating 3D Explainable-AI trace board
// =====================================================================
/* global AFRAME */
import * as Yard from './YardLayout.js';

const THREE = AFRAME.THREE;

// geometry shared by every container (saves memory)
const BOX = new THREE.BoxGeometry(2.6, 1.15, 1.3);
const BOX_EDGES = new THREE.EdgesGeometry(BOX);
const EDGE_MATERIAL = new THREE.LineBasicMaterial({ color: '#151515' });
const LEVEL_HEIGHT = 1.2;

/** Make a texture from a canvas we draw on (sRGB so colours look right). */
function canvasTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

// ---------------------------------------------------------------------
// canvas-label: text on a sprite that always faces the camera
// ---------------------------------------------------------------------
AFRAME.registerComponent('canvas-label', {
  schema: {
    text: { default: '' },
    color: { default: '#ffffff' },
    background: { default: 'rgba(10,20,30,0.75)' },
    height: { default: 0.9 }
  },
  init() {
    this.sprite = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false }));
    this.sprite.renderOrder = 10;
    this.el.setObject3D('label', this.sprite);
  },
  update() {
    const { text, color, background, height } = this.data;
    this.sprite.visible = !!text;
    if (!text) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const font = 'bold 44px "Segoe UI", Arial, sans-serif';
    ctx.font = font;
    canvas.width = Math.ceil(ctx.measureText(text).width) + 36;
    canvas.height = 68;
    ctx.font = font;                                   // resizing a canvas resets its state
    ctx.fillStyle = background;
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, 14);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 18, canvas.height / 2 + 2);
    this.sprite.material.map?.dispose();
    this.sprite.material.map = canvasTexture(canvas);
    this.sprite.material.needsUpdate = true;
    this.sprite.scale.set(height * canvas.width / canvas.height, height, 1);
  },
  remove() {
    this.sprite.material.map?.dispose();
    this.el.removeObject3D('label');
  }
});

// ---------------------------------------------------------------------
// container-stack: 1–3 containers on one yard cell
// ---------------------------------------------------------------------
const STATUS_GLOW = {
  normal: { color: '#000000', intensity: 0 },
  warning: { color: '#ffb000', intensity: 0.5 },
  danger: { color: '#ff1a1a', intensity: 0.8 },
  isolated: { color: '#ff1a1a', intensity: 0.8 }
};
const placardCache = {};
function hazardPlacard(hazClass) {
  if (placardCache[hazClass]) return placardCache[hazClass];
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  ctx.translate(64, 64);
  ctx.rotate(Math.PI / 4);
  ctx.fillStyle = hazClass.startsWith('6') ? '#ffffff' : hazClass === '8' ? '#ffffff' : hazClass === '5.1' ? '#ffd400' : '#e8221a';
  ctx.fillRect(-42, -42, 84, 84);
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 5;
  ctx.strokeRect(-38, -38, 76, 76);
  ctx.rotate(-Math.PI / 4);
  ctx.fillStyle = '#000';
  ctx.font = 'bold 34px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(hazClass, 0, 4);
  return (placardCache[hazClass] = canvasTexture(c));
}

AFRAME.registerComponent('container-stack', {
  schema: {
    cid: { default: '' },
    cargo: { default: 'general' },       // general | reefer | hazmat
    hazClass: { default: '' },
    levels: { type: 'int', default: 1 },
    colour: { default: '#2e5c8a' },
    status: { default: 'normal' },       // normal | warning | danger | isolated  (set by the AI)
    tag: { default: '' },                // short text shown above the stack (set by the AI)
    selected: { default: false }
  },
  init() {
    const d = this.data;
    const baseColour = d.cargo === 'reefer' ? '#eef2f4' : d.cargo === 'hazmat' ? '#e8731a' : d.colour;
    this.material = new THREE.MeshStandardMaterial({ color: baseColour, roughness: 0.75, metalness: 0.15 });
    const group = new THREE.Group();
    for (let i = 0; i < d.levels; i++) {
      const mesh = new THREE.Mesh(BOX, this.material);
      mesh.position.y = 0.6 + i * LEVEL_HEIGHT;
      const edges = new THREE.LineSegments(BOX_EDGES, EDGE_MATERIAL);
      edges.position.copy(mesh.position);
      group.add(mesh, edges);
    }
    const top = 0.6 + (d.levels - 1) * LEVEL_HEIGHT;
    if (d.cargo === 'hazmat') {             // IMDG diamond placard on the front face
      const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9),
        new THREE.MeshBasicMaterial({ map: hazardPlacard(d.hazClass), transparent: true }));
      plate.position.set(0, top, 0.66);
      group.add(plate);
    }
    if (d.cargo === 'reefer') {             // refrigeration unit on the end wall
      const unit = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.9, 1.0), new THREE.MeshStandardMaterial({ color: '#3d4a52' }));
      unit.position.set(1.33, top, 0);
      group.add(unit);
    }
    // yellow outline shown when the user selects this stack
    const h = d.levels * LEVEL_HEIGHT;
    this.outline = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(2.9, h + 0.2, 1.6)),
      new THREE.LineBasicMaterial({ color: '#ffee00' }));
    this.outline.position.y = h / 2;
    this.outline.visible = false;
    group.add(this.outline);
    this.el.setObject3D('mesh', group);

    this.labelEl = document.createElement('a-entity');
    this.labelEl.setAttribute('position', `0 ${h + 1.1} 0`);
    this.el.appendChild(this.labelEl);
  },
  update(old) {
    const d = this.data;
    if (d.status !== old.status) {
      const glow = STATUS_GLOW[d.status] || STATUS_GLOW.normal;
      this.material.emissive.set(glow.color);
      this.material.emissiveIntensity = glow.intensity;
    }
    if (d.tag !== old.tag) {
      const bg = d.status === 'danger' || d.status === 'isolated' ? 'rgba(170,0,0,0.85)' : 'rgba(150,95,0,0.85)';
      this.labelEl.setAttribute('canvas-label', { text: d.tag, background: bg, height: 0.8 });
    }
    this.outline.visible = d.selected;
  },
  tick(time) {
    const s = this.data.status;
    if (s === 'danger' || s === 'isolated') this.material.emissiveIntensity = 0.45 + 0.45 * Math.sin(time / 120);
    else if (s === 'warning') this.material.emissiveIntensity = 0.3 + 0.25 * Math.sin(time / 300);
  }
});

// ---------------------------------------------------------------------
// quay-crane: ship-to-shore gantry crane with a status beacon
// ---------------------------------------------------------------------
AFRAME.registerComponent('quay-crane', {
  schema: {
    qid: { default: 'QC' },
    status: { default: 'ok' },       // ok | risk | down   (set by the AI)
    label: { default: '' },
    selected: { default: false }
  },
  init() {
    const steel = new THREE.MeshStandardMaterial({ color: '#2b6cb0', roughness: 0.5, metalness: 0.4 });
    const white = new THREE.MeshStandardMaterial({ color: '#e9eef2', roughness: 0.6 });
    const g = new THREE.Group();
    const box = (w, h, d, x, y, z, m = steel) => { const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m); b.position.set(x, y, z); g.add(b); return b; };
    for (const x of [-2.6, 2.6]) for (const z of [-1.5, 2.6]) box(0.5, 16, 0.5, x, 8, z);   // legs
    box(5.8, 0.6, 0.6, 0, 3, -1.5); box(5.8, 0.6, 0.6, 0, 3, 2.6);                           // sill beams
    box(5.8, 1, 4.8, 0, 16, 0.55);                                                            // portal
    box(1.2, 1, 22, 0, 17, -6.5, white);                                                       // boom over the ship
    box(2.2, 2, 3, 0, 18.2, 2.5, white);                                                       // machinery house
    this.trolley = box(1.6, 0.8, 1.6, 0, 16.2, -8, steel);
    this.lightMat = new THREE.MeshStandardMaterial({ color: '#22c55e', emissive: '#22c55e', emissiveIntensity: 1 });
    const light = new THREE.Mesh(new THREE.SphereGeometry(0.7, 16, 12), this.lightMat);
    light.position.set(0, 19.8, 2.5);
    g.add(light);
    this.outline = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(6.4, 21, 5.6)), new THREE.LineBasicMaterial({ color: '#ffee00' }));
    this.outline.position.set(0, 10.5, 0.55);
    g.add(this.outline);
    this.el.setObject3D('mesh', g);
    this.labelEl = document.createElement('a-entity');
    this.labelEl.setAttribute('position', '0 22 2.5');
    this.el.appendChild(this.labelEl);
  },
  update() {
    const colour = { ok: '#22c55e', risk: '#f59e0b', down: '#ef4444' }[this.data.status] || '#22c55e';
    this.lightMat.color.set(colour);
    this.lightMat.emissive.set(colour);
    this.labelEl.setAttribute('canvas-label', { text: this.data.label || this.data.qid, height: 1.3, color: colour });
    this.outline.visible = this.data.selected;
  },
  tick(time) {
    // trolley moves back and forth while the crane is working, stops when it is down
    if (this.data.status !== 'down') this.trolley.position.z = -8 + 5 * Math.sin(time / (this.data.status === 'risk' ? 2600 : 1300));
    this.lightMat.emissiveIntensity = this.data.status === 'down' ? (Math.sin(time / 150) > 0 ? 1.4 : 0.1) : 1;
  }
});

// ---------------------------------------------------------------------
// agv: drives along the A* path it is given and draws its route line
// ---------------------------------------------------------------------
AFRAME.registerComponent('agv', {
  schema: {
    aid: { default: 'A1' },
    color: { default: '#00e5ff' },
    speed: { default: 5 },             // metres per second
    mode: { default: 'normal' },       // normal | evacuate | waiting   (set by the AI / main)
    carrying: { default: false }
  },
  init() {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.5, 2.3), new THREE.MeshStandardMaterial({ color: '#f2c200', roughness: 0.6 }));
    body.position.y = 0.45;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.08, 2.35), new THREE.MeshStandardMaterial({ color: this.data.color }));
    deck.position.y = 0.74;
    this.cargo = new THREE.Mesh(new THREE.BoxGeometry(1.15, 1.0, 2.2), new THREE.MeshStandardMaterial({ color: '#8a5a2e' }));
    this.cargo.position.y = 1.3;
    this.beaconMat = new THREE.MeshStandardMaterial({ color: '#22c55e', emissive: '#22c55e', emissiveIntensity: 1 });
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 8), this.beaconMat);
    beacon.position.set(0, 0.95, -0.9);
    g.add(body, deck, this.cargo, beacon);
    this.el.setObject3D('mesh', g);

    // the route line lives in world space (not inside the moving AGV)
    this.routeGroup = new THREE.Group();
    this.routeMat = new THREE.MeshBasicMaterial({ color: this.data.color, transparent: true, opacity: 0.85 });
    this.el.sceneEl.object3D.add(this.routeGroup);
    this.waypoints = [];
    this.index = 0;
    this.lineOffset = 0.05 + 0.02 * (parseInt(this.data.aid.slice(1), 10) || 0);  // avoid z-fighting

    const label = document.createElement('a-entity');
    label.setAttribute('position', '0 2.6 0');
    label.setAttribute('canvas-label', { text: this.data.aid, color: this.data.color, height: 0.7 });
    this.el.appendChild(label);
  },
  update() {
    this.cargo.visible = this.data.carrying;
  },
  /** Called by main.js with the A* path (list of grid cells). */
  setPath(cells) {
    this.waypoints = cells.map(c => { const w = Yard.cellToWorld(c.x, c.z); return new THREE.Vector3(w.x, 0, w.z); });
    this.index = 0;
    this.drawRoute();
  },
  isMoving() { return this.index < this.waypoints.length; },
  /** The cell to plan from: the waypoint we are driving to, or where we stand. */
  anchorCell() {
    const p = this.isMoving() ? this.waypoints[this.index] : this.el.object3D.position;
    return Yard.worldToCell(p.x, p.z);
  },
  drawRoute() {
    for (const child of [...this.routeGroup.children]) { child.geometry.dispose(); this.routeGroup.remove(child); }
    const pos = this.el.object3D.position;
    const pts = [new THREE.Vector3(pos.x, 0, pos.z), ...this.waypoints.slice(this.index)];
    // merge straight runs so we draw one bar per straight segment
    const corners = pts.filter((p, i) => {
      if (i === 0 || i === pts.length - 1) return true;
      const a = pts[i - 1], b = pts[i + 1];
      return !((Math.abs(a.x - p.x) < 1e-3 && Math.abs(b.x - p.x) < 1e-3) || (Math.abs(a.z - p.z) < 1e-3 && Math.abs(b.z - p.z) < 1e-3));
    });
    for (let i = 0; i < corners.length - 1; i++) {
      const a = corners[i], b = corners[i + 1];
      const len = a.distanceTo(b);
      if (len < 0.01) continue;
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.04, len + 0.28), this.routeMat);
      bar.position.set((a.x + b.x) / 2, this.lineOffset, (a.z + b.z) / 2);
      bar.rotation.y = Math.atan2(b.x - a.x, b.z - a.z);
      this.routeGroup.add(bar);
    }
    if (corners.length > 1) {                 // goal marker
      const end = corners[corners.length - 1];
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 0.06, 20), this.routeMat);
      ring.position.set(end.x, this.lineOffset, end.z);
      this.routeGroup.add(ring);
    }
  },
  tick(time, delta) {
    const mode = this.data.mode;
    const colour = mode === 'evacuate' ? '#ff9900' : mode === 'waiting' ? '#ef4444' : '#22c55e';
    this.beaconMat.color.set(colour);
    this.beaconMat.emissive.set(colour);
    this.beaconMat.emissiveIntensity = mode === 'normal' ? 1 : (Math.sin(time / 110) > 0 ? 1.5 : 0.1);
    if (!this.isMoving()) return;

    const dt = Math.min(delta, 100) / 1000;          // clamp big gaps (e.g. tab switched)
    const pos = this.el.object3D.position;
    let travel = this.data.speed * (mode === 'evacuate' ? 1.6 : 1) * dt;
    while (travel > 0 && this.isMoving()) {
      const target = this.waypoints[this.index];
      const dx = target.x - pos.x, dz = target.z - pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 1e-3) this.el.object3D.rotation.y = Math.atan2(dx, dz);
      if (dist <= travel) {
        pos.set(target.x, pos.y, target.z);
        travel -= dist;
        this.index++;
        this.drawRoute();
        if (!this.isMoving()) this.el.emit('agv-arrived', { aid: this.data.aid });
      } else {
        pos.x += (dx / dist) * travel;
        pos.z += (dz / dist) * travel;
        travel = 0;
      }
    }
  },
  remove() {
    this.el.sceneEl.object3D.remove(this.routeGroup);
  }
});

// ---------------------------------------------------------------------
// sprinkler: deluge water particles (simple physics: velocity + gravity)
// ---------------------------------------------------------------------
AFRAME.registerComponent('sprinkler', {
  schema: { active: { default: false }, height: { default: 5 } },
  init() {
    this.count = 280;
    this.positions = new Float32Array(this.count * 3).fill(-100);
    this.velocities = new Float32Array(this.count * 3);
    this.alive = new Uint8Array(this.count);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.points = new THREE.Points(geo, new THREE.PointsMaterial({ color: '#8fd3ff', size: 0.22, transparent: true, opacity: 0.85, depthWrite: false }));
    this.points.frustumCulled = false;
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, this.data.height, 8), new THREE.MeshStandardMaterial({ color: '#9aa5ad' }));
    head.position.y = this.data.height / 2;
    const g = new THREE.Group();
    g.add(this.points, head);
    this.el.setObject3D('mesh', g);
  },
  respawn(i) {
    const a = Math.random() * Math.PI * 2, speed = 1.5 + Math.random() * 2.5;
    this.positions.set([Math.random() * 0.2 - 0.1, this.data.height, Math.random() * 0.2 - 0.1], i * 3);
    this.velocities.set([Math.cos(a) * speed, 1 + Math.random() * 2.5, Math.sin(a) * speed], i * 3);
    this.alive[i] = 1;
  },
  tick(time, delta) {
    const dt = Math.min(delta, 50) / 1000;
    const active = this.data.active;
    let any = false;
    for (let i = 0; i < this.count; i++) {
      if (!this.alive[i]) {
        if (active && Math.random() < 0.25) this.respawn(i);
        else continue;
      }
      any = true;
      const k = i * 3;
      this.velocities[k + 1] -= 9.8 * dt;                       // gravity
      this.positions[k] += this.velocities[k] * dt;
      this.positions[k + 1] += this.velocities[k + 1] * dt;
      this.positions[k + 2] += this.velocities[k + 2] * dt;
      if (this.positions[k + 1] < 0) { this.alive[i] = 0; this.positions[k + 1] = -100; }
    }
    this.el.object3D.visible = active || any;
    if (any) this.points.geometry.attributes.position.needsUpdate = true;
  }
});

// ---------------------------------------------------------------------
// hazard-zone: translucent pulsing red volume around a hazard block
// ---------------------------------------------------------------------
AFRAME.registerComponent('hazard-zone', {
  schema: { active: { default: false }, width: { default: 12 }, depth: { default: 6 } },
  init() {
    const { width, depth } = this.data;
    this.mat = new THREE.MeshBasicMaterial({ color: '#ff2020', transparent: true, opacity: 0.15, side: THREE.DoubleSide, depthWrite: false });
    const volume = new THREE.Mesh(new THREE.BoxGeometry(width, 6, depth), this.mat);
    volume.position.y = 3;
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(width, 6, depth)), new THREE.LineBasicMaterial({ color: '#ff3b3b' }));
    edges.position.y = 3;
    const g = new THREE.Group();
    g.add(volume, edges);
    this.el.setObject3D('mesh', g);
    this.el.object3D.visible = false;
  },
  update() { this.el.object3D.visible = this.data.active; },
  tick(time) { if (this.data.active) this.mat.opacity = 0.1 + 0.08 * (1 + Math.sin(time / 200)); }
});

// ---------------------------------------------------------------------
// lane-overlay: hazard stripes painted on a closed (revoked) lane
// ---------------------------------------------------------------------
let stripeTexture = null;
function getStripeTexture() {
  if (stripeTexture) return stripeTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = '#e01010';
  for (let i = -64; i < 128; i += 32) { ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i + 16, 0); ctx.lineTo(i + 80, 64); ctx.lineTo(i + 64, 64); ctx.fill(); }
  stripeTexture = canvasTexture(c);
  stripeTexture.wrapS = stripeTexture.wrapT = THREE.RepeatWrapping;
  return stripeTexture;
}
AFRAME.registerComponent('lane-overlay', {
  schema: { closed: { default: false }, length: { default: 9 }, width: { default: 1.4 } },
  init() {
    const tex = getStripeTexture().clone();
    tex.needsUpdate = true;
    tex.repeat.set(this.data.length / 1.5, this.data.width / 1.5);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(this.data.length, this.data.width),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.8 }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.04;
    this.el.setObject3D('mesh', mesh);
    this.el.object3D.visible = false;
  },
  update() { this.el.object3D.visible = this.data.closed; }
});

// ---------------------------------------------------------------------
// xai-board: floating 3D panel drawn on a canvas texture
// ---------------------------------------------------------------------
AFRAME.registerComponent('xai-board', {
  schema: { width: { default: 14 }, height: { default: 21 } },
  init() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1024;
    this.canvas.height = 1536;
    this.ctx = this.canvas.getContext('2d');
    this.texture = canvasTexture(this.canvas);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(this.data.width, this.data.height), new THREE.MeshBasicMaterial({ map: this.texture }));
    const frame = new THREE.Mesh(new THREE.BoxGeometry(this.data.width + 0.4, this.data.height + 0.4, 0.3), new THREE.MeshStandardMaterial({ color: '#1d2b36' }));
    frame.position.z = -0.17;
    const g = new THREE.Group();
    g.add(frame, panel);
    this.el.setObject3D('mesh', g);
    this.render({ title: 'Waiting for the AI worker…' });
  },

  /** Draw the whole board from a plain data object built by SceneBridge. */
  render(m) {
    const ctx = this.ctx, W = this.canvas.width, H = this.canvas.height;
    ctx.fillStyle = '#0b1622';
    ctx.fillRect(0, 0, W, H);
    let y = 0;
    const text = (s, x, yy, { size = 21, color = '#d7e3ec', bold = false, max = W - x - 24 } = {}) => {
      ctx.font = `${bold ? 'bold ' : ''}${size}px Consolas, "Courier New", monospace`;
      ctx.fillStyle = color;
      let str = String(s);
      if (ctx.measureText(str).width > max) {
        while (str.length > 3 && ctx.measureText(str + '…').width > max) str = str.slice(0, -1);
        str += '…';
      }
      ctx.fillText(str, x, yy);
    };
    const header = (title, colour) => {
      y += 14;
      ctx.fillStyle = colour;
      ctx.fillRect(16, y, W - 32, 34);
      text(title, 28, y + 25, { size: 22, color: '#06121b', bold: true });
      y += 50;
    };
    const bar = (x, yy, w, value, colour) => {
      ctx.fillStyle = '#1e2f3d';
      ctx.fillRect(x, yy - 16, w, 18);
      ctx.fillStyle = colour;
      ctx.fillRect(x, yy - 16, Math.max(0, Math.min(1, value)) * w, 18);
    };

    // title
    ctx.fillStyle = '#0f5132';
    ctx.fillRect(0, 0, W, 64);
    text('XAI LOGIC TRACE · Mombasa Port Hazmat Triage Twin', 20, 42, { size: 27, color: '#ffffff', bold: true });
    y = 96;
    text(m.title || '', 20, y, { size: 21, color: '#9fb3c3' });
    if (!m.ml) return void (this.texture.needsUpdate = true);

    // ---- ML ----
    header('ML · Naive Bayes crane-delay predictor  P(delay) → CF = 2p−1', '#7dd3fc');
    for (const c of m.ml.cranes) {
      text(`${c.id}`, 28, y, { bold: true, color: c.colour });
      bar(100, y, 420, c.p, c.colour);
      text(`P=${c.p.toFixed(2)}  CF=${c.cf >= 0 ? '+' : ''}${c.cf.toFixed(2)}  ${c.state}`, 540, y, { color: c.colour });
      y += 32;
    }
    text(`Why ${m.ml.focus.id}? feature evidence ln[P(v|delay)/P(v|on-time)]:`, 28, y + 4, { color: '#9fb3c3' });
    y += 34;
    for (const f of m.ml.focus.contributions) {
      const w = Math.min(1, Math.abs(f.logRatio) / 2) * 200;
      ctx.fillStyle = f.logRatio > 0 ? '#ef4444' : '#22c55e';
      ctx.fillRect(f.logRatio > 0 ? 512 : 512 - w, y - 16, w, 18);
      text(`${f.feature}=${f.value}`, 28, y, { max: 300 });
      text(`${f.logRatio >= 0 ? '+' : ''}${f.logRatio.toFixed(2)}`, 740, y, { color: f.logRatio > 0 ? '#fca5a5' : '#86efac' });
      y += 28;
    }

    // ---- SEARCH ----
    header('A* SEARCH · AGV routes  f(n) = g(n) + w·h(n)', '#c4b5fd');
    text('AGV   status      cost   steps  hazard  congest  expanded', 28, y, { color: '#9fb3c3' });
    y += 28;
    for (const a of m.search) {
      text(a.line, 28, y, { color: a.colour });
      y += 28;
    }

    // ---- SYMBOLIC TRACE ----
    header('SYMBOLIC PROOF TRACE · rules fired this cycle (forward chaining)', '#fcd34d');
    for (const line of m.chain.slice(0, 11)) { text(line.text, 28, y, { color: line.colour }); y += 27; }
    if (m.chain.length === 0) { text('Only default rules fired: the yard is normal.', 28, y); y += 27; }

    header('CONFLICT RESOLUTION · salience > specificity > CF > recency', '#fca5a5');
    for (const line of m.conflicts.slice(0, 3)) { text(line, 28, y, { color: '#fecaca' }); y += 27; }
    if (m.conflicts.length === 0) { text('No conflicting conclusions.', 28, y); y += 27; }

    header('BELIEF REVISION · non-monotonic (defaults withdrawn / adopted)', '#86efac');
    for (const line of m.revisions.slice(0, 4)) { text(line, 28, y, { color: '#bbf7d0' }); y += 27; }
    if (m.revisions.length === 0) { text('No beliefs revised yet.', 28, y); y += 27; }

    // ---- SELECTED ENTITY ----
    header(m.explain ? `SELECTED ${m.explain.entity} (${m.explain.kind}) · HOW was it concluded?` : 'Click a container or crane to see HOW / WHY', '#fdba74');
    if (m.explain) {
      const maxHow = Math.max(3, Math.floor((H - y - 200) / 25));
      for (const line of m.explain.how.slice(0, maxHow)) { text(line, 28, y, { size: 19 }); y += 25; }
      y += 6;
      text('WHY are its sensors queried? (backward chaining)', 28, y, { color: '#fdba74', bold: true });
      y += 27;
      for (const line of m.explain.why.slice(0, Math.max(1, Math.floor((H - y - 50) / 25)))) { text(line, 28, y, { size: 19 }); y += 25; }
    }

    // ---- footer: FOPL constraints ----
    ctx.fillStyle = '#122230';
    ctx.fillRect(0, H - 44, W, 44);
    text(m.footer || '', 20, H - 15, { size: 19, color: m.footerColour || '#9fb3c3' });
    this.texture.needsUpdate = true;
  }
});
