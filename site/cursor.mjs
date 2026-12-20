const cursor = document.querySelector('#cursor');

if (cursor) {
  const dot = cursor.querySelector('.cursor-dot');
  const ring = cursor.querySelector('.cursor-ring');
  const label = cursor.querySelector('.cursor-label');
  const fine = matchMedia('(hover: hover) and (pointer: fine)');
  const narrow = matchMedia('(max-width: 760px)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const enabled = () => fine.matches && !narrow.matches;

  if (fine.matches) {
    cursor.classList.add('is-hidden');

    let targetX = -100;
    let targetY = -100;
    let ringX = -100;
    let ringY = -100;
    let frame = 0;

    const render = () => {
      dot.style.transform = `translate3d(${targetX}px, ${targetY}px, 0)`;
      ring.style.transform = `translate3d(${ringX}px, ${ringY}px, 0)`;
      label.style.transform = `translate3d(${ringX}px, ${ringY}px, 0)`;
    };

    const step = () => {
      frame = 0;
      const ease = reduced.matches ? 1 : 0.22;
      ringX += (targetX - ringX) * ease;
      ringY += (targetY - ringY) * ease;
      render();
      if (Math.hypot(targetX - ringX, targetY - ringY) > 0.2) frame = requestAnimationFrame(step);
      else {
        ringX = targetX;
        ringY = targetY;
        render();
      }
    };

    const kick = () => {
      if (!frame) frame = requestAnimationFrame(step);
    };

    window.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse' || !enabled()) return;
      if (!document.documentElement.classList.contains('has-cursor')) document.documentElement.classList.add('has-cursor');
      targetX = event.clientX;
      targetY = event.clientY;
      cursor.classList.remove('is-hidden');
      kick();
    }, { passive: true });

    document.addEventListener('pointerover', event => {
      if (event.pointerType !== 'mouse') return;
      const element = event.target instanceof Element
        ? event.target.closest('a, button, summary, [data-cursor]')
        : null;
      cursor.dataset.state = element ? element.dataset.cursor || 'hover' : '';
    }, true);

    document.addEventListener('pointerdown', event => {
      if (event.pointerType !== 'mouse') return;
      cursor.classList.add('is-down');
      if (cursor.dataset.state === 'grab') cursor.dataset.state = 'grabbing';
    });
    document.addEventListener('pointerup', () => {
      cursor.classList.remove('is-down');
      if (cursor.dataset.state === 'grabbing') cursor.dataset.state = 'grab';
    });

    document.addEventListener('pointerleave', () => cursor.classList.add('is-hidden'));
    document.addEventListener('pointerenter', () => cursor.classList.remove('is-hidden'));
    reduced.addEventListener('change', kick);

    const sync = () => {
      if (enabled()) return;
      document.documentElement.classList.remove('has-cursor');
      cursor.classList.add('is-hidden');
    };
    fine.addEventListener('change', sync);
    narrow.addEventListener('change', sync);
  }
}
