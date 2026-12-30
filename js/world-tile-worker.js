// Off-main-thread Web Worker that decodes a GTA2 1 km pack and generates:
//   - Merged per-material BufferGeometry typed arrays with offline party-wall culling
//   - Dedicated vertex-colored `trim` geometry (parapets, cornices, SF/Boston bay windows, 3D pitched/mansard/dome roofs)
//   - Compact house & church records for close-range buildHouses() / buildChurches()
//   - Per-pack building detail placements (water towers, HVAC chillers, fire escapes, scaffold sheds, storefront lights)
//   - Pack collision AABBs/polygons and minimap footprints
//
// Zero Three.js imports; transfers all ArrayBuffers zero-copy back to the main thread.

import earcut from './earcut.js';
import {
  decodeWorldPack,
  FLAG_IS_HOUSE,
  FLAG_IS_PART,
  FLAG_STOREFRONTS,
  ARCH_BAY_WINDOW,
  ARCH_CORNICE,
  ARCH_PARAPET,
  KNOWN_WALL_COLOR,
  KNOWN_ROOF_COLOR,
} from './world-pack-codec.js';

const WALL_LOT_LINE = 3;
const BAY_GLASS_R = 0.04;
const BAY_GLASS_G = 0.07;
const BAY_GLASS_B = 0.11;
const ROOF_CHURCH = 10;
const MAX_SHEDS_PER_PACK = 12;
const MAX_STORE_SPOTS_PER_PACK = 64;

function createBucket() {
  return {
    positions: [],
    normals: [],
    boxes: [],
    walls: [],
    ground: [],
    tint: [],
    indices: [],
  };
}

function createTrimBucket() {
  return {
    positions: [],
    normals: [],
    colors: [],
    indices: [],
  };
}

function makeSeedRng(seed) {
  let s = (Math.imul(seed | 0, 2654435761) >>> 0) || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Convert sRGB 0..255 byte to linear float (matches Three.js vertex/color space)
function srgbToLinear(byte) {
  const c = byte / 255.0;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, zi = ring[i].z;
    const xj = ring[j].x, zj = ring[j].z;
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / ((zj - zi) || 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygon(x, z, poly) {
  if (!pointInRing(x, z, poly.outer)) return false;
  for (let i = 0; i < poly.holes.length; i++) {
    if (pointInRing(x, z, poly.holes[i])) return false;
  }
  return true;
}

function boxOverlapsPolygon(poly, minX, maxX, minZ, maxZ) {
  const outer = poly.outer;
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i];
    if (p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ) return true;
  }
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  if (pointInRing(cx, cz, outer)) return true;
  return (
    pointInRing(minX, minZ, outer) ||
    pointInRing(maxX, minZ, outer) ||
    pointInRing(minX, maxZ, outer) ||
    pointInRing(maxX, maxZ, outer)
  );
}

function computeFootprintOBB(outer) {
  if (!outer || outer.length < 3) return null;
  let best = 0, ux = 1, uz = 0;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i], c = outer[(i + 1) % outer.length];
    const dx = c.x - a.x, dz = c.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len > best) {
      best = len;
      ux = dx / len;
      uz = dz / len;
    }
  }
  if (best < 1.0) return null;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity, area2 = 0;
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i], q = outer[(i + 1) % outer.length];
    const u = p.x * ux + p.z * uz;
    const v = -p.x * uz + p.z * ux;
    if (u < u0) u0 = u;
    if (u > u1) u1 = u;
    if (v < v0) v0 = v;
    if (v > v1) v1 = v;
    area2 += p.x * q.z - q.x * p.z;
  }
  let L = u1 - u0, W = v1 - v0;
  let ax = ux, az = uz;
  if (W > L) {
    const tmp = L; L = W; W = tmp;
    ax = -uz; az = ux;
  }
  const cu = (u0 + u1) * 0.5;
  const cv = (v0 + v1) * 0.5;
  const area = Math.abs(area2) * 0.5;
  return {
    cx: cu * ux - cv * uz,
    cz: cu * uz + cv * ux,
    ax, az,
    bx: -az, bz: ax,
    L, W,
    area,
    fill: (L * W > 0.1) ? area / (L * W) : 0,
  };
}

function emitTrimTri(trim, x0, y0, z0, x1, y1, z1, x2, y2, z2, r, g, b) {
  const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
  const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
  let nx = e1y * e2z - e1z * e2y;
  let ny = e1z * e2x - e1x * e2z;
  let nz = e1x * e2y - e1y * e2x;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len; ny /= len; nz /= len;
  const base = trim.positions.length / 3;
  trim.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
  trim.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  trim.colors.push(r, g, b, r, g, b, r, g, b);
  trim.indices.push(base, base + 1, base + 2);
}

// Emit an oriented quad (outer-facing when normal matches cross((b-a), (0,1,0)))
function emitTrimQuad(trim, x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3, nx, ny, nz, r, g, b) {
  const base = trim.positions.length / 3;
  trim.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  trim.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  trim.colors.push(r, g, b, r, g, b, r, g, b, r, g, b);
  trim.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

function emitTrimQuadAuto(trim, a, b, c, d, r, g, bCol) {
  emitTrimTri(trim, a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], r, g, bCol);
  emitTrimTri(trim, a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2], r, g, bCol);
}

// Emit an oriented box aligned along tangent (tx, tz) and outward normal (nx, nz)
function emitOrientedBox(trim, cx, cy, cz, tx, tz, nx, nz, halfW, halfH, halfD, r, g, b) {
  const wx = tx * halfW, wz = tz * halfW;
  const dx = nx * halfD, dz = nz * halfD;
  const y0 = cy - halfH, y1 = cy + halfH;
  const fx0 = cx - wx + dx, fz0 = cz - wz + dz;
  const fx1 = cx + wx + dx, fz1 = cz + wz + dz;
  const bx0 = cx - wx - dx, bz0 = cz - wz - dz;
  const bx1 = cx + wx - dx, bz1 = cz + wz - dz;

  emitTrimQuad(trim, fx0, y0, fz0, fx1, y0, fz1, fx1, y1, fz1, fx0, y1, fz0, nx, 0, nz, r, g, b);
  emitTrimQuad(trim, bx1, y0, bz1, bx0, y0, bz0, bx0, y1, bz0, bx1, y1, bz1, -nx, 0, -nz, r, g, b);
  emitTrimQuad(trim, fx1, y0, fz1, bx1, y0, bz1, bx1, y1, bz1, fx1, y1, fz1, tx, 0, tz, r, g, b);
  emitTrimQuad(trim, bx0, y0, bz0, fx0, y0, fz0, fx0, y1, fz0, bx0, y1, bz0, -tx, 0, -tz, r, g, b);
  emitTrimQuad(trim, fx0, y1, fz0, fx1, y1, fz1, bx1, y1, bz1, bx0, y1, bz0, 0, 1, 0, r, g, b);
  emitTrimQuad(trim, bx0, y0, bz0, bx1, y0, bz1, fx1, y0, fz1, fx0, y0, fz0, 0, -1, 0, r, g, b);
}

function emitArchitecturalRoof(trim, poly, roofCode, ctx) {
  if (roofCode < 1 || roofCode > 8 || poly.holes.length > 0) return 0;
  const obb = computeFootprintOBB(poly.outer);
  if (!obb || obb.L < 4.0 || obb.W < 3.5 || obb.L * obb.W > 2800 || obb.fill < 0.72) return 0;

  const { cx, cz, ax, az, bx, bz, L, W } = obb;
  const hl = L * 0.5 + 0.15;
  const hw = W * 0.5 + 0.15;
  const y0 = ctx.top - 0.02;
  const P = (u, v, y) => [cx + ax * u + bx * v, y, cz + az * u + bz * v];
  const { rr, rg, rb, wr, wg, wb } = ctx;

  // Ensure outward normals on pitched faces (cross(b-a, c-a) points up/out)
  if (roofCode === 1 || roofCode === 4 || roofCode === 5) {
    // Gabled / gambrel / half-hipped
    const rh = Math.max(1.4, Math.min(4.6, W * 0.28));
    const yR = y0 + rh;
    const c00 = P(-hl, -hw, y0), c10 = P(hl, -hw, y0), c11 = P(hl, hw, y0), c01 = P(-hl, hw, y0);
    const r0 = P(-hl, 0, yR), r1 = P(hl, 0, yR);
    emitTrimQuadAuto(trim, c00, r0, r1, c10, rr, rg, rb);
    emitTrimQuadAuto(trim, c11, r1, r0, c01, rr * 0.90, rg * 0.90, rb * 0.90);
    emitTrimTri(trim, c01[0], c01[1], c01[2], r0[0], r0[1], r0[2], c00[0], c00[1], c00[2], wr, wg, wb);
    emitTrimTri(trim, c10[0], c10[1], c10[2], r1[0], r1[1], r1[2], c11[0], c11[1], c11[2], wr, wg, wb);
    return 6;
  }

  if (roofCode === 2 || roofCode === 3) {
    // Hipped (ridge) or pyramidal (apex)
    const rh = Math.max(1.4, Math.min(4.5, W * 0.30));
    const yR = y0 + rh;
    const c00 = P(-hl, -hw, y0), c10 = P(hl, -hw, y0), c11 = P(hl, hw, y0), c01 = P(-hl, hw, y0);
    if (roofCode === 3 || L - W < 1.2) {
      const apex = P(0, 0, yR);
      emitTrimTri(trim, c00[0], c00[1], c00[2], apex[0], apex[1], apex[2], c10[0], c10[1], c10[2], rr, rg, rb);
      emitTrimTri(trim, c10[0], c10[1], c10[2], apex[0], apex[1], apex[2], c11[0], c11[1], c11[2], rr * 0.92, rg * 0.92, rb * 0.92);
      emitTrimTri(trim, c11[0], c11[1], c11[2], apex[0], apex[1], apex[2], c01[0], c01[1], c01[2], rr * 0.86, rg * 0.86, rb * 0.86);
      emitTrimTri(trim, c01[0], c01[1], c01[2], apex[0], apex[1], apex[2], c00[0], c00[1], c00[2], rr * 0.94, rg * 0.94, rb * 0.94);
      return 4;
    }
    const rOff = Math.max(0.4, hl - hw);
    const r0 = P(-rOff, 0, yR), r1 = P(rOff, 0, yR);
    emitTrimQuadAuto(trim, c00, r0, r1, c10, rr, rg, rb);
    emitTrimQuadAuto(trim, c11, r1, r0, c01, rr * 0.90, rg * 0.90, rb * 0.90);
    emitTrimTri(trim, c01[0], c01[1], c01[2], r0[0], r0[1], r0[2], c00[0], c00[1], c00[2], rr * 0.86, rg * 0.86, rb * 0.86);
    emitTrimTri(trim, c10[0], c10[1], c10[2], r1[0], r1[1], r1[2], c11[0], c11[1], c11[2], rr * 0.94, rg * 0.94, rb * 0.94);
    return 6;
  }

  if (roofCode === 6) {
    // Skillion (mono-pitch)
    const rh = Math.max(1.2, Math.min(3.5, W * 0.20));
    const c00 = P(-hl, -hw, y0), c10 = P(hl, -hw, y0), c11 = P(hl, hw, y0 + rh), c01 = P(-hl, hw, y0 + rh);
    const b11 = P(hl, hw, y0), b01 = P(-hl, hw, y0);
    emitTrimQuadAuto(trim, c00, c01, c11, c10, rr, rg, rb);
    emitTrimQuadAuto(trim, c11, c01, b01, b11, wr, wg, wb);
    emitTrimTri(trim, c00[0], c00[1], c00[2], b01[0], b01[1], b01[2], c01[0], c01[1], c01[2], wr, wg, wb);
    emitTrimTri(trim, c10[0], c10[1], c10[2], c11[0], c11[1], c11[2], b11[0], b11[1], b11[2], wr, wg, wb);
    return 6;
  }

  if (roofCode === 7) {
    // Octagonal dome + lantern cap
    const rad = Math.min(hl, hw) * 0.85;
    const hDome = Math.min(6.0, rad * 0.85);
    const segs = 8;
    const yMid = y0 + hDome * 0.62;
    const rMid = rad * 0.66;
    const apex = [cx, y0 + hDome, cz];
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const p0 = [cx + Math.cos(a0) * rad, y0, cz + Math.sin(a0) * rad];
      const p1 = [cx + Math.cos(a1) * rad, y0, cz + Math.sin(a1) * rad];
      const m0 = [cx + Math.cos(a0) * rMid, yMid, cz + Math.sin(a0) * rMid];
      const m1 = [cx + Math.cos(a1) * rMid, yMid, cz + Math.sin(a1) * rMid];
      emitTrimQuadAuto(trim, p0, m0, m1, p1, rr, rg, rb);
      emitTrimTri(trim, m0[0], m0[1], m0[2], apex[0], apex[1], apex[2], m1[0], m1[1], m1[2], rr * 1.06, rg * 1.06, rb * 1.06);
    }
    return segs * 3;
  }

  // roofCode === 8: Parisian Haussmann mansard with dormers
  const inset = Math.min(1.1, hw * 0.32, hl * 0.32);
  const yTop = y0 + 2.3;
  const o00 = P(-hl, -hw, y0), o10 = P(hl, -hw, y0), o11 = P(hl, hw, y0), o01 = P(-hl, hw, y0);
  const t00 = P(-hl + inset, -hw + inset, yTop), t10 = P(hl - inset, -hw + inset, yTop);
  const t11 = P(hl - inset, hw - inset, yTop), t01 = P(-hl + inset, hw - inset, yTop);
  emitTrimQuadAuto(trim, o00, t00, t10, o10, rr, rg, rb);
  emitTrimQuadAuto(trim, o10, t10, t11, o11, rr * 0.90, rg * 0.90, rb * 0.90);
  emitTrimQuadAuto(trim, o11, t11, t01, o01, rr * 0.95, rg * 0.95, rb * 0.95);
  emitTrimQuadAuto(trim, o01, t01, t00, o00, rr * 0.88, rg * 0.88, rb * 0.88);
  emitTrimQuad(trim, t00[0], t00[1], t00[2], t01[0], t01[1], t01[2], t11[0], t11[1], t11[2], t10[0], t10[1], t10[2], 0, 1, 0, rr * 0.72, rg * 0.72, rb * 0.72);
  let tris = 10;
  // Compact dormer boxes on the two long mansard slopes
  const dormers = Math.min(4, Math.floor((L - 2.0) / 4.2));
  if (dormers >= 1 && W >= 6.0) {
    for (let i = 0; i < dormers; i++) {
      const u = ((i + 0.5) / dormers - 0.5) * (L - 2.6);
      const vOff = hw - inset * 0.45;
      emitOrientedBox(trim, cx + ax * u + bx * vOff, y0 + 1.0, cz + az * u + bz * vOff, ax, az, bx, bz, 0.55, 0.62, 0.35, ctx.trimR, ctx.trimG, ctx.trimB);
      emitOrientedBox(trim, cx + ax * u - bx * vOff, y0 + 1.0, cz + az * u - bz * vOff, ax, az, -bx, -bz, 0.55, 0.62, 0.35, ctx.trimR, ctx.trimG, ctx.trimB);
      tris += 24;
    }
  }
  return tris;
}

function decodeBuildingPolygons(rings, edges, dictX, dictZ, rCount, cursors) {
  const polyList = [];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;

  for (let ri = 0; ri < rCount; ri++) {
    const vCount = rings.vertCount[cursors.ring];
    const isHole = rings.isHole[cursors.ring] === 1;
    cursors.ring++;

    const pts = new Array(vCount);
    const wkinds = new Uint8Array(vCount);
    const whids = new Float32Array(vCount);

    for (let vi = 0; vi < vCount; vi++) {
      const dictIdx = edges.vertIdx[cursors.edge];
      const px = dictX[dictIdx] * 0.1;
      const pz = dictZ[dictIdx] * 0.1;
      pts[vi] = { x: px, z: pz };
      wkinds[vi] = edges.wallKind[cursors.edge];
      whids[vi] = edges.hiddenDm[cursors.edge] * 0.1;
      cursors.edge++;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }

    if (!isHole) {
      polyList.push({
        outer: pts,
        holes: [],
        outerKinds: wkinds,
        outerHiddens: whids,
        holeKinds: [],
        holeHiddens: [],
      });
    } else if (polyList.length > 0) {
      const cur = polyList[polyList.length - 1];
      cur.holes.push(pts);
      cur.holeKinds.push(wkinds);
      cur.holeHiddens.push(whids);
    }
  }

  return { polyList, minX, maxX, minZ, maxZ };
}

function overlapsAnyLandmark(polyList, minX, maxX, minZ, maxZ, landmarkReserves) {
  for (let li = 0; li < landmarkReserves.length; li++) {
    const lr = landmarkReserves[li];
    if (maxX < lr.x0 || minX > lr.x1 || maxZ < lr.z0 || minZ > lr.z1) continue;
    for (let pi = 0; pi < polyList.length; pi++) {
      if (boxOverlapsPolygon(polyList[pi], lr.x0, lr.x1, lr.z0, lr.z1)) return true;
    }
  }
  return false;
}

function emitBayWindows(trim, mx, mz, tx, tz, nx, nz, width, ctx) {
  const bayCount = Math.min(2, Math.floor((width - 1.6) / 6.0));
  const bayTop = ctx.top - 0.85;
  const bayBot = ctx.ground + (ctx.hasStorefronts ? 3.55 : 2.95);
  const bayH = bayTop - bayBot;
  if (bayCount < 1 || bayH < 2.4) return 0;

  const bayCy = (bayTop + bayBot) * 0.5;
  const bayHalfW = 1.05;
  const bayHalfD = 0.42;
  const nFloors = Math.max(1, Math.min(5, Math.floor(bayH / 3.2)));
  const wHalfW = bayHalfW * 0.72;
  const wHalfH = 0.66;
  let tris = 0;

  for (let bk = 0; bk < bayCount; bk++) {
    const u = ((bk + 0.5) / bayCount - 0.5) * (width - 1.8);
    const bx = mx + tx * u + nx * bayHalfD;
    const bz = mz + tz * u + nz * bayHalfD;
    emitOrientedBox(
      trim, bx, bayCy, bz, tx, tz, nx, nz,
      bayHalfW, bayH * 0.5, bayHalfD,
      ctx.wr * 0.96, ctx.wg * 0.96, ctx.wb * 0.96,
    );
    emitOrientedBox(
      trim, bx + nx * 0.04, bayTop + 0.10, bz + nz * 0.04, tx, tz, nx, nz,
      bayHalfW + 0.08, 0.10, bayHalfD + 0.06,
      ctx.trimR, ctx.trimG, ctx.trimB,
    );
    const wx = bx + nx * (bayHalfD + 0.03);
    const wz = bz + nz * (bayHalfD + 0.03);
    for (let fl = 0; fl < nFloors; fl++) {
      const fy = bayBot + (fl + 0.52) * (bayH / nFloors);
      emitTrimQuad(
        trim,
        wx - tx * wHalfW, fy - wHalfH, wz - tz * wHalfW,
        wx + tx * wHalfW, fy - wHalfH, wz + tz * wHalfW,
        wx + tx * wHalfW, fy + wHalfH, wz + tz * wHalfW,
        wx - tx * wHalfW, fy + wHalfH, wz - tz * wHalfW,
        nx, 0, nz,
        BAY_GLASS_R, BAY_GLASS_G, BAY_GLASS_B,
      );
      tris += 2;
    }
    tris += 24;
  }
  return tris;
}

// Baked 3D architectural relief (merged into pack's `trim` mesh)
function emitWallRelief(trim, a, b, tx, tz, nx, nz, width, wkind, ctx) {
  const mx = (a.x + b.x) * 0.5;
  const mz = (a.z + b.z) * 0.5;
  let tris = 0;

  if (ctx.hasParapet && width >= 3.0) {
    emitOrientedBox(
      trim,
      mx - nx * 0.17, ctx.top + 0.32, mz - nz * 0.17,
      tx, tz, nx, nz,
      width * 0.5, 0.33, 0.18,
      ctx.trimR * 0.85, ctx.trimG * 0.85, ctx.trimB * 0.85,
    );
    tris += 12;
  }
  if (ctx.hasCornice && wkind <= 1 && width >= 5.0) {
    emitOrientedBox(
      trim,
      mx + nx * 0.18, ctx.top - 0.22, mz + nz * 0.18,
      tx, tz, nx, nz,
      width * 0.5, 0.22, 0.24,
      ctx.trimR, ctx.trimG, ctx.trimB,
    );
    tris += 12;
  }
  if (ctx.hasBay && wkind <= 1 && width >= 7.0 && ctx.height >= 6.5) {
    tris += emitBayWindows(trim, mx, mz, tx, tz, nx, nz, width, ctx);
  }
  return tris;
}

function recordEdgeDetails(a, b, nx, nz, width, wkind, ctx, details, edgeState, rng) {
  const mx = (a.x + b.x) * 0.5;
  const mz = (a.z + b.z) * 0.5;
  if (
    ctx.allowFireEscapes &&
    !ctx.isGlass &&
    !ctx.isPart &&
    ctx.kind <= 2 &&
    ctx.height >= 9.0 &&
    ctx.height <= 30.0 &&
    width >= 5.2 &&
    edgeState.feCount < 2 &&
    edgeState.wantFe
  ) {
    const storey = 3.15;
    const floors = Math.floor((ctx.height + 0.22) / storey);
    if (floors >= 3) {
      const landings = Math.min(floors - 1, 7);
      details.fireEscapes.push({
        x: mx + nx * 0.55,
        y: ctx.ground + storey + 0.1,
        z: mz + nz * 0.55,
        h: (landings - 1) * storey + 1,
        storey,
        landings,
        facing: Math.atan2(nx, nz),
      });
      edgeState.feCount++;
    }
  }
  if (!ctx.hasStorefronts || ctx.isPart) return;
  if (width >= 8.0 && details.scaffoldSheds.length < MAX_SHEDS_PER_PACK && rng() < 0.025) {
    details.scaffoldSheds.push({
      x: mx + nx * 2.0,
      y: ctx.ground + 0.22,
      z: mz + nz * 2.0,
      w: 3.8,
      d: Math.min(8.5, width - 2.0),
      ry: Math.atan2(-nz, nx),
    });
  }
  if (width >= 5.5 && edgeState.spotCount < 2 && details.storeSpots.length < MAX_STORE_SPOTS_PER_PACK) {
    details.storeSpots.push({
      x: mx + nx * 1.4,
      y: ctx.ground + 3.4,
      z: mz + nz * 1.4,
      nx,
      nz,
      themeIdx: ctx.seedInt % 5,
    });
    edgeState.spotCount++;
  }
}

function emitRingWalls(bucket, trim, ring, ctx, stats, details, edgeState, rng) {
  const { pts, kinds, hiddens, isHole } = ring;
  const n = pts.length;

  for (let j = 0; j < n; j++) {
    const a = pts[j];
    const b = pts[(j + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const width = Math.hypot(dx, dz);
    if (width < 0.05) continue;

    stats.totalWalls++;
    const wkind = kinds[j];
    const hiddenM = hiddens[j];
    let wallBase = ctx.base;
    let exposedH = ctx.height;

    if (!ctx.isPart && wkind === WALL_LOT_LINE) {
      if (hiddenM >= ctx.height - 0.35) {
        stats.skippedPartyWalls++;
        continue;
      }
      if (hiddenM > 0.5) {
        wallBase = Math.max(ctx.base, ctx.ground + hiddenM);
        exposedH = Math.max(0.1, ctx.top - wallBase);
      }
    }

    const nx = -dz / width;
    const nz = dx / width;
    const tx = dx / width;
    const tz = dz / width;
    const spanY = ctx.top - wallBase;
    const reverse = (Math.abs(dz) >= Math.abs(dx) ? dz : dx) < 0;

    const vOff = bucket.positions.length / 3;
    bucket.positions.push(
      a.x, wallBase, a.z,
      b.x, wallBase, b.z,
      a.x, ctx.top, a.z,
      b.x, ctx.top, b.z,
    );
    for (let k = 0; k < 4; k++) {
      bucket.normals.push(nx, 0, nz);
      bucket.boxes.push(width, ctx.height, exposedH, ctx.seedTone);
      bucket.walls.push(reverse ? 1 - (k % 2) : (k % 2), k < 2 ? spanY : 0, wkind);
      bucket.ground.push(ctx.ground);
      bucket.tint.push(ctx.wr, ctx.wg, ctx.wb, ctx.wallTintW);
    }
    bucket.indices.push(vOff, vOff + 1, vOff + 2, vOff + 2, vOff + 1, vOff + 3);
    stats.triangles += 2;

    if (!isHole && wkind !== WALL_LOT_LINE) {
      stats.triangles += emitWallRelief(trim, a, b, tx, tz, nx, nz, width, wkind, ctx);
      recordEdgeDetails(a, b, nx, nz, width, wkind, ctx, details, edgeState, rng);
    }
  }
}

function emitPolygonRoof(bucket, poly, ctx) {
  const flatCoords = [];
  const holeIndices = [];
  for (let i = 0; i < poly.outer.length; i++) {
    flatCoords.push(poly.outer[i].x, poly.outer[i].z);
  }
  for (let hi = 0; hi < poly.holes.length; hi++) {
    holeIndices.push(flatCoords.length / 2);
    const hr = poly.holes[hi];
    for (let i = 0; i < hr.length; i++) {
      flatCoords.push(hr[i].x, hr[i].z);
    }
  }
  const roofTris = earcut(flatCoords, holeIndices, 2);
  if (roofTris.length < 3) return 0;

  const rOff = bucket.positions.length / 3;
  const totalPts = flatCoords.length / 2;
  for (let i = 0; i < totalPts; i++) {
    bucket.positions.push(flatCoords[i * 2], ctx.top, flatCoords[i * 2 + 1]);
    bucket.normals.push(0, 1, 0);
    bucket.boxes.push(1, ctx.height, ctx.height, ctx.seedTone);
    bucket.walls.push(0, 0, 1);
    bucket.ground.push(ctx.ground);
    bucket.tint.push(ctx.rr, ctx.rg, ctx.rb, ctx.roofTintW);
  }
  for (let i = 0; i < roofTris.length; i += 3) {
    const a = roofTris[i], b = roofTris[i + 1], c = roofTris[i + 2];
    bucket.indices.push(rOff + a, rOff + c, rOff + b);
  }
  return roofTris.length / 3;
}

function recordRooftopDetails(polyList, roofCode, ctx, detailOpts, details, rng) {
  if (roofCode !== 0 || ctx.isPart || ctx.height < 9.0) return;
  const mainPoly = polyList[0];
  const obb = computeFootprintOBB(mainPoly.outer);
  if (!obb || obb.area < 100.0) return;
  if (!pointInPolygon(obb.cx, obb.cz, mainPoly)) return;
  const ry = Math.atan2(obb.az, obb.ax);

  if (!ctx.isGlass && ctx.height >= 14.0 && obb.area >= 120.0 && detailOpts.waterTowerProb > 0) {
    if (rng() < detailOpts.waterTowerProb) {
      details.waterTowers.push({ x: obb.cx, y: ctx.top, z: obb.cz, ry });
      return;
    }
  }
  if (rng() < 0.35) {
    const w = Math.min(obb.L * 0.45, 2.4 + rng() * 2.4);
    const d = Math.min(obb.W * 0.45, 2.2 + rng() * 2.2);
    if (w >= 1.8 && d >= 1.8) {
      details.hvacUnits.push({ x: obb.cx, y: ctx.top, z: obb.cz, w, d, h: ctx.isGlass ? 3.2 : 2.2, ry });
    }
  }
}

function buildBuildingGeometry(bi, pack, materialCount, landmarkReserves, detailOpts, buckets, trim, out, cursors, stats) {
  const { buildings, rings, edges, dictX, dictZ } = pack;
  const cx = buildings.cxDm[bi] * 0.1;
  const cz = buildings.czDm[bi] * 0.1;
  const ground = buildings.groundDm[bi] * 0.1;
  const minGround = buildings.minGroundDm[bi] * 0.1;
  const minHeight = buildings.minHeightDm[bi] * 0.1;
  const height = buildings.heightDm[bi] * 0.1;
  const kind = buildings.kind[bi];
  const style = Math.min(materialCount - 1, buildings.style[bi]);
  const knownMask = buildings.knownMask[bi];
  const archFlags = buildings.archFlags[bi];
  const roofCode = (archFlags >> 4) & 0x0f;
  const isHouse = (knownMask & FLAG_IS_HOUSE) !== 0;
  const isPart = (knownMask & FLAG_IS_PART) !== 0;
  const hasStorefronts = (knownMask & FLAG_STOREFRONTS) !== 0;
  const hasKnownWallColor = (knownMask & KNOWN_WALL_COLOR) !== 0;
  const hasKnownRoofColor = (knownMask & KNOWN_ROOF_COLOR) !== 0;
  const seedInt = buildings.seed[bi];
  const tone = (seedInt % 1000) / 1000.0;
  const seedTone = (seedInt % 1000) + 0.1 + 0.8 * tone;
  const rCount = buildings.ringCount[bi];

  const { polyList, minX, maxX, minZ, maxZ } = decodeBuildingPolygons(
    rings, edges, dictX, dictZ, rCount, cursors,
  );
  if (polyList.length === 0) return;
  if (overlapsAnyLandmark(polyList, minX, maxX, minZ, maxZ, landmarkReserves)) return;

  const top = ground + height + 0.22;
  const base = isPart ? (ground + minHeight) : (Math.min(minGround, ground) - 0.4);

  const fpList = [];
  for (let pi = 0; pi < polyList.length; pi++) {
    const p = polyList[pi];
    out.colliders.push({
      minX, maxX, minZ, maxZ,
      minY: isPart ? base : minGround,
      maxY: top,
      polygon: { outer: p.outer, holes: p.holes },
    });
    fpList.push({ h: height + 0.22, pts: p.outer, holes: p.holes });
  }
  out.footprints.push({ cx, cz, minX, maxX, minZ, maxZ, footprints: fpList });

  if (roofCode === ROOF_CHURCH && !isPart) {
    out.churchRecords.push({
      cx, cz, height, tone, ground, minGround,
      polygons: polyList.map((p) => ({ outer: p.outer, holes: p.holes })),
    });
    return;
  }

  if (isHouse) {
    out.houseRecords.push({
      cx, cz, minX, maxX, minZ, maxZ,
      height,
      year: buildings.year[bi],
      kind,
      tone,
      ground: minGround,
      maxGround: ground - 0.24,
      garage: height < 6 && (maxX - minX) * (maxZ - minZ) < 70,
      polygons: polyList.map((p) => ({ outer: p.outer, holes: p.holes })),
    });
    return;
  }

  const bucket = buckets[style];
  const isGlass = style >= 2 && style <= 4;
  const wr = srgbToLinear(buildings.wallR[bi]);
  const wg = srgbToLinear(buildings.wallG[bi]);
  const wb = srgbToLinear(buildings.wallB[bi]);
  const rr = srgbToLinear(buildings.roofR[bi]);
  const rg = srgbToLinear(buildings.roofG[bi]);
  const rb = srgbToLinear(buildings.roofB[bi]);
  const ctx = {
    ground, base, top, height, kind, isPart, isGlass, hasStorefronts, seedInt, seedTone,
    allowFireEscapes: detailOpts.allowFireEscapes,
    wr, wg, wb, rr, rg, rb,
    wallTintW: hasKnownWallColor ? 0.88 : (isGlass ? 0.50 : 0.62),
    roofTintW: hasKnownRoofColor ? 0.90 : 0.78,
    hasBay: (archFlags & ARCH_BAY_WINDOW) !== 0 && height >= 6.0 && height <= 24.0,
    hasCornice: (archFlags & ARCH_CORNICE) !== 0 && height >= 6.0,
    hasParapet: (archFlags & ARCH_PARAPET) !== 0 && height >= 6.0 && roofCode === 0,
    trimR: Math.min(1.0, wr * 0.62 + 0.34),
    trimG: Math.min(1.0, wg * 0.62 + 0.33),
    trimB: Math.min(1.0, wb * 0.62 + 0.30),
  };

  const rng = makeSeedRng(seedInt ^ (bi * 7919));
  const edgeState = { feCount: 0, spotCount: 0, wantFe: rng() < 0.35 };

  for (let pi = 0; pi < polyList.length; pi++) {
    const poly = polyList[pi];
    const outerRing = { pts: poly.outer, kinds: poly.outerKinds, hiddens: poly.outerHiddens, isHole: false };
    emitRingWalls(bucket, trim, outerRing, ctx, stats, out.details, edgeState, rng);
    for (let hi = 0; hi < poly.holes.length; hi++) {
      const holeRing = { pts: poly.holes[hi], kinds: poly.holeKinds[hi], hiddens: poly.holeHiddens[hi], isHole: true };
      emitRingWalls(bucket, trim, holeRing, ctx, stats, out.details, edgeState, rng);
    }
    const pitchedTris = emitArchitecturalRoof(trim, poly, roofCode, ctx);
    if (pitchedTris > 0) {
      stats.triangles += pitchedTris;
      stats.pitchedRoofs++;
    } else {
      stats.triangles += emitPolygonRoof(bucket, poly, ctx);
    }
  }
  recordRooftopDetails(polyList, roofCode, ctx, detailOpts, out.details, rng);
}

function packTransferBuffers(buckets, trim) {
  const transfer = [];
  const meshes = [];
  for (let mi = 0; mi < buckets.length; mi++) {
    const b = buckets[mi];
    if (b.indices.length === 0) continue;
    const position = new Float32Array(b.positions);
    const normal = new Float32Array(b.normals);
    const box = new Float32Array(b.boxes);
    const facadeWall = new Float32Array(b.walls);
    const ground = new Float32Array(b.ground);
    const bldgTint = new Float32Array(b.tint);
    const index = (position.length / 3 > 65535) ? new Uint32Array(b.indices) : new Uint16Array(b.indices);
    transfer.push(
      position.buffer, normal.buffer, box.buffer, facadeWall.buffer,
      ground.buffer, bldgTint.buffer, index.buffer,
    );
    meshes.push({ matIndex: mi, position, normal, box, facadeWall, ground, bldgTint, index });
  }

  let trimOut = null;
  if (trim.indices.length > 0) {
    const position = new Float32Array(trim.positions);
    const normal = new Float32Array(trim.normals);
    const color = new Float32Array(trim.colors);
    const index = (position.length / 3 > 65535) ? new Uint32Array(trim.indices) : new Uint16Array(trim.indices);
    transfer.push(position.buffer, normal.buffer, color.buffer, index.buffer);
    trimOut = { position, normal, color, index };
  }

  return { meshes, trim: trimOut, transfer };
}

function buildPackGeometry(pack, landmarkReserves, materialCount, detailOpts) {
  const buckets = Array.from({ length: materialCount }, () => createBucket());
  const trim = createTrimBucket();
  const out = {
    houseRecords: [],
    churchRecords: [],
    colliders: [],
    footprints: [],
    details: { waterTowers: [], hvacUnits: [], fireEscapes: [], scaffoldSheds: [], storeSpots: [] },
  };
  const cursors = { ring: 0, edge: 0 };
  const stats = { totalWalls: 0, skippedPartyWalls: 0, triangles: 0, pitchedRoofs: 0 };

  for (let bi = 0; bi < pack.buildings.count; bi++) {
    buildBuildingGeometry(bi, pack, materialCount, landmarkReserves, detailOpts, buckets, trim, out, cursors, stats);
  }

  const packed = packTransferBuffers(buckets, trim);
  return {
    ...packed,
    ...out,
    buildings: pack.buildings.count,
    ...stats,
  };
}

self.onmessage = async (ev) => {
  const t0 = performance.now();
  const {
    jobId,
    packKey,
    buffer,
    landmarkReserves = [],
    materialCount = 11,
    cityDetailOpts = { waterTowerProb: 0.04, allowFireEscapes: true },
  } = ev.data;
  try {
    const pack = await decodeWorldPack(buffer);
    const built = buildPackGeometry(pack, landmarkReserves, materialCount, cityDetailOpts);
    self.postMessage({
      jobId,
      packKey,
      ok: true,
      meshes: built.meshes,
      trim: built.trim,
      houseRecords: built.houseRecords,
      churchRecords: built.churchRecords,
      details: built.details,
      colliders: built.colliders,
      footprints: built.footprints,
      metrics: {
        workerMs: performance.now() - t0,
        buildings: built.buildings,
        totalWalls: built.totalWalls,
        skippedPartyWalls: built.skippedPartyWalls,
        triangles: built.triangles,
        pitchedRoofs: built.pitchedRoofs,
      },
    }, built.transfer);
  } catch (err) {
    self.postMessage({
      jobId,
      packKey,
      ok: false,
      error: String(err && err.stack ? err.stack : err),
    });
  }
};
