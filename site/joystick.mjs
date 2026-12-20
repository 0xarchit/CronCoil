const nav = document.querySelector('#joystick-nav');

if (nav) {
  const stick = nav.querySelector('#joystick-stick');
  const knob = nav.querySelector('.stick-knob');
  const overlay = document.querySelector('#nav-overlay');
  const field = nav.querySelector('#joystick-field');
  const optionsWrap = nav.querySelector('#joystick-options');
  const options = [...nav.querySelectorAll('[data-option]')];
  const popups = {
    github: document.querySelector('#github-popup'),
    quickstart: document.querySelector('#quickstart-popup'),
  };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const fine = matchMedia('(hover: hover) and (pointer: fine)');

  const state = {
    expanded: false,
    holding: false,
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    moved: false,
    mouseDown: false,
    touchPointer: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    tx: 0,
    ty: 0,
    target: null,
    longPress: 0,
    springFrame: 0,
    collapseTimer: 0,
    suppressClickUntil: 0,
  };

  const items = options.map((element, index) => ({
    element,
    index,
    angle: Number(element.dataset.angle) || 0,
    action: element.dataset.action || null,
    x: 0,
    y: 0,
  }));

  const radius = () => Math.min(Math.max(window.innerWidth * 0.36, 96), window.innerHeight * 0.3, 170);

  function layout() {
    const r = radius();
    for (const item of items) {
      const radians = (item.angle * Math.PI) / 180;
      item.x = Math.cos(radians) * r;
      item.y = -Math.sin(radians) * r;
      item.element.style.setProperty('--ox', item.x.toFixed(1) + 'px');
      item.element.style.setProperty('--oy', item.y.toFixed(1) + 'px');
      item.element.style.setProperty('--in-delay', Math.round(item.index * 26) + 'ms');
      item.element.style.setProperty('--out-delay', Math.round((items.length - item.index) * 14) + 'ms');
    }
  }

  function updateProximity() {
    const r = radius();
    for (const item of items) {
      const distance = Math.hypot(item.x - state.x, item.y - state.y);
      const value = state.expanded ? Math.max(0, Math.min(1, 1 - distance / (r * 0.95))) : 0;
      item.element.style.setProperty('--p', (item === state.target ? Math.max(value, 0.85) : value).toFixed(3));
    }
  }

  function renderKnob() {
    knob.style.transform = `translate3d(${state.x.toFixed(2)}px, ${state.y.toFixed(2)}px, 0)`;
  }

  function springTo(x, y) {
    state.tx = x;
    state.ty = y;
    if (!state.springFrame) state.springFrame = requestAnimationFrame(stepSpring);
  }

  function stepSpring() {
    state.springFrame = 0;
    const stiffness = state.dragging ? 0.34 : 0.16;
    const damping = state.dragging ? 0.62 : 0.78;
    state.vx = (state.vx + (state.tx - state.x) * stiffness) * damping;
    state.vy = (state.vy + (state.ty - state.y) * stiffness) * damping;
    state.x += state.vx;
    state.y += state.vy;
    if (reduced.matches) {
      state.x = state.tx;
      state.y = state.ty;
      state.vx = 0;
      state.vy = 0;
    }
    renderKnob();
    updateProximity();
    const settled = Math.abs(state.x - state.tx) < 0.25 && Math.abs(state.y - state.ty) < 0.25 &&
      Math.abs(state.vx) < 0.25 && Math.abs(state.vy) < 0.25;
    if (!settled && !reduced.matches) state.springFrame = requestAnimationFrame(stepSpring);
    else {
      state.x = state.tx;
      state.y = state.ty;
      state.vx = 0;
      state.vy = 0;
      renderKnob();
    }
  }

  function setTarget(target, pull = 0) {
    const changed = state.target !== target;
    state.target = target;
    if (target) target.element.style.setProperty('--magnet', pull.toFixed(3));
    if (!changed) return;
    for (const item of items) {
      const active = item === target;
      item.element.classList.toggle('is-active', active);
      item.element.classList.toggle('is-extreme', active && Boolean(target.action));
      if (!active) item.element.style.setProperty('--magnet', '0');
    }
    nav.classList.toggle('has-target', Boolean(target));
    nav.classList.toggle('is-extreme', Boolean(target?.action));
    updateProximity();
    if (target && 'vibrate' in navigator) navigator.vibrate(8);
  }

  function magnetFor(x, y) {
    const r = radius();
    if (Math.hypot(x, y) < r * 0.2) return { item: null, pull: 0 };
    if (y > r * 0.3) return { item: null, pull: 0 };
    let nearest = null;
    let nearestDistance = Infinity;
    for (const item of items) {
      const distance = Math.hypot(item.x - x, item.y - y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearest = item;
      }
    }
    if (!nearest) return { item: null, pull: 0 };
    // A generous reach means near misses still snap; actions keep a tighter zone.
    const reach = r * (nearest.action ? 0.36 : 0.52);
    const pull = Math.max(0, Math.min(1, 1 - nearestDistance / reach));
    return { item: pull > 0.12 ? nearest : null, pull };
  }

  function expand() {
    if (state.expanded) return;
    state.expanded = true;
    nav.classList.add('is-expanded');
    overlay.classList.add('is-open');
    stick.setAttribute('aria-expanded', 'true');
    optionsWrap.inert = false;
    updateProximity();
  }

  function collapse() {
    if (!state.expanded) return;
    state.expanded = false;
    nav.classList.remove('is-expanded', 'is-holding', 'has-target', 'is-extreme');
    overlay.classList.remove('is-open');
    stick.setAttribute('aria-expanded', 'false');
    optionsWrap.inert = true;
    setTarget(null);
    springTo(0, 0);
  }

  function toggle() {
    if (state.expanded) collapse();
    else expand();
  }

  function beginDrag() {
    if (state.dragging) return;
    state.dragging = true;
    nav.classList.add('is-holding');
    expand();
  }

  function hoverIn(event) {
    if (!fine.matches || event.pointerType !== 'mouse') return;
    clearTimeout(state.collapseTimer);
    expand();
  }

  function hoverOut(event) {
    if (!fine.matches || event.pointerType !== 'mouse') return;
    clearTimeout(state.collapseTimer);
    state.collapseTimer = setTimeout(() => {
      if (state.dragging || nav.matches(':hover')) return;
      collapse();
    }, 260);
  }

  stick.addEventListener('pointerdown', event => {
    if (state.pointerId !== null) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    state.pointerId = event.pointerId;
    state.moved = false;
    state.mouseDown = event.pointerType === 'mouse';
    state.touchPointer = event.pointerType !== 'mouse';
    state.startX = event.clientX;
    state.startY = event.clientY;
    stick.setPointerCapture(event.pointerId);
    if (event.pointerType === 'mouse') {
      // Hover already revealed the dock; dragging starts once the pointer moves.
      state.holding = true;
    } else {
      state.holding = true;
      nav.classList.add('is-holding');
      clearTimeout(state.longPress);
      state.longPress = setTimeout(() => {
        if (state.moved) return;
        expand();
        beginDrag();
      }, 260);
    }
  });

  stick.addEventListener('pointermove', event => {
    if (event.pointerId !== state.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.moved && Math.hypot(dx, dy) > 7) state.moved = true;
    if (!state.dragging) {
      if (state.moved && event.pointerType === 'mouse') beginDrag();
      else if (state.moved) {
        clearTimeout(state.longPress);
        nav.classList.remove('is-holding');
      }
      return;
    }
    event.preventDefault();
    const r = radius();
    let x = event.clientX - state.startX;
    let y = event.clientY - state.startY;
    const length = Math.hypot(x, y);
    if (length > r) {
      x = (x / length) * r;
      y = (y / length) * r;
    }
    const { item, pull } = magnetFor(x, y);
    setTarget(item, pull);
    if (item) {
      const strength = Math.min(0.9, pull * (item.action ? 0.85 : 0.72));
      x += (item.x - x) * strength;
      y += (item.y - y) * strength;
    }
    springTo(x, y);
  });

  function finishPointer(event) {
    if (event.pointerId !== state.pointerId) return;
    clearTimeout(state.longPress);
    state.pointerId = null;
    state.holding = false;
    nav.classList.remove('is-holding');
    if (state.dragging) {
      state.suppressClickUntil = performance.now() + 400;
      state.mouseDown = false;
      const target = state.target;
      state.dragging = false;
      setTarget(null);
      springTo(0, 0);
      if (target) activate(target);
      else if (state.touchPointer) setTimeout(collapse, 140);
    } else {
      setTimeout(() => { state.mouseDown = false; }, 400);
    }
  }

  stick.addEventListener('pointerup', finishPointer);
  stick.addEventListener('pointercancel', event => {
    if (event.pointerId !== state.pointerId) return;
    clearTimeout(state.longPress);
    state.pointerId = null;
    state.dragging = false;
    state.holding = false;
    nav.classList.remove('is-holding');
    setTarget(null);
    springTo(0, 0);
    if (state.touchPointer) collapse();
  });

  stick.addEventListener('click', () => {
    if (performance.now() < state.suppressClickUntil) return;
    if (state.mouseDown) {
      state.mouseDown = false;
      return;
    }
    toggle();
  });

  function activate(item) {
    const element = item.element;
    if (item.action === 'github') openPopup('github', element);
    else if (item.action === 'quickstart') openPopup('quickstart', element);
    else {
      element.click();
      const target = element.getAttribute('href')?.startsWith('#') ? document.querySelector(element.getAttribute('href')) : null;
      if (target) {
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
    }
    collapse();
  }

  for (const item of items) {
    item.element.addEventListener('click', event => {
      if (item.action) {
        event.preventDefault();
        openPopup(item.action, item.element);
      }
      collapse();
    });
    item.element.addEventListener('pointerenter', event => {
      hoverIn(event);
      if (!fine.matches || state.dragging) return;
      setTarget(item);
      springTo(item.x * 0.42, item.y * 0.42);
    });
    item.element.addEventListener('pointerleave', event => {
      hoverOut(event);
      if (!fine.matches || state.dragging) return;
      setTarget(null);
      springTo(0, 0);
    });
    item.element.addEventListener('focus', () => {
      if (!state.expanded) return;
      setTarget(item);
      springTo(item.x * 0.42, item.y * 0.42);
    });
    item.element.addEventListener('blur', () => {
      if (state.dragging) return;
      setTarget(null);
      springTo(0, 0);
    });
  }

  for (const element of [stick, field]) {
    element.addEventListener('pointerenter', hoverIn);
    element.addEventListener('pointerleave', hoverOut);
  }

  overlay.addEventListener('click', collapse);

  nav.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.expanded) {
      event.preventDefault();
      collapse();
      stick.focus();
      return;
    }
    if (!state.expanded) return;
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (!forward && !backward) return;
    event.preventDefault();
    const current = items.findIndex(item => item.element === document.activeElement);
    const direction = forward ? 1 : -1;
    const next = current === -1
      ? (forward ? 0 : items.length - 1)
      : (current + direction + items.length) % items.length;
    items[next].element.focus();
  });

  function openPopup(kind, trigger) {
    const dialog = popups[kind];
    if (!dialog || dialog.open) return;
    dialog.showModal();
    const panel = dialog.getBoundingClientRect();
    const origin = trigger.getBoundingClientRect();
    const x = ((origin.left + origin.width / 2 - panel.left) / panel.width) * 100;
    const y = ((origin.top + origin.height / 2 - panel.top) / panel.height) * 100;
    dialog.style.setProperty('--origin-x', Math.max(0, Math.min(100, x)).toFixed(1) + '%');
    dialog.style.setProperty('--origin-y', Math.max(0, Math.min(100, y)).toFixed(1) + '%');
    dialog.classList.add('is-in');
    dialog.querySelector('.popup-close')?.focus();
  }

  function closePopup(dialog) {
    if (!dialog?.open) return;
    dialog.classList.remove('is-in');
    dialog.classList.add('is-closing');
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      dialog.classList.remove('is-closing');
      if (dialog.open) dialog.close();
    };
    if (reduced.matches) done();
    else {
      dialog.addEventListener('animationend', done, { once: true });
      setTimeout(done, 260);
    }
  }

  for (const dialog of Object.values(popups)) {
    if (!dialog) continue;
    dialog.addEventListener('click', event => {
      if (event.target === dialog) closePopup(dialog);
    });
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closePopup(dialog);
    });
    dialog.addEventListener('close', () => stick.focus({ preventScroll: true }));
    dialog.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => closePopup(dialog)));
    dialog.querySelectorAll('[data-close-link]').forEach(link => link.addEventListener('click', () => closePopup(dialog)));
  }

  layout();
  optionsWrap.inert = true;
  renderKnob();
  updateProximity();
  window.addEventListener('resize', layout);
  reduced.addEventListener('change', () => {
    if (reduced.matches) springTo(0, 0);
  });
}
