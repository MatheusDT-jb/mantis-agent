// Environment up/down checks. Run after each start-script switch:
//   BASE_URL=... START_LOG=<start.ps1 log> node env.mjs <phase>
// Phases: initial | initial-restart | clean-again | copilot-models | prod
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { REPO, ROOT, RESULTS, Suite, sleep, waitFor, click, press, englishNoTour, signIn, linkGitHub, unlinkGitHub } from './lib.mjs'

const BASE = process.env.BASE_URL
const phase = process.argv[2]
const readLog = (p) => {
  if (!p || !fs.existsSync(p)) return ''
  const buf = fs.readFileSync(p)
  // PowerShell's `*>` redirection writes UTF-16LE
  return (buf[0] === 0xff && buf[1] === 0xfe) || buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8')
}
const startLog = readLog(process.env.START_LOG)
const STATE = path.join(RESULTS, 'env-state.json')
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {}
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 2))

const suite = new Suite('2-env', 'Environment up/down (start scripts, persistence, Production-style)')
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const page = await browser.newPage({ viewport: { width: 1600, height: 940 } })
await englishNoTour(page.context())
page.setDefaultTimeout(20_000)
const api = async (p) => {
  const r = await page.request.get(new URL(p, BASE).toString())
  if (!r.ok()) throw new Error(`GET ${p} → ${r.status()}`)
  return (r.headers()['content-type'] ?? '').includes('json') ? r.json() : r.text()
}
const postJson = async (p, data) => {
  const r = await page.request.post(new URL(p, BASE).toString(), { data, headers: { 'X-CAE-Client': 'web' } })
  if (!r.ok()) throw new Error(`POST ${p} → ${r.status()} ${await r.text()}`)
  return r.json()
}
const docCount = () => page.locator('li.file-item').count()
const stopped = () => (startLog.match(/Stopping the running environment \((.+?)\)\.\.\./) ?? [])[1]
const currentRun = () => page.evaluate(() => localStorage.getItem('cae.currentRun'))
const useRun = async (id) => { await page.evaluate((x) => localStorage.setItem('cae.currentRun', x), id); await page.reload(); await page.locator('header.titlebar').waitFor(); await sleep(1500) }
// Documents belong to a run (planning/13): selects a run that has `file` (the selected one when it does) and returns its detail
async function runWith(file) {
  const cur = await currentRun()
  const ids = [...new Set([cur, ...(await api('/api/runs')).map((r) => r.id)].filter(Boolean))]
  for (const id of ids) {
    const run = await api(`/api/runs/${id}`).catch(() => null)
    if (!run?.documents?.some((d) => d.fileName === file)) continue
    if (id !== cur) await useRun(id)
    return run
  }
  throw new Error(`no run has ${file}`)
}

async function open() {
  await waitFor(() => signIn(page.context(), BASE), { timeout: 180_000, what: 'sign-in (backend up)' })
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  await waitFor(async () => (await page.locator('footer').innerText()).includes('AI worker ok'), { timeout: 180_000, what: 'AI worker ok' })
}

async function runOne(file, timeout = 15 * 60_000) {
  const run = await runWith(file)
  const items = page.locator('li.file-item')
  const n = await items.count()
  for (let i = 0; i < n; i++) {
    const it = items.nth(i)
    const want = (await it.locator('.name').innerText()).trim() === file
    if ((await it.locator('input[type=checkbox]').isChecked()) !== want) await click(it.locator('input[type=checkbox]'))
  }
  const before = run.executions[0]?.id
  await click(page.locator('button[data-action="execute-run"]'))
  const id = await waitFor(async () => { const x = (await api(`/api/runs/${run.id}`)).executions[0]?.id; return x && x !== before ? x : null }, { timeout: 30_000, what: 'execution start' })
  return waitFor(async () => { const r = await api(`/api/executions/${id}`); return ['completed', 'failed', 'cancelled'].includes(r.status) ? r : null }, { timeout, interval: 5000, what: 'execution end' })
}

const closeModal = async () => { const b = page.locator('.modal-header button[aria-label="Close"]').last(); if (await b.count()) { await click(b); await sleep(400) } }

if (phase === 'initial') {
  suite.startSection('Switch to Development · Initial data', 'start.ps1 -Mode Dev -Data Initial: stops the running environment first, then starts with persistent data/.')
  await suite.step(page, 'Start script stopped the previous environment and started Initial data', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    t.note(`stopped: ${stopped()}`)
    const s = await api('/api/status')
    t.check(s.mode === 'Dev' && s.data === 'Initial', `${s.mode}/${s.data}`)
    t.check((await page.locator('footer').innerText()).includes('initial data'), 'status bar does not show "initial data"')
  })
  await suite.step(page, 'Seeded or persisted data: a run with the sample documents and the default golden records', async (t) => {
    const runs = await api('/api/runs')
    const docs = runs.reduce((n, r) => n + r.documents, 0)
    const golden = await api('/api/golden-sets')
    t.check(docs > 0, 'no run with documents')
    t.check(golden.some((g) => g.isActive), 'no default golden set')
    state.initialDocs = docs
    t.note(`${runs.length} run(s): ${runs.map((r) => `${r.name} (${r.documents} docs)`).join(', ')} · golden sets: ${golden.map((g) => `${g.name} v${g.version}${g.isActive ? ' (default)' : ''}`).join(', ')}`)
  })
  await suite.step(page, 'Run without Copilot (GitHub not linked): local models only', async (t) => {
    const r = await runOne('01_energetica_vale_tiete_dividendo.pdf')
    t.check(r.status === 'completed', `execution ${r.status}`)
    state.initialRun = r.runId
    state.initialExecution = r.id
    await closeModal()
    t.note(`01: ${r.records[0]?.decision} (${r.records[0]?.eventType}) · ${r.runName} execution #${r.number} · Copilot ${r.useCopilot ? 'on' : 'off'}`)
  })
  saveState()
}

if (phase === 'initial-restart') {
  suite.startSection('Restart Initial data: persistence', 'Restarting the same profile keeps runs, their documents, executions and results.')
  await suite.step(page, 'Documents and previous executions survive a restart', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    const runs = await api('/api/runs')
    const docs = runs.reduce((n, r) => n + r.documents, 0)
    t.check(docs === state.initialDocs, `documents ${docs}, before restart ${state.initialDocs}`)
    t.check(runs.some((r) => r.id === state.initialRun), 'previous run missing')
    const run = await api(`/api/runs/${state.initialRun}`)
    t.check(run.executions.some((e) => e.id === state.initialExecution), 'previous execution missing')
    t.note(`${docs} documents · ${runs.length} runs (previous run ${run.name}: ${run.executions.length} execution(s), ${state.initialExecution} present)`)
  })
  await suite.step(page, 'Telemetry keeps the history', async (t) => {
    await click(page.locator('button[title="Telemetry"]'))
    await page.locator('.kpi-grid').waitFor()
    await sleep(1000)
    const s = await api('/api/telemetry/summary')
    t.check(s.documents.processed > 0, 'no processed documents')
    t.note(`processed ${s.documents.processed} · AI calls ${s.usage.total.calls}`)
  })
  await closeModal()
}

if (phase === 'clean-again') {
  suite.startSection('Back to Development · No data', 'The No-data profile is recreated at every start: everything from the test is gone.')
  await suite.step(page, 'Fresh, empty environment', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    const s = await api('/api/status')
    t.check(s.data === 'Clean', `data ${s.data}`)
    t.check((await api('/api/runs')).length === 0, 'runs not empty')
    t.check((await api('/api/runs?archived=true')).length === 0, 'archived runs not empty')
    t.check((await api('/api/golden-sets')).length === 0, 'golden sets not empty')
    t.check(await page.locator('[data-testid="no-run"]').count() > 0, 'empty state (no run) not shown')
  })
}

if (phase === 'copilot-models') {
  // Re-test after wiring the profile: replaces the section recorded before the fix (kept in the same place).
  const title = 'Copilot-only models profile'
  const oldAt = suite.data.sections.findIndex((s) => s.title.startsWith(title))
  if (oldAt >= 0) suite.data.sections.splice(oldAt, 1)
  suite.startSection(`${title} (re-tested after the fix)`,
    'start.ps1 -Models Copilot: no Ollama / Laya are started; only the Copilot-only pipeline can run (machines that cannot run local models).')
  if (oldAt >= 0) suite.data.sections.splice(oldAt, 0, suite.data.sections.pop())
  const post = async (p, data) => page.request.post(new URL(p, BASE).toString(), { data, headers: { 'X-CAE-Client': 'web' } })

  await suite.step(page, 'Environment starts without local models', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    const s = await api('/api/status')
    const w = s.worker ?? {}
    t.note(`status: ${JSON.stringify({ mode: s.mode, data: s.data, models: s.models, worker: w.status, local_models: w.local_models, ollama: w.ollama, ollama_models: w.ollama_models, laya: w.laya?.enabled })}`)
    t.check(s.models === 'Copilot', `backend models profile ${s.models}`)
    t.check(w.status === 'ok' && w.local_models === false, `worker ${w.status}, local_models ${w.local_models}`)
    t.check(!w.laya?.enabled && !w.laya?.loaded, 'Laya enabled/loaded although Copilot-only models were requested')
    t.check((w.ollama_models ?? []).length === 0 && w.model == null, 'worker still reports Ollama models')
    t.check((await page.locator('footer').innerText()).includes('Copilot only'), 'status bar does not show "Copilot only"')
  })

  await suite.step(page, 'Link GitHub for Copilot (fine-grained PAT, API)', async (t) => {
    const token = process.env.COPILOT_GITHUB_TOKEN
    t.check(token, 'COPILOT_GITHUB_TOKEN not set')
    const r = await linkGitHub(page.context(), BASE, token)
    t.check(r.ok(), `GitHub link → ${r.status()}`)
    await page.reload()
    await waitFor(async () => (await page.locator('footer').innerText()).includes('Copilot ready'), { timeout: 60_000, what: 'Copilot ready' })
    t.note(`GitHub ${(await r.json()).me?.github?.login}`)
  })

  await suite.step(page, 'Run settings: Hybrid disabled, Copilot-only selected', async (t) => {
    await press(page.locator('button[aria-label="Run settings"]'))
    const modal = page.locator('.modal', { hasText: 'Run settings' })
    await modal.waitFor()
    await sleep(800)
    t.check(await modal.locator('input[name="mode"][value="hybrid"]').isDisabled(), 'Hybrid card is selectable')
    t.check(await modal.locator('input[name="mode"][value="copilot"]').isChecked(), 'Copilot-only is not selected')
    t.check(await modal.getByText('started without local models').count() > 0, 'no explanation shown')
    t.note(`Hybrid tooltip: ${await modal.locator('label.choice-card', { has: page.locator('input[value="hybrid"]') }).getAttribute('title')}`)
  })
  await closeModal()

  await suite.step(page, 'A Hybrid execution requested through the API is rejected', async (t) => {
    const run = await runWith('01_energetica_vale_tiete_dividendo.pdf')
    const doc = run.documents.find((d) => d.fileName === '01_energetica_vale_tiete_dividendo.pdf')
    const r = await post(`/api/runs/${run.id}/executions`, { documents: 'selected', documentIds: [doc.id], useCopilot: true, policyProfile: 'case', pipelineMode: 'hybrid' })
    t.check(r.status() === 400, `expected 400, got ${r.status()}`)
    t.note(`${r.status()}: ${(await r.json()).error}`)
  }, { shot: false })

  await suite.step(page, 'Copilot-only execution completes without any local model call', async (t) => {
    t.note(`button: ${(await page.locator('button[data-action="execute-run"]').innerText()).trim()}`)
    const r = await runOne('01_energetica_vale_tiete_dividendo.pdf')
    t.check(r.status === 'completed', `execution ${r.status}${r.error ? ': ' + r.error : ''}`)
    t.check(r.pipelineMode === 'copilot', `pipeline ${r.pipelineMode}`)
    const rec = r.records[0]
    t.check(rec, 'no record')
    const full = await api(`/api/executions/${r.id}/records/${encodeURIComponent(rec.recordId)}`)
    const usage = full.audit?.llm_usage ?? []
    const providers = [...new Set(usage.map((u) => u.provider))]
    t.check(usage.length > 0, 'no AI usage recorded')
    t.check(providers.every((p) => p === 'copilot'), `local providers used: ${providers.join(', ')}`)
    t.note(`01: ${rec.decision} (${rec.eventType}) · providers: ${providers.join(', ')} · ${usage.map((u) => `${u.purpose}×${u.calls}`).join(', ')}`)
    await closeModal()
  })

  await suite.step(page, 'Unlink GitHub', async (t) => {
    const r = await unlinkGitHub(page.context(), BASE)
    t.check(r.ok(), `unlink → ${r.status()}`)
    await page.reload()
    await waitFor(async () => (await page.locator('footer').innerText()).includes('GitHub not linked'), { timeout: 30_000, what: 'GitHub unlinked' })
  })
}

if (phase === 'local-models') {
  const prev = suite.data.sections.findIndex((s) => s.title.startsWith('Back to local models'))
  if (prev >= 0) suite.data.sections.splice(prev, 1)
  suite.startSection('Back to local models (regression check)', 'start.ps1 -Models Local after the Copilot-only profile: Ollama + Laya are back and the Hybrid pipeline runs.')
  await suite.step(page, 'Local models available again', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    const s = await api('/api/status')
    const w = s.worker ?? {}
    t.check(s.models === 'Local' && w.local_models === true, `models ${s.models}, local_models ${w.local_models}`)
    t.check(w.laya?.enabled, 'Laya disabled')
    t.check((w.ollama_models ?? []).length > 0, 'no Ollama models')
    t.check(!(await page.locator('footer').innerText()).includes('Copilot only'), 'status bar still says "Copilot only"')
    t.note(`model ${w.model} · Laya ${w.laya?.model} · Ollama models: ${(w.ollama_models ?? []).join(', ')}`)
  })
  await suite.step(page, 'Run settings: both pipelines offered', async (t) => {
    await press(page.locator('button[aria-label="Run settings"]'))
    const modal = page.locator('.modal', { hasText: 'Run settings' })
    await modal.waitFor()
    await sleep(800)
    t.check(!(await modal.locator('input[name="mode"][value="hybrid"]').isDisabled()), 'Hybrid disabled')
    t.check(await modal.locator('input[name="mode"][value="hybrid"]').isChecked(), 'Hybrid is not the default')
  })
  await closeModal()
  await suite.step(page, 'Hybrid execution (GitHub not linked) completes with local models', async (t) => {
    const r = await runOne('01_energetica_vale_tiete_dividendo.pdf')
    t.check(r.status === 'completed', `execution ${r.status}`)
    t.check((r.pipelineMode ?? 'hybrid') === 'hybrid', `pipeline ${r.pipelineMode}`)
    const rec = r.records[0]
    const full = await api(`/api/executions/${r.id}/records/${encodeURIComponent(rec.recordId)}`)
    const providers = [...new Set((full.audit?.llm_usage ?? []).map((u) => u.provider))]
    t.check(providers.some((p) => p !== 'copilot'), `no local provider used: ${providers.join(', ')}`)
    t.note(`01: ${rec.decision} (${rec.eventType}) · providers: ${providers.join(', ')}`)
    await closeModal()
  })
}

if (phase === 'prod') {
  suite.startSection('Production-style environment (Docker)', 'start.ps1 -Mode Prod: PostgreSQL, SeaweedFS (S3), Ollama container, migrator, nginx on :8088.')
  await suite.step(page, 'Containers up; app served by nginx on :8088', async (t) => {
    await open()
    t.check(stopped(), 'start log does not show the previous environment being stopped')
    const s = await api('/api/status')
    t.check(s.mode === 'Prod', `mode ${s.mode}`)
    t.note(`DB ${s.db} · blob ${s.blob} · worker ${s.worker?.status} · model ${s.worker?.model}`)
  })
  await suite.step(page, 'Upload a notice and the golden records (PostgreSQL + S3)', async (t) => {
    // documents go into a run: the selected one, else the most recent, else a new one
    const runs = await api('/api/runs')
    const cur = await currentRun()
    const run = runs.find((r) => r.id === cur) ?? runs[0] ?? await postJson('/api/runs', { name: 'Production-style check' })
    if (run.id !== cur) await useRun(run.id)
    if (!(await api('/api/golden-sets')).some((g) => g.isActive)) {
      await page.locator('input[type=file][accept*="csv"]:not([multiple])').setInputFiles(path.join(REPO, 'golden_records', 'golden records.csv'))
      await click(page.locator('button[data-action="save-golden"]'))
      await waitFor(async () => (await api('/api/golden-sets')).some((g) => g.isActive), { what: 'golden records saved' })
    }
    if (!(await api(`/api/runs/${run.id}/documents`)).some((d) => d.fileName.startsWith('02_'))) {
      await page.locator('input[type=file][multiple]').setInputFiles(path.join(REPO, 'documents', '02_banco_meridional_jcp.pdf'))
    }
    await waitFor(async () => (await docCount()) > 0, { what: 'document listed' })
    t.check((await api('/api/golden-sets')).some((g) => g.isActive), 'no default golden set')
    const detail = await api(`/api/runs/${run.id}`)
    t.check(detail.golden, 'the run has no golden set')
    t.note(`run ${detail.name} · golden ${detail.golden?.name} v${detail.golden?.version} · ${detail.documents.length} document(s)`)
  })
  await suite.step(page, 'PDF preview served from S3 (pdf.js worker via nginx)', async (t) => {
    await press(page.locator('button[aria-label="Preview 02_banco_meridional_jcp.pdf"]'))
    await waitFor(async () => page.locator('.pdf-pages canvas').evaluate((c) => c.width > 0), { timeout: 60_000, what: 'PDF page' })
    t.check(true, '')
  })
  await click(page.locator('button[aria-label="Close preview"]')).catch(() => {})
  await suite.step(page, 'Run in containers (no Copilot)', async (t) => {
    const r = await runOne('02_banco_meridional_jcp.pdf', 30 * 60_000)
    t.check(r.status === 'completed', `run ${r.status}: ${r.message ?? ''}`)
    await closeModal()
    t.note(`02: ${r.records[0]?.decision} (${r.records[0]?.eventType})`)
  })
}

if (phase === 'back-to-dev') {
  suite.startSection('From Production-style back to Development', 'The start script removes the labelled Production-style containers (volumes, i.e. data, are kept) and starts Development · Initial data, left running for the user.')
  await suite.step(page, 'Production-style containers removed; Development · Initial data running', async (t) => {
    await open()
    t.check(/[1-9]\d* container/.test(stopped() ?? ''), `start log: ${stopped()}`)
    const { execSync } = await import('node:child_process')
    const left = execSync('docker ps -q --filter label=cae.app=corporate-actions-agent').toString().trim()
    const volumes = execSync('docker volume ls -q').toString().split(/\s+/).filter((v) => v.startsWith('cae-'))
    t.check(left === '', `labelled containers still running: ${left}`)
    t.check(volumes.includes('cae-pg-data') && volumes.includes('cae-s3-data'), 'data volumes were removed')
    const s = await api('/api/status')
    t.check(s.mode === 'Dev' && s.data === 'Initial', `${s.mode}/${s.data}`)
    t.note(`stopped: ${stopped()} · volumes kept: ${volumes.join(', ')}`)
  })
}

suite.finish()
await browser.close()
console.log('DONE', phase)
