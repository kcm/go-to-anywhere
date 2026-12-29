const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

describe('Earcut & GTA2/GFS2 World Pack Codec', () => {
  it('earcut triangulates convex quad, concave L-shape, and polygon with courtyard hole', async () => {
    const { default: earcut } = await import(path.join(ROOT, 'js/earcut.js'));

    // Convex quad
    const quad = [0, 0, 10, 0, 10, 10, 0, 10];
    const qIdx = earcut(quad, [], 2);
    assert.equal(qIdx.length, 6, 'Quad should produce 2 triangles (6 indices)');

    // Concave L-shape (6 verts -> 4 triangles = 12 indices)
    const lShape = [0, 0, 10, 0, 10, 4, 4, 4, 4, 10, 0, 10];
    const lIdx = earcut(lShape, [], 2);
    assert.equal(lIdx.length, 12, 'L-shape should produce 4 triangles (12 indices)');

    // Square with courtyard hole (outer 4 + hole 4 -> 8 triangles = 24 indices)
    const withHole = [
      0, 0, 20, 0, 20, 20, 0, 20,
      5, 5, 5, 15, 15, 15, 15, 5,
    ];
    const hIdx = earcut(withHole, [4], 2);
    assert.equal(hIdx.length, 24, 'Square with hole should produce 8 triangles (24 indices)');
    const maxI = Math.max(...hIdx);
    const minI = Math.min(...hIdx);
    assert.ok(minI >= 0 && maxI < 8, 'All indices must be within vertex bounds');
  });

  it('decodes San Francisco world/manifest.json, GFS2 far-skyline, and GTA2 packs cleanly', async (t) => {
    const worldDir = path.join(ROOT, 'cities/sanfrancisco/world');
    const manifestPath = path.join(worldDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      t.skip('cities/sanfrancisco/world/manifest.json not built yet');
      return;
    }

    const codec = await import(path.join(ROOT, 'js/world-pack-codec.js'));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.version, 2);
    assert.equal(manifest.cityId, 'sanfrancisco');
    assert.equal(manifest.packSize, 1024);
    assert.equal(manifest.tileSize, 128);
    assert.ok(manifest.packs.length > 20, `Expected >20 SF packs, got ${manifest.packs.length}`);
    assert.ok(manifest.stats.partyEdges > 0, `Expected partyEdges > 0, got ${manifest.stats.partyEdges}`);
    assert.ok(manifest.stats.dedupPct > 0, `Expected positive vertex deduplication %, got ${manifest.stats.dedupPct}`);

    // Decode far skyline
    const farBytes = fs.readFileSync(path.join(worldDir, manifest.farSkyline.file));
    const far = await codec.decodeFarSkyline(farBytes);
    assert.equal(far.count, manifest.farSkyline.count);
    assert.ok(far.count > 200, `Expected >200 far skyline blocks in SF, got ${far.count}`);
    for (let i = 0; i < Math.min(far.count, 500); i++) {
      assert.ok(Number.isFinite(far.cxDm[i]) && Number.isFinite(far.czDm[i]));
      assert.ok(far.topYDm[i] > far.baseYDm[i], 'Far skyline topY must exceed baseY');
      assert.ok(far.wDm[i] > 0 && far.dDm[i] > 0, 'Far skyline width/depth must be positive');
    }

    // Decode downtown (0,0), Alamo Square (-3,1) or (-2,1), and largest pack
    const sortedByCount = [...manifest.packs].sort((a, b) => b.buildings - a.buildings);
    const sampleKeys = new Set(['0,0', '-1,0', '-2,1', '-3,1', sortedByCount[0].key]);
    const samplePacks = manifest.packs.filter((p) => sampleKeys.has(p.key));
    assert.ok(samplePacks.length >= 2, 'Expected multiple SF sample packs');

    let maxGround = -Infinity;
    let minGround = Infinity;
    let totalDecodedVerts = 0;

    for (const pm of samplePacks) {
      const bytes = fs.readFileSync(path.join(worldDir, pm.file));
      const pack = await codec.decodeWorldPack(bytes);
      assert.equal(pack.buildings.count, pm.buildings);
      assert.equal(pack.tileBuildingOffsets.length, 65, 'tileBuildingOffsets must have 65 entries');
      assert.equal(pack.tileBuildingOffsets[0], 0);
      assert.equal(pack.tileBuildingOffsets[64], pack.buildings.count);
      for (let ti = 0; ti < 64; ti++) {
        assert.ok(pack.tileBuildingOffsets[ti + 1] >= pack.tileBuildingOffsets[ti], 'tile offsets must be monotonic');
      }
      for (let i = 0; i < pack.buildings.count; i++) {
        const g = pack.buildings.groundDm[i] * 0.1;
        assert.ok(Number.isFinite(g), 'groundDm must be finite');
        if (g > maxGround) maxGround = g;
        if (g < minGround) minGround = g;
        assert.ok(pack.buildings.heightDm[i] > 0, 'heightDm must be positive');
      }
      for (let i = 0; i < pack.edges.count; i++) {
        const vi = pack.edges.vertIdx[i];
        assert.ok(vi < pack.dictX.length, `edge vertIdx ${vi} out of dict bounds ${pack.dictX.length}`);
      }
      totalDecodedVerts += pack.dictX.length;
    }

    assert.ok(totalDecodedVerts > 1000, `Expected >1000 decoded vertices across SF sample packs`);
    assert.ok(maxGround - minGround > 15, `Expected realistic SF hill elevation relief (>15 m), got ${(maxGround - minGround).toFixed(1)} m`);
  });
});
