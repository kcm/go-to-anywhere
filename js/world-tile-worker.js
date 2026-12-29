// Off-main-thread Web Worker that decodes a GTA2 1 km pack and generates:
//   - Merged per-material BufferGeometry typed arrays with offline party-wall culling
//   - Dedicated vertex-colored `trim` geometry (parapets, cornices, SF 3D bay windows)
//   - Compact house records for close-range buildHouses()
//   - Pack collision AABBs/polygons, minimap footprints, and rooftop detail placements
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

function boxOverlapsPolygon(poly, minX, maxX, minZ, maxZ) {
  // Fast check: any outer vertex inside box, box center inside poly, or box corners inside poly
  const outer = poly.outer;
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i];
    if (p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ) return true;
  }
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  if (pointInRing(cx, cz, outer)) return true;
  if (pointInRing(minX, minZ, outer) || pointInRing(maxX, minZ, outer) ||
      pointInRing(minX, maxZ, outer) || pointInRing(maxX, maxZ, outer)) return true;
  return false;
}

// Emit an oriented quad (outer-facing when normal matches cross((b-a), (0,1,0)))
function emitTrimQuad(trim, x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3, nx, ny, nz, r, g, b) {
  const base = trim.positions.length / 3;
  trim.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  trim.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  trim.colors.push(r, g, b, r, g, b, r, g, b, r, g, b);
  trim.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

// Emit an oriented box aligned along tangent (tx, tz) and outward normal (nx, nz)
// Centered at (cx, cy, cz) with half-extents (halfW along tangent, halfH along Y, halfD along normal)
function emitOrientedBox(trim, cx, cy, cz, tx, tz, nx, nz, halfW, halfH, halfD, r, g, b) {
  const wx = tx * halfW, wz = tz * halfW;
  const dx = nx * halfD, dz = nz * halfD;
  const y0 = cy - halfH, y1 = cy + halfH;

  // 8 corners
  const fx0 = cx - wx + dx, fz0 = cz - wz + dz; // front-left
  const fx1 = cx + wx + dx, fz1 = cz + wz + dz; // front-right
  const bx0 = cx - wx - dx, bz0 = cz - wz - dz; // back-left
  const bx1 = cx + wx - dx, bz1 = cz + wz - dz; // back-right

  // Front (+n): matches outward wall winding (a -> b -> a_top -> b_top)
  emitTrimQuad(trim, fx0, y0, fz0, fx1, y0, fz1, fx1, y1, fz1, fx0, y1, fz0, nx, 0, nz, r, g, b);
  // Back (-n)
  emitTrimQuad(trim, bx1, y0, bz1, bx0, y0, bz0, bx0, y1, bz0, bx1, y1, bz1, -nx, 0, -nz, r, g, b);
  // Right (+t)
  emitTrimQuad(trim, fx1, y0, fz1, bx1, y0, bz1, bx1, y1, bz1, fx1, y1, fz1, tx, 0, tz, r, g, b);
  // Left (-t)
  emitTrimQuad(trim, bx0, y0, bz0, fx0, y0, fz0, fx0, y1, fz0, bx0, y1, bz0, -tx, 0, -tz, r, g, b);
  // Top (+y)
  emitTrimQuad(trim, fx0, y1, fz0, fx1, y1, fz1, bx1, y1, bz1, bx0, y1, bz0, 0, 1, 0, r, g, b);
  // Bottom (-y)
  emitTrimQuad(trim, bx0, y0, bz0, bx1, y0, bz1, fx1, y0, fz1, fx0, y0, fz0, 0, -1, 0, r, g, b);
}

self.onmessage = async (ev) => {
  const t0 = performance.now();
  const { jobId, packKey, buffer, landmarkReserves = [], materialCount = 11 } = ev.data;
  try {
    const pack = await decodeWorldPack(buffer);
    const { buildings, rings, edges, dictX, dictZ } = pack;

    const buckets = Array.from({ length: materialCount }, () => createBucket());
    const trim = createTrimBucket();
    const houseRecords = [];
    const colliders = [];
    const footprints = [];

    let totalWalls = 0;
    let skippedPartyWalls = 0;
    let triangles = 0;

    let ringCursor = 0;
    let edgeCursor = 0;

    for (let bi = 0; bi < buildings.count; bi++) {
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
      const isHouse = (knownMask & FLAG_IS_HOUSE) !== 0;
      const isPart = (knownMask & FLAG_IS_PART) !== 0;
      const hasStorefronts = (knownMask & FLAG_STOREFRONTS) !== 0;
      const hasKnownWallColor = (knownMask & KNOWN_WALL_COLOR) !== 0;
      const hasKnownRoofColor = (knownMask & KNOWN_ROOF_COLOR) !== 0;
      const seedInt = buildings.seed[bi];
      const tone = ((seedInt % 1000) / 1000.0);
      const seedTone = (seedInt % 1000) + 0.1 + 0.8 * tone;
      const rCount = buildings.ringCount[bi];

      // Decode polygons + edge metadata for this building
      const polyList = []; // { outer, holes, edgeKinds, edgeHiddens }
      let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;

      for (let ri = 0; ri < rCount; ri++) {
        const vCount = rings.vertCount[ringCursor];
        const isHole = rings.isHole[ringCursor] === 1;
        ringCursor++;

        const pts = new Array(vCount);
        const wkinds = new Uint8Array(vCount);
        const whids = new Float32Array(vCount);

        for (let vi = 0; vi < vCount; vi++) {
          const dictIdx = edges.vertIdx[edgeCursor];
          const px = dictX[dictIdx] * 0.1;
          const pz = dictZ[dictIdx] * 0.1;
          pts[vi] = { x: px, z: pz };
          wkinds[vi] = edges.wallKind[edgeCursor];
          whids[vi] = edges.hiddenDm[edgeCursor] * 0.1;
          edgeCursor++;
          if (px < bMinX) bMinX = px;
          if (px > bMaxX) bMaxX = px;
          if (pz < bMinZ) bMinZ = pz;
          if (pz > bMaxZ) bMaxZ = pz;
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

      if (polyList.length === 0) continue;

      // Skip buildings overlapping authored landmarks
      let overlapsLandmark = false;
      for (let li = 0; li < landmarkReserves.length; li++) {
        const lr = landmarkReserves[li];
        if (bMaxX < lr.x0 || bMinX > lr.x1 || bMaxZ < lr.z0 || bMinZ > lr.z1) continue;
        for (let pi = 0; pi < polyList.length; pi++) {
          if (boxOverlapsPolygon(polyList[pi], lr.x0, lr.x1, lr.z0, lr.z1)) {
            overlapsLandmark = true;
            break;
          }
        }
        if (overlapsLandmark) break;
      }
      if (overlapsLandmark) continue;

      const top = ground + height + 0.22;
      const base = isPart ? (ground + minHeight) : (Math.min(minGround, ground) - 0.4);

      // Build colliders & minimap footprints
      const fpList = [];
      for (let pi = 0; pi < polyList.length; pi++) {
        const p = polyList[pi];
        colliders.push({
          minX: bMinX,
          maxX: bMaxX,
          minZ: bMinZ,
          maxZ: bMaxZ,
          minY: isPart ? base : minGround,
          maxY: top,
          polygon: { outer: p.outer, holes: p.holes },
        });
        fpList.push({ h: height + 0.22, pts: p.outer, holes: p.holes });
      }
      footprints.push({ cx, cz, minX: bMinX, maxX: bMaxX, minZ: bMinZ, maxZ: bMaxZ, footprints: fpList });

      // Small residential houses use the dedicated pitched-roof buildHouses() path on the main thread
      if (isHouse) {
        houseRecords.push({
          cx, cz, minX: bMinX, maxX: bMaxX, minZ: bMinZ, maxZ: bMaxZ,
          height,
          year: buildings.year[bi],
          kind,
          tone,
          ground: minGround,
          maxGround: ground - 0.24,
          garage: height < 6 && (bMaxX - bMinX) * (bMaxZ - bMinZ) < 70,
          polygons: polyList.map((p) => ({ outer: p.outer, holes: p.holes })),
        });
        continue;
      }

      const bucket = buckets[style];
      const wr = srgbToLinear(buildings.wallR[bi]);
      const wg = srgbToLinear(buildings.wallG[bi]);
      const wb = srgbToLinear(buildings.wallB[bi]);
      const rr = srgbToLinear(buildings.roofR[bi]);
      const rg = srgbToLinear(buildings.roofG[bi]);
      const rb = srgbToLinear(buildings.roofB[bi]);
      // Real OSM colors get strong blend; regional palette guesses still vary facades vividly
      const wallTintW = hasKnownWallColor ? 0.88 : (style >= 2 && style <= 4 ? 0.50 : 0.62);
      const roofTintW = hasKnownRoofColor ? 0.90 : 0.78;

      const hasBay = (archFlags & ARCH_BAY_WINDOW) !== 0 && height >= 6.0 && height <= 24.0;
      const hasCornice = (archFlags & ARCH_CORNICE) !== 0 && height >= 6.0;
      const hasParapet = (archFlags & ARCH_PARAPET) !== 0 && height >= 6.0;

      // Subtle trim & bay-window colors derived from building palette
      const trimR = Math.min(1.0, wr * 0.62 + 0.34);
      const trimG = Math.min(1.0, wg * 0.62 + 0.33);
      const trimB = Math.min(1.0, wb * 0.62 + 0.30);
      const bayGlassR = 0.04, bayGlassG = 0.07, bayGlassB = 0.11;

      for (let pi = 0; pi < polyList.length; pi++) {
        const poly = polyList[pi];
        const allRings = [
          { pts: poly.outer, kinds: poly.outerKinds, hiddens: poly.outerHiddens, isHole: false },
          ...poly.holes.map((h, hi) => ({
            pts: h,
            kinds: poly.holeKinds[hi],
            hiddens: poly.holeHiddens[hi],
            isHole: true,
          })),
        ];

        // 1. Walls with offline party-wall culling + baked 3D relief
        for (let ri = 0; ri < allRings.length; ri++) {
          const { pts, kinds, hiddens, isHole } = allRings[ri];
          const n = pts.length;
          for (let j = 0; j < n; j++) {
            const a = pts[j];
            const b = pts[(j + 1) % n];
            const dx = b.x - a.x;
            const dz = b.z - a.z;
            const width = Math.hypot(dx, dz);
            if (width < 0.05) continue;

            totalWalls++;
            const wkind = kinds[j];
            const hiddenM = hiddens[j];

            let wallBase = base;
            let exposedH = height;

            if (!isPart && wkind === WALL_LOT_LINE) {
              if (hiddenM >= height - 0.35) {
                // Completely hidden behind neighbor — emit 0 triangles!
                skippedPartyWalls++;
                continue;
              }
              if (hiddenM > 0.5) {
                wallBase = Math.max(base, ground + hiddenM);
                exposedH = Math.max(0.1, top - wallBase);
              }
            }

            const nx = -dz / width;
            const nz = dx / width;
            const tx = dx / width;
            const tz = dz / width;
            const spanY = top - wallBase;
            const reverse = (Math.abs(dz) >= Math.abs(dx) ? dz : dx) < 0;

            const vOff = bucket.positions.length / 3;
            // Exact vertex order & winding from js/building-footprints.js lines 60-68
            bucket.positions.push(
              a.x, wallBase, a.z,
              b.x, wallBase, b.z,
              a.x, top, a.z,
              b.x, top, b.z,
            );
            for (let k = 0; k < 4; k++) {
              bucket.normals.push(nx, 0, nz);
              bucket.boxes.push(width, height, exposedH, seedTone);
              bucket.walls.push(reverse ? 1 - (k % 2) : (k % 2), k < 2 ? spanY : 0, wkind);
              bucket.ground.push(ground);
              bucket.tint.push(wr, wg, wb, wallTintW);
            }
            bucket.indices.push(vOff, vOff + 1, vOff + 2, vOff + 2, vOff + 1, vOff + 3);
            triangles += 2;

            // Baked 3D architectural relief (no extra draw calls — merged into pack's `trim` mesh)
            if (!isHole && wkind !== WALL_LOT_LINE) {
              const mx = (a.x + b.x) * 0.5;
              const mz = (a.z + b.z) * 0.5;

              // Rooftop perimeter parapet on flat-roofed buildings (front + back + top caps only: 6 tris vs 12)
              if (hasParapet && width >= 3.0) {
                emitOrientedBox(
                  trim,
                  mx - nx * 0.17, top + 0.32, mz - nz * 0.17,
                  tx, tz, nx, nz,
                  width * 0.5, 0.33, 0.18,
                  trimR * 0.85, trimG * 0.85, trimB * 0.85,
                );
                triangles += 12;
              }

              // Projecting cornice ledge along exposed front walls
              if (hasCornice && wkind <= 1 && width >= 5.0) {
                emitOrientedBox(
                  trim,
                  mx + nx * 0.18, top - 0.22, mz + nz * 0.18,
                  tx, tz, nx, nz,
                  width * 0.5, 0.22, 0.24,
                  trimR, trimG, trimB,
                );
                triangles += 12;
              }

              // SF Victorian/Edwardian 3D bay windows on exposed front walls
              if (hasBay && wkind <= 1 && width >= 7.0 && height >= 6.5) {
                const bayCount = Math.min(2, Math.floor((width - 1.6) / 6.0));
                const bayTop = top - 0.85;
                const bayBot = ground + (hasStorefronts ? 3.55 : 2.95);
                const bayH = bayTop - bayBot;
                if (bayCount >= 1 && bayH >= 2.4) {
                  const bayCy = (bayTop + bayBot) * 0.5;
                  const bayHalfW = 1.05;
                  const bayHalfD = 0.42;
                  for (let bk = 0; bk < bayCount; bk++) {
                    const u = ((bk + 0.5) / bayCount - 0.5) * (width - 1.8);
                    const bx = mx + tx * u + nx * bayHalfD;
                    const bz = mz + tz * u + nz * bayHalfD;
                    emitOrientedBox(
                      trim, bx, bayCy, bz, tx, tz, nx, nz,
                      bayHalfW, bayH * 0.5, bayHalfD,
                      wr * 0.96, wg * 0.96, wb * 0.96,
                    );
                    // Projecting cap moulding above each bay
                    emitOrientedBox(
                      trim, bx + nx * 0.04, bayTop + 0.10, bz + nz * 0.04, tx, tz, nx, nz,
                      bayHalfW + 0.08, 0.10, bayHalfD + 0.06,
                      trimR, trimG, trimB,
                    );
                    // Single front-facing dark window strip per story (2 tris instead of 12)
                    const nFloors = Math.max(1, Math.min(5, Math.floor(bayH / 3.2)));
                    const wx = bx + nx * (bayHalfD + 0.03);
                    const wz = bz + nz * (bayHalfD + 0.03);
                    const wHalfW = bayHalfW * 0.72;
                    const wHalfH = 0.66;
                    for (let fl = 0; fl < nFloors; fl++) {
                      const fy = bayBot + (fl + 0.52) * (bayH / nFloors);
                      emitTrimQuad(
                        trim,
                        wx - tx * wHalfW, fy - wHalfH, wz - tz * wHalfW,
                        wx + tx * wHalfW, fy - wHalfH, wz + tz * wHalfW,
                        wx + tx * wHalfW, fy + wHalfH, wz + tz * wHalfW,
                        wx - tx * wHalfW, fy + wHalfH, wz - tz * wHalfW,
                        nx, 0, nz,
                        bayGlassR, bayGlassG, bayGlassB,
                      );
                      triangles += 2;
                    }
                    triangles += 24;
                  }
                }
              }
            }
          }
        }

        // 2. Roof triangulation using standalone Earcut (handles arbitrary courtyard holes)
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
        if (roofTris.length >= 3) {
          const rOff = bucket.positions.length / 3;
          const totalPts = flatCoords.length / 2;
          for (let i = 0; i < totalPts; i++) {
            bucket.positions.push(flatCoords[i * 2], top, flatCoords[i * 2 + 1]);
            bucket.normals.push(0, 1, 0);
            bucket.boxes.push(1, height, height, seedTone);
            bucket.walls.push(0, 0, 1);
            bucket.ground.push(ground);
            bucket.tint.push(rr, rg, rb, roofTintW);
          }
          // Match js/building-footprints.js line 80 winding (a, c, b) so roof normal faces +Y
          for (let i = 0; i < roofTris.length; i += 3) {
            const a = roofTris[i], b = roofTris[i + 1], c = roofTris[i + 2];
            bucket.indices.push(rOff + a, rOff + c, rOff + b);
          }
          triangles += roofTris.length / 3;
        }
      }
    }

    // Pack typed arrays & collect transferable ArrayBuffers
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

    self.postMessage({
      jobId,
      packKey,
      ok: true,
      meshes,
      trim: trimOut,
      houseRecords,
      colliders,
      footprints,
      metrics: {
        workerMs: performance.now() - t0,
        buildings: buildings.count,
        totalWalls,
        skippedPartyWalls,
        triangles,
      },
    }, transfer);
  } catch (err) {
    self.postMessage({
      jobId,
      packKey,
      ok: false,
      error: String(err && err.stack ? err.stack : err),
    });
  }
};
