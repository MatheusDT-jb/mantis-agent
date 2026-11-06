// Full UI test of Mantis (Development environment, "No data" profile).
// Usage: BASE_URL=http://localhost:<frontend port> node app.mjs
// Opens a visible Edge window, signs in the e2e account, waits for the user to link GitHub (Copilot), then exercises every feature.
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import { ROOT, REPO, Suite, sleep, waitFor, click, press, englishNoTour, signIn, linkGitHub, unlinkGitHub, HEADLESS, E2E_ACCOUNT } from './lib.mjs'

// E2E_EMAIL: a fresh account for a re-run on the same environment (the suite expects an account with no data yet)
const ACCOUNT = process.env.E2E_EMAIL ? { ...E2E_ACCOUNT, email: process.env.E2E_EMAIL } : E2E_ACCOUNT

const BASE = process.env.BASE_URL
if (!BASE) throw new Error('Set BASE_URL to the frontend URL')
const FIX = path.join(ROOT, 'fixtures')
const DOCS = path.join(REPO, 'documents')
const PDFS = fs.readdirSync(DOCS).filter((f) => f.endsWith('.pdf')).sort()
const EXPECTED = JSON.parse(fs.readFileSync(path.join(REPO, 'ai-worker', 'tests', 'eval', 'expected', 'expected.json'), 'utf8'))
const EXTRA = ['aviso_jcp.docx', 'eventos.xlsx', 'eventos.csv', 'notas.md', 'aviso.html', 'evento.json', 'aviso.eml', 'aviso_scan.png', 'pacote.zip']

const suite = new Suite('1-app', 'Application test (Development · no data)', { area: 'Application' })
const ctx = await chromium.launchPersistentContext(path.join(ROOT, '.profile'), {
  channel: 'msedge', headless: HEADLESS, viewport: { width: 1600, height: 940 }, acceptDownloads: true,
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
await englishNoTour(ctx)
page.setDefaultTimeout(20_000)

const api = async (p) => {
  const r = await page.request.get(new URL(p, BASE).toString())
  if (!r.ok()) throw new Error(`GET ${p} → ${r.status()}`)
  const ct = r.headers()['content-type'] ?? ''
  return ct.includes('json') ? r.json() : r.text()
}
const currentRunId = () => page.evaluate(() => localStorage.getItem('cae.currentRun'))
const closeModal = async () => {
  const btn = page.locator('.modal-header button[aria-label="Close"]').last()
  if (await btn.count()) { await click(btn); await sleep(500) }
}
const docItem = (name) => page.locator('li.file-item').filter({ has: page.locator('.name', { hasText: name }) })
const docCount = () => page.locator('li.file-item').count()

async function selectOnly(names) {
  const items = page.locator('li.file-item')
  const n = await items.count()
  for (let i = 0; i < n; i++) {
    const it = items.nth(i)
    const name = (await it.locator('.name').innerText()).trim()
    const box = it.locator('input[type=checkbox]')
    if ((await box.isChecked()) !== names.includes(name)) await click(box)
  }
}

async function openSettings() {
  await press(page.locator('button[aria-label="Run settings"]'))
  await page.locator('.modal', { hasText: 'Run settings' }).waitFor()
}
async function setSettings({ mode, doubleCheck }) {
  await openSettings()
  const m = page.locator('.modal')
  if (mode) {
    const radio = m.locator(`input[name="mode"][value="${mode}"]`)
    await radio.scrollIntoViewIfNeeded()
    await radio.check({ force: true })
  }
  if (doubleCheck !== undefined) {
    const box = m.locator('.setting, div', { hasText: 'Copilot double-check' }).locator('input[type=checkbox]').last()
    await box.scrollIntoViewIfNeeded()
    if ((await box.isChecked()) !== doubleCheck) await press(box)
    if ((await box.isChecked()) !== doubleCheck) throw new Error('could not set Copilot double-check')
  }
}

async function startRun(names) {
  await selectOnly(names)
  const run = await currentRunId()
  const before = (await api(`/api/runs/${run}`)).executions[0]?.id
  await click(page.locator('button[data-action="execute-run"]'))
  return waitFor(async () => { const id = (await api(`/api/runs/${run}`)).executions[0]?.id; return id && id !== before ? id : null }, { timeout: 30_000, what: 'execution to start' })
}
async function waitRun(id, timeout) {
  return waitFor(async () => {
    const r = await api(`/api/executions/${id}`)
    return ['completed', 'failed', 'cancelled'].includes(r.status) ? r : null
  }, { timeout, interval: 5000, what: `execution ${id} to finish` })
}

// ------------------------------------------------------------------ A. setup & sign-in
suite.startSection('Setup and Copilot sign-in', 'Fresh Development environment ("No data"). The e2e account signs in; the tester links GitHub with a fine-grained PAT.')
await suite.step(page, 'Open the application (signed in, GitHub not linked yet, empty environment)', async (t) => {
  await signIn(ctx, BASE, ACCOUNT)
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  t.check(await page.locator('[data-testid=account-menu]').count() > 0, 'account menu not rendered')
  t.actual(`Account menu rendered (${await page.locator('[data-testid=account-menu]').count()})`)
  t.check(await page.getByText('Link GitHub to use Copilot').count() > 0 || (await page.locator('footer').innerText()).includes('Copilot ready'), 'Copilot panel not rendered')
  t.actual((await page.locator('footer').innerText()).includes('Copilot ready') ? 'Status bar: Copilot ready (GitHub already linked)' : '"Link GitHub to use Copilot" shown')
}, {
  steps: ['Sign in the e2e account through the API (sign up on first use)', 'Open the application', 'Wait for the header'],
  expected: 'The header shows the account menu and the Copilot panel offers "Link GitHub to use Copilot" (or the status bar already says "Copilot ready").',
})
await suite.step(page, 'Link GitHub (Copilot) to the account: a fine-grained PAT from COPILOT_GITHUB_TOKEN, else by hand (up to 60 min)', async (t) => {
  const pat = process.env.COPILOT_GITHUB_TOKEN
  if (pat) {
    const r = await linkGitHub(ctx, BASE, pat)
    t.check(r.ok(), `linking the PAT failed: ${r.status()}`)
    t.actual(`POST /api/github/pat → ${r.status()}`)
    await page.reload()
  }
  await waitFor(async () => (await page.locator('footer').innerText()).includes('Copilot ready'),
    { timeout: pat ? 90_000 : 60 * 60_000, interval: 3000, what: 'GitHub link' })
  t.actual('Status bar: Copilot ready')
  const me = await api('/api/auth/me')
  t.check(me.github?.linked, 'API says GitHub is not linked')
  t.actual(`GET /api/auth/me: GitHub linked=${me.github?.linked} as ${me.github?.login} (${pat ? 'PAT from the environment' : 'linked by the tester'})`)
  t.note(`Signed in as ${me.account.email}; GitHub ${me.github.login} (${pat ? 'PAT from the environment' : 'linked by the tester'}); Copilot ok=${me.copilot?.ok}`)
}, {
  steps: ['If COPILOT_GITHUB_TOKEN is set: POST /api/github/pat with it and reload; otherwise the tester links GitHub by hand', 'Wait for "Copilot ready" in the status bar', 'GET /api/auth/me'],
  expected: 'Linking succeeds (2xx when done through the API), the status bar shows "Copilot ready" and /api/auth/me reports GitHub as linked.',
})

// ------------------------------------------------------------------ B. shell & API
suite.startSection('Application shell and API', 'Header, status bar, theme, API reference and health endpoints.')
await suite.step(page, 'Status bar: Development · no data, AI worker ok, Copilot ready', async (t) => {
  const f = await waitFor(async () => { const x = await page.locator('footer').innerText(); return x.includes('Dev mode') && x.includes('AI worker') ? x : null }, { timeout: 20_000, what: 'status bar' })
  t.check(f.includes('Dev mode') && f.includes('no data'), `status bar: ${f}`)
  t.check(f.includes('AI worker ok'), 'AI worker not ok')
  t.check(f.includes('Copilot ready'), 'Copilot not ready')
  t.actual(`Status bar: "${f.replace(/\s+/g, ' ').trim().slice(0, 160)}"`)
}, {
  steps: ['Wait for the status bar (footer) to show the mode and the AI worker', 'Read the status bar text'],
  expected: 'The status bar shows "Dev mode" with "no data", "AI worker ok" and "Copilot ready".',
})
await suite.step(page, 'API: /api/status (worker, Ollama, Laya)', async (t) => {
  const s = await api('/api/status')
  t.check(s.mode === 'Dev' && s.data === 'Clean', `mode/data ${s.mode}/${s.data}`)
  t.check(s.worker?.status === 'ok', 'worker not ok')
  t.warn(s.worker?.laya?.loaded, 'Laya not loaded')
  t.actual(`mode ${s.mode} · data ${s.data} · worker ${s.worker?.status} · Laya loaded=${!!s.worker?.laya?.loaded}`)
  t.note(`DB ${s.db} · blob ${s.blob} · model ${s.worker?.model} · Laya ${s.worker?.laya?.model} (T=${s.worker?.laya?.temperature})`)
}, {
  shot: false,
  steps: ['GET /api/status'],
  expected: 'mode "Dev", data "Clean", worker status "ok"; the Laya model should be loaded (warning only if not).',
})
await suite.step(page, 'Dark theme', async (t) => {
  await click(page.locator('button[title="Toggle theme"]'))
  await sleep(600)
  t.actual(`Theme: ${await page.evaluate(() => document.documentElement.dataset.theme)}`)
}, {
  steps: ['Click the "Toggle theme" button in the header'],
  expected: 'The interface switches to the dark theme (visual check on the screenshot).',
})
await suite.step(page, 'Back to light theme', async (t) => {
  await click(page.locator('button[title="Toggle theme"]'))
  await sleep(600)
  t.check(await page.evaluate(() => document.documentElement.dataset.theme) === 'light', 'theme not light')
  t.actual(`Theme: ${await page.evaluate(() => document.documentElement.dataset.theme)}`)
}, {
  steps: ['Click the "Toggle theme" button again'],
  expected: 'The document theme is "light" again.',
})
const scalar = await ctx.newPage()
await suite.step(scalar, 'API reference (Scalar) and OpenAPI document', async (t) => {
  const spec = await api('/openapi/v1.json')
  const paths = Object.keys(spec.paths ?? {})
  t.check(paths.includes('/api/telemetry/summary') && paths.includes('/api/documents/{id}/text'), 'OpenAPI misses new endpoints')
  t.check(paths.includes('/api/runs/{id}/executions') && paths.includes('/api/executions/{id}'), 'OpenAPI misses the run executions endpoints')
  t.actual(`OpenAPI: ${paths.length} paths, including /api/telemetry/summary, /api/documents/{id}/text, /api/runs/{id}/executions and /api/executions/{id}`)
  t.note(`${paths.length} API paths documented`)
  await scalar.goto(new URL('/scalar', BASE).toString())
  await sleep(4000)
  t.actual(`Scalar page opened: "${await scalar.title()}"`)
}, {
  steps: ['GET /openapi/v1.json', 'Open /scalar in a new tab'],
  expected: 'The OpenAPI document lists /api/telemetry/summary, /api/documents/{id}/text, /api/runs/{id}/executions and /api/executions/{id}; the Scalar API reference page renders.',
})
await scalar.close()

// ------------------------------------------------------------------ C. empty states & guards
suite.startSection('Empty environment and guards', 'Nothing seeded: empty states, a run is created to hold the documents, and it cannot be executed without golden records.')
await suite.step(page, 'Empty states: no runs (Documents asks for one), no golden records', async (t) => {
  t.check((await api('/api/runs')).length === 0, 'runs not empty')
  t.actual(`GET /api/runs → ${(await api('/api/runs')).length} runs`)
  t.check(await page.locator('[data-testid="no-run"]').count() > 0, 'documents "no run" empty state missing')
  t.check(await page.getByText(/No golden records yet/).count() > 0, 'golden empty state missing')
  t.actual('Documents panel shows the "no run" empty state · golden records panel shows "No golden records yet"')
}, {
  steps: ['GET /api/runs', 'Look at the Documents and Golden records panels'],
  expected: 'The account has 0 runs; the Documents panel shows the "no run" empty state and the Golden records panel says "No golden records yet".',
})
await suite.step(page, 'Create a run from the empty Documents panel', async (t) => {
  const before = await currentRunId()
  page.once('dialog', (d) => d.accept('E2E app test'))
  await click(page.locator('[data-action="new-run-empty"]'))
  const id = await waitFor(async () => { const x = await currentRunId(); return x && x !== before ? x : null }, { timeout: 15_000, what: 'run selected' })
  await page.locator('[data-testid="no-run"]').waitFor({ state: 'detached' })
  const run = await api(`/api/runs/${id}`)
  t.check(run.name === 'E2E app test', `run name ${run.name}`)
  t.check(run.documents.length === 0 && run.executions.length === 0, 'new run is not empty')
  t.actual(`Run ${run.shortId} "${run.name}" selected: ${run.documents.length} documents, ${run.executions.length} executions`)
  t.check(await page.getByText('No documents yet').count() > 0, 'documents empty state missing')
  t.actual('Documents panel: "No documents yet"')
  t.note(`run ${run.shortId} "${run.name}"`)
}, {
  steps: ['Click "New run" in the empty Documents panel', 'Enter the name "E2E app test" in the prompt', 'GET /api/runs/{id} for the run that gets selected'],
  expected: 'A run named "E2E app test" is created and selected, with 0 documents and 0 executions; the Documents panel says "No documents yet".',
})
await suite.step(page, 'Execution is blocked without golden records', async (t) => {
  await page.locator('input[type=file][multiple]').setInputFiles(path.join(DOCS, PDFS[0]))
  await waitFor(async () => (await docCount()) === 1, { what: 'upload' })
  await selectOnly([PDFS[0]])
  await click(page.locator('button[data-action="execute-run"]'))
  const err = await waitFor(async () => {
    const txt = await page.locator('.panel .error-text').allInnerTexts()
    return txt.find((x) => /golden/i.test(x))
  }, { timeout: 15_000, what: 'golden-records error' })
  t.actual(`1 document uploaded · error shown: "${err}"`)
  t.note(`Message: ${err}`)
}, {
  steps: [`Upload ${PDFS[0]} to the run`, 'Select it', 'Click "Execute"'],
  expected: 'The execution does not start: an error mentioning the missing golden records is shown in the panel.',
})

// ------------------------------------------------------------------ D. golden records
suite.startSection('Golden records', 'Validation of an invalid CSV, upload of the reference CSV, filtering.')
const goldenInput = page.locator('input[type=file][accept*="csv"]:not([multiple])')
await suite.step(page, 'Invalid CSV is rejected with the reasons', async (t) => {
  await goldenInput.setInputFiles(path.join(FIX, 'golden_invalid.csv'))
  await page.getByText('Required columns').first().waitFor()
  t.actual(`"Required columns" error shown: ${(await page.locator('ul.error-text').first().innerText()).replace(/\n/g, ' · ').slice(0, 200)}`)
  t.note((await page.locator('ul.error-text').first().innerText()).replace(/\n/g, ' · ').slice(0, 300))
}, {
  steps: ['Choose fixtures/golden_invalid.csv in the golden records file input'],
  expected: 'The CSV is rejected and the validation errors are listed, starting with the "Required columns" message.',
})
await suite.step(page, 'Valid CSV: validate, save as the default and use it in this run', async (t) => {
  const dismiss = page.locator('button', { hasText: 'Dismiss' })
  if (await dismiss.count()) await click(dismiss)
  await goldenInput.setInputFiles(path.join(FIX, 'golden_records.csv'))
  await click(page.locator('button[data-action="save-golden"]'))
  const rows = await waitFor(async () => { const n = await page.locator('table.grid tbody tr').filter({ hasText: /BR[A-Z0-9]{10}/ }).count(); return n >= 12 ? n : 0 }, { what: 'golden rows' })
  const run = await waitFor(async () => { const r = await api(`/api/runs/${await currentRunId()}`); return r.golden ? r : null }, { timeout: 15_000, what: 'run golden set' })
  t.check((await api('/api/golden-sets')).some((g) => g.isActive && g.id === run.golden.id), 'the new set is not the default')
  t.actual(`${rows} golden records listed · run uses ${run.golden.name} v${run.golden.version} · default set = run's set`)
  t.note(`${rows} golden records loaded · run uses ${run.golden.name} v${run.golden.version}`)
}, {
  steps: ['Dismiss the previous errors', 'Choose fixtures/golden_records.csv', 'Click "Save"', 'GET /api/runs/{id} and GET /api/golden-sets'],
  expected: 'At least 12 golden records are listed, the run uses the new golden set and that set is the active (default) one.',
})
await suite.step(page, 'Filter golden records by ticker', async (t) => {
  await page.locator('input[placeholder^="Filter by issuer"]').fill('TLNR')
  await sleep(400)
  const n = await page.locator('table.grid tbody tr').filter({ hasText: /BR[A-Z0-9]{10}/ }).count()
  t.check(n === 1, `expected 1 row, got ${n}`)
  t.actual(`Rows after filtering by "TLNR": ${n}`)
}, {
  steps: ['Type "TLNR" in the "Filter by issuer" box'],
  expected: 'Exactly 1 golden record row remains.',
})
await page.locator('input[placeholder^="Filter by issuer"]').fill('')

// ------------------------------------------------------------------ E. documents
suite.startSection('Documents', 'Upload of the 8 notices plus one file per supported format; duplicate, unsupported type and delete.')
await suite.step(page, `Upload ${PDFS.length - 1} more notices and ${EXTRA.length} files in other formats (at most 10 per upload)`, async (t) => {
  const files = [...PDFS.slice(1).map((f) => path.join(DOCS, f)), ...EXTRA.map((f) => path.join(FIX, f))]
  // one drop of 16 files: the first 10 are uploaded and the rest are refused with the limit message (planning/10 §3)
  await page.locator('input[type=file][multiple]').setInputFiles(files)
  const limit = await waitFor(async () => (await page.locator('.panel .error-text').allInnerTexts()).find((x) => /At most 10 documents per upload/.test(x)), { what: 'limit message' })
  await waitFor(async () => (await docCount()) === 11, { timeout: 60_000, what: 'first 10 uploads' })
  await page.locator('input[type=file][multiple]').setInputFiles(files.slice(10))
  const n = await waitFor(async () => { const c = await docCount(); return c === PDFS.length + EXTRA.length ? c : 0 }, { timeout: 60_000, what: 'uploads' })
  t.actual(`First upload refused the excess with "${limit}" (11 documents listed)`)
  t.actual(`${n} documents listed after the second upload`)
  t.note(`"${limit}" · ${n} documents listed after the second upload`)
}, {
  steps: [`Drop ${PDFS.length - 1 + EXTRA.length} files at once (${PDFS.length - 1} PDFs + ${EXTRA.join(', ')})`, 'Wait for the first 10 uploads', 'Upload the remaining files'],
  expected: `The first drop uploads 10 files (11 listed) and shows "At most 10 documents per upload" for the rest; after the second upload ${PDFS.length + EXTRA.length} documents are listed.`,
})
await suite.step(page, 'Duplicate upload is detected (same SHA-256)', async (t) => {
  const before = await docCount()
  await page.locator('input[type=file][multiple]').setInputFiles(path.join(DOCS, PDFS[0]))
  await sleep(2500)
  t.check(await docCount() === before, 'duplicate was added')
  t.actual(`Documents: ${before} before, ${await docCount()} after`)
}, {
  steps: [`Upload ${PDFS[0]} again`, 'Wait 2.5 s and count the documents'],
  expected: 'The duplicate (same SHA-256) is not added: the document count is unchanged.',
})
await suite.step(page, 'Unsupported file type (.exe) is rejected', async (t) => {
  await page.locator('input[type=file][multiple]').setInputFiles(path.join(FIX, 'malware.exe'))
  const err = await waitFor(async () => (await page.locator('.panel .error-text').allInnerTexts()).find((x) => x.includes('.exe')), { what: '.exe error' })
  t.actual(`Error shown: "${err}"`)
  t.note(err)
}, {
  steps: ['Upload fixtures/malware.exe'],
  expected: 'The file is refused with an error message that mentions ".exe".',
})
await suite.step(page, 'Delete a document', async (t) => {
  const before = await docCount()
  await press(docItem('evento.json').locator('button[title="Remove"]'))
  await waitFor(async () => (await docCount()) === before - 1, { what: 'delete' })
  t.check(await docItem('evento.json').count() === 0, 'still listed')
  t.actual(`Documents: ${before} → ${await docCount()} · evento.json no longer listed`)
}, {
  steps: ['Click "Remove" on evento.json'],
  expected: 'The document count drops by one and evento.json is no longer listed.',
})

// ------------------------------------------------------------------ F. preview
suite.startSection('Document preview', 'The eye button replaces the Documents column with the document; X or Esc closes it.')
const openPreview = async (name) => { await press(page.locator(`button[aria-label="Preview ${name}"]`)); await page.locator('.preview-panel').waitFor() }
const closePreview = async () => { await click(page.locator('button[aria-label="Close preview"]')); await page.locator('.preview-panel').waitFor({ state: 'detached' }) }
await suite.step(page, 'PDF rendered with pdf.js (fit to width)', async (t) => {
  await openPreview(PDFS[1])
  await waitFor(async () => page.locator('.pdf-pages canvas').evaluate((c) => c.width > 0), { what: 'PDF page' })
  t.check(await page.locator('.pdf-toolbar').innerText().then((x) => x.includes('100%')), 'zoom not 100%')
  t.actual(`PDF page rendered · toolbar: "${(await page.locator('.pdf-toolbar').innerText()).replace(/\s+/g, ' ').trim()}"`)
}, {
  steps: [`Click the eye (Preview) button of ${PDFS[1]}`, 'Wait for the first PDF page canvas'],
  expected: 'The preview panel replaces the Documents column, the PDF page is drawn on a canvas and the zoom shows 100% (fit to width).',
})
await suite.step(page, 'PDF zoom to 200% stays stable and drag-to-pan scrolls', async (t) => {
  for (let i = 0; i < 4; i++) await press(page.locator('button[title="Zoom in"]'))
  await sleep(1200)
  const mutations = await page.evaluate(async () => {
    const c = document.querySelector('.pdf-pages canvas'); let n = 0
    const mo = new MutationObserver(() => n++); mo.observe(c, { attributes: true })
    await new Promise((r) => setTimeout(r, 2000)); mo.disconnect(); return n
  })
  t.check(mutations < 5, `canvas re-rendered ${mutations} times while idle (glitch loop)`)
  t.actual(`Zoom ${await page.locator('.pdf-toolbar .btn').innerText()} · ${mutations} canvas re-renders in 2 s idle`)
  const s = page.locator('.pdf-pages')
  const box = await s.boundingBox()
  const before = await s.evaluate((e) => [e.scrollLeft, e.scrollTop])
  await page.mouse.move(box.x + box.width - 30, box.y + box.height - 30); await page.mouse.down()
  await page.mouse.move(box.x + 40, box.y + 40, { steps: 6 }); await page.mouse.up()
  const after = await s.evaluate((e) => [e.scrollLeft, e.scrollTop])
  t.check(after[0] > before[0] && after[1] > before[1], `pan did not scroll (${before} → ${after})`)
  t.actual(`Scroll position (left, top): ${before} → ${after}`)
  t.note(`zoom ${await page.locator('.pdf-toolbar .btn').innerText()} · scroll ${before} → ${after} · ${mutations} idle re-renders`)
}, {
  steps: ['Click "Zoom in" 4 times', 'Watch the page canvas for 2 s without interacting', 'Drag the page from the bottom-right to the top-left corner'],
  expected: 'At 200% the canvas stays stable (fewer than 5 re-renders while idle) and dragging scrolls the page both horizontally and vertically.',
})
await suite.step(page, 'Esc closes the preview', async (t) => {
  await page.keyboard.press('Escape')
  await page.locator('.preview-panel').waitFor({ state: 'detached' })
  t.check(await docCount() > 0, 'list not back')
  t.actual(`Preview closed · ${await docCount()} documents listed again`)
}, {
  steps: ['Press Esc'],
  expected: 'The preview panel closes and the Documents list is shown again.',
})
await suite.step(page, 'Scanned PDF: extracted text with OCR confidence', async (t) => {
  await openPreview('07_telecom_norte_jcp_SCAN.pdf')
  await click(page.getByRole('tab', { name: 'Extracted text' }))
  await page.locator('.preview-body').getByText(/OCR mean/).waitFor({ timeout: 90_000 })
  t.actual('"OCR mean" confidence shown')
  t.check((await page.locator('.preview-body').innerText()).includes('TELECOM NORTE'), 'OCR text missing')
  t.actual('Extracted text contains "TELECOM NORTE"')
}, {
  steps: ['Open the preview of 07_telecom_norte_jcp_SCAN.pdf', 'Open the "Extracted text" tab'],
  expected: 'The OCR text is shown with its mean confidence ("OCR mean") and contains "TELECOM NORTE".',
})
await closePreview()
const previews = [
  ['aviso_scan.png', 'Image (PNG)', async (t) => {
    t.check(await page.locator('.preview-image img').evaluate((i) => i.naturalWidth > 0), 'image not loaded')
    t.actual(`Image loaded (${await page.locator('.preview-image img').evaluate((i) => `${i.naturalWidth}×${i.naturalHeight}`)} px)`)
  }, 'The PNG is displayed as an image (loaded, width > 0).'],
  ['aviso_jcp.docx', 'Word (.docx): text extracted by the AI worker', async (t) => {
    await page.locator('.preview-body pre').first().waitFor({ timeout: 60_000 }); t.check((await page.locator('.preview-body').innerText()).includes('Juros sobre capital'), 'docx text missing')
    t.actual('Extracted text contains "Juros sobre capital"')
  }, 'The text extracted by the AI worker is shown and contains "Juros sobre capital".'],
  ['eventos.xlsx', 'Excel (.xlsx): sheet text', async (t) => {
    await page.locator('.preview-body pre').first().waitFor({ timeout: 60_000 }); t.check((await page.locator('.preview-body').innerText()).includes('TLNR4'), 'xlsx text missing')
    t.actual('Sheet text contains "TLNR4"')
  }, 'The sheet text is shown and contains "TLNR4".'],
  ['eventos.csv', 'CSV rendered as a table', async (t) => {
    t.check(await page.locator('.preview-body table tbody tr').count() === 2, 'csv rows')
    t.actual(`Table rows: ${await page.locator('.preview-body table tbody tr').count()}`)
  }, 'The CSV is rendered as a table with 2 data rows.'],
  ['notas.md', 'Markdown rendered', async (t) => {
    t.check(await page.locator('.preview-markdown h1').count() === 1, 'markdown heading')
    t.actual(`Rendered Markdown headings (h1): ${await page.locator('.preview-markdown h1').count()}`)
  }, 'The Markdown is rendered as HTML with one top-level heading.'],
  ['aviso.html', 'HTML in a sandboxed frame: scripts blocked', async (t) => {
    const txt = await page.frameLocator('iframe.preview-frame').locator('h1').innerText()
    t.check(txt.includes('Aviso'), 'html not rendered')
    t.actual(`Frame heading: "${txt}"`)
    t.check(!(await page.frameLocator('iframe.preview-frame').locator('body').innerText()).startsWith('SCRIPT EXECUTED'), 'script executed!')
    t.actual('The page script did not run (no "SCRIPT EXECUTED")')
  }, 'The HTML is rendered in a sandboxed frame (heading contains "Aviso") and its script does not run.'],
  ['aviso.eml', 'E-mail (.eml): text extracted', async (t) => {
    await page.locator('.preview-body pre').first().waitFor({ timeout: 60_000 }); t.check((await page.locator('.preview-body').innerText()).includes('Telecom Norte'), 'eml text')
    t.actual('Extracted text contains "Telecom Norte"')
  }, 'The e-mail text is extracted and contains "Telecom Norte".'],
  ['pacote.zip', 'ZIP: one part per contained file', async (t) => {
    await page.locator('.preview-body pre').first().waitFor({ timeout: 60_000 }); t.check(await page.locator('.preview-body pre').count() >= 2, 'zip parts')
    t.actual(`Text parts shown: ${await page.locator('.preview-body pre').count()}`)
  }, 'The ZIP preview shows one text part per contained file (at least 2).'],
]
for (const [file, title, fn, expected] of previews) {
  await suite.step(page, title, async (t) => { await openPreview(file); await sleep(1500); await fn(t) }, {
    steps: [`Click the eye (Preview) button of ${file}`],
    expected,
  })
  if (await page.locator('.preview-panel').count()) await closePreview()
}

// ------------------------------------------------------------------ G. run settings
suite.startSection('Run settings', 'Pipeline mode, Copilot double-check, rules profile and models.')
await suite.step(page, 'Run settings modal (Hybrid, double-check on, case profile)', async (t) => {
  await setSettings({ mode: 'hybrid', doubleCheck: true })
  const m = page.locator('.modal')
  t.check(await m.locator('input[name="mode"][value="hybrid"]').isChecked(), 'hybrid not selected')
  t.check(await m.locator('input[name="policy"][value="case"]').isChecked(), 'case profile not selected')
  t.actual('Mode "hybrid" selected · Copilot double-check on · rules profile "case" selected')
}, {
  steps: ['Open "Run settings"', 'Select the Hybrid mode', 'Turn Copilot double-check on'],
  expected: 'The modal shows Hybrid selected, Copilot double-check on and the "case" rules profile selected.',
})
await click(page.locator('.modal-footer button', { hasText: 'Done' }))

// ------------------------------------------------------------------ H. main run
suite.startSection('Full run: 8 notices, Hybrid pipeline with Copilot', 'Parse → classify (Laya + keywords + Llama) → extract (Llama) → validate → Copilot investigation → route.')
let execId
await suite.step(page, 'Start the run and watch the Actions-style dashboard', async (t) => {
  execId = await startRun(PDFS)
  t.actual(`New execution started: ${execId}`)
  await sleep(25_000)
  t.note(`execution ${execId} (run ${await currentRunId()})`)
}, {
  steps: [`Select only the ${PDFS.length} PDF notices`, 'Click "Execute"', 'Wait for a new execution in GET /api/runs/{id}', 'Watch the dashboard for 25 s'],
  expected: 'A new execution starts within 30 s and the dashboard shows its progress.',
})
let run
await suite.step(page, 'Run completes; completion pop-up with outputs', async (t) => {
  run = await waitRun(execId, 35 * 60_000)
  t.check(run.status === 'completed', `run ${run.status}: ${run.message ?? ''}`)
  t.actual(`Execution status: ${run.status}`)
  await page.locator('.modal', { hasText: 'Outputs' }).waitFor({ timeout: 60_000 })
  t.actual('Completion pop-up with "Outputs" shown')
  t.check(run.records.length === PDFS.length, `${run.records.length} records`)
  t.actual(`${run.records.length} records: ${PDFS.map((f) => `${f.slice(0, 2)} ${run.records.find((r) => r.documentName === f)?.decision ?? '—'}`).join(' · ')}`)
  t.note(PDFS.map((f) => `${f.slice(0, 2)}: ${run.records.find((r) => r.documentName === f)?.decision ?? '—'}`).join(' · '))
}, {
  steps: ['Poll GET /api/executions/{id} every 5 s until it finishes (up to 35 min)', 'Wait for the completion pop-up'],
  expected: `The execution ends with status "completed", the pop-up with the outputs opens and there is one record per notice (${PDFS.length}).`,
})
await suite.step(page, 'Decisions and event types vs. the labelled answers', async (t) => {
  let matches = 0
  for (const [file, exp] of Object.entries(EXPECTED)) {
    const r = run.records.find((x) => x.documentName === file)
    if (!r) { t.warn(false, `${file}: no record`); continue }
    t.warn(r.eventType === exp.event_type, `${file}: type ${r.eventType}, expected ${exp.event_type}`)
    t.warn((exp.routing ?? []).includes(r.decision), `${file}: decision ${r.decision}, expected ${exp.routing?.join('/')}`)
    if (r.eventType === exp.event_type && (exp.routing ?? []).includes(r.decision)) matches++
  }
  t.actual(`${matches}/${Object.keys(EXPECTED).length} notices match both the labelled event type and decision`)
  t.note('Model decisions can vary run to run; mismatches are warnings, not failures.')
}, {
  shot: false,
  steps: ['Compare each record\'s event type and decision with ai-worker/tests/eval/expected/expected.json'],
  expected: 'Every notice has a record whose event type equals the labelled one and whose decision is one of the labelled routings (mismatches are warnings).',
})
await suite.step(page, 'Downloads: all outputs (.zip), exceptions report, record JSON', async (t) => {
  const zip = await page.request.get(new URL(`/api/executions/${execId}/artifacts.zip`, BASE).toString())
  const body = await zip.body()
  t.check(zip.ok() && body.subarray(0, 2).toString() === 'PK', 'zip not valid')
  t.actual(`GET artifacts.zip → ${zip.status()}, ${(body.length / 1024).toFixed(1)} KB, starts with "${body.subarray(0, 2).toString()}"`)
  const md = await api(`/api/executions/${execId}/artifacts/exceptions_report.md`)
  t.check(typeof md === 'string' && md.length > 200, 'exceptions report empty')
  t.actual(`exceptions_report.md: ${md.length} characters`)
  const rec = await api(`/api/executions/${execId}/records/${encodeURIComponent(run.records[0].recordId)}`)
  t.check(rec.record_id && rec.fields && rec.routing, 'record JSON incomplete')
  t.actual(`Record JSON ${rec.record_id}: fields and routing present (schema ${rec.schema_version})`)
  t.note(`zip ${(body.length / 1024).toFixed(1)} KB · exceptions report ${md.length} chars · schema ${rec.schema_version}`)
  await closeModal()
}, {
  steps: ['GET /api/executions/{id}/artifacts.zip', 'GET /api/executions/{id}/artifacts/exceptions_report.md', 'GET /api/executions/{id}/records/{recordId} for the first record', 'Close the pop-up'],
  expected: 'The zip download succeeds and is a valid ZIP ("PK" header); the exceptions report has more than 200 characters; the record JSON has record_id, fields and routing.',
})
await suite.step(page, 'Dashboard after the run', async (t) => {
  await sleep(800)
  t.actual(`Dashboard rows: ${await page.locator('table.matrix tbody tr').count()}`)
}, {
  steps: ['Look at the dashboard after closing the pop-up'],
  expected: 'The dashboard shows every notice of the execution with its phases and result (visual check on the screenshot).',
})
await suite.step(page, 'Step details: Copilot investigation of the scanned notice', async (t) => {
  const row = page.locator('table.matrix tbody tr', { hasText: '07_telecom' })
  await click(row.locator('.cell').nth(4))
  await page.locator('.step-details').waitFor()
  t.actual(`Step details: ${(await page.locator('.step-details').innerText()).split('\n').slice(0, 2).join(' · ')}`)
  t.note((await page.locator('.step-details').innerText()).split('\n').slice(0, 4).join(' · '))
}, {
  steps: ['Click the 5th phase cell of the 07_telecom row'],
  expected: 'The step details panel opens for the scanned notice with that phase\'s details (the Copilot investigation).',
})
await click(page.locator('.step-details button[aria-label="Close"]'))
await suite.step(page, 'Record viewer (fields, confidence breakdown, evidence)', async (t) => {
  // a row click opens its Route details; every details panel has "Open result" (the Result column is a plain badge)
  const row = page.locator('table.matrix tbody tr', { hasText: '03_siderurgica' })
  await click(row.locator('td.doc'))
  // dispatched: the button sits at the bottom of the details panel, under the status bar at this viewport size
  await press(page.locator('.step-details [data-tour="open-result"]'))
  await page.locator('.modal').waitFor()
  await sleep(1200)
  t.actual(`Record viewer open: ${(await page.locator('.modal').last().innerText()).split('\n').filter(Boolean).slice(0, 2).join(' · ').slice(0, 120)}`)
}, {
  steps: ['Click the document cell of the 03_siderurgica row (opens its Route details)', 'Click "Open result" in the details'],
  expected: 'The record viewer modal opens with the record\'s fields, confidence breakdown and evidence (visual check on the screenshot).',
})
await suite.step(page, 'Record viewer: raw JSON', async (t) => {
  const raw = page.locator('.modal button', { hasText: 'Raw JSON' })
  const hasRaw = await raw.count()
  if (hasRaw) await click(raw)
  await sleep(600)
  t.actual(hasRaw ? 'Clicked "Raw JSON"' : 'No "Raw JSON" button in the modal')
}, {
  steps: ['Click "Raw JSON" in the record viewer'],
  expected: 'The record viewer shows the record as raw JSON (visual check on the screenshot).',
})
await closeModal()

// ------------------------------------------------------------------ I. human review
suite.startSection('Human review', 'Review queue, record details, review assistant (Copilot proposal), manual correction and rejection.')
const review = page.locator('.modal', { hasText: 'Human review' })
const openTasks = async () => (await api(`/api/reviews?executionId=${execId}`)).filter((x) => x.status === 'open')
await suite.step(page, 'Open the review queue', async (t) => {
  await click(page.locator('button', { hasText: /Review queue/ }))
  await review.waitFor()
  t.actual(`Review queue open · ${(await openTasks()).length} open review task(s)`)
  t.note(`${(await openTasks()).length} open review task(s)`)
}, {
  steps: ['Click "Review queue"'],
  expected: 'The "Human review" modal opens with the execution\'s open review tasks.',
})
await suite.step(page, 'Review details: why it is here, flagged fields, evidence', async (t) => {
  await click(review.locator('button.tab', { hasText: 'Details' }))
  await sleep(800)
  t.actual(`Selected review: ${await review.locator('section.review-main strong').first().innerText().catch(() => '—')}`)
}, {
  steps: ['Open the "Details" tab of the review modal'],
  expected: 'The selected task shows why it needs review, the flagged fields and the evidence (visual check on the screenshot).',
})
const pick = async (docName) => {
  const label = docName.replace(/\.[^.]+$/, '').replace(/_/g, ' ')
  const item = review.locator('button.review-item', { hasText: label }).first()
  if (!(await item.count())) throw new Error(`review item "${label}" not in the list`)
  await click(item)
  await waitFor(async () => (await review.locator('section.review-main strong').first().innerText()) === docName, { what: `${docName} selected` })
}
const taskStatus = async (id) => (await api(`/api/reviews?executionId=${execId}`)).find((x) => x.id === id)
let assistTarget
await suite.step(page, 'Review assistant: plain-language instruction → Copilot proposal', async (t) => {
  const tasks = await openTasks()
  assistTarget = tasks.find((x) => /08_/.test(x.documentName)) ?? tasks[0]
  t.check(assistTarget, 'no open review task')
  await pick(assistTarget.documentName)
  await click(review.locator('button.tab', { hasText: 'Resolve' }))
  await review.locator('textarea').fill('Approve it as is: the issuer is a new listing confirmed by the custodian (e2e test).')
  await click(review.locator('.chat-input button.btn.primary'))
  await review.locator('.proposal').waitFor({ timeout: 180_000 })
  t.actual(`Task ${assistTarget.documentName}: Copilot proposal "${(await review.locator('.proposal strong').first().innerText())}"`)
  t.note(`${assistTarget.documentName}: ${(await review.locator('.proposal strong').first().innerText())}`)
}, {
  steps: ['Pick the open review task of 08_ (or the first open one)', 'Open the "Resolve" tab', 'Type "Approve it as is: the issuer is a new listing confirmed by the custodian (e2e test)."', 'Send it to the review assistant'],
  expected: 'Copilot answers within 3 minutes with a proposal card for the selected task.',
})
await suite.step(page, 'Review assistant: apply the proposal (goes through the normal review endpoint)', async (t) => {
  t.check(await review.locator('.proposal button', { hasText: 'Apply' }).count(), 'no proposal to apply')
  await click(review.locator('.proposal button', { hasText: 'Apply' }))
  const task = await waitFor(async () => { const x = await taskStatus(assistTarget.id); return x?.status === 'resolved' ? x : null }, { timeout: 60_000, what: 'task resolved' })
  t.actual(`Task ${assistTarget.documentName}: ${task.status} (${task.resolution}) by ${task.resolvedBy}`)
  t.note(`${assistTarget.documentName}: ${task.resolution} by ${task.resolvedBy} — ${task.justification}`)
}, {
  steps: ['Click "Apply" on the proposal card', 'Poll GET /api/reviews?executionId={id} for the task'],
  expected: 'The task becomes "resolved" within 60 s, with the resolution, author and justification recorded.',
})
await suite.step(page, 'Manual correction with justification → revalidation', async (t) => {
  const tasks = await openTasks()
  const target = tasks.find((x) => /05_/.test(x.documentName)) ?? tasks[0]
  t.check(target, 'no open review task left')
  await pick(target.documentName)
  await click(review.locator('button.tab', { hasText: 'Details' }))
  const input = review.locator('input[placeholder^="Correct "]').first()
  t.check(await input.count(), 'no correctable field')
  const field = (await input.getAttribute('placeholder')).split(' ')[1]
  await input.fill(field.includes('date') ? '20/07/2026' : 'R$ 0,10')
  await review.locator('textarea[placeholder^="Justification"]').fill('Value confirmed with the issuer RI (e2e test).')
  await click(review.locator('button', { hasText: 'Apply corrections & revalidate' }))
  const task = await waitFor(async () => { const x = await taskStatus(target.id); return x?.corrections?.length ? x : null }, { timeout: 60_000, what: 'revalidation' })
  t.actual(`Task ${target.documentName}: ${field} corrected to ${field.includes('date') ? '20/07/2026' : 'R$ 0,10'} · ${task.corrections.length} correction(s) recorded · task ${task.status}${task.resolution ? ` (${task.resolution})` : ''}`)
  t.note(`${target.documentName}: corrected ${field} → task ${task.status}${task.resolution ? ` (${task.resolution})` : ''}`)
}, {
  steps: ['Pick the open review task of 05_ (or the first open one)', 'Open the "Details" tab', 'Fill the first correctable field (a date: 20/07/2026, otherwise R$ 0,10)', 'Write a justification', 'Click "Apply corrections & revalidate"'],
  expected: 'The record is revalidated within 60 s and the task lists the correction.',
})
await suite.step(page, 'Reject a record with justification', async (t) => {
  const tasks = await openTasks()
  t.actual(`${tasks.length} open review task(s) left`)
  if (!tasks.length) { t.warn(false, 'no open task left to reject'); return }
  await pick(tasks[0].documentName)
  await click(review.locator('button.tab', { hasText: 'Details' }))
  await review.locator('textarea[placeholder^="Justification"]').fill('Rejected: notice superseded by a rectification (e2e test).')
  await click(review.locator('button.btn.danger', { hasText: 'Reject' }))
  await waitFor(async () => (await taskStatus(tasks[0].id))?.status === 'resolved', { what: 'reject' })
  t.actual(`Task ${tasks[0].documentName}: resolved (rejected)`)
  t.note(`${tasks[0].documentName}: rejected`)
}, {
  steps: ['Pick the first open review task', 'Open the "Details" tab', 'Write a justification', 'Click "Reject"'],
  expected: 'The task becomes "resolved" (rejected). A warning is recorded if no open task is left.',
})
await closeModal()

// ------------------------------------------------------------------ J. chat
suite.startSection('Chat with Copilot about the run', 'Run-scoped questions and a correction proposal (never applied without confirmation).')
await suite.step(page, 'Ask which documents needed human review', async (t) => {
  await click(page.locator('button.tab', { hasText: 'Chat' }))
  const before = (await api(`/api/executions/${execId}/chat`)).length
  await page.locator('textarea[placeholder^="Ask about the documents"]').fill('Which documents needed human review and why? Answer in a short table.')
  await click(page.locator('form.chat-input button[type=submit]'))
  await waitFor(async () => (await api(`/api/executions/${execId}/chat`)).length >= before + 2, { timeout: 240_000, interval: 3000, what: 'chat answer' })
  await sleep(1500)
  t.check(await page.locator('.chat-messages').innerText().then((x) => x.length > 100), 'empty answer')
  t.actual(`Chat messages: ${before} → ${(await api(`/api/executions/${execId}/chat`)).length} · answer text ${(await page.locator('.chat-messages').innerText()).length} characters`)
}, {
  steps: ['Open the "Chat" tab', 'Ask "Which documents needed human review and why? Answer in a short table."', 'Wait (up to 4 min) for the answer in GET /api/executions/{id}/chat'],
  expected: 'The question and Copilot\'s answer are stored (2 more chat messages) and the answer shown has more than 100 characters.',
})
await suite.step(page, 'Ask for a correction: proposal card shown, nothing applied', async (t) => {
  const before = (await api(`/api/executions/${execId}/chat`)).length
  await page.locator('textarea[placeholder^="Ask about the documents"]').fill('Please propose changing the gross amount per share of 02_banco_meridional_jcp.pdf to R$ 0,18 (test).')
  await click(page.locator('form.chat-input button[type=submit]'))
  await waitFor(async () => (await api(`/api/executions/${execId}/chat`)).length >= before + 2, { timeout: 240_000, interval: 3000, what: 'chat answer' })
  await sleep(1500)
  t.warn(await page.getByText('Proposed correction').count() > 0, 'no proposal card (model answered without proposing)')
  t.actual(`Answer received · "Proposed correction" cards: ${await page.getByText('Proposed correction').count()}`)
}, {
  steps: ['Ask Copilot to propose changing the gross amount per share of 02_banco_meridional_jcp.pdf to R$ 0,18', 'Wait (up to 4 min) for the answer'],
  expected: 'Copilot answers with a "Proposed correction" card that is not applied (a warning if the model answers without proposing).',
})

// ------------------------------------------------------------------ K. telemetry
suite.startSection('Telemetry', 'Documents, data quality, AI usage and cost, processing time and time to done.')
await suite.step(page, 'Telemetry overview', async (t) => {
  await click(page.locator('button[title="Telemetry"]'))
  await page.locator('.kpi-grid').waitFor()
  await sleep(1200)
  const s = await api('/api/telemetry/summary')
  t.check(s.documents.processed >= PDFS.length, `processed ${s.documents.processed}`)
  t.check(s.usage.pipeline.aiCredits > 0, 'no AI credits recorded')
  t.actual(`GET /api/telemetry/summary: ${s.documents.processed} documents processed · ${s.usage.pipeline.aiCredits} AI credits (pipeline) · ${s.quality.confidentPct}% confident`)
  t.note(`processed ${s.documents.processed} · confident ${s.quality.confidentPct}% · credits ${s.usage.pipeline.aiCredits} · $${s.costPerDocument.allDocuments}/doc · avg ${Math.round(s.timing.processing.avgMs / 1000)} s · chat ${s.usage.chat.calls} calls`)
}, {
  steps: ['Click the "Telemetry" button in the header', 'Wait for the KPI grid', 'GET /api/telemetry/summary'],
  expected: `The telemetry modal shows the KPIs; the summary counts at least ${PDFS.length} processed documents and more than 0 AI credits used by the pipeline.`,
})
await suite.step(page, 'Telemetry: usage by model and purpose', async (t) => {
  await page.locator('.modal-body').evaluate((e) => { e.scrollTop = e.scrollHeight })
  await sleep(600)
  t.actual(`Scrolled the telemetry modal to ${await page.locator('.modal-body').evaluate((e) => e.scrollTop)} px`)
}, {
  steps: ['Scroll the telemetry modal to the bottom'],
  expected: 'The AI usage by model and purpose is shown (visual check on the screenshot).',
})
await suite.step(page, 'Telemetry: per-document table', async (t) => {
  await click(page.locator('.modal button', { hasText: 'Per document' }))
  await page.locator('table.tele-docs').waitFor()
  t.actual(`Per-document table shown with ${await page.locator('table.tele-docs tbody tr').count()} row(s)`)
}, {
  steps: ['Click "Per document" in the telemetry modal'],
  expected: 'The per-document telemetry table is shown.',
})
await closeModal()

// ------------------------------------------------------------------ L. cancel
suite.startSection('Cancelling a run', 'A run without Copilot is cancelled shortly after it starts.')
await suite.step(page, 'Cancel a running run', async (t) => {
  await setSettings({ mode: 'hybrid', doubleCheck: false })
  await click(page.locator('.modal-footer button', { hasText: 'Done' }))
  await click(page.locator('button.tab', { hasText: 'Dashboard' }))
  const id = await startRun(PDFS.slice(0, 4))
  await page.locator('button', { hasText: 'Cancel' }).waitFor({ timeout: 30_000 })
  await sleep(3000)
  await click(page.locator('button', { hasText: 'Cancel' }))
  const r = await waitRun(id, 10 * 60_000)
  t.check(r.status === 'cancelled', `status ${r.status}`)
  t.actual(`Execution ${id} final status: ${r.status}`)
  await sleep(1500)
}, {
  steps: ['Run settings: Hybrid, Copilot double-check off', 'Start an execution of the first 4 notices', 'Wait for the "Cancel" button, then 3 s', 'Click "Cancel"', 'Wait for the execution to finish'],
  expected: 'The execution ends with status "cancelled".',
})

// ------------------------------------------------------------------ M. other pipeline variants
suite.startSection('Pipeline variants', 'Hybrid without Copilot (uncertain → human) and the Copilot-only pipeline.')
await suite.step(page, 'Hybrid without the Copilot double-check (title/body conflict goes to a person)', async (t) => {
  const id = await startRun(['03_siderurgica_paranaense_proventos.pdf'])
  const r = await waitRun(id, 10 * 60_000)
  t.check(r.status === 'completed', `status ${r.status}`)
  t.check(!r.useCopilot, 'run had Copilot on')
  t.actual(`Execution ${r.status} · Copilot ${r.useCopilot ? 'on' : 'off'} · 03: ${r.records[0]?.decision} (${r.records[0]?.eventType})`)
  t.note(`03: ${r.records[0]?.decision} (${r.records[0]?.eventType})`)
  await closeModal()
}, {
  steps: ['Start an execution of 03_siderurgica_paranaense_proventos.pdf (Hybrid, double-check off)', 'Wait for it to finish (up to 10 min)'],
  expected: 'The execution completes without Copilot; the record\'s decision is reported (the title/body conflict is expected to go to human review).',
})
await suite.step(page, 'Copilot-only pipeline (no Laya / Ollama)', async (t) => {
  await setSettings({ mode: 'copilot', doubleCheck: true })
  await click(page.locator('.modal-footer button', { hasText: 'Done' }))
  const id = await startRun(['02_banco_meridional_jcp.pdf'])
  const r = await waitRun(id, 15 * 60_000)
  t.check(r.status === 'completed', `status ${r.status}`)
  t.actual(`Execution ${r.status} · 02: ${r.records[0]?.decision} (${r.records[0]?.eventType})`)
  const rec = await api(`/api/executions/${id}/records/${encodeURIComponent(r.records[0].recordId)}`)
  const providers = [...new Set((rec.audit?.llm_usage ?? []).map((u) => `${u.provider}:${u.purpose}`))]
  t.warn(!providers.some((p) => p.startsWith('ollama') || p.startsWith('laya')), `local models used: ${providers}`)
  t.actual(`Model usage (provider:purpose): ${providers.join(', ') || 'none'}`)
  t.note(`02: ${r.records[0]?.decision} (${r.records[0]?.eventType}) · usage ${providers.join(', ')}`)
  await closeModal()
}, {
  steps: ['Run settings: Copilot-only mode, double-check on', 'Start an execution of 02_banco_meridional_jcp.pdf', 'Wait for it to finish (up to 15 min)', 'GET the record JSON and read audit.llm_usage'],
  expected: 'The execution completes and the record\'s model usage lists no local model (no ollama or laya provider; a warning otherwise).',
})
await setSettings({ mode: 'hybrid', doubleCheck: true })
await click(page.locator('.modal-footer button', { hasText: 'Done' }))

// ------------------------------------------------------------------ N. unlink GitHub
suite.startSection('Unlink GitHub', 'The GitHub token stays encrypted server-side; unlinking revokes it. The Mantis account stays signed in.')
await suite.step(page, 'Unlink GitHub', async (t) => {
  t.check((await unlinkGitHub(ctx, BASE)).ok(), 'unlink failed')
  t.actual('POST /api/github/unlink succeeded')
  await page.reload()
  await page.getByText('Link GitHub to use Copilot').waitFor()
  t.actual('"Link GitHub to use Copilot" shown again after reload')
  const me = await api('/api/auth/me')
  t.check(me.authenticated && !me.github.linked, 'GitHub still linked')
  t.actual(`GET /api/auth/me: authenticated=${me.authenticated} · GitHub linked=${me.github.linked}`)
}, {
  steps: ['POST /api/github/unlink', 'Reload the page', 'GET /api/auth/me'],
  expected: 'Unlinking succeeds, the page offers "Link GitHub to use Copilot" again and /api/auth/me reports the account still signed in with GitHub not linked.',
})

suite.finish()
await ctx.close()
console.log('\nDONE')
