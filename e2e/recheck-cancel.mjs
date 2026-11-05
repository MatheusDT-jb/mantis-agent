// Re-checks cancelling a run after the cancellation fix (worker hot-reloaded). Usage: BASE_URL=... node recheck-cancel.mjs
import { chromium } from 'playwright'
import { Suite, sleep, waitFor, click, press, englishNoTour, signIn } from './lib.mjs'

const BASE = process.env.BASE_URL
const suite = new Suite('1-app', 'Application test (Development · no data)')
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage({ viewport: { width: 1600, height: 940 } })
await englishNoTour(page.context())
await signIn(page.context(), BASE)
const api = async (p) => (await page.request.get(new URL(p, BASE).toString())).json()

suite.startSection('Bug found and fixed: cancelling a run mid-document',
  'The first attempt ended with status "failed" ("Node \'validate\' raised asyncio.CancelledError"): the stage guard raised asyncio.CancelledError, ' +
  'which LangGraph wrapped into a generic error. Fixed in ai-worker/core/pipeline.py + runner.py (dedicated RunCancelled, unwrapped from LangGraph), ' +
  'backend marks interrupted steps as skipped; regression test ai-worker/tests/test_cancel.py.')
await suite.step(page, 'Cancel while a document is being processed → execution ends "cancelled"', async (t) => {
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  const names = ['07_telecom_norte_jcp_SCAN.pdf', '01_energetica_vale_tiete_dividendo.pdf', '02_banco_meridional_jcp.pdf']
  // documents belong to a run: select the run holding the three notices (the selected one when it does)
  const cur = await page.evaluate(() => localStorage.getItem('cae.currentRun'))
  let run
  for (const id of [...new Set([cur, ...(await api('/api/runs')).map((r) => r.id)].filter(Boolean))]) {
    const r = await api(`/api/runs/${id}`).catch(() => null)
    if (names.every((n) => r?.documents?.some((d) => d.fileName === n))) { run = r; break }
  }
  t.check(run, 'no run has the three notices')
  if (run.id !== cur) {
    await page.evaluate((x) => localStorage.setItem('cae.currentRun', x), run.id)
    await page.reload()
    await page.locator('header.titlebar').waitFor()
    await sleep(1500)
  }
  const items = page.locator('li.file-item')
  for (let i = 0, n = await items.count(); i < n; i++) {
    const it = items.nth(i)
    const want = names.includes((await it.locator('.name').innerText()).trim())
    if ((await it.locator('input[type=checkbox]').isChecked()) !== want) await click(it.locator('input[type=checkbox]'))
  }
  const before = run.executions[0]?.id
  await click(page.locator('button[data-action="execute-run"]'))
  const id = await waitFor(async () => { const x = (await api(`/api/runs/${run.id}`)).executions?.[0]?.id; return x && x !== before ? x : null }, { what: 'execution start' })
  // cancel as soon as the first document has started extracting (mid-document)
  await waitFor(async () => (await api(`/api/executions/${id}`)).steps.some((s) => s.stage === 'extract' && s.status === 'running'), { timeout: 120_000, interval: 300, what: 'extract running' })
  await press(page.locator('button', { hasText: 'Cancel' }))
  const r = await waitFor(async () => { const x = await api(`/api/executions/${id}`); return ['completed', 'failed', 'cancelled'].includes(x.status) ? x : null }, { timeout: 300_000, interval: 2000, what: 'execution end' })
  t.check(r.status === 'cancelled', `status ${r.status}: ${r.message ?? ''}`)
  t.note(`cancelled during extract of the first document · ${r.records.length} record(s) finished · steps: ${r.steps.filter((s) => s.status !== 'queued').map((s) => `${s.stage}=${s.status}`).join(', ')}`)
  await sleep(1500)
})
suite.finish()
await browser.close()
