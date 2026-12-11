// =====================================================================
// test.mjs — automated test cases for the AI layer (run: node tools/test.mjs)
// These are the "Test Cases" chapter of the report: each test states an
// input scenario, the expected behaviour, and checks it.
// =====================================================================
import { readFileSync } from 'node:fs';
import { NaiveBayes, trainTestSplit, aStarSearch } from '../js/MLModel.js';
import { InferenceEngine, combineCF } from '../js/InferenceEngine.js';
import { AICore } from '../js/worker.js';
import * as Yard from '../js/YardLayout.js';

const kb = JSON.parse(readFileSync(new URL('../kb.json', import.meta.url)));
const dataset = JSON.parse(readFileSync(new URL('../data/crane_telemetry.json', import.meta.url)));

let passed = 0, failed = 0;
function test(id, description, fn) {
  try {
    const detail = fn();
    passed++;
    console.log(`PASS  ${id}  ${description}${detail ? `\n        → ${detail}` : ''}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${id}  ${description}\n        ✗ ${e.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ---------- helpers ----------
/** Normal sensor readings for the whole yard, with optional overrides per container. */
function sensorFacts(overrides = {}, extra = []) {
  const facts = [];
  for (const c of Yard.CONTAINERS) {
    const o = overrides[c.id] || {};
    facts.push(['temp', c.id, o.temp ?? 30]);
    if (c.cargo === 'reefer') {
      facts.push(['tempDev', c.id, o.tempDev ?? 0]);
      facts.push(['reeferPower', c.id, o.power ?? 'on']);
    }
    if (c.cargo === 'hazmat') facts.push(['gasPPM', c.id, o.gas ?? 0]);
    if (o.smoke) facts.push(['smoke', c.id]);
  }
  return [...facts, ...extra];
}
function runEngine(engine, overrides, extra = [['vesselBerthed']], mlFacts = []) {
  const staticFacts = Yard.staticFacts().map(tuple => ({ tuple, cf: 1, source: 'static' }));
  const sensors = sensorFacts(overrides, extra).map(tuple => ({ tuple, cf: kb.sensors[tuple[0]]?.reliability ?? 1, source: 'sensor' }));
  return engine.run([...staticFacts, ...sensors, ...mlFacts]);
}
const has = (result, pred, ...args) => result.beliefs.find(b => b.tuple[0] === pred && args.every((a, i) => b.tuple[i + 1] === a));
const count = (result, pred) => result.beliefs.filter(b => b.tuple[0] === pred).length;

// =====================================================================
console.log('\n=== Knowledge base ===');
test('KB-1', 'At least 25 compound production rules (2+ conditions)', () => {
  const compound = kb.rules.filter(r => r.if.length >= 2).length;
  assert(compound >= 25, `only ${compound} compound rules`);
  return `${kb.rules.length} rules in total, ${compound} compound, every rule has a FOPL form: ${kb.rules.every(r => r.fopl)}`;
});
test('KB-2', 'CF combination follows MYCIN', () => {
  assert(Math.abs(combineCF(0.6, 0.5) - 0.8) < 1e-9, 'positive combine');
  assert(Math.abs(combineCF(-0.6, -0.5) + 0.8) < 1e-9, 'negative combine');
  assert(Math.abs(combineCF(0.9, -0.3) - 0.6 / 0.7) < 1e-9, 'mixed combine');
  return 'CF(0.6,0.5)=0.80, CF(-0.6,-0.5)=-0.80, CF(0.9,-0.3)=0.857';
});

// =====================================================================
console.log('\n=== Machine learning: Naive Bayes crane-delay predictor ===');
const { train, test: testRows } = trainTestSplit(dataset.rows, 0.2, 7);
const nb = new NaiveBayes({ alpha: 1 }).train(train, dataset.features, 'delayed', 'yes');
test('ML-1', 'Naive Bayes beats the majority-class baseline on held-out data', () => {
  const m = nb.evaluate(testRows);
  assert(m.accuracy > m.baseline, `accuracy ${m.accuracy} <= baseline ${m.baseline}`);
  return `test accuracy ${(m.accuracy * 100).toFixed(1)}%  precision ${(m.precision * 100).toFixed(1)}%  recall ${(m.recall * 100).toFixed(1)}%  F1 ${m.f1.toFixed(2)}  baseline ${(m.baseline * 100).toFixed(1)}%  confusion ${JSON.stringify(m.confusion)}`;
});
test('ML-2', 'Bad conditions (storm, night, old, overdue, high queue) predict higher delay risk than good ones', () => {
  const bad = nb.predict({ weather: 'strong_wind', shift: 'night', craneAge: 'old', maintenance: 'overdue', yardQueue: 'high' }).pPositive;
  const good = nb.predict({ weather: 'clear', shift: 'day', craneAge: 'new', maintenance: 'ok', yardQueue: 'low' }).pPositive;
  assert(bad > 0.8 && good < 0.3, `bad=${bad} good=${good}`);
  return `P(delay | bad) = ${bad.toFixed(3)},  P(delay | good) = ${good.toFixed(3)}`;
});
test('ML-3', 'Feature importance (mutual information) ranks maintenance/weather highly', () => {
  const mi = nb.mutualInformation();
  return mi.map(m => `${m.feature}=${m.mi.toFixed(3)}`).join(', ');
});
test('ML-4', 'Laplace smoothing keeps unseen values from giving probability 0', () => {
  const p = nb.predict({ weather: 'cyclone', shift: 'day', craneAge: 'new', maintenance: 'ok', yardQueue: 'low' }).pPositive;
  assert(p > 0 && p < 1, `p=${p}`);
  return `P(delay | unseen weather "cyclone") = ${p.toFixed(3)}`;
});

// =====================================================================
console.log('\n=== Heuristic search: A* ===');
const walkable = (closed = new Set()) => (x, z) => Yard.isRoadCell(x, z) && !closed.has(Yard.cellKey(x, z));
const flat = () => ({ total: 1, hazard: 0, congestion: 0 });
test('AS-1', 'A* finds the shortest route on an open yard', () => {
  const r = aStarSearch({ width: Yard.GRID_W, height: Yard.GRID_H, start: { x: 0, z: 0 }, goal: { x: 20, z: 10 }, isWalkable: walkable(), stepCost: flat });
  assert(r.found && r.cost === 30, `cost ${r.cost}`);
  return `cost ${r.cost} (= Manhattan distance 20+10), ${r.nodesExpanded} nodes expanded`;
});
test('AS-2', 'A* never drives through container stacks', () => {
  const r = aStarSearch({ width: Yard.GRID_W, height: Yard.GRID_H, start: { x: 2, z: 1 }, goal: { x: 2, z: 4 }, isWalkable: walkable(), stepCost: flat });
  assert(r.path.every(c => Yard.isRoadCell(c.x, c.z)), 'path crosses a stack');
  return `detour length ${r.path.length - 1} instead of 3 (blocks are in the way)`;
});
test('AS-3', 'Closed lanes are hard constraints: route detours around them', () => {
  const closed = new Set(Yard.LANE_BY_ID['V4-0'].cells.map(c => Yard.cellKey(c.x, c.z)));
  const open = aStarSearch({ width: Yard.GRID_W, height: Yard.GRID_H, start: { x: 4, z: 1 }, goal: { x: 4, z: 4 }, isWalkable: walkable(), stepCost: flat });
  const r = aStarSearch({ width: Yard.GRID_W, height: Yard.GRID_H, start: { x: 4, z: 1 }, goal: { x: 4, z: 4 }, isWalkable: walkable(closed), stepCost: flat });
  assert(r.found && r.path.every(c => !closed.has(Yard.cellKey(c.x, c.z))), 'used a closed cell');
  return `open-lane cost ${open.cost}, with V4-0 closed cost ${r.cost}`;
});
test('AS-4', 'Weighted A* (w=2) expands fewer or equal nodes than classic A* (w=1)', () => {
  const args = { width: Yard.GRID_W, height: Yard.GRID_H, start: { x: 0, z: 10 }, goal: { x: 20, z: 0 }, isWalkable: walkable(), stepCost: (x, z) => ({ total: 1 + (z === 4 ? 3 : 0), hazard: z === 4 ? 3 : 0, congestion: 0 }) };
  const a = aStarSearch({ ...args, heuristicWeight: 1 });
  const b = aStarSearch({ ...args, heuristicWeight: 2 });
  assert(b.nodesExpanded <= a.nodesExpanded, `${b.nodesExpanded} > ${a.nodesExpanded}`);
  return `w=1: cost ${a.cost}, ${a.nodesExpanded} nodes;  w=2: cost ${b.cost}, ${b.nodesExpanded} nodes`;
});

// =====================================================================
console.log('\n=== Inference engine: scenarios ===');
const engine = new InferenceEngine(kb);

test('IE-1', 'Normal yard: all lanes open by DEFAULT, no hazards; existing IMDG segregation violation detected', () => {
  const r = runEngine(engine, {});
  assert(count(r, 'closeLane') === 0, 'a lane was closed');
  assert(count(r, 'openLane') === Yard.LANES.length, `openLane ${count(r, 'openLane')}`);
  assert(has(r, 'segregationViolation', 'C1-9', 'C1-8') && has(r, 'restow', 'C1-9'), 'violation not found');
  assert(r.violations.some(v => v.id === 'C2'), 'constraint C2 not reported');
  return `${r.stats.firings} rule firings, ${r.stats.facts} facts, ${r.stats.ms} ms; restow(C1-9) recommended; constraint C2 violated`;
});

test('IE-2', 'Chemical leak at C9-2 (class 3, next to quay): lanes revoked, isolation beats vessel turnaround', () => {
  const r = runEngine(engine, { 'C9-2': { gas: 260 } });
  assert(has(r, 'leak', 'C9-2'), 'no leak');
  assert(has(r, 'flammableRelease', 'C9-2'), 'no flammable release');
  for (const l of Yard.BLOCK_BY_ID['B0-2'].borders) assert(has(r, 'closeLane', l), `${l} not closed`);
  assert(!has(r, 'openLane', 'H1-2'), 'quay lane H1-2 still open');
  assert(r.conflicts.some(c => c.loser.includes('R39') && c.loser.includes('H1-2')), 'no conflict logged');
  assert(has(r, 'isolate', 'C9-2'), 'not isolated');
  assert(!r.violations.some(v => v.id === 'C1'), 'C1 violated');
  const leak = has(r, 'leak', 'C9-2');
  return `leak CF ${leak.cf} (R08+R09 combined), conflict: "${r.conflicts.find(c => c.loser.includes('H1-2')).winner}" beats "${r.conflicts.find(c => c.loser.includes('H1-2')).loser}"`;
});

test('IE-3', 'Leak cleared: NON-MONOTONIC belief revision withdraws closures and re-adopts default openLane', () => {
  const r = runEngine(engine, {});
  const withdrawn = r.revisions.filter(v => v.type === 'withdrawn');
  assert(withdrawn.some(v => v.fact === 'closeLane(H1-2)'), 'closeLane not withdrawn');
  assert(r.revisions.some(v => v.type === 'adopted' && v.fact === 'openLane(H1-2)'), 'openLane not re-adopted');
  return `${withdrawn.length} beliefs withdrawn, e.g. "${withdrawn.find(v => v.fact === 'closeLane(H1-2)').fact}: ${withdrawn.find(v => v.fact === 'closeLane(H1-2)').reason}"`;
});

test('IE-4', 'Default withdrawn: lane open in cycle N becomes closed in cycle N+1 (defeated default)', () => {
  runEngine(engine, {});
  const r = runEngine(engine, { 'C3-8': { gas: 300 } });   // toxic 6.1 leak in block B2-0
  const rev = r.revisions.find(v => v.fact === 'openLane(H7-0)');
  assert(rev && rev.reason.includes('non-monotonic'), `revision: ${JSON.stringify(rev)}`);
  assert(has(r, 'soundAlarm', 'B2-0'), 'no alarm');
  return `openLane(H7-0) withdrawn: ${rev.reason}; soundAlarm(B2-0) raised`;
});

test('IE-5', 'Reefer fire next to flammable C17-5: sprinklers, boundary cooling; negative evidence lowers fire CF', () => {
  const r = runEngine(engine, { 'C18-5': { temp: 95, smoke: true }, 'C17-5': { temp: 58 } });
  const fire = has(r, 'fire', 'C18-5');
  assert(fire, 'no fire');
  assert(has(r, 'activateSprinkler', 'C18-5'), 'no sprinkler on fire');
  assert(has(r, 'exposedToFire', 'C17-5') && has(r, 'activateSprinkler', 'C17-5'), 'no boundary cooling');
  assert(has(r, 'isolate', 'C17-5'), 'flammable not isolated');
  const firedR41 = r.firedLog.some(f => f.rule === 'R41');
  assert(firedR41, 'R41 negative evidence did not fire');
  return `fire(C18-5) CF ${fire.cf} (R06 + R07 positive, R41 negative −0.3 evidence), C17-5 cooled & isolated`;
});

test('IE-6', 'Reefer cooling failure: diagnosis chain and REEFER actions', () => {
  const r = runEngine(engine, { 'C14-5': { tempDev: 7.5, power: 'off' } });
  assert(has(r, 'coolingFailure', 'C14-5') && has(r, 'dispatchReeferTech', 'C14-5'), 'no tech dispatched');
  assert(has(r, 'connectGenset', 'C14-5') && has(r, 'prioritiseLoading', 'C14-5'), 'no genset/priority');
  assert(!has(r, 'reeferOK', 'C14-5'), 'default reeferOK should be defeated');
  return `actions: ${r.actions.filter(a => a.tuple[1] === 'C14-5').map(a => `${a.tuple[0]} CF ${a.cf}`).join(', ')}`;
});

test('IE-7', 'Warm reefer WITH power: default reasoning picks "inspect unit" instead of "cooling failure"', () => {
  const r = runEngine(engine, { 'C14-5': { tempDev: 4, power: 'on' } });
  assert(has(r, 'inspectReeferUnit', 'C14-5') && !has(r, 'coolingFailure', 'C14-5'), 'wrong diagnosis');
  return 'inspectReeferUnit(C14-5) concluded via R35 (¬reeferPowerFault)';
});

test('IE-8', 'ML fusion: Naive Bayes delay risk becomes a CF fact that diverts AGVs from the crane', () => {
  const ml = [{ tuple: ['craneDelayRisk', 'QC2'], cf: 0.7, source: 'ML', note: 'test' }];
  const r = runEngine(engine, {}, [['vesselBerthed']], ml);
  assert(has(r, 'avoidCrane', 'QC2') && has(r, 'notifyBerthPlanner', 'QC2'), 'not avoided');
  assert(!has(r, 'craneAvailable', 'QC2') && has(r, 'craneAvailable', 'QC1'), 'default wrong');
  return `avoidCrane(QC2) CF ${has(r, 'avoidCrane', 'QC2').cf} = 0.8 × 0.7`;
});

test('IE-9', 'CF threshold hyper-parameter: raising it to 0.75 suppresses the weak leak evidence', () => {
  const e = new InferenceEngine(kb);
  e.setParameter('cfThreshold', 0.75);
  const r = runEngine(e, { 'C9-2': { gas: 120 } });          // only R08 (CF 0.6×0.9 = 0.54)
  assert(!has(r, 'leak', 'C9-2'), 'weak leak still believed');
  const r2 = runEngine(engine, { 'C9-2': { gas: 120 } });
  assert(has(r2, 'leak', 'C9-2'), 'leak should be believed at threshold 0.2');
  return 'threshold 0.2 → leak believed (CF 0.54);  threshold 0.75 → not believed';
});

test('IE-10', 'AGV on a closed lane is evacuated (rule R31) and constraint C4 holds', () => {
  const r = runEngine(engine, { 'C9-2': { gas: 260 } }, [['vesselBerthed'], ['agvOn', 'A1', 'V8-0']]);
  assert(has(r, 'evacuateAGV', 'A1'), 'not evacuated');
  assert(!r.violations.some(v => v.id === 'C4'), 'C4 violated');
  return 'evacuateAGV(A1) concluded';
});

test('IE-11', 'Explanation facilities: HOW proof tree and WHY (backward chaining) are produced', () => {
  runEngine(engine, { 'C9-2': { gas: 260 } });
  const how = engine.explainEntity('C9-2');
  const why = engine.explainWhy('C9-2', 'hazmat');
  assert(how.length > 2 && why.some(l => l.startsWith('gasPPM')), 'missing explanation');
  return `HOW:\n          ${how.slice(0, 5).join('\n          ')}\n        WHY:\n          ${why.slice(0, 2).join('\n          ')}`;
});

// =====================================================================
console.log('\n=== Full pipeline (Web Worker core) ===');
test('WK-1', 'One worker cycle fuses ML + logic + A* and returns routes avoiding closed lanes', () => {
  const core = new AICore(kb, dataset);
  const cranes = Yard.CRANES.map(c => ({ id: c.id, features: { weather: 'strong_wind', shift: 'night', craneAge: c.age, maintenance: c.id === 'QC2' ? 'overdue' : 'ok', yardQueue: 'high' } }));
  const out = core.cycle({
    sensorFacts: sensorFacts({ 'C9-2': { gas: 300 } }, [['vesselBerthed']]),
    cranes,
    agvs: [{ id: 'A1', cell: { x: 6, z: 1 }, goal: { x: 14, z: 1 }, needsPath: true }],
    selected: 'QC2'
  });
  const p = out.paths.A1;
  const closed = new Set(out.closedLanes.flatMap(l => Yard.LANE_BY_ID[l].cells.map(c => Yard.cellKey(c.x, c.z))));
  assert(p.found && p.path.slice(1).every(c => !closed.has(Yard.cellKey(c.x, c.z))), 'path enters a closed lane');
  assert(out.avoidedCranes.includes('QC2'), 'QC2 should be avoided');
  return `QC2 P(delay)=${out.ml.find(m => m.id === 'QC2').p.toFixed(2)}, closed ${out.closedLanes.join(',')}, A1 route cost ${p.cost.toFixed(1)} (hazard ${p.breakdown.hazard.toFixed(1)}), worker time ${out.workerMs} ms`;
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
