const loader = document.querySelector('#loader');
const root = document.documentElement;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function ready() {
  document.dispatchEvent(new CustomEvent('croncoil:ready'));
}

if (!loader || reduced.matches) {
  root.classList.add('is-ready');
  ready();
} else {
  const canvas = loader.querySelector('#loader-canvas');
  const word = loader.querySelector('.loader-word');
  const percent = loader.querySelector('.loader-percent');
  const bar = loader.querySelector('.loader-bar span');
  const words = [
    'Winding the scheduler',
    'Waking Durable Objects',
    'Opening the SQLite ledger',
    'Checking endpoints',
    'Coiling the next alarm',
    'Staging status pages',
    'Sharpening retries',
  ];
  // Wait at most five seconds for three.js; after that the site opens immediately.
  const readinessTimeout = 5000;
  // The random dwell starts only once the artwork is ready, so the animation is
  // always seen in full instead of racing the download.
  const dwell = 2000 + Math.random() * 3000;
  let index = 0;
  let finished = false;
  let stopArt = () => {};
  let tickFrame = 0;
  let shown = 0;
  let readyTimer;
  let completeTimer;

  root.classList.add('is-loading');

  function tweenPercent(to, ms) {
    const from = shown;
    const began = performance.now();
    cancelAnimationFrame(tickFrame);
    const step = now => {
      const progress = Math.min(1, (now - began) / Math.max(1, ms));
      shown = from + (to - from) * (1 - Math.pow(1 - progress, 3));
      percent.textContent = String(Math.round(shown * 100)).padStart(3, '0') + '%';
      if (progress < 1) tickFrame = requestAnimationFrame(step);
    };
    tickFrame = requestAnimationFrame(step);
  }

  function animateBar(to, ms) {
    bar.style.transitionDuration = Math.round(ms) + 'ms';
    bar.style.transform = 'scaleX(' + to + ')';
  }

  function showWord() {
    word.textContent = words[index % words.length];
    word.classList.remove('swap');
    void word.offsetWidth;
    word.classList.add('swap');
    index++;
  }
  showWord();
  const wordTimer = setInterval(showWord, 720);

  function complete() {
    if (finished) return;
    finished = true;
    clearInterval(wordTimer);
    clearTimeout(readyTimer);
    clearTimeout(completeTimer);
    shown = 1;
    percent.textContent = '100%';
    animateBar(1, 320);
    loader.classList.add('is-done');
    root.classList.add('is-ready');
    ready();
    setTimeout(() => {
      stopArt();
      loader.hidden = true;
      root.classList.remove('is-loading');
    }, 1000);
  }

  // Paint the bar at once, then ease while three.js downloads.
  bar.getBoundingClientRect();
  animateBar(0.9, readinessTimeout);
  tweenPercent(0.9, readinessTimeout);
  readyTimer = setTimeout(complete, readinessTimeout);

  import('./scene.mjs')
    .then(({ startLoaderArt }) => startLoaderArt(canvas))
    .then(stop => {
      if (finished) { stop?.(); return; }
      if (!stop) { complete(); return; }
      stopArt = stop;
      clearTimeout(readyTimer);
      loader.classList.add('art-ready');
      // Complete the bar over the random dwell that begins now.
      animateBar(1, dwell);
      tweenPercent(1, dwell);
      completeTimer = setTimeout(complete, dwell);
    })
    .catch(() => {
      // The readiness timeout opens the site if the artwork never arrives.
    });
}
