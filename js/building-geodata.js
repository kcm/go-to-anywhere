// Multi-city building footprints loader (NYB1 binary format).
// Loaded lazily only when a city pack does not have tiled GTA2 world packs (`world/manifest.json`).
// Coordinates: 0.5 m; roof heights: 1 m; kind: 1 house, 2 commercial, 3 office, 4 public.
import { hot } from '../lamp-game.js';
import { ACTIVE_CITY_ID, cityAssetPath } from './city-packs.js';

async function fetchBuildingBytes() {
  const primary = new URL(`../${cityAssetPath('building-geodata.bin.gz')}`, import.meta.url);
  try {
    const response = await fetch(primary);
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch { /* city pack not installed yet */ }
  return null;
}

export async function loadLegacyBuildings() {
  return hot(import.meta).keep(`realBuildings-${ACTIVE_CITY_ID}`, async () => {
    const body = await fetchBuildingBytes();
    if (!body) return [];
    const data = body[0] === 0x1f && body[1] === 0x8b
      ? new Uint8Array(await new Response(new Response(body).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
      : body;
    const invalidData = () => new Error('Invalid building data.');
    if (data.length < 12) throw invalidData();
    const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const xStart = 12 + header.getUint32(4, true), zStart = xStart + header.getUint32(8, true);
    if (header.getUint32(0, true) !== 0x3142594e || zStart > data.length) throw invalidData();

    function stream(start, end) {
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
    const metadata = stream(12, xStart), xs = stream(xStart, zStart), zs = stream(zStart, data.length);
    const uint = () => metadata.uint();
    const delta = s => { const value = s.uint(); return (value >>> 1) ^ -(value & 1); };
    const count = uint();
    if (count > (xStart - 12) / 5) throw invalidData();
    let x = 0, z = 0;

    const buildings = Array.from({ length: count }, () => {
      const height = uint(), kind = uint(), polygons = [];
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let n = uint(); n > 0; n--) {
        const rings = [];
        for (let m = uint(); m > 0; m--) {
          const ring = [];
          for (let k = uint(); k > 0; k--) {
            x += delta(xs); z += delta(zs);
            const point = { x: x * 0.5, z: z * 0.5 };
            minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
            minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
            ring.push(point);
          }
          rings.push(ring);
        }
        polygons.push({ outer: rings[0], holes: rings.slice(1) });
      }
      return {
        height, year: 0, kind, polygons,
        minX, maxX, minZ, maxZ, cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2
      };
    });
    if (!metadata.done() || !xs.done() || !zs.done()) throw invalidData();
    return buildings;
  }, { from: [cityAssetPath('building-geodata.bin.gz')] });
}
