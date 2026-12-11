# Mombasa Port (KPA) Berth & Hazmat Triage Twin
**COM 316 Assignment 2 · Group A · Case Study A1**: a client-side neuro-symbolic AI control system in a live A-Frame 3D scene.

**▶ Live demo:** https://apollobrian411-bit.github.io/mombasa-port-twin/ (opens in Chrome, Edge or Firefox; nothing to install)

---

## 1. How to run it

Browsers block ES modules, Web Workers and `fetch('kb.json')` on pages opened as `file://`. You need a local web server. Use any one of these:

| Option | How |
|---|---|
| **Double-click** | `start.bat` (needs Node.js), then open http://localhost:8080 |
| Terminal | `node tools/serve.mjs`, then open http://localhost:8080 |
| VS Code | Install the **Live Server** extension, right-click `index.html`, choose **Open with Live Server** |
| Python | `python -m http.server 8080` |

Use Chrome, Edge or Firefox. No internet is needed because A-Frame is stored in `lib/`.

**Run the automated tests:** `node tools/test.mjs` runs 22 test cases.

---

## 2. What the system does (in one paragraph)

A 3D container yard at Kilindini Harbour has general containers (coloured), **reefers** (white, refrigerated) and **IMDG dangerous goods** (orange, with hazard diamonds). Four **AGVs** (driverless trucks) shuttle containers between three **quay cranes** and the stacks. You can click containers to inject faults (reefer cooling failure, chemical leak, fire). Every 0.5 seconds the AI then works through five steps:

1. **Predicts crane delays** with a Naive Bayes classifier (machine learning).
2. **Reasons** over 45 rules with certainty factors to diagnose hazards and decide actions (symbolic logic).
3. **Resolves conflicts.** Safety beats vessel turnaround.
4. **Revises beliefs** when facts change. For example, a lane assumed open is revoked when a leak appears (non-monotonic reasoning).
5. **Re-plans AGV routes with A\*** around closed lanes and hazard zones (heuristic search).

The 3D scene then shows the result: striped closed lanes, red hazard zones, sprinkler water, crane warning lights and evacuating AGVs. A floating **XAI board** explains every decision.

---

## 3. Project structure: one file per required pillar

```
mombasa-port-twin/
├── index.html              3D scene + control panel + trace panel
├── kb.json                 PILLAR 1 · knowledge base: 45 rules, FOPL, CFs, defaults, constraints
├── data/crane_telemetry.json   training data for Naive Bayes (320 rows, simulated)
├── js/
│   ├── MLModel.js          PILLAR 2 · Naive Bayes + A* search (pure JS)
│   ├── InferenceEngine.js  PILLAR 3 · forward chaining, conflict resolution, CF, belief revision, WHY/HOW
│   ├── worker.js           PILLAR 3 · Web Worker: runs ML + inference + A* off the main thread
│   ├── SceneBridge.js      PILLAR 3 · ECS bridge: AI conclusions → A-Frame component data
│   ├── components.js       A-Frame components (AFRAME.registerComponent) incl. PILLAR 4 xai-board
│   ├── main.js             wiring: builds the yard, sensor simulation, AGV missions, UI
│   └── YardLayout.js       the yard map (grid, containers, lanes, blocks, cranes)
├── css/style.css
├── lib/aframe.min.js       A-Frame 1.7.1 (local copy)
└── tools/
    ├── serve.mjs           tiny local web server
    ├── test.mjs            automated test cases
    └── generate_dataset.mjs   how the training data was produced
```

**Data flow of one AI cycle:**

```
 main.js (main thread)                         worker.js (Web Worker)
 ─────────────────────                         ──────────────────────
 sensor simulation ──── sensor facts ────────► 1. Naive Bayes: P(delay) per crane
 AGV positions/goals                            2. P → CF fact  craneDelayRisk(QC2) CF=2p−1
                                                3. InferenceEngine.run()  (forward chaining)
                                                4. closeLane / hazardBlock → A* edge weights
                                                5. A* routes for AGVs
 SceneBridge.apply() ◄──── result ───────────── 6. HOW / WHY explanations
   └─ setAttribute on A-Frame components
      (container-stack, lane-overlay, sprinkler, hazard-zone, quay-crane, agv, xai-board)
```

---

## 4. The four AI pillars explained simply

### Pillar 1: Knowledge base (`kb.json`)

**Facts** are small tuples: `["hazmat", "C9-2", "3"]` means *container C9-2 holds IMDG class 3 (flammable liquid)*.

**Rules** say IF something THEN something. Words starting with `?` are variables, so each rule is a **First-Order Predicate Logic** formula:

```json
{ "id": "R14", "category": "HAZMAT", "cf": 0.9,
  "fopl": "∀c,d Hazmat(c, 3) ∧ Adjacent(c,d) ∧ Fire(d) → ExposedToFire(c)",
  "if":   [["hazmat","?c","3"], ["adjacent","?c","?d"], ["fire","?d"]],
  "then": [["exposedToFire","?c"]] }
```

This reads: *"For every container c and d: if c holds flammable liquid, and c is next to d, and d is on fire, then c is exposed to fire (certainty 0.9)."*

What `kb.json` contains:

| Requirement | Where it is |
|---|---|
| **25+ compound rules** | 45 rules, 39 with 2 or more conditions (R01–R42, D1–D3) |
| **FOPL** | every rule has a `fopl` field; 5 integrity constraints C1–C5 in `constraints` |
| **Certainty factors** | every rule has `cf`; sensors have a `reliability` (e.g. gas detector 0.9) |
| **Non-monotonic / default reasoning** | rules D1–D3 and R35 use `["not", ...]` (negation as failure) |
| **Conflict resolution** | `categories` (priorities) and `conflicts` (e.g. closeLane vs openLane) |

**Certainty factor maths (MYCIN):**
- A rule's conclusion gets: `CF = CF(rule) × min(CF of its premises)`
- Two rules concluding the same fact combine as: `CF = a + b(1 − a)`
- Negative evidence (rule R41, CF −0.3) lowers belief: `CF = (a + b) / (1 − min(|a|,|b|))`

Worked example (chemical leak at C9-2, gas = 260 ppm, gas sensor reliability 0.9):
- R09: `leak` CF = 0.9 × 0.9 = 0.81
- R08: `leak` CF = 0.6 × 0.9 = 0.54
- Combined: 0.81 + 0.54 × (1 − 0.81) = **0.91**

**Default (non-monotonic) reasoning:** rule D1 says *"a lane is open UNLESS we believe it is closed"*:
```
Lane(l) : ¬CloseLane(l) / OpenLane(l)
```
When a leak is detected, `closeLane(H4-2)` becomes believed. The earlier conclusion `openLane(H4-2)` is then **withdrawn**: adding a fact removed a conclusion. That is exactly what "non-monotonic" means. The trace panel logs it like this:
> ✖ withdrew openLane(H4-2): default defeated, closeLane(H4-2) is now believed (non-monotonic)

### Pillar 2: Machine learning & search (`MLModel.js`)

**Naive Bayes crane-delay predictor**
- Inputs: weather (clear / rain / strong_wind), shift, crane age, maintenance status, yard queue.
- Formula: `P(delay | x) ∝ P(delay) × Π P(xᵢ | delay)`, with Laplace smoothing **α**.
- Trained on 256 rows and tested on 64: **75 % accuracy** (baseline 51.6 %), precision 87 %, recall 61 %.
- **Feature importance**:
  - *local*: `ln[P(v|delay)/P(v|on-time)]`, shown as red/green bars on the XAI board
  - *global*: mutual information, shown in the control panel
- The prediction enters the logic as a fact with `CF = 2p − 1`. For example, p = 0.86 gives `craneDelayRisk(QC2)` with CF 0.72. Rule R36 then diverts AGVs away from QC2. **This is the neuro-symbolic fusion.**

**A\* heuristic search**
- `f(n) = g(n) + w·h(n)`, where h is the Manhattan distance (admissible) and w is the heuristic-weight hyper-parameter.
- The cost of entering a cell is `1 + hazard cost + congestion cost`. These are the **dynamic edge weights**:
  - **Hazard cost** comes from the logic: cells near a `hazardBlock` get `hazardPenalty × CF × (1 − d/(r+1))`.
  - **Congestion cost** comes from other AGVs' planned routes.
  - **Closed lanes** (`closeLane`) are **hard constraints**: they cannot be entered at all.

### Pillar 3: Hybrid inference engine (`InferenceEngine.js` + `worker.js`)

**Forward chaining (recognise–act cycle):**
1. Match every rule against the facts. All possible firings form the **agenda**.
2. Pick **one** firing using the **conflict-resolution strategy**:
   1. **Salience**: SAFETY 100 > HAZMAT 80 > DIAGNOSIS 70 > REEFER 60 > OPERATIONS 40 > DEFAULT 10
   2. **Specificity**: more conditions first
   3. **Certainty**: higher |CF| first
   4. **Recency**: newest facts first
   5. **Rule order**
   - plus **refraction**: a rule instance never fires twice
3. Fire it (add its conclusions) and repeat until nothing new can fire.

**Action-level conflict resolution:** `closeLane(L)` and `openLane(L)` can never both hold. When the leak is beside the quay:
- R24 (SAFETY 100) concludes `closeLane(H1-2)`.
- R39 (OPERATIONS 40, "keep quay routes open for vessel turnaround") concludes `openLane(H1-2)`.
- Safety wins, so **hazmat isolation overrides the vessel schedule**, as the A1 spec requires. The board shows: `R24 closeLane(H1-2) OVERRULES R39 openLane(H1-2)`.

**Web Worker:** all ML, inference and A* run in `worker.js` (a background thread). Each cycle takes about 20–90 ms there, so the 3D scene stays smooth.

**ECS bridge:** `SceneBridge.js` maps conclusions to component data:

| Conclusion | A-Frame component change |
|---|---|
| `closeLane(l)` | `lane-overlay` → `closed: true` (red/white stripes) |
| `hazardBlock(b)` | `hazard-zone` → `active: true` (pulsing red volume) |
| `activateSprinkler(c)` | `sprinkler` → `active: true` (water particles) |
| `fire(c)`, `leak(c)`, … | `container-stack` → `status`, `tag` (glow + label) |
| `avoidCrane(q)` | `quay-crane` → `status: 'risk'` (amber light) |
| `evacuateAGV(a)` | `agv` → `mode: 'evacuate'` (flashing beacon, faster) |
| `soundAlarm(b)` | red alarm banner |

### Pillar 4: Explainable AI (XAI) board

A floating 3D panel (the `xai-board` component, drawn on a canvas texture). Click **Camera → XAI board** to fly to it. It shows:
- **ML**: P(delay) and CF per crane, plus feature evidence bars for the riskiest or selected crane.
- **A\* search**: cost, steps, hazard cost, congestion cost and nodes expanded for each AGV.
- **Symbolic proof trace**: the rules fired this cycle with their CFs.
- **Conflict resolution**: who overruled whom.
- **Belief revision**: what was withdrawn or adopted, and why.
- **HOW** (click a container or crane): the proof tree of its conclusions, down to the sensor readings.
- **WHY** (backward chaining): why each sensor on that object is monitored, e.g. `gasPPM(C9-2) → leak [R08] → flammableRelease [R12] → hazardBlock [R20] → closeLane [R24]`.
- **FOPL constraints**: e.g. *C2 violated: oxidiser C1-9 is stowed next to flammable C1-8*, so the system recommends `restow(C1-9)`.

---

## 5. User manual

**Controls**
- **Drag** the mouse to look around. **W A S D** to fly. **Camera** buttons jump to preset views.
- **Click tool**: choose a tool, then click a container in 3D:
  - *Inspect*: select it and see HOW/WHY on the board.
  - *Reefer cooling failure*: white containers only. The temperature rises about 0.6 °C/s.
  - *Chemical leak*: orange containers only. Gas rises about 48 ppm/s.
  - *Thermal spike / fire*: any container. It heats neighbours; sprinklers limit it.
  - *Clear fault*: watch the system revise its beliefs back to normal.
- **Port conditions** feed the Naive Bayes predictor. **Breakdown** marks a crane down (rule R37).
- **Hyper-parameters** change live (A* weight, hazard penalty, radius, congestion weight, Naive Bayes α, CF threshold).
- **Reload kb.json** applies rule edits without restarting the page.

**Demo script (about 5 minutes)**
1. **Overview.** Point out the reefer, hazmat and general containers, the AGVs following A* lines, and the board. The FOPL constraint C2 is already violated, so `restow(C1-9)` is recommended.
2. **Reefer cooling failure.** C14-5 goes WARM → COOLING FAIL. The engine concludes `dispatchReeferTech`, then `connectGenset` once it is critical. Click C14-5 and read HOW.
3. **Leak beside quay (conflict).** C9-2 leaks. The lanes around B0-2 are revoked and AGVs evacuate and re-route. The board shows *R24 OVERRULES R39*.
4. **Toxic leak in IMDG block.** The evacuation alarm sounds and lane closures cascade.
5. **Reefer fire beside flammable.** Sprinklers start on C18-5, then boundary cooling on C17-5 (class 3). Negative evidence R41 lowers the fire CF (shown in the trace).
6. **Rain + QC2 overdue (ML).** QC2's P(delay) jumps to about 0.86. It turns amber, AGVs stop going there and the berth planner is notified.
7. **Reset everything.** The belief-revision log shows lanes re-opened by default (non-monotonic).

---

## 6. Viva: live modification tasks (one per student)

Each student changes something live and explains the effect.

| Student | Change | Where | What to show and explain |
|---|---|---|---|
| **1 · Knowledge base** | Change R09's `cf` from 0.9 to 0.5, or `leakHighPPM` from 200 to 400 | `kb.json`, then **Reload kb.json** | Run "Leak beside quay". The leak CF and every CF downstream drop. Explain `CF = CF(rule) × min(premises)` and the combination formula. |
| **2 · Conflict resolution** | Change R39's category from `OPERATIONS` to `SAFETY` | `kb.json`, then Reload | Run "Leak beside quay". Now R39 and R24 tie on salience, R39 has the higher CF (0.7 vs 0.58), so **R39 openLane(H1-2) overrules R24**: the quay lane beside the leak stays OPEN. Explain the strategy order (salience > specificity > CF) and why hazard isolation must keep the higher priority. Change it back afterwards. |
| **3 · Machine learning** | Move **Naive Bayes α** from 1 to 10 | slider | Accuracy and probabilities change (smoothing pulls them towards 0.5). Show the feature bars. Explain Laplace smoothing and CF = 2p − 1. |
| **4 · Search** | Set **hazard penalty** to 0, then 30. Set **heuristic weight w** to 3 | sliders | With penalty 0, AGVs drive right past the hazard zone; with 30 they detour widely. With w = 3, fewer nodes are expanded but routes may get longer. Explain f = g + w·h and admissibility. |

Other good options:
- Raise the **CF threshold** to 0.75. Weak evidence is no longer believed (a 120 ppm leak is ignored).
- Delete the `not` condition from D1. The default now tries to open every lane, and conflict resolution has to reject it for each closed lane (visible in the conflict list).
- Add a new rule of your own.

---

## 7. Test cases (`node tools/test.mjs`)

| ID | Scenario | Expected result |
|---|---|---|
| KB-1 | Knowledge base | ≥ 25 compound rules, all with FOPL |
| KB-2 | CF maths | MYCIN combination correct for +/+, −/−, +/− |
| ML-1 | Held-out test set | accuracy > majority baseline |
| ML-2 | Bad vs good conditions | P(delay) high vs low |
| ML-3 | Feature importance | mutual information per feature |
| ML-4 | Unseen value | Laplace smoothing avoids P = 0 |
| AS-1…4 | A* | shortest path, never through stacks, detours closed lanes, weighted A* expands fewer nodes |
| IE-1 | Normal yard | all lanes open by default; segregation violation detected |
| IE-2 | Leak beside quay | lanes revoked, R24 overrules R39, container isolated |
| IE-3 | Leak cleared | closures withdrawn, openLane re-adopted |
| IE-4 | Toxic leak | default `openLane` defeated (non-monotonic); alarm |
| IE-5 | Reefer fire | sprinklers, boundary cooling, isolation, negative evidence R41 |
| IE-6/7 | Reefer warm without/with power | cooling failure vs inspect unit (default reasoning) |
| IE-8 | ML fusion | NB risk → avoidCrane via R36 |
| IE-9 | CF threshold | high threshold suppresses weak evidence |
| IE-10 | AGV on closed lane | evacuateAGV; constraint C4 holds |
| IE-11 | Explanations | HOW proof tree and WHY chains produced |
| WK-1 | Full worker cycle | ML + logic + A* fused, routes avoid closed lanes |

---

## 8. Honest limitations (good to mention in the report)
- The training data is **simulated** from documented assumptions (`tools/generate_dataset.mjs`), not real KPA crane logs.
- The engine re-derives all conclusions every cycle (0.5 s) instead of using an incremental Rete network. That is simpler and fast enough for about 650 facts.
- Sensor physics (heating, gas build-up) is simplified for demonstration.
