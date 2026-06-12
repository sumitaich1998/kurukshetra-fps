/**
 * layout.js — Shared coordinate/layout contract for the Mumbai map
 * (Taj Mahal Palace Hotel + Gateway of India + Marine Drive + Arabian Sea +
 * Art Deco skyline + Chowpatty beach). Bright daytime, fully procedural.
 *
 * This is the canonical contract that ALL Mumbai builder modules import so they
 * agree on the same coastline, ground height, and landmark anchor zones. Do NOT
 * change the exported function names or the meaning of the coordinate system;
 * builders depend on them. You MAY add new helpers.
 *
 * COORDINATE SYSTEM
 *  - World spans x,z in [-worldHalfSize, +worldHalfSize] (480), matching Kurukshetra
 *    so the player controller + entity spawns work unchanged.
 *  - y = 0 is SEA LEVEL. Land/promenade sits at ~+1.2. Sea floor is below.
 *  - The ARABIAN SEA is to the WEST (negative X). LAND is to the EAST (positive X).
 *  - MARINE DRIVE runs north<->south (the z axis) as a gently curved waterfront
 *    promenade following `coastlineX(z)`.
 *  - The player spawns at origin (0,0), which is on the promenade/road (land).
 *  - South end (z very negative) = the Taj + Gateway of India precinct.
 *  - North end (z positive) = Chowpatty beach.
 *  - The Art Deco skyline + city sits EAST of the road (larger x).
 *
 * BUILDER CONTRACT (each module exports exactly one function):
 *  - terrainSea.js : export function buildTerrainAndSea(scene, ctx)
 *  - landmarks.js  : export function buildLandmarks(scene, ctx)
 *  - city.js       : export function buildCity(scene, ctx)
 *  - skyLife.js    : export function buildSkyAndLife(scene, ctx) -> { sun, ambient, sky }
 *
 *  ctx = {
 *    layout,                       // this module
 *    rng,                          // seeded mulberry32 () => [0,1)
 *    qualityManager,               // read qualityManager.params for tier gating
 *    worldHalfSize,                // 480
 *    group,                        // THREE.Group already added to the scene (parent your meshes here)
 *    terrainSampler(x,z)->y,       // === layout.groundY (authoritative; do not redefine)
 *    registerObstacle(o),          // o = {type:'cyl',x,z,r,top} OR {type:'aabb',x0,x1,z0,z1,top}
 *    addUpdater(fn(dt,elapsed)),   // register a per-frame updater (water, flags, birds, boats, traffic)
 *  }
 *
 * RENDERING CONVENTIONS (match the rest of the game):
 *  - Use MeshStandardMaterial (vertexColors ok). Materials inherit scene.environment
 *    (daytime IBL is built by the renderer from skyLife's sky) for reflections.
 *  - Set castShadow/receiveShadow on large static structures; NOT on tiny/instanced props.
 *  - Use InstancedMesh for repeated props (buildings, lamps, palms, cars, railings, tetrapods).
 *  - Gate density/detail by qualityManager.params.tier so the A54 (MEDIUM) stays smooth.
 *  - No external assets — procedural geometry + procedural canvas textures only.
 */

export const MUMBAI = Object.freeze({
  worldHalfSize: 480,
  seaLevel: 0,
  landHeight: 1.2,        // promenade / road / city ground top
  seaFloor: -7,
  // Coastline arc params (the gentle Marine Drive curve).
  coastBaseX: -40,
  coastArc: 55,
  // Marine Drive bands (measured EAST/landward from the shoreline).
  promenadeWidth: 9,      // pedestrian promenade right at the sea wall
  roadWidth: 24,          // the multi-lane Marine Drive road
  seawallHeight: 1.6,     // sea wall lip above promenade
});

/** Tiny deterministic RNG. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** x-coordinate of the shoreline at depth z. Sea is where x < coastlineX(z). */
export function coastlineX(z) {
  const t = z / MUMBAI.worldHalfSize; // -1..1
  return MUMBAI.coastBaseX - MUMBAI.coastArc * Math.cos(t * Math.PI * 0.5);
}

/** True if (x,z) is over the sea (west of the shoreline). */
export function isSea(x, z) {
  return x < coastlineX(z);
}

/** Signed distance east-from-shore (negative = in the sea). */
export function distFromShore(x, z) {
  return x - coastlineX(z);
}

/** Landmark / zone anchors (all on land unless noted). */
export const ZONES = Object.freeze({
  // South precinct: Gateway on the waterfront, Taj just behind it.
  gateway:   { x: 4, z: -360 },               // near the shoreline (waterfront)
  taj:       { x: 70, z: -360, w: 90, d: 60 },// Taj Mahal Palace footprint (behind Gateway)
  // Art Deco + skyscraper belt: EAST of the Marine Drive road.
  skyline:   { xMin: 60, xMax: 460, zMin: -300, zMax: 430 },
  // Chowpatty beach at the north end (sandy shore meeting the sea).
  chowpatty: { x: -10, z: 360, r: 130 },
  // Player spawn reference (promenade, mid-map).
  spawn:     { x: 0, z: 0 },
});

/**
 * Authoritative ground height. Builders MUST visually match this.
 *  - Sea: returns seaLevel (0) so entities sit at the water surface.
 *  - Chowpatty: gentle slope from waterline up to land.
 *  - Land: flat city height with very subtle variation.
 */
export function groundY(x, z) {
  const cx = coastlineX(z);
  if (x < cx) return MUMBAI.seaLevel; // over the sea
  const inland = x - cx;              // meters east of the shore

  // Chowpatty beach: a sandy ramp near the shoreline at the north end.
  const ch = ZONES.chowpatty;
  const dch = Math.hypot(x - ch.x, z - ch.z);
  if (dch < ch.r) {
    const beach = Math.min(1, inland / 40); // 0 at waterline -> 1 inland
    const blend = Math.min(1, dch / ch.r);  // 0 at beach center -> 1 at rim
    const beachY = beach * MUMBAI.landHeight;
    return beachY * (1 - blend) + landFlat(x, z) * blend;
  }

  // A short sea-wall/promenade lip then flat land.
  if (inland < 2) return MUMBAI.landHeight + MUMBAI.seawallHeight * (inland / 2);
  return landFlat(x, z);
}

function landFlat(x, z) {
  // Mostly flat city with a few-cm undulation so it isn't a dead-flat plane.
  return (
    MUMBAI.landHeight +
    Math.sin(x * 0.013) * 0.12 +
    Math.cos(z * 0.011) * 0.12
  );
}

/** Convenience: the promenade band [xStart,xEnd] (east of shore) at depth z. */
export function promenadeBand(z) {
  const start = coastlineX(z);
  return [start, start + MUMBAI.promenadeWidth];
}

/** Convenience: the road band [xStart,xEnd] (east of the promenade) at depth z. */
export function roadBand(z) {
  const start = coastlineX(z) + MUMBAI.promenadeWidth;
  return [start, start + MUMBAI.roadWidth];
}

/** East edge of the road = where the city building belt begins. */
export function cityStartX(z) {
  return coastlineX(z) + MUMBAI.promenadeWidth + MUMBAI.roadWidth;
}

// ===========================================================================
// INNER-CITY STREET GRID
//
// The coastal Marine Drive (road + traffic + promenade crowds) hugs coastlineX(z)
// at the WEST edge of the world, but the player spawns at the origin (0,0) and
// roams the interior skyline belt — which previously had buildings but NO roads,
// traffic or people, so it read as a dead city from the player's viewpoint.
//
// This grid threads a regular network of streets through that interior belt so the
// playable area reads as a living city. It is the canonical contract shared by:
//   - city.js     : lays the road ribbons + markings, nudges buildings off the
//                   corridors, and drives the inner traffic fleets.
//   - skyLife.js  : populates the footpaths with walking pedestrians.
//
// Geometry: AVENUES run N–S (constant x, vehicles travel along z); CROSS-STREETS
// run E–W (constant z, vehicles travel along x). Centrelines sit at the MIDPOINTS
// between the city.js building grid (towers at x=-50+46k, z=-300+46k), so the
// surrounding buildings line each road at the kerb. The grid is deliberately dense
// near the origin (an avenue ~19–27 m to either side of spawn and a cross-street a
// few m ahead) so city life is visible the instant the player looks around.
// ===========================================================================
export const INNER = Object.freeze({
  step: 46,           // matches the city.js building-grid spacing
  avenue0: -27,       // an avenue x; the rest are avenue0 + step*k (midpoints of the x-nodes)
  street0: -1,        // a street z; the rest are street0 + step*k (midpoints of the z-nodes)
  xMin: -34, xMax: 300,    // avenue x extent (interior belt, kept east of Marine Drive in the builders)
  zMin: -300, zMax: 430,   // street z extent (matches ZONES.skyline)
  roadHalf: 6.0,      // carriageway half-width (~12 m: two lanes each way)
  laneOff: 2.7,       // lane-centre offset from the road centreline
  walkHalf: 9.0,      // half-width including footpaths (outer edge of the pedestrian band)
});

let _avenueXs = null;
let _streetZs = null;

/** Cached array of avenue x-coordinates (N–S roads). */
export function innerAvenueXs() {
  if (_avenueXs) return _avenueXs;
  const a = [];
  for (let x = INNER.avenue0; x <= INNER.xMax; x += INNER.step) a.push(x);
  for (let x = INNER.avenue0 - INNER.step; x >= INNER.xMin; x -= INNER.step) a.push(x);
  a.sort((p, q) => p - q);
  _avenueXs = a;
  return a;
}

/** Cached array of cross-street z-coordinates (E–W roads). */
export function innerStreetZs() {
  if (_streetZs) return _streetZs;
  const a = [];
  for (let z = INNER.street0; z <= INNER.zMax; z += INNER.step) a.push(z);
  for (let z = INNER.street0 - INNER.step; z >= INNER.zMin; z -= INNER.step) a.push(z);
  a.sort((p, q) => p - q);
  _streetZs = a;
  return a;
}

/** Perpendicular distance (m) from (x,z) to the nearest inner-road centreline,
 *  restricted to the grid footprint. Returns a large value well outside the grid. */
export function innerRoadDist(x, z) {
  let d = Infinity;
  if (z >= INNER.zMin - INNER.step && z <= INNER.zMax + INNER.step) {
    const av = innerAvenueXs();
    for (let i = 0; i < av.length; i++) { const dd = Math.abs(x - av[i]); if (dd < d) d = dd; }
  }
  if (x >= INNER.xMin - INNER.step && x <= INNER.xMax + INNER.step) {
    const st = innerStreetZs();
    for (let i = 0; i < st.length; i++) { const dd = Math.abs(z - st[i]); if (dd < d) d = dd; }
  }
  return d;
}

/** True if (x,z) lies on an inner carriageway (within roadHalf + margin). */
export function isOnInnerRoad(x, z, margin = 0) {
  return innerRoadDist(x, z) <= INNER.roadHalf + margin;
}

/** Push (x,z) out of any inner-road corridor it sits in, by `clearance` metres
 *  perpendicular to the nearest avenue/street, so a building lines the kerb rather
 *  than blocking the carriageway. Returns [nx, nz] (handles corner intersections). */
export function pushOffInnerRoad(x, z, clearance) {
  let nx = x;
  let nz = z;
  if (z >= INNER.zMin - INNER.step && z <= INNER.zMax + INNER.step) {
    const av = innerAvenueXs();
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < av.length; i++) { const dd = Math.abs(x - av[i]); if (dd < bd) { bd = dd; bi = i; } }
    if (bd < clearance) { const s = (x >= av[bi]) ? 1 : -1; nx = av[bi] + s * clearance; }
  }
  if (x >= INNER.xMin - INNER.step && x <= INNER.xMax + INNER.step) {
    const st = innerStreetZs();
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < st.length; i++) { const dd = Math.abs(z - st[i]); if (dd < bd) { bd = dd; bi = i; } }
    if (bd < clearance) { const s = (z >= st[bi]) ? 1 : -1; nz = st[bi] + s * clearance; }
  }
  return [nx, nz];
}
