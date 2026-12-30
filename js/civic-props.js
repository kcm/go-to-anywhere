// Instanced real-world civic & streetscape props loaded from cities/<id>/data/civic-props.json:
//   - City-branded bike-share docks (Bay Wheels, Citi Bike, Vélib', etc.) with docked bicycles
//   - Glass & steel transit shelters with bench & backlit ad display
//   - Sidewalk cafe bistro seating with colorful market umbrellas
//   - Octagonal limestone plaza fountains with water disc & center pedestal

import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { ACTIVE_CITY_ID } from './city-packs.js';
import { groundHeight } from './terrain.js';

const BIKE_BRAND_COLORS = {
  sanfrancisco: 0x1c75bc,
  oakland: 0x1c75bc,
  newyork: 0x0055a5,
  paris: 0x2d9c5a,
  amsterdam: 0xe86b1a,
  london: 0xc82333,
  tokyo: 0xc82333,
  barcelona: 0xd62828,
  boston: 0x0088ce,
  chicago: 0x3db5e6,
  seattle: 0x2b8a3e,
  vancouver: 0x0b7285,
};

const UMBRELLA_COLORS = [
  new THREE.Color(0x8e2430),
  new THREE.Color(0x1f593b),
  new THREE.Color(0x1f3a63),
  new THREE.Color(0xc98a2b),
  new THREE.Color(0xe6dfd0),
];

function paintGeo(geo, hex) {
  const c = new THREE.Color(hex);
  const count = geo.attributes.position.count;
  const col = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

function makePart(geo, x, y, z, hex, rx = 0, ry = 0, rz = 0) {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  geo.dispose();
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return paintGeo(g, hex);
}

function buildBikeDockGeo(brandHex) {
  const parts = [
    // Low metal base spine
    makePart(new THREE.BoxGeometry(5.8, 0.10, 0.55), 0, 0.05, 0, 0x343a40),
    // Kiosk pylon
    makePart(new THREE.BoxGeometry(0.45, 2.05, 0.35), -2.55, 1.05, 0, brandHex),
    makePart(new THREE.BoxGeometry(0.32, 0.45, 0.38), -2.55, 1.48, 0, 0x161b22),
  ];
  // 5 docked bikes with wheel pair + brand frame
  for (let i = 0; i < 5; i++) {
    const bx = -1.45 + i * 0.96;
    parts.push(makePart(new THREE.BoxGeometry(0.14, 0.72, 0.18), bx, 0.38, -0.10, 0x2b3036));
    parts.push(makePart(new THREE.CylinderGeometry(0.28, 0.28, 0.06, 10), bx, 0.30, 0.30, 0x1b1e22, 0, 0, Math.PI / 2));
    parts.push(makePart(new THREE.CylinderGeometry(0.28, 0.28, 0.06, 10), bx, 0.30, 0.96, 0x1b1e22, 0, 0, Math.PI / 2));
    parts.push(makePart(new THREE.BoxGeometry(0.08, 0.14, 0.74), bx, 0.62, 0.63, brandHex));
    parts.push(makePart(new THREE.BoxGeometry(0.46, 0.05, 0.05), bx, 0.92, 0.32, 0x26292e));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

function buildShelterGeo() {
  const parts = [
    // Slim dark steel posts
    makePart(new THREE.BoxGeometry(0.10, 2.55, 0.10), -1.75, 1.275, -0.78, 0x22262b),
    makePart(new THREE.BoxGeometry(0.10, 2.55, 0.10), 1.75, 1.275, -0.78, 0x22262b),
    makePart(new THREE.BoxGeometry(0.10, 2.55, 0.10), 0.0, 1.275, -0.78, 0x22262b),
    // Steel roof fascia
    makePart(new THREE.BoxGeometry(4.0, 0.12, 1.85), 0, 2.58, -0.05, 0x2b3138),
    // Tinted windscreen & glass canopy
    makePart(new THREE.BoxGeometry(3.45, 2.05, 0.05), 0, 1.32, -0.78, 0x89adc2),
    // Side ad panel frame
    makePart(new THREE.BoxGeometry(0.14, 2.1, 1.25), 1.78, 1.28, -0.15, 0x1e242a),
    makePart(new THREE.BoxGeometry(0.16, 1.72, 1.05), 1.78, 1.30, -0.15, 0xf2e4c4),
    // Wooden bench
    makePart(new THREE.BoxGeometry(2.1, 0.08, 0.45), -0.45, 0.48, -0.42, 0x8a5d3b),
    makePart(new THREE.BoxGeometry(0.08, 0.46, 0.36), -1.25, 0.23, -0.42, 0x26292e),
    makePart(new THREE.BoxGeometry(0.08, 0.46, 0.36), 0.35, 0.23, -0.42, 0x26292e),
  ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

function buildCafeSetGeo() {
  const tableAndChairs = [
    makePart(new THREE.CylinderGeometry(0.48, 0.48, 0.05, 10), 0, 0.74, 0, 0xd8cfc2),
    makePart(new THREE.CylinderGeometry(0.04, 0.05, 0.74, 6), 0, 0.37, 0, 0x2a2e33),
    makePart(new THREE.BoxGeometry(0.40, 0.05, 0.40), -0.72, 0.45, 0, 0x6b4c35),
    makePart(new THREE.BoxGeometry(0.05, 0.45, 0.40), -0.90, 0.68, 0, 0x2a2e33),
    makePart(new THREE.BoxGeometry(0.40, 0.05, 0.40), 0.72, 0.45, 0, 0x6b4c35),
    makePart(new THREE.BoxGeometry(0.05, 0.45, 0.40), 0.90, 0.68, 0, 0x2a2e33),
    makePart(new THREE.CylinderGeometry(0.03, 0.03, 2.35, 6), 0, 1.18, 0, 0x3b3530),
  ];
  const baseGeo = mergeGeometries(tableAndChairs, false);
  for (const p of tableAndChairs) p.dispose();
  const umbrellaGeo = new THREE.ConeGeometry(1.38, 0.56, 8);
  umbrellaGeo.translate(0, 2.42, 0);
  return { baseGeo, umbrellaGeo };
}

function buildFountainGeo() {
  const parts = [
    makePart(new THREE.CylinderGeometry(2.75, 2.95, 0.62, 8), 0, 0.31, 0, 0xc8c0b4),
    makePart(new THREE.CylinderGeometry(2.35, 2.35, 0.14, 8), 0, 0.54, 0, 0x3c94b4),
    makePart(new THREE.CylinderGeometry(0.42, 0.58, 1.65, 8), 0, 0.95, 0, 0xbab2a6),
    makePart(new THREE.CylinderGeometry(1.05, 0.52, 0.35, 8), 0, 1.72, 0, 0xc8c0b4),
    makePart(new THREE.SphereGeometry(0.28, 8, 6), 0, 2.15, 0, 0x6c8c78),
  ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

function addInstanced(parent, name, geo, mat, entries, cullDist, colors = null) {
  if (!entries || !entries.length) return null;
  const inst = new THREE.InstancedMesh(geo, mat, entries.length);
  inst.name = name;
  inst.receiveShadow = true;
  inst.castShadow = false;
  inst.userData.cullDistance = cullDist;
  const dummy = new THREE.Object3D();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const x = e[0], z = e[1], rot = e[2] || 0;
    const y = groundHeight(x, z);
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, rot, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
    if (colors) inst.setColorAt(i, colors[i % colors.length]);
  }
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  inst.computeBoundingSphere();
  parent.add(inst);
  return inst;
}

export function buildCivicProps(group, civicProps) {
  const root = new THREE.Group();
  root.name = 'CivicStreetProps';
  if (!civicProps) {
    group.add(root);
    return { group: root, counts: { cafes: 0, bikeshares: 0, fountains: 0, shelters: 0 } };
  }

  const vtxMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.18 });
  const umbrellaMat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.78, metalness: 0.02 });
  const brandHex = BIKE_BRAND_COLORS[ACTIVE_CITY_ID] ?? 0x1c75bc;

  const cafes = civicProps.cafes || [];
  const bikeshares = civicProps.bikeshares || [];
  const fountains = civicProps.fountains || [];
  const shelters = civicProps.shelters || [];

  if (bikeshares.length) {
    addInstanced(root, 'BikeShareDocks', buildBikeDockGeo(brandHex), vtxMat, bikeshares, 340);
  }
  if (shelters.length) {
    addInstanced(root, 'TransitShelters', buildShelterGeo(), vtxMat, shelters, 340);
  }
  if (cafes.length) {
    const { baseGeo, umbrellaGeo } = buildCafeSetGeo();
    addInstanced(root, 'CafeTables', baseGeo, vtxMat, cafes, 260);
    addInstanced(root, 'CafeUmbrellas', umbrellaGeo, umbrellaMat, cafes, 300, UMBRELLA_COLORS);
  }
  if (fountains.length) {
    addInstanced(root, 'PlazaFountains', buildFountainGeo(), vtxMat, fountains, 380);
  }

  group.add(root);
  return {
    group: root,
    counts: {
      cafes: cafes.length,
      bikeshares: bikeshares.length,
      fountains: fountains.length,
      shelters: shelters.length,
    },
  };
}
