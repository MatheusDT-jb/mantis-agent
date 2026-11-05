// Renders the README diagrams in assets/diagrams/ to PNG (headless Edge, 2× scale):
//   *.drawio → the draw.io viewer draws the first page, then a screenshot of it is saved as *.png
//   *.mmd    → Mermaid
// Usage: cd e2e && node render-diagrams.mjs [name ...]   (needs network access for the viewer / Mermaid scripts)
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { REPO } from './lib.mjs'

const DIR = path.join(REPO, 'assets', 'diagrams')
const only = process.argv.slice(2)
const files = fs.readdirSync(DIR)
  .filter((f) => f.endsWith('.mmd') || f.endsWith('.drawio'))
  .filter((f) => only.length === 0 || only.some((n) => f.startsWith(n)))
const browser = await chromium.launch({ channel: 'msedge', headless: true })

async function renderDrawio(file) {
  const page = await browser.newPage({ viewport: { width: 2600, height: 1600 }, deviceScaleFactor: 2 })
  const xml = fs.readFileSync(path.join(DIR, file), 'utf8')
  // The viewer needs a container with a real width (an inline-block wrapper renders nothing).
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
<div id="out" style="width:2500px;background:#fff"></div>
<script src="https://viewer.diagrams.net/js/viewer-static.min.js"></script></body></html>`, { waitUntil: 'load' })
  await page.waitForFunction(() => typeof window.GraphViewer === 'function', null, { timeout: 60_000 })
  await page.evaluate((xml) => {
    const el = document.createElement('div')
    el.className = 'mxgraph'
    el.setAttribute('data-mxgraph', JSON.stringify({ xml, highlight: 'none', nav: false, resize: true, toolbar: null, lightbox: false, border: 24 }))
    document.getElementById('out').appendChild(el)
    window.GraphViewer.processElements()
  }, xml)
  await page.waitForSelector('#out svg', { timeout: 60_000 })
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(1500)
  const out = path.join(DIR, file.replace(/\.drawio$/, '.png'))
  await page.locator('#out svg').first().screenshot({ path: out })
  await page.close()
  return out
}

let mermaidPage
async function renderMermaid(file) {
  if (!mermaidPage) {
    mermaidPage = await browser.newPage({ viewport: { width: 2400, height: 1400 }, deviceScaleFactor: 2 })
    await mermaidPage.setContent(`<!doctype html><html><body style="margin:0;background:#fff">
<div id="out" style="display:inline-block;padding:24px;background:#fff"></div>
<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs'
mermaid.initialize({ startOnLoad: false, theme: 'default', flowchart: { curve: 'basis', htmlLabels: true, padding: 12, useMaxWidth: false, wrappingWidth: 320 },
  themeVariables: { fontFamily: 'Segoe UI, Helvetica, Arial, sans-serif', fontSize: '14px', clusterBkg: '#f6f8fc', clusterBorder: '#b8c4d6',
    primaryColor: '#eef1ff', primaryBorderColor: '#9aa5e6', lineColor: '#4d5666' } })
window.renderDiagram = async (src) => { const { svg } = await mermaid.render('d' + Date.now(), src); document.getElementById('out').innerHTML = svg }
window.ready = true
</script></body></html>`)
    await mermaidPage.waitForFunction(() => window.ready === true, null, { timeout: 60_000 })
  }
  const src = fs.readFileSync(path.join(DIR, file), 'utf8')
  await mermaidPage.evaluate((s) => window.renderDiagram(s), src)
  const out = path.join(DIR, file.replace(/\.mmd$/, '.png'))
  await mermaidPage.locator('#out').screenshot({ path: out })
  return out
}

for (const f of files) {
  const out = f.endsWith('.drawio') ? await renderDrawio(f) : await renderMermaid(f)
  console.log(`${f} → ${path.relative(REPO, out)}`)
}
await browser.close()
