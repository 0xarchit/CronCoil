const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const narrow = matchMedia('(max-width: 760px)')
const diagrams = document.querySelectorAll('[data-loop]')
const chapters = [...document.querySelectorAll('.chapters li')]
const stations = [...document.querySelectorAll('.trace-station')]
const panel = document.querySelector('.trace-panel')
const route = document.querySelector('#run-route')
const trail = document.querySelector('#run-trail')
const job = document.querySelector('#run-job')
const caption = document.querySelector('#trace-caption')
const visible = new Set()
const distance = route.getTotalLength()
let frame = 0
let stage = -1

function draw() {
  frame = 0
  if (document.hidden) return
  const guide = window.innerHeight / 2
  const centers = chapters.map(chapter => {
    const rect = chapter.getBoundingClientRect()
    return rect.top + rect.height / 2
  })
  const section = Math.max(0, centers.findLastIndex(center => center <= guide))
  const fraction = section === centers.length - 1 ? 0 :
    Math.max(0, (guide - centers[section]) / (centers[section + 1] - centers[section]))
  const position = section + fraction
  const next = Math.round(position)
  const progress = (reduced.matches ? next : position) / (centers.length - 1)
  const point = route.getPointAtLength(progress * distance)
  job.setAttribute('transform', `translate(${point.x} ${point.y})`)
  trail.setAttribute('stroke-dashoffset', String(1 - progress))
  if (stage !== next) {
    stage = next
    chapters.forEach((chapter, index) => chapter.classList.toggle('current', index === stage))
    stations.forEach((station, index) => station.classList.toggle('active', index === stage))
    panel.dataset.stage = String(stage)
    caption.textContent = `0${stage + 1} / ${chapters[stage].querySelector('h3').textContent}`
  }
}

function requestDraw() {
  if (!frame && visible.has(panel) && !document.hidden) frame = requestAnimationFrame(draw)
}

function sync() {
  const enabled = !reduced.matches && !document.hidden
  document.documentElement.classList.toggle('motion-enabled', enabled)
  for (const diagram of diagrams) {
    diagram.classList.toggle('is-running', enabled && visible.has(diagram))
  }
  requestDraw()
}

function sizeDiagram() {
  panel.querySelector('svg').setAttribute('viewBox', narrow.matches ? '103 29 229 357' : '0 0 440 404')
  requestDraw()
}

if ('IntersectionObserver' in window) {
  const visibility = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target)
      else visible.delete(entry.target)
    }
    sync()
  })
  for (const diagram of diagrams) visibility.observe(diagram)
  const reveal = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      if (!reduced.matches) entry.target.classList.add('entered')
      reveal.unobserve(entry.target)
    }
  }, { threshold: 0.16 })
  for (const section of document.querySelectorAll('.story-head, .launch-copy, .terminal-preview')) reveal.observe(section)
  document.addEventListener('animationend', event => {
    if (event.animationName === 'rise-in') event.target.classList.remove('entered')
  })
  window.addEventListener('scroll', requestDraw, { passive: true })
  window.addEventListener('resize', requestDraw)
  narrow.addEventListener('change', sizeDiagram)
  reduced.addEventListener('change', sync)
  document.addEventListener('visibilitychange', sync)
  sizeDiagram()
  sync()
}
