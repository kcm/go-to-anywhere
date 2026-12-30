// Instanced per-pack building details for GTA2 streamed world packs:
//   - Wooden rooftop water towers (barrel, conical cap, steel trestle)
//   - Rooftop mechanical HVAC chillers with louvered TSL material & fan wells
//   - 3D iron fire escapes (via js/fire-escapes.js)
//   - Sidewalk green construction scaffolding sheds
//   - Nighttime storefront clustered SpotLights (28-light zero-alloc pool)

import * as THREE from 'three/webgpu';
import { Fn, uv, vec2, color, mix, step, smoothstep, length, min, fract, abs, max, fwidth, normalWorldGeometry } from 'three/tsl';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cityUniforms, filteredPulse } from './tsl-materials.js';
import { createFireEscapes } from './fire-escapes.js';

const MAX_WATER_TOWERS = 256;
const MAX_HVAC = 640;
const MAX_SHEDS = 96;
const STORE_SPOT_POOL = 28;
const STORE_SPOT_INTENSITY = 46 * ((0.85 - 0.15) / 0.90);
const MAX_SPOT_CANDIDATES = 128;
const DETAIL_RADIUS = 480;
const DETAIL_RADIUS_SQ = DETAIL_RADIUS * DETAIL_RADIUS;

const STORE_THEME_COLORS = [
  new THREE.Color(0xffd896),
  new THREE.Color(0xd8eeff),
  new THREE.Color(0xffe4ad),
  new THREE.Color(0xffbe88),
  new THREE.Color(0xfff2d6),
];

function buildWaterTowerGeometries() {
  const barrelGeo = new THREE.CylinderGeometry(1.42, 1.48, 3.4, 14);
  const coneGeo = new THREE.ConeGeometry(1.62, 1.35, 14);
  const legPostGeo = new THREE.BoxGeometry(0.24, 2.75, 0.24);
  const trestleParts = [];
  const legPositions = [
    [-1.05, 0, -1.05],
    [1.05, 0, -1.05],
    [-1.05, 0, 1.05],
    [1.05, 0, 1.05],
  ];
  for (const [lx, ly, lz] of legPositions) {
    const g = legPostGeo.clone();
    g.rotateZ(lx > 0 ? 0.08 : -0.08);
    g.rotateX(lz > 0 ? -0.08 : 0.08);
    g.translate(lx, ly, lz);
    trestleParts.push(g);
  }
  const deckRingGeo = new THREE.CylinderGeometry(1.88, 1.88, 0.22, 12);
  deckRingGeo.translate(0, 1.22, 0);
  trestleParts.push(deckRingGeo);

  const braceOffsets = [
    [2.15, 0.14, 0.14, 0, 0.2, -1.02],
    [2.15, 0.14, 0.14, 0, 0.2, 1.02],
    [0.14, 0.14, 2.15, -1.02, -0.45, 0],
    [0.14, 0.14, 2.15, 1.02, -0.45, 0],
  ];
  for (const [bw, bh, bd, bx, by, bz] of braceOffsets) {
    const b = new THREE.BoxGeometry(bw, bh, bd);
    b.translate(bx, by, bz);
    trestleParts.push(b);
  }
  trestleParts.push(new THREE.CylinderGeometry(0.24, 0.24, 2.6, 8));
  const legsGeo = mergeGeometries(trestleParts, false);
  legPostGeo.dispose();
  for (const g of trestleParts) g.dispose();
  return { barrelGeo, coneGeo, legsGeo };
}

function createHvacMaterial() {
  const hvacMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.52, metalness: 0.45 });
  hvacMat.colorNode = Fn(() => {
    const u = uv();
    const isTop = step(0.7, normalWorldGeometry.y);
    const fan1 = length(u.sub(vec2(0.3, 0.5)));
    const fan2 = length(u.sub(vec2(0.7, 0.5)));
    const fanDist = min(fan1, fan2);
    const inFanWell = smoothstep(0.19, 0.17, fanDist);
    const fanCoord = fanDist.mul(16.0);
    const fanRing = filteredPulse(fract(fanCoord), 0.4835, 0.5165, fwidth(fanCoord)).mul(inFanWell);
    const topCol = mix(color(0x889098), color(0x1b2026), inFanWell.mul(0.82).sub(fanRing.mul(0.45)));

    const inLouverBox = step(0.12, u.x).mul(step(u.x, 0.88)).mul(step(0.18, u.y)).mul(step(u.y, 0.82));
    const slatCoord = u.y.mul(14.0);
    const louverSlat = filteredPulse(fract(slatCoord), 0.45, 1.0, fwidth(slatCoord)).mul(inLouverBox);
    const panelSeam = smoothstep(0.03, 0.0, abs(fract(u.x.mul(3.0)).sub(0.5)));
    const sideCol = mix(color(0x7c848c), color(0x282e36), max(louverSlat.mul(0.72), panelSeam.mul(0.35)));
    return mix(sideCol, topCol, isTop);
  })();
  return hvacMat;
}

function createPackDetailSystem(scene, group) {
  const detailGroup = new THREE.Group();
  detailGroup.name = 'StreamedPackDetails';
  group.add(detailGroup);

  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const { barrelGeo, coneGeo, legsGeo } = buildWaterTowerGeometries();
  const woodMat = new THREE.MeshStandardNodeMaterial({ color: 0x6e4e35, roughness: 0.88, metalness: 0.05 });
  const roofCapMat = new THREE.MeshStandardNodeMaterial({ color: 0x3b3e42, roughness: 0.72, metalness: 0.2 });
  const legMat = new THREE.MeshStandardNodeMaterial({ color: 0x26292e, roughness: 0.65, metalness: 0.75 });
  const hvacMat = createHvacMaterial();
  const shedMat = new THREE.MeshStandardNodeMaterial({ color: 0x214f37, roughness: 0.6, metalness: 0.25 });

  const barrelInst = new THREE.InstancedMesh(barrelGeo, woodMat, MAX_WATER_TOWERS);
  const coneInst = new THREE.InstancedMesh(coneGeo, roofCapMat, MAX_WATER_TOWERS);
  const legsInst = new THREE.InstancedMesh(legsGeo, legMat, MAX_WATER_TOWERS);
  const hvacInst = new THREE.InstancedMesh(unitBox, hvacMat, MAX_HVAC);
  const shedInst = new THREE.InstancedMesh(unitBox, shedMat, MAX_SHEDS);

  for (const inst of [barrelInst, coneInst, legsInst, hvacInst, shedInst]) {
    inst.count = 0;
    inst.castShadow = false;
    inst.receiveShadow = true;
    inst.frustumCulled = false;
    detailGroup.add(inst);
  }
  const fireEscapeSystem = createFireEscapes(detailGroup);

  const storeLightGroup = new THREE.Group();
  storeLightGroup.name = 'StoreClusteredLights';
  scene.add(storeLightGroup);

  const storeSpotPool = [];
  for (let i = 0; i < STORE_SPOT_POOL; i++) {
    const spot = new THREE.SpotLight(0xffd896, 0, 12.0, 0.84, 0.80, 1.30);
    spot.castShadow = false;
    spot.position.set(0, -1000, 0);
    spot.target.position.set(0, -1001, 0);
    storeLightGroup.add(spot);
    storeLightGroup.add(spot.target);
    storeSpotPool.push(spot);
  }

  const dummy = new THREE.Object3D();
  const activeStoreSpots = [];
  const spotCandidates = [];
  const spotCandidatePool = Array.from({ length: MAX_SPOT_CANDIDATES }, () => ({ item: null, effDist: 0 }));
  const compareEffDist = (a, b) => a.effDist - b.effDist;

  function refresh(loadedEntries, focusX, focusZ) {
    let wtCount = 0;
    let hvacCount = 0;
    let shedCount = 0;
    activeStoreSpots.length = 0;
    fireEscapeSystem.begin(focusX, focusZ);

    for (const entry of loadedEntries.values()) {
      const det = entry.details;
      if (!det) continue;

      for (let i = 0; i < det.waterTowers.length && wtCount < MAX_WATER_TOWERS; i++) {
        const wt = det.waterTowers[i];
        const dx = wt.x - focusX, dz = wt.z - focusZ;
        if (dx * dx + dz * dz > DETAIL_RADIUS_SQ) continue;
        dummy.rotation.set(0, wt.ry, 0);
        dummy.scale.set(1, 1, 1);
        dummy.position.set(wt.x, wt.y + 1.3, wt.z);
        dummy.updateMatrix();
        legsInst.setMatrixAt(wtCount, dummy.matrix);
        dummy.position.set(wt.x, wt.y + 4.3, wt.z);
        dummy.updateMatrix();
        barrelInst.setMatrixAt(wtCount, dummy.matrix);
        dummy.position.set(wt.x, wt.y + 6.65, wt.z);
        dummy.updateMatrix();
        coneInst.setMatrixAt(wtCount, dummy.matrix);
        wtCount++;
      }

      for (let i = 0; i < det.hvacUnits.length && hvacCount < MAX_HVAC; i++) {
        const u = det.hvacUnits[i];
        const dx = u.x - focusX, dz = u.z - focusZ;
        if (dx * dx + dz * dz > DETAIL_RADIUS_SQ) continue;
        dummy.position.set(u.x, u.y + u.h * 0.5, u.z);
        dummy.rotation.set(0, u.ry, 0);
        dummy.scale.set(u.w, u.h, u.d);
        dummy.updateMatrix();
        hvacInst.setMatrixAt(hvacCount++, dummy.matrix);
      }

      for (let i = 0; i < det.fireEscapes.length; i++) {
        const fe = det.fireEscapes[i];
        const dx = fe.x - focusX, dz = fe.z - focusZ;
        if (dx * dx + dz * dz <= DETAIL_RADIUS_SQ) fireEscapeSystem.add(fe);
      }

      for (let i = 0; i < det.scaffoldSheds.length && shedCount < MAX_SHEDS; i++) {
        const s = det.scaffoldSheds[i];
        const dx = s.x - focusX, dz = s.z - focusZ;
        if (dx * dx + dz * dz > DETAIL_RADIUS_SQ) continue;
        dummy.position.set(s.x, s.y + 1.85, s.z);
        dummy.rotation.set(0, s.ry, 0);
        dummy.scale.set(s.w, 3.7, s.d);
        dummy.updateMatrix();
        shedInst.setMatrixAt(shedCount++, dummy.matrix);
      }

      for (let i = 0; i < det.storeSpots.length; i++) {
        const sp = det.storeSpots[i];
        const dx = sp.x - focusX, dz = sp.z - focusZ;
        if (dx * dx + dz * dz <= 220 * 220) activeStoreSpots.push(sp);
      }
    }

    legsInst.count = barrelInst.count = coneInst.count = wtCount;
    hvacInst.count = hvacCount;
    shedInst.count = shedCount;
    for (const inst of [legsInst, barrelInst, coneInst, hvacInst, shedInst]) {
      inst.instanceMatrix.needsUpdate = true;
    }
    fireEscapeSystem.end();
    detailGroup.updateMatrixWorld(true);
  }

  function updateLights(focusPos) {
    const glow = cityUniforms.uInteriorGlow.value;
    if (!focusPos || glow <= 0.08 || activeStoreSpots.length === 0) {
      for (let i = 0; i < STORE_SPOT_POOL; i++) storeSpotPool[i].intensity = 0;
      return;
    }
    const fx = focusPos.x, fz = focusPos.z;
    spotCandidates.length = 0;
    const limit = Math.min(activeStoreSpots.length, MAX_SPOT_CANDIDATES);
    for (let i = 0; i < limit; i++) {
      const item = activeStoreSpots[i];
      const dx = item.x - fx, dz = item.z - fz;
      const entry = spotCandidatePool[i];
      entry.item = item;
      entry.effDist = dx * dx + dz * dz;
      spotCandidates.push(entry);
    }
    spotCandidates.sort(compareEffDist);

    const activeCount = Math.min(STORE_SPOT_POOL, spotCandidates.length);
    const intensity = STORE_SPOT_INTENSITY * Math.min(1.0, glow);
    for (let i = 0; i < activeCount; i++) {
      const sp = spotCandidates[i].item;
      const light = storeSpotPool[i];
      light.color.copy(STORE_THEME_COLORS[sp.themeIdx % STORE_THEME_COLORS.length]);
      light.intensity = intensity;
      light.position.set(sp.x, sp.y, sp.z);
      light.target.position.set(sp.x + sp.nx * 2.2, sp.y - 3.3, sp.z + sp.nz * 2.2);
    }
    for (let i = activeCount; i < STORE_SPOT_POOL; i++) storeSpotPool[i].intensity = 0;
    storeLightGroup.updateMatrixWorld(true);
  }

  function dispose() {
    detailGroup.removeFromParent();
    storeLightGroup.removeFromParent();
    for (const g of [unitBox, barrelGeo, coneGeo, legsGeo]) g.dispose();
    for (const m of [woodMat, roofCapMat, legMat, hvacMat, shedMat]) m.dispose();
  }

  return { refresh, updateLights, dispose };
}

export { createPackDetailSystem };
