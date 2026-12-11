// =====================================================================
// MLModel.js  —  PILLAR 2: client-side Machine Learning + Heuristic Search
// ---------------------------------------------------------------------
// Two genuine AI algorithms written in plain JavaScript (no libraries):
//
//   1. NaiveBayes   – a categorical Naive Bayes classifier that predicts
//                     whether a quay crane will be DELAYED, trained on
//                     crane telemetry (data/crane_telemetry.json).
//
//   2. aStarSearch  – A* heuristic path-finding on the yard grid with
//                     dynamic edge weights (hazard + congestion costs).
//
// Nothing here touches the 3D scene or the DOM. It is pure computation,
// so it can run inside the Web Worker and be unit-tested in Node.
// =====================================================================

// ---------------------------------------------------------------------
// Small deterministic random generator (so results are repeatable)
// ---------------------------------------------------------------------
export function seededRandom(seed) {
  let s = seed >>> 0;
  return function mulberry32() {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Shuffle a copy of the rows and split them into training and test sets. */
export function trainTestSplit(rows, testRatio = 0.2, seed = 7) {
  const rand = seededRandom(seed);
  const shuffled = [...rows];
  for (let i = shuffled.length - 1; i > 0; i--) {          // Fisher–Yates shuffle
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const nTest = Math.round(rows.length * testRatio);
  return { test: shuffled.slice(0, nTest), train: shuffled.slice(nTest) };
}

// =====================================================================
// 1. NAIVE BAYES  (categorical features, Laplace smoothing)
// ---------------------------------------------------------------------
//   P(class | x)  ∝  P(class) · Π P(x_i | class)
//
//   P(class)        = (count(class) + α) / (N + α·K)
//   P(x_i=v | class) = (count(v, class) + α) / (count(class) + α·V_i)
//
//   α  (alpha) is the Laplace smoothing HYPER-PARAMETER. It stops a value
//   that never appeared with a class from forcing the probability to zero.
// =====================================================================
export class NaiveBayes {
  constructor({ alpha = 1 } = {}) {
    this.alpha = alpha;
  }

  /**
   * @param rows      array of objects, e.g. {weather:'rain', shift:'night', ..., delayed:'yes'}
   * @param features  names of the input columns
   * @param labelKey  name of the output column
   * @param positive  the label value we call "positive" (here: 'yes' = delayed)
   */
  train(rows, features, labelKey, positive = 'yes') {
    this.features = features;
    this.labelKey = labelKey;
    this.positive = positive;
    this.classes = [...new Set(rows.map(r => r[labelKey]))].sort();
    this.negative = this.classes.find(c => c !== positive);
    this.N = rows.length;

    // all possible values of every feature
    this.values = {};
    for (const f of features) this.values[f] = [...new Set(rows.map(r => r[f]))].sort();

    // count everything once
    this.classCounts = {};
    this.counts = {};                          // counts[class][feature][value]
    for (const c of this.classes) {
      this.classCounts[c] = 0;
      this.counts[c] = {};
      for (const f of features) {
        this.counts[c][f] = {};
        for (const v of this.values[f]) this.counts[c][f][v] = 0;
      }
    }
    for (const r of rows) {
      const c = r[labelKey];
      this.classCounts[c]++;
      for (const f of features) this.counts[c][f][r[f]]++;
    }
    return this;
  }

  prior(c) {
    return (this.classCounts[c] + this.alpha) / (this.N + this.alpha * this.classes.length);
  }

  likelihood(feature, value, c) {
    const count = this.counts[c][feature][value] ?? 0;   // unseen value -> 0 (smoothing rescues it)
    return (count + this.alpha) / (this.classCounts[c] + this.alpha * this.values[feature].length);
  }

  /**
   * Predict one example.
   * Returns the probability of the positive class AND a per-feature explanation:
   *   logRatio = ln( P(v|delayed) / P(v|on-time) )
   *   > 0 pushes towards "delayed", < 0 pushes towards "on time".
   * This is the "ML feature importance" shown on the 3D XAI board.
   */
  predict(x) {
    const logPost = {};
    for (const c of this.classes) {
      logPost[c] = Math.log(this.prior(c));
      for (const f of this.features) logPost[c] += Math.log(this.likelihood(f, x[f], c));
    }
    // turn log scores into probabilities (softmax, numerically safe)
    const maxLog = Math.max(...Object.values(logPost));
    let total = 0;
    const probs = {};
    for (const c of this.classes) { probs[c] = Math.exp(logPost[c] - maxLog); total += probs[c]; }
    for (const c of this.classes) probs[c] /= total;

    const contributions = this.features.map(f => ({
      feature: f,
      value: x[f],
      logRatio: Math.log(this.likelihood(f, x[f], this.positive) / this.likelihood(f, x[f], this.negative))
    }));
    return {
      label: probs[this.positive] >= 0.5 ? this.positive : this.negative,
      pPositive: probs[this.positive],
      probabilities: probs,
      priorLogRatio: Math.log(this.prior(this.positive) / this.prior(this.negative)),
      contributions
    };
  }

  /** Accuracy, precision, recall, F1 and the confusion matrix on a labelled set. */
  evaluate(rows) {
    let tp = 0, fp = 0, tn = 0, fn = 0;
    for (const r of rows) {
      const predicted = this.predict(r).label === this.positive;
      const actual = r[this.labelKey] === this.positive;
      if (predicted && actual) tp++;
      else if (predicted && !actual) fp++;
      else if (!predicted && !actual) tn++;
      else fn++;
    }
    const n = rows.length;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    const positives = rows.filter(r => r[this.labelKey] === this.positive).length;
    return {
      n,
      accuracy: n ? (tp + tn) / n : 0,
      precision,
      recall,
      f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
      baseline: n ? Math.max(positives, n - positives) / n : 0,   // "always guess the majority class"
      confusion: { tp, fp, tn, fn }
    };
  }

  /**
   * GLOBAL feature importance: mutual information I(Feature; Label) in bits,
   * computed from the training counts. Higher = the feature tells us more
   * about delays.
   */
  mutualInformation() {
    return this.features.map(f => {
      let mi = 0;
      for (const v of this.values[f]) {
        const nV = this.classes.reduce((s, c) => s + this.counts[c][f][v], 0);
        for (const c of this.classes) {
          const nVC = this.counts[c][f][v];
          if (!nVC) continue;
          const pVC = nVC / this.N;
          mi += pVC * Math.log2(pVC / ((nV / this.N) * (this.classCounts[c] / this.N)));
        }
      }
      return { feature: f, mi };
    }).sort((a, b) => b.mi - a.mi);
  }
}

// =====================================================================
// 2. A* HEURISTIC SEARCH on a 2D grid
// ---------------------------------------------------------------------
//   f(n) = g(n) + w · h(n)
//     g(n) = actual cost from the start to n
//     h(n) = Manhattan distance from n to the goal (admissible because
//            every step costs at least 1)
//     w    = heuristic weight HYPER-PARAMETER (w = 1 is classic optimal A*;
//            w > 1 is "weighted A*": faster but may give longer routes)
//
//   Step cost of entering a cell = 1 (distance) + hazard cost + congestion cost.
//   These DYNAMIC EDGE WEIGHTS come from the symbolic logic layer
//   (hazard zones, closed lanes) and from the positions of other AGVs.
// =====================================================================
const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/**
 * @param o.width, o.height   grid size
 * @param o.start, o.goal     {x, z}
 * @param o.isWalkable(x,z)   false for container stacks and CLOSED lanes (hard constraints)
 * @param o.stepCost(x,z)     returns {total, hazard, congestion}; total >= 1 (soft costs)
 * @param o.heuristicWeight   w
 */
export function aStarSearch({ width, height, start, goal, isWalkable, stepCost, heuristicWeight = 1 }) {
  const key = (x, z) => `${x},${z}`;
  const h = (x, z) => Math.abs(x - goal.x) + Math.abs(z - goal.z);

  const startKey = key(start.x, start.z);
  const goalKey = key(goal.x, goal.z);
  const open = [{ x: start.x, z: start.z, g: 0, f: heuristicWeight * h(start.x, start.z) }];
  const gScore = new Map([[startKey, 0]]);
  const cameFrom = new Map();
  const closed = new Set();
  let nodesExpanded = 0;

  while (open.length > 0) {
    // take the open node with the smallest f (a linear scan is fine for a 231-cell yard)
    let best = 0;
    for (let i = 1; i < open.length; i++) if (open[i].f < open[best].f) best = i;
    const current = open.splice(best, 1)[0];
    const currentKey = key(current.x, current.z);
    if (closed.has(currentKey)) continue;          // already expanded with a cheaper cost
    closed.add(currentKey);
    nodesExpanded++;

    if (currentKey === goalKey) {
      // rebuild the path by walking the cameFrom links backwards
      const path = [{ x: current.x, z: current.z }];
      let k = currentKey;
      while (cameFrom.has(k)) {
        k = cameFrom.get(k);
        const [x, z] = k.split(',').map(Number);
        path.unshift({ x, z });
      }
      // break the total cost into its parts, for the XAI board
      const breakdown = { distance: 0, hazard: 0, congestion: 0 };
      for (const cell of path.slice(1)) {
        const c = stepCost(cell.x, cell.z);
        breakdown.distance += 1;
        breakdown.hazard += c.hazard;
        breakdown.congestion += c.congestion;
      }
      return { found: true, path, cost: current.g, breakdown, nodesExpanded };
    }

    for (const [dx, dz] of DIRECTIONS) {
      const nx = current.x + dx, nz = current.z + dz;
      if (nx < 0 || nz < 0 || nx >= width || nz >= height) continue;
      if (!isWalkable(nx, nz)) continue;
      const nKey = key(nx, nz);
      if (closed.has(nKey)) continue;
      const g = current.g + stepCost(nx, nz).total;
      if (g < (gScore.get(nKey) ?? Infinity)) {
        gScore.set(nKey, g);
        cameFrom.set(nKey, currentKey);
        open.push({ x: nx, z: nz, g, f: g + heuristicWeight * h(nx, nz) });
      }
    }
  }
  return { found: false, path: [], cost: Infinity, breakdown: null, nodesExpanded };
}
