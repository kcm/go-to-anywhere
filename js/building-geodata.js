// Multi-city building footprints loader (NYB1 binary format).
// Loaded lazily only when a city pack does not have tiled GTA2 world packs (`world/manifest.json`).
// Coordinates: 0.5 m; roof heights: 1 m; kind: 1 house, 2 commercial, 3 office, 4 public.
import { hot } from '../lamp-game.js';
import { ACTIVE_CITY_ID, cityAssetPath } from './city-packs.js';

const invalidData = () => new Error('Invalid building data.');

async function fetchBuildingBytes() {
  const primary = new URL(`../${cityAssetPath('building-geodata.bin.gz')}`, import.meta.url);
  try {
    const response = await fetch(primary);
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch { /* city pack not installed yet */ }
  return null;
}

async function gunzipIfNeeded(body) {
  if (body[0] !== 0x1f || body[1] !== 0x8b) return body;
  const stream = new Response(body).body.pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function createVarintStream(data, start, end) {
  let cursor = start;
  return {
    uint() {
      let value = 0, shift = 0, byte;
      do {
        if (cursor >= end || shift >= 28) throw invalidData();
        byte = data[cursor++];
        value |= (byte & 127) << shift;
        shift += 7;
      } while (byte & 128);
      return value;
    },
    done: () => cursor === end
  };
}

function readDelta(stream) {
  const value = stream.uint();
  return (value >>> 1) ^ -(value & 1);
}

function decodeRing(pointCount, xs, zs, pos) {
  const ring = [];
  for (let k = pointCount; k > 0; k--) {
    pos.x += readDelta(xs);
    pos.z += readDelta(zs);
    const point = { x: pos.x * 0.5, z: pos.z * 0.5 };
    pos.minX = Math.min(pos.minX, point.x);
    pos.maxX = Math.max(pos.maxX, point.x);
    pos.minZ = Math.min(pos.minZ, point.z);
    pos.maxZ = Math.max(pos.maxZ, point.z);
    ring.push(point);
  }
  return ring;
}

function decodeBuildingRecord(metadata, xs, zs, pos) {
  const height = metadata.uint();
  const kind = metadata.uint();
  const polygons = [];
  pos.minX = Infinity;
  pos.maxX = -Infinity;
  pos.minZ = Infinity;
  pos.maxZ = -Infinity;
  for (let n = metadata.uint(); n > 0; n--) {
    const rings = [];
    for (let m = metadata.uint(); m > 0; m--) {
      rings.push(decodeRing(metadata.uint(), xs, zs, pos));
    }
    polygons.push({ outer: rings[0], holes: rings.slice(1) });
  }
  const { minX, maxX, minZ, maxZ } = pos;
  return {
    height, year: 0, kind, polygons,
    minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2
  };
}

async function loadBuildingRecords() {
  const body = await fetchBuildingBytes();
  if (!body) return [];
  const data = await gunzipIfNeeded(body);
  if (data.length < 12) throw invalidData();
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const xStart = 12 + header.getUint32(4, true);
  const zStart = xStart + header.getUint32(8, true);
  if (header.getUint32(0, true) !== 0x3142594e || zStart > data.length) throw invalidData();

  const metadata = createVarintStream(data, 12, xStart);
  const xs = createVarintStream(data, xStart, zStart);
  const zs = createVarintStream(data, zStart, data.length);
  const count = metadata.uint();
  if (count > (xStart - 12) / 5) throw invalidData();

  const pos = { x: 0, z: 0, minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  const buildings = Array.from({ length: count }, () => decodeBuildingRecord(metadata, xs, zs, pos));
  if (!metadata.done() || !xs.done() || !zs.done()) throw invalidData();
  return buildings;
}

export async function loadLegacyBuildings() {
  return hot(import.meta).keep(`realBuildings-${ACTIVE_CITY_ID}`, loadBuildingRecords, {
    from: [cityAssetPath('building-geodata.bin.gz')]
  });
}
