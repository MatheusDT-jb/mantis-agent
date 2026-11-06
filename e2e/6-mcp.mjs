// MCP server, end to end (planning/13 §8, planning/11): access control, a run built in several calls, a remote execution
// with delegated tasks answered deterministically, a local execution verified by the server, reviews, outputs,
// archive, telemetry, the execute-workflow shortcut and per-account isolation.
//
//   cd e2e; $env:BASE_URL='http://localhost:5399'; $env:API_URL='http://localhost:5391'; node 6-mcp.mjs
//
// Two fresh accounts (A: full scopes + a read-only sign-in, B: isolation) are created per run; their MCP clients sign in
// with the code flow (client mantis-mcp, approved with the account's web session), A then with OAuth as VS Code does. Screenshots of the web UI
// come from a headless Edge signed in as A (HEADLESS=0 to watch).
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { chromium, request } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ROOT, REPO, RESULTS, SHOTS, Suite, sleep, waitFor, click, englishNoTour, signIn } from './lib.mjs'

const BASE = process.env.BASE_URL ?? 'http://localhost:5399'
const API = process.env.API_URL ?? 'http://localhost:5391'
const MCP_URL = `${API.replace(/\/$/, '')}/mcp`
const DOCS = path.join(REPO, 'documents')
const GOLDEN_CSV = fs.readFileSync(path.join(REPO, 'golden_records', 'golden records.csv'), 'utf8')
const OUT = path.join(ROOT, 'mcp-output', 'suite')
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const EXEC_TIMEOUT = 15 * 60_000
const FINAL = ['completed', 'cancelled', 'failed']

const D1 = '01_energetica_vale_tiete_dividendo.pdf'
const D2 = '02_banco_meridional_jcp.pdf'
const D3 = '03_siderurgica_paranaense_proventos.pdf'
const D4 = '04_rede_varejo_jcp_sem_data.pdf'
const D6 = '06_petroquimica_litoral_grupamento.pdf'
const D8 = '08_construtora_horizonte_bonificacao.pdf'
const TICKERS = { [D1]: 'TIET3', [D2]: 'BMRD4', [D3]: 'CSPR3', [D4]: 'RVBR3', [D6]: 'PQLT3', [D8]: 'CNHZ3' }
const bytesOf = (name) => fs.readFileSync(path.join(DOCS, name))
const b64Doc = (name) => ({ name, content_base64: bytesOf(name).toString('base64') })
const sha = (buf) => createHash('sha256').update(buf).digest('hex')

const RUN_TOOLS = ['create-run', 'get-run', 'rename-run', 'archive-run', 'restore-run', 'add-documents', 'remove-document',
  'list-documents', 'get-document', 'upload-golden-records', 'get-golden-records', 'set-run-golden-set', 'execute-run',
  'get-local-execution-kit', 'submit-local-results']
const WORKFLOW_TOOLS = ['execute-workflow', 'get-run-status', 'get-pending-tasks', 'submit-task-result', 'skip-task', 'get-run-outputs',
  'get-record', 'cancel-run', 'list-runs', 'list-golden-sets', 'get-telemetry', 'resolve-review']
const INVESTIGATION_TOOLS = ['search-document', 'get-page-text', 'get-page-image', 'lookup-golden-record', 'check-dates',
  'check-amounts', 'trading-calendar', 'validate-identifier']

// ------------------------------------------------------------------ fresh results
fs.rmSync(path.join(RESULTS, '6-mcp.json'), { force: true })
if (fs.existsSync(SHOTS)) for (const f of fs.readdirSync(SHOTS)) if (/^6-mcp-.*\.jpg$/.test(f)) fs.rmSync(path.join(SHOTS, f))
fs.rmSync(OUT, { recursive: true, force: true })
const suite = new Suite('6-mcp', 'MCP server', { area: 'MCP' })

// ------------------------------------------------------------------ helpers
/** Big strings (document text, base64, outputs) cut to a few hundred characters so captures stay readable. */
function shorten(v, max = 300) {
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}… (${v.length} chars)` : v
  if (Array.isArray(v)) return v.length > 40 ? [...v.slice(0, 40).map((x) => shorten(x, max)), `… ${v.length - 40} more`] : v.map((x) => shorten(x, max))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, max)]))
  return v
}

async function connect(token) {
  const client = new Client({ name: 'mantis-e2e-6-mcp', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  await client.connect(transport)
  return client
}

/** One tool call; never throws: { ok, sc (structuredContent or error), raw }. */
async function mcp(cli, name, args, { timeout = 180_000 } = {}) {
  try {
    const r = await cli.callTool({ name, arguments: args }, undefined, { timeout, resetTimeoutOnProgress: true })
    let sc = r.structuredContent
    if (sc === undefined) { try { sc = JSON.parse(r.content?.find((c) => c.type === 'text')?.text ?? 'null') } catch { sc = { text: r.content?.[0]?.text } } }
    return { ok: !r.isError, sc, raw: r }
  } catch (e) {
    return { ok: false, sc: { error: 'transport_error', message: String(e?.message ?? e) }, raw: null }
  }
}

/** A tool call captured in the step's transcript. */
async function call(t, cli, name, args, opts) {
  const r = await mcp(cli, name, args, opts)
  t.capture('json', `tools/call ${name}`, { arguments: shorten(args), [r.ok ? 'result' : 'error']: shorten(r.sc) })
  return r
}
const ok = (t, r, what) => { t.check(r.ok, `${what} failed: ${JSON.stringify(r.sc).slice(0, 400)}`); return r.sc }
const err = (t, r, code, what) => {
  t.check(!r.ok, `${what}: expected the error ${code}, got success`)
  t.check(r.sc?.error === code, `${what}: expected the error ${code}, got ${r.sc?.error}: ${r.sc?.message ?? ''}`)
  return r.sc
}

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const KEYWORDS = {
  JCP: ['juros sobre o capital próprio', 'juros sobre capital próprio', 'remuneração do capital próprio'],
  DIVIDENDO: ['dividendos', 'dividendo'],
  GRUPAMENTO: ['grupamento'],
  DESDOBRAMENTO: ['desdobramento'],
  BONIFICACAO: ['bonificação', 'bonificacao'],
}

/**
 * The deterministic "provider" (as in mcp-client.mjs): an investigated value is confirmed only if search-document
 * finds it verbatim; classification by keyword; extraction skipped. The first investigate task also exercises every
 * investigation tool once.
 */
const usedInvestigationTools = new Set()
async function answerTask(t, cli, runId, task) {
  const document = task.document
  if (task.kind === 'investigate') {
    const ctx = task.context ?? {}
    const tool = async (name, args) => {
      const r = await call(t, cli, name, { run_id: runId, document, ...args })
      if (r.ok) usedInvestigationTools.add(name)
      else t.warn(false, `${name} on ${document} failed: ${r.sc?.error} ${r.sc?.message ?? ''}`)
      return r
    }
    if (INVESTIGATION_TOOLS.some((n) => n !== 'search-document' && !usedInvestigationTools.has(n))) {
      const text = await tool('get-page-text', { page: 1 })
      if (text.ok) t.check(Array.isArray(text.sc.result?.lines ?? text.sc.result) || typeof text.sc.result === 'object', 'get-page-text returned no lines')
      const img = await mcp(cli, 'get-page-image', { run_id: runId, document, page: 1, dpi: 72 })
      const png = img.raw?.content?.find((c) => c.type === 'image')
      t.capture('json', 'tools/call get-page-image', { arguments: { run_id: runId, document, page: 1, dpi: 72 }, [img.ok ? 'result' : 'error']: img.sc, image: png ? { mimeType: png.mimeType, base64_chars: png.data.length } : null })
      if (img.ok) {
        usedInvestigationTools.add('get-page-image')
        t.check(png?.mimeType === 'image/png' && Buffer.from(png.data, 'base64').subarray(1, 4).toString() === 'PNG', 'get-page-image: no PNG image block')
      } else t.warn(false, `get-page-image failed: ${img.sc?.error}`)
      const ticker = TICKERS[document]
      const golden = await tool('lookup-golden-record', ticker ? { ticker } : { name: document.split('_').slice(1, 3).join(' ') })
      if (golden.ok) t.note(`lookup-golden-record ${ticker}: ${JSON.stringify(golden.sc.result).slice(0, 160)}`)
      await tool('check-dates', {})
      await tool('check-amounts', {})
      await tool('trading-calendar', { date: '2026-06-16' })
      await tool('validate-identifier', { kind: 'isin', value: 'BRRVBRACNOR9' })
    }
    const fields = []
    for (const f of ctx.flagged_fields ?? []) {
      const needle = f.raw_text ?? (f.value == null ? null : String(f.value))
      if (!needle) {
        fields.push({ field: f.field, verdict: 'UNRESOLVED', value: null, confidence_after: 0.2, evidence_quotes: [], note: 'Not stated in the document' })
        continue
      }
      const r = await tool('search-document', { query: needle, max_results: 5 })
      const hit = (r.sc?.result ?? []).find?.((h) => norm(h.text).includes(norm(needle)))
      fields.push(hit
        ? { field: f.field, verdict: 'CONFIRMED', value: null, confidence_after: 0.95, evidence_quotes: [hit.text], note: `Found verbatim on page ${hit.page}` }
        : { field: f.field, verdict: 'UNRESOLVED', value: null, confidence_after: 0.3, evidence_quotes: [], note: 'Value not found verbatim in the document' })
    }
    const label = ctx.classification?.label
    let classification = { verdict: 'NOT_REVIEWED', event_type: label ?? '', confidence: 0, evidence_quotes: [], note: '' }
    if ((ctx.triggers ?? []).some((x) => /CLASSIF|CL-00/.test(x)) && KEYWORDS[label]) {
      for (const kw of KEYWORDS[label]) {
        const r = await tool('search-document', { query: kw, max_results: 3 })
        const hit = (r.sc?.result ?? []).find?.((h) => norm(h.text).includes(norm(kw)))
        if (hit) { classification = { verdict: 'CONFIRMED', event_type: label, confidence: 0.95, evidence_quotes: [hit.text], note: `Body says "${kw}"` }; break }
      }
      if (classification.verdict === 'NOT_REVIEWED') classification = { ...classification, verdict: 'UNRESOLVED', note: 'No body marker found' }
    }
    const confirmed = fields.filter((f) => f.verdict === 'CONFIRMED').length
    const result = { classification, fields, summary: `e2e check: ${confirmed}/${fields.length} flagged values found verbatim in the document.` }
    const r = await call(t, cli, 'submit-task-result', { run_id: runId, task_id: task.task_id, result, usage: { model: 'e2e-deterministic-model', input_tokens: 0, output_tokens: 0 } })
    ok(t, r, `submit-task-result (${document})`)
    t.note(`investigate ${document}: ${confirmed}/${fields.length} confirmed → ${r.sc.task_outcome?.task_status} ${r.sc.task_outcome?.decision ?? ''}`)
    return r.sc
  }
  if (task.kind === 'classify') {
    const text = norm(task.document_text?.text)
    const scores = Object.entries(KEYWORDS).map(([k, kws]) => [k, kws.reduce((n, kw) => n + text.split(norm(kw)).length - 1, 0)]).sort((a, b) => b[1] - a[1])
    const [best, n] = scores[0]
    const result = n > 0 ? { event_type: best, confidence: 0.85, reason: `keyword vote (${n} mentions)` } : { event_type: 'NAO_EVENTO', confidence: 0.5, reason: 'no marker' }
    const r = await call(t, cli, 'submit-task-result', { run_id: runId, task_id: task.task_id, result })
    return ok(t, r, `submit-task-result classify (${document})`)
  }
  const r = await call(t, cli, 'skip-task', { run_id: runId, task_id: task.task_id, reason: 'the e2e suite has no extraction model' })
  return ok(t, r, `skip-task (${document})`)
}

/** Polls get-run-status (captured as one aggregated transcript) and answers the delegated tasks until the execution ends. */
async function drive(t, cli, ids, { timeout = EXEC_TIMEOUT, answer = true } = {}) {
  const polls = []
  const answered = new Set()
  const t0 = Date.now()
  let view
  for (;;) {
    const r = await mcp(cli, 'get-run-status', ids)
    if (!r.ok) {
      t.capture('json', 'tools/call get-run-status', { arguments: ids, error: r.sc })
      if (r.sc?.error === 'transport_error' && Date.now() - t0 < timeout) { await sleep(10_000); continue }
      throw new Error(`get-run-status failed: ${JSON.stringify(r.sc).slice(0, 300)}`)
    }
    view = r.sc
    polls.push({ at: new Date().toISOString().slice(11, 19), status: view.status, counts: view.counts, pending: view.pending_tasks?.length ?? 0 })
    if (FINAL.includes(view.status)) break
    if (Date.now() - t0 > timeout) {
      t.capture('json', `tools/call get-run-status (${polls.length} polls)`, { arguments: ids, polls, result: shorten(view) })
      throw new Error(`execution #${view.execution_number} still ${view.status} after ${Math.round(timeout / 60000)} min`)
    }
    if (answer && view.status === 'awaiting_client') {
      const p = await call(t, cli, 'get-pending-tasks', ids)
      const fresh = (ok(t, p, 'get-pending-tasks').pending_tasks ?? []).filter((x) => !answered.has(x.task_id))
      for (const task of fresh) { answered.add(task.task_id); await answerTask(t, cli, ids.run_id, task) }
      if (fresh.length) continue
    }
    await sleep(8000)
  }
  t.capture('json', `tools/call get-run-status (${polls.length} polls)`, { arguments: ids, polls, result: shorten(view) })
  t.note(`execution #${view.execution_number} ${view.status} after ${Math.round((Date.now() - t0) / 1000)} s: ${JSON.stringify(view.counts)}; ${answered.size} task(s) answered`)
  return view
}

/** Writes the output files of an execution and checks every SHA-256 (the file's, and run_manifest.json's list). */
function writeOutputs(t, files, dir, { manifestStrict = true } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const byName = {}
  for (const f of files) {
    const name = path.basename(f.path)
    fs.writeFileSync(path.join(dir, name), f.content, 'utf8')
    byName[name] = f
    t.check(sha(Buffer.from(f.content, 'utf8')) === f.sha256, `sha256 of ${f.path} differs from the one reported`)
  }
  const mf = files.find((f) => f.path.endsWith('run_manifest.json'))
  t.check(mf, 'no run_manifest.json among the outputs')
  const manifest = JSON.parse(mf.content)
  const listed = manifest.outputs ?? []
  const bad = listed.filter((o) => !byName[o.file] || sha(Buffer.from(byName[o.file].content, 'utf8')) !== o.sha256)
  const msg = `${bad.length} file(s) of run_manifest.json missing or with another SHA-256: ${bad.map((o) => o.file).join(', ')}` +
    (manifestStrict ? '' : ' (regenerated after the review; run_manifest.json was not)')
  if (manifestStrict) t.check(bad.length === 0, msg)
  else t.warn(bad.length === 0, msg)
  t.note(`${files.length} file(s) written to ${path.relative(REPO, dir)}; ${listed.length - bad.length}/${listed.length} manifest entries match`)
  return manifest
}

async function rpcStatus(headers) {
  const r = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  return { status: r.status, wwwAuthenticate: r.headers.get('www-authenticate'), body: (await r.text()).slice(0, 300) }
}

// ------------------------------------------------------------------ accounts
const form = (o) => new URLSearchParams(o)
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

/** Starts the code sign-in of an MCP client without a browser (client mantis-mcp, planning/12 §6). */
async function startDevice(scopes) {
  const r = await fetch(new URL('/oauth/device', API), { method: 'POST', body: form({ client_id: 'mantis-mcp', scope: [...scopes, 'offline_access'].join(' ') }) })
  const start = await r.json()
  if (!start.user_code) throw new Error(`device flow: ${r.status} ${JSON.stringify(start)}`)
  return start
}
/** The client's poll for its tokens once the code is approved. */
async function pollDevice(start) {
  const r = await fetch(new URL('/oauth/token', API), { method: 'POST', body: form({ grant_type: DEVICE_GRANT, device_code: start.device_code, client_id: 'mantis-mcp' }) })
  return { status: r.status, body: await r.json() }
}
/** The whole code sign-in, the code approved with the account's web session (POST /api/oauth/verify, as the /device page does). */
async function deviceSignIn(api, scopes) {
  const start = await startDevice(scopes)
  const approve = await api.post('/api/oauth/verify', { form: { user_code: start.user_code, approve: 'true' } })
  if (!approve.ok()) throw new Error(`device approval: ${approve.status()} ${(await approve.text()).slice(0, 200)}`)
  const { status, body } = await pollDevice(start)
  if (!body.access_token) throw new Error(`device token: ${status} ${JSON.stringify(body)}`)
  return { token: body.access_token, refresh: body.refresh_token, scopes: (body.scope ?? '').split(' ').filter(Boolean), expiresIn: body.expires_in }
}

async function createAccount(label, grants) {
  const api = await request.newContext({ baseURL: API, extraHTTPHeaders: { 'X-CAE-Client': 'web' } })
  const account = { name: `MCP suite ${label}`, email: `mcp-suite-${label.toLowerCase()}-${STAMP}@mantis.test`, password: `mcp suite ${label} password ${STAMP}` }
  const r = await api.post('/api/auth/signup', { data: { ...account, lang: 'en' } })
  if (!r.ok()) throw new Error(`sign-up ${label}: ${r.status()} ${(await r.text()).slice(0, 200)}`)
  const out = { account, api, tokens: {} }
  for (const [key, scopes] of Object.entries(grants)) out.tokens[key] = await deviceSignIn(api, scopes)
  return out
}
const grantView = (g) => ({ scopes: g.scopes, expires_in: g.expiresIn, access_token: '••••', refresh_token: g.refresh ? '••••' : undefined })
const FULL = ['documents:read', 'documents:write', 'golden:read', 'golden:write', 'runs:read', 'runs:write', 'reviews:write', 'telemetry:read']
const READ_ONLY = ['documents:read', 'golden:read', 'runs:read', 'telemetry:read']

// ------------------------------------------------------------------ browser (screenshots of the web UI)
let browser = null
let page = null
async function openBrowser(account) {
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: process.env.HEADLESS !== '0' })
    const context = await browser.newContext({ viewport: { width: 1600, height: 940 } })
    await englishNoTour(context)
    await signIn(context, BASE, account)
    page = await context.newPage()
    page.setDefaultTimeout(20_000)
    await page.goto(BASE)
    await page.locator('header.titlebar').waitFor()
  } catch (e) {
    console.log(`(browser unavailable: ${e.message.split('\n')[0]}; steps run without screenshots)`)
    page = null
  }
}
async function showRun(runId, executionId) {
  await page.goto(BASE)
  await page.evaluate((id) => localStorage.setItem('cae.currentRun', id), runId)
  await page.reload()
  await page.locator('header.titlebar').waitFor()
  const picker = page.locator('select[data-action="pick-execution"]')
  if (executionId) {
    await waitFor(async () => (await picker.locator(`option[value="${executionId}"]`).count()) > 0, { timeout: 30_000, what: 'the execution in the picker' })
    await picker.selectOption(executionId)
  }
  await waitFor(async () => (await page.locator('footer').innerText()).includes('AI worker ok'), { timeout: 20_000, what: 'the status bar' }).catch(() => {})
  await sleep(2000)
}
const bodyText = () => page.locator('body').innerText()

// ================================================================== 1. access
const state = {}
let A, B, cliA, cliRO, cliB

suite.startSection('Access', 'OAuth only (personal access tokens are gone): each MCP client signs in with the code flow (client mantis-mcp, approved with the account\'s session) and gets tokens bound to /mcp. No token, a revoked token or a former personal token → 401 invalid_token pointing to the sign-in, a foreign Origin → 403 (DNS-rebinding guard). tools/list exposes every tool; a read-only sign-in gets insufficient_scope on a write tool.')
await suite.step(null, 'Create account A (a full sign-in + a read-only sign-in) and account B; their MCP clients sign in with a code (mantis-mcp)', async (t) => {
  A = await createAccount('A', { full: FULL, readonly: READ_ONLY })
  B = await createAccount('B', { full: FULL })
  t.capture('json', 'POST /api/auth/signup + POST /oauth/device + POST /api/oauth/verify + POST /oauth/token (device_code)', {
    A: { email: A.account.email, full: grantView(A.tokens.full), readonly: grantView(A.tokens.readonly) },
    B: { email: B.account.email, full: grantView(B.tokens.full) },
  })
  t.actual(`account A ${A.account.email}: full sign-in (${A.tokens.full.scopes.length} scopes, refresh token ${A.tokens.full.refresh ? 'issued' : 'missing'}, expires_in ${A.tokens.full.expiresIn} s), read-only sign-in (${A.tokens.readonly.scopes.join(', ')})`)
  t.actual(`account B ${B.account.email}: full sign-in (${B.tokens.full.scopes.length} scopes)`)
  t.check(A.tokens.full.token && A.tokens.readonly.token && B.tokens.full.token, 'tokens not returned')
  t.check(!A.tokens.full.token.startsWith('cae_pat_'), 'a personal access token was returned')
  t.check(A.tokens.full.refresh, 'no refresh token (offline_access)')
  t.check(A.tokens.full.expiresIn <= 24 * 3600, `expires_in ${A.tokens.full.expiresIn} (more than a day)`)
  t.check(!A.tokens.readonly.scopes.some((s) => s.endsWith(':write')), `the read-only sign-in got write scopes: ${A.tokens.readonly.scopes.join(' ')}`)
}, {
  steps: ['POST /api/auth/signup for account A and account B', 'For each sign-in: POST /oauth/device {client_id: mantis-mcp, scope}', 'POST /api/oauth/verify {user_code, approve: true} with the account\'s web session', 'POST /oauth/token {grant_type: device_code}'],
  expected: 'Both accounts are created; every sign-in returns an access token (not a cae_pat_ personal token) lasting at most a day and a refresh token; the read-only sign-in has no write scope.',
})
await suite.step(null, 'No token → 401 (WWW-Authenticate: Bearer resource_metadata=… → the OAuth sign-in)', async (t) => {
  const none = await rpcStatus({})
  t.capture('json', 'POST /mcp tools/list (no Authorization)', none)
  t.actual(`POST /mcp without a token → HTTP ${none.status}`)
  t.actual(`WWW-Authenticate: ${none.wwwAuthenticate ?? '(none)'}`)
  t.check(none.status === 401, `no token: HTTP ${none.status}`)
  t.check(/^Bearer/i.test(none.wwwAuthenticate ?? ''), `WWW-Authenticate: ${none.wwwAuthenticate}`)
  t.check(/resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/.test(none.wwwAuthenticate ?? ''), `no resource_metadata: ${none.wwwAuthenticate}`)
}, {
  steps: ['POST /mcp tools/list without an Authorization header'],
  expected: 'HTTP 401 with a WWW-Authenticate: Bearer header whose resource_metadata points to /.well-known/oauth-protected-resource/mcp.',
})
await suite.step(null, 'A revoked sign-in → 401 invalid_token', async (t) => {
  const g = await deviceSignIn(A.api, READ_ONLY)
  const before = await rpcStatus({ Authorization: 'Bearer ' + g.token })
  const rv = await fetch(new URL('/oauth/revoke', API), { method: 'POST', body: form({ token: g.refresh, token_type_hint: 'refresh_token', client_id: 'mantis-mcp' }) })
  t.capture('json', 'POST /oauth/revoke (the refresh token)', { status: rv.status })
  const revoked = await rpcStatus({ Authorization: 'Bearer ' + g.token })
  t.capture('json', 'POST /mcp tools/list with the access token of the revoked sign-in', revoked)
  t.actual(`before revoking: /mcp → HTTP ${before.status}; POST /oauth/revoke → HTTP ${rv.status}`)
  t.actual(`after revoking: /mcp with the same access token → HTTP ${revoked.status}; WWW-Authenticate: ${revoked.wwwAuthenticate ?? '(none)'}`)
  t.check(before.status === 200, `before revoking: HTTP ${before.status}`)
  t.check(rv.ok, `revocation: HTTP ${rv.status}`)
  t.check(revoked.status === 401, `revoked token: HTTP ${revoked.status}`)
  t.check(/error="invalid_token"/.test(revoked.wwwAuthenticate ?? '') && /resource_metadata=/.test(revoked.wwwAuthenticate ?? ''), `WWW-Authenticate: ${revoked.wwwAuthenticate}`)
}, {
  steps: ['Sign A in again with a code (read-only)', 'POST /mcp tools/list with its access token', 'POST /oauth/revoke {token: its refresh token, client_id: mantis-mcp}', 'POST /mcp tools/list with the same access token'],
  expected: 'HTTP 200 before; the revocation succeeds and revokes the whole grant, so the access token gets HTTP 401 with error="invalid_token" and resource_metadata.',
})
await suite.step(null, 'A former personal access token (cae_pat_…) and a random token → 401 invalid_token (not 403, not 500)', async (t) => {
  const pat = await rpcStatus({ Authorization: 'Bearer cae_pat_' + 'A'.repeat(43) })
  const junk = await rpcStatus({ Authorization: 'Bearer not-a-mantis-token' })
  t.capture('json', 'POST /mcp tools/list (a cae_pat_… token)', pat)
  t.capture('json', 'POST /mcp tools/list (a random token)', junk)
  t.actual(`former personal token → HTTP ${pat.status}, ${/invalid_token/.test(pat.wwwAuthenticate ?? '') ? 'invalid_token' : 'no invalid_token'}; random token → HTTP ${junk.status}`)
  const rest = await fetch(new URL('/api/me/tokens', API), { headers: { Authorization: 'Bearer cae_pat_' + 'A'.repeat(43) } })
  t.actual(`GET /api/me/tokens (the token generator) → HTTP ${rest.status}`)
  t.check(pat.status === 401 && junk.status === 401, `HTTP ${pat.status} / ${junk.status}`)
  t.check(/error="invalid_token"/.test(pat.wwwAuthenticate ?? ''), `WWW-Authenticate: ${pat.wwwAuthenticate}`)
  t.check(rest.status === 401 || rest.status === 404, `/api/me/tokens → ${rest.status}`)
}, {
  steps: ['POST /mcp tools/list with a token shaped like a former personal access token (cae_pat_…)', 'POST /mcp tools/list with a random token', 'GET /api/me/tokens with that token'],
  expected: 'Both get HTTP 401 with error="invalid_token" (personal tokens are no longer accepted anywhere); the token endpoint no longer exists.',
})
await suite.step(null, 'A foreign Origin header → 403 (same origin allowed)', async (t) => {
  const foreign = await rpcStatus({ Authorization: `Bearer ${A.tokens.full.token}`, Origin: 'http://evil.example.com' })
  const same = await rpcStatus({ Authorization: `Bearer ${A.tokens.full.token}`, Origin: new URL(API).origin })
  t.capture('json', 'POST /mcp tools/list (Origin: http://evil.example.com)', foreign)
  t.capture('json', `POST /mcp tools/list (Origin: ${new URL(API).origin})`, { status: same.status, body: same.body.slice(0, 120) })
  t.actual(`Origin http://evil.example.com → HTTP ${foreign.status}${foreign.body.includes('origin_not_allowed') ? ', origin_not_allowed' : ''}`)
  t.actual(`Origin ${new URL(API).origin} → HTTP ${same.status}`)
  t.check(foreign.status === 403, `foreign Origin: HTTP ${foreign.status}`)
  t.check(foreign.body.includes('origin_not_allowed'), 'no origin_not_allowed error body')
  t.warn(same.status === 200, `same Origin: HTTP ${same.status}`)
}, {
  steps: ['POST /mcp tools/list with A\'s full token and Origin: http://evil.example.com', 'POST /mcp tools/list with A\'s full token and the API\'s own Origin'],
  expected: 'The foreign Origin gets HTTP 403 with origin_not_allowed; the same Origin gets HTTP 200.',
})
await suite.step(null, 'tools/list lists every tool (run, workflow and investigation tools)', async (t) => {
  cliA = await connect(A.tokens.full.token)
  cliRO = await connect(A.tokens.readonly.token)
  cliB = await connect(B.tokens.full.token)
  const { tools } = await cliA.listTools()
  const names = tools.map((x) => x.name).sort()
  t.capture('json', 'tools/list', { count: names.length, tools: tools.map((x) => ({ name: x.name, title: x.title ?? x.annotations?.title, readOnly: x.annotations?.readOnlyHint ?? false })) })
  const missing = [...RUN_TOOLS, ...WORKFLOW_TOOLS, ...INVESTIGATION_TOOLS].filter((n) => !names.includes(n))
  t.actual(`tools/list → ${names.length} tools; missing: ${missing.join(', ') || 'none'}`)
  t.check(missing.length === 0, `missing tools: ${missing.join(', ')}`)
  const extra = names.filter((n) => ![...RUN_TOOLS, ...WORKFLOW_TOOLS, ...INVESTIGATION_TOOLS].includes(n))
  t.note(`${names.length} tools${extra.length ? `; also: ${extra.join(', ')}` : ''}`)
  const ex = tools.find((x) => x.name === 'execute-run')
  t.actual(`execute-run input properties: ${Object.keys(ex?.inputSchema?.properties ?? {}).join(', ') || 'none'}`)
  t.check(ex?.inputSchema?.properties?.run_id, 'execute-run has no run_id input')
}, {
  steps: ['Connect MCP clients with A\'s full sign-in, A\'s read-only sign-in and B\'s sign-in', 'tools/list with A\'s full sign-in'],
  expected: `Every run tool (${RUN_TOOLS.length}), workflow tool (${WORKFLOW_TOOLS.length}) and investigation tool (${INVESTIGATION_TOOLS.length}) is listed; execute-run has a run_id input.`,
})
await suite.step(null, 'Read-only sign-in: reads work, a write tool → insufficient_scope', async (t) => {
  const list = await call(t, cliRO, 'list-runs', {})
  t.actual(`tools/call list-runs with the read-only token → ${list.ok ? `ok (${list.sc?.runs?.length ?? 0} runs)` : list.sc?.error}`)
  ok(t, list, 'list-runs (read-only)')
  const denied = await call(t, cliRO, 'create-run', { name: 'should not exist' })
  t.actual(`tools/call create-run with the read-only token → ${denied.ok ? 'success' : denied.sc?.error}; required: ${JSON.stringify(denied.sc?.details?.required ?? [])}`)
  const e = err(t, denied, 'insufficient_scope', 'create-run with a read-only token')
  t.check((e.details?.required ?? []).includes('runs:write'), `required scopes: ${JSON.stringify(e.details)}`)
  const denied2 = await call(t, cliRO, 'upload-golden-records', { csv: GOLDEN_CSV })
  t.actual(`tools/call upload-golden-records with the read-only token → ${denied2.ok ? 'success' : denied2.sc?.error}`)
  err(t, denied2, 'insufficient_scope', 'upload-golden-records with a read-only token')
}, {
  steps: ['tools/call list-runs {} with the read-only token', 'tools/call create-run {name} with the read-only token', 'tools/call upload-golden-records {csv} with the read-only token'],
  expected: 'list-runs succeeds; create-run fails with insufficient_scope requiring runs:write; upload-golden-records fails with insufficient_scope.',
})

// ================================================================== 1b. OAuth sign-in (the primary way in)
const VSCODE = 'https://vscode.dev/oauth/client-metadata.json'
const LOOPBACK = 'http://127.0.0.1:33418/'
const b64url = (buf) => buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
const oauth = {}

/** VS Code's loopback listener: catches the browser coming back with ?code=…&state=… (or ?error=…). */
function listenLoopback() {
  return new Promise((resolve, reject) => {
    let done
    const result = new Promise((r) => { done = r })
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, LOOPBACK)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<h1>Signed in to Mantis</h1><p>(e2e stand-in for VS Code) You can close this tab.</p>')
      done(Object.fromEntries(u.searchParams))
    })
    server.once('error', reject)
    server.listen(33418, '127.0.0.1', () => resolve({ result, close: () => server.close() }))
  })
}

await openBrowser(A.account)
suite.startSection('Sign-in with OAuth (as VS Code does it)',
  'No token to create: an anonymous call gets 401 with the Protected Resource Metadata URL; the metadata names Mantis as the authorization server; ' +
  'the browser opens the authorization URL (VS Code\'s real client id and loopback redirect), the user signs in and approves on the consent page; ' +
  'the code is exchanged with PKCE; the tokens work on /mcp only. The rest of this suite runs account A on this OAuth token.')
await suite.step(null, 'Discovery: 401 → resource_metadata → Protected Resource Metadata → authorization server metadata', async (t) => {
  const none = await rpcStatus({})
  t.capture('json', 'POST /mcp tools/list (no Authorization)', none)
  const prmUrl = /resource_metadata="([^"]+)"/.exec(none.wwwAuthenticate ?? '')?.[1]
  const scope = /scope="([^"]+)"/.exec(none.wwwAuthenticate ?? '')?.[1]
  t.actual(`POST /mcp without a token → HTTP ${none.status}; resource_metadata ${prmUrl ?? '(none)'}; scope ${scope ?? '(none)'}`)
  t.check(none.status === 401 && prmUrl, `401 with resource_metadata: ${none.status} ${none.wwwAuthenticate}`)
  const prm = await (await fetch(prmUrl)).json()
  t.capture('json', `GET ${prmUrl}`, prm)
  t.actual(`Protected Resource Metadata: resource ${prm.resource}, authorization_servers ${JSON.stringify(prm.authorization_servers)}`)
  t.check(prm.resource === MCP_URL, `PRM resource ${prm.resource} ≠ ${MCP_URL} (VS Code requires them to match)`)
  const issuer = prm.authorization_servers?.[0]
  const asUrl = new URL('/.well-known/oauth-authorization-server', issuer).toString()
  const as = await (await fetch(asUrl)).json()
  t.capture('json', `GET ${asUrl}`, shorten(as))
  t.actual(`authorization server metadata: issuer ${as.issuer}; PKCE ${JSON.stringify(as.code_challenge_methods_supported)}; client_id_metadata_document_supported ${as.client_id_metadata_document_supported}`)
  t.check(as.issuer === issuer, `issuer ${as.issuer} ≠ ${issuer}`)
  t.check(as.code_challenge_methods_supported?.includes('S256'), 'no S256 PKCE')
  t.check(as.client_id_metadata_document_supported === true, 'client ID metadata documents not advertised (VS Code would ask for a client id)')
  Object.assign(oauth, { scope, issuer, authorize: as.authorization_endpoint, token: as.token_endpoint })
  t.note(`authorization server ${issuer}: authorize ${as.authorization_endpoint}, token ${as.token_endpoint}; scope asked: ${scope}`)
}, {
  steps: ['POST /mcp tools/list without a token', 'Read resource_metadata and scope from WWW-Authenticate', 'GET the Protected Resource Metadata URL', 'GET /.well-known/oauth-authorization-server of the first authorization server'],
  expected: `HTTP 401 with resource_metadata; the metadata's resource is ${MCP_URL}; the authorization server's issuer matches, supports S256 PKCE and advertises client ID metadata documents.`,
})
let consentPage = null
await suite.step(null, 'The browser opens the authorization URL signed out: the sign-in page first', async (t) => {
  oauth.verifier = b64url(randomBytes(32))
  oauth.state = b64url(randomBytes(12))
  oauth.loopback = await listenLoopback().catch((e) => { throw new Error(`port 33418 busy (VS Code signing in right now?): ${e.message}`) })
  const url = new URL(oauth.authorize)
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: VSCODE, redirect_uri: LOOPBACK, state: oauth.state, scope: oauth.scope, resource: MCP_URL,
    code_challenge: b64url(createHash('sha256').update(oauth.verifier).digest()), code_challenge_method: 'S256',
  })) url.searchParams.set(k, v)
  t.capture('text', 'Authorization URL (what VS Code opens)', url.toString())
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await englishNoTour(ctx)
  consentPage = await ctx.newPage()
  consentPage.setDefaultTimeout(20_000)
  await consentPage.goto(url.toString())
  await consentPage.locator('[data-testid="auth-screen"]').waitFor()
  t.actual(`the authorization URL showed the sign-in screen at ${new URL(consentPage.url()).pathname}`)
  t.check(new URL(consentPage.url()).pathname === '/authorize', `landed on ${consentPage.url()}`)
  await consentPage.locator('[data-testid="auth-screen"] input[type="email"]').fill(A.account.email)
  await consentPage.locator('[data-testid="auth-screen"] input[autocomplete="current-password"]').fill(A.account.password)
  await click(consentPage.locator('[data-testid="auth-screen"] button[type=submit]'))
  await consentPage.locator('[data-testid="authorize-consent"] h2').waitFor({ timeout: 30_000 })
  t.actual(`after signing in as ${A.account.email}: the consent page is shown`)
}, {
  steps: ['Start the loopback listener on 127.0.0.1:33418 (stand-in for VS Code)', 'Build the authorization URL (VS Code client id, loopback redirect, state, scope, resource, S256 code challenge)', 'Open it in a signed-out browser', 'Sign in as A with email and password'],
  expected: 'The browser stays on /authorize and shows the sign-in screen; after signing in, the consent page appears.',
})
await suite.step(consentPage, 'Consent page: "Visual Studio Code wants to use your Mantis account", identified by vscode.dev, the scopes, Copilot opt-in', async (t) => {
  const text = await consentPage.locator('[data-testid="authorize-consent"]').innerText()
  t.capture('text', 'Consent page', text)
  t.actual(`consent page: client name ${text.includes('Visual Studio Code wants to use your Mantis account') ? 'shown' : 'missing'}, host vscode.dev ${text.includes('Identified by vscode.dev') ? 'shown' : 'missing'}, signed in as A ${text.includes(`Signed in as ${A.account.email}`) ? 'yes' : 'no'}`)
  t.actual(`scopes ${text.includes('Start and cancel executions') || text.includes('runs') ? 'listed' : 'missing'}; return address 127.0.0.1:33418 ${text.includes('127.0.0.1:33418') ? 'shown' : 'missing'}`)
  t.check(text.includes('Visual Studio Code wants to use your Mantis account'), 'no client name')
  t.check(text.includes('Identified by vscode.dev'), 'no client host')
  t.check(text.includes(`Signed in as ${A.account.email}`), 'not signed in as A')
  t.check(text.includes('Start and cancel executions') || text.includes('runs'), 'scopes not listed')
  t.check(await consentPage.locator('[data-testid="authorize-copilot"]').count() === 1, 'no Copilot opt-in')
  t.actual('the Copilot opt-in is present')
  t.check(text.includes('127.0.0.1:33418'), 'the return address is not shown')
}, {
  steps: ['Read the consent page text'],
  expected: 'It says "Visual Studio Code wants to use your Mantis account", "Identified by vscode.dev", "Signed in as" A\'s email, lists the scopes, has one Copilot opt-in and shows the return address 127.0.0.1:33418.',
})
await suite.step(consentPage, 'Approve: the browser goes back to the loopback address with the code and the state', async (t) => {
  await click(consentPage.locator('[data-testid="authorize-approve"]'))
  const back = await Promise.race([oauth.loopback.result, sleep(30_000).then(() => null)])
  oauth.loopback.close()
  t.capture('json', 'GET http://127.0.0.1:33418/?… (received by the stand-in for VS Code)', { ...back, code: back?.code ? `${back.code.slice(0, 6)}…` : undefined })
  t.actual(back ? `the loopback received: code ${back.code ? 'present' : 'missing'}, state ${back.state === oauth.state ? 'matches' : 'differs'}, iss ${back.iss}${back.error ? `, error ${back.error}` : ''}` : 'nothing reached the loopback within 30 s')
  t.check(back?.code, `no code came back: ${JSON.stringify(back)}`)
  t.check(back?.state === oauth.state, 'state differs')
  t.check(back?.iss === oauth.issuer, `iss ${back?.iss}`)
  oauth.code = back?.code
  await consentPage.waitForURL(/127\.0\.0\.1:33418/, { timeout: 10_000 }).catch(() => {})
}, {
  steps: ['Click Approve on the consent page', 'Wait (up to 30 s) for the browser to reach the loopback listener'],
  expected: `The loopback receives a code, the same state that was sent and iss = the authorization server's issuer.`,
})
await suite.step(null, 'Exchange the code with the PKCE verifier: access + refresh tokens for /mcp only', async (t) => {
  const form = (o) => new URLSearchParams(o)
  const wrong = await (await fetch(oauth.token, { method: 'POST', body: form({ grant_type: 'authorization_code', code: oauth.code, redirect_uri: LOOPBACK, client_id: VSCODE, code_verifier: b64url(randomBytes(32)), resource: MCP_URL }) })).json()
  t.capture('json', 'POST /oauth/token with a wrong code_verifier', wrong)
  t.actual(`token request with a wrong code_verifier → ${wrong.error ?? 'tokens issued'}`)
  t.check(wrong.error === 'invalid_grant', `a wrong verifier was accepted: ${JSON.stringify(wrong)}`)
  // The failed attempt burned the code (single use): sign in again silently in the same browser (already signed in, consent again).
  oauth.verifier = b64url(randomBytes(32))
  oauth.loopback = await listenLoopback()
  const url = new URL(oauth.authorize)
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: VSCODE, redirect_uri: LOOPBACK, state: oauth.state, scope: oauth.scope, resource: MCP_URL,
    code_challenge: b64url(createHash('sha256').update(oauth.verifier).digest()), code_challenge_method: 'S256' })) url.searchParams.set(k, v)
  await consentPage.goto(url.toString())
  await click(consentPage.locator('[data-testid="authorize-approve"]'))
  const back = await Promise.race([oauth.loopback.result, sleep(30_000).then(() => null)])
  oauth.loopback.close()
  const r = await fetch(oauth.token, { method: 'POST', body: form({ grant_type: 'authorization_code', code: back?.code, redirect_uri: LOOPBACK, client_id: VSCODE, code_verifier: oauth.verifier, resource: MCP_URL }) })
  const tokens = await r.json()
  t.capture('json', 'POST /oauth/token (authorization_code + code_verifier + resource)', { ...tokens, access_token: tokens.access_token ? '••••' : undefined, refresh_token: tokens.refresh_token ? '••••' : undefined })
  t.actual(`token request with the right code_verifier → HTTP ${r.status}; access token ${tokens.access_token ? 'issued' : 'missing'}, refresh token ${tokens.refresh_token ? 'issued' : 'missing'}, expires_in ${tokens.expires_in}`)
  t.check(r.ok && tokens.access_token && tokens.refresh_token, `token response ${r.status}`)
  t.check(tokens.expires_in > 3600, `expires_in ${tokens.expires_in}`)
  Object.assign(oauth, { access: tokens.access_token, refresh: tokens.refresh_token })
}, {
  steps: ['POST /oauth/token with the code and a wrong code_verifier', 'Open the authorization URL again with a new PKCE challenge and approve', 'POST /oauth/token with the new code, the right code_verifier and resource /mcp'],
  expected: 'The wrong verifier gets invalid_grant; the right one gets HTTP 200 with an access token and a refresh token, expires_in above 3600 s.',
})
await suite.step(null, 'The OAuth token on /mcp: tools/list and list-runs work; the REST API refuses it (audience binding)', async (t) => {
  const client = await connect(oauth.access)
  const { tools } = await client.listTools()
  const runs = await call(t, client, 'list-runs', {})
  ok(t, runs, 'list-runs with the OAuth token')
  await client.close()
  t.actual(`OAuth token on /mcp: tools/list → ${tools.length} tools; list-runs → ${runs.ok ? 'ok' : runs.sc?.error}`)
  t.check(tools.length >= 30, `${tools.length} tools`)
  const api = await fetch(new URL('/api/runs', API), { headers: { Authorization: `Bearer ${oauth.access}` } })
  t.capture('json', 'GET /api/runs with the MCP token', { status: api.status })
  t.actual(`GET /api/runs with the OAuth token → HTTP ${api.status}`)
  t.check(api.status === 401, `/api/runs with the MCP token → ${api.status}`)
  const refreshed = await (await fetch(oauth.token, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: oauth.refresh, client_id: VSCODE }) })).json()
  t.actual(`refresh_token grant → ${refreshed.access_token ? 'new access token issued' : refreshed.error}`)
  t.check(refreshed.access_token, `refresh failed: ${JSON.stringify(refreshed)}`)
  oauth.access = refreshed.access_token
  t.note(`${tools.length} tools; /api/runs → ${api.status}; refresh rotated the tokens`)
  cliA = await connect(oauth.access)
  t.note('from here on, account A calls the MCP server with this OAuth token')
}, {
  steps: ['Connect an MCP client with the OAuth access token', 'tools/list and tools/call list-runs {}', 'GET /api/runs with the same token', 'POST /oauth/token grant_type=refresh_token', 'Reconnect account A\'s MCP client with the refreshed token'],
  expected: 'tools/list returns at least 30 tools and list-runs succeeds; the REST API answers HTTP 401; the refresh grant returns a new access token.',
})
await suite.step(page, 'Your account → Connected devices lists Visual Studio Code (no token was created)', async (t) => {
  t.check(page, 'no browser')
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  await click(page.locator('[data-testid="account-menu"]'))
  await click(page.locator('.account-dropdown button[role=menuitem]', { hasText: 'Your account' }))
  await click(page.locator('[data-testid="account-tab-devices"]'))
  const row = page.locator('[data-testid="device-row"]', { hasText: 'Visual Studio Code' })
  await row.waitFor({ timeout: 10_000 })
  t.actual('a "Visual Studio Code" row is listed in Connected devices')
  t.check((await row.innerText()).includes('Start and cancel executions') || (await row.innerText()).length > 20, 'no scopes on the row')
  const codeRows = await page.locator('[data-testid="device-row"]', { hasText: 'MCP client (code sign-in)' }).count()
  t.actual(`"MCP client (code sign-in)" rows (this suite's code sign-ins): ${codeRows}`)
  t.check(codeRows >= 2, `${codeRows} code sign-in rows`)
  const gone = await A.api.get('/api/me/tokens')
  t.actual(`GET /api/me/tokens (the former token generator) → HTTP ${gone.status()}; key icon in the header: ${await page.locator('[data-action="access-tokens"]').count() ? 'present' : 'absent'}`)
  t.check(gone.status() === 404, `/api/me/tokens → ${gone.status()}`)
  t.check(await page.locator('[data-action="access-tokens"]').count() === 0, 'the Access tokens button is still in the header')
  t.note(await row.innerText())
}, {
  steps: ['Open the web app as A', 'Account menu → Your account → Connected devices', 'Count the code sign-in rows', 'GET /api/me/tokens with A\'s session'],
  expected: 'A "Visual Studio Code" row with its scopes and the code sign-ins ("MCP client (code sign-in)") are listed; the token generator is gone (HTTP 404, no key icon).',
})
await suite.step(page, 'A client without a browser: the /device page shows "MCP client (code sign-in)", its scopes and that it works on MCP only', async (t) => {
  t.check(page, 'no browser')
  const start = await startDevice(READ_ONLY)
  t.capture('json', 'POST /oauth/device {client_id: mantis-mcp}', { ...start, device_code: '••••' })
  t.actual(`the client shows: open ${start.verification_uri} and enter ${start.user_code} (expires in ${start.expires_in} s)`)
  const early = await pollDevice(start)
  t.actual(`its poll before approval → ${early.body.error}`)
  t.check(early.body.error === 'authorization_pending', `poll before approval: ${JSON.stringify(early.body)}`)
  await page.goto(start.verification_uri_complete ?? `${BASE}/device?user_code=${start.user_code}`)
  const box = page.locator('[data-testid="device-approval"]')
  await box.waitFor()
  await click(box.locator('button[type=submit]'))
  await box.locator('h2').waitFor()
  const text = await box.innerText()
  t.capture('text', '/device page', text)
  t.actual(`page: "${(await box.locator('h2').innerText()).trim()}"; MCP-only note ${await page.locator('[data-testid="device-mcp-only"]').count() ? 'shown' : 'missing'}; write scopes listed: ${/Upload|Start and cancel/.test(text) ? 'yes' : 'no'}`)
  t.check(text.includes('MCP client (code sign-in) wants to access your Mantis account'), 'client name not shown')
  t.check(await page.locator('[data-testid="device-mcp-only"]').count() === 1, 'no MCP-only note')
  await click(box.getByRole('button', { name: 'Approve' }))
  await box.locator('[role=status]').waitFor()
  const done = await pollDevice(start)
  t.capture('json', 'POST /oauth/token (device_code) after approval', { status: done.status, scope: done.body.scope, expires_in: done.body.expires_in, access_token: done.body.access_token ? '••••' : undefined })
  const onMcp = await rpcStatus({ Authorization: 'Bearer ' + done.body.access_token })
  const onApi = await fetch(new URL('/api/runs', API), { headers: { Authorization: 'Bearer ' + done.body.access_token } })
  t.actual(`after Approve: token ${done.body.access_token ? 'issued' : 'missing'} (${done.body.scope}); /mcp → HTTP ${onMcp.status}; /api/runs → HTTP ${onApi.status}`)
  t.check(done.body.access_token && onMcp.status === 200, `token / mcp: ${done.status} ${onMcp.status}`)
  t.check(onApi.status === 401, `/api/runs with the MCP token → ${onApi.status}`)
}, {
  steps: ['POST /oauth/device {client_id: mantis-mcp, read-only scopes} (what the client does)', 'Poll POST /oauth/token before approving', 'Open verification_uri_complete in the browser signed in as A and click Continue', 'Read the page, then click Approve', 'Poll POST /oauth/token again', 'Call /mcp and /api/runs with the token'],
  expected: 'The poll before approval gets authorization_pending; the page says "MCP client (code sign-in) wants to access your Mantis account", lists the read-only scopes and notes it works on MCP only; after Approve the token works on /mcp (HTTP 200) and the REST API refuses it (HTTP 401).',
})

// ================================================================== 2. build a run
suite.startSection('Build a run in several calls', 'create-run, golden records (invalid → errors, valid → library + run), list-golden-sets, set-run-golden-set, add-documents (duplicate reused, .exe rejected, same name different content → NAME_EXISTS), list-documents, get-document (text / pages / base64), rename-run, remove-document.')
await suite.step(null, 'create-run', async (t) => {
  const r = await call(t, cliA, 'create-run', { name: `MCP suite ${STAMP}` })
  const run = ok(t, r, 'create-run')
  state.runId = run.run_id
  state.runName = run.name
  t.actual(`create-run → ${r.ok ? `run ${run?.run_id} "${run?.name}", ${run?.documents?.length} documents, ${run?.executions?.length} executions, ui_url ${run?.ui_url}` : r.sc?.error}`)
  t.check(run.run_id && run.name === `MCP suite ${STAMP}`, `unexpected run: ${JSON.stringify(run).slice(0, 200)}`)
  t.check(Array.isArray(run.documents) && run.documents.length === 0, 'a new run should have no documents')
  t.check(Array.isArray(run.executions) && run.executions.length === 0, 'a new run should have no executions')
  t.check(String(run.ui_url ?? '').includes(run.run_id), 'ui_url does not point to the run')
}, {
  steps: ['tools/call create-run {name: "MCP suite <stamp>"}'],
  expected: 'A new run with the given name, no documents, no executions and a ui_url that contains the run id.',
})
await suite.step(null, 'upload-golden-records: an invalid CSV → golden_invalid with the errors listed', async (t) => {
  const r = await call(t, cliA, 'upload-golden-records', { csv: 'foo,bar\n1,2\n', name: `mcp-suite invalid ${STAMP}` })
  t.actual(`upload-golden-records with an invalid CSV → ${r.ok ? 'success' : r.sc?.error}; ${(r.sc?.details?.errors ?? []).length} error(s) listed`)
  const e = err(t, r, 'golden_invalid', 'invalid CSV')
  t.check((e.details?.errors ?? []).length > 0, 'no errors listed')
}, {
  steps: ['tools/call upload-golden-records {csv: "foo,bar\\n1,2\\n", name}'],
  expected: 'The call fails with golden_invalid and lists at least one error in details.errors.',
})
await suite.step(null, 'upload-golden-records: valid CSV with run_id + make_default', async (t) => {
  const r = await call(t, cliA, 'upload-golden-records', { csv: GOLDEN_CSV, name: `mcp-suite golden ${STAMP}`, make_default: true, run_id: state.runId })
  const g = ok(t, r, 'upload-golden-records')
  state.goldenId = g.golden_set_id
  t.actual(`upload-golden-records → golden set ${g.golden_set_id}: ${g.rows} rows, default_for_new_runs ${g.default_for_new_runs}, run_id ${g.run_id === state.runId ? 'echoed' : g.run_id}`)
  t.check(g.rows === 12, `rows ${g.rows}`)
  t.check(g.default_for_new_runs === true, 'not the default for new runs')
  t.check(g.run_id === state.runId, 'run_id not echoed')
}, {
  steps: ['tools/call upload-golden-records {csv: golden records.csv, name, make_default: true, run_id}'],
  expected: 'A golden set with 12 rows, default for new runs, with the run_id echoed.',
})
await suite.step(null, 'list-golden-sets shows the set (default, used by the run)', async (t) => {
  const r = await call(t, cliA, 'list-golden-sets', {})
  const sets = ok(t, r, 'list-golden-sets').golden_sets
  const mine = sets.find((s) => s.golden_set_id === state.goldenId)
  t.actual(`list-golden-sets → ${sets.length} set(s); the uploaded set: ${mine ? `${mine.rows} rows, default_for_new_runs ${mine.default_for_new_runs}, runs_using_it ${mine.runs_using_it}` : 'not listed'}`)
  t.check(mine, 'the uploaded set is not listed')
  t.check(mine.default_for_new_runs === true && mine.rows === 12, `default/rows: ${JSON.stringify(mine)}`)
  t.check(mine.runs_using_it >= 1, `runs_using_it ${mine.runs_using_it}`)
  t.note(`${sets.length} set(s) in A's library`)
}, {
  steps: ['tools/call list-golden-sets {}'],
  expected: 'The uploaded set is listed with 12 rows, default_for_new_runs true and runs_using_it ≥ 1.',
})
await suite.step(null, 'set-run-golden-set (and get-run shows it)', async (t) => {
  ok(t, await call(t, cliA, 'set-run-golden-set', { run_id: state.runId, golden_set_id: state.goldenId }), 'set-run-golden-set')
  t.actual('set-run-golden-set with the uploaded set → ok')
  const bad = await call(t, cliA, 'set-run-golden-set', { run_id: state.runId, golden_set_id: '00000000-0000-0000-0000-000000000001' })
  t.actual(`set-run-golden-set with an unknown set → ${bad.ok ? 'success' : bad.sc?.error}`)
  err(t, bad, 'golden_not_found', 'an unknown golden set')
  const run = ok(t, await call(t, cliA, 'get-run', { run_id: state.runId }), 'get-run')
  t.actual(`get-run golden_set_id ${run.golden?.golden_set_id}${run.golden?.golden_set_id === state.goldenId ? ' (the uploaded set)' : ''}`)
  t.check(run.golden?.golden_set_id === state.goldenId, `get-run golden: ${JSON.stringify(run.golden)}`)
}, {
  steps: ['tools/call set-run-golden-set {run_id, golden_set_id: uploaded set}', 'tools/call set-run-golden-set {run_id, golden_set_id: unknown id}', 'tools/call get-run {run_id}'],
  expected: 'The first call succeeds; the unknown set fails with golden_not_found; get-run shows the uploaded golden set.',
})
await suite.step(null, `add-documents: 2 PDFs as base64 (${D1}, ${D4})`, async (t) => {
  const r = await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [b64Doc(D1), b64Doc(D4)] })
  const res = ok(t, r, 'add-documents')
  t.actual(`add-documents → stored ${res.documents.length}, rejected ${res.rejected.length}`)
  t.check(res.documents.length === 2 && res.rejected.length === 0, `stored ${res.documents.length}, rejected ${res.rejected.length}`)
  state.docs = Object.fromEntries(res.documents.map((d) => [d.file_name, d.document_id]))
  for (const n of [D1, D4]) t.check(res.documents.find((d) => d.file_name === n)?.sha256 === sha(bytesOf(n)), `sha256 of ${n}`)
  t.actual(`SHA-256 of ${D1} and ${D4} equal to the files`)
}, {
  steps: [`tools/call add-documents {run_id, documents: [${D1}, ${D4}] as base64}`],
  expected: 'Both documents stored, none rejected; each reported sha256 equals the SHA-256 of the file.',
})
await suite.step(null, 'add-documents: the same file again → reused (same document id)', async (t) => {
  const res = ok(t, await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [b64Doc(D1)] }), 'add-documents duplicate')
  t.actual(`add-documents ${D1} again → ${res.documents.length} document(s), id ${res.documents[0]?.document_id === state.docs[D1] ? 'the same as before' : res.documents[0]?.document_id}`)
  t.check(res.documents.length === 1 && res.documents[0].document_id === state.docs[D1], `duplicate not reused: ${JSON.stringify(res.documents)}`)
}, {
  steps: [`tools/call add-documents {run_id, documents: [${D1}] as base64} (already in the run)`],
  expected: 'One document returned with the same document id as before (reused, not duplicated).',
})
await suite.step(null, 'add-documents: a .exe name → rejected (UNSUPPORTED_TYPE)', async (t) => {
  const e = err(t, await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [{ name: 'setup.exe', content_base64: Buffer.from('MZ fake').toString('base64') }] }), 'no_documents', '.exe')
  t.actual(`add-documents setup.exe → ${e.error}; rejected: ${e.details?.rejected?.[0]?.error}`)
  t.check(e.details?.rejected?.[0]?.error === 'UNSUPPORTED_TYPE', `rejected: ${JSON.stringify(e.details)}`)
}, {
  steps: ['tools/call add-documents {run_id, documents: [setup.exe as base64]}'],
  expected: 'The call fails with no_documents; the file is rejected with UNSUPPORTED_TYPE.',
})
await suite.step(null, 'add-documents: same name, different content → NAME_EXISTS', async (t) => {
  const e = err(t, await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [{ name: D1, content_base64: bytesOf(D3).toString('base64') }] }), 'no_documents', 'same name')
  t.actual(`add-documents ${D1} with other content → ${e.error}; rejected: ${e.details?.rejected?.[0]?.error}`)
  t.check(e.details?.rejected?.[0]?.error === 'NAME_EXISTS', `rejected: ${JSON.stringify(e.details)}`)
}, {
  steps: [`tools/call add-documents {run_id, documents: [name ${D1}, content of ${D3}]}`],
  expected: 'The call fails with no_documents; the file is rejected with NAME_EXISTS.',
})
await suite.step(null, 'list-documents: 2 documents, state not_executed', async (t) => {
  const docs = ok(t, await call(t, cliA, 'list-documents', { run_id: state.runId }), 'list-documents').documents
  t.actual(`list-documents → ${docs.length} documents; states: ${docs.map((d) => `${d.file_name} ${d.state}${d.latest === null ? ' (latest null)' : ''}`).join(', ')}`)
  t.check(docs.length === 2, `${docs.length} documents`)
  t.check(docs.every((d) => d.state === 'not_executed' && d.latest === null), `states: ${docs.map((d) => d.state).join(', ')}`)
}, {
  steps: ['tools/call list-documents {run_id}'],
  expected: '2 documents, each with state not_executed and latest null.',
})
await suite.step(null, 'get-document: text (untrusted, page markers), pages, base64 (bytes equal to the file)', async (t) => {
  const id = state.docs[D1]
  const text = ok(t, await call(t, cliA, 'get-document', { run_id: state.runId, document_id: id, format: 'text' }), 'get-document text')
  const part = text.parts?.[0]
  t.actual(`format text → ${part?.text?.length ?? 0} chars; wrapped in <document untrusted="true">: ${part?.text?.startsWith('<document untrusted="true">') ? 'yes' : 'no'}; page marker: ${part?.text?.includes('--- page 1 ---') ? 'yes' : 'no'}; notice: ${text.notice ?? '(none)'}`)
  t.check(part?.text?.startsWith('<document untrusted="true">') && part.text.trimEnd().endsWith('</document>'), 'text not wrapped as untrusted')
  t.check(part.text.includes('--- page 1 ---'), 'no page marker')
  t.check(/energ[ée]tica/i.test(part.text), 'the issuer is not in the text')
  t.check(/untrusted/i.test(text.notice ?? ''), 'no untrusted notice')
  const pages = ok(t, await call(t, cliA, 'get-document', { run_id: state.runId, document_id: id, format: 'pages' }), 'get-document pages')
  const pt = pages.parts?.[0]?.pages_text ?? []
  t.actual(`format pages → ${pt.length} page(s), first page ${pt[0]?.page}`)
  t.check(pt.length >= 1 && pt[0].page === 1 && pt[0].text.startsWith('<document untrusted="true">'), `pages: ${JSON.stringify(shorten(pt, 60))}`)
  const bin = ok(t, await call(t, cliA, 'get-document', { run_id: state.runId, document_id: id, format: 'base64' }), 'get-document base64')
  t.actual(`format base64 → ${bin.size_bytes} bytes; bytes ${Buffer.from(bin.content_base64 ?? '', 'base64').equals(bytesOf(D1)) ? 'equal to' : 'different from'} ${D1}; sha256 ${bin.sha256 === sha(bytesOf(D1)) ? 'matches' : 'differs'}`)
  t.check(Buffer.from(bin.content_base64, 'base64').equals(bytesOf(D1)), 'base64 bytes differ from the file')
  t.check(bin.sha256 === sha(bytesOf(D1)) && bin.size_bytes === bytesOf(D1).length, 'sha256/size differ')
  const html = await call(t, cliA, 'get-document', { run_id: state.runId, document_id: id, format: 'html' })
  t.actual(`format html → ${html.ok ? 'success' : html.sc?.error}`)
  err(t, html, 'invalid_argument', 'format html')
}, {
  steps: [`tools/call get-document {run_id, document_id of ${D1}, format: "text"}`, 'tools/call get-document {…, format: "pages"}', 'tools/call get-document {…, format: "base64"}', 'tools/call get-document {…, format: "html"}'],
  expected: 'text is wrapped in <document untrusted="true">…</document> with page markers, mentions the issuer and comes with an untrusted notice; pages starts at page 1, also wrapped; base64 bytes, sha256 and size equal the file; format html fails with invalid_argument.',
})
await suite.step(null, 'rename-run', async (t) => {
  const name = `MCP suite ${STAMP} (renamed)`
  const r = ok(t, await call(t, cliA, 'rename-run', { run_id: state.runId, name }), 'rename-run')
  t.actual(`rename-run → name "${r.name}"`)
  t.check(r.name === name, `name ${r.name}`)
  const run = ok(t, await call(t, cliA, 'get-run', { run_id: state.runId }), 'get-run')
  t.actual(`get-run → name "${run.name}"`)
  t.check(run.name === name, `get-run name ${run.name}`)
  state.runName = name
}, {
  steps: ['tools/call rename-run {run_id, name: "MCP suite <stamp> (renamed)"}', 'tools/call get-run {run_id}'],
  expected: 'rename-run returns the new name and get-run shows it.',
})
await suite.step(null, 'remove-document of an unexecuted extra document (added as text)', async (t) => {
  const add = ok(t, await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [{ name: 'mcp-suite-extra.md', text: '# Extra\nA note added by the e2e suite, removed right after.' }] }), 'add-documents text')
  const extraId = add.documents[0].document_id
  const rm = ok(t, await call(t, cliA, 'remove-document', { run_id: state.runId, document_id: extraId }), 'remove-document')
  t.actual(`added mcp-suite-extra.md as ${extraId}; remove-document → removed ${rm.removed}`)
  t.check(rm.removed === true, 'not removed')
  const docs = ok(t, await call(t, cliA, 'list-documents', { run_id: state.runId }), 'list-documents').documents
  t.actual(`list-documents after removal → ${docs.length}: ${docs.map((d) => d.file_name).join(', ')}`)
  t.check(docs.length === 2 && !docs.some((d) => d.document_id === extraId), `documents after removal: ${docs.map((d) => d.file_name).join(', ')}`)
}, {
  steps: ['tools/call add-documents {run_id, documents: [mcp-suite-extra.md as text]}', 'tools/call remove-document {run_id, document_id of the extra document}', 'tools/call list-documents {run_id}'],
  expected: 'remove-document returns removed: true; list-documents shows the 2 original documents and not the extra one.',
})
await suite.step(page, 'Web UI: the run built over MCP is in the run bar (documents, golden set)', async (t) => {
  t.check(page, 'no browser')
  await showRun(state.runId)
  const txt = await bodyText()
  t.actual(`page shows: run name ${txt.includes(state.runName) ? 'yes' : 'no'}; ${D1} ${txt.includes(D1) ? 'yes' : 'no'}; ${D4} ${txt.includes(D4) ? 'yes' : 'no'}; golden set name ${txt.includes(`mcp-suite golden ${STAMP}`) ? 'yes' : 'no'}`)
  t.check(txt.includes(state.runName), 'the run name is not shown')
  t.check(txt.includes(D1) && txt.includes(D4), 'the documents are not listed')
  t.warn(txt.includes(`mcp-suite golden ${STAMP}`), 'the golden set name is not shown')
}, {
  steps: ['Open the web app as A with the MCP-built run selected'],
  expected: `The page shows the run's (renamed) name, ${D1} and ${D4}, and the golden set name.`,
})

// ================================================================== 3. remote execution
suite.startSection('Remote execution', 'execute-run (classification auto, investigation client), execution_in_progress while it runs, delegated tasks answered deterministically with the investigation tools, outputs written and checked against run_manifest.json, get-record, then a second execution of only the new document.')
await suite.step(null, 'execute-run (all documents, investigation client) and execute-run again → execution_in_progress', async (t) => {
  const r = await call(t, cliA, 'execute-run', { run_id: state.runId, documents: 'all', options: { classification: 'auto', investigation: 'client', wait_seconds: 0 }, client: { model: 'e2e-deterministic-model', label: 'mcp-suite' } })
  const v = ok(t, r, 'execute-run')
  state.exec1 = v.execution_id
  t.actual(`execute-run → execution #${v.execution_number}, source ${v.source}, ${v.documents?.length} documents, investigator ${v.investigator}, status ${v.status}`)
  t.check(v.run_id === state.runId && v.execution_number === 1 && v.source === 'mcp', `run ${v.run_id} #${v.execution_number} source ${v.source}`)
  t.check(v.documents.length === 2, `${v.documents.length} documents`)
  t.check(v.investigator === 'client', `investigator ${v.investigator}`)
  const again = await call(t, cliA, 'execute-run', { run_id: state.runId, options: { investigation: 'client', wait_seconds: 0 } })
  t.actual(`second execute-run → ${again.ok ? 'success' : again.sc?.error}${again.sc?.details?.execution_id ? ` (execution ${again.sc.details.execution_id === state.exec1 ? '#1' : again.sc.details.execution_id})` : ''}`)
  const e = err(t, again, 'execution_in_progress', 'a second execute-run while one runs')
  t.check(e.details?.execution_id === state.exec1 || !e.details, `in-progress execution ${e.details?.execution_id}`)
}, {
  steps: ['tools/call execute-run {run_id, documents: "all", options: {classification: "auto", investigation: "client", wait_seconds: 0}, client}', 'tools/call execute-run {run_id} again right away'],
  expected: 'Execution #1 of the run, source mcp, with 2 documents and investigator client; the second call fails with execution_in_progress pointing to execution #1.',
})
await suite.step(null, 'Execution #1: poll get-run-status, answer the delegated tasks, wait for completed', async (t) => {
  const v = await drive(t, cliA, { run_id: state.runId, execution_id: state.exec1 })
  state.view1 = v
  t.actual(`execution #1 → ${v.status}, ${v.records?.length ?? 0} records: ${(v.records ?? []).map((x) => `${x.document}: ${x.event_type} ${x.decision}`).join(' · ')}`)
  t.check(v.status === 'completed', `execution #1 ${v.status}: ${v.message ?? ''}`)
  t.check(v.records.length === 2, `${v.records.length} records`)
  t.note(v.records.map((x) => `${x.document}: ${x.event_type} ${x.decision}`).join(' · '))
}, {
  steps: ['Poll tools/call get-run-status {run_id, execution_id} until the execution ends', 'While awaiting_client: tools/call get-pending-tasks, then answer each task (investigate: search-document etc. + submit-task-result; classify: keyword vote + submit-task-result; extract: skip-task)'],
  expected: 'Execution #1 ends completed with 2 records.',
})
await suite.step(null, 'Investigation tools used on a delegated task', async (t) => {
  t.note(`used: ${[...usedInvestigationTools].join(', ') || 'none'}`)
  const missing = INVESTIGATION_TOOLS.filter((n) => !usedInvestigationTools.has(n))
  t.actual(`investigation tools used: ${usedInvestigationTools.size}/${INVESTIGATION_TOOLS.length}${missing.length ? `; not exercised: ${missing.join(', ')}` : ''}`)
  t.actual(`HUMAN_REVIEW records in execution #1: ${(state.view1?.records ?? []).filter((r) => r.decision === 'HUMAN_REVIEW').length}`)
  t.check(usedInvestigationTools.size > 0 || (state.view1?.records ?? []).every((r) => r.decision !== 'HUMAN_REVIEW'), 'no investigation tool could be used')
  t.warn(missing.length === 0, `not exercised (no delegated investigate task, or the call failed): ${missing.join(', ')}`)
}, {
  steps: ['Collect the investigation tools called successfully while answering the delegated tasks of execution #1'],
  expected: `At least one investigation tool was used (unless no record went to HUMAN_REVIEW); ideally all ${INVESTIGATION_TOOLS.length}: ${INVESTIGATION_TOOLS.join(', ')}.`,
})
await suite.step(null, 'get-run-outputs: files written under e2e/mcp-output/suite/exec1, SHA-256 checked against run_manifest.json', async (t) => {
  const out = ok(t, await call(t, cliA, 'get-run-outputs', { run_id: state.runId, execution_id: state.exec1 }), 'get-run-outputs')
  t.actual(`get-run-outputs → status ${out.status}, ${out.files.length} files: ${out.files.map((f) => path.basename(f.path)).join(', ')}`)
  t.check(out.status === 'completed' && out.files.length >= 4, `${out.files.length} files`)
  const manifest = writeOutputs(t, out.files, path.join(OUT, 'exec1'))
  t.actual(`every file's SHA-256 matches the reported one; run_manifest.json lists ${manifest.outputs?.length} outputs, all matching`)
  t.check(out.files.some((f) => f.path.endsWith('exceptions_report.md')), 'no exceptions_report.md')
  t.note(`manifest: run ${manifest.run_id ?? ''} · ${manifest.outputs?.length} outputs`)
}, {
  steps: ['tools/call get-run-outputs {run_id, execution_id of #1}', 'Write each file under e2e/mcp-output/suite/exec1', 'Compare each file\'s SHA-256 with the reported one and with run_manifest.json'],
  expected: 'Status completed with at least 4 files including run_manifest.json and exceptions_report.md; every SHA-256 matches, and every manifest entry matches its file.',
})
state.records = {}
await suite.step(null, 'get-record for each record of execution #1', async (t) => {
  for (const rec of state.view1?.records ?? []) {
    const r = ok(t, await call(t, cliA, 'get-record', { run_id: state.runId, record_id: rec.record_id, execution_id: state.exec1 }), `get-record ${rec.record_id}`)
    t.check(r.record_id === rec.record_id && r.routing?.decision === rec.decision, `record ${rec.record_id}`)
    t.check(r.fields && Object.keys(r.fields).length > 0, 'no fields')
    state.records[rec.document] = r
    t.actual(`get-record ${rec.record_id} (${rec.document}) → decision ${r.routing?.decision}, ${Object.keys(r.fields).length} fields`)
  }
  const unknown = await call(t, cliA, 'get-record', { run_id: state.runId, record_id: 'nope#1', execution_id: state.exec1 })
  t.actual(`get-record nope#1 → ${unknown.ok ? 'success' : unknown.sc?.error}`)
  err(t, unknown, 'not_found', 'an unknown record')
  t.check(Object.keys(state.records).length === 2, 'records missing')
}, {
  steps: ['tools/call get-record {run_id, record_id, execution_id of #1} for each record of execution #1', 'tools/call get-record {run_id, record_id: "nope#1", execution_id}'],
  expected: 'Each record comes back with the same id, the same routing decision as in get-run-status and its fields (2 records in all); the unknown record fails with not_found.',
})
await suite.step(null, `add-documents ${D2}, execute-run documents:'new' → execution #2 with only it`, async (t) => {
  const add = ok(t, await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [b64Doc(D2)] }), 'add-documents')
  state.docs[D2] = add.documents[0].document_id
  const docs = ok(t, await call(t, cliA, 'list-documents', { run_id: state.runId }), 'list-documents').documents
  t.actual(`list-documents → ${docs.map((d) => `${d.file_name} ${d.state}${d.latest?.execution_number ? ` (#${d.latest.execution_number})` : ''}`).join(', ')}`)
  t.check(docs.find((d) => d.file_name === D2)?.state === 'not_executed', 'the new document is not not_executed')
  t.check(docs.filter((d) => d.file_name !== D2).every((d) => d.latest?.execution_number === 1), 'the executed documents do not show execution #1')
  const v = ok(t, await call(t, cliA, 'execute-run', { run_id: state.runId, documents: 'new', options: { classification: 'auto', investigation: 'client', wait_seconds: 5 }, client: { model: 'e2e-deterministic-model', label: 'mcp-suite' } }), 'execute-run new')
  state.exec2 = v.execution_id
  t.actual(`execute-run documents "new" → execution #${v.execution_number} with ${v.documents.map((d) => d.name).join(', ')}`)
  t.check(v.execution_number === 2, `execution #${v.execution_number}`)
  t.check(v.documents.length === 1 && v.documents[0].name === D2, `documents: ${v.documents.map((d) => d.name).join(', ')}`)
}, {
  steps: [`tools/call add-documents {run_id, documents: [${D2}] as base64}`, 'tools/call list-documents {run_id}', 'tools/call execute-run {run_id, documents: "new", options: {classification: "auto", investigation: "client", wait_seconds: 5}, client}'],
  expected: `${D2} is not_executed and the other documents show execution #1; execute-run starts execution #2 with only ${D2}.`,
})
await suite.step(null, 'Execution #2: answer its tasks, wait for completed', async (t) => {
  const v = await drive(t, cliA, { run_id: state.runId, execution_id: state.exec2 })
  state.view2 = v
  t.actual(`execution #2 → ${v.status}, ${v.records?.length ?? 0} record(s): ${(v.records ?? []).map((x) => `${x.document}: ${x.event_type} ${x.decision}`).join(' · ')}`)
  t.check(v.status === 'completed', `execution #2 ${v.status}: ${v.message ?? ''}`)
  const rec = v.records[0]
  t.check(rec, 'no record')
  const r = ok(t, await call(t, cliA, 'get-record', { run_id: state.runId, record_id: rec.record_id, execution_id: state.exec2 }), 'get-record')
  state.records[D2] = r
  t.actual(`get-record ${rec.record_id} → decision ${r.routing?.decision}, ${Object.keys(r.fields ?? {}).length} fields`)
}, {
  steps: ['Poll tools/call get-run-status {run_id, execution_id of #2} and answer the delegated tasks until the execution ends', 'tools/call get-record {run_id, record_id, execution_id of #2}'],
  expected: `Execution #2 ends completed with a record for ${D2}, which get-record returns.`,
})
await suite.step(null, 'get-run-status by run id (latest = #2) and with execution_id of #1', async (t) => {
  const latest = ok(t, await call(t, cliA, 'get-run-status', { run_id: state.runId }), 'get-run-status run')
  t.actual(`get-run-status by run id → execution #${latest.execution_number}`)
  t.check(latest.execution_id === state.exec2 && latest.execution_number === 2, `latest #${latest.execution_number}`)
  const first = ok(t, await call(t, cliA, 'get-run-status', { run_id: state.runId, execution_id: state.exec1 }), 'get-run-status #1')
  t.actual(`get-run-status with execution_id of #1 → execution #${first.execution_number}, ${first.documents?.length} documents`)
  t.check(first.execution_id === state.exec1 && first.execution_number === 1 && first.documents.length === 2, `#1: ${first.execution_number}`)
  const run = ok(t, await call(t, cliA, 'get-run', { run_id: state.runId }), 'get-run')
  t.actual(`get-run → ${run.executions.length} executions`)
  t.check(run.executions.length === 2, `${run.executions.length} executions`)
}, {
  steps: ['tools/call get-run-status {run_id}', 'tools/call get-run-status {run_id, execution_id of #1}', 'tools/call get-run {run_id}'],
  expected: 'By run id: the latest execution (#2); with execution_id: execution #1 with its 2 documents; get-run lists 2 executions.',
})
await suite.step(page, 'Web UI: execution #1 selected, with the MCP badge', async (t) => {
  t.check(page, 'no browser')
  await showRun(state.runId, state.exec1)
  const badge = page.locator('h2 .badge.mcp')
  t.check(await badge.count() === 1, 'no MCP badge')
  t.check((await badge.innerText()).trim() === 'MCP', `badge: ${await badge.innerText()}`)
  t.actual('the run title shows one badge reading "MCP"')
  t.check((await bodyText()).includes('#1'), 'execution #1 not shown')
  t.actual('execution #1 is shown')
}, {
  steps: ['Open the web app as A with the run selected', 'Pick execution #1 in the execution picker'],
  expected: 'The run title shows exactly one MCP badge reading "MCP" and the page shows execution #1.',
})

// ================================================================== 4. local execution
suite.startSection('Local execution', 'get-local-execution-kit and get-golden-records; the "client model" answers built deterministically from the server\'s own records; submit-local-results → a verified mcp-local execution returned synchronously; a fabricated value and a wrong event type are caught; foreign document ids and missing documents are reported.')
await suite.step(null, 'get-local-execution-kit: steps, schemas, fields, policy and the run\'s documents', async (t) => {
  const kit = ok(t, await call(t, cliA, 'get-local-execution-kit', { run_id: state.runId }), 'get-local-execution-kit')
  state.kit = kit
  const steps = Object.fromEntries((kit.steps ?? []).map((s) => [s.step, s]))
  t.actual(`kit steps: ${Object.keys(steps).join(', ')}; extract schema ${Object.keys(steps.extract?.result_schema?.properties ?? {}).length} properties; ${Object.keys(kit.fields ?? {}).length} fields`)
  t.actual(`policy self_reported_confidence_cap ${kit.policy?.self_reported_confidence_cap}; run ${kit.run?.run_id === state.runId ? 'matches' : kit.run?.run_id}, golden set ${kit.run?.golden_set_id === state.goldenId ? 'matches' : kit.run?.golden_set_id}, ${kit.run?.documents?.length} documents; event_types: ${(kit.event_types ?? []).join(', ')}`)
  t.check(steps.classify?.instructions && steps.classify?.result_schema?.properties?.event_type, 'classify step incomplete')
  t.check(steps.extract?.instructions && Object.keys(steps.extract?.result_schema?.properties ?? {}).length >= 10, 'extract step incomplete')
  t.check(kit.fields && Object.keys(kit.fields).length > 0, 'no fields')
  t.check(kit.policy?.self_reported_confidence_cap === 0.9, `policy: ${JSON.stringify(kit.policy)}`)
  t.check(kit.run?.run_id === state.runId && kit.run.golden_set_id === state.goldenId, 'kit.run')
  t.check(kit.run.documents.length === 3, `${kit.run.documents.length} documents`)
  t.check(Array.isArray(kit.event_types) && kit.event_types.includes('JCP'), 'event_types')
  state.extractKeys = Object.keys(steps.extract.result_schema.properties)
}, {
  steps: ['tools/call get-local-execution-kit {run_id}'],
  expected: 'A classify step (instructions, schema with event_type) and an extract step (instructions, ≥ 10 schema properties), the fields, policy self_reported_confidence_cap 0.9, the run with its golden set and 3 documents, and event_types including JCP.',
})
await suite.step(null, 'get-golden-records of the run: rows and csv', async (t) => {
  const rows = ok(t, await call(t, cliA, 'get-golden-records', { run_id: state.runId, format: 'rows' }), 'get-golden-records rows')
  t.actual(`format rows → golden set ${rows.golden_set_id === state.goldenId ? 'of the run' : rows.golden_set_id}, ${rows.rows?.length} rows, TIET3 ${rows.rows?.some((r) => r.ticker === 'TIET3') ? 'present' : 'missing'}`)
  t.check(rows.golden_set_id === state.goldenId && rows.rows.length === 12, `${rows.rows?.length} rows`)
  t.check(rows.rows.some((r) => r.ticker === 'TIET3'), 'TIET3 missing')
  const csv = ok(t, await call(t, cliA, 'get-golden-records', { golden_set_id: state.goldenId, format: 'csv' }), 'get-golden-records csv')
  t.actual(`format csv → ${csv.csv?.length} chars, header starts with "${String(csv.csv ?? '').split('\n')[0].slice(0, 40)}", BRTIETACNOR3 ${csv.csv?.includes('BRTIETACNOR3') ? 'present' : 'missing'}`)
  t.check(csv.csv.includes('BRTIETACNOR3') && csv.csv.startsWith('emissor,'), 'csv content')
}, {
  steps: ['tools/call get-golden-records {run_id, format: "rows"}', 'tools/call get-golden-records {golden_set_id, format: "csv"}'],
  expected: 'rows: the run\'s golden set with 12 rows including TIET3; csv: starts with "emissor," and contains BRTIETACNOR3.',
})

/** The "client model": the server's own remote record as classification + extraction (raw_text of every field). */
function localResult(doc, { fabricate = null, eventType = null, proposed = null } = {}) {
  const rec = state.records[doc]
  const extraction = {}
  for (const k of state.extractKeys) extraction[k] = { value: rec.fields?.[k]?.raw_text ?? '', confidence: 0.9 }
  if (fabricate) extraction[fabricate.field] = { value: fabricate.value, confidence: 0.95 }
  return {
    document_id: state.docs[doc],
    classification: { event_type: eventType ?? rec.classification.event_type, confidence: 0.95, reason: 'e2e: the server\'s own classification' },
    extraction,
    model: 'e2e-deterministic-model',
    proposed_decision: proposed ?? rec.routing.decision,
    usage: { model: 'e2e-deterministic-model', input_tokens: 1200, output_tokens: 300, duration_ms: 1500 },
  }
}
const submitArgs = (results) => ({ run_id: state.runId, results, client: { model: 'e2e-deterministic-model', label: 'e2e' } })
const capSubmit = (args) => ({ ...args, results: args.results.map((r) => ({ ...r, extraction: Object.fromEntries(Object.entries(r.extraction).filter(([, v]) => v.value)) })) })

await suite.step(null, 'submit-local-results for the 3 documents → execution #3 (mcp-local), completed synchronously, values confirmed', async (t) => {
  t.check(Object.keys(state.records).length === 3, 'the remote records are missing (section 3 failed)')
  const args = submitArgs([D1, D4, D2].map((d) => localResult(d)))
  const r = await mcp(cliA, 'submit-local-results', args)
  t.capture('json', 'tools/call submit-local-results', { arguments: shorten(capSubmit(args)), [r.ok ? 'result' : 'error']: shorten(r.sc) })
  const v = ok(t, r, 'submit-local-results')
  state.exec3 = v.execution_id
  state.view3 = v
  t.actual(`submit-local-results → execution #${v.execution_number}, source ${v.source}, status ${v.status}, ${v.records?.length} records, ${v.verification?.length} verifications; rejected_results ${v.rejected_results ? JSON.stringify(v.rejected_results) : 'none'}, not_executed ${v.not_executed ? JSON.stringify(v.not_executed) : 'none'}`)
  t.check(v.status === 'completed' && v.source === 'mcp-local' && v.execution_number === 3, `#${v.execution_number} ${v.source} ${v.status}`)
  t.check(v.records.length === 3, `${v.records.length} records`)
  t.check((v.outputs ?? []).some((f) => f.path.endsWith('run_manifest.json')), 'no outputs')
  t.check(Array.isArray(v.verification) && v.verification.length === 3, `verification: ${v.verification?.length}`)
  t.check(!v.rejected_results && !v.not_executed, 'unexpected rejected_results / not_executed')
  const problems = []
  for (const ver of v.verification) {
    const rec = state.records[ver.document]
    for (const f of ver.fields ?? []) {
      const remote = rec?.fields?.[f.field]
      const real = remote?.status === 'EXTRACTED' && (remote.evidence ?? []).length > 0
      if (f.outcome === 'confirmed') { if (!(f.page >= 1 && f.quote)) problems.push(`${ver.document} ${f.field}: confirmed without page/quote`) }
      else if (real) problems.push(`${ver.document} ${f.field} = "${f.sent}" (EXTRACTED remotely, quote "${remote.evidence[0].quote}") → ${f.outcome}: ${f.why ?? ''}`)
    }
    t.note(`${ver.document}: ${ver.event_type} ${ver.decision} (proposed ${ver.proposed?.decision}); ${ver.confirmed} confirmed, ${ver.rejected} rejected${ver.changes?.length ? `; changes: ${ver.changes.join(' | ')}` : ''}`)
  }
  t.actual(`verification: ${v.verification.map((x) => `${x.document} ${x.confirmed} confirmed / ${x.rejected} rejected → ${x.decision}`).join('; ')}`)
  t.actual(`values extracted remotely with evidence but not confirmed, or confirmed without page/quote: ${problems.length}`)
  t.check(problems.length === 0, `real values not confirmed: ${problems.join('; ')}`)
  t.check(v.verification.every((x) => x.confirmed > 0), 'a document has no confirmed value')
}, {
  steps: [`Build one local result per document (${D1}, ${D4}, ${D2}) from the server's own remote record: classification, every field's raw_text, proposed decision`, 'tools/call submit-local-results {run_id, results, client}'],
  expected: 'Execution #3, source mcp-local, completed synchronously with 3 records, outputs including run_manifest.json and 3 verifications, nothing rejected or not executed; every value extracted remotely with evidence is confirmed (with page and quote) and each document has at least one confirmed value.',
})
await suite.step(null, 'Second submission: a fabricated amount and a wrong event type are caught; a foreign document id is rejected; a document without a result is not executed', async (t) => {
  const foreign = ok(t, await call(t, cliA, 'create-run', { name: `MCP suite foreign ${STAMP}` }), 'create-run (foreign)')
  state.foreignRunId = foreign.run_id
  const fadd = ok(t, await call(t, cliA, 'add-documents', { run_id: foreign.run_id, documents: [b64Doc(D3)] }), 'add-documents (foreign)')
  state.foreignDocId = fadd.documents[0].document_id
  const wrongType = state.records[D1].classification.event_type === 'JCP' ? 'DIVIDENDO' : 'JCP'
  const fabricated = { field: 'gross_amount_per_share', value: 'R$ 7.777,77' }
  const args = submitArgs([
    localResult(D1, { fabricate: fabricated, eventType: wrongType, proposed: 'AUTO_APPROVED' }),
    localResult(D4),
    { ...localResult(D4), document_id: state.foreignDocId },
  ])
  const r = await mcp(cliA, 'submit-local-results', args)
  t.capture('json', 'tools/call submit-local-results', { arguments: shorten(capSubmit(args)), [r.ok ? 'result' : 'error']: shorten(r.sc) })
  const v = ok(t, r, 'submit-local-results #2')
  state.exec4 = v.execution_id
  state.view4 = v
  t.actual(`submit-local-results → execution #${v.execution_number} ${v.status}, ${v.records?.length} records; rejected_results: ${JSON.stringify((v.rejected_results ?? []).map((x) => ({ document_id: x.document_id === state.foreignDocId ? '(foreign document)' : x.document_id, error: x.error })))}; not_executed: ${JSON.stringify(v.not_executed ?? [])}`)
  t.check(v.status === 'completed' && v.execution_number === 4 && v.records.length === 2, `#${v.execution_number} ${v.status}, ${v.records.length} records`)
  t.check((v.rejected_results ?? []).some((x) => x.document_id === state.foreignDocId && x.error === 'invalid_result'), `rejected_results: ${JSON.stringify(v.rejected_results)}`)
  t.check((v.not_executed ?? []).includes(D2), `not_executed: ${JSON.stringify(v.not_executed)}`)
  const ver = v.verification.find((x) => x.document === D1)
  t.check(ver, `no verification for ${D1}`)
  const f = ver.fields.find((x) => x.field === fabricated.field)
  t.actual(`${D1}: fabricated ${fabricated.field} → ${f?.outcome ?? 'not verified'}; sent ${wrongType}, server says ${ver.event_type}; proposed AUTO_APPROVED → decision ${ver.decision}`)
  t.actual(`${D1} changes: ${(ver.changes ?? []).join(' | ') || 'none'}`)
  t.check(f?.outcome === 'rejected', `${fabricated.field}: ${JSON.stringify(f)}`)
  t.check(ver.changes.some((c) => c.includes(fabricated.field)), `changes don't mention ${fabricated.field}: ${JSON.stringify(ver.changes)}`)
  t.check(ver.decision !== 'AUTO_APPROVED', `decision ${ver.decision}`)
  t.check(ver.changes.some((c) => c.startsWith('decision AUTO_APPROVED')), 'no change entry for the proposed decision')
  t.note(`${D1}: sent ${wrongType}, server says ${ver.event_type}; decision ${ver.decision}; changes: ${ver.changes.join(' | ')}`)
  t.check(ver.event_type !== wrongType || ver.decision === 'HUMAN_REVIEW', `the wrong event type ${wrongType} was kept and the document was not sent to review`)
  t.check(ver.event_type !== wrongType || ver.changes.some((c) => c.startsWith('event type')), `the wrong event type ${wrongType} was kept without an "event type" change in the verification`)
}, {
  steps: [`tools/call create-run + add-documents: a foreign run with ${D3}`, `Build the results: ${D1} with a fabricated gross_amount_per_share "R$ 7.777,77", the wrong event type and proposed AUTO_APPROVED; ${D4} as is; ${D4}'s result with the foreign run's document id`, `tools/call submit-local-results {run_id, results, client} (no result for ${D2})`],
  expected: `Execution #4 completed with 2 records; the foreign document id is in rejected_results with invalid_result; ${D2} is in not_executed; for ${D1} the fabricated amount is rejected and listed in changes, the decision is not AUTO_APPROVED (a "decision AUTO_APPROVED" change is listed), and the wrong event type is either corrected (with an "event type" change) or sent to HUMAN_REVIEW.`,
})
await suite.step(null, 'submit-local-results with only invalid results → no_valid_results, nothing stored', async (t) => {
  const e = err(t, await call(t, cliA, 'submit-local-results', submitArgs([{ document_id: state.docs[D1], classification: { confidence: 1 }, extraction: {} }])), 'no_valid_results', 'invalid results')
  t.actual(`submit-local-results with a result missing event_type → ${e.error}; rejected: ${(e.details?.rejected ?? [])[0]?.message ?? 'none'}`)
  t.check((e.details?.rejected ?? [])[0]?.message?.includes('event_type'), `rejected: ${JSON.stringify(e.details)}`)
  const run = ok(t, await call(t, cliA, 'get-run', { run_id: state.runId }), 'get-run')
  t.actual(`get-run → ${run.executions.length} executions`)
  t.check(run.executions.length === 4, `${run.executions.length} executions`)
}, {
  steps: [`tools/call submit-local-results {run_id, results: [${D1} with a classification without event_type and an empty extraction]}`, 'tools/call get-run {run_id}'],
  expected: 'The call fails with no_valid_results, the rejection message mentions event_type; the run still has 4 executions (no new one stored).',
})
await suite.step(page, 'Web UI: local execution #3 selected, with the "MCP · local" badge', async (t) => {
  t.check(page, 'no browser')
  await showRun(state.runId, state.exec3)
  const badge = page.locator('h2 .badge.mcp')
  t.check(await badge.count() === 1 && (await badge.innerText()).includes('MCP · local'), 'no "MCP · local" badge')
  t.actual('the run title shows the "MCP · local" badge')
  const opts = await page.locator('select[data-action="pick-execution"] option').allInnerTexts()
  t.note(`executions: ${opts.join(' | ')}`)
  t.actual(`execution picker: ${opts.join(' | ')}`)
  t.check(opts.some((o) => o.startsWith('MCP · local')), 'the picker does not mark local executions')
}, {
  steps: ['Open the web app as A with the run selected', 'Pick local execution #3 in the execution picker', 'Read the picker\'s options'],
  expected: 'The run title shows one "MCP · local" badge and the picker marks local executions with "MCP · local".',
})
await suite.step(page, 'Web UI: the latest local execution (#4) and its review queue', async (t) => {
  t.check(page, 'no browser')
  await showRun(state.runId, state.exec4)
  t.check((await page.locator('h2 .badge.mcp').innerText()).includes('MCP · local'), 'no "MCP · local" badge')
  t.actual('the run title shows the "MCP · local" badge')
  await click(page.locator('button', { hasText: /Review queue/ }).first())
  const modal = page.locator('.modal', { hasText: 'Human review' })
  await modal.waitFor()
  await sleep(1500)
  const items = await modal.locator('button.review-item').count()
  t.note(`${items} item(s) in the queue`)
  t.actual(`Human review window open with ${items} item(s) in the queue`)
  t.check(items >= 1, 'the review queue of the local execution is empty')
}, {
  steps: ['Open the web app as A with the run selected', 'Pick local execution #4 in the execution picker', 'Click "Review queue"'],
  expected: 'The run title shows the "MCP · local" badge; the Human review window lists at least one item.',
})

// ================================================================== 5. reviews and outputs
suite.startSection('Reviews and outputs', 'resolve-review approves a HUMAN_REVIEW record of the local execution; get-run-outputs of that execution as files and as a ZIP.')
await suite.step(null, 'resolve-review: approve a HUMAN_REVIEW record of the local execution (with justification)', async (t) => {
  if (page) await page.keyboard.press('Escape').catch(() => {})
  let target = null
  for (const [execId, view] of [[state.exec4, state.view4], [state.exec3, state.view3]]) {
    const rec = (view?.records ?? []).find((r) => r.decision === 'HUMAN_REVIEW' && r.review_state === 'pending')
    if (rec) { target = { execId, rec, latest: execId === state.exec4 }; break }
  }
  t.check(target, 'no pending HUMAN_REVIEW record in the local executions')
  state.reviewed = target
  t.actual(`target: ${target.rec.record_id} (${target.rec.document}) in execution #${target.latest ? 4 : 3}`)
  const blank = await call(t, cliA, 'resolve-review', { run_id: target.latest ? state.runId : target.execId, record_id: target.rec.record_id, action: 'approve', justification: ' ' })
  t.actual(`resolve-review with a blank justification → ${blank.ok ? 'success' : blank.sc?.error}`)
  err(t, blank, 'invalid_request', 'resolve-review without justification')
  const r = ok(t, await call(t, cliA, 'resolve-review', {
    run_id: target.latest ? state.runId : target.execId, record_id: target.rec.record_id, action: 'approve',
    justification: 'Checked against the issuer\'s RI page (e2e MCP suite).',
  }), 'resolve-review')
  t.note(`${target.rec.record_id} (execution #${target.latest ? 4 : 3}): ${JSON.stringify(r).slice(0, 160)}`)
  const after = ok(t, await call(t, cliA, 'get-run-status', { run_id: state.runId, execution_id: target.execId }), 'get-run-status')
  const now = after.records.find((x) => x.record_id === target.rec.record_id)
  t.actual(`resolve-review with a justification → ok; get-run-status review_state ${now?.review_state}`)
  t.check(now?.review_state === 'approved_by_human', `review_state ${now?.review_state}`)
  const unknown = await call(t, cliA, 'resolve-review', { run_id: state.runId, record_id: 'nope#1', action: 'approve', justification: 'x' })
  t.actual(`resolve-review on record nope#1 → ${unknown.ok ? 'success' : unknown.sc?.error}`)
  err(t, unknown, 'not_found', 'an unknown record')
}, {
  steps: ['Find a pending HUMAN_REVIEW record in local execution #4 (else #3)', 'tools/call resolve-review {run_id (or execution id), record_id, action: "approve", justification: " "}', 'tools/call resolve-review {…, action: "approve", justification}', 'tools/call get-run-status {run_id, execution_id}', 'tools/call resolve-review {run_id, record_id: "nope#1", action: "approve", justification}'],
  expected: 'A blank justification fails with invalid_request; the approval succeeds and the record\'s review_state becomes approved_by_human; an unknown record fails with not_found.',
})
await suite.step(null, 'get-run-outputs of local execution #3 (no review): files written, SHA-256 checked against run_manifest.json', async (t) => {
  const out = ok(t, await call(t, cliA, 'get-run-outputs', { run_id: state.runId, execution_id: state.exec3 }), 'get-run-outputs')
  t.actual(`get-run-outputs of #3 → ${out.files.length} files: ${out.files.map((f) => path.basename(f.path)).join(', ')}`)
  t.check(out.files.length === 6, `${out.files.length} files (3 records + 2 reports + manifest)`)
  writeOutputs(t, out.files, path.join(OUT, 'local-3'))
  t.actual('every file\'s SHA-256 matches the reported one and run_manifest.json')
}, {
  steps: ['tools/call get-run-outputs {run_id, execution_id of #3}', 'Write the files under e2e/mcp-output/suite/local-3', 'Compare each file\'s SHA-256 with the reported one and with run_manifest.json'],
  expected: '6 files (3 records, 2 reports, the manifest); every SHA-256 matches, and every manifest entry matches its file.',
})
await suite.step(null, 'get-run-outputs of the reviewed local execution (files, checked) and as a ZIP', async (t) => {
  const execId = state.reviewed?.execId ?? state.exec4
  const out = ok(t, await call(t, cliA, 'get-run-outputs', { run_id: state.runId, execution_id: execId }), 'get-run-outputs')
  const versions = out.files.map((f) => `${path.basename(f.path)} v${f.version}`)
  t.note(`versions: ${versions.join(', ')}`)
  t.actual(`get-run-outputs of #${execId === state.exec4 ? 4 : 3} → ${out.files.length} files: ${versions.join(', ')}`)
  t.check(out.files.some((f) => f.path.endsWith('exceptions_report.md') && f.version >= 2), 'the exceptions report was not regenerated after the review')
  // A review regenerates the record JSON and the exceptions report, not run_manifest.json (RunService.RegenerateOutputsAsync):
  // the manifest then lists the first versions' hashes, although the tool says to check the files against it.
  writeOutputs(t, out.files, path.join(OUT, 'local'), { manifestStrict: false })
  const zr = await mcp(cliA, 'get-run-outputs', { run_id: state.runId, execution_id: execId, format: 'zip' })
  const res = zr.raw?.content?.find((c) => c.type === 'resource')?.resource
  t.capture('json', 'tools/call get-run-outputs', { arguments: { run_id: state.runId, execution_id: execId, format: 'zip' }, [zr.ok ? 'result' : 'error']: zr.sc, resource: res ? { uri: res.uri, mimeType: res.mimeType, base64_chars: res.blob?.length } : null })
  ok(t, zr, 'get-run-outputs zip')
  t.actual(`format zip → embedded resource ${res ? `${res.mimeType}, ${res.blob?.length} base64 chars` : 'missing'}; reported size ${zr.sc?.size}`)
  t.check(res?.mimeType === 'application/zip' && res.blob, 'no embedded ZIP resource')
  const zip = Buffer.from(res.blob, 'base64')
  t.actual(`ZIP: ${zip.length} bytes, starts with ${JSON.stringify(zip.subarray(0, 2).toString())}`)
  t.check(zip.subarray(0, 2).toString() === 'PK' && zip.length === zr.sc.size, `zip ${zip.length} bytes, reported ${zr.sc.size}`)
  fs.writeFileSync(path.join(OUT, 'local', 'artifacts.zip'), zip)
}, {
  steps: ['tools/call get-run-outputs {run_id, execution_id of the reviewed execution}', 'Write the files under e2e/mcp-output/suite/local and compare SHA-256s', 'tools/call get-run-outputs {run_id, execution_id, format: "zip"}', 'Save the embedded ZIP as artifacts.zip'],
  expected: 'exceptions_report.md is at version 2 or later (regenerated by the review); every file\'s SHA-256 matches the reported one (run_manifest.json may still list the first versions: a warning); the ZIP is an application/zip resource starting with "PK" whose size equals the reported size.',
})

// ================================================================== 6. archive and telemetry
suite.startSection('Archive and telemetry', 'archive-run hides the run (include_archived shows it) and refuses new documents; restore-run; get-telemetry by run, by execution, view runs and source mcp-local.')
await suite.step(null, 'archive-run → hidden from list-runs, shown with include_archived; add-documents → run_archived; restore-run', async (t) => {
  const a = ok(t, await call(t, cliA, 'archive-run', { run_id: state.runId }), 'archive-run')
  t.actual(`archive-run → archived ${a.archived}`)
  t.check(a.archived === true, 'not archived')
  const list = ok(t, await call(t, cliA, 'list-runs', {}), 'list-runs').runs
  t.check(!list.some((r) => r.run_id === state.runId), 'archived run still listed')
  const all = ok(t, await call(t, cliA, 'list-runs', { include_archived: true }), 'list-runs include_archived').runs
  t.actual(`list-runs → the run ${list.some((r) => r.run_id === state.runId) ? 'listed' : 'not listed'}; with include_archived → ${all.some((r) => r.run_id === state.runId) ? `listed, archived ${all.find((r) => r.run_id === state.runId).archived}` : 'not listed'}`)
  t.check(all.find((r) => r.run_id === state.runId)?.archived === true, 'archived run not listed with include_archived')
  const addArchived = await call(t, cliA, 'add-documents', { run_id: state.runId, documents: [b64Doc(D3)] })
  t.actual(`add-documents to the archived run → ${addArchived.ok ? 'success' : addArchived.sc?.error}`)
  err(t, addArchived, 'run_archived', 'add-documents to an archived run')
  const r = ok(t, await call(t, cliA, 'restore-run', { run_id: state.runId }), 'restore-run')
  t.check(r.archived === false, 'not restored')
  const back = ok(t, await call(t, cliA, 'list-runs', {}), 'list-runs').runs
  const mine = back.find((x) => x.run_id === state.runId)
  t.actual(`restore-run → archived ${r.archived}; list-runs entry: ${mine ? `${mine.documents} documents, latest execution #${mine.latest_execution?.number} ${mine.latest_execution?.source}` : 'missing'}`)
  t.check(mine && mine.documents === 3 && mine.latest_execution?.number === 4 && mine.latest_execution?.source === 'mcp-local', `list-runs entry: ${JSON.stringify(mine)}`)
}, {
  steps: ['tools/call archive-run {run_id}', 'tools/call list-runs {}', 'tools/call list-runs {include_archived: true}', `tools/call add-documents {run_id, documents: [${D3}]}`, 'tools/call restore-run {run_id}', 'tools/call list-runs {}'],
  expected: 'archive-run returns archived: true; the run is hidden from list-runs but listed as archived with include_archived; add-documents fails with run_archived; after restore-run (archived: false) list-runs shows the run with 3 documents and latest execution #4 from mcp-local.',
})
await suite.step(null, 'get-telemetry: summary by run_id and by execution_id, view runs, source mcp-local', async (t) => {
  const byRun = ok(t, await call(t, cliA, 'get-telemetry', { view: 'summary', run_id: state.runId }), 'telemetry run')
  t.check(byRun.documents?.total === 8, `documents of the run's executions: ${byRun.documents?.total} (expected 2+1+3+2)`)
  const byExec = ok(t, await call(t, cliA, 'get-telemetry', { view: 'summary', execution_id: state.exec1 }), 'telemetry execution')
  t.actual(`summary by run_id → ${byRun.documents?.total} documents; by execution_id of #1 → ${byExec.documents?.total} documents`)
  t.check(byExec.documents?.total === 2, `documents of execution #1: ${byExec.documents?.total}`)
  const runs = ok(t, await call(t, cliA, 'get-telemetry', { view: 'runs', run_id: state.runId }), 'telemetry runs')
  t.actual(`view runs by run_id → ${runs.executions?.length} executions, ${(runs.executions ?? []).filter((e) => e.source === 'mcp-local').length} from mcp-local`)
  t.check(Array.isArray(runs.executions) && runs.executions.length === 4, `${runs.executions?.length} executions`)
  t.check(runs.executions.every((e) => e.run_id === state.runId), 'an execution of another run')
  t.check(runs.executions.filter((e) => e.source === 'mcp-local').length === 2, 'mcp-local executions')
  const local = ok(t, await call(t, cliA, 'get-telemetry', { view: 'summary', run_id: state.runId, source: 'mcp-local' }), 'telemetry mcp-local')
  t.actual(`summary by run_id, source mcp-local → ${local.documents?.total} documents`)
  t.check(local.documents?.total === 5, `mcp-local documents: ${local.documents?.total}`)
  const cs = byRun.clientSide ?? {}
  t.actual(`clientSide of the run → ${cs.documents} document(s) in ${cs.executions} execution(s) executed by the MCP client; token counts sent for ${cs.tokensReported}, nothing sent for ${cs.notSent}; cost averages over ${byRun.costPerDocument?.measuredDocuments} measured document(s)`)
  t.check(cs.executions === 2 && cs.documents === 5, `clientSide: ${JSON.stringify(cs)}`)
  t.check(cs.tokensReported + cs.notSent === cs.documents, `clientSide counts: ${JSON.stringify(cs)}`)
  t.check(byRun.costPerDocument?.measuredDocuments === 3, `measuredDocuments ${byRun.costPerDocument?.measuredDocuments} (expected the 3 remote ones)`)
  const docs = ok(t, await call(t, cliA, 'get-telemetry', { view: 'documents', run_id: state.runId }), 'telemetry documents').documents ?? []
  const usageOf = (local) => [...new Set(docs.filter((d) => (d.source === 'mcp-local') === local).map((d) => d.usage))]
  t.actual(`documents view: usage of the mcp-local documents ${JSON.stringify(usageOf(true))}, of the others ${JSON.stringify(usageOf(false))}`)
  t.check(docs.filter((d) => d.source === 'mcp-local').every((d) => d.usage === 'client-reported' || d.usage === 'client-not-sent'), 'an mcp-local document marked as measured')
  t.check(docs.filter((d) => d.source !== 'mcp-local').every((d) => d.usage === 'measured'), 'a remote document not marked as measured')
  const localRuns = ok(t, await call(t, cliA, 'get-telemetry', { view: 'runs', source: 'mcp-local' }), 'telemetry runs mcp-local')
  t.check(localRuns.executions.length >= 2 && localRuns.executions.every((e) => e.source === 'mcp-local'), 'view runs source mcp-local')
  t.note(`run: ${JSON.stringify(byRun.documents)}; mcp-local: ${JSON.stringify(local.documents?.byDecision)}`)
  const badView = await call(t, cliA, 'get-telemetry', { view: 'nope' })
  t.actual(`view runs, source mcp-local → ${localRuns.executions.length} executions, all mcp-local; view "nope" → ${badView.ok ? 'success' : badView.sc?.error}`)
  err(t, badView, 'invalid_argument', 'an unknown view')
}, {
  steps: ['tools/call get-telemetry {view: "summary", run_id}', 'tools/call get-telemetry {view: "summary", execution_id of #1}', 'tools/call get-telemetry {view: "runs", run_id}', 'tools/call get-telemetry {view: "summary", run_id, source: "mcp-local"}', 'Read clientSide and costPerDocument.measuredDocuments of the run\'s summary', 'tools/call get-telemetry {view: "documents", run_id}', 'tools/call get-telemetry {view: "runs", source: "mcp-local"}', 'tools/call get-telemetry {view: "nope"}'],
  expected: 'Summary by run: 8 documents (2+1+3+2); by execution #1: 2; view runs: the run\'s 4 executions, 2 of them mcp-local; summary mcp-local: 5 documents; clientSide: 2 executions, 5 documents (each with token counts sent or nothing sent), cost averages over the 3 remote documents only; documents view: mcp-local documents are client-reported or client-not-sent, the others measured; view runs mcp-local: at least 2 executions, all mcp-local; an unknown view fails with invalid_argument.',
})
await suite.step(page, 'Web UI: the telemetry window filtered on the run', async (t) => {
  t.check(page, 'no browser')
  await showRun(state.runId)
  await click(page.locator('button[title="Telemetry"]'))
  const sel = page.locator('select[data-action="telemetry-run"]')
  await sel.waitFor()
  await waitFor(async () => (await sel.locator(`option[value="${state.runId}"]`).count()) > 0, { timeout: 20_000, what: 'the run in the telemetry filter' })
  await sel.selectOption(state.runId)
  await sleep(3000)
  const txt = await page.locator('.modal').last().innerText()
  t.actual(`telemetry window ${/Telemetry/.test(txt) ? 'open' : 'not found'}, filtered on run ${state.runId}`)
  t.check(/Telemetry/.test(txt), 'telemetry window not open')
  const note = page.locator('[data-testid="telemetry-client-side"]')
  const noteText = (await note.count()) ? (await note.innerText()).trim() : ''
  t.actual(`MCP · local note: ${noteText ? `"${noteText}"` : 'not shown'}`)
  t.check(/5 document\(s\) in 2 execution\(s\) were executed locally by an MCP client/.test(noteText), 'the note does not count the 5 mcp-local documents in 2 executions')
  t.check(/never sent/.test(noteText), 'the note does not say the data is never sent')
  t.check(!/No AI usage recorded yet/.test(txt), 'the misleading "No AI usage recorded yet" note is shown')
  await click(page.locator('.modal').last().locator('button', { hasText: 'Per document' }))
  await sleep(1500)
  const rows = await page.locator('.tele-docs td.client-usage').count()
  t.actual(`Per document tab: ${rows} cell(s) saying the usage was not sent / only tokens were sent by the MCP client`)
  t.check(rows === 5, `${rows} client-usage cells (expected one per mcp-local document)`)
}, {
  steps: ['Open the web app as A with the run selected', 'Click the Telemetry button', 'Select the run in the telemetry run filter', 'Read the MCP · local note', 'Open the Per document tab'],
  expected: 'The Telemetry window opens filtered on the run; a note says 5 document(s) in 2 execution(s) were executed locally by an MCP client whose token/cost data is never sent (not that it is unavailable), and no "No AI usage recorded yet" note; the Per document tab marks those 5 documents instead of showing a zero cost.',
})

// ================================================================== 7. execute-workflow
suite.startSection('One-call shortcut', 'execute-workflow creates a new run (execution #1) with one document and the golden CSV; its tasks are answered; a second one started with wait_seconds 0 is cancelled.')
await suite.step(null, `execute-workflow with ${D6} + the golden CSV → a new run, execution #1, completed`, async (t) => {
  if (page) await page.keyboard.press('Escape').catch(() => {})
  const args = {
    documents: [b64Doc(D6)], golden_records: { csv: GOLDEN_CSV, name: `mcp-suite golden ${STAMP}` },
    options: { wait_seconds: 5, investigation: 'client', classification: 'auto' }, client: { model: 'e2e-deterministic-model', label: 'mcp-suite workflow' },
  }
  const v = ok(t, await call(t, cliA, 'execute-workflow', args), 'execute-workflow')
  state.wfRunId = v.run_id
  t.actual(`execute-workflow → ${v.run_id && ![state.runId, state.foreignRunId].includes(v.run_id) ? 'a new run' : `run ${v.run_id}`} "${v.run_name}", execution #${v.execution_number}, source ${v.source}`)
  t.check(v.run_id && ![state.runId, state.foreignRunId].includes(v.run_id), 'execute-workflow reused a run')
  t.check(v.execution_number === 1 && v.source === 'mcp', `#${v.execution_number} ${v.source}`)
  t.check(String(v.run_name ?? '').startsWith('mcp-suite workflow'), `run name ${v.run_name}`)
  const done = await drive(t, cliA, { run_id: v.run_id, execution_id: v.execution_id })
  t.actual(`execution #1 → ${done.status}: ${(done.records ?? []).map((x) => `${x.document}: ${x.event_type} ${x.decision}`).join(' · ')}`)
  t.check(done.status === 'completed', `${done.status}: ${done.message ?? ''}`)
  t.note(done.records.map((x) => `${x.document}: ${x.event_type} ${x.decision}`).join(' · '))
}, {
  steps: [`tools/call execute-workflow {documents: [${D6}] as base64, golden_records: {csv, name}, options: {wait_seconds: 5, investigation: "client", classification: "auto"}, client: {label: "mcp-suite workflow"}}`, 'Poll get-run-status and answer the delegated tasks until the execution ends'],
  expected: 'A new run (not one of the earlier runs) named after the client label "mcp-suite workflow…", execution #1 with source mcp, which ends completed.',
})
await suite.step(null, 'A second execute-workflow (wait_seconds 0) → cancel-run', async (t) => {
  const v = ok(t, await call(t, cliA, 'execute-workflow', {
    documents: [b64Doc(D8)], golden_records: { golden_set_id: state.goldenId },
    options: { wait_seconds: 0, investigation: 'client' }, client: { model: 'e2e-deterministic-model', label: 'mcp-suite cancel' },
  }), 'execute-workflow')
  t.actual(`execute-workflow → ${v.run_id !== state.wfRunId ? 'a new run' : 'the previous workflow run'}, execution #${v.execution_number}, status ${v.status}`)
  t.check(v.run_id !== state.wfRunId && v.execution_number === 1, 'not a new run')
  t.check(!FINAL.includes(v.status), `already ${v.status}`)
  const c = ok(t, await call(t, cliA, 'cancel-run', { run_id: v.run_id }), 'cancel-run')
  t.actual(`cancel-run → ${c.status}`)
  t.check(['cancelled', 'cancelling'].includes(c.status), `cancel-run status ${c.status}`)
  const end = await drive(t, cliA, { run_id: v.run_id }, { timeout: 5 * 60_000, answer: false })
  t.actual(`status after cancel → ${end.status}`)
  t.check(end.status === 'cancelled', `status after cancel: ${end.status}`)
  const again = await call(t, cliA, 'cancel-run', { run_id: v.run_id })
  t.actual(`cancel-run again → ${again.ok ? 'success' : again.sc?.error}`)
  err(t, again, 'already_finished', 'cancel-run again')
}, {
  steps: [`tools/call execute-workflow {documents: [${D8}] as base64, golden_records: {golden_set_id}, options: {wait_seconds: 0, investigation: "client"}}`, 'tools/call cancel-run {run_id}', 'Poll get-run-status (without answering tasks) until the execution ends', 'tools/call cancel-run {run_id} again'],
  expected: 'A new run whose execution #1 is still running; cancel-run returns cancelled or cancelling; the execution ends cancelled; a second cancel-run fails with already_finished.',
})

// ================================================================== 8. isolation
suite.startSection('Isolation', 'Account B\'s token sees none of A\'s runs, documents, executions or golden sets.')
await suite.step(null, 'B: list-runs is empty; get-run / get-document / get-run-status / submit-local-results on A\'s run → not_found', async (t) => {
  const runs = ok(t, await call(t, cliB, 'list-runs', { include_archived: true }), 'list-runs (B)').runs
  t.actual(`B's list-runs (include_archived) → ${runs.length} run(s); A's runs among them: ${runs.filter((r) => [state.runId, state.foreignRunId, state.wfRunId].includes(r.run_id)).length}`)
  t.check(!runs.some((r) => [state.runId, state.foreignRunId, state.wfRunId].includes(r.run_id)), 'B sees A\'s runs')
  t.check(runs.length === 0, `B has ${runs.length} run(s)`)
  const e1 = err(t, await call(t, cliB, 'get-run', { run_id: state.runId }), 'not_found', 'get-run (B)')
  const e2 = err(t, await call(t, cliB, 'get-document', { run_id: state.runId, document_id: state.docs[D1], format: 'base64' }), 'not_found', 'get-document (B)')
  const e3 = err(t, await call(t, cliB, 'get-run-status', { run_id: state.runId }), 'not_found', 'get-run-status (B)')
  const e4 = err(t, await call(t, cliB, 'get-run-status', { run_id: state.exec1 }), 'not_found', 'get-run-status with A\'s execution id (B)')
  t.actual(`B on A's run: get-run → ${e1.error}, get-document → ${e2.error}, get-run-status → ${e3.error}, get-run-status with A's execution id → ${e4.error}`)
  const e5 = err(t, await call(t, cliB, 'submit-local-results', { run_id: state.runId, results: [localResult(D1)], client: { model: 'x', label: 'B' } }), 'not_found', 'submit-local-results (B)')
  const e6 = err(t, await call(t, cliB, 'get-run-outputs', { run_id: state.runId }), 'not_found', 'get-run-outputs (B)')
  t.actual(`B on A's run: submit-local-results → ${e5.error}, get-run-outputs → ${e6.error}`)
}, {
  steps: ['tools/call list-runs {include_archived: true} with B\'s token', 'With B\'s token on A\'s run: tools/call get-run, get-document (base64), get-run-status (by run id and by A\'s execution id), submit-local-results, get-run-outputs'],
  expected: 'B\'s list-runs is empty (none of A\'s runs); every call on A\'s run or execution fails with not_found.',
})
await suite.step(null, 'B: list-golden-sets does not show A\'s sets; get-golden-records of A\'s set → not_found', async (t) => {
  const sets = ok(t, await call(t, cliB, 'list-golden-sets', {}), 'list-golden-sets (B)').golden_sets
  t.actual(`B's list-golden-sets → ${sets.length} set(s); A's set ${sets.some((s) => s.golden_set_id === state.goldenId) ? 'listed' : 'not listed'}`)
  t.check(!sets.some((s) => s.golden_set_id === state.goldenId), 'B sees A\'s golden set')
  const eg = err(t, await call(t, cliB, 'get-golden-records', { golden_set_id: state.goldenId }), 'not_found', 'get-golden-records (B)')
  t.actual(`B's get-golden-records on A's set → ${eg.error}`)
  const tel = ok(t, await call(t, cliB, 'get-telemetry', { view: 'runs' }), 'get-telemetry runs (B)')
  t.actual(`B's get-telemetry view runs → ${tel.executions.length} execution(s); A's among them: ${tel.executions.filter((e) => e.run_id === state.runId).length}`)
  t.check(!tel.executions.some((e) => e.run_id === state.runId), 'B\'s telemetry lists A\'s executions')
}, {
  steps: ['tools/call list-golden-sets {} with B\'s token', 'tools/call get-golden-records {golden_set_id of A\'s set} with B\'s token', 'tools/call get-telemetry {view: "runs"} with B\'s token'],
  expected: 'A\'s golden set is not listed for B; get-golden-records fails with not_found; B\'s telemetry lists none of A\'s executions.',
})

// ================================================================== 8b. files by path
suite.startSection('Files by path', 'add-documents-from-paths: the server reads files and folders from this machine\'s disk (no base64): a folder gives its supported files, the same files again are reused, and paths outside the rules are refused (outside the user folder, inside a hidden folder such as e2e/.stack with the stack\'s master key, relative). upload-golden-records takes csv_path. Account A, on its OAuth token.')
await suite.step(null, `add-documents-from-paths with the documents folder → its ${fs.readdirSync(DOCS).filter((f) => f.endsWith('.pdf')).length} PDFs, bytes equal to the files`, async (t) => {
  const run = ok(t, await call(t, cliA, 'create-run', { name: `MCP paths ${STAMP}` }), 'create-run')
  state.pathsRun = run.run_id
  const r = ok(t, await call(t, cliA, 'add-documents-from-paths', { run_id: run.run_id, paths: [DOCS] }), 'add-documents-from-paths')
  const pdfs = fs.readdirSync(DOCS).filter((f) => f.endsWith('.pdf')).sort()
  t.actual(`add-documents-from-paths [documents folder] → ${r.documents.length} documents stored (${pdfs.length} PDFs in the folder); skipped (unsupported): ${(r.skipped_unsupported ?? []).join(', ') || 'none'}`)
  t.check(JSON.stringify(r.documents.map((d) => d.file_name).sort()) === JSON.stringify(pdfs), `stored: ${r.documents.map((d) => d.file_name).join(', ')}`)
  const wrong = r.documents.filter((d) => d.sha256 !== sha(bytesOf(d.file_name)))
  t.actual(`documents whose SHA-256 differs from the file: ${wrong.length}`)
  t.check(wrong.length === 0, `SHA-256 differs from the file: ${wrong.map((d) => d.file_name).join(', ')}`)
  t.check(r.documents.every((d) => path.dirname(d.path) === DOCS), 'the returned paths are not the files read')
  state.pathDocs = Object.fromEntries(r.documents.map((d) => [d.file_name, d.document_id]))
  t.note(`${r.documents.length} documents read from ${path.relative(REPO, DOCS)}; skipped (unsupported): ${(r.skipped_unsupported ?? []).join(', ') || 'none'}`)
}, {
  steps: ['tools/call create-run {name: "MCP paths <stamp>"}', 'tools/call add-documents-from-paths {run_id, paths: [documents folder]}'],
  expected: 'Exactly the folder\'s PDFs are stored, each with a SHA-256 equal to the file\'s and a path inside the documents folder.',
})
await suite.step(null, 'The same file again (by path) is reused: same document id', async (t) => {
  const r = ok(t, await call(t, cliA, 'add-documents-from-paths', { run_id: state.pathsRun, paths: [path.join(DOCS, D1)] }), 'add-documents-from-paths again')
  t.actual(`add-documents-from-paths [${D1}] again → document id ${r.documents[0]?.document_id === state.pathDocs[D1] ? 'the same as before' : r.documents[0]?.document_id}`)
  t.check(r.documents[0]?.document_id === state.pathDocs[D1], `new id ${r.documents[0]?.document_id}`)
}, {
  steps: [`tools/call add-documents-from-paths {run_id, paths: [documents/${D1}]}`],
  expected: 'The document comes back with the same document id as when the folder was added.',
})
await suite.step(null, 'Refused: a file outside the user folder, the stack\'s master key in the hidden e2e/.stack folder, a relative path', async (t) => {
  const outside = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'win.ini') : '/etc/hostname'
  const masterKey = path.join(ROOT, '.stack', 'master-key.txt')
  for (const [p, code] of [[outside, 'PATH_NOT_ALLOWED'], [masterKey, 'PATH_NOT_ALLOWED'], [path.join('documents', D1), 'INVALID_PATH']]) {
    const r = await call(t, cliA, 'add-documents-from-paths', { run_id: state.pathsRun, paths: [p] })
    t.actual(`${p} → ${r.ok ? 'success' : r.sc?.error}; rejected: ${r.sc?.details?.rejected?.[0]?.error ?? 'none'}`)
    err(t, r, 'no_documents', `add-documents-from-paths ${p}`)
    t.check(r.sc.details?.rejected?.[0]?.error === code, `${p}: ${JSON.stringify(r.sc.details?.rejected)}`)
  }
}, {
  steps: ['tools/call add-documents-from-paths {run_id, paths: [win.ini in the Windows folder (/etc/hostname elsewhere)]}', 'tools/call add-documents-from-paths {run_id, paths: [e2e/.stack/master-key.txt]}', `tools/call add-documents-from-paths {run_id, paths: ["documents/${D1}" (relative)]}`],
  expected: 'Each call fails with no_documents; the file outside the user folder and the master key are rejected with PATH_NOT_ALLOWED, the relative path with INVALID_PATH.',
})
await suite.step(null, 'upload-golden-records with csv_path (the golden records file read from disk)', async (t) => {
  const r = ok(t, await call(t, cliA, 'upload-golden-records', { csv_path: path.join(REPO, 'golden_records', 'golden records.csv'), run_id: state.pathsRun }), 'upload-golden-records csv_path')
  t.actual(`upload-golden-records csv_path → golden set "${r.name}" v${r.version}: ${r.rows} rows, run_id ${r.run_id === state.pathsRun ? 'echoed' : r.run_id}`)
  t.check(r.rows > 0 && r.run_id === state.pathsRun, `rows ${r.rows}`)
  t.note(`golden set ${r.name} v${r.version}: ${r.rows} rows`)
}, {
  steps: ['tools/call upload-golden-records {csv_path: golden_records/golden records.csv, run_id of the paths run}'],
  expected: 'The file is read from disk: a golden set with at least one row, with the run_id echoed.',
})

// ================================================================== 9. sign VS Code out
suite.startSection('Revoke the MCP sign-in', 'Your account → Connected devices → Revoke on Visual Studio Code: its OAuth tokens stop working on the next call, and /mcp points to the sign-in again.')
await suite.step(page, 'Revoke Visual Studio Code in Connected devices → the OAuth token gets 401 on /mcp', async (t) => {
  t.check(page, 'no browser')
  await page.goto(BASE)
  await page.locator('header.titlebar').waitFor()
  await click(page.locator('[data-testid="account-menu"]'))
  await click(page.locator('.account-dropdown button[role=menuitem]', { hasText: 'Your account' }))
  await click(page.locator('[data-testid="account-tab-devices"]'))
  const row = page.locator('[data-testid="device-row"]', { hasText: 'Visual Studio Code' })
  await row.waitFor({ timeout: 10_000 })
  page.once('dialog', (d) => d.accept())
  await click(row.locator('button', { hasText: 'Revoke' }))
  await waitFor(async () => (await row.count()) === 0, { timeout: 10_000, what: 'the row to disappear' })
  t.actual('Revoke confirmed; the Visual Studio Code row disappeared from Connected devices')
  const after = await rpcStatus({ Authorization: `Bearer ${oauth.access}` })
  t.capture('json', 'POST /mcp tools/list with the revoked OAuth token', after)
  t.actual(`POST /mcp with the revoked OAuth token → HTTP ${after.status}; WWW-Authenticate: ${after.wwwAuthenticate ?? '(none)'}`)
  t.check(after.status === 401 && /resource_metadata=/.test(after.wwwAuthenticate ?? ''), `after revoking: ${after.status} ${after.wwwAuthenticate}`)
}, {
  steps: ['Open the web app as A', 'Account menu → Your account → Connected devices', 'Click Revoke on the Visual Studio Code row and accept the confirmation', 'POST /mcp tools/list with the OAuth access token'],
  expected: 'The row disappears; /mcp answers HTTP 401 with resource_metadata in WWW-Authenticate (pointing to the sign-in again).',
})

suite.finish()
for (const c of [cliA, cliRO, cliB]) await c?.close().catch(() => {})
await A?.api.dispose(); await B?.api.dispose()
await browser?.close()
const all = suite.data.sections.flatMap((s) => s.steps)
console.log(`\n${all.filter((s) => s.status === 'pass').length} pass · ${all.filter((s) => s.status === 'warn').length} warn · ${all.filter((s) => s.status === 'fail').length} fail`)
