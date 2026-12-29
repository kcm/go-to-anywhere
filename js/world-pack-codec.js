// Pure ES module codec for GTA2 tiled world packs and GFS2 far skyline binaries.
// Zero DOM or Three.js dependencies; works identically in browsers, Web Workers, and Node.js.

export const MAGIC_GTA2 = 0x32415447; // 'GTA2' little-endian
export const MAGIC_GFS2 = 0x32534647; // 'GFS2' little-endian

// knownMask bit flags (matches tools/world_pack_builder.py)
export const KNOWN_HEIGHT = 1 << 0;
export const KNOWN_MATERIAL = 1 << 1;
export const KNOWN_WALL_COLOR = 1 << 2;
export const KNOWN_ROOF_COLOR = 1 << 3;
export const KNOWN_ROOF_SHAPE = 1 << 4;
export const FLAG_STOREFRONTS = 1 << 5;
export const FLAG_IS_HOUSE = 1 << 6;
export const FLAG_IS_PART = 1 << 7;

// archFlags bit flags
export const ARCH_BAY_WINDOW = 1 << 0;
export const ARCH_CORNICE = 1 << 1;
export const ARCH_PARAPET = 1 << 2;
export const ARCH_PITCHED_ROOF = 1 << 3;

const textDecoder = new TextDecoder();

export async function maybeGunzip(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : new Uint8Array(input.buffer || input, input.byteOffset || 0, input.byteLength);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Response(bytes).body.pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return bytes;
}

export function unshuffleBytes(src, count, elemBytes) {
  if (elemBytes <= 1 || count === 0) return src.slice();
  const out = new Uint8Array(count * elemBytes);
  for (let b = 0; b < elemBytes; b++) {
    const planeStart = b * count;
    for (let i = 0; i < count; i++) {
      out[i * elemBytes + b] = src[planeStart + i];
    }
  }
  return out;
}

function makeTypedArray(bytes, dtype, count) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  switch (dtype) {
    case 'u8': return new Uint8Array(buf, 0, count);
    case 'i16': return new Int16Array(buf, 0, count);
    case 'u16': return new Uint16Array(buf, 0, count);
    case 'i32': return new Int32Array(buf, 0, count);
    default: throw new Error(`Unsupported column dtype: ${dtype}`);
  }
}

export function decodeColumn(payloadBytes, colMeta, count) {
  const { offset, length, dtype, enc } = colMeta;
  const elemBytes = dtype === 'u8' ? 1 : (dtype === 'i32' ? 4 : 2);
  if (count === 0) return makeTypedArray(new Uint8Array(0), dtype, 0);
  const slice = payloadBytes.subarray(offset, offset + length);
  if (slice.length !== count * elemBytes) {
    throw new Error(`Column length mismatch for ${dtype}/${enc}: got ${slice.length}, expected ${count * elemBytes}`);
  }
  if (enc === 'raw') {
    return makeTypedArray(slice, dtype, count);
  }
  const unshuffled = unshuffleBytes(slice, count, elemBytes);
  if (enc === 'shuffle') {
    return makeTypedArray(unshuffled, dtype, count);
  }
  if (enc === 'dzs') {
    const dv = new DataView(unshuffled.buffer, unshuffled.byteOffset, unshuffled.byteLength);
    if (dtype === 'i32') {
      const out = new Int32Array(count);
      let acc = 0;
      for (let i = 0; i < count; i++) {
        const u = dv.getUint32(i * 4, true);
        const d = (u >>> 1) ^ -(u & 1);
        acc = (acc + d) | 0;
        out[i] = acc;
      }
      return out;
    }
    if (dtype === 'i16') {
      const out = new Int16Array(count);
      let acc = 0;
      for (let i = 0; i < count; i++) {
        const u = dv.getUint16(i * 2, true);
        const d = (u >>> 1) ^ -(u & 1);
        acc += d;
        out[i] = acc;
      }
      return out;
    }
    if (dtype === 'u16') {
      const out = new Uint16Array(count);
      let acc = 0;
      for (let i = 0; i < count; i++) {
        const u = dv.getUint16(i * 2, true);
        const d = (u >>> 1) ^ -(u & 1);
        acc += d;
        out[i] = acc;
      }
      return out;
    }
    const out = new Uint8Array(count);
    let acc = 0;
    for (let i = 0; i < count; i++) {
      const u = unshuffled[i];
      const d = (u >>> 1) ^ -(u & 1);
      acc = (acc + d) & 0xff;
      out[i] = acc;
    }
    return out;
  }
  throw new Error(`Unsupported column encoding: ${enc}`);
}

function parseContainer(data, expectedMagic, label) {
  if (data.length < 8) throw new Error(`Invalid ${label}: truncated header`);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== expectedMagic) {
    throw new Error(`Invalid ${label}: bad magic 0x${magic.toString(16)}`);
  }
  const hdrLen = dv.getUint32(4, true);
  if (8 + hdrLen > data.length) throw new Error(`Invalid ${label}: header exceeds payload`);
  const header = JSON.parse(textDecoder.decode(data.subarray(8, 8 + hdrLen)));
  const payload = data.subarray(8 + hdrLen);
  return { header, payload };
}

export async function decodeWorldPack(inputBytes) {
  const data = await maybeGunzip(inputBytes);
  const { header, payload } = parseContainer(data, MAGIC_GTA2, 'GTA2');
  const cols = header.columns;
  const B = header.buildingCount;
  const R = header.ringCount;
  const E = header.edgeCount;
  const V = header.dictVertCount;

  const col = (name, count) => decodeColumn(payload, cols[name], count);

  const edgeVertDelta = col('edgeVertIdx', E);
  const edgeVertIdx = new Uint32Array(E);
  let prevIdx = -1;
  for (let i = 0; i < E; i++) {
    const vidx = prevIdx + 1 + edgeVertDelta[i];
    edgeVertIdx[i] = vidx;
    prevIdx = vidx;
  }

  return {
    header,
    tileBuildingOffsets: Uint32Array.from(header.tileBuildingOffsets),
    buildings: {
      count: B,
      cxDm: col('cx', B),
      czDm: col('cz', B),
      groundDm: col('groundDm', B),
      minGroundDm: col('minGroundDm', B),
      minHeightDm: col('minHeightDm', B),
      heightDm: col('heightDm', B),
      kind: col('kind', B),
      style: col('style', B),
      floors: col('floors', B),
      knownMask: col('knownMask', B),
      archFlags: col('archFlags', B),
      wallR: col('wallR', B),
      wallG: col('wallG', B),
      wallB: col('wallB', B),
      roofR: col('roofR', B),
      roofG: col('roofG', B),
      roofB: col('roofB', B),
      year: col('year', B),
      seed: col('seed', B),
      ringCount: col('ringCount', B),
    },
    rings: {
      count: R,
      vertCount: col('ringVertCount', R),
      isHole: col('ringIsHole', R),
    },
    edges: {
      count: E,
      vertIdx: edgeVertIdx,
      wallKind: col('edgeWallKind', E),
      hiddenDm: col('edgeHiddenDm', E),
    },
    dictX: col('dictX', V),
    dictZ: col('dictZ', V),
  };
}

export async function decodeFarSkyline(inputBytes) {
  const data = await maybeGunzip(inputBytes);
  const { header, payload } = parseContainer(data, MAGIC_GFS2, 'GFS2');
  const cols = header.columns;
  const N = header.count;
  const col = (name) => decodeColumn(payload, cols[name], N);
  return {
    header,
    count: N,
    packX: col('packX'),
    packZ: col('packZ'),
    cxDm: col('cx'),
    czDm: col('cz'),
    wDm: col('w'),
    dDm: col('d'),
    rotMrad: col('rot'),
    baseYDm: col('baseY'),
    topYDm: col('topY'),
    r: col('r'),
    g: col('g'),
    b: col('b'),
    matKind: col('matKind'),
  };
}
