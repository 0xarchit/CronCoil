const loader = document.querySelector('#loader');
const root = document.documentElement;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function revealPage() {
  root.classList.add('is-ready');
  document.dispatchEvent(new CustomEvent('croncoil:ready'));
}

if (!loader || reduced.matches) {
  revealPage();
} else {
  const canvas = loader.querySelector('#loader-canvas');
  const stroke = loader.querySelector('.loader-stroke');
  const path = stroke.querySelector('path');
  const gradient = stroke.querySelector('linearGradient');
  const intro = loader.querySelector('.loader-intro');
  const copy = loader.querySelector('.loader-copy');
  const word = loader.querySelector('.loader-word');
  const percent = loader.querySelector('.loader-percent');
  const track = loader.querySelector('.loader-bar');
  const words = [
    'Winding the scheduler',
    'Waking Durable Objects',
    'Opening the SQLite ledger',
    'Checking endpoints',
    'Coiling the next alarm',
    'Staging status pages',
    'Sharpening retries',
  ];
  const readinessTimeout = 5000;
  const morphDuration = 850;
  const artwork = new AbortController();
  const smooth = value => {
    const t = Math.max(0, Math.min(1, value));
    return t * t * (3 - 2 * t);
  };
  let phase = 'spiral';
  let documentLoaded = document.readyState === 'complete';
  let dwellFinished = false;
  let finished = false;
  let shown = 0;
  let frame = 0;
  let morphStart = 0;
  let spiral;
  let layout;
  let progress = { from: 0, to: 0.9, start: performance.now(), duration: readinessTimeout };

  root.classList.add('is-loading');

  function measure() {
    const bar = track.getBoundingClientRect();
    const bounds = loader.getBoundingClientRect();
    layout = {
      centerX: bounds.width / 2,
      centerY: bounds.height / 2,
      left: bar.left - bounds.left,
      y: bar.top - bounds.top + bar.height / 2,
      width: bar.width,
      labelOffset: copy.offsetTop - intro.offsetTop,
    };
    gradient.setAttribute('x1', layout.left);
    gradient.setAttribute('x2', layout.left + layout.width);
  }

  function drawMorph(t) {
    const descent = smooth(t / 0.86);
    const straightening = smooth((t - 0.18) / 0.82);
    const stretch = smooth((t - 0.24) / 0.76);
    const width = layout.width * shown;
    const x = layout.centerX + (layout.left + width / 2 - layout.centerX) * descent;
    const y = layout.centerY + (layout.y - layout.centerY) * descent;
    const curl = (1 - 0.42 * descent) * (1 - straightening);
    path.setAttribute('d', spiral.map(([dx, dy], i) =>
      (i === 0 ? 'M' : 'L') + (x + dx * curl + (i / (spiral.length - 1) - 0.5) * width * stretch) +
      ' ' + (y + dy * curl),
    ).join(' '));
    path.style.strokeWidth = String(2.5 - 1.5 * straightening);
    intro.style.transform = 'translateY(' + layout.labelOffset * descent + 'px) scale(' + (1 - 0.22 * descent) + ')';
    intro.style.opacity = 1 - smooth((t - 0.25) / 0.38);
    copy.style.opacity = smooth((t - 0.43) / 0.38);
  }

  function drawProgress(now) {
    if (phase === 'morph') {
      const t = Math.max(0, Math.min(1, (now - morphStart) / morphDuration));
      drawMorph(t);
      if (t === 1) phase = 'bar';
    }
    if (phase === 'bar') {
      path.setAttribute('d', 'M' + layout.left + ' ' + layout.y + ' h' + layout.width * shown);
    }
  }

  function paint(now) {
    frame = 0;
    const elapsed = Math.max(0, Math.min(1, (now - progress.start) / progress.duration));
    shown = progress.from + (progress.to - progress.from) * (1 - (1 - elapsed) ** 3);
    const label = String(Math.round(shown * 100)).padStart(3, '0') + '%';
    if (percent.textContent !== label) percent.textContent = label;
    drawProgress(now);
    if (phase === 'morph' || elapsed < 1) requestFrame();
  }

  function requestFrame() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function advance(to, duration) {
    progress = { from: shown, to, start: performance.now(), duration };
    requestFrame();
  }

  const resize = new ResizeObserver(() => {
    if (phase === 'spiral') return;
    measure();
    drawProgress(performance.now());
  });
  resize.observe(loader);
  resize.observe(copy);

  let index = 0;
  function showWord() {
    word.textContent = words[index % words.length];
    word.classList.remove('swap');
    void word.offsetWidth;
    word.classList.add('swap');
    index++;
  }
  showWord();
  const wordTimer = setInterval(showWord, 720);
  const deadline = setTimeout(() => {
    if (phase === 'spiral') complete();
    else pageLoaded();
  }, readinessTimeout);

  let dwellTimer;
  let exitTimer;
  function hide() {
    clearTimeout(exitTimer);
    cancelAnimationFrame(frame);
    // Finalize even if the fade timer fires before the browser paints another frame.
    percent.textContent = '100%';
    resize.disconnect();
    artwork.abort();
    reduced.removeEventListener('change', motionChanged);
    loader.hidden = true;
    root.classList.remove('is-loading');
  }

  function complete() {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    clearTimeout(dwellTimer);
    clearInterval(wordTimer);
    window.removeEventListener('load', pageLoaded);
    artwork.abort(phase !== 'spiral' && !reduced.matches ? 'handoff' : undefined);
    advance(1, 320);
    loader.classList.add('is-done');
    revealPage();
    if (reduced.matches) hide();
    else exitTimer = setTimeout(hide, phase === 'spiral' ? 280 : 1050);
  }

  function motionChanged() {
    if (!reduced.matches) return;
    if (finished) hide();
    else complete();
  }

  function pageLoaded() {
    documentLoaded = true;
    if (dwellFinished) complete();
  }

  function firstFrame() {
    if (finished) return;
    const angle = new DOMMatrixReadOnly(getComputedStyle(stroke).transform);
    const length = path.getTotalLength();
    // Sample the actual SVG, including its current rotation, so the morph
    // starts from the shape and orientation the visitor was already seeing.
    spiral = Array.from({ length: 65 }, (_, i) => {
      const { x, y } = path.getPointAtLength(length * i / 64);
      const point = angle.transformPoint({ x: x - 32, y: y - 32 });
      return [point.x, point.y];
    });
    phase = 'morph';
    morphStart = performance.now();
    measure();
    drawMorph(0);
    stroke.removeAttribute('viewBox');
    loader.classList.add('art-ready');
    const dwell = 2000 + Math.random() * 3000;
    advance(0.99, dwell);
    dwellTimer = setTimeout(() => {
      dwellFinished = true;
      if (documentLoaded) complete();
    }, dwell);
  }

  reduced.addEventListener('change', motionChanged);
  window.addEventListener('load', pageLoaded, { once: true });
  requestFrame();
  import('./scene.mjs')
    .then(({ startLoaderArt }) => startLoaderArt(canvas, artwork.signal, firstFrame, complete))
    .then(started => { if (!started) complete(); })
    .catch(complete);
}
