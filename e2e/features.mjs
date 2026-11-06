// New-features test: welcome tour (recorded demo run), English/Portuguese, resolved-review status, clickable job rows.
// Usage: BASE_URL=http://localhost:<frontend port> node features.mjs
// Needs a running Development environment with the AI worker (the tour's correction re-runs the rules).
// Copilot is not needed (the demo run replays recorded results and calls no model); the e2e Mantis account signs in.
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { RESULTS, Suite, sleep, waitFor, click, signIn, E2E_ACCOUNT } from './lib.mjs'

// E2E_EMAIL: a fresh account for a re-run on the same environment
const ACCOUNT = process.env.E2E_EMAIL ? { ...E2E_ACCOUNT, email: process.env.E2E_EMAIL } : E2E_ACCOUNT

const BASE = process.env.BASE_URL
if (!BASE) throw new Error('Set BASE_URL to the frontend URL')
fs.rmSync(path.join(RESULTS, '3-features.json'), { force: true })
const suite = new Suite('3-features', 'Welcome tour, English/Portuguese, review status, job rows', { area: 'Application' })

const browser = await chromium.launch({ channel: 'msedge', headless: true })
// a fresh profile in a Brazilian browser: the app must open in Portuguese and show the welcome tour
const context = await browser.newContext({ viewport: { width: 1600, height: 940 }, locale: 'pt-BR' })
await signIn(context, BASE, ACCOUNT)
const page = await context.newPage()
page.setDefaultTimeout(20_000)

const url = (p) => new URL(p, BASE).toString()
const api = async (p) => {
  const r = await page.request.get(url(p))
  if (!r.ok()) throw new Error(`GET ${p} → ${r.status()}`)
  return r.json()
}
const post = async (p, data = {}) => {
  const r = await page.request.post(url(p), { headers: { 'X-CAE-Client': 'web' }, data })
  if (!r.ok()) throw new Error(`POST ${p} → ${r.status()} ${await r.text()}`)
  return r.json()
}
const ls = (key) => page.evaluate((k) => localStorage.getItem(k), key)
const ready = async () => { await page.locator('header.titlebar').waitFor(); await sleep(1500) }
const text = (sel) => page.locator(sel).first().evaluate((n) => n.textContent ?? '')

const langBtn = page.locator('[data-tour="lang"]')
const welcome = page.locator('.tour-card.welcome')
const tourCard = page.locator('.tour-layer .tour-card')
const tourTitle = async () => (await tourCard.locator('h3').innerText()).trim()
const tourNext = () => click(tourCard.locator('button.primary').last())
const goldenSelected = async () => {
  const s = page.locator('[data-tour="golden"] select[data-action="run-golden"]')
  return (await s.count()) ? s.evaluate((x) => x.selectedOptions[0]?.textContent ?? '') : ''
}
const details = page.locator('.step-details')
const detailsStage = async () => (await details.locator('strong').first().innerText()).trim()
const closeModal = async () => {
  const btn = page.locator('.modal-header button[aria-label="Close"]').last()
  if (await btn.count()) { await click(btn); await sleep(500) }
}

const DOC = {
  alfa: 'demo_01_alfa_energia_dividendo.pdf',
  beta: 'demo_02_beta_siderurgia_proventos.pdf',
  gama: 'demo_03_gama_varejo_dividendo_datas.pdf',
}
const EXPECTED = { [DOC.alfa]: 'AUTO_APPROVED', [DOC.beta]: 'APPROVED_WITH_NOTES', [DOC.gama]: 'HUMAN_REVIEW' }
const row = (doc) => page.locator(`table.matrix tr[data-doc="${doc}"]`)
const resultText = async (doc) => (await row(doc).locator('td').last().innerText()).trim()
const routeClass = async (doc) => (await row(doc).locator('[data-stage="route"]').getAttribute('class')) ?? ''
const useRun = async (id) => { await page.evaluate((x) => localStorage.setItem('cae.currentRun', x), id); await page.reload(); await ready() }

// ------------------------------------------------------------------ A. first visit
suite.startSection('First visit: language and welcome tour',
  'A new user on a Portuguese browser: the interface follows the browser language and the welcome tour offers a guided demo or a skip.')
await suite.step(page, 'Fresh pt-BR browser: the app opens in Portuguese with the welcome card', async (t) => {
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  await welcome.waitFor()
  t.check((await langBtn.innerText()).includes('PT'), 'language button does not show PT')
  t.actual(`Language button: "${(await langBtn.innerText()).trim()}"`)
  t.check((await welcome.innerText()).includes('Bem-vindo'), 'welcome card is not in Portuguese')
  t.check(/Documentos/.test(await text('[data-tour="documents"]')), 'documents panel is not in Portuguese')
  t.actual(`Welcome card: "${(await welcome.innerText()).replace(/\s+/g, ' ').slice(0, 80)}" · documents panel in Portuguese`)
  t.check(await welcome.locator('button', { hasText: 'Pular' }).count() === 1, 'no "Pular" (skip) button')
  t.actual('"Pular" (skip) button shown')
}, {
  steps: ['Open the app in a fresh pt-BR browser profile (signed in)', 'Wait for the header and the welcome card'],
  expected: 'The interface is in Portuguese: the language button shows PT, the welcome card says "Bem-vindo", the documents panel reads "Documentos" and the card has one "Pular" (skip) button.',
})
await suite.step(page, 'Skip the tour: it does not come back on reload', async (t) => {
  await click(welcome.locator('button', { hasText: 'Pular' }))
  await welcome.waitFor({ state: 'detached' })
  t.check(await ls('cae.tourDone') === '1', 'cae.tourDone was not saved')
  t.actual(`Welcome card closed · cae.tourDone = ${await ls('cae.tourDone')}`)
  await page.reload()
  await ready()
  t.check(await welcome.count() === 0, 'the welcome card came back after skipping')
  t.actual(`Welcome cards after reload: ${await welcome.count()}`)
}, {
  steps: ['Click "Pular" on the welcome card', 'Reload the page'],
  expected: 'The welcome card closes, localStorage cae.tourDone is "1" and the card does not appear again after the reload.',
})

// ------------------------------------------------------------------ B. language
suite.startSection('English / Portuguese', 'The globe button in the header switches the whole interface; the choice is kept across reloads.')
await suite.step(page, 'Switch to English (kept after reload)', async (t) => {
  await click(langBtn)
  await sleep(800)
  t.check((await langBtn.innerText()).includes('EN'), 'language button does not show EN')
  t.check(await ls('cae.lang') === 'en', `cae.lang = ${await ls('cae.lang')}`)
  t.actual(`Language button: "${(await langBtn.innerText()).trim()}" · cae.lang = ${await ls('cae.lang')}`)
  await page.reload()
  await ready()
  const docs = await text('[data-tour="documents"]')
  t.check(/Documents/.test(docs) && !/Documentos/.test(docs), 'documents panel is not in English after reload')
  t.actual(`Documents panel after reload: "${docs.replace(/\s+/g, ' ').trim().slice(0, 60)}"`)
  t.check(await page.locator('button[title="Welcome tour"]').count() === 1, 'tour button title not in English')
  t.actual('Tour button title: "Welcome tour"')
}, {
  steps: ['Click the globe (language) button in the header', 'Reload the page'],
  expected: 'The language button shows EN and cae.lang is "en"; after the reload the documents panel reads "Documents" (not "Documentos") and the tour button is titled "Welcome tour".',
})
await suite.step(page, 'Switch back to Portuguese', async (t) => {
  await click(langBtn)
  await sleep(800)
  t.check(await ls('cae.lang') === 'pt', `cae.lang = ${await ls('cae.lang')}`)
  t.actual(`cae.lang = ${await ls('cae.lang')}`)
  t.check(/Documentos/.test(await text('[data-tour="documents"]')), 'documents panel is not in Portuguese')
  t.actual(`Documents panel: "${(await text('[data-tour="documents"]')).replace(/\s+/g, ' ').trim().slice(0, 60)}"`)
  t.note(`header: ${(await page.locator('header.titlebar').innerText()).replace(/\s+/g, ' ').slice(0, 120)}`)
}, {
  steps: ['Click the globe (language) button again'],
  expected: 'cae.lang becomes "pt" and the documents panel reads "Documentos".',
})
await suite.step(page, 'Tour texts follow the language (Portuguese welcome card)', async (t) => {
  await click(page.locator('[data-tour="tour"]'))
  await welcome.waitFor()
  t.check((await welcome.innerText()).includes('Começar o tour'), 'start button not in Portuguese')
  t.actual('Welcome card shows "Começar o tour"')
  await click(welcome.locator('button', { hasText: 'Pular' }))
  await welcome.waitFor({ state: 'detached' })
  await click(langBtn)
  await sleep(800)
  t.check(await ls('cae.lang') === 'en', 'could not switch back to English for the next sections')
  t.actual(`Tour skipped · cae.lang = ${await ls('cae.lang')}`)
}, {
  shot: false,
  steps: ['Click the tour (?) button in the header', 'Click "Pular" on the welcome card', 'Click the globe button to switch back to English'],
  expected: 'The welcome card is in Portuguese (start button "Começar o tour"); after skipping and switching, cae.lang is "en".',
})

// ------------------------------------------------------------------ C. welcome tour
suite.startSection('Welcome tour with the demo run',
  'Replay of a recorded run of 3 fictional notices against their own golden records (auto-approved, approved with notes, human review) as a new execution of the account\'s "Welcome tour" run, a guided human review and the return to the run selected before.')
let demoRunId
let demoExecId
let runBefore
let goldenBefore
await suite.step(page, 'Start the tour from the ? button: a demo execution is created in the "Welcome tour" run', async (t) => {
  goldenBefore = await goldenSelected()
  runBefore = await ls('cae.currentRun')
  t.note(`run selected before: ${runBefore ?? 'none'} · golden records selected before: ${goldenBefore || 'none'}`)
  const lastBefore = Object.fromEntries((await api('/api/runs')).map((r) => [r.id, r.lastExecution?.id]))
  await click(page.locator('[data-tour="tour"]'))
  await welcome.waitFor()
  await click(welcome.locator('button.primary'))
  await page.locator('.tour-layer').waitFor({ timeout: 30_000 })
  // the tour selects its own run; the demo is that run's newest execution
  const demo = await waitFor(async () => {
    const id = await ls('cae.currentRun')
    if (!id) return null
    const e = (await api(`/api/runs/${id}`)).executions?.[0]
    return e && e.id !== lastBefore[id] && e.shortId?.startsWith('demo-') ? { runId: id, executionId: e.id } : null
  }, { timeout: 15_000, what: 'demo execution' })
  demoRunId = demo.runId
  demoExecId = demo.executionId
  const run = await api(`/api/executions/${demoExecId}`)
  t.check(run.shortId?.startsWith('demo-'), `execution ${run.shortId} is not a demo execution`)
  t.check(run.runName === 'Welcome tour', `the demo is in run "${run.runName}"`)
  t.check(run.status === 'completed', `demo execution status ${run.status}`)
  t.check(run.records.length === 3, `${run.records.length} records`)
  t.actual(`New execution ${run.shortId} in run "${run.runName}": status ${run.status}, ${run.records.length} records`)
  for (const [doc, decision] of Object.entries(EXPECTED)) {
    const r = run.records.find((x) => x.documentName === doc)
    t.check(r?.decision === decision, `${doc}: ${r?.decision ?? 'no record'} (expected ${decision})`)
  }
  t.actual(`Decisions: ${run.records.map((r) => `${r.documentName.split('_')[2]} ${r.decision}`).join(' · ')}`)
  t.note(`${run.runName} execution #${run.number} (${run.shortId}): ${run.records.map((r) => `${r.documentName.split('_')[2]} ${r.decision}`).join(' · ')}`)
  t.check(/Demo golden records/.test(await goldenSelected()), 'the demo golden records are not selected during the tour')
  t.actual(`Golden records selected during the tour: "${await goldenSelected()}"`)
}, {
  steps: ['Note the run and golden records selected before', 'GET /api/runs (last execution of each run)', 'Click the tour (?) button and then the welcome card\'s start button', 'Wait for the tour layer and for a new demo execution in the run the tour selects', 'GET /api/executions/{id} for that execution'],
  expected: 'A new execution with a "demo-" short id is created in the "Welcome tour" run, status completed, with 3 records: Alfa AUTO_APPROVED, Beta APPROVED_WITH_NOTES, Gama HUMAN_REVIEW; the "Demo golden records" are selected.',
})
await suite.step(page, 'The demo execution calls no model and adds no AI usage to telemetry', async (t) => {
  const s = await api(`/api/telemetry/summary?executionId=${demoExecId}`)
  t.check((s.usage.total.calls ?? 0) === 0 && (s.usage.total.aiCredits ?? 0) === 0, `usage recorded: ${JSON.stringify(s.usage.total)}`)
  t.actual(`Telemetry: ${s.documents.total} documents, ${s.usage.total.calls ?? 0} model calls, ${s.usage.total.aiCredits ?? 0} AI credits`)
  t.note(`telemetry for the demo execution: ${s.documents.total} documents, ${s.usage.total.calls} model calls, ${s.usage.total.aiCredits} AI credits`)
}, {
  shot: false,
  steps: ['GET /api/telemetry/summary?executionId={demo execution}'],
  expected: 'The demo execution records 0 model calls and 0 AI credits.',
})

const TOTAL = 15
for (let i = 1; i <= 10; i++) {
  await suite.step(page, `Tour step ${i}/${TOTAL}`, async (t) => {
    await sleep(1200)
    const title = await tourTitle()
    suite.section.steps.at(-1).name = `Tour step ${i}/${TOTAL}: ${title}`
    t.check(await page.locator('.tour-hole').count() === 1, `spotlight target not found for "${title}"`)
    t.actual(`Tour card: "${title}" · spotlight shown`)
    if (i === 7) {
      t.check(await details.count() === 1, 'the tour did not open the step details')
      t.check((await details.innerText()).includes(DOC.beta), 'step details are not for the Beta notice')
      t.actual(`Step details open for ${DOC.beta}`)
    }
    if (i === 10) {
      t.check((await page.locator('.modal').innerText()).includes('demo_03'), 'the review modal is not open on the Gama notice')
      t.actual('Review modal open on demo_03 (Gama)')
    }
  }, {
    steps: [`Wait for tour step ${i}/${TOTAL}`, 'Read the tour card title and look for the spotlight'],
    expected: i === 7
      ? 'The spotlight highlights the step\'s target and the tour has opened the step details for the Beta notice.'
      : i === 10
        ? 'The spotlight highlights the step\'s target and the review modal is open on the Gama notice (demo_03).'
        : 'The spotlight highlights the step\'s target on the page.',
  })
  await tourNext()
}
await suite.step(page, 'Tour step 11/15: "Do it for me" corrects the Gama payment date', async (t) => {
  await sleep(1200)
  t.check(await page.locator('.tour-hole').count() === 1, 'spotlight target not found (review input)')
  const doIt = tourCard.locator('button', { hasText: 'Do it for me' })
  t.check(await doIt.count() === 1, 'no "Do it for me" button')
  await click(doIt)
  await waitFor(async () => (await tourTitle()) === 'Resolved', { timeout: 180_000, interval: 1000, what: 'the correction to finish' })
  const tasks = await api(`/api/reviews?executionId=${demoExecId}`)
  const task = tasks.find((x) => x.recordId?.startsWith('demo_03'))
  t.check(task?.status === 'resolved', `review task status ${task?.status}`)
  const c = task.corrections?.find((x) => x.field === 'payment_date')
  t.check(c?.newValue === '31/08/2026', `payment_date correction: ${JSON.stringify(c)}`)
  const rec = (await api(`/api/executions/${demoExecId}`)).records.find((r) => r.documentName === DOC.gama)
  t.check(rec.reviewState === 'approved_by_human', `record review state ${rec.reviewState}`)
  t.actual(`Review task ${task.status} (${task.resolution}) · payment_date ${c.oldValue} → ${c.newValue}`)
  t.actual(`Gama record: ${rec.decision} / ${rec.reviewState}`)
  t.note(`task ${task.status} (${task.resolution}) · payment_date ${c.oldValue} → ${c.newValue} · record ${rec.decision} / ${rec.reviewState}`)
}, {
  steps: ['Wait for tour step 11/15 (review input highlighted)', 'Click "Do it for me" on the tour card', 'Wait (up to 3 min) for the tour card titled "Resolved"', 'GET /api/reviews?executionId={demo} and GET /api/executions/{demo}'],
  expected: 'The Gama review task is resolved with a payment_date correction to 31/08/2026 and the Gama record\'s review state is approved_by_human.',
})
for (let i = 12; i <= TOTAL; i++) {
  await suite.step(page, `Tour step ${i}/${TOTAL}`, async (t) => {
    await sleep(1200)
    const title = await tourTitle()
    suite.section.steps.at(-1).name = `Tour step ${i}/${TOTAL}: ${title}`
    t.actual(`Tour card: "${title}"`)
    if (i === 12) {
      t.check((await resultText(DOC.gama)).includes('Human review · approved'), `Gama result: ${await resultText(DOC.gama)}`)
      t.actual(`Gama result: "${await resultText(DOC.gama)}"`)
    }
    if (i < TOTAL) {
      t.check(await page.locator('.tour-hole').count() === 1, `spotlight target not found for "${title}"`)
      t.actual('Spotlight shown')
    }
  }, {
    steps: [`Wait for tour step ${i}/${TOTAL}`, 'Read the tour card title and look for the spotlight'],
    expected: i === 12
      ? 'The Gama row\'s Result shows "Human review · approved" and the spotlight highlights the step\'s target.'
      : i < TOTAL
        ? 'The spotlight highlights the step\'s target on the page.'
        : 'The last tour card is shown.',
  })
  if (i < TOTAL) await tourNext()
}
await suite.step(page, 'Finish: the tour closes and the run selected before (with its golden records) is selected again', async (t) => {
  t.check((await tourCard.locator('button.primary').last().innerText()).includes('Finish'), 'last step has no Finish button')
  t.actual('Last tour card has a "Finish" button')
  await tourNext()
  await page.locator('.tour-layer').waitFor({ state: 'detached' })
  await sleep(800)
  const runAfter = await ls('cae.currentRun')
  const after = await goldenSelected()
  t.actual(`Tour closed · run after: ${runAfter ?? 'none'} (before: ${runBefore ?? 'none'}, Welcome tour run: ${demoRunId}) · golden records after: "${after || 'none'}"`)
  if (runBefore && runBefore !== demoRunId) {
    t.check(runAfter === runBefore, `run after the tour: ${runAfter} (before: ${runBefore})`)
    t.check(after === goldenBefore, `golden records after the tour: ${after} (before: ${goldenBefore})`)
  } else {
    t.check(runAfter === demoRunId, `run after the tour: ${runAfter} (expected the "Welcome tour" run ${demoRunId})`)
    t.note(runBefore ? 'the "Welcome tour" run was already selected before the tour' : 'no run was selected before the tour: the "Welcome tour" run stays selected')
  }
  t.check(await ls('cae.tourDone') === '1', 'cae.tourDone not set')
  t.actual(`cae.tourDone = ${await ls('cae.tourDone')}`)
}, {
  steps: ['Check the last tour card has a "Finish" button', 'Click "Finish"', 'Read the selected run (cae.currentRun) and golden records'],
  expected: 'The tour layer closes and cae.tourDone is "1"; the run and golden records selected before the tour are selected again (or the "Welcome tour" run stays selected when no other run was selected before).',
})

// ------------------------------------------------------------------ D. review status & job rows
suite.startSection('Review status and job rows',
  'Results follow the human decision, the Result column is a plain badge, rows and phase cells open the details, and every details panel opens the full result.')
await suite.step(page, 'Result and Route follow the resolved review (approved)', async (t) => {
  if (await ls('cae.currentRun') !== demoRunId) await useRun(demoRunId)
  await row(DOC.alfa).waitFor()
  t.check((await resultText(DOC.alfa)).includes('Auto-approved'), `Alfa: ${await resultText(DOC.alfa)}`)
  t.check((await resultText(DOC.beta)).includes('Approved w/ notes'), `Beta: ${await resultText(DOC.beta)}`)
  t.check((await resultText(DOC.gama)).includes('Human review · approved'), `Gama: ${await resultText(DOC.gama)}`)
  t.actual(`Result column: Alfa "${await resultText(DOC.alfa)}" · Beta "${await resultText(DOC.beta)}" · Gama "${await resultText(DOC.gama)}"`)
  t.check((await routeClass(DOC.gama)).includes('success'), `Gama route cell: ${await routeClass(DOC.gama)}`)
  t.actual(`Gama Route cell class: "${await routeClass(DOC.gama)}"`)
  t.check(await page.locator('table.matrix tbody td:last-child button').count() === 0, 'the Result column still has buttons')
  t.actual(`Buttons in the Result column: ${await page.locator('table.matrix tbody td:last-child button').count()}`)
}, {
  steps: ['Select the "Welcome tour" run if needed', 'Read the Result and Route cells of the three demo rows'],
  expected: 'Results: Alfa "Auto-approved", Beta "Approved w/ notes", Gama "Human review · approved"; the Gama Route cell is green (success) and the Result column has no buttons.',
})
await suite.step(page, 'Documents panel lists the run\'s notices with their state in the run', async (t) => {
  const items = page.locator('[data-tour="documents"] li.file-item')
  for (const doc of Object.values(DOC)) {
    const state = await page.locator(`[data-tour="documents"] li.file-item[data-document="${doc}"]`).getAttribute('data-state', { timeout: 5000 }).catch(() => null)
    t.check(state === 'executed', `${doc}: state ${state}`)
    t.actual(`${doc}: ${state}`)
  }
  t.note(`${await items.count()} document(s) in the "Welcome tour" run`)
}, {
  steps: ['Read the documents panel entries of the three demo notices (data-state)'],
  expected: 'The three demo notices (Alfa, Beta, Gama) are listed with state "executed".',
})
await suite.step(page, 'Click blank space in a row: Route details', async (t) => {
  await click(row(DOC.alfa).locator('td.doc'))
  await details.waitFor()
  t.check(await detailsStage() === 'Route', `details opened on ${await detailsStage()}`)
  t.actual(`Details opened on stage "${await detailsStage()}"`)
  t.check((await details.innerText()).includes(DOC.alfa), 'details are not for the clicked document')
  t.check(await details.locator('[data-tour="open-result"]').count() === 1, 'no "Open result" button')
  t.actual(`Details for ${DOC.alfa} with an "Open result" button`)
}, {
  steps: ['Click the document cell (blank space) of the Alfa row'],
  expected: 'The step details open on the Route stage for the Alfa notice, with an "Open result" button.',
})
await suite.step(page, 'Click a phase cell: that phase\'s details', async (t) => {
  await click(row(DOC.beta).locator('[data-stage="classify"]'))
  await sleep(500)
  t.check(await detailsStage() === 'Classify', `details opened on ${await detailsStage()}`)
  t.actual(`Details opened on stage "${await detailsStage()}"`)
  t.check((await details.innerText()).includes(DOC.beta), 'details are not for the clicked document')
  t.check(await details.locator('[data-tour="open-result"]').count() === 1, 'no "Open result" button')
  t.actual(`Details for ${DOC.beta} with an "Open result" button`)
}, {
  steps: ['Click the Classify phase cell of the Beta row'],
  expected: 'The step details switch to the Classify stage for the Beta notice, with an "Open result" button.',
})
await suite.step(page, '"Open result" in the details opens the full result', async (t) => {
  await click(details.locator('[data-tour="open-result"]'))
  const modal = page.locator('.modal').last()
  await modal.waitFor()
  await sleep(1000)
  const body = await modal.innerText()
  t.check(body.includes('demo_02'), 'the result modal is not for the Beta notice')
  t.actual(`Result modal: "${body.split('\n').filter(Boolean).slice(0, 2).join(' · ').slice(0, 120)}"`)
  t.note(body.split('\n').filter(Boolean).slice(0, 3).join(' · '))
}, {
  steps: ['Click "Open result" in the step details', 'Wait for the modal'],
  expected: 'A modal opens with the full result of the Beta notice (demo_02).',
})
await closeModal()
await suite.step(page, 'Rejected review: Result shows "Human review · rejected" and Route turns red', async (t) => {
  const demo = await post('/api/demo/run')
  const task = (await api(`/api/reviews?executionId=${demo.id}`)).find((x) => x.status === 'open')
  t.check(task, 'the second demo execution has no open review')
  t.actual(`Second demo execution ${demo.shortId}: open review ${task.id}`)
  await post(`/api/reviews/${task.id}/resolve`, { action: 'reject', justification: 'e2e: rejected to check the status label' })
  await useRun(demo.runId)
  await row(DOC.gama).waitFor()
  t.check((await resultText(DOC.gama)).includes('Human review · rejected'), `Gama: ${await resultText(DOC.gama)}`)
  t.check((await routeClass(DOC.gama)).includes('failed'), `Gama route cell: ${await routeClass(DOC.gama)}`)
  t.actual(`Gama result: "${await resultText(DOC.gama)}" · Route cell class: "${await routeClass(DOC.gama)}"`)
  t.note(`second demo execution #${demo.number} (${demo.shortId}) of run ${demo.runId}: review ${task.id} rejected`)
}, {
  steps: ['POST /api/demo/run (second demo execution)', 'GET /api/reviews?executionId={id} and take the open review', 'POST /api/reviews/{id}/resolve with action "reject"', 'Select the demo run and read the Gama row'],
  expected: 'The second demo execution has an open review; after rejecting it the Gama Result shows "Human review · rejected" and its Route cell is red (failed).',
})
await suite.step(page, 'Statuses in Portuguese', async (t) => {
  await click(langBtn)
  await sleep(1000)
  await row(DOC.gama).waitFor()
  t.check((await resultText(DOC.gama)).includes('Revisão humana · rejeitado'), `Gama: ${await resultText(DOC.gama)}`)
  t.check((await resultText(DOC.alfa)).includes('Aprovado automaticamente'), `Alfa: ${await resultText(DOC.alfa)}`)
  t.check((await resultText(DOC.beta)).includes('Aprovado com ressalvas'), `Beta: ${await resultText(DOC.beta)}`)
  t.actual(`Result column: Alfa "${await resultText(DOC.alfa)}" · Beta "${await resultText(DOC.beta)}" · Gama "${await resultText(DOC.gama)}"`)
}, {
  steps: ['Click the globe button to switch to Portuguese', 'Read the Result cells of the three demo rows'],
  expected: 'Results in Portuguese: Gama "Revisão humana · rejeitado", Alfa "Aprovado automaticamente", Beta "Aprovado com ressalvas".',
})
await click(langBtn)
await sleep(500)

suite.finish()
await browser.close()
const steps = suite.data.sections.flatMap((s) => s.steps)
console.log(`\n${steps.filter((s) => s.status === 'pass').length}/${steps.length} passed, ${steps.filter((s) => s.status === 'fail').length} failed`)
