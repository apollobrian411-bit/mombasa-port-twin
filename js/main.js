// =====================================================================
// main.js  —  application wiring (runs on the main browser thread)
// ---------------------------------------------------------------------
//  1. loads kb.json + the training dataset
//  2. builds the 3D yard procedurally from YardLayout.js
//  3. starts the AI Web Worker
//  4. runs the SENSOR SIMULATION (temperatures, gas, power) every 250 ms
//  5. every 500 ms sends the sensor facts to the worker (one AI cycle)
//  6. hands the worker's answer to the SceneBridge (3D) and the HTML panels
//  7. handles clicks (fault injection / inspection) and the control panel
// =====================================================================
import * as Yard from './YardLayout.js';
import './components.js';
import { SceneBridge } from './SceneBridge.js';

const AMBIENT_TEMP = 30;      // Mombasa daytime ambient °C
const $ = sel => document.querySelector(sel);

const state = {
  kb: null,
  dataset: null,
  ready: false,
  busy: false,
  faultMode: 'inspect',
  selected: null,
  conditions: { weather: 'clear', shift: 'day', yardQueue: 'medium', vesselBerthed: true },
  cranes: Object.fromEntries(Yard.CRANES.map(c => [c.id, { maintenance: 'ok', down: false }])),
  sensors: new Map(),            // containerId -> {temp, tempDev, power, gas, smoke, fault}
  agvs: new Map(),               // agvId -> {id, el, mission, goal, needsPath, ...}
  closedLanes: new Set(),
  avoidedCranes: new Set(),
  hazardBlocks: new Set(),
  params: {},                    // hyper-parameters changed in the UI (re-sent after a KB reload)
  lastResult: null
};
let worker = null;
let bridge = null;

// ---------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------
function entity(parent, attributes = {}) {
  const el = document.createElement('a-entity');
  for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
  parent.appendChild(el);
  return el;
}
function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3200);
}
async function fetchJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}
const sameCell = (a, b) => a && b && a.x === b.x && a.z === b.z;
const randomItem = arr => arr[Math.floor(Math.random() * arr.length)];

// ---------------------------------------------------------------------
// 2. BUILD THE 3D WORLD
// ---------------------------------------------------------------------
function buildWorld() {
  const world = $('#world');
  const refs = { containers: new Map(), lanes: new Map(), zones: new Map(), cranes: new Map(), agvs: state.agvs };
  const left = Yard.cellToWorld(0, 0).x - Yard.CELL_X / 2;
  const right = Yard.cellToWorld(Yard.GRID_W - 1, 0).x + Yard.CELL_X / 2;
  const width = right - left;
  const depth = Yard.GRID_H * Yard.CELL_Z;

  // ground, water, quay edge
  entity(world, { geometry: `primitive: plane; width: ${width + 30}; height: ${depth + 14}`, material: 'color: #3b3f45; roughness: 1', rotation: '-90 0 0', position: `0 0 ${depth / 2 + 4}` });
  entity(world, { geometry: 'primitive: plane; width: 400; height: 120', material: 'color: #1f6f9f; roughness: 0.3; metalness: 0.2', rotation: '-90 0 0', position: '0 -1.2 -61.5' });
  entity(world, { geometry: `primitive: box; width: ${width + 30}; height: 1.4; depth: 0.8`, material: 'color: #9aa1a8', position: '0 -0.5 -1.6' });
  // painted block pads
  for (const b of Yard.BLOCKS) {
    const a = Yard.cellToWorld(b.cells[0].x, b.cells[0].z), z = Yard.cellToWorld(b.cells[5].x, b.cells[5].z);
    entity(world, { geometry: `primitive: plane; width: ${3 * Yard.CELL_X - 0.4}; height: ${2 * Yard.CELL_Z - 0.2}`, material: 'color: #545a61; roughness: 1', rotation: '-90 0 0', position: `${(a.x + z.x) / 2} 0.02 ${(a.z + z.z) / 2}` });
    entity(world, { position: `${(a.x + z.x) / 2} 5.4 ${(a.z + z.z) / 2}`, 'canvas-label': `text: ${b.id}; height: 0.7; color: #cbd5e1; background: rgba(0,0,0,0.35)` });
    // hazard zone (hidden until the AI concludes hazardBlock(b))
    refs.zones.set(b.id, entity(world, { position: `${(a.x + z.x) / 2} 0 ${(a.z + z.z) / 2}`, 'hazard-zone': `width: ${3 * Yard.CELL_X + 2}; depth: ${2 * Yard.CELL_Z + 1.6}` }));
  }
  // container stacks (procedural)
  for (const c of Yard.CONTAINERS) {
    const w = Yard.cellToWorld(c.x, c.z);
    const el = entity(world, { position: `${w.x} 0 ${w.z}`, class: 'clickable' });
    el.setAttribute('container-stack', { cid: c.id, cargo: c.cargo, hazClass: c.hazClass || '', levels: c.levels, colour: c.colour || '#2e5c8a' });
    el.addEventListener('click', () => onEntityClick(c.id));
    refs.containers.set(c.id, el);
    state.sensors.set(c.id, { temp: AMBIENT_TEMP, tempDev: 0, power: 'on', gas: 0, smoke: false, fault: null });
  }
  // lane overlays (hidden until the AI concludes closeLane(l))
  for (const l of Yard.LANES) {
    const a = Yard.cellToWorld(l.cells[0].x, l.cells[0].z), z = Yard.cellToWorld(l.cells[l.cells.length - 1].x, l.cells[l.cells.length - 1].z);
    const length = l.orientation === 'H' ? Math.abs(z.x - a.x) + Yard.CELL_X : Math.abs(z.z - a.z) + Yard.CELL_Z;
    const el = entity(world, { position: `${(a.x + z.x) / 2} 0 ${(a.z + z.z) / 2}`, rotation: l.orientation === 'V' ? '0 90 0' : '0 0 0' });
    el.setAttribute('lane-overlay', { length, width: l.orientation === 'H' ? Yard.CELL_Z * 0.85 : Yard.CELL_X * 0.6 });
    refs.lanes.set(l.id, el);
  }
  // ship alongside the berth
  const ship = entity(world, { position: '0 0 -9' });
  entity(ship, { geometry: 'primitive: box; width: 58; height: 4; depth: 9', material: 'color: #23303a', position: '0 0.4 0' });
  entity(ship, { geometry: 'primitive: box; width: 58; height: 0.6; depth: 9.1', material: 'color: #b03a2e', position: '0 -1.2 0' });
  entity(ship, { geometry: 'primitive: box; width: 6; height: 7; depth: 8', material: 'color: #e9eef2', position: '24 5.9 0' });
  for (let i = 0; i < 14; i++) {
    entity(ship, { geometry: 'primitive: box; width: 2.6; height: 1.2; depth: 7', material: `color: ${['#2e5c8a', '#7a2e2e', '#2f6b3a', '#eef2f4', '#8a5a2e'][i % 5]}`, position: `${-24 + i * 3.2} ${3 + (i % 3) * 1.2} 0` });
  }
  entity(world, { position: '18 9 -9', 'canvas-label': 'text: MV MOMBASA STAR · Berth 16; height: 1; color: #e2e8f0' });
  // quay cranes (clickable)
  for (const q of Yard.CRANES) {
    const w = Yard.cellToWorld(q.x, 0);
    const el = entity(world, { position: `${w.x} 0 ${w.z}`, class: 'clickable' });
    el.setAttribute('quay-crane', { qid: q.id });
    el.addEventListener('click', () => onEntityClick(q.id));
    refs.cranes.set(q.id, el);
  }
  // AGVs
  const starts = [{ x: 2, z: 1 }, { x: 7, z: 1 }, { x: 13, z: 1 }, { x: 19, z: 1 }];
  const colours = ['#00e5ff', '#ff4fd8', '#a3e635', '#ffd166'];
  starts.forEach((cell, i) => {
    const id = `A${i + 1}`;
    const w = Yard.cellToWorld(cell.x, cell.z);
    const el = entity(world, { position: `${w.x} 0 ${w.z}` });
    el.setAttribute('agv', { aid: id, color: colours[i] });
    const agv = { id, el, mission: 'toStack', goal: null, needsPath: false, waiting: false, dwellUntil: 0, retryAt: 0, atGoal: true };
    el.addEventListener('agv-arrived', () => { agv.atGoal = true; agv.dwellUntil = performance.now() + 1200; });
    state.agvs.set(id, agv);
  });
  // floating 3D XAI board
  refs.board = entity(world, { position: '44 11.5 9', rotation: '0 -60 0' });
  refs.board.setAttribute('xai-board', { width: 14, height: 21 });
  entity(world, { position: '44 23 9', 'canvas-label': 'text: XAI TRACE BOARD; height: 1.2; color: #86efac' });
  // sprinklers are created on demand by the bridge
  refs.makeSprinkler = (id) => {
    const c = Yard.CONTAINER_BY_ID[id];
    const w = Yard.cellToWorld(c.x, c.z);
    return entity(world, { position: `${w.x} ${c.levels * 1.2} ${w.z}`, sprinkler: 'height: 3' });
  };
  return refs;
}

// ---------------------------------------------------------------------
// 4. SENSOR SIMULATION (the "physical world" of the digital twin)
// ---------------------------------------------------------------------
function simulateSensors() {
  const sprinkled = bridge ? bridge.activeSprinklers : new Set();
  const burning = new Set([...state.sensors].filter(([, s]) => s.fault === 'fire').map(([id]) => id));
  for (const [id, s] of state.sensors) {
    const c = Yard.CONTAINER_BY_ID[id];
    if (s.fault === 'cooling') {
      s.power = 'off';
      s.tempDev = Math.min(18, s.tempDev + 0.15);                      // warms ~0.6 °C per second
    } else if (s.fault === 'leak') {
      s.gas = Math.min(600, s.gas + 12);                               // gas builds up ~48 ppm/s
    } else if (s.fault === 'fire') {
      const target = sprinkled.has(id) ? 95 : 140;                     // sprinklers limit the fire
      s.temp += (target - s.temp) * 0.04;
    } else {
      // recovering / normal: values relax back to normal
      s.tempDev *= 0.6; if (s.tempDev < 0.05) s.tempDev = 0;
      s.gas *= 0.6; if (s.gas < 1) s.gas = 0;
      s.power = 'on';
      // heat spreads from a burning neighbour in the same block; sprinklers cool it
      const nearFire = [...burning].some(b => { const k = Yard.CONTAINER_BY_ID[b]; return k.block === c.block && Math.abs(k.x - c.x) + Math.abs(k.z - c.z) === 1; });
      const target = nearFire ? (sprinkled.has(id) ? 42 : 62) : AMBIENT_TEMP;
      s.temp += (target - s.temp) * (nearFire ? 0.05 : 0.4);
    }
    s.smoke = s.temp > 70;
  }
}

function applyFault(id, mode) {
  const c = Yard.CONTAINER_BY_ID[id];
  const s = state.sensors.get(id);
  if (!c || !s) return;
  if (mode === 'cooling' && c.cargo !== 'reefer') return toast('Cooling failure only applies to REEFER containers (white).');
  if (mode === 'leak' && c.cargo !== 'hazmat') return toast('Gas detectors are only fitted on IMDG HAZMAT containers (orange).');
  if (mode === 'cooling') { s.fault = 'cooling'; s.power = 'off'; toast(`Reefer power failure injected at ${id}`); }
  if (mode === 'leak') { s.fault = 'leak'; toast(`Chemical leak injected at ${id} (IMDG class ${c.hazClass})`); }
  if (mode === 'fire') { s.fault = 'fire'; s.temp = Math.max(s.temp, 60); toast(`Thermal spike / fire injected at ${id}`); }
  if (mode === 'clear') { s.fault = null; toast(`Fault cleared at ${id}: watch the beliefs being revised`); }
}

function onEntityClick(id) {
  if (state.faultMode !== 'inspect' && Yard.CONTAINER_BY_ID[id]) applyFault(id, state.faultMode);
  state.selected = id;
  renderSelectedHint();
}

// ---------------------------------------------------------------------
// AGV missions: crane → stack → crane → ...
// ---------------------------------------------------------------------
function chooseGoal(agv, mission) {
  agv.mission = mission;
  agv.atGoal = false;
  agv.waiting = false;
  if (mission === 'toCrane') {
    const available = Yard.CRANES.filter(q => !state.avoidedCranes.has(q.id));
    const crane = randomItem(available.length ? available : Yard.CRANES);
    agv.goal = { x: crane.x, z: 0 };
    agv.craneId = crane.id;
  } else {
    // a stack whose access road is open and whose block is not a hazard zone
    const options = Yard.CONTAINERS.filter(c => {
      const road = Yard.roadCellNextTo(c);
      return !state.hazardBlocks.has(c.block) && !state.closedLanes.has(Yard.laneOfCell(road.x, road.z));
    });
    agv.goal = Yard.roadCellNextTo(randomItem(options.length ? options : Yard.CONTAINERS));
    agv.craneId = null;
  }
  agv.needsPath = true;
}

function updateMissions(now) {
  for (const agv of state.agvs.values()) {
    if (agv.atGoal && now > agv.dwellUntil) chooseGoal(agv, agv.mission === 'toCrane' ? 'toStack' : 'toCrane');
    else if (agv.waiting && now > agv.retryAt) chooseGoal(agv, agv.mission);
    else if (!agv.atGoal && agv.mission === 'toCrane' && state.avoidedCranes.has(agv.craneId)
      && Yard.CRANES.some(q => !state.avoidedCranes.has(q.id))) chooseGoal(agv, 'toCrane');      // crane became risky
    else if (!agv.atGoal && agv.goal && state.closedLanes.has(Yard.laneOfCell(agv.goal.x, agv.goal.z))) chooseGoal(agv, agv.mission);
  }
}

// ---------------------------------------------------------------------
// 5. ONE AI CYCLE: send sensor facts to the worker
// ---------------------------------------------------------------------
function buildSensorFacts() {
  const facts = [];
  const r1 = n => Math.round(n * 10) / 10;
  for (const c of Yard.CONTAINERS) {
    const s = state.sensors.get(c.id);
    facts.push(['temp', c.id, r1(s.temp)]);
    if (c.cargo === 'reefer') { facts.push(['tempDev', c.id, r1(s.tempDev)]); facts.push(['reeferPower', c.id, s.power]); }
    if (c.cargo === 'hazmat') facts.push(['gasPPM', c.id, Math.round(s.gas)]);
    if (s.smoke) facts.push(['smoke', c.id]);
  }
  if (state.conditions.vesselBerthed) facts.push(['vesselBerthed']);
  for (const [id, c] of Object.entries(state.cranes)) if (c.down) facts.push(['craneDown', id]);
  for (const agv of state.agvs.values()) {
    const p = agv.el.object3D.position;
    const cell = Yard.worldToCell(p.x, p.z);
    const lane = Yard.laneOfCell(cell.x, cell.z);
    if (lane) facts.push(['agvOn', agv.id, lane]);
  }
  return facts;
}

function requestCycle() {
  if (!state.ready || state.busy) return;
  updateMissions(performance.now());
  const msg = {
    type: 'cycle',
    sensorFacts: buildSensorFacts(),
    cranes: Yard.CRANES.map(q => ({
      id: q.id,
      features: {
        weather: state.conditions.weather, shift: state.conditions.shift, yardQueue: state.conditions.yardQueue,
        craneAge: q.age, maintenance: state.cranes[q.id].maintenance
      }
    })),
    agvs: [...state.agvs.values()].map(a => ({ id: a.id, cell: a.el.components.agv.anchorCell(), goal: a.goal, needsPath: a.needsPath })),
    selected: state.selected
  };
  state.busy = true;
  worker.postMessage(msg);
}

// ---------------------------------------------------------------------
// 6. HANDLE THE WORKER'S ANSWER
// ---------------------------------------------------------------------
function onResult(r) {
  state.busy = false;
  state.lastResult = r;
  state.closedLanes = new Set(r.closedLanes);
  state.avoidedCranes = new Set(r.avoidedCranes);
  state.hazardBlocks = new Set(r.hazardBlocks.map(h => h.id));

  // new A* routes → AGVs
  for (const [id, p] of Object.entries(r.paths)) {
    const agv = state.agvs.get(id);
    if (!agv || !sameCell(p.goal, agv.goal)) continue;           // stale answer for an old goal
    agv.needsPath = false;
    if (p.found) { agv.waiting = false; agv.el.components.agv.setPath(p.path); }
    else { agv.waiting = true; agv.retryAt = performance.now() + 1500; agv.el.components.agv.setPath([]); }
  }

  const model = bridge.apply(r, { selected: state.selected, cranesDown: new Set(Object.entries(state.cranes).filter(([, c]) => c.down).map(([id]) => id)) });
  $('#trace').innerHTML = bridge.traceHTML(r, model);
  const banner = $('#alarm');
  banner.hidden = bridge.alarms.length === 0;
  banner.textContent = bridge.alarms.join('   |   ');
  $('#status').textContent = `AI cycle #${r.cycle} · ${r.stats.firings} firings · ${r.workerMs} ms (Web Worker)`;
}

function showMetrics(ml) {
  const t = ml.test, pct = v => `${(v * 100).toFixed(1)}%`;
  const maxMI = Math.max(...ml.mutualInformation.map(m => m.mi));
  $('#ml-metrics').innerHTML = `
    <div>Trained on ${ml.trainSize} rows · α = ${ml.alpha}</div>
    <div>Test accuracy <b>${pct(t.accuracy)}</b> (baseline ${pct(t.baseline)}) · precision ${pct(t.precision)} · recall ${pct(t.recall)} · F1 ${t.f1.toFixed(2)}</div>
    <div class="muted">Confusion: TP ${t.confusion.tp} · FP ${t.confusion.fp} · TN ${t.confusion.tn} · FN ${t.confusion.fn}</div>
    <div class="muted" style="margin-top:4px">Global feature importance (mutual information):</div>
    ${ml.mutualInformation.map(m => `<div class="mi"><span>${m.feature}</span><i style="width:${(m.mi / maxMI) * 100}%"></i><em>${m.mi.toFixed(3)}</em></div>`).join('')}`;
}

function renderSelectedHint() {
  $('#selected').textContent = state.selected ? `Selected: ${state.selected} (see the XAI board for HOW / WHY)` : 'Nothing selected';
}

// ---------------------------------------------------------------------
// 7. CONTROL PANEL
// ---------------------------------------------------------------------
const VIEWS = {
  overview: { pos: [2, 40, 52], pitch: -38, yaw: 0 },
  board: { pos: [29.3, 11.5, 17.5], pitch: 0, yaw: -60 },
  quay: { pos: [0, 15, 32], pitch: -10, yaw: 0 },
  hazmat: { pos: [-21, 12, 26], pitch: -30, yaw: 0 }
};
function setView(name) {
  const v = VIEWS[name];
  const cam = $('#camera');
  cam.object3D.position.set(...v.pos);
  const look = cam.components['look-controls'];
  look.pitchObject.rotation.x = THREE_DEG(v.pitch);
  look.yawObject.rotation.y = THREE_DEG(v.yaw);
}
const THREE_DEG = d => (d * Math.PI) / 180;

const SCENARIOS = {
  reefer: () => { applyFault('C14-5', 'cooling'); state.selected = 'C14-5'; setView('overview'); },
  quayLeak: () => { applyFault('C9-2', 'leak'); state.selected = 'C9-2'; setView('overview'); },
  toxic: () => { applyFault('C3-8', 'leak'); state.selected = 'C3-8'; setView('hazmat'); },
  fire: () => { applyFault('C18-5', 'fire'); state.selected = 'C17-5'; setView('overview'); },
  storm: () => {
    // rain + an old crane with overdue maintenance: only QC2 crosses P(delay) > 0.5
    Object.assign(state.conditions, { weather: 'rain', shift: 'day', yardQueue: 'medium' });
    state.cranes.QC2.maintenance = 'overdue';
    syncControls();
    state.selected = 'QC2';
    setView('quay');
  }
};

function syncControls() {
  $('#weather').value = state.conditions.weather;
  $('#shift').value = state.conditions.shift;
  $('#queue').value = state.conditions.yardQueue;
  $('#vessel').checked = state.conditions.vesselBerthed;
  for (const q of Yard.CRANES) {
    $(`#maint-${q.id}`).value = state.cranes[q.id].maintenance;
    $(`#down-${q.id}`).checked = state.cranes[q.id].down;
  }
}

function sendParams(params) {
  Object.assign(state.params, params);
  worker.postMessage({ type: 'params', params });
}

function setupHyperparameterSliders(kb) {
  const values = { ...kb.hyperparameters, cfThreshold: kb.parameters.cfThreshold };
  for (const input of document.querySelectorAll('input[data-param]')) {
    const name = input.dataset.param;
    const out = input.parentElement.querySelector('output');
    if (name in values) input.value = state.params[name] ?? values[name];
    out.textContent = input.value;
    input.oninput = () => { out.textContent = input.value; };
    input.onchange = () => {
      sendParams({ [name]: Number(input.value) });
      toast(`${name} = ${input.value}${name === 'alpha' ? ' → Naive Bayes retrained' : ''}`);
    };
  }
}

function setupUI() {
  for (const r of document.querySelectorAll('input[name="fault"]')) r.onchange = () => { state.faultMode = r.value; };
  for (const b of document.querySelectorAll('[data-scenario]')) b.onclick = () => { SCENARIOS[b.dataset.scenario](); renderSelectedHint(); };
  for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => setView(b.dataset.view);
  $('#weather').onchange = e => { state.conditions.weather = e.target.value; };
  $('#shift').onchange = e => { state.conditions.shift = e.target.value; };
  $('#queue').onchange = e => { state.conditions.yardQueue = e.target.value; };
  $('#vessel').onchange = e => { state.conditions.vesselBerthed = e.target.checked; };
  for (const q of Yard.CRANES) {
    $(`#maint-${q.id}`).onchange = e => { state.cranes[q.id].maintenance = e.target.value; };
    $(`#down-${q.id}`).onchange = e => { state.cranes[q.id].down = e.target.checked; };
  }
  $('#btn-reset').onclick = () => {
    for (const s of state.sensors.values()) s.fault = null;
    state.conditions = { weather: 'clear', shift: 'day', yardQueue: 'medium', vesselBerthed: true };
    for (const c of Object.values(state.cranes)) Object.assign(c, { maintenance: 'ok', down: false });
    state.selected = null;
    syncControls();
    renderSelectedHint();
    toast('All faults cleared: beliefs will be revised back to the defaults');
  };
  $('#btn-deselect').onclick = () => { state.selected = null; renderSelectedHint(); };
  $('#btn-reload-kb').onclick = async () => {
    try {
      const kb = await fetchJSON('kb.json');
      state.kb = kb;
      state.ready = false;
      worker.postMessage({ type: 'init', kb, dataset: state.dataset, params: state.params });
      toast(`kb.json reloaded: ${kb.rules.length} rules`);
    } catch (e) {
      toast(`kb.json has an error: ${e.message}`);
    }
  };
  $('#toggle-left').onclick = () => $('#control-panel').classList.toggle('collapsed');
  $('#toggle-right').onclick = () => $('#trace-panel').classList.toggle('collapsed');
  syncControls();
  renderSelectedHint();
}

// ---------------------------------------------------------------------
// START
// ---------------------------------------------------------------------
async function start() {
  try {
    [state.kb, state.dataset] = await Promise.all([fetchJSON('kb.json'), fetchJSON('data/crane_telemetry.json')]);
  } catch (e) {
    $('#loading').innerHTML = `<b>Could not load kb.json.</b><br>Open this project through a local web server (see README):<br><code>node tools/serve.mjs</code> then visit <code>http://localhost:8080</code><br><small>${e.message}</small>`;
    return;
  }
  const scene = $('a-scene');
  if (!scene.hasLoaded) await new Promise(res => scene.addEventListener('loaded', res, { once: true }));

  const refs = buildWorld();
  bridge = new SceneBridge(refs);
  setupUI();
  setupHyperparameterSliders(state.kb);
  setView('overview');

  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const msg = e.data;
    if (msg.type === 'ready') {
      state.ready = true;
      showMetrics(msg.ml);
      setupHyperparameterSliders(state.kb);
      $('#loading').hidden = true;
    } else if (msg.type === 'params-ok') {
      showMetrics(msg.ml);
    } else if (msg.type === 'result') {
      onResult(msg);
    } else if (msg.type === 'error') {
      state.busy = false;
      console.error(msg.message, msg.stack);
      toast(`AI worker error: ${msg.message}`);
    }
  };
  worker.onerror = (e) => {
    $('#loading').hidden = false;
    $('#loading').innerHTML = `<b>The AI Web Worker failed to start.</b><br>${e.message || 'Use a recent Chrome, Edge or Firefox, served over http://'}`;
  };
  worker.postMessage({ type: 'init', kb: state.kb, dataset: state.dataset });

  setInterval(simulateSensors, 250);
  setInterval(requestCycle, 500);
}

start();
