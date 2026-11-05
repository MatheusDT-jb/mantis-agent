// Renders the README diagrams: assets/diagrams/*.mmd → *.png (Mermaid in headless Edge, 2× scale).
// Usage: cd e2e && node render-diagrams.mjs   (needs network access for the Mermaid script)
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { REPO } from './lib.mjs'

const DIR = path.join(REPO, 'assets', 'diagrams')
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.mmd'))
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage({ viewport: { width: 2400, height: 1400 }, deviceScaleFactor: 2 })
await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
<div id="out" style="display:inline-block;padding:24px;background:#fff"></div>
<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs'
mermaid.initialize({ startOnLoad: false, theme: 'default', flowchart: { curve: 'basis', htmlLabels: true, padding: 12, useMaxWidth: false, wrappingWidth: 320 },
  themeVariables: { fontFamily: 'Segoe UI, Helvetica, Arial, sans-serif', fontSize: '14px', clusterBkg: '#f6f8fc', clusterBorder: '#b8c4d6',
    primaryColor: '#eef1ff', primaryBorderColor: '#9aa5e6', lineColor: '#4d5666' } })
window.renderDiagram = async (src) => { const { svg } = await mermaid.render('d' + Date.now(), src); document.getElementById('out').innerHTML = svg }
window.ready = true
</script></body></html>`)
await page.waitForFunction(() => window.ready === true, null, { timeout: 60_000 })
for (const f of files) {
  const src = fs.readFileSync(path.join(DIR, f), 'utf8')
  await page.evaluate((s) => window.renderDiagram(s), src)
  const out = path.join(DIR, f.replace(/\.mmd$/, '.png'))
  await page.locator('#out').screenshot({ path: out })
  console.log(`${f} → ${path.relative(REPO, out)}`)
}
await browser.close()
