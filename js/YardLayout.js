// =====================================================================
// YardLayout.js  —  the static "map" of the Mombasa container yard
// ---------------------------------------------------------------------
// This file is shared by BOTH threads:
//   * the main thread uses it to BUILD the 3D scene, and
//   * the Web Worker uses it to create STATIC FACTS for the logic engine
//     and the GRID for A* search.
//
// The yard is a 2D grid of cells (x = column, z = row):
//
//   z=0   ==== quay apron road (cranes work here, ship is beyond it) ====
//   z=1   ==== quay road ===================================================
//   z=2,3   [blk][blk][blk][blk][blk]     <- block row 0   (containers)
//   z=4   ==== road ==========================================================
//   z=5,6   [blk][blk][blk][blk][blk]     <- block row 1
//   z=7   ==== road ==========================================================
//   z=8,9   [blk][blk][blk][blk][blk]     <- block row 2
//   z=10  ==== gate road =====================================================
//
// Vertical lanes run along x = 0, 4, 8, 12, 16, 20 (between blocks).
// Each block is 3 cells wide (x) and 2 cells deep (z) = 6 container stacks.
// =====================================================================

export const GRID_W = 21;          // number of columns (x)
export const GRID_H = 11;          // number of rows (z)
export const CELL_X = 3;           // metres per cell along x (a 20-ft container is ~6 m, scaled)
export const CELL_Z = 1.6;         // metres per cell along z
export const ROAD_ROWS = [0, 1, 4, 7, 10];
export const BLOCK_ROWS = [[2, 3], [5, 6], [8, 9]];
export const LANE_COLS = [0, 4, 8, 12, 16, 20];
export const BLOCK_COLS = 5;

// ---------- basic cell helpers ----------
export const cellKey = (x, z) => `${x},${z}`;
export const inBounds = (x, z) => x >= 0 && x < GRID_W && z >= 0 && z < GRID_H;

/** A cell holds a container stack if it is inside a block row and not on a vertical lane. */
export function isStackCell(x, z) {
  return BLOCK_ROWS.some(rows => rows.includes(z)) && x % 4 !== 0;
}

/** Everything that is not a stack is road that AGVs may drive on. */
export function isRoadCell(x, z) {
  return inBounds(x, z) && !isStackCell(x, z);
}

/** Convert a grid cell to 3D world coordinates (metres). The quay is at z = 0. */
export function cellToWorld(x, z) {
  return { x: (x - (GRID_W - 1) / 2) * CELL_X, z: z * CELL_Z };
}

/** Convert a world position back to the nearest grid cell. */
export function worldToCell(wx, wz) {
  return {
    x: Math.max(0, Math.min(GRID_W - 1, Math.round(wx / CELL_X + (GRID_W - 1) / 2))),
    z: Math.max(0, Math.min(GRID_H - 1, Math.round(wz / CELL_Z)))
  };
}

// ---------- special cargo (chosen deliberately so the demo is repeatable) ----------
// IMDG hazard classes used:  2.1 flammable gas, 3 flammable liquid,
// 5.1 oxidiser, 6.1 toxic, 8 corrosive.
const HAZMAT = {
  // IMDG segregation block B2-0  (C1-9 oxidiser sits next to C1-8 flammable -> a violation!)
  'C1-8': '3', 'C2-8': '3', 'C3-8': '6.1',
  'C1-9': '5.1', 'C2-9': '8', 'C3-9': '6.1',
  // IMDG block B2-1
  'C5-8': '2.1', 'C6-8': '2.1', 'C7-8': '3',
  'C5-9': '8', 'C6-9': '6.1', 'C7-9': '3',
  // scattered dangerous goods
  'C9-2': '3',    // flammable container right next to the quay road (conflict demo)
  'C17-5': '3'    // flammable container stored in the reefer block (fire-exposure demo)
};
const REEFER_BLOCKS = ['B1-3', 'B1-4'];   // blocks with reefer power racks
const GENERAL_COLOURS = ['#2e5c8a', '#7a2e2e', '#2f6b3a', '#6b6b6b', '#1f4f5a', '#8a5a2e'];

/** Which block (e.g. "B1-3") does a stack cell belong to? */
export function blockOf(x, z) {
  const r = BLOCK_ROWS.findIndex(rows => rows.includes(z));
  return r < 0 ? null : `B${r}-${Math.floor(x / 4)}`;
}

// ---------- CONTAINERS: one entry per stack cell ----------
export const CONTAINERS = [];
for (let z = 0; z < GRID_H; z++) {
  for (let x = 0; x < GRID_W; x++) {
    if (!isStackCell(x, z)) continue;
    const id = `C${x}-${z}`;
    const block = blockOf(x, z);
    let cargo = 'general';
    if (HAZMAT[id]) cargo = 'hazmat';
    else if (REEFER_BLOCKS.includes(block)) cargo = 'reefer';
    CONTAINERS.push({
      id, x, z, block, cargo,
      hazClass: HAZMAT[id] || null,
      // IMDG cargo is stacked low; others 1–3 high (deterministic "random" height)
      levels: cargo === 'hazmat' ? 1 + ((x + z) % 2) : 1 + ((x * 7 + z * 3) % 3),
      colour: cargo === 'general' ? GENERAL_COLOURS[(x * 3 + z * 5) % GENERAL_COLOURS.length] : null
    });
  }
}
export const CONTAINER_BY_ID = Object.fromEntries(CONTAINERS.map(c => [c.id, c]));

// ---------- LANES: named road segments the logic engine can open/close ----------
export const LANES = [];
const laneOfCellMap = new Map();
for (const z of ROAD_ROWS) {                       // horizontal segments, e.g. "H4-2"
  for (let c = 0; c < BLOCK_COLS; c++) {
    const cells = [1, 2, 3].map(i => ({ x: 4 * c + i, z }));
    LANES.push({ id: `H${z}-${c}`, orientation: 'H', cells, quay: z <= 1 });
  }
}
for (const x of LANE_COLS) {                        // vertical segments, e.g. "V8-1"
  BLOCK_ROWS.forEach((rows, r) => {
    LANES.push({ id: `V${x}-${r}`, orientation: 'V', cells: rows.map(z => ({ x, z })), quay: false });
  });
}
for (const lane of LANES) for (const cell of lane.cells) laneOfCellMap.set(cellKey(cell.x, cell.z), lane.id);
export const LANE_BY_ID = Object.fromEntries(LANES.map(l => [l.id, l]));

/** Lane id of a road cell, or null for junctions (intersections belong to no lane). */
export function laneOfCell(x, z) {
  return laneOfCellMap.get(cellKey(x, z)) || null;
}

// ---------- BLOCKS ----------
export const BLOCKS = [];
BLOCK_ROWS.forEach(([z0, z1], r) => {
  for (let c = 0; c < BLOCK_COLS; c++) {
    BLOCKS.push({
      id: `B${r}-${c}`, r, c,
      cells: CONTAINERS.filter(k => k.block === `B${r}-${c}`).map(k => ({ x: k.x, z: k.z })),
      // the four road segments around the block
      borders: [`H${z0 - 1}-${c}`, `H${z1 + 1}-${c}`, `V${4 * c}-${r}`, `V${4 * c + 4}-${r}`]
    });
  }
});
export const BLOCK_BY_ID = Object.fromEntries(BLOCKS.map(b => [b.id, b]));

// ---------- QUAY CRANES (ship-to-shore) ----------
// "age" is a fixed feature fed to the Naive Bayes crane-delay predictor.
export const CRANES = [
  { id: 'QC1', x: 4, age: 'new' },
  { id: 'QC2', x: 10, age: 'old' },
  { id: 'QC3', x: 16, age: 'mid' }
];

/** The road cell in front of a container stack, where an AGV parks to load/unload it. */
export function roadCellNextTo(container) {
  const rows = BLOCK_ROWS.find(rs => rs.includes(container.z));
  const z = container.z === rows[0] ? rows[0] - 1 : rows[1] + 1;
  return { x: container.x, z };
}

// ---------- STATIC FACTS for the knowledge base ----------
// Facts are tuples: [predicate, arg1, arg2, ...]  e.g. ["hazmat", "C9-2", "3"]
export function staticFacts() {
  const facts = [];
  for (const c of CONTAINERS) {
    facts.push(['inBlock', c.id, c.block]);
    if (c.cargo === 'hazmat') facts.push(['hazmat', c.id, c.hazClass]);
    if (c.cargo === 'reefer') facts.push(['reefer', c.id]);
  }
  // adjacency inside a block (4-neighbourhood), stored in both directions
  for (const a of CONTAINERS) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const b = CONTAINER_BY_ID[`C${a.x + dx}-${a.z + dz}`];
      if (b && b.block === a.block) facts.push(['adjacent', a.id, b.id]);
    }
  }
  for (const l of LANES) {
    facts.push(['lane', l.id]);
    if (l.quay) facts.push(['quayRoute', l.id]);
  }
  for (const b of BLOCKS) for (const l of b.borders) facts.push(['borders', l, b.id]);
  for (const q of CRANES) facts.push(['crane', q.id]);
  return facts;
}
