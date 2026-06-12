import { describe, it, expect } from 'vitest';
import * as svnitSrc from '../../src/world/svnit/layout.js';
import * as svnitXr from '../../src/profile-xr/world/svnit/layout.js';
import * as mumbai from '../../src/world/mumbai/layout.js';

// SVNIT layout ships identically in the flat + VR profiles; assert both copies.
describe.each([['src', svnitSrc], ['profile-xr', svnitXr]])('SVNIT layout (%s)', (_label, L) => {
  it('constants + frozen tables', () => {
    expect(L.SVNIT.worldHalfSize).toBe(480);
    expect(Object.isFrozen(L.ZONES)).toBe(true);
    expect(Object.isFrozen(L.HOSTELS)).toBe(true);
    expect(L.HOSTEL_NAMES.length).toBe(L.HOSTELS.length);
    expect(L.HOSTEL_NAMES).toContain('Gajjar Bhavan Hostel');
  });
  it('mulberry32 is deterministic, in [0,1), and seed-sensitive', () => {
    const a = L.mulberry32(123); const b = L.mulberry32(123);
    const seqA = [a(), a(), a()]; const seqB = [b(), b(), b()];
    expect(seqA).toEqual(seqB);
    for (const v of seqA) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThan(1); }
    const c = L.mulberry32(124);
    expect(c()).not.toBe(seqA[0]);
  });
  it('wgs84ToGame maps the survey box corners to the world extremes', () => {
    const b = L.WGS84_TO_GAME;
    const sw = L.wgs84ToGame(b.southLat, b.westLng);
    const ne = L.wgs84ToGame(b.northLat, b.eastLng);
    expect(sw.x).toBeCloseTo(-L.SVNIT.worldHalfSize, 3);
    expect(sw.z).toBeCloseTo(-L.SVNIT.worldHalfSize, 3);
    expect(ne.x).toBeCloseTo(L.SVNIT.worldHalfSize, 3);
    expect(ne.z).toBeCloseTo(L.SVNIT.worldHalfSize, 3);
  });
  it('isPond + groundY dip at the pond center, flat elsewhere', () => {
    const p = L.ZONES.pond;
    expect(L.isPond(p.x, p.z)).toBe(true);
    expect(L.isPond(p.x + p.r + 50, p.z)).toBe(false);
    expect(L.groundY(p.x, p.z)).toBeCloseTo(L.SVNIT.pondLevel, 5);
    const gy = L.groundY(200, 200);
    expect(gy).toBeGreaterThan(0.1);  // flat campus ~0.5 +/- undulation
    expect(gy).toBeLessThan(1.0);
  });
  it('onMainAvenue is true near the surveyed avenue and false far away', () => {
    // first vertex of the surveyed gate->Bhabha road ([lng, lat]); transform to game coords
    const [lng, lat] = L.SURVEYED_ROADS_WGS84.road_main_gate_to_bhabha_straight[0];
    const pt = L.wgs84ToGame(lat, lng);
    expect(L.onMainAvenue(pt.x, pt.z)).toBe(true);
    expect(L.onMainAvenue(-470, -470)).toBe(false);
  });
  it('inRect handles {x,w,d} and {xMin..zMax} rectangles', () => {
    expect(L.inRect(45, 268, L.ZONES.administration)).toBe(true); // center of admin
    expect(L.inRect(9999, 9999, L.ZONES.administration)).toBe(false);
    expect(L.inRect(0, 0, L.ZONES.academicBelt)).toBe(true);
  });
});

describe('Mumbai layout', () => {
  it('constants + frozen zones', () => {
    expect(mumbai.MUMBAI.worldHalfSize).toBe(480);
    expect(mumbai.MUMBAI.seaLevel).toBe(0);
    expect(Object.isFrozen(mumbai.ZONES)).toBe(true);
  });
  it('mulberry32 deterministic', () => {
    const a = mumbai.mulberry32(7); const b = mumbai.mulberry32(7);
    expect([a(), a()]).toEqual([b(), b()]);
  });
  it('coastline / isSea / distFromShore agree', () => {
    const z = 50;
    const cx = mumbai.coastlineX(z);
    expect(mumbai.isSea(cx - 1, z)).toBe(true);
    expect(mumbai.isSea(cx + 1, z)).toBe(false);
    expect(mumbai.distFromShore(cx + 10, z)).toBeCloseTo(10, 5);
    expect(mumbai.distFromShore(cx - 10, z)).toBeCloseTo(-10, 5);
  });
  it('groundY: sea level over the sea, land height inland, beach ramp at Chowpatty', () => {
    expect(mumbai.groundY(-470, 0)).toBe(mumbai.MUMBAI.seaLevel);   // far west = sea
    const land = mumbai.groundY(400, 0);
    expect(land).toBeGreaterThan(1.0);                              // inland city ~1.2
    const ch = mumbai.ZONES.chowpatty;
    expect(typeof mumbai.groundY(ch.x + 5, ch.z)).toBe('number');  // beach ramp path
  });
  it('promenade -> road -> city bands run west to east in order', () => {
    const z = 0;
    const prom = mumbai.promenadeBand(z);
    const road = mumbai.roadBand(z);
    const cityX = mumbai.cityStartX(z);
    expect(prom[1]).toBeCloseTo(road[0], 5);
    expect(road[1]).toBeCloseTo(cityX, 5);
    expect(cityX).toBeGreaterThan(prom[0]);
  });
  it('inner street grid: cached, sorted, distance + push-off helpers', () => {
    const av = mumbai.innerAvenueXs();
    const st = mumbai.innerStreetZs();
    expect(av).toBe(mumbai.innerAvenueXs()); // cached (same ref)
    expect([...av]).toEqual([...av].sort((p, q) => p - q));
    expect([...st]).toEqual([...st].sort((p, q) => p - q));
    // a point on an avenue centreline is on-road; pushOffInnerRoad moves it off.
    const x0 = av[Math.floor(av.length / 2)];
    const z0 = st[Math.floor(st.length / 2)];
    expect(mumbai.isOnInnerRoad(x0, z0)).toBe(true);
    expect(mumbai.innerRoadDist(x0, z0)).toBeCloseTo(0, 5);
    const [nx, nz] = mumbai.pushOffInnerRoad(x0, z0, 10);
    expect(mumbai.isOnInnerRoad(nx, nz)).toBe(false);
    expect(mumbai.innerRoadDist(9999, 9999)).toBeGreaterThan(mumbai.INNER.roadHalf);
  });
});
