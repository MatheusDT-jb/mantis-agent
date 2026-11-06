// Builds a single self-contained HTML report (screenshots embedded) from results/*.json.
// Usage: node report.mjs [output.html]
import fs from 'node:fs'
import path from 'node:path'
import { AREAS, ROOT, RESULTS, SHOTS } from './lib.mjs'

const out = process.argv[2] ?? path.join(ROOT, 'report', 'e2e-report.html')
const suites = fs.readdirSync(RESULTS).filter((f) => f.endsWith('.json') && /^\d/.test(f)).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS, f), 'utf8')))
const findingsFile = path.join(RESULTS, 'findings.json')
const findings = fs.existsSync(findingsFile) ? JSON.parse(fs.readFileSync(findingsFile, 'utf8')) : []

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const img = (file) => {
  const p = path.join(SHOTS, file)
  return fs.existsSync(p) ? `data:image/jpeg;base64,${fs.readFileSync(p).toString('base64')}` : ''
}
const fmtMs = (ms) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`)

const all = suites.flatMap((s) => s.sections.flatMap((sec) => sec.steps))
const count = (st, list = all) => list.filter((x) => x.status === st && !(st === 'fail' && x.resolution)).length
const resolvedOf = (list) => list.filter((x) => x.status === 'fail' && x.resolution).length
const resolvedCount = resolvedOf(all)
const started = suites.map((s) => s.startedAt).sort()[0]
const finished = suites.map((s) => s.finishedAt ?? s.startedAt).sort().at(-1)

const AREA_INFO = {
  Application: { icon: '🖥', text: 'The web application in Microsoft Edge: accounts, runs and executions, documents, golden records, the pipeline, human review, chat, telemetry, the welcome tour and environments.' },
  CLI: { icon: '⌨', text: 'The mantis command line, run as a user would from a terminal: help and arguments, Mantis sign-in (device flow), runs through the app, telemetry, sign-out and the standalone -simple mode. Each step shows the terminal transcript.' },
  MCP: { icon: '🔌', text: 'The MCP server at /mcp driven by an MCP client (official TypeScript SDK): authentication and scopes, runs, documents and golden records, remote execution with delegated tasks, local execution verified by the server, outputs, telemetry and isolation. Each step shows the tool calls and results.' },
}
const areaOf = (s) => (AREAS.includes(s.area) ? s.area : 'Application')

const capture = (c) => `<details class="cap ${esc(c.kind)}"${c.content.length < 2500 ? ' open' : ''}><summary>${c.kind === 'terminal' ? '⌨ ' : c.kind === 'json' ? '{ } ' : ''}${esc(c.title)}</summary><pre>${esc(c.content)}</pre></details>`

/**
 * Steps → Expected → Actual for one step. Steps without the structured fields (older results) fall back to the step
 * name as the expectation and to the notes / error as the actual result.
 */
function caseTable(x) {
  const verdict = x.status === 'fail' ? 'fail' : x.status === 'warn' ? 'warn' : 'pass'
  const steps = x.steps?.length ? `<ol>${x.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : '<span class="muted">See the evidence below.</span>'
  const expected = esc(x.expected || x.name)
  const observed = []
  if (x.status === 'fail') observed.push(`<pre class="err">${esc(x.error || 'Failed')}</pre>`)
  if (x.actual?.length) observed.push(`<ul>${x.actual.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`)
  else if (x.status !== 'fail' && !x.notes?.length) observed.push('<span class="muted">As expected.</span>')
  else if (x.status !== 'fail') observed.push(`<ul>${x.notes.filter((n) => !n.startsWith('⚠')).map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`)
  const checks = x.checks ? `<span class="checks">${x.checks} check${x.checks === 1 ? '' : 's'} ${x.status === 'fail' ? 'evaluated (the last one failed)' : 'passed'}</span>` : ''
  const result = x.status === 'fail' ? 'Not as expected' : x.status === 'warn' ? 'As expected, with a warning' : 'As expected'
  return `<table class="case">
    <tr><th>Steps</th><td>${steps}</td></tr>
    <tr><th>Expected</th><td>${expected}</td></tr>
    <tr><th>Actual</th><td>${observed.join('')}</td></tr>
    <tr><th>Result</th><td><span class="verdict ${verdict}">${result}</span> ${checks}</td></tr>
  </table>`
}

let toc = ''
let body = findings.length
  ? `<section class="findings"><h3>Findings</h3>${findings.map((f) => `<div class="finding ${f.kind}"><span class="pill ${f.kind === 'fixed' ? 'pass' : f.kind === 'open' ? 'warn' : 'info'}">${esc(f.kind.toUpperCase())}</span> <strong>${esc(f.title)}</strong>${f.area ? ` <small class="area-tag">${esc(f.area)}</small>` : ''}<p>${esc(f.detail)}</p></div>`).join('')}</section>`
  : ''
let sid = 0
const scenarioRows = []
for (const area of AREAS) {
  const areaSuites = suites.filter((s) => areaOf(s) === area)
  const steps = areaSuites.flatMap((s) => s.sections.flatMap((sec) => sec.steps))
  const aid = `area-${area.toLowerCase()}`
  toc += `<li class="area"><a href="#${aid}">${AREA_INFO[area].icon} ${esc(area)}</a> <small>${steps.length ? `${count('pass', steps)}/${steps.length}` : 'not run'}</small></li>`
  body += `<div class="area-head" id="${aid}"><h2>${AREA_INFO[area].icon} ${esc(area)}</h2><p>${esc(AREA_INFO[area].text)}</p>
    <div class="mini"><span class="pill pass">${count('pass', steps)} passed</span><span class="pill warn">${count('warn', steps)} warnings</span><span class="pill resolved">${resolvedOf(steps)} resolved</span><span class="pill fail">${count('fail', steps)} open failures</span></div></div>`
  if (!areaSuites.length) body += '<section><p class="desc">No suite of this part has results yet.</p></section>'
  for (const s of areaSuites) {
    toc += `<li class="suite">${esc(s.title)}</li>`
    body += `<h3 class="suite-title">${esc(s.title)}</h3>`
    if (s.carriedOver) body += `<p class="carried">${esc(s.carriedOver)}</p>`
    for (const sec of s.sections) {
      sid++
      const st = sec.steps
      const bad = st.filter((x) => x.status === 'fail' && !x.resolution).length
      const resolved = st.filter((x) => x.status === 'fail' && x.resolution).length
      const warn = st.filter((x) => x.status === 'warn').length
      const badge = bad ? 'fail' : warn || resolved ? 'warn' : 'pass'
      scenarioRows.push(`<tr><td>${esc(area)}</td><td><a href="#s${sid}"><span class="dot ${badge}"></span>${esc(sec.title)}</a></td><td class="n">${st.length}</td><td class="n">${st.length - bad - warn - resolved}</td><td class="n">${warn}</td><td class="n">${bad + resolved}</td></tr>`)
      toc += `<li><a href="#s${sid}"><span class="dot ${badge}"></span>${esc(sec.title)}</a> <small>${st.length - bad - warn - resolved}/${st.length}</small></li>`
      body += `<section id="s${sid}"><h3><span class="dot ${badge}"></span>${esc(sec.title)}</h3>${sec.description ? `<p class="desc">${esc(sec.description)}</p>` : ''}`
      for (const x of st) {
        const label = x.status === 'fail' && x.resolution ? 'resolved' : x.status
        body += `<article class="step ${label}">
          <header><span class="pill ${label}">${label === 'resolved' ? 'FAILED → RESOLVED' : label.toUpperCase()}</span><strong>${esc(x.name)}</strong><span class="dur">${fmtMs(x.durationMs ?? 0)}</span></header>
          ${x.resolution ? `<p class="resolution">${esc(x.resolution)}</p>` : ''}
          ${caseTable(x)}
          ${(() => { const notes = x.actual?.length || x.status === 'fail' ? x.notes ?? [] : (x.notes ?? []).filter((n) => n.startsWith('⚠')); return notes.length ? `<ul class="notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : '' })()}
          ${(x.captures ?? []).length ? `<div class="evidence-label">Evidence</div>` : ''}
          ${(x.captures ?? []).map(capture).join('')}
          ${x.screenshot ? `<a href="#" class="shot" onclick="zoom(this);return false"><img loading="lazy" src="${img(x.screenshot)}" alt="${esc(x.name)}"></a>` : ''}
        </article>`
      }
      body += '</section>'
    }
  }
}

body = `<section class="index"><h3>Scenarios</h3><p class="desc">Every scenario of the three parts. Each step below shows the steps taken, the expected result, the actual result and the evidence (terminal transcripts, API/tool calls, screenshots).</p><table class="scenarios"><tr><th>Part</th><th>Scenario</th><th>Steps</th><th>Passed</th><th>Warnings</th><th>Failed</th></tr>${scenarioRows.join('')}</table></section>` + body

const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Mantis — end-to-end test report</title>
<style>
:root{--bg:#f3f6fb;--panel:#fff;--border:#d5deea;--text:#1b2430;--muted:#5d6b7e;--primary:#1f6feb;--ok:#1a7f37;--okbg:#dcf5e3;--warn:#9a6700;--warnbg:#fff4d6;--bad:#cf222e;--badbg:#ffe3e5}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 "Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--text)}
.top{background:#0b3d91;color:#fff;padding:22px 32px}.top h1{margin:0 0 4px;font-size:22px}.top p{margin:0;opacity:.85}
.kpis{display:flex;gap:12px;flex-wrap:wrap;margin-top:16px}.kpi{background:rgba(255,255,255,.12);border-radius:8px;padding:8px 16px;min-width:120px}
.kpi b{display:block;font-size:24px}.kpi.pass b{color:#7ee2a0}.kpi.warn b{color:#ffd56b}.kpi.fail b{color:#ff9aa2}
.layout{display:grid;grid-template-columns:300px 1fr;gap:0}
nav{position:sticky;top:0;align-self:start;height:100vh;overflow:auto;padding:16px;border-right:1px solid var(--border);background:var(--panel)}
nav ul{list-style:none;margin:0;padding:0}nav li{margin:4px 0;font-size:13px}nav li.suite{margin-top:14px;font-weight:700;color:var(--muted);text-transform:uppercase;font-size:11px;letter-spacing:.5px}
nav a{color:var(--text);text-decoration:none}nav a:hover{color:var(--primary)}nav small{color:var(--muted)}
main{padding:20px 32px;max-width:1300px}
section{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:14px 18px;margin:14px 0}
section h3{margin:0 0 4px;font-size:17px}.desc{margin:0 0 10px;color:var(--muted)}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px;vertical-align:middle}.dot.pass{background:var(--ok)}.dot.warn{background:#d4a72c}.dot.fail{background:var(--bad)}
.step{border-top:1px solid var(--border);padding:12px 0}.step header{display:flex;align-items:center;gap:10px}
.pill{font-size:11px;font-weight:700;border-radius:10px;padding:1px 8px}.pill.pass{background:var(--okbg);color:var(--ok)}.pill.warn{background:var(--warnbg);color:var(--warn)}.pill.fail{background:var(--badbg);color:var(--bad)}
.dur{margin-left:auto;color:var(--muted);font-size:12px}
.findings{border-left:4px solid #0b3d91}.finding{padding:8px 0;border-top:1px solid var(--border)}.finding:first-of-type{border-top:0}.finding p{margin:4px 0 0;color:var(--muted)}
.pill.info{background:#e3edff;color:var(--primary)}.pill.resolved{background:#efe7ff;color:#8250df}.resolution{margin:6px 0;color:#8250df;font-size:13px}
.kpi.resolved b{color:#d2b8ff}
nav li.area{margin-top:18px;font-weight:700;font-size:14px}nav li.area a{color:#0b3d91}
.area-head{margin:34px 0 6px;padding:14px 18px;border-radius:10px;background:#0b3d91;color:#fff}.area-head h2{margin:0;font-size:20px}.area-head p{margin:4px 0 8px;opacity:.9}
.mini{display:flex;gap:8px;flex-wrap:wrap}.mini .pill{font-size:12px}.area-tag{color:var(--muted)}
.suite-title{margin:22px 0 6px;color:#0b3d91;font-size:16px}.carried{background:#fff4d6;border:1px solid #e9cf86;border-radius:8px;padding:8px 12px;color:#6b4e00;margin:6px 0}
.cap{margin:8px 0;border:1px solid var(--border);border-radius:6px;overflow:hidden}.cap summary{cursor:pointer;padding:5px 10px;background:#eef2f8;font-size:12px;font-weight:600}
.cap pre{margin:0;padding:10px 12px;max-height:460px;overflow:auto;white-space:pre-wrap;font:12px/1.45 Consolas,"Cascadia Mono",monospace}
.cap.terminal pre{background:#0d1117;color:#d6e2f0}.cap.json pre{background:#f7f9fc;color:#24292f}
.err{background:var(--badbg);color:var(--bad);padding:8px 10px;border-radius:6px;white-space:pre-wrap;margin:8px 0}
.notes{margin:6px 0;color:var(--muted);font-size:13px}.shot img{display:block;max-width:100%;border:1px solid var(--border);border-radius:6px;margin-top:8px;cursor:zoom-in}
#lightbox{position:fixed;inset:0;background:rgba(0,0,0,.85);display:none;align-items:center;justify-content:center;z-index:9;cursor:zoom-out}#lightbox img{max-width:96vw;max-height:94vh}
.case{width:100%;border-collapse:collapse;margin:8px 0;font-size:13px}.case th{width:110px;text-align:left;vertical-align:top;padding:6px 10px;background:#f1f5fb;color:#0b3d91;border:1px solid var(--border);font-weight:600}
.case td{padding:6px 10px;border:1px solid var(--border);vertical-align:top}.case ol,.case ul{margin:0;padding-left:20px}.case .err{margin:0 0 6px}
.verdict{font-weight:700}.verdict.pass{color:var(--ok)}.verdict.warn{color:var(--warn)}.verdict.fail{color:var(--bad)}.checks,.muted{color:var(--muted);font-size:12px}
.evidence-label{margin:10px 0 2px;font-size:12px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.4px}
.scenarios{width:100%;border-collapse:collapse;font-size:13px;margin-top:6px}.scenarios th,.scenarios td{border-top:1px solid var(--border);padding:5px 8px;text-align:left}.scenarios th{color:var(--muted);font-weight:600}
.scenarios td.n{text-align:right;white-space:nowrap}.scenarios a{color:var(--text);text-decoration:none}.scenarios a:hover{color:var(--primary)}
</style></head><body>
<div class="top"><h1>Mantis — end-to-end test report</h1>
<p>Application (Playwright, Microsoft Edge) · CLI (mantis command) · MCP (TypeScript MCP SDK) · ${esc(new Date(started).toLocaleString())} → ${esc(new Date(finished).toLocaleString())} · ${all.length} steps · ${all.filter((x) => x.screenshot).length} screenshots</p>
<div class="kpis"><div class="kpi pass"><b>${count('pass')}</b>passed</div><div class="kpi warn"><b>${count('warn')}</b>warnings</div><div class="kpi resolved"><b>${resolvedCount}</b>failed, then resolved</div><div class="kpi fail"><b>${count('fail')}</b>open failures</div></div></div>
<div class="layout"><nav><ul>${toc}</ul></nav><main>${body}</main></div>
<div id="lightbox" onclick="this.style.display='none'"><img alt=""></div>
<script>function zoom(a){const l=document.getElementById('lightbox');l.querySelector('img').src=a.querySelector('img').src;l.style.display='flex'}</script>
</body></html>`

fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, html)
console.log(`report: ${out} (${(html.length / 1024 / 1024).toFixed(1)} MB, ${all.length} steps: ${count('pass')} pass, ${count('warn')} warn, ${resolvedCount} resolved, ${count('fail')} open fail)`)
