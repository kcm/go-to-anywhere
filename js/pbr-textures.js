// Lazy-loaded CC0 PBR texture atlas (AmbientCG 512x512 seamless JPEGs).
// Each texture starts as a regular THREE.Texture backed by a 1x1 neutral <canvas>
// (matching js/road-work.js) so WebGPU shaders compile immediately with zero null
// bindings, then swaps `.image` to the decoded ImageBitmap once loaded.

import * as THREE from 'three/webgpu';

let _atlas = null;

function makeNeutralCanvas(r, g, b) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 1;
  const ctx = c.getContext('2d');
  ctx.fillStyle = `rgb(${r},${g},${b})`;
  ctx.fillRect(0, 0, 1, 1);
  return c;
}

function makePlaceholderTexture(r, g, b, isColor) {
  const tex = new THREE.Texture(makeNeutralCanvas(r, g, b));
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

async function hydrateTexture(tex, url, isColor) {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return;
  try {
    const res = await fetch(url);
    if (!res.ok) return;
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'flipY' });
    tex.image = bitmap;
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
  } catch {
    // Keep neutral 1x1 fallback offline or in headless Node tests
  }
}

export function getPbrTextures() {
  if (_atlas) return _atlas;
  const base = 'assets/ambientcg';
  _atlas = {
    brickColor: makePlaceholderTexture(180, 172, 168, true),
    brickRough: makePlaceholderTexture(185, 185, 185, false),
    stoneColor: makePlaceholderTexture(196, 192, 186, true),
    stoneRough: makePlaceholderTexture(190, 190, 190, false),
    roofColor: makePlaceholderTexture(145, 138, 132, true),
    roofRough: makePlaceholderTexture(195, 195, 195, false),
    asphaltColor: makePlaceholderTexture(135, 135, 135, true),
    asphaltRough: makePlaceholderTexture(195, 195, 195, false),
  };
  hydrateTexture(_atlas.brickColor, `${base}/Brick_Color.jpg`, true);
  hydrateTexture(_atlas.brickRough, `${base}/Brick_Roughness.jpg`, false);
  hydrateTexture(_atlas.stoneColor, `${base}/Stone_Color.jpg`, true);
  hydrateTexture(_atlas.stoneRough, `${base}/Stone_Roughness.jpg`, false);
  hydrateTexture(_atlas.roofColor, `${base}/Roof_Color.jpg`, true);
  hydrateTexture(_atlas.roofRough, `${base}/Roof_Roughness.jpg`, false);
  hydrateTexture(_atlas.asphaltColor, `${base}/Asphalt_Color.jpg`, true);
  hydrateTexture(_atlas.asphaltRough, `${base}/Asphalt_Roughness.jpg`, false);
  return _atlas;
}
