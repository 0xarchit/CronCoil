const escapeText = (value: string) => value.replace(/[&<>]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!);
const tone = (state: string) => state === 'Operational' ? 'good' : state === 'Disrupted' ? 'bad' : 'neutral';

export function renderStatus(page: { title: string; entries: { label: string; state: string }[] }) {
  const title = escapeText(page.title);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title><style>
*{box-sizing:border-box}html{color-scheme:light dark;--bg:#f1f5f3;--card:#fff;--line:#d5e2dc;--ink:#182b26;--sub:#4c625a;--good:#18674f;--bad:#9f352e}
@media(prefers-color-scheme:dark){html{--bg:#111a19;--card:#182523;--line:#334640;--ink:#f3faf7;--sub:#b4c9c0;--good:#9adfc5;--bad:#ffb4ac}}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,sans-serif}main{width:min(45rem,100% - 2rem);margin:clamp(2rem,10vw,6rem) auto}h1{font-size:clamp(2rem,6vw,3rem);line-height:1.1;overflow-wrap:anywhere}
ul{padding:0;list-style:none;background:var(--card);border:1px solid var(--line);border-radius:.75rem}li{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;padding:.9rem 1.1rem}li+li{border-top:1px solid var(--line)}
li strong{min-width:0;overflow-wrap:anywhere}span{font-size:.88rem;text-align:right;color:var(--sub);font-weight:650}.good{color:var(--good)}.bad{color:var(--bad)}p{color:var(--sub)}
</style><main><h1>${title}</h1>${page.entries.length ? `<ul aria-label="Monitor status">${page.entries.map(({ label, state }) =>
    `<li><strong>${escapeText(label)}</strong><span class="${tone(state)}">${escapeText(state)}</span></li>`).join('')}</ul>` : '<p>No monitors are available.</p>'}</main></html>`;
}
