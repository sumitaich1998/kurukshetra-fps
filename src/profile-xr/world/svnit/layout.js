/**
 * layout.js — Shared coordinate/layout contract for the SVNIT campus map
 * (Sardar Vallabhbhai National Institute of Technology, Surat, India).
 *
 * Recognizable-but-stylized, fully procedural, bright daytime. Built from public
 * info about the ~250-acre campus: north main gate on Surat–Dumas Road, an
 * ACADEMIC zone (admin/main building, 1968 Central Library, departmental blocks,
 * auditorium, computer centre), a HOSTEL zone (the "Bhavans" + mega hostels +
 * guest house), a big SPORTS complex (400 m track, floodlit courts/fields, IGC),
 * tree-lined avenues, lawns, a campus pond, and cyclists/walkers.
 *
 * Same contract style as the Mumbai map so builders stay conflict-free and the
 * composition returns the standard world object.
 *
 * COORDINATE SYSTEM
 *  - x,z in [-worldHalfSize, +worldHalfSize] (480), y up. Ground ~+0.5 (flat
 *    campus) with gentle variation; the pond sits lower (water).
 *  Layout matches the REAL campus (full interior road graph rechecked in Google Maps standard map view):
 *  - NORTH = +Z (campus faces Surat–Dumas Rd). WEST = -X (Piplod Main Rd, N–S).
 *  - ACADEMIC CORE = CENTER: Administration (north-center), New Central Library
 *    (central hero building), Class Room Complex, IC Engine Lab, Dept of
 *    Mathematics, NIET, CAD Lab, and the SVNIT Canteen clustered around it.
 *  - HOSTEL zone = EAST/NE/SOUTH (Vivekananda/Bhabha, MTB Bhavan Hostel,
 *    Gajjar Bhavan Hostel, Hostels 8/9/10...).
 *  - SPORTS (400 m Athletics Ground + SAC Ground + SVNIT Gym) = SOUTH-CENTER.
 *  - LAKE / View Garden = NORTH-WEST.
 *  - Player spawns at origin (0,0): keep a clear central plaza/quad there.
 *
 * BUILDER CONTRACT (each module exports one function):
 *  - terrainGreen.js  : export function buildTerrainGreen(scene, ctx)
 *  - academic.js      : export function buildAcademic(scene, ctx)
 *  - hostelsSports.js : export function buildHostelsSports(scene, ctx)
 *  - skyLife.js       : export function buildSkyAndLife(scene, ctx) -> { sun, ambient, sky }
 *
 *  ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *          registerObstacle(o), addUpdater(fn) }   // same shape as Mumbai
 *
 * RENDERING: MeshStandardMaterial (+ optional CC0 textures via a textures module),
 * instanced repeats (trees, lamps, hostels, benches), tier-gated, shadows only on
 * big static buildings, no external non-CC0 assets. Keep MEDIUM (A54) smooth.
 */

export const SVNIT = Object.freeze({
  worldHalfSize: 480,
  groundLevel: 0.5,
  pondLevel: 0.0,
  avenueHalfWidth: 7,      // main north–south avenue
  ringRadius: 300,         // approx ring road radius around the core
});

export const WGS84_TO_GAME = Object.freeze({
  // Survey bounding box from the 2026-05-30 Google Maps deep pass.
  // It is deterministic and useful for game placement, not survey-grade GIS.
  westLng: 72.77925,
  eastLng: 72.79025,
  southLat: 21.15845,
  northLat: 21.16765,
});

export function wgs84ToGame(latitude, longitude) {
  const b = WGS84_TO_GAME;
  const x = -SVNIT.worldHalfSize + ((longitude - b.westLng) / (b.eastLng - b.westLng)) * SVNIT.worldHalfSize * 2;
  const z = -SVNIT.worldHalfSize + ((latitude - b.southLat) / (b.northLat - b.southLat)) * SVNIT.worldHalfSize * 2;
  return { x, z };
}

// Standard/non-satellite Google Maps road pass, 2026-05-30.
// Coordinates are [longitude, latitude] and intentionally remain WGS84 so every
// builder uses the same deterministic transform above.
export const SURVEYED_ROADS_WGS84 = Object.freeze({
  road_main_gate_to_bhabha_straight: [[72.78550, 21.16695], [72.78578, 21.16605], [72.78605, 21.16520], [72.78638, 21.16425], [72.78678, 21.16320], [72.78720, 21.16225], [72.78772, 21.16115], [72.78839, 21.16010]],
  road_gate_admin_library_gajjar_spine: [[72.78550, 21.16695], [72.78542, 21.16620], [72.78535, 21.16555], [72.78535, 21.16475], [72.78515, 21.16390], [72.78495, 21.16320], [72.78455, 21.16235], [72.78455, 21.16145], [72.78475, 21.16055], [72.78462, 21.15880]],
  road_west_gate_academic_connector: [[72.78174, 21.16565], [72.78225, 21.16605], [72.78315, 21.16630], [72.78420, 21.16647], [72.78510, 21.16663], [72.78550, 21.16695]],
  road_academic_west_service_grid: [[72.78210, 21.16555], [72.78285, 21.16520], [72.78365, 21.16505], [72.78465, 21.16505], [72.78535, 21.16475], [72.78475, 21.16408], [72.78415, 21.16355], [72.78325, 21.16325], [72.78275, 21.16420], [72.78210, 21.16555]],
  road_academic_mid_cross_road: [[72.78275, 21.16420], [72.78370, 21.16475], [72.78465, 21.16475], [72.78535, 21.16475], [72.78605, 21.16435], [72.78638, 21.16425]],
  road_library_maths_loop: [[72.78515, 21.16390], [72.78585, 21.16425], [72.78638, 21.16425], [72.78678, 21.16320], [72.78645, 21.16282], [72.78572, 21.16255], [72.78505, 21.16282], [72.78495, 21.16320], [72.78515, 21.16390]],
  road_library_sports_connector: [[72.78495, 21.16320], [72.78455, 21.16235], [72.78455, 21.16145], [72.78475, 21.16055], [72.78545, 21.15995], [72.78620, 21.15995]],
  road_sports_west_service_path: [[72.77955, 21.16115], [72.78065, 21.16145], [72.78205, 21.16185], [72.78355, 21.16225], [72.78455, 21.16235]],
  road_athletics_edge_connector: [[72.78620, 21.15995], [72.78655, 21.16000], [72.78710, 21.16015], [72.78805, 21.16075], [72.78805, 21.16170], [72.78720, 21.16225], [72.78620, 21.16235]],
  road_hostel_8_9_10_spine: [[72.78720, 21.16225], [72.78795, 21.16255], [72.78865, 21.16305], [72.78920, 21.16325], [72.78955, 21.16265], [72.79008, 21.16186], [72.78985, 21.16120], [72.78905, 21.16045], [72.78839, 21.16010]],
  road_bhabha_vivekananda_internal_loop: [[72.78772, 21.16115], [72.78825, 21.16155], [72.78885, 21.16190], [72.78930, 21.16165], [72.78905, 21.16045], [72.78839, 21.16010], [72.78772, 21.16115]],
  road_south_hostel_connector: [[72.78462, 21.15880], [72.78555, 21.15925], [72.78655, 21.15975], [72.78750, 21.16005], [72.78839, 21.16010], [72.78905, 21.16045]],
  road_ne_residential_connector: [[72.78550, 21.16695], [72.78610, 21.16630], [72.78655, 21.16560], [72.78755, 21.16570], [72.78845, 21.16572], [72.78865, 21.16635], [72.78928, 21.16645], [72.78920, 21.16325]],
  road_west_edge_kargil_lake: [[72.77965, 21.16443], [72.78045, 21.16490], [72.78135, 21.16540], [72.78174, 21.16565], [72.78210, 21.16555]],
  road_north_frontage: [[72.78090, 21.16505], [72.78225, 21.16582], [72.78355, 21.16635], [72.78550, 21.16695], [72.78680, 21.16735], [72.78850, 21.16782], [72.79020, 21.16820]],
  road_gate1_east_sbi_atm_spur: [[72.78550, 21.16695], [72.78585, 21.16692], [72.78618, 21.16705]],
});

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Named campus zones (rectangles {x,z,w,d} or {xMin..zMax}; points {x,z};
 * circles {x,z,r}). Coordinates mirror the REAL SVNIT satellite layout.
 */
export const ZONES = Object.freeze({
  // Frontage / roads (campus faces Surat–Dumas Rd on the north; Extension/Piplod on west)
  gate:          { x: 66, z: 407 },                  // north main entrance bend from standard-map road pass
  piplodRoadX:   -430,                               // Extension Section / Piplod Main Rd (west, N–S)
  gajjarRoadZ:   -360,                               // Gajjar Bhavan Rd (south, E–W)
  spawn:         { x: 0, z: 0 },                     // central plaza (player spawn) — keep clear ~25u

  // --- Academic core (NORTH-CENTER) — real buildings (Google Maps) ---
  arcBuilding:   { x: -120, z: 330, w: 60, d: 45 },  // Research Center (ARC Building)
  hydraulicsLab: { x: -40, z: 362, w: 50, d: 38 },   // Advanced Hydraulics Lab
  lectureTheatre:{ x: 35, z: 320, w: 56, d: 40 },    // Lecture Theatre
  administration:{ x: 45, z: 268, w: 92, d: 50 },    // Administration Building
  adminGarden:   { x: 185, z: 320, w: 95, d: 72 },   // Main Administrative Garden (open)
  staffClub:     { x: 300, z: 330, w: 52, d: 40 },   // Staff Club (NE)
  sbiBank:       { x: 93, z: 430, w: 34, d: 24 },    // SBI ATM east of Gate 1; Maps label visible, centroid approximate
  cse:           { x: -185, z: 120, w: 72, d: 56 },  // Computer Science & Engineering (W)
  ee:            { x: 20, z: 112, w: 78, d: 56 },    // Electrical Engineering Dept (center)
  niet:          { x: 132, z: 122, w: 42, d: 34 },   // NIET
  canteen:       { x: 92, z: 162, w: 34, d: 28 },    // SVNIT Canteen
  classRooms:    { x: 112, z: 82, w: 82, d: 56 },    // Class Room Complex (center-east)
  boilerLab:     { x: -12, z: 30, w: 40, d: 32 },    // Boiler Lab
  icEngineLab:   { x: 48, z: 20, w: 46, d: 38 },     // Internal Combustion Engine Lab
  cryogenicsLab: { x: -62, z: -28, w: 42, d: 34 },   // Cryogenics Lab
  cadLab:        { x: -150, z: -8, w: 46, d: 34 },   // CAD Lab (SW)
  dispensary:    { x: -235, z: -42, w: 44, d: 34 },  // SVNIT Dispensary (W)
  deptPhysics:   { x: 250, z: 35, w: 54, d: 42 },    // Department of Physics (E)
  deptMath:      { x: 182, z: -55, w: 54, d: 42 },   // Department of Mathematics (SE of core)
  library:       { x: 25, z: -82, w: 92, d: 72 },    // New Central Library (HERO; south end of core)
  academicBelt:  { xMin: -270, xMax: 330, zMin: -110, zMax: 385 },

  // --- Hostel zone (EAST, runs N–S) ---
  vivekanandaBhavan: { x: 300, z: 95, w: 72, d: 50 },   // Swami Vivekananda Bhavan (NE)
  bhabhaBhavan:      { x: 330, z: -175, w: 72, d: 50 }, // Bhabha Bhavan (SE)
  mtbBhavanHostel:   { x: 395, z: 355, w: 76, d: 54 },  // MTB Bhavan Hostel (NE unmarked Maps building)
  gajjarBhavanHostel:{ x: 70, z: -330, w: 78, d: 56 },  // Gajjar Bhavan Hostel (south-west)
  hostelZone:    { xMin: 240, xMax: 448, zMin: -210, zMax: 150 }, // Bhavans + Hostels 8/9/10 Rd

  // --- Sports + SW precinct (center-south / south-west) ---
  athletics:     { x: -20, z: -185, w: 220, d: 140 },// 400 m Athletics Ground (campus center)
  sacGround:     { x: -95, z: -240, w: 110, d: 90 }, // SAC Ground
  physEd:        { x: 20, z: -290, w: 60, d: 40 },   // Department of Physical Education
  gym:           { x: -25, z: -315, w: 56, d: 42 },  // SVNIT Gym
  volleyball:    { x: 72, z: -350, w: 60, d: 42 },   // Volleyball Ground
  temple:        { x: -150, z: -290, w: 30, d: 30 }, // Chandramauleshwar Temple (SW)
  centralWorkshop:{ x: -100, z: -348, w: 58, d: 38 },// Central Workshop / Stores (SW, beside Gajjar Bhavan Hostel — unmarked on Maps)
  shootingRange: { x: -300, z: -210, w: 70, d: 46 }, // SK Shooting Academy (Air Rifle/Pistol, SW)
  sports:        { xMin: -340, xMax: 140, zMin: -380, zMax: -110 },

  // --- Green / water ---
  lake:          { x: -300, z: 150, r: 62 },         // Lake View Garden (west-center, near Gaurav Path)
  pond:          { x: -300, z: 150, r: 62 },         // alias consumed by groundY()
  lawn:          { xMin: -120, xMax: 150, zMin: -110, zMax: 360 },
  // West-side landmarks (real): Estate Section, Night Bazaar, Kargil Chowk, SVP School (N).
  estateSection: { x: -300, z: -10, w: 50, d: 38 },
  // NE/top-right: staff residential quarters (R6–R19) + Director's Bungalow + Reserve Forest.
  quartersZone:  { xMin: 240, xMax: 450, zMin: 230, zMax: 430 },
});

/**
 * The full authoritative SVNIT hostel set (official site + brochure), with
 * best-effort world positions from Google Maps search pins and visual/manual
 * corrections (hostels are spread: boys mostly center-east + Gajjar south;
 * girls' Bhavans grouped NE including MTB). Builders
 * place a named block per entry. NOT GPS-exact — faithful approximation.
 */
export const HOSTELS = Object.freeze([
  { name: 'Swami Vivekananda Bhavan', x: 300, z: 95, group: 'boys' },
  { name: 'Nehru Bhavan', x: 332, z: 5, group: 'boys' },
  { name: 'Bhabha Bhavan', x: 268, z: -125, group: 'boys' },
  { name: 'Gajjar Bhavan Hostel', x: 70, z: -330, group: 'boys' }, // south-west, on Gajjar Bhavan Rd
  { name: 'Tagore Bhavan', x: 384, z: -55, group: 'boys' },
  { name: 'Raman Bhavan', x: 384, z: -150, group: 'boys' },     // family/married scholars
  { name: 'ABV / EWS Hostel', x: 300, z: -205, group: 'boys' },
  { name: 'MTB Bhavan Hostel', x: 395, z: 355, group: 'girls' }, // girls, est. 2009 — NE (top-right), unlabeled on Maps
  { name: 'Sarabhai Bhavan', x: 415, z: 285, group: 'girls' },
  { name: 'Narmad Bhavan', x: 420, z: 220, group: 'girls' },
  { name: 'Sardar Vallabhbhai Patel Bhavan (Guest House)', x: 150, z: 360, group: 'guest' },
]);

/** Names only (compat). */
export const HOSTEL_NAMES = Object.freeze(HOSTELS.map((h) => h.name));

/** True if (x,z) is over the campus pond. */
export function isPond(x, z) {
  const p = ZONES.pond;
  return Math.hypot(x - p.x, z - p.z) < p.r;
}

/** Authoritative ground height. Builders MUST match this. */
export function groundY(x, z) {
  const p = ZONES.pond;
  const dp = Math.hypot(x - p.x, z - p.z);
  if (dp < p.r) {
    // pond: dip to water level with a gently sloped bank
    const bank = Math.min(1, dp / p.r);
    return SVNIT.pondLevel * (1 - bank) + flatGround(x, z) * bank;
  }
  return flatGround(x, z);
}

function flatGround(x, z) {
  return (
    SVNIT.groundLevel +
    Math.sin(x * 0.010) * 0.18 +
    Math.cos(z * 0.012) * 0.18
  );
}

/** Is (x,z) on the corrected straight main avenue from Gate 1 to Bhabha? */
export function onMainAvenue(x, z) {
  const pts = SURVEYED_ROADS_WGS84.road_main_gate_to_bhabha_straight.map(([lng, lat]) => wgs84ToGame(lat, lng));
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / len2));
    const px = a.x + dx * t, pz = a.z + dz * t;
    best = Math.min(best, Math.hypot(x - px, z - pz));
  }
  return best < SVNIT.avenueHalfWidth;
}

/** Rough helper: is a point inside an axis-aligned zone rect? */
export function inRect(x, z, r) {
  return x >= (r.xMin ?? r.x - r.w / 2) && x <= (r.xMax ?? r.x + r.w / 2) &&
         z >= (r.zMin ?? r.z - r.d / 2) && z <= (r.zMax ?? r.z + r.d / 2);
}
