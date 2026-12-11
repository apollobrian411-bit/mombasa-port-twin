// =====================================================================
// worker.js  —  the AI "brain" running in a WEB WORKER (background thread)
// ---------------------------------------------------------------------
// Why a Web Worker?  Training, rule matching and A* search are heavy.
// If they ran on the main thread, the 3D animation would stutter.
// In a worker they run in parallel, so the scene keeps ~60 FPS.
//
// One reasoning CYCLE (every 0.5 s) does the neuro-symbolic pipeline:
//
//   sensor facts ──► 1. Naive Bayes predicts crane delays (NEURO / ML)
//                    2. ML probabilities become CF facts
//                    3. Forward-chaining inference over kb.json (SYMBOLIC)
//                    4. Logic conclusions become A* edge weights
//                    5. A* plans AGV routes (SEARCH)
//                    6. Explanations (WHY / HOW) for the XAI board
//               ◄── result message back to the main thread
// =====================================================================
import { NaiveBayes, trainTestSplit, aStarSearch } from './MLModel.js';
import { InferenceEngine } from './InferenceEngine.js';
import * as Yard from './YardLayout.js';

export class AICore {
  constructor(kb, dataset) {
    this.kb = kb;
    this.dataset = dataset;
    this.hyper = { ...kb.hyperparameters };
    this.engine = new InferenceEngine(kb);
    this.staticFacts = Yard.staticFacts().map(tuple => ({ tuple, cf: 1, source: 'static' }));
    this.paths = {};            // agvId -> latest A* result
    this.signature = '';        // changes when the search constraints change -> replan
    this.train();
  }

  // ------------------------------------------------------------ ML ----
  train() {
    const { train, test } = trainTestSplit(this.dataset.rows, this.hyper.testRatio, this.hyper.seed);
    this.nb = new NaiveBayes({ alpha: this.hyper.alpha })
      .train(train, this.dataset.features, this.dataset.label, this.dataset.positive);
    this.metrics = {
      trainSize: train.length,
      test: this.nb.evaluate(test),
      train: this.nb.evaluate(train),
      mutualInformation: this.nb.mutualInformation(),
      alpha: this.hyper.alpha
    };
  }

  mlSummary() {
    return this.metrics;
  }

  /** Update thresholds (logic) or hyper-parameters (ML / search) live. */
  setParams(params) {
    let retrain = false;
    for (const [name, value] of Object.entries(params)) {
      if (name in this.engine.params) this.engine.setParameter(name, value);
      if (name in this.hyper) {
        if (['alpha', 'testRatio', 'seed'].includes(name) && this.hyper[name] !== value) retrain = true;
        this.hyper[name] = value;
      }
    }
    if (retrain) this.train();
  }

  // --------------------------------------------------- one AI cycle ----
  cycle(msg) {
    const t0 = performance.now();

    // 1 + 2. NEURO: Naive Bayes crane-delay prediction -> CF facts
    const ml = msg.cranes.map(c => {
      const prediction = this.nb.predict(c.features);
      const cf = 2 * prediction.pPositive - 1;          // map probability [0,1] to CF [-1,1]
      return { id: c.id, features: c.features, p: prediction.pPositive, cf, contributions: prediction.contributions };
    });
    const mlFacts = ml.filter(m => m.cf > 0).map(m => ({
      tuple: ['craneDelayRisk', m.id],
      cf: m.cf,
      source: 'ML',
      note: `Naive Bayes P(delay)=${m.p.toFixed(2)} → CF=2p−1=${m.cf.toFixed(2)}`
    }));

    // sensor facts get their CF from the sensor's reliability in kb.json
    const sensorFacts = msg.sensorFacts.map(tuple => ({
      tuple,
      cf: this.kb.sensors[tuple[0]]?.reliability ?? 1,
      source: 'sensor'
    }));

    // 3. SYMBOLIC: forward chaining with conflict resolution
    const result = this.engine.run([...this.staticFacts, ...sensorFacts, ...mlFacts]);

    // 4. Logic conclusions -> search constraints
    const believedActions = (pred) => result.actions.filter(a => a.tuple[0] === pred);
    const closedLanes = believedActions('closeLane').map(a => a.tuple[1]);
    const avoidedCranes = believedActions('avoidCrane').map(a => a.tuple[1]);
    const hazardBlocks = result.beliefs.filter(b => b.tuple[0] === 'hazardBlock')
      .map(b => ({ id: b.tuple[1], cf: b.cf, cells: Yard.BLOCK_BY_ID[b.tuple[1]].cells }));

    // 5. SEARCH: A* for every AGV that needs a route (or all, if the world changed)
    const paths = this.planRoutes(msg.agvs, closedLanes, hazardBlocks);

    // 6. XAI explanations for the entity the user clicked
    let explanation = null;
    if (msg.selected) {
      const kind = Yard.CONTAINER_BY_ID[msg.selected]?.cargo || (msg.selected.startsWith('QC') ? 'crane' : 'agv');
      explanation = {
        entity: msg.selected,
        kind,
        how: this.engine.explainEntity(msg.selected),
        why: this.engine.explainWhy(msg.selected, kind)
      };
    }

    return {
      ...result,
      ml,
      closedLanes,
      avoidedCranes,
      hazardBlocks: hazardBlocks.map(h => ({ id: h.id, cf: h.cf })),
      paths,
      explanation,
      workerMs: Math.round((performance.now() - t0) * 10) / 10
    };
  }

  // ------------------------------------------------ A* route planning ----
  planRoutes(agvs, closedLanes, hazardBlocks) {
    const closedCells = new Set();
    for (const id of closedLanes) for (const c of Yard.LANE_BY_ID[id].cells) closedCells.add(Yard.cellKey(c.x, c.z));

    // replan everybody when the constraints or the tuning change
    const signature = JSON.stringify([closedLanes, hazardBlocks.map(h => [h.id, h.cf]),
      this.hyper.heuristicWeight, this.hyper.hazardPenalty, this.hyper.congestionWeight, this.hyper.hazardRadius]);
    const worldChanged = signature !== this.signature;
    this.signature = signature;

    const out = {};
    for (const agv of agvs) {
      if (!agv.goal) continue;
      if (!agv.needsPath && !worldChanged) continue;

      // congestion: how many OTHER AGVs plan to use each cell
      const usage = new Map();
      for (const [id, p] of Object.entries(this.paths)) {
        if (id === agv.id || !p.found) continue;
        for (const c of p.path) usage.set(Yard.cellKey(c.x, c.z), (usage.get(Yard.cellKey(c.x, c.z)) || 0) + 1);
      }

      const { hazardPenalty, hazardRadius, congestionWeight, heuristicWeight } = this.hyper;
      const stepCost = (x, z) => {
        let hazard = 0;
        for (const hb of hazardBlocks) {
          const d = Math.min(...hb.cells.map(c => Math.abs(c.x - x) + Math.abs(c.z - z)));
          if (d <= hazardRadius) hazard += hazardPenalty * hb.cf * (1 - d / (hazardRadius + 1));
        }
        const congestion = congestionWeight * (usage.get(Yard.cellKey(x, z)) || 0);
        return { total: 1 + hazard + congestion, hazard, congestion };
      };

      const result = aStarSearch({
        width: Yard.GRID_W,
        height: Yard.GRID_H,
        start: agv.cell,
        goal: agv.goal,
        isWalkable: (x, z) => Yard.isRoadCell(x, z) && !closedCells.has(Yard.cellKey(x, z)),
        stepCost,
        heuristicWeight
      });
      result.goal = agv.goal;
      this.paths[agv.id] = result;
      out[agv.id] = result;
    }
    return out;
  }
}

// ---------------------------------------------------------------------
// Worker message handling (only runs inside a real Web Worker, so this
// file can also be imported by the Node.js tests).
// ---------------------------------------------------------------------
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let core = null;
  self.onmessage = (event) => {
    const msg = event.data;
    try {
      if (msg.type === 'init') {
        core = new AICore(msg.kb, msg.dataset);
        if (msg.params) core.setParams(msg.params);
        self.postMessage({ type: 'ready', ml: core.mlSummary(), rules: msg.kb.rules.length });
      } else if (msg.type === 'params') {
        core.setParams(msg.params);
        self.postMessage({ type: 'params-ok', ml: core.mlSummary() });
      } else if (msg.type === 'cycle') {
        self.postMessage({ type: 'result', ...core.cycle(msg) });
      }
    } catch (err) {
      self.postMessage({ type: 'error', message: err.message, stack: err.stack });
    }
  };
}
