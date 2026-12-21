import type { PublicStatusView } from './status-pages';

const escapeText = (value: string) => value.replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]!);
export function renderStatus(page: PublicStatusView) {
  const text = escapeText;
  let date: Intl.DateTimeFormat;
  try { date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: page.timezone }); }
  catch { date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }); }
  const format = (at: number) => text(date.format(at));
  const color = (state: string) => state === 'Operational' ? 'good' : state.includes('Outage') ? 'bad' : state === 'Degraded Performance' ? 'warn' : 'neutral';
  const groups = new Map<string, PublicStatusView['components']>();
  for (const item of page.components) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group)!.push(item);
  }
  const blocks = [...groups].map(([group, items]) => `<section><h2>${text(group || 'Services')}</h2>${items.map(item => `
    <article><div class="row"><h3>${text(item.label)}</h3><span class="${color(item.state)}">${text(item.state)}</span></div>
    ${item.description ? '<p>' + text(item.description) + '</p>' : ''}${item.reason ? '<p>' + text(item.reason) + '</p>' : ''}
    ${item.bars.length ? `<div class="bars" aria-label="Recorded check results by UTC day">${item.bars.map(bar => {
      const day = new Date(bar.day).toISOString().slice(0, 10);
      const interrupted = bar.interrupted ?? 0;
      const summary = bar.total ? bar.success + ' of ' + bar.total + ' completed checks passed' + (interrupted ? '; ' + interrupted + ' interrupted' : '')
        : interrupted ? 'No completed checks; ' + interrupted + ' interrupted' : 'No recorded checks';
      return `<span class="bar ${bar.total ? bar.success === bar.total ? 'good' : bar.success ? 'warn' : 'bad' : 'neutral'}" title="${day}: ${summary}" role="img" aria-label="${day}: ${summary}"></span>`;
    }).join('')}</div><p>${item.uptime === null ? (item.interrupted ? 'No completed checks recorded; ' + item.interrupted + ' interrupted check' + (item.interrupted === 1 ? '' : 's') : 'No recorded checks') : item.uptime.toFixed(2) + '% of sampled checks passed'}</p><p class="coverage">${item.completed ?? 0} completed check${(item.completed ?? 0) === 1 ? '' : 's'}${item.interrupted ? ' and ' + item.interrupted + ' interrupted check' + (item.interrupted === 1 ? '' : 's') : ''} in the ${item.windowDays ?? item.bars.length}-day window</p>` : ''}
    ${item.latency === null ? '' : `<p>Latency percentile ${item.latency} ms</p>`}</article>`).join('')}</section>`).join('');
  const incidents = (items: PublicStatusView['incidents']) => items.map(item => `<article>
    <div class="row"><h3>${text(item.title)}</h3><span>${text(item.state)}</span></div>
    <p>${text(item.severity)} · ${format(item.startedAt)}${item.resolvedAt ? ' · Resolved ' + format(item.resolvedAt) : ''}</p>
    <p>${text(item.description)}</p>${item.components.length ? '<p>Affected: ' + item.components.map(text).join(', ') + '</p>' : ''}
    ${item.updates.length ? `<ul>${[...item.updates].reverse().map(update => `<li>${format(update.at)} · <strong>${text(update.state)}</strong>${update.message ? ' · ' + text(update.message) : ''}</li>`).join('')}</ul>` : ''}</article>`).join('');
  const active = incidents(page.incidents.filter(item => item.state !== 'resolved'));
  const resolved = incidents(page.incidents.filter(item => item.state === 'resolved'));
  return `<!doctype html><html lang="en" data-theme="${text(page.theme)}" data-layout="${text(page.layout)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><link rel="icon" type="image/svg+xml" href="/assets/croncoil-mark.svg"><title>${text(page.title)}</title><style>
*{box-sizing:border-box}html{color-scheme:light;--bg:#f3f7f5;--card:#fff;--line:#d4e1dd;--ink:#192d28;--muted:#526962;--good:#18765a;--warn:#885600;--bad:#a4322e}
@media(prefers-color-scheme:dark){html[data-theme=system]{color-scheme:dark;--bg:#121a18;--card:#1b2824;--line:#344b42;--ink:#ecf9f3;--muted:#b4cac1;--good:#8fdbb8;--warn:#ffce76;--bad:#ffa19b}}
html[data-theme=dark]{color-scheme:dark;--bg:#121a18;--card:#1b2824;--line:#344b42;--ink:#ecf9f3;--muted:#b4cac1;--good:#8fdbb8;--warn:#ffce76;--bad:#ffa19b}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}main{width:min(48rem,100% - 2rem);margin:clamp(2rem,6vw,5rem) auto}h1{font-size:clamp(2rem,6vw,3rem);line-height:1.1;margin:.3em 0}h2{font-size:1.2rem;margin:0 0 .75rem}h3,p{margin:0}h3{font-size:1rem}section{margin-top:1.6rem}p,li{overflow-wrap:anywhere;white-space:pre-wrap}p{color:var(--muted)}.row{display:flex;align-items:baseline;justify-content:space-between;gap:.8rem;flex-wrap:wrap}article,.banner{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1rem;margin:.65rem 0}.banner{border-left:.35rem solid currentColor;margin-top:1.3rem;font-size:1.15rem;font-weight:700}.good{color:var(--good)}.warn{color:var(--warn)}.bad{color:var(--bad)}.neutral{color:var(--muted)}.bars{display:flex;gap:.22rem;margin:.65rem 0}.bar{flex:1;height:.85rem;border-radius:.15rem;background:currentColor}.bar.neutral{opacity:.24}.logo{height:3rem;width:3rem;object-fit:contain}footer{margin-top:2rem;color:var(--muted);font-size:.85rem}h1,h2,h3{overflow-wrap:anywhere}
html[data-layout=compact] article{padding:.6rem .8rem;margin:.35rem 0}html[data-layout=compact] .bars{margin:.4rem 0}
</style></head><body><main><header>${page.logo ? `<img class="logo" src="${text(page.logo)}" alt="" referrerpolicy="no-referrer">` : ''}<h1>${text(page.title)}</h1>${page.description ? `<p>${text(page.description)}</p>` : ''}</header>
<div class="banner ${color(page.health)}">${text(page.health)}</div>
${active ? '<section><h2>Active incidents</h2>' + active + '</section>' : ''}${blocks || '<p>No public checks are configured.</p>'}
${page.maintenance.length ? '<section><h2>Scheduled maintenance</h2>' + page.maintenance.map(item => `<article><p>${item.components.map(text).join(', ')}</p><p>${format(item.starts)} to ${format(item.ends)}</p></article>`).join('') + '</section>' : ''}
${resolved ? '<section><h2>Incident history</h2>' + resolved + '</section>' : ''}<footer>Last updated ${format(page.updatedAt)}</footer></main></body></html>`;
}
