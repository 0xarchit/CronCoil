const footer = document.querySelector('.footer');
const mark = document.querySelector('.footer-mark');
const svg = document.querySelector('#footer-mark-svg');
const level = document.querySelector('#liquid-level');
const base = mark?.querySelector('.mark-base');
const waves = [...(mark?.querySelectorAll('.liquid-wave') ?? [])];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

if (footer && mark && svg && level && base) {
  let capTop = 0;
  let baseline = 0;
  let frame = 0;

  // Seamless wave tiles: the period (200) divides the drift distance (400).
  function wavePath(amplitude, thickness) {
    const period = 200;
    let d = 'M -1200 0';
    for (let x = -1200; x < 5200; x += period) {
      d += ` q ${period / 4} ${-amplitude} ${period / 2} 0 t ${period / 2} 0`;
    }
    return d + ` L 5200 ${thickness} L -1200 ${thickness} Z`;
  }
  if (waves[0]) waves[0].setAttribute('d', wavePath(14, 34));
  if (waves[1]) waves[1].setAttribute('d', wavePath(8, 10));

  function measure() {
    // No viewBox: user units equal CSS pixels. The baseline sits at the SVG bottom.
    const height = svg.clientHeight;
    const fontSize = parseFloat(getComputedStyle(svg).fontSize) || 0;
    baseline = height;
    capTop = Math.max(0, height - fontSize * 0.72);
    render();
  }

  function render() {
    frame = 0;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const start = Math.max(0, footer.offsetTop - window.innerHeight);
    const progress = max > start ? Math.min(1, Math.max(0, (window.scrollY - start) / (max - start))) : 1;
    // Stop at 90% fill; the remaining 10% is headroom consumed by the bottom stretch.
    const fillable = (baseline - capTop) * 0.9;
    const surface = baseline + 16 - progress * (fillable + 16);
    level.setAttribute('transform', `translate(0 ${surface.toFixed(1)})`);
    if (target > 1 && window.scrollY < max - 1) {
      target = 1;
      if (!stretchFrame) stretchFrame = requestAnimationFrame(stretchStep);
    }
  }

  const onScroll = () => {
    if (!frame) frame = requestAnimationFrame(render);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', measure);

  // Elastic stretch only from extra scroll input at the very bottom.
  let stretch = 1;
  let target = 1;
  let stretchFrame = 0;
  let releaseTimer = 0;

  function stretchStep() {
    stretchFrame = 0;
    stretch += (target - stretch) * 0.2;
    if (Math.abs(target - stretch) < 0.0005) {
      stretch = target;
      svg.style.setProperty('--stretch', stretch.toFixed(4));
      return;
    }
    svg.style.setProperty('--stretch', stretch.toFixed(4));
    stretchFrame = requestAnimationFrame(stretchStep);
  }

  function push(amount) {
    if (reduced.matches) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    if (window.scrollY < max - 1) return;
    target = Math.min(1.1, target + amount);
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      target = 1;
      if (!stretchFrame) stretchFrame = requestAnimationFrame(stretchStep);
    }, 130);
    if (!stretchFrame) stretchFrame = requestAnimationFrame(stretchStep);
  }

  window.addEventListener('wheel', event => {
    if (event.deltaY > 0) push(Math.min(0.02, event.deltaY * 0.0006));
  }, { passive: true });

  let touchY = null;
  window.addEventListener('touchstart', event => {
    touchY = event.touches[0]?.clientY ?? null;
  }, { passive: true });
  window.addEventListener('touchmove', event => {
    if (touchY === null) return;
    const y = event.touches[0]?.clientY ?? touchY;
    if (touchY - y > 0) push(Math.min(0.02, (touchY - y) * 0.0015));
    touchY = y;
  }, { passive: true });
  window.addEventListener('touchend', () => { touchY = null; }, { passive: true });

  if ('IntersectionObserver' in window) {
    const view = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      mark.classList.add('is-visible');
      view.disconnect();
    }, { threshold: 0.2 });
    view.observe(mark);
  } else mark.classList.add('is-visible');

  measure();
  requestAnimationFrame(measure);
}
