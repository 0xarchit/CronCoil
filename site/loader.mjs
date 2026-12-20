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
  // Random 2.00-5.00s so every visit has its own pacing.
  const duration = 2000 + Math.random() * 3000;
  const started = performance.now();
  let index = 0;
  let finished = false;
  let stopArt = () => {};
  let tickFrame = 0;

  root.classList.add('is-loading');

  import('./scene.mjs')
    .then(({ startLoaderArt }) => startLoaderArt(canvas))
    .then(stop => {
      if (finished) stop?.();
      else stopArt = stop || (() => {});
    })
    .catch(() => {});

  function showWord() {
    word.textContent = words[index % words.length];
    word.classList.remove('swap');
    void word.offsetWidth;
    word.classList.add('swap');
    index++;
  }
  showWord();
  const wordTimer = setInterval(showWord, Math.max(560, duration / 6));

  function tick(now) {
    const progress = Math.min(1, (now - started) / duration);
    // Fast start, slow finish so the bar eases into completion.
    const eased = 1 - Math.pow(1 - progress, 3);
    percent.textContent = String(Math.round(eased * 100)).padStart(3, '0') + '%';
    if (progress < 1) tickFrame = requestAnimationFrame(tick);
  }
  tickFrame = requestAnimationFrame(tick);

  bar.getBoundingClientRect();
  bar.style.transitionDuration = Math.round(duration) + 'ms';
  bar.style.transform = 'scaleX(1)';

  setTimeout(() => {
    finished = true;
    clearInterval(wordTimer);
    cancelAnimationFrame(tickFrame);
    percent.textContent = '100%';
    root.classList.add('is-ready');
    loader.classList.add('is-done');
    ready();
    setTimeout(() => {
      stopArt();
      loader.hidden = true;
      root.classList.remove('is-loading');
    }, 1150);
  }, duration);
}
