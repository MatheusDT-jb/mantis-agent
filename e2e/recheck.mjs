// Re-runs the checks whose first attempt failed because of test-script defects (not application defects):
// strict selector on "Required columns", review items picked by the wrong label, and the settings checkbox
// clicked outside the viewport (which also invalidated the "without Copilot" variant).
// Usage: BASE_URL=... MAIN_RUN=<execution id of the main run of app.mjs (a migrated run id works too)> COPILOT_GITHUB_TOKEN=... node recheck.mjs
import path from 'node:path'
import fs from 'node:fs'
import { chromium } from 'playwright'
import { ROOT, REPO, Suite, sleep, waitFor, click, press, englishNoTour, signIn, linkGitHub, unlinkGitHub } from './lib.mjs'

const BASE = process.env.BASE_URL
const MAIN_RUN = process.env.MAIN_RUN
const suite = new Suite('1-app', 'Application test (Development · no data)')
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const context = await browser.newContext({ viewport: { width: 1600, height: 940 } })
await englishNoTour(context)
await signIn(context, BASE)
const page = await context.newPage()
page.setDefaultTimeout(20_000)

const api = async (p) => {
  const r = await page.request.get(new URL(p, BASE).toString())
  if (!r.ok()) throw new Error(`GET ${p} → ${r.status()}`)
  return (r.headers()['content-type'] ?? '').includes('json') ? r.json() : r.text()
}
const review = page.locator('.modal', { hasText: 'Human review' })
const closeModal = async () => { const b = page.locator('.modal-header button[aria-label="Close"]').last(); if (await b.count()) { await click(b); await sleep(400) } }
const useRun = async (id) => { await page.evaluate((x) => localStorage.setItem('cae.currentRun', x), id); await page.reload(); await page.locator('header.titlebar').waitFor(); await sleep(1500) }
// selects the execution's run and, when it is not the latest execution, picks it in the Executions selector
const useExecution = async (id) => {
  const { runId } = await api(`/api/executions/${id}`)
  await useRun(runId)
  if ((await api(`/api/runs/${runId}`)).executions[0]?.id !== id) await page.locator('select[data-action="pick-execution"]').selectOption(id)
  await sleep(800)
}
const taskOf = async (executionId, id) => (await api(`/api/reviews?executionId=${executionId}`)).find((x) => x.id === id)
const pick = async (docName) => {
  const label = docName.replace(/\.[^.]+$/, '').replace(/_/g, ' ')
  await click(review.locator('button.review-item', { hasText: label }).first())
  await waitFor(async () => (await review.locator('section.review-main strong').first().innerText()) === docName, { what: `${docName} selected` })
}
async function selectOnly(names) {
  const items = page.locator('li.file-item')
  for (let i = 0, n = await items.count(); i < n; i++) {
    const it = items.nth(i)
    const want = names.includes((await it.locator('.name').innerText()).trim())
    if ((await it.locator('input[type=checkbox]').isChecked()) !== want) await click(it.locator('input[type=checkbox]'))
  }
}
async function settings({ mode, doubleCheck }) {
  await press(page.locator('button[aria-label="Run settings"]'))
  const m = page.locator('.modal', { hasText: 'Run settings' })
  await m.waitFor()
  if (mode) { const r = m.locator(`input[name="mode"][value="${mode}"]`); await r.scrollIntoViewIfNeeded(); await r.check({ force: true }) }
  if (doubleCheck !== undefined) {
    const box = m.locator('.setting, div', { hasText: 'Copilot double-check' }).locator('input[type=checkbox]').last()
    await box.scrollIntoViewIfNeeded()
    if ((await box.isChecked()) !== doubleCheck) await press(box)
    if ((await box.isChecked()) !== doubleCheck) throw new Error('could not set Copilot double-check')
  }
  await click(m.locator('.modal-footer button', { hasText: 'Done' }))
  await m.waitFor({ state: 'detached' })
}
async function startRun(names) {
  await selectOnly(names)
  const run = await page.evaluate(() => localStorage.getItem('cae.currentRun'))
  const before = (await api(`/api/runs/${run}`)).executions[0]?.id
  await click(page.locator('button[data-action="execute-run"]'))
  return waitFor(async () => { const x = (await api(`/api/runs/${run}`)).executions[0]?.id; return x && x !== before ? x : null }, { timeout: 30_000, what: 'execution start' })
}
const waitRun = (id, timeout = 15 * 60_000) => waitFor(async () => { const r = await api(`/api/executions/${id}`); return ['completed', 'failed', 'cancelled'].includes(r.status) ? r : null }, { timeout, interval: 4000, what: 'execution end' })

suite.startSection('Re-check after test-script fixes',
  'First attempts failed in the test script, not in the application: (1) "Required columns" appears twice, so a strict selector matched 2 elements; ' +
  '(2) review items are labelled without extension and with spaces, so the script acted on whichever item was selected (the server shows the actions were applied, to other items); ' +
  '(3) the double-check checkbox was clicked outside the viewport, so "cancel" never started and the "without Copilot" run actually had Copilot on. ' +
  'The tester had unlinked GitHub at the end of the first pass, so these checks link it again through the API with the same fine-grained PAT.')

await suite.step(page, 'Invalid golden-records CSV is rejected with the reasons', async (t) => {
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  await page.locator('input[type=file][accept*="csv"]:not([multiple])').setInputFiles(path.join(ROOT, 'fixtures', 'golden_invalid.csv'))
  await page.getByText('Required columns').first().waitFor()
  const errors = await page.locator('ul.error-text').first().innerText()
  t.check(await page.locator('button[data-action="save-golden"]').count() === 0, 'invalid CSV could be saved')
  t.note(errors.replace(/\n/g, ' · ').slice(0, 300))
})
const dismiss = page.locator('button', { hasText: 'Dismiss' })
if (await dismiss.count()) await click(dismiss)

await suite.step(page, 'Link GitHub with the fine-grained PAT (API)', async (t) => {
  const token = process.env.COPILOT_GITHUB_TOKEN
  t.check(token, 'COPILOT_GITHUB_TOKEN not set')
  const r = await linkGitHub(context, BASE, token)
  t.check(r.ok(), `GitHub link ${r.status()}`)
  await page.reload()
  await waitFor(async () => (await page.locator('footer').innerText()).includes('Copilot ready'), { timeout: 60_000, what: 'Copilot ready' })
  t.note(`GitHub ${(await api('/api/auth/me')).github?.login}`)
})

let task04
await suite.step(page, 'Review assistant: instruction → Copilot proposal (04, payment date pending)', async (t) => {
  await useExecution(MAIN_RUN)
  task04 = (await api(`/api/reviews?executionId=${MAIN_RUN}`)).find((x) => x.status === 'open' && x.documentName.startsWith('04_'))
  t.check(task04, 'no open review for 04')
  await click(page.locator('button', { hasText: /Review queue/ }))
  await review.waitFor()
  await pick(task04.documentName)
  await click(review.locator('button.tab', { hasText: 'Resolve' }))
  await review.locator('textarea').fill('Approve it as is: the payment date will come in the complementary notice; keep it pending (e2e test).')
  await click(review.locator('.chat-input button.btn.primary'))
  await review.locator('.proposal').waitFor({ timeout: 180_000 })
  t.note(`proposal: ${await review.locator('.proposal strong').first().innerText()}`)
})
await suite.step(page, 'Review assistant: apply the proposal → task resolved', async (t) => {
  await click(review.locator('.proposal button', { hasText: 'Apply' }))
  const task = await waitFor(async () => { const x = await taskOf(MAIN_RUN, task04.id); return x?.status === 'resolved' ? x : null }, { timeout: 60_000, what: 'task resolved' })
  await sleep(800)
  t.note(`04: ${task.resolution} by ${task.resolvedBy} — ${task.justification}`)
})
await closeModal()

let run2
await suite.step(page, 'New Copilot execution of 05 and 08 (both need a person)', async (t) => {
  await settings({ mode: 'hybrid', doubleCheck: true })
  const id = await startRun(['05_aurora_saneamento_dividendo_datas.pdf', '08_construtora_horizonte_bonificacao.pdf'])
  run2 = await waitRun(id)
  t.check(run2.status === 'completed' && run2.useCopilot, `execution ${run2.status}, copilot ${run2.useCopilot}`)
  await closeModal()
  t.note(`${run2.runName} execution #${run2.number}: ${run2.records.map((r) => `${r.documentName.slice(0, 2)}: ${r.decision}`).join(' · ')}`)
})
await suite.step(page, 'Manual correction (05 payment date) with justification → revalidated by the rules', async (t) => {
  const task = (await api(`/api/reviews?executionId=${run2.id}`)).find((x) => x.documentName.startsWith('05_') && x.status === 'open')
  t.check(task, 'no open review for 05')
  await click(page.locator('button', { hasText: /Review queue/ }))
  await review.waitFor()
  await pick(task.documentName)
  await click(review.locator('button.tab', { hasText: 'Details' }))
  const input = review.locator('input[placeholder^="Correct payment_date"]')
  t.check(await input.count(), 'payment_date is not a correctable field')
  await input.fill('20/07/2026')
  await review.locator('textarea[placeholder^="Justification"]').fill('Payment date confirmed with the issuer RI: 20/07/2026 (e2e test).')
  await click(review.locator('button', { hasText: 'Apply corrections & revalidate' }))
  const after = await waitFor(async () => { const x = await taskOf(run2.id, task.id); return x?.corrections?.length ? x : null }, { timeout: 60_000, what: 'revalidation' })
  const rec = (await api(`/api/executions/${run2.id}`)).records.find((r) => r.documentName.startsWith('05_'))
  t.note(`05: task ${after.status}${after.resolution ? ` (${after.resolution})` : ''} · record ${rec.decision} / ${rec.reviewState} · corrections ${after.corrections.map((c) => `${c.field} ${c.oldValue} → ${c.newValue}`).join(', ')}`)
  await sleep(800)
})
await suite.step(page, 'Reject a record with justification (08, issuer not in golden records)', async (t) => {
  const task = (await api(`/api/reviews?executionId=${run2.id}`)).find((x) => x.documentName.startsWith('08_') && x.status === 'open')
  t.check(task, 'no open review for 08')
  await pick(task.documentName)
  await click(review.locator('button.tab', { hasText: 'Details' }))
  await review.locator('textarea[placeholder^="Justification"]').fill('Rejected: issuer not registered; notice superseded (e2e test).')
  await click(review.locator('button.btn.danger', { hasText: 'Reject' }))
  const after = await waitFor(async () => { const x = await taskOf(run2.id, task.id); return x?.status === 'resolved' ? x : null }, { what: 'rejected' })
  await sleep(800)
  t.note(`08: ${after.resolution} by ${after.resolvedBy}`)
})
await closeModal()

await suite.step(page, 'Cancel a running run', async (t) => {
  await settings({ mode: 'hybrid', doubleCheck: false })
  await click(page.locator('button.tab', { hasText: 'Dashboard' }))
  const id = await startRun(['01_energetica_vale_tiete_dividendo.pdf', '02_banco_meridional_jcp.pdf', '06_petroquimica_litoral_grupamento.pdf', '07_telecom_norte_jcp_SCAN.pdf'])
  const cancel = page.locator('button', { hasText: 'Cancel' })
  await cancel.waitFor({ timeout: 30_000 })
  await sleep(2500)
  await click(cancel)
  const r = await waitRun(id, 10 * 60_000)
  t.check(r.status === 'cancelled', `status ${r.status}`)
  t.note(`${r.records.length} of 4 documents finished before the cancel took effect`)
  await sleep(1500)
})
await closeModal()

await suite.step(page, 'Hybrid without the Copilot double-check: 03 (title/body conflict) goes to a person', async (t) => {
  const id = await startRun(['03_siderurgica_paranaense_proventos.pdf'])
  const r = await waitRun(id, 10 * 60_000)
  t.check(r.status === 'completed', `status ${r.status}`)
  t.check(!r.useCopilot, 'run had Copilot on')
  t.note(`03: ${r.records[0]?.decision} (${r.records[0]?.eventType}) · Copilot off`)
  await closeModal()
})

await settings({ mode: 'hybrid', doubleCheck: true }).catch(() => {})
await suite.step(page, 'Unlink GitHub again', async (t) => {
  t.check((await unlinkGitHub(context, BASE)).ok(), 'unlink failed')
  await page.reload()
  await page.getByText('Link GitHub to use Copilot').waitFor()
  t.check(!(await api('/api/auth/me')).github?.linked, 'GitHub still linked')
})
suite.finish()
await browser.close()
console.log('DONE recheck')
