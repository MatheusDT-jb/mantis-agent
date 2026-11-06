// Mantis over MCP, end to end (planning/11 M6): a scripted MCP client with a deterministic "provider".
//
//   node mcp-client.mjs [--url http://localhost:8765/mcp] [--token <OAuth access token>] [--docs ../documents]
//        [--golden "../golden_records/golden records.csv"] [--out ./mcp-output] [--expect] [--investigation client]
//
// It sends every document (base64 / text) and the golden CSV with execute-workflow, answers the tasks the server hands
// over (investigation: confirms each flagged value only if search-document finds it verbatim, else UNRESOLVED;
// classification: keyword vote; extraction: skipped), writes the outputs under --out and checks their SHA-256 against
// run_manifest.json. --expect compares the decisions with the reference outcomes of the 8 sample notices.
// Without --token (or MANTIS_TOKEN) it signs in like an MCP client without a browser: client mantis-mcp, the device flow
// (it prints a link and a code; approve them in the app, signed in to your account).
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const here = dirname(fileURLToPath(import.meta.url))
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true])
  return acc
}, []))
const url = args.url ?? process.env.MANTIS_MCP_URL ?? 'http://localhost:8765/mcp'
let token = args.token ?? process.env.MANTIS_TOKEN
const docsDir = resolve(here, args.docs ?? '../documents')
const goldenPath = resolve(here, args.golden ?? '../golden_records/golden records.csv')
const outDir = resolve(here, args.out ?? './mcp-output')
/** Signs in with a code (client mantis-mcp): /mcp's 401 → Protected Resource Metadata → the authorization server → device flow. */
async function signInWithCode() {
  const probe = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) })
  const prm = /resource_metadata="([^"]+)"/.exec(probe.headers.get('www-authenticate') ?? '')?.[1]
  if (!prm) throw new Error(`${url} did not point to its sign-in (HTTP ${probe.status})`)
  const issuer = (await (await fetch(prm)).json()).authorization_servers?.[0]
  const as = await (await fetch(new URL('/.well-known/oauth-authorization-server', issuer))).json()
  const start = await (await fetch(as.device_authorization_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: 'mantis-mcp', scope: 'offline_access' }) })).json()
  if (!start.user_code) throw new Error(`device flow: ${JSON.stringify(start)}`)
  console.log(`Sign in to Mantis: open ${start.verification_uri_complete ?? start.verification_uri} and approve the code ${start.user_code} (expires in ${Math.round(start.expires_in / 60)} min)`)
  let interval = (start.interval ?? 5) * 1000
  for (const end = Date.now() + start.expires_in * 1000; Date.now() < end;) {
    await new Promise((r) => setTimeout(r, interval))
    const r = await (await fetch(as.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: start.device_code, client_id: 'mantis-mcp' }) })).json()
    if (r.access_token) { console.log('Signed in (MCP only, lasts a day).'); return r.access_token }
    if (r.error === 'slow_down') interval += 5000
    else if (r.error !== 'authorization_pending') throw new Error(`sign-in: ${r.error} ${r.error_description ?? ''}`)
  }
  throw new Error('the code expired before it was approved')
}
if (!token) token = await signInWithCode()

const EXPECTED = {
  '01_energetica_vale_tiete_dividendo.pdf': ['AUTO_APPROVED'],
  '02_banco_meridional_jcp.pdf': ['APPROVED_WITH_NOTES', 'AUTO_APPROVED'],
  '03_siderurgica_paranaense_proventos.pdf': ['APPROVED_WITH_NOTES'],
  '04_rede_varejo_jcp_sem_data.pdf': ['HUMAN_REVIEW'],
  '05_aurora_saneamento_dividendo_datas.pdf': ['HUMAN_REVIEW'],
  '06_petroquimica_litoral_grupamento.pdf': ['APPROVED_WITH_NOTES', 'AUTO_APPROVED'],
  '07_telecom_norte_jcp_SCAN.pdf': ['APPROVED_WITH_NOTES', 'HUMAN_REVIEW'],
  '08_construtora_horizonte_bonificacao.pdf': ['HUMAN_REVIEW'],
}
const TEXT_EXT = new Set(['.md', '.txt', '.csv', '.html', '.htm', '.xml', '.json', '.eml'])
const KEYWORDS = {
  JCP: ['juros sobre o capital próprio', 'juros sobre capital próprio', 'remuneração do capital próprio'],
  DIVIDENDO: ['dividendos', 'dividendo'],
  GRUPAMENTO: ['grupamento'],
  DESDOBRAMENTO: ['desdobramento'],
  BONIFICACAO: ['bonificação', 'bonificacao'],
  SUBSCRICAO: ['subscrição', 'direito de subscrição'],
  AMORTIZACAO: ['amortização'],
  RENDIMENTO: ['rendimento'],
  RESTITUICAO_CAPITAL: ['restituição de capital', 'redução de capital'],
}
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

const client = new Client({ name: 'mantis-e2e-harness', version: '1.0.0' })
const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
await client.connect(transport)
const { tools } = await client.listTools()
log(`connected to ${url}: ${tools.length} tools`)

async function call(name, a, timeoutMs = 120_000) {
  const r = await client.callTool({ name, arguments: a }, undefined, {
    timeout: timeoutMs, resetTimeoutOnProgress: true,
    onprogress: (p) => log(`  progress ${p.progress}/${p.total ?? '?'} ${p.message ?? ''}`),
  })
  if (r.isError) throw new Error(`${name}: ${r.content?.[0]?.text}`)
  return r.structuredContent
}

// ---------------------------------------------------------------- the "provider" (deterministic, no LLM)
async function answerInvestigate(task) {
  const { run_id, document } = task
  const ctx = task.context
  const fields = []
  for (const f of ctx.flagged_fields ?? []) {
    const needle = f.raw_text ?? (f.value == null ? null : String(f.value))
    if (!needle) {
      fields.push({ field: f.field, verdict: 'UNRESOLVED', value: null, confidence_after: 0.2, evidence_quotes: [], note: 'Not stated in the document' })
      continue
    }
    const r = await call('search-document', { run_id, document, query: needle, max_results: 5 })
    const hit = (r.result ?? []).find((h) => norm(h.text).includes(norm(needle)))
    fields.push(hit
      ? { field: f.field, verdict: 'CONFIRMED', value: null, confidence_after: 0.95, evidence_quotes: [hit.text], note: `Found verbatim on page ${hit.page}` }
      : { field: f.field, verdict: 'UNRESOLVED', value: null, confidence_after: 0.3, evidence_quotes: [], note: 'Value not found verbatim in the document' })
  }
  const label = ctx.classification?.label
  let classification = { verdict: 'NOT_REVIEWED', event_type: label ?? '', confidence: 0, evidence_quotes: [], note: '' }
  if ((ctx.triggers ?? []).some((t) => /CLASSIF|CL-00/.test(t)) && KEYWORDS[label]) {
    for (const kw of KEYWORDS[label]) {
      const r = await call('search-document', { run_id, document, query: kw, max_results: 3 })
      const hit = (r.result ?? []).find((h) => norm(h.text).includes(norm(kw)))
      if (hit) { classification = { verdict: 'CONFIRMED', event_type: label, confidence: 0.95, evidence_quotes: [hit.text], note: `Body says "${kw}"` }; break }
    }
    if (classification.verdict === 'NOT_REVIEWED') classification = { ...classification, verdict: 'UNRESOLVED', note: 'No body marker found' }
  }
  if (ctx.document?.is_ocr) {
    // Multimodal clients would look at the page; the harness just checks the image comes back.
    const img = await client.callTool({ name: 'get-page-image', arguments: { run_id, document, page: 1, dpi: 72 } })
    log(`  get-page-image ${document}: ${img.content?.find((c) => c.type === 'image')?.data?.length ?? 0} base64 chars`)
  }
  const ok = fields.filter((f) => f.verdict === 'CONFIRMED').length
  return { classification, fields, summary: `Harness check: ${ok}/${fields.length} flagged values found verbatim in the document.` }
}

function answerClassify(task) {
  const text = norm(task.document_text?.text)
  const scores = Object.entries(KEYWORDS).map(([k, kws]) => [k, kws.reduce((n, kw) => n + text.split(norm(kw)).length - 1, 0)])
  scores.sort((a, b) => b[1] - a[1])
  const [best, n] = scores[0]
  return n > 0 ? { event_type: best, confidence: 0.85, reason: `keyword vote (${n} mentions)` }
    : { event_type: 'NAO_EVENTO', confidence: 0.5, reason: 'no corporate-action marker found' }
}

async function answer(task) {
  if (task.kind === 'investigate') return call('submit-task-result', { run_id: task.run_id, task_id: task.task_id, result: await answerInvestigate(task), usage: { model: 'heuristic', input_tokens: 0, output_tokens: 0 } })
  if (task.kind === 'classify') return call('submit-task-result', { run_id: task.run_id, task_id: task.task_id, result: answerClassify(task) })
  return call('skip-task', { run_id: task.run_id, task_id: task.task_id, reason: 'the harness has no extraction model' })
}

// ---------------------------------------------------------------- run
const files = readdirSync(docsDir).filter((f) => !f.startsWith('.')).sort()
const documents = files.map((name) => {
  const buf = readFileSync(join(docsDir, name))
  return TEXT_EXT.has(extname(name).toLowerCase()) ? { name, text: buf.toString('utf8') } : { name, content_base64: buf.toString('base64') }
})
log(`execute-workflow: ${documents.length} documents, golden ${basename(goldenPath)}`)
let view = await call('execute-workflow', {
  documents, golden_records: { csv: readFileSync(goldenPath, 'utf8'), name: 'harness_golden' },
  options: { wait_seconds: 60, investigation: args.investigation ?? 'client', ...(args.classification ? { classification: args.classification } : {}) },
  client: { model: 'heuristic', label: 'e2e/mcp-client.mjs' },
}, 15 * 60_000)
log(`run ${view.run_name ?? view.short_id} (${view.run_id}) · execution #${view.execution_number} ${view.short_id} (${view.execution_id}) ${view.status} · ${view.ui_url}`)
// execute-workflow creates a new run each call; the tools take the run id (its latest execution) and, to be explicit, this execution
const ids = { run_id: view.run_id, execution_id: view.execution_id }

const answered = new Set()
while (!['completed', 'cancelled', 'failed'].includes(view.status)) {
  if (view.status === 'awaiting_client') {
    const { pending_tasks } = await call('get-pending-tasks', ids)
    for (const task of pending_tasks.filter((t) => !answered.has(t.task_id))) {
      answered.add(task.task_id)
      log(`task ${task.kind} · ${task.document}`)
      view = await answer(task)
      log(`  → ${view.task_outcome?.task_status}${view.task_outcome?.decision ? ` · ${view.task_outcome.decision}` : ''}; execution #${view.execution_number} ${view.status}`)
    }
  } else {
    await new Promise((r) => setTimeout(r, 3000))
  }
  view = await call('get-run-status', ids)
}
log(`execution #${view.execution_number} ${view.status}: ${JSON.stringify(view.counts)}`)
if (view.status !== 'completed') process.exit(1)

// ---------------------------------------------------------------- outputs, written locally and checked
const out = await call('get-run-outputs', ids)
mkdirSync(outDir, { recursive: true })
const sha = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex')
for (const f of out.files) {
  writeFileSync(join(outDir, basename(f.path)), f.content, 'utf8')
  if (sha(f.content) !== f.sha256) throw new Error(`sha256 mismatch for ${f.path}`)
}
const manifest = JSON.parse(out.files.find((f) => f.path.endsWith('run_manifest.json')).content)
const byName = Object.fromEntries(out.files.map((f) => [basename(f.path), f]))
const mismatched = (manifest.outputs ?? []).filter((o) => byName[o.file] && sha(byName[o.file].content) !== o.sha256)
log(`wrote ${out.files.length} files to ${outDir}; manifest check: ${mismatched.length === 0 ? 'ok' : `${mismatched.length} mismatch(es)`}`)

const telemetry = await call('get-telemetry', { view: 'summary', source: 'mcp', ...ids })
log(`telemetry (this execution): ${JSON.stringify(telemetry.documents ?? telemetry.totals ?? {}).slice(0, 200)}`)

let failed = mismatched.length > 0
console.log('\nDocument'.padEnd(46) + 'Decision')
for (const r of view.records) {
  const exp = EXPECTED[r.document]
  const ok = !exp || exp.includes(r.decision)
  if (args.expect && !ok) failed = true
  console.log(`${r.document.padEnd(45)} ${r.decision}${args.expect && exp ? (ok ? '  ✓' : `  ✗ expected ${exp.join(' | ')}`) : ''}`)
}
writeFileSync(join(outDir, 'harness_summary.json'), JSON.stringify({ run: view, outputs: out.files.map((f) => f.path), manifestOk: mismatched.length === 0 }, null, 2))
await client.close()
process.exit(failed ? 1 : 0)
