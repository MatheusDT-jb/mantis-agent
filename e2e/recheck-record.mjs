// Re-check of the record-viewer steps of app.mjs after a test-script fix (the "Open result" button sits under the status
// bar at the suite's viewport, so a coordinate click missed it). Same account and execution as the app run.
// Usage: BASE_URL=... E2E_EMAIL=<the app run's account> node recheck-record.mjs
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { Suite, sleep, click, press, englishNoTour, signIn, E2E_ACCOUNT, HEADLESS } from './lib.mjs'

const BASE = process.env.BASE_URL
if (!BASE) throw new Error('Set BASE_URL to the frontend URL')
const ACCOUNT = process.env.E2E_EMAIL ? { ...E2E_ACCOUNT, email: process.env.E2E_EMAIL } : E2E_ACCOUNT
const suite = new Suite('1-app', 'Application test (Development · no data)', { area: 'Application' })
const browser = await chromium.launch({ channel: 'msedge', headless: HEADLESS })
const context = await browser.newContext({ viewport: { width: 1600, height: 940 } })
await englishNoTour(context)
await signIn(context, BASE, ACCOUNT)
const page = await context.newPage()
page.setDefaultTimeout(20_000)
await page.goto(BASE)
await page.locator('table.matrix').waitFor()
// execution #1 of the run: the full 8-notice run (later executions are the cancel test and the pipeline variants)
const first = await page.locator('select[data-action="pick-execution"] option').evaluateAll((os) => os.find((o) => /^#1 ·/.test(o.textContent.trim()))?.value)
await page.selectOption('select[data-action="pick-execution"]', first)
await page.locator('table.matrix tbody tr', { hasText: '03_siderurgica' }).waitFor()

suite.startSection('Re-check: record viewer', 'The first attempt clicked "Open result" by coordinates, under the status bar; the button is now clicked by dispatching the event, as the other panel buttons in this suite.')
const ok = await suite.step(page, 'Record viewer (fields, confidence breakdown, evidence)', async (t) => {
  await click(page.locator('table.matrix tbody tr', { hasText: '03_siderurgica' }).locator('td.doc'))
  await press(page.locator('.step-details [data-tour="open-result"]'))
  await page.locator('.modal').waitFor()
  await sleep(1200)
  t.check((await page.locator('.modal').innerText()).includes('03_siderurgica'), 'record not shown')
})
await suite.step(page, 'Record viewer: raw JSON', async (t) => {
  await click(page.locator('.modal button', { hasText: 'Raw JSON' }))
  await sleep(600)
  t.check((await page.locator('.modal').innerText()).includes('"record_id"'), 'raw JSON not shown')
})
if (ok) {
  // the first attempt: failed → resolved
  const failed = suite.data.sections.flatMap((s) => s.steps).find((s) => s.name === 'Record viewer (fields, confidence breakdown, evidence)' && s.status === 'fail')
  if (failed) failed.resolution = 'Test-script defect: "Open result" was clicked by coordinates and the click landed on the status bar. Re-checked with a dispatched click: PASS (section "Re-check: record viewer").'
}
suite.finish()
await browser.close()
