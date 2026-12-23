const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const masthead = document.querySelector('.masthead');
const progressBar = document.querySelector('#scroll-progress-bar');
const rail = document.querySelector('#scroll-rail');
const diagrams = document.querySelectorAll('[data-loop]');
const chapters = [...document.querySelectorAll('.chapters li')];
const stations = [...document.querySelectorAll('.trace-station')];
const panel = document.querySelector('.trace-panel');
const route = document.querySelector('#run-route');
const trail = document.querySelector('#run-trail');
const job = document.querySelector('#run-job');
const caption = document.querySelector('#trace-caption');
const visible = new Set();
const distance = route ? route.getTotalLength() : 0;
let frame = 0;
let stage = -1;

function draw() {
  frame = 0;
  if (document.hidden || !panel || !route || !job || !trail) return;
  const guide = window.innerHeight / 2;
  const centers = chapters.map(chapter => {
    const rect = chapter.getBoundingClientRect();
    return rect.top + rect.height / 2;
  });
  const section = Math.max(0, centers.findLastIndex(center => center <= guide));
  const fraction = section === centers.length - 1 ? 0 :
    Math.max(0, (guide - centers[section]) / (centers[section + 1] - centers[section]));
  const position = section + fraction;
  const next = Math.round(position);
  const progress = (reduced.matches ? next : position) / (centers.length - 1);
  const point = route.getPointAtLength(progress * distance);
  job.setAttribute('transform', `translate(${point.x} ${point.y})`);
  trail.setAttribute('stroke-dashoffset', String(1 - progress));
  if (stage !== next) {
    stage = next;
    chapters.forEach((chapter, index) => {
      const current = index === stage;
      chapter.classList.toggle('current', current);
      if (current) chapter.setAttribute('aria-current', 'step');
      else chapter.removeAttribute('aria-current');
    });
    stations.forEach((station, index) => station.classList.toggle('active', index === stage));
    panel.dataset.stage = String(stage);
    caption.textContent = `0${stage + 1} / ${chapters[stage].querySelector('h3').textContent}`;
  }
}

function requestDraw() {
  if (!frame && panel && !document.hidden) frame = requestAnimationFrame(draw);
}

function sync() {
  const enabled = !reduced.matches && !document.hidden;
  document.documentElement.classList.toggle('motion-enabled', enabled);
  for (const diagram of diagrams) diagram.classList.toggle('is-running', enabled && visible.has(diagram));
  requestDraw();
}

if ('IntersectionObserver' in window) {
  const visibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    sync();
  });
  for (const diagram of diagrams) visibility.observe(diagram);
  const reveal = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      if (!reduced.matches) entry.target.classList.add('entered');
      reveal.unobserve(entry.target);
    }
  }, { threshold: 0.12, rootMargin: '0px 0px -8% 0px' });
  for (const target of document.querySelectorAll('[data-reveal]')) {
    const siblings = [...(target.parentElement?.children ?? [])].filter(element => element.hasAttribute('data-reveal'));
    target.style.setProperty('--i', String(Math.max(0, siblings.indexOf(target))));
    reveal.observe(target);
  }
  document.addEventListener('animationend', event => {
    if (event.animationName === 'rise-in') event.target.classList.remove('entered');
  });
  window.addEventListener('scroll', requestDraw, { passive: true });
  window.addEventListener('resize', requestDraw);
  reduced.addEventListener('change', sync);
  document.addEventListener('visibilitychange', sync);
  sync();
}

/* ── Header progress + section spy ─────────────────── */
const navLinks = [...document.querySelectorAll('[data-nav]')];
const navTargets = navLinks.map(link => document.querySelector(link.getAttribute('href')));

function updateSpy() {
  const guide = window.innerHeight * 0.38;
  let active = -1;
  navTargets.forEach((section, index) => {
    if (section && section.getBoundingClientRect().top <= guide) active = index;
  });
  navLinks.forEach((link, index) => {
    if (index === active) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  });
}

let scrollFrame = 0;
function onScroll() {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    if (progressBar) progressBar.style.transform = `scaleX(${ratio})`;
    rail?.style.setProperty('--rail-position', `${3 + ratio * 94}%`);
    masthead?.classList.toggle('is-scrolled', window.scrollY > 8);
    updateSpy();
  });
}
window.addEventListener('scroll', onScroll, { passive: true });
window.addEventListener('resize', onScroll);
onScroll();

/* ── Smooth anchor travel ──────────────────────────── */
const easeOut = t => 1 - Math.pow(1 - t, 3);
for (const link of document.querySelectorAll('a[href^="#"]')) {
  link.addEventListener('click', event => {
    if (link.classList.contains('skip')) return;
    const id = link.getAttribute('href');
    if (!id || id === '#') return;
    const target = document.querySelector(id);
    if (!target) return;
    event.preventDefault();
    history.replaceState(null, '', id);
    const raw = id === '#top' ? 0 : target.getBoundingClientRect().top + window.scrollY - 12;
    const top = Math.max(0, Math.min(document.documentElement.scrollHeight - window.innerHeight, raw));
    if (reduced.matches) {
      window.scrollTo({ top, behavior: 'instant' });
      return;
    }
    const start = window.scrollY;
    const delta = top - start;
    if (Math.abs(delta) < 4) return;
    const duration = Math.min(950, 300 + Math.abs(delta) * 0.3);
    let began;
    const step = now => {
      began ??= now;
      const progress = Math.min(1, (now - began) / duration);
      window.scrollTo({ top: start + delta * easeOut(progress), behavior: 'instant' });
      if (progress < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/* ── Pointer-driven micro-interactions ────────────── */
const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
const tilt = document.querySelector('[data-tilt]');
if (tilt && finePointer && !reduced.matches) {
  tilt.addEventListener('pointermove', event => {
    const rect = tilt.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width - 0.5;
    const y = (event.clientY - rect.top) / rect.height - 0.5;
    tilt.style.setProperty('--ry', `${(x * 4).toFixed(2)}deg`);
    tilt.style.setProperty('--rx', `${(-y * 4).toFixed(2)}deg`);
  });
  tilt.addEventListener('pointerleave', () => {
    tilt.style.setProperty('--ry', '0deg');
    tilt.style.setProperty('--rx', '0deg');
  });
}

for (const card of document.querySelectorAll('[data-spotlight]')) {
  card.addEventListener('pointermove', event => {
    const rect = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${event.clientX - rect.left}px`);
    card.style.setProperty('--my', `${event.clientY - rect.top}px`);
  });
}

/* ── Live UTC clock ───────────────────────────────── */
const clock = document.querySelector('#utc-clock');
if (clock) {
  const tick = () => {
    clock.textContent = new Date().toISOString().slice(11, 19) + ' UTC';
    clock.hidden = false;
  };
  tick();
  setInterval(tick, 1000);
}

/* ── Scroll rail and persistent WebGL background ──── */
if (rail) {
  const updateRail = () => {
    document.documentElement.classList.toggle('has-rail', !reduced.matches);
    onScroll();
  };
  document.addEventListener('croncoil:ready', () => {
    updateRail();
    reduced.addEventListener('change', updateRail);
  }, { once: true });

  const drag = event => {
    const bounds = rail.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, ((event.clientY - bounds.top) / bounds.height - 0.03) / 0.94));
    window.scrollTo({ top: ratio * (document.documentElement.scrollHeight - window.innerHeight), behavior: 'instant' });
  };
  rail.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    rail.setPointerCapture(event.pointerId);
    drag(event);
  });
  rail.addEventListener('pointermove', event => {
    if (rail.hasPointerCapture(event.pointerId)) drag(event);
  });
}

const canvas = document.querySelector('#coil-canvas');
const hero = document.querySelector('.hero');
document.addEventListener('croncoil:ready', () => {
  if (reduced.matches || !canvas || !hero) return;
  import('./scene.mjs').then(({ startCoil }) => startCoil(canvas, hero)).catch(() => {});
}, { once: true });
