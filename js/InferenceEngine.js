// =====================================================================
// InferenceEngine.js  —  PILLAR 3: Hybrid Forward-Chaining Inference
// ---------------------------------------------------------------------
// A small production-rule engine (in the style of CLIPS / MYCIN).
//
//  * WORKING MEMORY (WM): facts written as tuples, e.g. ["leak", "C9-2"].
//    Every fact has a Certainty Factor (CF) in [-1, 1].
//      - static facts come from the yard map          (CF = 1)
//      - sensor facts come from the simulation        (CF = sensor reliability)
//      - ML facts come from Naive Bayes               (CF = 2p - 1)
//
//  * RULES come from kb.json. A rule is "IF conditions THEN conclusions".
//    Conditions can use variables (?c, ?l), so a rule is a First-Order
//    Predicate Logic formula, e.g.
//        ∀c,b  fire(c) ∧ inBlock(c,b) → hazardBlock(b)
//    Special conditions:
//        ["test", "?v", ">", "$fireTemp"]  numeric test ($ = kb parameter)
//        ["not", "closeLane", "?l"]        negation-as-failure (DEFAULT logic)
//
//  * FORWARD CHAINING: match all rules -> build the AGENDA -> pick ONE
//    activation with the CONFLICT-RESOLUTION strategy -> fire it -> repeat
//    until nothing new can fire (a "fixpoint").
//
//  * NON-MONOTONIC REASONING: a conclusion that relied on "not X" is
//    WITHDRAWN as soon as X becomes believed (truth maintenance), and the
//    engine reports these BELIEF REVISIONS between reasoning cycles.
//
//  * EXPLANATION: explainHow() builds a proof tree, explainWhy() uses
//    BACKWARD CHAINING over the rule graph to say why a sensor is queried.
//
// The engine never touches the 3D scene: it only returns data. That keeps
// the logic layer cleanly separated from the A-Frame layer.
// =====================================================================

/** MYCIN rule for combining two certainty factors that support the same fact. */
export function combineCF(a, b) {
  if (a >= 0 && b >= 0) return a + b * (1 - a);
  if (a < 0 && b < 0) return a + b * (1 + a);
  return (a + b) / (1 - Math.min(Math.abs(a), Math.abs(b)));
}

const isVariable = t => typeof t === 'string' && t.startsWith('?');
const round2 = n => Math.round(n * 100) / 100;

/** Pretty print a fact tuple:  ["leak","C9-2"] -> "leak(C9-2)" */
export function formatFact(tuple) {
  return tuple.length === 1 ? tuple[0] : `${tuple[0]}(${tuple.slice(1).join(', ')})`;
}

export class InferenceEngine {
  constructor(kb) {
    this.kb = kb;
    this.params = { ...kb.parameters };
    // give every rule its priority (salience) from its category + its specificity
    this.rules = kb.rules.map((r, order) => ({
      ...r,
      order,
      priority: kb.categories[r.category] ?? 0,
      specificity: r.if.length
    }));
    this.ruleById = Object.fromEntries(this.rules.map(r => [r.id, r]));
    this.actionSet = new Set(kb.actions);
    this.previousBeliefs = new Map();   // beliefs from the last cycle (for belief revision)
    this.revisionLog = [];              // recent belief revisions, newest first
    this.cycleCount = 0;
  }

  setParameter(name, value) {
    this.params[name] = value;
  }

  // ===================================================================
  // WORKING MEMORY
  // ===================================================================
  keyOf(tuple) { return tuple.join('|'); }

  resetWorkingMemory() {
    this.wm = new Map();       // key -> fact {tuple, key, cf, source, supports[], time, note}
    this.index = new Map();    // "pred" and "pred|firstArg" -> Set of fact keys (fast matching)
    this.clock = 0;            // recency counter
    this.firedLog = [];
    this.conflicts = [];
    this.retractions = [];
  }

  addToIndex(fact) {
    for (const k of [fact.tuple[0], `${fact.tuple[0]}|${fact.tuple[1]}`]) {
      if (!this.index.has(k)) this.index.set(k, new Set());
      this.index.get(k).add(fact.key);
    }
  }

  removeFromIndex(fact) {
    for (const k of [fact.tuple[0], `${fact.tuple[0]}|${fact.tuple[1]}`]) this.index.get(k)?.delete(fact.key);
  }

  /** A fact only counts as TRUE if its CF reaches the threshold (a viva hyper-parameter). */
  believed(fact) {
    return !!fact && fact.cf >= this.params.cfThreshold;
  }

  /** Base facts: static yard facts, sensor readings, ML predictions. */
  assertBase(tuple, cf = 1, source = 'sensor', note = '') {
    const key = this.keyOf(tuple);
    const fact = { tuple, key, cf, source, note, supports: [], time: ++this.clock };
    this.wm.set(key, fact);
    this.addToIndex(fact);
  }

  /** Derived facts: concluded by a rule. Several rules may support the same fact. */
  assertDerived(tuple, cf, support) {
    const key = this.keyOf(tuple);
    let fact = this.wm.get(key);
    const wasBelieved = this.believed(fact);
    if (!fact) {
      fact = { tuple, key, cf, source: 'derived', note: '', supports: [support], time: ++this.clock };
      this.wm.set(key, fact);
      this.addToIndex(fact);
    } else {
      fact.supports.push(support);
      fact.cf = combineCF(fact.cf, cf);    // independent evidence strengthens (or weakens) belief
      fact.time = ++this.clock;
    }
    // NON-MONOTONIC STEP: a newly believed fact can defeat default assumptions
    if (!wasBelieved && this.believed(fact)) this.defeatDefaults(key);
  }

  /**
   * Truth maintenance for defaults: every conclusion that was supported by
   * "not <key>" loses that support. If it has no support left, it is withdrawn.
   */
  defeatDefaults(key) {
    for (const fact of [...this.wm.values()]) {
      if (fact.source !== 'derived') continue;
      const before = fact.supports.length;
      fact.supports = fact.supports.filter(s => !s.negs.includes(key));
      if (fact.supports.length === before) continue;
      if (fact.supports.length === 0) {
        this.retract(fact.key, `default assumption "not ${formatFact(key.split('|'))}" was defeated`);
      } else {
        fact.cf = fact.supports.reduce((acc, s) => combineCF(acc, s.cf), 0);
      }
    }
  }

  /** Remove a fact and (recursively) everything that depended only on it. */
  retract(key, reason) {
    const fact = this.wm.get(key);
    if (!fact) return;
    this.wm.delete(key);
    this.removeFromIndex(fact);
    this.retractions.push({ fact: formatFact(fact.tuple), reason });
    for (const other of [...this.wm.values()]) {
      if (other.source !== 'derived') continue;
      const before = other.supports.length;
      other.supports = other.supports.filter(s => !s.premises.includes(key));
      if (other.supports.length === before) continue;
      if (other.supports.length === 0) this.retract(other.key, `lost its support: ${formatFact(fact.tuple)} was retracted`);
      else other.cf = other.supports.reduce((acc, s) => combineCF(acc, s.cf), 0);
    }
  }

  // ===================================================================
  // PATTERN MATCHING (unification of rule conditions with facts)
  // ===================================================================

  /** Replace variables in a pattern with their bound values. */
  substitute(pattern, bindings) {
    return pattern.map(t => (isVariable(t) && t in bindings ? bindings[t] : t));
  }

  /** Try to match one pattern against one fact; returns new bindings or null. */
  unify(pattern, tuple, bindings) {
    if (pattern.length !== tuple.length || pattern[0] !== tuple[0]) return null;
    let b = bindings;
    for (let i = 1; i < pattern.length; i++) {
      const p = pattern[i], v = tuple[i];
      if (isVariable(p)) {
        if (p in b) { if (b[p] !== v) return null; }
        else b = { ...b, [p]: v };
      } else if (p !== v) return null;
    }
    return b;
  }

  /** Resolve a test operand: variable, $parameter or literal. */
  resolve(term, bindings) {
    if (isVariable(term)) return bindings[term];
    if (typeof term === 'string' && term.startsWith('$')) return this.params[term.slice(1)];
    return term;
  }

  evalTest([, left, op, right], bindings) {
    const a = this.resolve(left, bindings), b = this.resolve(right, bindings);
    switch (op) {
      case '>': return a > b;
      case '>=': return a >= b;
      case '<': return a < b;
      case '<=': return a <= b;
      case '==': return a === b;
      case '!=': return a !== b;
      default: throw new Error(`Unknown test operator ${op}`);
    }
  }

  /** Facts that could match a pattern (uses the first-argument index when possible). */
  candidates(pattern, bindings) {
    if (pattern.length > 1) {
      const first = this.substitute([pattern[1]], bindings)[0];
      if (!isVariable(first)) return this.index.get(`${pattern[0]}|${first}`) || [];
    }
    return this.index.get(pattern[0]) || [];
  }

  /**
   * Generator that yields every way the list of conditions can be satisfied.
   * Each result = {bindings, premises}. Premises remember which facts were
   * used (for CF calculation, truth maintenance and HOW explanations).
   */
  *match(conditions, i = 0, bindings = {}, premises = []) {
    if (i === conditions.length) { yield { bindings, premises }; return; }
    const cond = conditions[i];

    if (cond[0] === 'test') {
      if (this.evalTest(cond, bindings)) yield* this.match(conditions, i + 1, bindings, premises);
      return;
    }
    if (cond[0] === 'not') {
      const tuple = this.substitute(cond.slice(1), bindings);
      if (tuple.some(isVariable)) throw new Error(`Unbound variable inside "not": ${JSON.stringify(cond)}`);
      const key = this.keyOf(tuple);
      if (!this.believed(this.wm.get(key))) {
        yield* this.match(conditions, i + 1, bindings, [...premises, { key, negated: true }]);
      }
      return;
    }
    for (const key of this.candidates(cond, bindings)) {
      const fact = this.wm.get(key);
      if (!this.believed(fact)) continue;
      const b = this.unify(cond, fact.tuple, bindings);
      if (b) yield* this.match(conditions, i + 1, b, [...premises, { key, negated: false }]);
    }
  }

  // ===================================================================
  // THE RECOGNISE–ACT CYCLE
  // ===================================================================

  /** Find every rule instantiation that can fire and has not fired yet (refraction). */
  buildAgenda(fired) {
    const agenda = [];
    for (const rule of this.rules) {
      for (const m of this.match(rule.if)) {
        const activationKey = rule.id + JSON.stringify(m.bindings);
        if (fired.has(activationKey)) continue;
        const positive = m.premises.filter(p => !p.negated).map(p => this.wm.get(p.key));
        const minCF = positive.length ? Math.min(...positive.map(f => f.cf)) : 1;
        agenda.push({
          rule,
          bindings: m.bindings,
          premises: m.premises,
          cf: rule.cf * minCF,                               // MYCIN: CF(rule) × min(CF(premises))
          recency: Math.max(0, ...positive.map(f => f.time)),
          key: activationKey
        });
      }
    }
    return agenda;
  }

  /**
   * CONFLICT RESOLUTION STRATEGY (when several rules can fire, who goes first?)
   *   1. Salience   – higher category priority first (SAFETY 100 > HAZMAT 80 > ...)
   *   2. Specificity – rule with more conditions first (more specific knowledge)
   *   3. Certainty  – stronger CF first
   *   4. Recency    – activation using the newest facts first
   *   5. Rule order – as written in kb.json (makes it deterministic)
   * Plus REFRACTION: the same rule instance never fires twice in one cycle.
   */
  static compareActivations(a, b) {
    return (b.rule.priority - a.rule.priority)
      || (b.rule.specificity - a.rule.specificity)
      || (Math.abs(b.cf) - Math.abs(a.cf))
      || (b.recency - a.recency)
      || (a.rule.order - b.rule.order);
  }

  /** Strongest priority among the rules that support a fact. */
  supportPriority(fact) {
    if (fact.source !== 'derived') return Infinity;
    return Math.max(...fact.supports.map(s => this.ruleById[s.rule]?.priority ?? 0));
  }

  /**
   * ACTION-LEVEL CONFLICT RESOLUTION: some conclusions cannot both hold
   * (kb.conflicts), e.g. closeLane(L) vs openLane(L). The conclusion backed
   * by the higher-priority rule wins; a tie is broken by the higher CF.
   * This is how hazmat ISOLATION overrides normal VESSEL TURNAROUND.
   */
  resolveActionConflict(tuple, activation) {
    for (const pair of this.kb.conflicts) {
      let opposite = null;
      if (tuple[0] === pair.a) opposite = pair.b;
      else if (tuple[0] === pair.b) opposite = pair.a;
      if (!opposite) continue;
      const oppKey = this.keyOf([opposite, ...tuple.slice(1)]);
      const existing = this.wm.get(oppKey);
      if (!this.believed(existing)) continue;

      const existingPriority = this.supportPriority(existing);
      const incomingWins = activation.rule.priority > existingPriority
        || (activation.rule.priority === existingPriority && Math.abs(activation.cf) > existing.cf);
      const existingRules = existing.supports.map(s => s.rule).join('+') || existing.source;
      this.conflicts.push({
        winner: incomingWins ? `${activation.rule.id} ${formatFact(tuple)}` : `${existingRules} ${formatFact(existing.tuple)}`,
        loser: incomingWins ? `${existingRules} ${formatFact(existing.tuple)}` : `${activation.rule.id} ${formatFact(tuple)}`,
        reason: pair.reason,
        rulePriority: [activation.rule.priority, existingPriority]
      });
      if (!incomingWins) return false;
      this.retract(oppKey, `overruled by ${activation.rule.id} (${activation.rule.category})`);
    }
    return true;
  }

  fire(activation, step) {
    const { rule, bindings, premises, cf } = activation;
    const conclusions = [];
    for (const pattern of rule.then) {
      const tuple = this.substitute(pattern, bindings);
      if (Math.abs(cf) < this.params.cfThreshold) {
        conclusions.push(`${formatFact(tuple)} (skipped: |CF| ${round2(cf)} < threshold)`);
        continue;
      }
      if (!this.resolveActionConflict(tuple, activation)) {
        conclusions.push(`${formatFact(tuple)} (rejected by conflict resolution)`);
        continue;
      }
      this.assertDerived(tuple, cf, {
        rule: rule.id,
        premises: premises.filter(p => !p.negated).map(p => p.key),
        negs: premises.filter(p => p.negated).map(p => p.key),
        cf
      });
      conclusions.push(formatFact(tuple));
    }
    this.firedLog.push({
      step, rule: rule.id, name: rule.name, category: rule.category,
      priority: rule.priority, cf: round2(cf), conclusions,
      isDefault: rule.category === 'DEFAULT'
    });
  }

  /**
   * After the fixpoint, recompute every derived CF from the FINAL CFs of its
   * premises (a premise may have been strengthened after a rule used it).
   */
  recomputeCertainties() {
    for (let pass = 0; pass < 10; pass++) {
      let changed = false;
      for (const fact of this.wm.values()) {
        if (fact.source !== 'derived') continue;
        let cf = 0;
        for (const s of fact.supports) {
          const premiseCFs = s.premises.map(k => this.wm.get(k)?.cf ?? 0);
          s.cf = this.ruleById[s.rule].cf * (premiseCFs.length ? Math.min(...premiseCFs) : 1);
          cf = combineCF(cf, s.cf);
        }
        if (Math.abs(cf - fact.cf) > 1e-6) { fact.cf = cf; changed = true; }
      }
      if (!changed) break;
    }
  }

  /**
   * Run one complete reasoning cycle.
   * @param baseFacts  array of {tuple, cf, source, note}
   */
  run(baseFacts) {
    const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
    this.cycleCount++;
    this.resetWorkingMemory();
    for (const f of baseFacts) this.assertBase(f.tuple, f.cf ?? 1, f.source ?? 'sensor', f.note ?? '');

    const fired = new Set();
    let step = 0;
    const MAX_STEPS = 5000;
    while (step < MAX_STEPS) {
      const agenda = this.buildAgenda(fired);
      if (agenda.length === 0) break;                 // fixpoint reached
      agenda.sort(InferenceEngine.compareActivations); // CONFLICT RESOLUTION
      const chosen = agenda[0];
      fired.add(chosen.key);                          // REFRACTION
      this.fire(chosen, ++step);
    }
    this.recomputeCertainties();

    const revisions = this.reviseBeliefs();
    const violations = this.checkConstraints();
    const beliefs = [...this.wm.values()]
      .filter(f => f.source === 'derived' && this.believed(f))
      .map(f => ({ tuple: f.tuple, cf: round2(f.cf), rules: f.supports.map(s => s.rule) }));

    return {
      cycle: this.cycleCount,
      beliefs,
      actions: beliefs.filter(b => this.actionSet.has(b.tuple[0])),
      firedLog: this.firedLog,
      conflicts: this.conflicts,
      retractions: this.retractions,
      revisions,
      revisionLog: this.revisionLog.slice(0, 12),
      violations,
      stats: {
        facts: this.wm.size,
        firings: step,
        ms: round2((typeof performance !== 'undefined' ? performance : Date).now() - t0)
      }
    };
  }

  // ===================================================================
  // BELIEF REVISION BETWEEN CYCLES (non-monotonic reasoning, made visible)
  // ===================================================================
  reviseBeliefs() {
    const now = new Map();
    for (const f of this.wm.values()) if (f.source === 'derived' && this.believed(f)) now.set(f.key, f);
    const revisions = [];
    const firstCycle = this.previousBeliefs.size === 0;

    for (const [key, prev] of this.previousBeliefs) {
      if (now.has(key)) continue;
      // Why did we stop believing it? Either a default was defeated, or a premise vanished.
      let reason = 'its supporting evidence is gone';
      const defeatedBy = prev.negs.find(n => this.believed(this.wm.get(n)));
      if (defeatedBy) reason = `default defeated: ${formatFact(defeatedBy.split('|'))} is now believed (non-monotonic)`;
      else {
        const missing = prev.premises.find(p => !this.believed(this.wm.get(p)));
        if (missing) reason = `premise ${formatFact(missing.split('|'))} no longer holds`;
      }
      revisions.push({ type: 'withdrawn', fact: formatFact(prev.tuple), reason });
    }
    if (!firstCycle) {
      for (const [key, f] of now) {
        if (this.previousBeliefs.has(key) || !this.actionSet.has(f.tuple[0])) continue;
        revisions.push({ type: 'adopted', fact: formatFact(f.tuple), reason: `derived by ${f.supports.map(s => s.rule).join(', ')}` });
      }
    }
    // remember this cycle's beliefs with their justifications
    this.previousBeliefs = new Map([...now].map(([k, f]) => [k, {
      tuple: f.tuple,
      negs: f.supports.flatMap(s => s.negs),
      premises: f.supports.flatMap(s => s.premises)
    }]));
    const stamp = new Date().toLocaleTimeString();
    for (const r of revisions) this.revisionLog.unshift({ ...r, time: stamp });
    this.revisionLog.length = Math.min(this.revisionLog.length, 30);
    return revisions;
  }

  // ===================================================================
  // FOPL INTEGRITY CONSTRAINTS (denial constraints: the pattern must NOT match)
  // ===================================================================
  checkConstraints() {
    const violations = [];
    for (const c of this.kb.constraints) {
      for (const m of this.match(c.violation)) {
        violations.push({ id: c.id, fopl: c.fopl, description: c.description, bindings: m.bindings });
      }
    }
    return violations;
  }

  // ===================================================================
  // EXPLANATION FACILITIES
  // ===================================================================

  /**
   * HOW was a fact concluded?  Returns indented proof-tree lines, e.g.
   *   closeLane(H1-2)  CF 0.66  ⇐ R24 ...
   *     hazardBlock(B0-2)  CF 0.66  ⇐ R20 ...
   *       flammableRelease(C9-2) ...
   */
  explainHow(key, depth = 0, seen = new Set(), maxDepth = 6) {
    const fact = this.wm.get(key);
    const pad = '  '.repeat(depth);
    if (!fact) return [`${pad}${formatFact(key.split('|'))}  (not believed)`];
    const label = `${pad}${formatFact(fact.tuple)}  CF ${round2(fact.cf)}`;
    if (fact.source !== 'derived') {
      const src = fact.source === 'ML' ? `ML: ${fact.note}` : fact.source === 'static' ? 'yard fact' : `sensor${fact.note ? ': ' + fact.note : ''}`;
      return [`${label}  [${src}]`];
    }
    if (seen.has(key) || depth >= maxDepth) return [`${label}  (…)`];
    seen.add(key);
    // explain the strongest support
    const best = [...fact.supports].sort((a, b) => b.cf - a.cf)[0];
    const rule = this.ruleById[best.rule];
    const others = fact.supports.filter(s => s !== best).map(s => s.rule);
    const lines = [`${label}  ⇐ ${rule.id} [${rule.category}] ${rule.name}${others.length ? `  (+ also ${[...new Set(others)].join(', ')})` : ''}`];
    for (const p of best.premises) {
      const pf = this.wm.get(p);
      if (pf && pf.source === 'static' && depth > 0) continue;  // hide obvious map facts deeper down
      lines.push(...this.explainHow(p, depth + 1, seen, maxDepth));
    }
    for (const n of best.negs) lines.push(`${pad}  not ${formatFact(n.split('|'))}  ✔ default assumption holds`);
    return lines;
  }

  /** HOW explanation for every interesting conclusion that mentions an entity. */
  explainEntity(entity, maxTrees = 3) {
    const facts = [...this.wm.values()]
      .filter(f => f.source === 'derived' && this.believed(f) && f.tuple.includes(entity))
      .sort((a, b) => this.supportPriority(b) - this.supportPriority(a) || b.cf - a.cf)
      .slice(0, maxTrees);
    if (facts.length === 0) return [`No abnormal conclusions about ${entity}. All default assumptions hold.`];
    return facts.flatMap(f => this.explainHow(f.key));
  }

  /**
   * WHY is a sensor queried?  BACKWARD CHAINING over the rule base:
   * start from every ACTION (goal) and walk backwards through the rules that
   * conclude it, until we reach a SENSOR predicate. Each path found is a
   * reason for monitoring that sensor on this entity.
   */
  explainWhy(entity, entityKind) {
    const concluders = pred => this.rules.filter(r => r.then.some(t => t[0] === pred));
    const chains = [];
    const visit = (pred, chain, depth) => {
      if (depth > 7) return;
      for (const rule of concluders(pred)) {
        if (rule.category === 'DEFAULT' || rule.cf < 0) continue;     // only positive reasoning paths
        for (const cond of rule.if) {
          if (cond[0] === 'test' || cond[0] === 'not') continue;
          const p = cond[0];
          if (chain.some(s => s.from === p || s.to === p)) continue;   // avoid loops
          const step = { rule: rule.id, from: p, to: pred, cond };
          if (this.kb.sensors[p]) { if (cond.length > 1) chains.push([step, ...chain]); }
          else if (concluders(p).length) visit(p, [step, ...chain], depth + 1);
        }
      }
    };
    for (const goal of this.kb.actions) visit(goal, [], 0);

    // Does a chain really apply to THIS entity? Follow the entity's variable through
    // the chain and check the rules' static conditions (e.g. hazmat(?c, "6.1")).
    const STATIC = ['hazmat', 'reefer'];
    const staticHolds = (pattern, v) => [...(this.index.get(pattern[0]) || [])].some(k => {
      const t = this.wm.get(k).tuple;
      return t[1] === entity && pattern.slice(2).every((p, i) => isVariable(p) || p === t[i + 2]);
    }) || pattern[1] !== v;
    const chainApplies = chain => {
      let following = true;            // true while the chain still talks about the entity itself
      for (const step of chain) {
        if (!following) break;
        const v = step.cond[1];
        const rule = this.ruleById[step.rule];
        if (!rule.if.filter(c => STATIC.includes(c[0])).every(c => staticHolds(c, v))) return false;
        const conclusion = rule.then.find(t => t[0] === step.to);
        following = conclusion && conclusion[1] === v;   // does the conclusion still name the entity?
      }
      return true;
    };

    // keep sensors relevant to this entity, and the shortest chain per (sensor, goal)
    const best = new Map();
    for (const chain of chains) {
      const sensor = chain[0].from;
      const applies = this.kb.sensors[sensor].appliesTo;
      if (!applies.includes('all') && !applies.includes(entityKind)) continue;
      if (!chainApplies(chain)) continue;
      const k = `${sensor}->${chain[chain.length - 1].to}`;
      if (!best.has(k) || best.get(k).length > chain.length) best.set(k, chain);
    }
    const isTrue = pred => [...(this.index.get(pred) || [])].some(k => this.wm.get(k).tuple.includes(entity) && this.believed(this.wm.get(k)));
    const ranked = [...best.values()]
      .map(chain => {
        const sensor = chain[0].from;
        const proved = chain.filter(s => isTrue(s.to)).length;
        const text = `${sensor}(${entity}) → ` + chain.map(s => `${s.to} [${s.rule}${isTrue(s.to) ? ' ✔' : ''}]`).join(' → ');
        return { sensor, text, proved, len: chain.length };
      })
      .sort((a, b) => b.proved - a.proved || a.len - b.len);
    // first the best reason for EACH sensor, then extra reasons, max 6 lines
    const firstPerSensor = ranked.filter((x, i) => ranked.findIndex(y => y.sensor === x.sensor) === i);
    const lines = [...firstPerSensor, ...ranked.filter(x => !firstPerSensor.includes(x))].slice(0, 6).map(x => x.text);
    return lines.length ? lines : [`No rule queries a sensor on ${entity}.`];
  }
}
