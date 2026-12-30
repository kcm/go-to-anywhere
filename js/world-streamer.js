// Streaming tiled world pack manager (GTA2 + GFS2).
// Fetches 1 km spatial packs with content-hashed Cache API persistence, decodes & builds
// geometry off the main thread in a Web Worker pool, swaps out GFS2 far skyline blocks,
// and manages memory with hysteresis eviction.

import * as THREE from 'three/webgpu';
import { ACTIVE_CITY_ID, cityAssetPath } from './city-packs.js';
import { decodeFarSkyline } from './world-pack-codec.js';
import { createFarSkylineMaterial } from './tsl-materials.js';
import { buildHouses } from './houses.js';
import { buildChurches, churchPlan } from './churches.js';
import { createPackDetailSystem } from './pack-details.js';
import { gpuOnly, dropBuffers } from './gpu-only.js';

const CACHE_NAME = 'gta-world-v2';

const TIER_RADII = {
  phone:    { loadRadius: 480,  evictRadius: 720,  houseRadius: 420 },
  light:    { loadRadius: 720,  evictRadius: 1850, houseRadius: 560 },
  full:     { loadRadius: 1050, evictRadius: 2800, houseRadius: 720 },
  insanity: { loadRadius: 1050, evictRadius: 2800, houseRadius: 720 },
};

function srgbToLinear(byte) {
  const c = byte / 255.0;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function packDistance(px, pz, packSize, x, z) {
  const x0 = px * packSize;
  const x1 = x0 + packSize;
  const z0 = pz * packSize;
  const z1 = z0 + packSize;
  const dx = Math.max(x0 - x, 0, x - x1);
  const dz = Math.max(z0 - z, 0, z - z1);
  return Math.hypot(dx, dz);
}

async function fetchCachedBytes(url, hash) {
  const cacheKey = `${url}${hash ? `?h=${hash}` : ''}`;
  let cache = null;
  if (typeof globalThis.caches !== 'undefined') {
    try {
      cache = await globalThis.caches.open(CACHE_NAME);
      const hit = await cache.match(cacheKey);
      if (hit && hit.ok) {
        return new Uint8Array(await hit.arrayBuffer());
      }
    } catch {
      cache = null;
    }
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  if (cache) {
    try {
      await cache.put(cacheKey, new Response(buf.slice(0), {
        headers: { 'Content-Type': 'application/octet-stream' },
      }));
    } catch {
      // Ignore quota / opaque cache failures
    }
  }
  return new Uint8Array(buf);
}

function buildFarSkylineMeshes(far, farMat) {
  const byPack = new Map();
  for (let i = 0; i < far.count; i++) {
    const key = `${far.packX[i]},${far.packZ[i]}`;
    let b = byPack.get(key);
    if (!b) {
      b = { pos: [], norm: [], col: [], idx: [] };
      byPack.set(key, b);
    }
    const cx = far.cxDm[i] * 0.1;
    const cz = far.czDm[i] * 0.1;
    const hw = far.wDm[i] * 0.05;
    const hd = far.dDm[i] * 0.05;
    const rot = far.rotMrad[i] * 0.001;
    const y0 = far.baseYDm[i] * 0.1;
    const y1 = far.topYDm[i] * 0.1;
    const isGlass = far.matKind[i] === 1;
    const cr = srgbToLinear(far.r[i]) * (isGlass ? 0.85 : 1.0);
    const cg = srgbToLinear(far.g[i]) * (isGlass ? 0.92 : 1.0);
    const cb = srgbToLinear(far.b[i]);

    const cs = Math.cos(rot);
    const sn = Math.sin(rot);
    // 4 corners in CW (x, z) order so outward normals are (-dz/len, 0, dx/len)
    const corners = [
      [-hw, -hd],
      [-hw, hd],
      [hw, hd],
      [hw, -hd],
    ].map(([u, v]) => [cx + u * cs - v * sn, cz + u * sn + v * cs]);

    for (let e = 0; e < 4; e++) {
      const a = corners[e];
      const c = corners[(e + 1) & 3];
      const dx = c[0] - a[0];
      const dz = c[1] - a[1];
      const len = Math.hypot(dx, dz) || 1;
      const nx = -dz / len;
      const nz = dx / len;
      const off = b.pos.length / 3;
      b.pos.push(a[0], y0, a[1], c[0], y0, c[1], a[0], y1, a[1], c[0], y1, c[1]);
      for (let k = 0; k < 4; k++) {
        b.norm.push(nx, 0, nz);
        b.col.push(cr, cg, cb);
      }
      b.idx.push(off, off + 1, off + 2, off + 2, off + 1, off + 3);
    }

    // Roof quad facing +Y (p0 -> p1 -> p2 -> p3 is CCW when viewed from +Y)
    const rOff = b.pos.length / 3;
    const rMul = 0.62;
    for (let k = 0; k < 4; k++) {
      b.pos.push(corners[k][0], y1, corners[k][1]);
      b.norm.push(0, 1, 0);
      b.col.push(cr * rMul, cg * rMul, cb * rMul);
    }
    b.idx.push(rOff, rOff + 1, rOff + 2, rOff, rOff + 2, rOff + 3);
  }

  const meshes = new Map();
  const group = new THREE.Group();
  group.name = 'FarSkyline';
  let first = null;
  for (const [key, b] of byPack) {
    if (b.idx.length === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(b.norm, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(b.col, 3));
    geo.setIndex(b.idx);
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, farMat);
    mesh.name = `FarSkyline_${key}`;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.streamed = true;
    if (first) mesh.userData.sharesPipelineWith = first;
    else first = mesh;
    group.add(mesh);
    meshes.set(key, mesh);
  }
  return { group, meshes };
}

function disposeObjectTree(root) {
  root.traverse((o) => {
    const g = o.geometry;
    if (!g) return;
    const attrs = [...Object.values(g.attributes), g.index];
    dropBuffers(attrs);
    g.dispose();
  });
}

export async function createWorldStreamer({
  scene,
  group,
  materials,
  landmarkReserves = [],
  addresses = null,
  tier = { name: 'light' },
  cityDetailOpts = { waterTowerProb: 0.04, allowFireEscapes: true },
  onColliders = null,
  onBlocksChanged = null,
}) {
  const worldBase = cityAssetPath('world');
  let manifest;
  try {
    const res = await fetch(`${worldBase}/manifest.json`);
    if (!res.ok) return null;
    manifest = await res.json();
    if (!manifest || manifest.version !== 2 || !Array.isArray(manifest.packs)) return null;
  } catch {
    return null;
  }

  const radii = TIER_RADII[tier?.name] || TIER_RADII.light;
  const packSize = manifest.packSize || 1024;
  const packMap = new Map(manifest.packs.map((p) => [p.key, p]));

  const streamGroup = new THREE.Group();
  streamGroup.name = 'StreamedWorldPacks';
  group.add(streamGroup);

  const packDetails = scene ? createPackDetailSystem(scene, group) : null;

  const trimMat = new THREE.MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.08,
  });

  // Load and build GFS2 far skyline
  const farMat = createFarSkylineMaterial();
  let farMeshes = new Map();
  let farSkylineCount = 0;
  if (manifest.farSkyline?.file) {
    try {
      const farBytes = await fetchCachedBytes(`${worldBase}/${manifest.farSkyline.file}`, manifest.farSkyline.hash);
      const far = await decodeFarSkyline(farBytes);
      farSkylineCount = far.count;
      const builtFar = buildFarSkylineMeshes(far, farMat);
      farMeshes = builtFar.meshes;
      gpuOnly(builtFar.group);
      group.add(builtFar.group);
      builtFar.group.updateMatrixWorld(true);
    } catch (err) {
      console.warn('[world-streamer] Failed to load far skyline:', err);
    }
  }

  // Worker pool
  const workerCount = Math.min(4, Math.max(2, (globalThis.navigator?.hardwareConcurrency || 4) - 1));
  const workerUrl = new URL('./world-tile-worker.js', import.meta.url);
  const workers = Array.from({ length: workerCount }, () => new Worker(workerUrl, { type: 'module' }));
  const idleWorkers = [...workers];
  const inflight = new Map(); // jobId -> { worker, packKey, resolve, reject, cancelled }
  let nextJobId = 1;

  const loaded = new Map(); // packKey -> { group, houseGroup, houseRecords, housesBuilt, colliders, footprints, metrics, meta }
  const pending = new Set(); // packKeys currently fetching/building
  const cancelledKeys = new Set(); // packKeys evicted while pending
  const lastFocus = { x: 0, z: 0 };

  let evictedPacks = 0;
  let totalWorkerMs = 0;
  let workerJobsDone = 0;
  let totalSkippedPartyWalls = 0;
  let totalWalls = 0;
  let lastUpdateX = Infinity;
  let lastUpdateZ = Infinity;

  function acquireWorker() {
    if (idleWorkers.length > 0) return idleWorkers.pop();
    return null;
  }

  function releaseWorker(w) {
    idleWorkers.push(w);
  }

  function bindWorker(worker) {
    worker.onmessage = (ev) => {
      const msg = ev.data;
      const job = inflight.get(msg.jobId);
      inflight.delete(msg.jobId);
      releaseWorker(worker);
      if (!job) return;
      if (msg.ok) job.resolve(msg);
      else job.reject(new Error(msg.error || 'Worker build failed'));
    };
    worker.onerror = (err) => {
      console.warn('[world-streamer] Worker error:', err.message || err);
    };
  }
  for (const w of workers) bindWorker(w);

  function waitForWorker() {
    const w = acquireWorker();
    if (w) return Promise.resolve(w);
    return new Promise((resolve) => {
      const check = () => {
        const avail = acquireWorker();
        if (avail) resolve(avail);
        else setTimeout(check, 8);
      };
      setTimeout(check, 8);
    });
  }

  function attachHouses(entry) {
    if (entry.housesBuilt) return;
    if (entry.houseRecords && entry.houseRecords.length) {
      const hGroup = buildHouses(entry.houseRecords, addresses, { quiet: true });
      for (const m of hGroup.children) {
        delete m.userData.shadowStandIn;
        m.userData.streamed = true;
      }
      gpuOnly(hGroup);
      entry.group.add(hGroup);
      hGroup.updateMatrixWorld(true);
      entry.houseGroup = hGroup;
    }
    if (entry.churchRecords && entry.churchRecords.length) {
      const churchItems = [];
      for (const rec of entry.churchRecords) {
        const plan = churchPlan(rec);
        if (plan) churchItems.push({ ...rec, plan });
      }
      if (churchItems.length) {
        const cGroup = buildChurches(churchItems);
        cGroup.userData.streamed = true;
        gpuOnly(cGroup);
        entry.group.add(cGroup);
        cGroup.updateMatrixWorld(true);
      }
    }
    entry.housesBuilt = true;
    entry.houseRecords = null;
    entry.churchRecords = null;
  }

  function mountPackResult(meta, msg) {
    const packKey = meta.key;
    const packGroup = new THREE.Group();
    packGroup.name = `WorldPack_${packKey}`;

    for (const m of msg.meshes) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(m.position, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(m.normal, 3));
      geo.setAttribute('box', new THREE.BufferAttribute(m.box, 4));
      geo.setAttribute('facadeWall', new THREE.BufferAttribute(m.facadeWall, 3));
      geo.setAttribute('ground', new THREE.BufferAttribute(m.ground, 1));
      geo.setAttribute('bldgTint', new THREE.BufferAttribute(m.bldgTint, 4));
      geo.setIndex(new THREE.BufferAttribute(m.index, 1));
      geo.computeBoundingSphere();
      const mat = materials[m.matIndex] || materials[0];
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `PackBuildings_${packKey}_${m.matIndex}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.streamed = true;
      packGroup.add(mesh);
    }

    let trimMesh = null;
    if (msg.trim) {
      const tGeo = new THREE.BufferGeometry();
      tGeo.setAttribute('position', new THREE.BufferAttribute(msg.trim.position, 3));
      tGeo.setAttribute('normal', new THREE.BufferAttribute(msg.trim.normal, 3));
      tGeo.setAttribute('color', new THREE.BufferAttribute(msg.trim.color, 3));
      tGeo.setIndex(new THREE.BufferAttribute(msg.trim.index, 1));
      tGeo.computeBoundingSphere();
      const tMesh = new THREE.Mesh(tGeo, trimMat);
      tMesh.name = `PackTrim_${packKey}`;
      tMesh.castShadow = false;
      tMesh.receiveShadow = true;
      tMesh.userData.streamed = true;
      packGroup.add(tMesh);
      trimMesh = tMesh;
    }

    const entry = {
      key: packKey,
      meta,
      group: packGroup,
      trimMesh,
      houseGroup: null,
      houseRecords: msg.houseRecords || [],
      churchRecords: msg.churchRecords || [],
      details: msg.details || null,
      housesBuilt: false,
      colliders: msg.colliders || [],
      footprints: msg.footprints || [],
      metrics: msg.metrics,
    };

    const dist = packDistance(meta.px, meta.pz, packSize, lastFocus.x, lastFocus.z);
    if (trimMesh) trimMesh.visible = dist <= 520;
    if (dist <= radii.houseRadius && (entry.houseRecords.length || entry.churchRecords.length)) {
      attachHouses(entry);
    }

    gpuOnly(packGroup);
    streamGroup.add(packGroup);
    packGroup.updateMatrixWorld(true);

    const farMesh = farMeshes.get(packKey);
    if (farMesh) farMesh.visible = false;

    loaded.set(packKey, entry);
    totalWorkerMs += msg.metrics.workerMs || 0;
    workerJobsDone++;
    totalSkippedPartyWalls += msg.metrics.skippedPartyWalls || 0;
    totalWalls += msg.metrics.totalWalls || 0;

    packDetails?.refresh(loaded, lastFocus.x, lastFocus.z);

    if (onColliders && entry.colliders.length) {
      onColliders(entry.colliders, null);
    }
    if (onBlocksChanged) {
      onBlocksChanged(entry.footprints, null);
    }
  }

  async function loadPack(meta, { waitWorker = false } = {}) {
    const key = meta.key;
    if (loaded.has(key) || pending.has(key)) return;
    pending.add(key);
    cancelledKeys.delete(key);

    try {
      const bytes = await fetchCachedBytes(`${worldBase}/${meta.file}`, meta.hash);
      if (cancelledKeys.has(key)) {
        pending.delete(key);
        return;
      }
      const worker = waitWorker ? await waitForWorker() : acquireWorker();
      if (!worker) {
        pending.delete(key);
        return;
      }
      const jobId = nextJobId++;
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const msg = await new Promise((resolve, reject) => {
        inflight.set(jobId, { worker, packKey: key, resolve, reject });
        worker.postMessage({
          jobId,
          packKey: key,
          buffer,
          landmarkReserves,
          materialCount: materials.length,
          cityDetailOpts,
        }, [buffer]);
      });
      pending.delete(key);
      if (cancelledKeys.has(key) || loaded.has(key)) return;
      mountPackResult(meta, msg);
    } catch (err) {
      pending.delete(key);
      console.warn(`[world-streamer] Failed loading pack ${key}:`, err);
    }
  }

  function evictPack(key) {
    const entry = loaded.get(key);
    if (!entry) return;
    loaded.delete(key);
    entry.group.removeFromParent();
    disposeObjectTree(entry.group);
    const farMesh = farMeshes.get(key);
    if (farMesh) farMesh.visible = true;
    packDetails?.refresh(loaded, lastFocus.x, lastFocus.z);
    if (onColliders && entry.colliders.length) {
      onColliders(null, new Set(entry.colliders));
    }
    if (onBlocksChanged) {
      onBlocksChanged(null, new Set(entry.footprints));
    }
    evictedPacks++;
  }

  function update(x, z, force = false) {
    lastFocus.x = x;
    lastFocus.z = z;
    const mdx = x - lastUpdateX;
    const mdz = z - lastUpdateZ;
    if (!force && (mdx * mdx + mdz * mdz) < 625) return; // re-evaluate every 25 m
    lastUpdateX = x;
    lastUpdateZ = z;

    // 1. Evict packs beyond evictRadius
    for (const [key, entry] of loaded) {
      const d = packDistance(entry.meta.px, entry.meta.pz, packSize, x, z);
      if (d > radii.evictRadius) {
        evictPack(key);
      } else {
        if (entry.trimMesh) entry.trimMesh.visible = d <= 520;
        if (!entry.housesBuilt && d <= radii.houseRadius && (entry.houseRecords?.length || entry.churchRecords?.length)) {
          attachHouses(entry);
        }
      }
    }
    packDetails?.refresh(loaded, x, z);

    // Cancel pending packs that drifted beyond evictRadius
    for (const key of pending) {
      const meta = packMap.get(key);
      if (meta && packDistance(meta.px, meta.pz, packSize, x, z) > radii.evictRadius) {
        cancelledKeys.add(key);
      }
    }

    // 2. Schedule nearest missing packs within loadRadius (max 3 concurrent)
    const maxConcurrent = 3;
    if (pending.size >= maxConcurrent) return;
    const candidates = [];
    for (const meta of manifest.packs) {
      if (loaded.has(meta.key) || pending.has(meta.key)) continue;
      const d = packDistance(meta.px, meta.pz, packSize, x, z);
      if (d <= radii.loadRadius) {
        candidates.push({ meta, d });
      }
    }
    if (!candidates.length) return;
    candidates.sort((a, b) => a.d - b.d);
    const budget = Math.min(maxConcurrent - pending.size, candidates.length);
    for (let i = 0; i < budget; i++) {
      loadPack(candidates[i].meta, { waitWorker: true });
    }
  }

  async function preloadAround(x, z) {
    lastFocus.x = x;
    lastFocus.z = z;
    lastUpdateX = x;
    lastUpdateZ = z;

    const scored = manifest.packs
      .map((meta) => ({ meta, d: packDistance(meta.px, meta.pz, packSize, x, z) }))
      .sort((a, b) => a.d - b.d);
    const initial = scored.filter((c) => c.d <= 420);
    const toLoad = initial.length ? initial.slice(0, 4) : scored.slice(0, 1);
    await Promise.all(toLoad.map((c) => loadPack(c.meta, { waitWorker: true })));
    packDetails?.refresh(loaded, x, z);
    console.info(
      `[world-streamer] ${ACTIVE_CITY_ID}: preloaded ${loaded.size}/${manifest.packs.length} packs, ` +
      `farSkyline=${farSkylineCount}, totalGzip=${((manifest.stats?.totalGzipBytes || 0) / 1024).toFixed(0)} KB`
    );
  }

  function updateLights(focusPos) {
    packDetails?.updateLights(focusPos);
  }

  function getStats() {
    return {
      active: true,
      manifestPacks: manifest.packs.length,
      loadedPacks: loaded.size,
      pendingPacks: pending.size,
      evictedPacks,
      farSkylineCount,
      totalGzipKB: Math.round((manifest.stats?.totalGzipBytes || 0) / 1024),
      avgWorkerMs: workerJobsDone > 0 ? Number((totalWorkerMs / workerJobsDone).toFixed(1)) : 0,
      skippedPartyWalls: totalSkippedPartyWalls,
      totalWalls,
      culledPartyWallPct: totalWalls > 0 ? Number(((100 * totalSkippedPartyWalls) / totalWalls).toFixed(1)) : 0,
    };
  }

  function dispose() {
    for (const w of workers) w.terminate();
    for (const key of [...loaded.keys()]) evictPack(key);
    packDetails?.dispose();
    farMat.dispose();
    trimMat.dispose();
  }

  return {
    manifest,
    preloadAround,
    update,
    updateLights,
    getStats,
    dispose,
  };
}
