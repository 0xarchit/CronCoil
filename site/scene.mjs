import * as THREE from './assets/vendor/three.module.min.js';
import { haloFragment } from './halo.mjs';

const reduced = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * Paints the persistent halo, knot, and double helix behind the landing page.
 * Returns a stop() function; fails silently when WebGL is unavailable.
 */
export function startCoil(canvas, hero) {
  if (reduced.matches) return () => {};

  const backdrop = canvas.parentElement;
  const compact = matchMedia('(max-width: 760px)').matches;
  const lowPower = compact || navigator.hardwareConcurrency <= 4 || navigator.deviceMemory <= 4;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: !lowPower, powerPreference: 'low-power' });
  } catch {
    return () => {};
  }
  renderer.setClearAlpha(0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 80);
  camera.position.set(0, 0, 15);

  const haloBasis = new THREE.Object3D();
  const haloUniforms = {
    uTime: { value: 0 },
    uGlow: { value: 0 },
    uFrustum: { value: new THREE.Vector2() },
    uHaloFromCamera: { value: new THREE.Matrix4() },
  };
  const halo = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    defines: { HALO_STEPS: lowPower ? 4 : 7 },
    uniforms: haloUniforms,
    vertexShader: `
      varying vec2 vScreen;
      void main() {
        vScreen = position.xy;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: haloFragment,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  }));
  halo.frustumCulled = false;
  halo.renderOrder = -1;
  scene.add(halo);

  scene.add(new THREE.AmbientLight('#33544d', 1.2));
  const keyLight = new THREE.DirectionalLight('#a5ead2', 3.2);
  keyLight.position.set(5, 6, 8);
  const rimLight = new THREE.DirectionalLight('#ffc17c', 2);
  rimLight.position.set(-6, -2, 4);
  scene.add(keyLight, rimLight);

  const group = new THREE.Group();
  scene.add(group);

  const mint = new THREE.Color('#a5ead2');
  const amber = new THREE.Color('#ffc17c');
  const teal = new THREE.Color('#3f8a75');
  const color = new THREE.Color();

  // One small sprite rounds the particle edges at every resolution.
  const sprite = document.createElement('canvas');
  sprite.width = sprite.height = 32;
  const surface = sprite.getContext('2d');
  let particleMap = null;
  if (surface) {
    const disc = surface.createRadialGradient(16, 16, 10, 16, 16, 16);
    disc.addColorStop(0, '#fff');
    disc.addColorStop(1, '#fff0');
    surface.fillStyle = disc;
    surface.fillRect(0, 0, 32, 32);
    particleMap = new THREE.CanvasTexture(sprite);
  }

  const coilCount = compact ? 640 : 1400;
  const turns = 3.6;
  const positions = new Float32Array(coilCount * 3);
  const colors = new Float32Array(coilCount * 3);
  for (let i = 0; i < coilCount; i++) {
    const t = i / (coilCount - 1);
    const strand = i % 2;
    const angle = t * Math.PI * 2 * turns + strand * Math.PI;
    const radius = 2.9 * (0.7 + 0.3 * Math.sin(t * Math.PI));
    positions[i * 3] = Math.cos(angle) * radius + (Math.random() - 0.5) * 0.14;
    positions[i * 3 + 1] = (t - 0.5) * 8.6 + (Math.random() - 0.5) * 0.14;
    positions[i * 3 + 2] = Math.sin(angle) * radius * 0.8 + (Math.random() - 0.5) * 0.14;
    color.copy(strand ? amber : teal).lerp(strand ? mint : mint, strand ? 0.35 + t * 0.4 : 0.45 + t * 0.55);
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  const coilGeometry = new THREE.BufferGeometry();
  coilGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  coilGeometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const coilMaterial = new THREE.PointsMaterial({
    size: compact ? 0.078 : 0.065,
    map: particleMap,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  });
  group.add(new THREE.Points(coilGeometry, coilMaterial));

  // A lit knot gives the hero a real shaded 3D anchor, with a whisper of wireframe on top.
  const knotGroup = new THREE.Group();
  const knotGeometry = new THREE.TorusKnotGeometry(2.0, 0.5, compact ? 160 : 200, compact ? 20 : 22, 2, 3);
  const knotMaterial = new THREE.MeshStandardMaterial({
    color: '#266b5d',
    roughness: 0.34,
    metalness: 0.5,
    transparent: true,
    opacity: 0.92,
  });
  knotGroup.add(new THREE.Mesh(knotGeometry, knotMaterial));
  const knotWire = new THREE.Mesh(knotGeometry, new THREE.MeshBasicMaterial({
    color: '#8fe3c7',
    wireframe: true,
    transparent: true,
    opacity: 0.05,
  }));
  knotWire.scale.setScalar(1.012);
  knotGroup.add(knotWire);
  knotGroup.rotation.set(0.55, 0.2, 0);
  group.add(knotGroup);

  // Two small bodies orbit the helix so the hero is visibly alive.
  const orbiter = new THREE.Mesh(
    new THREE.SphereGeometry(0.07, 12, 12),
    new THREE.MeshBasicMaterial({ color: '#ffc17c', transparent: true, opacity: 0.9 }),
  );
  const orbiterSmall = new THREE.Mesh(
    new THREE.SphereGeometry(0.045, 10, 10),
    new THREE.MeshBasicMaterial({ color: '#a5ead2', transparent: true, opacity: 0.75 }),
  );
  group.add(orbiter, orbiterSmall);

  // A faint clock ring orbiting the coil.
  const ringCount = 120;
  const ringPositions = new Float32Array(ringCount * 3);
  for (let i = 0; i < ringCount; i++) {
    const angle = (i / ringCount) * Math.PI * 2;
    const radius = 5.4;
    ringPositions[i * 3] = Math.cos(angle) * radius;
    ringPositions[i * 3 + 1] = Math.sin(angle) * radius * 0.62;
    ringPositions[i * 3 + 2] = Math.sin(angle) * 1.1;
  }
  const ringGeometry = new THREE.BufferGeometry();
  ringGeometry.setAttribute('position', new THREE.BufferAttribute(ringPositions, 3));
  const ring = new THREE.Points(ringGeometry, new THREE.PointsMaterial({
    color: '#7fb9a7',
    size: 0.045,
    map: particleMap,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  }));
  ring.rotation.z = 0.35;
  group.add(ring);

  // Dust so the space around the coil does not feel empty.
  const dustCount = compact ? 90 : 190;
  const dustPositions = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount * 3; i += 3) {
    dustPositions[i] = (Math.random() - 0.5) * 16;
    dustPositions[i + 1] = (Math.random() - 0.5) * 11;
    dustPositions[i + 2] = (Math.random() - 0.5) * 8 - 2;
  }
  const dustGeometry = new THREE.BufferGeometry();
  dustGeometry.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
  group.add(new THREE.Points(dustGeometry, new THREE.PointsMaterial({
    color: '#5e9484',
    size: 0.03,
    map: particleMap,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
  })));

  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  const onPointer = event => {
    if (event.pointerType === 'touch') return;
    pointer.tx = (event.clientX / window.innerWidth - 0.5) * 2;
    pointer.ty = (event.clientY / window.innerHeight - 0.5) * 2;
  };
  const resetPointer = () => { pointer.tx = pointer.ty = 0; };

  let maxScroll = 1;
  let heroHeight = 1;
  let scrollTarget = 0;
  let heroExitTarget = 0;
  let scroll = 0;
  let heroExit = 0;
  const onScroll = () => {
    const top = Math.max(0, window.scrollY);
    scrollTarget = Math.min(1, top / maxScroll);
    heroExitTarget = Math.min(1, top / heroHeight);
  };
  let scale = 1;
  let narrow = compact;
  let reducedResolution = false;

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    narrow = width <= 760;
    // Small, high-density screens benefit from a sharper buffer while keeping fewer shader samples.
    const pixelBudget = reducedResolution ? 800000 : narrow ? 1300000 : lowPower ? 800000 : 2200000;
    const ratioLimit = narrow ? 2 : lowPower ? 1 : 1.4;
    const ratio = Math.min(window.devicePixelRatio || 1, ratioLimit, Math.sqrt(pixelBudget / (width * height)));
    if (renderer.getPixelRatio() !== ratio) renderer.setPixelRatio(ratio);
    if (canvas.width !== Math.floor(width * ratio) || canvas.height !== Math.floor(height * ratio)) {
      renderer.setSize(width, height, false);
    }
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    const slope = Math.tan(camera.fov * Math.PI / 360);
    haloUniforms.uFrustum.value.set(slope * camera.aspect, slope);
    scale = Math.min(1, Math.max(0.36, camera.aspect * 0.94));
    maxScroll = Math.max(1, document.documentElement.scrollHeight - height);
    heroHeight = Math.max(1, hero.offsetHeight);
    onScroll();
  }
  const resizer = new ResizeObserver(resize);
  resizer.observe(backdrop);
  resizer.observe(document.body);
  resize();
  scroll = scrollTarget;
  heroExit = heroExitTarget;

  let raf = 0;
  let running = false;
  let compiled = false;
  let elapsed = 0;
  let slowFrames = 0;
  const clock = new THREE.Clock();
  const context = renderer.getContext();
  const smoothstep = (value, start, end) => THREE.MathUtils.smoothstep(value, start, end);

  function paint() {
    if (!running) return;
    const frameTime = clock.getDelta();
    const delta = Math.min(0.05, frameTime);
    elapsed += delta;
    const ease = 1 - Math.exp(-delta * 5);
    pointer.x += (pointer.tx - pointer.x) * ease;
    pointer.y += (pointer.ty - pointer.y) * ease;
    scroll += (scrollTarget - scroll) * ease;
    heroExit += (heroExitTarget - heroExit) * ease;
    const departure = smoothstep(heroExit, 0, 1);
    const drift = Math.sin(scroll * Math.PI * 2);
    const reading = departure * (1 - 0.52 * smoothstep(scroll, 0.8, 1));
    const contrast = 1 - reading * 0.65;
    const surfaceLight = contrast * (narrow ? 0.72 : 1);
    const particleLight = contrast * (narrow ? 0.44 : 1);

    group.rotation.y = elapsed * 0.14 + pointer.x * 0.35 + scroll * 1.85;
    group.rotation.x = -0.1 + pointer.y * 0.16 + departure * 0.28;
    group.rotation.z = Math.sin(elapsed * 0.18) * 0.05 - drift * 0.29;
    group.position.set((narrow ? 1.4 : 4.1) * drift * departure + (narrow ? 0 : 1.15) * (1 - departure),
      0.4 + 0.9 * departure - 1.35 * scroll, 0);
    group.scale.setScalar(scale * (0.94 - departure * 0.23 + 0.11 * scroll));
    knotGroup.rotation.y = elapsed * 0.09;
    knotGroup.rotation.x = 0.55 + Math.sin(elapsed * 0.12) * 0.18;
    ring.rotation.z = 0.35 + elapsed * 0.05;
    orbiter.position.set(Math.cos(elapsed * 0.5) * 5.4, Math.sin(elapsed * 0.5) * 3.35, Math.sin(elapsed * 0.5) * 1.1);
    orbiterSmall.position.set(Math.cos(-elapsed * 0.32 + 2) * 4.2, Math.sin(-elapsed * 0.32 + 2) * 2.6, Math.cos(elapsed * 0.4) * 1.4);
    camera.position.set(pointer.x * 0.53, -pointer.y * 0.32 + scroll * 0.85, 15 + departure * 1.5 - scroll * 1.6);
    camera.lookAt(0, 0.15 * scroll, 0);
    camera.updateMatrixWorld();
    keyLight.intensity = 3.2 * surfaceLight;
    rimLight.intensity = 2 * surfaceLight;
    coilMaterial.opacity = 0.76 * particleLight;
    knotMaterial.opacity = 0.84 * (0.43 + 0.57 * surfaceLight);
    knotWire.visible = !narrow;
    knotWire.material.opacity = 0.05 * contrast;
    ring.material.opacity = 0.5 * particleLight;
    orbiter.material.opacity = 0.9 * particleLight;
    orbiterSmall.material.opacity = 0.75 * particleLight;

    haloBasis.position.copy(group.position).multiplyScalar(0.7);
    haloBasis.position.z = -1.6;
    haloBasis.rotation.set(0.47 + pointer.y * 0.08, -0.22 + 0.22 * drift, -0.28 + 0.17 * drift + elapsed * 0.028);
    haloBasis.scale.setScalar(narrow ? 0.75 : 1);
    haloBasis.updateMatrixWorld();
    haloUniforms.uHaloFromCamera.value.copy(haloBasis.matrixWorld).invert().multiply(camera.matrixWorld);
    haloUniforms.uTime.value = elapsed;
    haloUniforms.uGlow.value = (narrow ? 0.62 : 1) * (0.88 - reading * 0.32 + 0.06 * Math.sin(elapsed * 0.7));
    renderer.render(scene, camera);
    if (!backdrop.classList.contains('is-live')) backdrop.classList.add('is-live');

    if (!reducedResolution && (narrow || !lowPower) && elapsed > 2) {
      slowFrames = frameTime > 0.024 ? slowFrames + 1 : Math.max(0, slowFrames - 2);
      if (slowFrames >= 40) {
        reducedResolution = true;
        resize();
      }
    }
    raf = requestAnimationFrame(paint);
  }

  function start() {
    if (!compiled || running || document.hidden || reduced.matches || context.isContextLost()) return;
    running = true;
    clock.start();
    raf = requestAnimationFrame(paint);
  }
  function stop() {
    running = false;
    cancelAnimationFrame(raf);
  }

  const onVisibility = () => { if (document.hidden) stop(); else start(); };
  document.addEventListener('visibilitychange', onVisibility);
  const fallback = () => {
    stop();
    backdrop.classList.remove('is-live');
  };
  const onReduced = () => { if (reduced.matches) fallback(); else start(); };
  reduced.addEventListener('change', onReduced);
  canvas.addEventListener('webglcontextlost', fallback);
  canvas.addEventListener('webglcontextrestored', start);
  window.addEventListener('pointermove', onPointer, { passive: true });
  document.documentElement.addEventListener('pointerleave', resetPointer);
  window.addEventListener('scroll', onScroll, { passive: true });
  renderer.compileAsync(scene, camera).then(() => {
    compiled = true;
    start();
  }).catch(fallback);

  return () => {
    fallback();
    resizer.disconnect();
    window.removeEventListener('pointermove', onPointer);
    document.documentElement.removeEventListener('pointerleave', resetPointer);
    window.removeEventListener('scroll', onScroll);
    document.removeEventListener('visibilitychange', onVisibility);
    reduced.removeEventListener('change', onReduced);
    canvas.removeEventListener('webglcontextlost', fallback);
    canvas.removeEventListener('webglcontextrestored', start);
    for (const geometry of [halo.geometry, coilGeometry, knotGeometry, ringGeometry, dustGeometry, orbiter.geometry, orbiterSmall.geometry]) {
      geometry.dispose();
    }
    scene.traverse(object => object.material?.dispose());
    particleMap?.dispose();
    renderer.dispose();
  };
}

/**
 * A short-lived three.js vignette for the loading screen.
 * Signals readiness after the first render and releases resources when aborted.
 */
export function startLoaderArt(canvas, signal, onFirstFrame, onFailure) {
  if (!canvas || reduced.matches || signal.aborted) return false;
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  } catch {
    return false;
  }
  renderer.setClearAlpha(0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
  camera.position.z = 12.5;

  scene.add(new THREE.AmbientLight('#a5ead2', 0.75));
  const key = new THREE.DirectionalLight('#dcfff3', 2.8);
  key.position.set(4, 5, 7);
  const rim = new THREE.DirectionalLight('#ffc17c', 1.35);
  rim.position.set(-5, -2, -4);
  scene.add(key, rim);

  const group = new THREE.Group();
  const knotGeometry = new THREE.TorusKnotGeometry(1.7, 0.35, 192, 24, 2, 3);
  const knot = new THREE.Mesh(knotGeometry, new THREE.MeshStandardMaterial({
    color: '#358f76', roughness: 0.38, metalness: 0.18,
  }));
  group.add(knot);

  const ringCount = 96;
  const ringPositions = new Float32Array(ringCount * 3);
  for (let i = 0; i < ringCount; i++) {
    const angle = (i / ringCount) * Math.PI * 2;
    ringPositions[i * 3] = Math.cos(angle) * 3.5;
    ringPositions[i * 3 + 1] = Math.sin(angle) * 3.5;
    ringPositions[i * 3 + 2] = Math.sin(angle * 2) * 0.5;
  }
  const ringGeometry = new THREE.BufferGeometry();
  ringGeometry.setAttribute('position', new THREE.BufferAttribute(ringPositions, 3));
  const ring = new THREE.Points(ringGeometry, new THREE.PointsMaterial({
    color: '#e2fff5', size: 0.045, transparent: true, opacity: 0.7, depthWrite: false,
    blending: THREE.AdditiveBlending, sizeAttenuation: true,
  }));
  const dustCount = 144;
  const dustPositions = new Float32Array(dustCount * 3);
  for (let i = 0; i < dustCount; i++) {
    const angle = Math.random() * Math.PI * 2;
    const radius = 2.6 + Math.random() * 1.35;
    dustPositions[i * 3] = Math.cos(angle) * radius;
    dustPositions[i * 3 + 1] = Math.sin(angle) * radius;
    dustPositions[i * 3 + 2] = (Math.random() - 0.5) * 2.2;
  }
  const dustGeometry = new THREE.BufferGeometry();
  dustGeometry.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
  const dust = new THREE.Points(dustGeometry, new THREE.PointsMaterial({
    color: '#edfff9', size: 0.034, transparent: true, opacity: 0.52, depthWrite: false,
    blending: THREE.AdditiveBlending, sizeAttenuation: true,
  }));
  group.add(ring, dust);

  const orbiter = new THREE.Mesh(
    new THREE.SphereGeometry(0.06, 12, 12),
    new THREE.MeshBasicMaterial({ color: '#ffc17c', transparent: true, opacity: 0.9 }),
  );
  group.add(orbiter);
  group.position.y = 0.25;
  scene.add(group);

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    // The loading vignette is transient; a lower pixel ratio keeps it cheap.
    const ratioLimit = width <= 760 ? 2 : 1.2;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, ratioLimit, Math.sqrt(1000000 / (width * height))));
    renderer.setSize(width, height, false);
    const aspect = width / height;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    // Fit the whole vignette inside the frame by both width and height.
    const visibleHeight = 2 * Math.tan((camera.fov * Math.PI) / 360) * camera.position.z;
    const visibleWidth = visibleHeight * aspect;
    const artSize = 5.8;
    group.scale.setScalar(Math.min(1, (visibleWidth * 0.72) / artSize, (visibleHeight * 0.68) / artSize));
  }
  const resizer = new ResizeObserver(resize);
  resizer.observe(canvas);
  resize();

  let raf = 0;
  let running = !document.hidden;
  let rendered = false;
  let elapsed = 0;
  const clock = new THREE.Clock();
  const context = renderer.getContext();

  function paint() {
    if (!running) return;
    elapsed += Math.min(0.05, clock.getDelta());
    group.rotation.y = -0.32 + elapsed * 0.3;
    group.rotation.x = 0.62 + Math.sin(elapsed * 0.5) * 0.15;
    knot.rotation.z = elapsed * 0.12;
    ring.rotation.z = elapsed * 0.18;
    dust.rotation.z = -elapsed * 0.08;
    orbiter.position.set(Math.cos(elapsed * 0.8) * 3.5, Math.sin(elapsed * 0.8) * 3.5, 0.5);
    try {
      renderer.render(scene, camera);
      if (context.isContextLost()) {
        fail();
        return;
      }
    } catch {
      fail();
      return;
    }
    if (!rendered && canvas.clientWidth && canvas.clientHeight) {
      rendered = true;
      onFirstFrame();
    }
    raf = requestAnimationFrame(paint);
  }

  const onVisibility = () => {
    if (document.hidden) {
      running = false;
      cancelAnimationFrame(raf);
    } else if (!running) {
      running = true;
      clock.start();
      raf = requestAnimationFrame(paint);
    }
  };
  function stop() {
    running = false;
    cancelAnimationFrame(raf);
    resizer.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    canvas.removeEventListener('webglcontextlost', fail);
    signal.removeEventListener('abort', stop);
    if (signal.reason === 'handoff' && rendered && !context.isContextLost()) {
      // Preserve the last frame for the fade while handing the GPU to the page scene.
      try {
        const snapshot = document.createElement('canvas');
        const surface = snapshot.getContext('2d');
        if (surface) {
          snapshot.className = canvas.className;
          snapshot.width = canvas.width;
          snapshot.height = canvas.height;
          renderer.render(scene, camera);
          surface.drawImage(canvas, 0, 0);
          canvas.replaceWith(snapshot);
        }
      } catch {
        // The background still starts if a snapshot is unavailable.
      }
    }
    for (const object of [knot, ring, dust, orbiter]) {
      object.geometry.dispose();
      object.material.dispose();
    }
    if (!context.isContextLost()) renderer.forceContextLoss();
    renderer.dispose();
  }

  function fail() {
    stop();
    onFailure();
  }

  document.addEventListener('visibilitychange', onVisibility);
  canvas.addEventListener('webglcontextlost', fail);
  signal.addEventListener('abort', stop, { once: true });
  if (running) {
    clock.start();
    raf = requestAnimationFrame(paint);
  }
  return true;
}

/**
 * Replaces the native scrollbar with a small three.js rail.
 * Hidden entirely when reduced motion is requested or WebGL is unavailable.
 */
export function startScrollRail(canvas) {
  if (!canvas || reduced.matches) return () => {};
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  } catch {
    return () => {};
  }
  renderer.setClearAlpha(0);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
  camera.position.z = 10;

  const track = [];
  for (let i = 0; i <= 64; i++) track.push(0, 3 - (i / 64) * 6, 0);
  const trackGeometry = new THREE.BufferGeometry();
  trackGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(track), 3));
  scene.add(new THREE.Points(trackGeometry, new THREE.PointsMaterial({
    color: '#4f7f73', size: 0.016, transparent: true, opacity: 0.6, depthWrite: false,
  })));

  const ticks = [];
  for (let i = 0; i <= 8; i++) ticks.push(-0.05, 3 - i * 0.75, 0, 0.05, 3 - i * 0.75, 0);
  const tickGeometry = new THREE.BufferGeometry();
  tickGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ticks), 3));
  scene.add(new THREE.LineSegments(tickGeometry, new THREE.LineBasicMaterial({
    color: '#668f83', transparent: true, opacity: 0.35,
  })));

  const spine = new THREE.Mesh(
    new THREE.CylinderGeometry(0.003, 0.003, 6, 5),
    new THREE.MeshBasicMaterial({ color: '#3e6f63', transparent: true, opacity: 0.4 }),
  );
  scene.add(spine);

  const thumb = new THREE.Group();
  const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.075, 0), new THREE.MeshBasicMaterial({ color: '#ffc17c' }));
  const halo = new THREE.Mesh(new THREE.TorusGeometry(0.09, 0.005, 6, 28), new THREE.MeshBasicMaterial({
    color: '#a5ead2', transparent: true, opacity: 0.55,
  }));
  thumb.add(gem, halo);
  scene.add(thumb);

  const progress = () => {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    return max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
  };
  let target = progress();
  let shown = target;
  let frame = 0;
  let running = false;

  function paint() {
    running = false;
    const delta = target - shown;
    if (Math.abs(delta) > 0.0004) {
      shown += delta * 0.2;
      thumb.position.y = (0.5 - shown) * 6;
      gem.rotation.y += 0.08;
      gem.rotation.x += 0.04;
      halo.rotation.z += 0.03;
      renderer.render(scene, camera);
      running = true;
      frame = requestAnimationFrame(paint);
    } else {
      shown = target;
      thumb.position.y = (0.5 - shown) * 6;
      renderer.render(scene, camera);
    }
  }

  function kick() {
    target = progress();
    if (!running) {
      running = true;
      frame = requestAnimationFrame(paint);
    }
  }

  function resize() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(rect.width, rect.height, false);
    camera.aspect = rect.width / rect.height;
    camera.updateProjectionMatrix();
    kick();
  }
  const resizer = new ResizeObserver(resize);
  resizer.observe(canvas);
  resize();
  document.documentElement.classList.add('has-rail');

  window.addEventListener('scroll', kick, { passive: true });
  window.addEventListener('resize', resize);

  function drag(event) {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    window.scrollTo({ top: ratio * (document.documentElement.scrollHeight - window.innerHeight), behavior: 'instant' });
    kick();
  }
  canvas.addEventListener('pointerdown', event => {
    canvas.setPointerCapture(event.pointerId);
    drag(event);
  });
  canvas.addEventListener('pointermove', event => {
    if (canvas.hasPointerCapture(event.pointerId)) drag(event);
  });

  return () => {
    cancelAnimationFrame(frame);
    resizer.disconnect();
    window.removeEventListener('scroll', kick);
    window.removeEventListener('resize', resize);
    document.documentElement.classList.remove('has-rail');
    renderer.dispose();
  };
}
