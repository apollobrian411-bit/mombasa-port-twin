// =====================================================================
// SceneBridge.js  —  the "ECS bridge" between the AI and the 3D scene
// ---------------------------------------------------------------------
// The Web Worker returns plain data (beliefs, actions, paths, traces).
// This class translates that data into COMPONENT DATA changes, e.g.
//
//   closeLane(H1-2)          → lane-overlay   closed: true
//   activateSprinkler(C18-5) → sprinkler      active: true
//   hazardBlock(B0-2)        → hazard-zone    active: true
//   fire(C18-5)              → container-stack status: 'danger', tag: 'FIRE'
//   avoidCrane(QC2)          → quay-crane     status: 'risk'
//   evacuateAGV(A1)          → agv            mode: 'evacuate'
//
// It also builds the data shown on the 3D XAI board and the HTML trace.
// No AI logic lives here: it only maps conclusions to visuals.
// =====================================================================
import * as Yard from './YardLayout.js';

const fmt = t => (t.length === 1 ? t[0] : `${t[0]}(${t.slice(1).join(', ')})`);
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// which beliefs make a container look dangerous / warning, and the tag to show (first match wins)
const TAGS = [
  ['fire', 'FIRE', 'danger'], ['toxicRelease', 'TOXIC LEAK', 'danger'], ['flammableRelease', 'FLAMMABLE LEAK', 'danger'],
  ['ignitionRisk', 'IGNITION RISK', 'danger'], ['exposedToFire', 'FIRE EXPOSED', 'danger'], ['corrosiveSpill', 'CORROSIVE', 'danger'],
  ['isolate', 'ISOLATED', 'isolated'], ['leak', 'LEAK?', 'warning'], ['coolingFailure', 'COOLING FAIL', 'warning'],
  ['reeferCritical', 'REEFER CRITICAL', 'warning'], ['hazmatHeating', 'HEATING', 'warning'], ['thermalSpike', 'HOT', 'warning'],
  ['inspectReeferUnit', 'INSPECT UNIT', 'warning'], ['reeferWarm', 'WARM', 'warning'], ['restow', 'RESTOW (IMDG)', 'warning']
];
const AGV_COLOURS = { A1: '#00e5ff', A2: '#ff4fd8', A3: '#a3e635', A4: '#ffd166' };

export class SceneBridge {
  /** refs: Maps of entities created by main.js */
  constructor(refs) {
    this.refs = refs;
    this.sprinklers = new Map();       // containerId -> sprinkler entity (created on demand)
    this.lastSet = new WeakMap();      // el -> JSON of last component data (avoid useless updates)
    this.lastPaths = {};               // agvId -> last A* result (worker only sends changed ones)
    this.activeSprinklers = new Set();
    this.alarms = [];
  }

  /** setAttribute only when the data really changed (keeps the frame rate high). */
  set(el, component, data) {
    const json = component + JSON.stringify(data);
    if (this.lastSet.get(el)?.[component] === json) return;
    const prev = this.lastSet.get(el) || {};
    prev[component] = json;
    this.lastSet.set(el, prev);
    el.setAttribute(component, data);
  }

  apply(result, ui) {
    // index beliefs by predicate and by entity for quick lookup
    const byEntity = new Map();
    const preds = new Map();
    for (const b of result.beliefs) {
      if (!preds.has(b.tuple[0])) preds.set(b.tuple[0], []);
      preds.get(b.tuple[0]).push(b);
      for (const arg of b.tuple.slice(1)) {
        if (!byEntity.has(arg)) byEntity.set(arg, new Set());
        byEntity.get(arg).add(b.tuple[0]);
      }
    }
    const argsOf = p => (preds.get(p) || []).map(b => b.tuple[1]);

    // ---- containers: status colour + tag ----
    for (const [id, el] of this.refs.containers) {
      const facts = byEntity.get(id) || new Set();
      const match = TAGS.find(([pred]) => facts.has(pred));
      this.set(el, 'container-stack', {
        status: match ? match[2] : 'normal',
        tag: match ? match[1] + (facts.has('isolate') && match[0] !== 'isolate' ? ' · ISOLATED' : '') : '',
        selected: ui.selected === id
      });
    }

    // ---- lanes: closed lanes get hazard stripes ----
    const closed = new Set(result.closedLanes);
    for (const [id, el] of this.refs.lanes) this.set(el, 'lane-overlay', { closed: closed.has(id) });

    // ---- hazard zones around blocks ----
    const hazardBlocks = new Set(result.hazardBlocks.map(h => h.id));
    for (const [id, el] of this.refs.zones) this.set(el, 'hazard-zone', { active: hazardBlocks.has(id) });

    // ---- sprinklers (created the first time a container needs one) ----
    this.activeSprinklers = new Set(argsOf('activateSprinkler'));
    for (const id of this.activeSprinklers) {
      if (!this.sprinklers.has(id)) this.sprinklers.set(id, this.refs.makeSprinkler(id));
    }
    for (const [id, el] of this.sprinklers) this.set(el, 'sprinkler', { active: this.activeSprinklers.has(id) });

    // ---- cranes: ML risk / breakdown ----
    const avoided = new Set(result.avoidedCranes);
    for (const [id, el] of this.refs.cranes) {
      const m = result.ml.find(x => x.id === id);
      const down = ui.cranesDown.has(id);
      const status = down ? 'down' : avoided.has(id) ? 'risk' : 'ok';
      this.set(el, 'quay-crane', {
        status,
        label: `${id} · ${down ? 'DOWN' : `P(delay) ${m.p.toFixed(2)}`}`,
        selected: ui.selected === id
      });
    }

    // ---- AGVs: evacuation orders ----
    const evacuating = new Set(argsOf('evacuateAGV'));
    for (const [id, agv] of this.refs.agvs) {
      const mode = evacuating.has(id) ? 'evacuate' : agv.waiting ? 'waiting' : 'normal';
      this.set(agv.el, 'agv', { mode, carrying: agv.mission === 'toStack' });
    }
    Object.assign(this.lastPaths, result.paths);

    // ---- alarms (HTML banner) ----
    this.alarms = argsOf('soundAlarm').map(b => {
      const cause = result.beliefs.find(x => ['toxicRelease', 'ignitionRisk', 'fire'].includes(x.tuple[0]) && Yard.CONTAINER_BY_ID[x.tuple[1]]?.block === b);
      return `EVACUATION ALARM · block ${b} · ${cause ? fmt(cause.tuple) : 'hazard'}`;
    });

    const model = this.boardModel(result, ui);
    this.refs.board.components['xai-board'].render(model);
    return model;
  }

  // ===================================================================
  // XAI board data
  // ===================================================================
  boardModel(r, ui) {
    const avoided = new Set(r.avoidedCranes);
    const cranes = r.ml.map(m => ({
      id: m.id, p: m.p, cf: m.cf,
      state: ui.cranesDown.has(m.id) ? 'DOWN → avoid' : avoided.has(m.id) ? 'RISK → avoid (R36)' : 'available',
      colour: ui.cranesDown.has(m.id) ? '#ef4444' : avoided.has(m.id) ? '#f59e0b' : '#22c55e'
    }));
    // explain the selected crane, or else the riskiest one
    const focus = r.ml.find(m => m.id === ui.selected) || [...r.ml].sort((a, b) => b.p - a.p)[0];

    const evacuating = new Set(r.actions.filter(a => a.tuple[0] === 'evacuateAGV').map(a => a.tuple[1]));
    const search = [...this.refs.agvs.keys()].map(id => {
      const p = this.lastPaths[id];
      const agv = this.refs.agvs.get(id);
      const status = evacuating.has(id) ? 'EVACUATE' : agv.waiting ? 'NO ROUTE' : agv.mission === 'toStack' ? 'to stack' : 'to crane';
      const line = !p ? `${id}    ${status.padEnd(10)} (planning…)`
        : !p.found ? `${id}    ${status.padEnd(10)} goal unreachable · ${p.nodesExpanded} nodes`
          : `${id}    ${status.padEnd(10)} ${p.cost.toFixed(1).padStart(5)}  ${String(p.path.length - 1).padStart(5)}  ${p.breakdown.hazard.toFixed(1).padStart(6)}  ${p.breakdown.congestion.toFixed(1).padStart(7)}  ${String(p.nodesExpanded).padStart(8)}`;
      return { line, colour: AGV_COLOURS[id] };
    });

    // fired rules, grouped by rule, defaults hidden (they fire every cycle)
    const groups = new Map();
    for (const f of r.firedLog) {
      if (f.isDefault) continue;
      if (!groups.has(f.rule)) groups.set(f.rule, { ...f, n: 0 });
      groups.get(f.rule).n++;
    }
    const catColour = { SAFETY: '#fca5a5', HAZMAT: '#fdba74', DIAGNOSIS: '#fde68a', REEFER: '#93c5fd', OPERATIONS: '#c4b5fd' };
    const chain = [...groups.values()].map(g => ({
      text: `${g.rule} [${g.category}] ${g.conclusions[0]}${g.n > 1 ? ` (+${g.n - 1})` : ''}  CF ${g.cf}`,
      colour: catColour[g.category] || '#d7e3ec'
    }));

    const conflicts = [...new Set(r.conflicts.map(c => `${c.winner}  OVERRULES  ${c.loser}`))];
    const revisions = r.revisionLog.map(v => `${v.time} ${v.type === 'withdrawn' ? '✖ withdrew' : '✚ adopted'} ${v.fact} — ${v.reason}`);
    const violated = [...new Set(r.violations.map(v => v.id))];
    const footer = violated.length
      ? `FOPL constraints: ${violated.map(id => `${id} VIOLATED ${r.violations.filter(v => v.id === id).map(v => Object.values(v.bindings).join('/')).join(', ')}`).join(' · ')}`
      : 'FOPL constraints C1–C5: all satisfied';

    return {
      title: `Cycle #${r.cycle} · ${r.stats.facts} facts · ${r.stats.firings} rule firings · ${r.workerMs} ms in Web Worker`,
      ml: { cranes, focus },
      search,
      chain,
      conflicts,
      revisions,
      explain: r.explanation,
      footer,
      footerColour: violated.length ? '#fca5a5' : '#86efac'
    };
  }

  // ===================================================================
  // HTML trace panel (same information as the 3D board, easier to read)
  // ===================================================================
  traceHTML(r, model) {
    const list = (items, empty) => items.length ? `<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>` : `<p class="muted">${empty}</p>`;
    const actions = r.actions.filter(a => !['openLane'].includes(a.tuple[0]))
      .map(a => `<b>${esc(fmt(a.tuple))}</b> <span class="cf">CF ${a.cf}</span> <span class="muted">${a.rules.join(', ')}</span>`);
    const exp = r.explanation;
    return `
      <h3>${esc(model.title)}</h3>
      <h4>Control actions now in force</h4>${list(actions, 'None: every lane is open by default.')}
      <h4>Rules fired (forward chaining)</h4>${list(model.chain.map(c => esc(c.text)), 'Only default rules fired.')}
      <h4>Conflict resolution</h4>${list(model.conflicts.map(esc), 'No conflicts.')}
      <h4>Belief revision (non-monotonic)</h4>${list(model.revisions.slice(0, 8).map(esc), 'Nothing revised yet.')}
      <h4>FOPL integrity constraints</h4>${list(r.violations.map(v => `<b>${v.id}</b> ${esc(v.fopl)} <span class="muted">${esc(JSON.stringify(v.bindings))}</span>`), 'C1–C5 all satisfied.')}
      ${exp ? `<h4>Selected: ${esc(exp.entity)} (${esc(exp.kind)})</h4>
        <p class="muted">HOW: proof tree</p><pre>${esc(exp.how.join('\n'))}</pre>
        <p class="muted">WHY: sensors queried (backward chaining)</p><pre>${esc(exp.why.join('\n'))}</pre>` : '<h4>Selected</h4><p class="muted">Click a container or crane.</p>'}
    `;
  }
}
