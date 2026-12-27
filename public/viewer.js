// 3D-Ansicht und Erzeugung von Vorschaubildern mit three.js.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { locale, t } from './i18n.js';

export const VIEWABLE = new Set(['stl', 'obj', '3mf', 'gcode']);
const material = () => new THREE.MeshStandardMaterial({ color: 0xe8710a, roughness: 0.6, metalness: 0.05 });

export const offline = () => Object.assign(new Error(t('Keine Verbindung zum Server. Läuft Druckregal noch?')), { offline: true });

function runWorker(script, file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, { type: 'module' });
    const finish = (fn, value) => { worker.terminate(); fn(value); };
    worker.onerror = () => finish(reject, offline());
    worker.onmessage = ({ data }) => {
      if (data.offline) return finish(reject, offline());
      if (data.error) return finish(reject, new Error(data.error));
      finish(resolve, data);
    };
    worker.postMessage(`/api/files/${file.id}/raw`);
  });
}

async function loadGcode(file) {
  const data = await runWorker('/gcode-worker.js', file);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(data.points, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(data.colors, 3, true));
  const object = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ vertexColors: true }));
  object.userData.layers = data.layers;
  return object;
}

// null, wenn die Datei eigene Farben hat: Die kann nur der Lader von three.js.
async function load3mf(file) {
  const { colored, meshes } = await runWorker('/threemf-worker.js', file);
  if (colored) return null;
  const group = new THREE.Group();
  const shared = material();
  shared.flatShading = true; // 3MF enthält keine Normalen
  for (const { points, index, transforms } of meshes) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(points, 3));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    for (const t of transforms) {
      const mesh = new THREE.Mesh(geometry, shared);
      mesh.matrix.set(t[0], t[3], t[6], t[9], t[1], t[4], t[7], t[10], t[2], t[5], t[8], t[11], 0, 0, 0, 1);
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  }
  return group;
}

export async function loadModel(file) {
  if (file.ext === 'gcode') return loadGcode(file);
  if (file.ext === '3mf') {
    const model = await load3mf(file);
    if (model) return model;
  }
  const res = await fetch(`/api/files/${file.id}/raw`).catch(() => { throw offline(); });
  if (!res.ok) throw new Error('Datei nicht lesbar');
  const data = await res.arrayBuffer();
  let object;
  if (file.ext === 'stl') {
    const geometry = new STLLoader().parse(data);
    geometry.computeVertexNormals();
    object = new THREE.Mesh(geometry, material());
  } else if (file.ext === 'obj') {
    object = new OBJLoader().parse(new TextDecoder().decode(data));
    object.traverse((o) => { if (o.isMesh) o.material = material(); });
  } else {
    object = new ThreeMFLoader().parse(data);
    // ohne eigene Farbe wäre das Modell reinweiß
    object.traverse((o) => {
      const m = o.material;
      if (o.isMesh && !Array.isArray(m) && !m.vertexColors && !m.map && m.color?.getHex() === 0xffffff) {
        o.material = material();
        o.material.flatShading = true; // 3MF enthält keine Normalen
      }
    });
  }
  return object;
}

function buildScene(object) {
  // Druckdateien haben Z nach oben, three.js Y.
  const upright = new THREE.Group();
  upright.add(object);
  upright.rotation.x = -Math.PI / 2;
  const holder = new THREE.Group();
  holder.add(upright);

  const box = new THREE.Box3().setFromObject(holder);
  if (box.isEmpty()) throw new Error('Keine darstellbare Geometrie gefunden');
  const size = box.getSize(new THREE.Vector3());
  holder.position.sub(box.getCenter(new THREE.Vector3()));

  const scene = new THREE.Scene();
  scene.add(holder, new THREE.HemisphereLight(0xffffff, 0x444455, 2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(1, 2, 1.5);
  scene.add(sun);
  return { scene, size };
}

function makeCamera(size, aspect) {
  const radius = size.length() / 2 || 1;
  const camera = new THREE.PerspectiveCamera(35, aspect, radius / 100, radius * 100);
  const distance = (radius / Math.sin(THREE.MathUtils.degToRad(17.5))) * (aspect < 1 ? 1 / aspect : 1);
  camera.position.set(1, 0.8, 1.2).normalize().multiplyScalar(distance);
  camera.lookAt(0, 0, 0);
  return camera;
}

function disposeScene(scene) {
  scene.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [o.material].flat()) m?.dispose();
  });
}

let thumbRenderer;
export async function renderThumbnail(object) {
  thumbRenderer ??= new THREE.WebGLRenderer({ antialias: true, alpha: true });
  thumbRenderer.setSize(400, 300, false);
  const { scene, size } = buildScene(object);
  thumbRenderer.render(scene, makeCamera(size, 4 / 3));
  const blob = await new Promise((resolve) => thumbRenderer.domElement.toBlob(resolve, 'image/png'));
  disposeScene(scene);
  return blob;
}

// Regler, um den Druck Schicht für Schicht anzusehen.
function layerControl(object, draw) {
  const { layers } = object.userData;
  const total = object.geometry.attributes.position.count;
  const bar = document.createElement('div');
  bar.className = 'layers';
  const slider = Object.assign(document.createElement('input'), { type: 'range', min: 1, max: layers.length, value: layers.length });
  slider.setAttribute('aria-label', t('Schicht'));
  const single = Object.assign(document.createElement('input'), { type: 'checkbox' });
  const singleLabel = document.createElement('label');
  singleLabel.append(single, t(' nur diese'));
  const text = document.createElement('span');
  const update = () => {
    const n = Number(slider.value);
    const start = single.checked ? layers[n - 1].start * 2 : 0;
    const end = n < layers.length ? layers[n].start * 2 : total;
    object.geometry.setDrawRange(start, end - start);
    text.textContent = t`Schicht ${n} / ${layers.length} · ${layers[n - 1].z.toLocaleString(locale, { maximumFractionDigits: 2 })} mm`;
    draw();
  };
  slider.addEventListener('input', update);
  single.addEventListener('input', update);
  bar.append(slider, text, singleLabel);
  update();
  return bar;
}

// Interaktive Ansicht in `container`; gibt eine Aufräumfunktion zurück.
export function showViewer(container, object) {
  const { scene, size } = buildScene(object);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  const camera = makeCamera(size, container.clientWidth / container.clientHeight);
  renderer.setSize(container.clientWidth, container.clientHeight);
  const controls = new OrbitControls(camera, renderer.domElement);
  const draw = () => renderer.render(scene, camera);
  controls.addEventListener('change', draw);

  const dims = document.createElement('span');
  dims.className = 'dims';
  const mm = (v) => v.toLocaleString(locale, { maximumFractionDigits: 1 });
  dims.textContent = `${mm(size.x)} × ${mm(size.z)} × ${mm(size.y)} mm`;
  container.replaceChildren(renderer.domElement, dims);
  if (object.userData.layers) {
    dims.textContent = t`ca. ${dims.textContent} mit Stützen und Rand`;
    container.append(layerControl(object, draw));
  }
  draw();

  const resize = new ResizeObserver(() => {
    if (!container.clientWidth) return;
    camera.aspect = container.clientWidth / container.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(container.clientWidth, container.clientHeight);
    draw();
  });
  resize.observe(container);

  return () => {
    resize.disconnect();
    controls.dispose();
    disposeScene(scene);
    renderer.dispose();
    renderer.forceContextLoss();
  };
}
