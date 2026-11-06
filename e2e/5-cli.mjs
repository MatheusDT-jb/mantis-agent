// End-to-end test of the `mantis` command line (this worktree's ai-worker/app/mantis_cli) against a running stack.
// Usage: BASE_URL=http://localhost:<web port> API_URL=http://localhost:<backend port> node 5-cli.mjs   (HEADLESS=0: visible Edge)
// Two fresh Mantis accounts per run (no GitHub linked). Each `mantis` call is captured as a terminal transcript; the
// web app (headless Edge, new contexts) approves the device sign-ins and shows what the CLI did.
// Work files (MANTIS_HOME of each account, documents, outputs) go to e2e/cli-output/<stamp> (git-ignored).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { ROOT, REPO, RESULTS, SHOTS, Suite, sleep, waitFor, englishNoTour, signIn } from './lib.mjs'

const WEB = (process.env.BASE_URL ?? 'http://localhost:5399').replace(/\/$/, '')
const API = (process.env.API_URL ?? 'http://localhost:5391').replace(/\/$/, '')
const API_BASE = API.toLowerCase() // the app address as the CLI normalizes it (lower-case, no trailing slash)
const UNREACHABLE = 'http://127.0.0.1:9'
const PY = path.join(REPO, 'ai-worker', '.venv', 'Scripts', 'python.exe')
const ENTRY = "import sys; sys.argv[0]='mantis'; from app.mantis_cli import main; main()"
const DOCS = path.join(REPO, 'documents')
const GOLDEN_SRC = path.join(REPO, 'golden_records', 'golden records.csv')
const PDF_A = '01_energetica_vale_tiete_dividendo.pdf'
const PDF_B = '02_banco_meridional_jcp.pdf'
const PDF_NEW = '05_aurora_saneamento_dividendo_datas.pdf'
const MB = 1024 * 1024

// ------------------------------------------------------------------ fresh results and work folders
fs.rmSync(path.join(RESULTS, '5-cli.json'), { force: true })
if (fs.existsSync(SHOTS)) for (const f of fs.readdirSync(SHOTS)) if (/^5-cli-.*\.jpg$/.test(f)) fs.rmSync(path.join(SHOTS, f), { force: true })
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const OUT_ROOT = path.join(ROOT, 'cli-output')
fs.rmSync(OUT_ROOT, { recursive: true, force: true })
const BASE_DIR = path.join(OUT_ROOT, STAMP)
const HOME_A = path.join(BASE_DIR, 'mantis-home-a')
const HOME_B = path.join(BASE_DIR, 'mantis-home-b')
const WORK = path.join(BASE_DIR, 'work')
const COPILOT_HOME = path.join(BASE_DIR, 'copilot-home')
for (const d of [HOME_A, HOME_B, COPILOT_HOME, path.join(WORK, 'notices'), path.join(WORK, 'more')]) fs.mkdirSync(d, { recursive: true })
fs.copyFileSync(path.join(DOCS, PDF_A), path.join(WORK, 'notices', PDF_A))
fs.copyFileSync(path.join(DOCS, PDF_B), path.join(WORK, 'notices', PDF_B))
fs.copyFileSync(path.join(DOCS, PDF_NEW), path.join(WORK, 'more', PDF_NEW))
fs.copyFileSync(GOLDEN_SRC, path.join(WORK, 'golden records.csv'))
const GOLDEN = 'golden records.csv' // relative to WORK (the CLI's cwd)
const NEW_DOC = path.join('more', PDF_NEW)

const PASSWORD = 'mantis cli end to end test account'
const ACCOUNT_A = { name: 'CLI Tester A', email: `cli-a-${STAMP}@mantis.test`, password: PASSWORD }
const ACCOUNT_B = { name: 'CLI Tester B', email: `cli-b-${STAMP}@mantis.test`, password: PASSWORD }

const suite = new Suite('5-cli', 'mantis command line', { area: 'CLI' })

// ------------------------------------------------------------------ the CLI
const quote = (a) => (a === '' || /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)
const commandLine = (args) => `mantis ${args.map(quote).join(' ')}`.trimEnd()

function cliEnv(home, url = API) {
  const env = {
    ...process.env, PYTHONPATH: path.join(REPO, 'ai-worker'), MANTIS_HOME: home, MANTIS_CREDENTIAL_STORE: 'file',
    MANTIS_URL: url, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', COLUMNS: '160', NO_COLOR: '1', CAE_COPILOT_HOME: COPILOT_HOME,
  }
  if (url === null) delete env.MANTIS_URL // the address comes from MANTIS_HOME (mantis -set-url) or discovery
  // -simple must use only the credential it saved, never a token inherited from this shell
  for (const k of ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'PYTHONHOME', 'VIRTUAL_ENV']) delete env[k]
  return env
}

/** Starts `mantis <args>` (stdin closed: no terminal, like a script). Output is read as it arrives. */
function startCli(args, { home = HOME_A, url = API, cwd = WORK } = {}) {
  const child = spawn(PY, ['-c', ENTRY, ...args], { cwd, env: cliEnv(home, url), windowsHide: true })
  child.stdin.end()
  const proc = { args, out: '', code: null, timedOut: false, child }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (d) => { proc.out += d })
  child.stderr.on('data', (d) => { proc.out += d })
  proc.done = new Promise((resolve) => {
    child.on('close', (code) => { proc.code = code; resolve(proc) })
    child.on('error', (e) => { proc.out += `\n(spawn error: ${e.message})`; proc.code = -1; resolve(proc) })
  })
  proc.wait = async (timeout = 120_000) => {
    let timer
    const expired = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeout) })
    if ((await Promise.race([proc.done, expired])) === 'timeout') {
      proc.timedOut = true
      child.kill()
      await proc.done
    }
    clearTimeout(timer)
    return proc
  }
  proc.transcript = () => `$ ${commandLine(args)}\n${proc.out.replace(/\s+$/, '')}\n[exit ${proc.timedOut ? 'killed after timeout' : proc.code}]`
  return proc
}

/** Runs `mantis <args>` to the end and captures its transcript in the step. */
async function mantis(t, args, opts = {}) {
  const p = startCli(args, opts)
  await p.wait(opts.timeout ?? 120_000)
  t.capture('terminal', `$ ${commandLine(args)}`, p.transcript())
  if (p.timedOut) throw new Error(`\`${commandLine(args)}\` did not finish in ${Math.round((opts.timeout ?? 120_000) / 1000)} s`)
  return p
}

const lastLine = (p) => p.out.trim().split('\n').slice(-3).join(' | ')
const expectExit = (t, p, code) => t.check(p.code === code, `exit code ${p.code}, expected ${code} (${lastLine(p)})`)
const expectOut = (t, p, text) => t.check(typeof text === 'string' ? p.out.includes(text) : text.test(p.out),
  `the output does not contain ${typeof text === 'string' ? `"${text}"` : text} (${lastLine(p)})`)
const expectNoOut = (t, p, text, why) => t.check(typeof text === 'string' ? !p.out.includes(text) : !text.test(p.out), why)
// The first output line containing <text> (string or RegExp), for the step's Actual result
const line = (p, text) => p.out.split('\n').find((l) => (typeof text === 'string' ? l.includes(text) : text.test(l)))?.trim() ?? '(no such line)'

// ------------------------------------------------------------------ credentials file (never printed: only its shape)
function readCredentials(home) {
  const file = path.join(home, 'credentials.json')
  if (!fs.existsSync(file)) return { exists: false, file, data: {}, shape: {}, text: '' }
  const text = fs.readFileSync(file, 'utf8')
  const data = JSON.parse(text)
  const shape = {}
  for (const [k, v] of Object.entries(data)) {
    let inner = null
    try { inner = JSON.parse(v) } catch { /* not JSON */ }
    shape[k] = inner && typeof inner === 'object'
      ? Object.fromEntries(Object.entries(inner).map(([a, b]) => [a, /token/.test(a) && typeof b === 'string' ? `<${b.length} characters>` : b]))
      : `<${String(v).length} characters>`
  }
  return { exists: true, file, data, shape, text }
}
// One sign-in per app address (mantis -set-url): the key names the app the tokens belong to.
const TOKEN_KEY = `mantis-oauth:${API_BASE}`
const mantisTokens = (home) => { const v = readCredentials(home).data[TOKEN_KEY]; return v ? JSON.parse(v) : null }
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/** Output folder: files present, run_manifest.json lists outputs that exist with the hashes it records. */
function checkOutputs(t, dir, inputs) {
  t.check(fs.existsSync(dir), `output folder ${path.relative(WORK, dir)} not created`)
  const files = fs.readdirSync(dir)
  t.capture('text', `Files in ${path.relative(WORK, dir)}`, files.map((f) => `${f}  (${fs.statSync(path.join(dir, f)).size} bytes)`).join('\n'))
  t.check(files.includes('run_manifest.json'), `run_manifest.json missing (files: ${files.join(', ')})`)
  t.check(files.some((f) => f.endsWith('.json') && f !== 'run_manifest.json'), 'no JSON output besides the manifest')
  t.warn(files.some((f) => /exceptions/i.test(f)), 'no exceptions report in the outputs')
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'run_manifest.json'), 'utf8'))
  const listed = (manifest.outputs ?? []).filter((o) => o.file !== 'run_manifest.json')
  t.check(listed.length > 0, 'the manifest lists no outputs')
  const missing = listed.filter((o) => !files.includes(o.file))
  t.check(!missing.length, `outputs listed in the manifest but not saved: ${missing.map((o) => o.file).join(', ')}`)
  const wrong = listed.filter((o) => sha256(path.join(dir, o.file)) !== o.sha256)
  t.check(!wrong.length, `saved outputs whose SHA-256 differs from the manifest: ${wrong.map((o) => o.file).join(', ')}`)
  const inNames = (manifest.inputs ?? []).map((i) => i.file)
  t.actual(`${path.relative(WORK, dir)}: ${files.length} file(s) (${files.join(', ')}); manifest lists ${listed.length} output(s), ${missing.length} missing, ${wrong.length} with a different SHA-256; inputs ${inNames.join(', ')}`)
  for (const name of inputs) t.check(inNames.includes(name), `the manifest inputs do not list ${name} (${inNames.join(', ')})`)
  t.note(`${files.length} file(s) saved; manifest: ${listed.length} output(s) with matching SHA-256, inputs ${inNames.join(', ')}`)
  return manifest
}

// ------------------------------------------------------------------ the web app (headless Edge, a new context per account)
const browser = await chromium.launch({ channel: 'msedge', headless: process.env.HEADLESS !== '0' })
async function webAs(account) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } })
  await englishNoTour(ctx)
  const page = await ctx.newPage()
  page.setDefaultTimeout(20_000)
  const web = { ctx, page, account, signedIn: false }
  web.signIn = async () => { if (!web.signedIn) { await signIn(ctx, WEB, account); web.signedIn = true } }
  web.get = async (p) => {
    const r = await ctx.request.get(WEB + p, { headers: { 'X-CAE-Client': 'web' } })
    if (!r.ok()) throw new Error(`GET ${p} → ${r.status()} ${(await r.text()).slice(0, 200)}`)
    return r.json()
  }
  return web
}
const webA = await webAs(ACCOUNT_A)
const webB = await webAs(ACCOUNT_B)

/** Device flow: start `mantis -auth`, approve the code on <web>/device signed in as the account, wait for the CLI. */
async function deviceSignIn(web, home, label) {
  let proc
  let code
  await suite.step(web.page, `${label}: \`mantis -auth\` shows a link and a code; the approval page (signed in as ${web.account.email}) shows the request`, async (t) => {
    await web.signIn()
    proc = startCli(['-auth'], { home })
    const found = await waitFor(() => {
      const m = proc.out.match(/Enter\s+([A-Z0-9]{4}-[A-Z0-9]{4})/)
      return m ? m[1] : proc.code !== null ? 'EXITED' : null
    }, { timeout: 60_000, interval: 500, what: 'the device code in the CLI output' }).catch((e) => { t.capture('terminal', '$ mantis -auth (so far)', proc.transcript()); throw e })
    t.capture('terminal', '$ mantis -auth (waiting for the approval)', `$ mantis -auth\n${proc.out.trimEnd()}\n[still running]`)
    t.check(found !== 'EXITED', `mantis -auth exited before showing a code (${lastLine(proc)})`)
    t.actual(`mantis -auth is still running and printed a device code and the link ${proc.out.match(/Open\s+(\S+?\/device)/)?.[1] ?? '(no link)'} (code not reported here)`)
    code = found
    expectOut(t, proc, /Open\s+http\S+\/device/)
    expectOut(t, proc, `user_code=${code}`)
    t.note(`Verification URL: ${proc.out.match(/Open\s+(\S+)/)?.[1]}; approving at ${WEB}/device?user_code=…`)
    const p = web.page
    await p.goto(`${WEB}/device?user_code=${code}`)
    await p.locator('[data-testid=device-approval]').waitFor()
    t.check((await p.locator('input.user-code').inputValue()) === code, 'the code is not pre-filled on the approval page')
    await p.getByRole('button', { name: 'Continue' }).click()
    await p.getByText('wants to access your Mantis account').waitFor()
    const box = await p.locator('[data-testid=device-approval]').innerText()
    t.capture('text', 'Approval page', box)
    t.actual(`Approval page: code shown ${box.includes(code) ? 'yes' : 'no'}; "${box.split('\n').find((l) => l.includes('Signed in as'))?.trim() ?? '(no "Signed in as" line)'}"; ${await p.locator('.scope-list li').count()} scope(s) listed`)
    t.check(box.includes(code), 'the approval page does not show the code')
    t.check(box.includes(`Signed in as ${web.account.email}`), 'the approval page does not show the signed-in account')
    t.check((await p.locator('.scope-list li').count()) > 0, 'no scopes listed on the approval page')
  }, {
    steps: [`Sign in to the web app as ${web.account.email}`, 'Start `mantis -auth` (no terminal) and wait for the device code in its output',
      'Open <web>/device?user_code=<code>', 'Click Continue'],
    expected: 'The CLI prints "Open http…/device" with user_code=<code>; the approval page has the code pre-filled and, after Continue, shows the code, "Signed in as <account email>" and the requested scopes.',
  })
  await suite.step(web.page, `${label}: Approve → the CLI finishes signed in to ${web.account.email} (GitHub not linked warning)`, async (t) => {
    if (!proc) throw new Error('mantis -auth was not started')
    if (!code) { await proc.wait(1000); t.capture('terminal', '$ mantis -auth', proc.transcript()); throw new Error('no device code to approve') }
    const p = web.page
    await p.getByRole('button', { name: 'Approve' }).click()
    await p.getByText('Device connected').waitFor()
    await proc.wait(90_000)
    t.capture('terminal', '$ mantis -auth', proc.transcript())
    if (proc.timedOut) throw new Error('mantis -auth did not finish within 90 s of the approval')
    t.actual(`Web page: "Device connected"; mantis -auth exit ${proc.code}; "${line(proc, 'Signed in to Mantis as')}"`)
    t.actual(`"${line(proc, 'No GitHub account is linked')}"; "${line(proc, /Settings \(/)}"`)
    expectExit(t, proc, 0)
    expectOut(t, proc, `Signed in to Mantis as ${web.account.email}`)
    expectOut(t, proc, 'No GitHub account is linked')
    expectOut(t, proc, /Settings \((app defaults|saved in the app)\): pipeline/)
  }, {
    steps: ['Click Approve on the approval page', 'Wait for "Device connected"', 'Wait (up to 90 s) for `mantis -auth` to finish'],
    expected: `The page shows "Device connected"; mantis -auth exits 0 printing "Signed in to Mantis as ${web.account.email}", the "No GitHub account is linked" warning and the settings line (app defaults or saved in the app).`,
  })
}

/** The status bar shows "AI worker offline" until /api/status answers (a few seconds while the worker is busy). */
const settle = (page) => waitFor(async () => (await page.locator('footer').innerText()).includes('AI worker ok'),
  { timeout: 20_000, what: 'the status bar' }).catch(() => {})

async function showRun(web, runId) {
  const p = web.page
  await p.goto(WEB)
  await p.locator('header.titlebar').waitFor()
  await p.evaluate((id) => localStorage.setItem('cae.currentRun', id), runId)
  await p.reload()
  await p.locator('header.titlebar').waitFor()
  await settle(p)
  const picker = p.locator('select[data-action=pick-run]')
  await waitFor(async () => (await picker.inputValue()) === runId, { timeout: 20_000, what: 'the run to be selected in the run bar' })
  return picker
}

async function openDevices(web) {
  const p = web.page
  await p.goto(WEB)
  await p.locator('header.titlebar').waitFor()
  await settle(p)
  await p.locator('[data-testid=account-menu]').click()
  await p.getByRole('menuitem', { name: 'Account' }).click()
  await p.locator('[data-testid=account-tab-devices]').click()
  await waitFor(async () => (await p.locator('[data-testid=device-row]').count()) > 0 || (await p.getByText('No connected devices yet').count()) > 0,
    { timeout: 20_000, what: 'the Connected devices list' })
}

let RUN_NAME = null
let RUN_ID = null

try {
  // ================================================================== 1. help and arguments
  suite.startSection('Help and arguments', 'mantis -help lists every command; invalid or conflicting combinations stop with exit code 2 and say why, before contacting the app.')
  await suite.step(null, '`mantis -help` lists every command and option', async (t) => {
    const p = await mantis(t, ['-help'])
    t.actual(`exit ${p.code}; ${p.out.split('\n').length} output lines; first line "${p.out.trim().split('\n')[0].trim()}"`)
    t.actual(`e.g. "${line(p, 'mantis -simple -r -d <documents>')}"; "${line(p, '-gr, --golden-records')}"`)
    expectExit(t, p, 0)
    for (const cmd of ['mantis -auth', 'mantis -r -d <documents>', 'mantis -runs', 'mantis -tel [<run>]', 'mantis -logout',
      'mantis -simple -auth', 'mantis -simple -r -d <documents>', 'mantis -simple -logout', 'mantis -help']) expectOut(t, p, cmd)
    for (const opt of ['-d, --documents', '-gr, --golden-records', '-o, --out', '-in, --in', '--new', '--execution', '-url, --url', '--model', '--policy', '--no-check']) expectOut(t, p, opt)
  }, {
    steps: ['Run `mantis -help`'],
    expected: 'Exit code 0; the help lists every command (-auth, -r -d, -runs, -tel, -logout, -simple -auth, -simple -r -d, -simple -logout, -help) and every option (-d, -gr, -o, -in, --new, --execution, -url, --model, --policy, --no-check).',
  })
  await suite.step(null, '`mantis` with no arguments shows the help', async (t) => {
    const p = await mantis(t, [])
    t.actual(`exit ${p.code}; "${line(p, 'mantis - the Mantis corporate-actions agent')}"; "${line(p, 'mantis -simple -logout')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, 'mantis - the Mantis corporate-actions agent from the command line')
    expectOut(t, p, 'mantis -simple -logout')
  }, {
    steps: ['Run `mantis` with no arguments'],
    expected: 'Exit code 0; the help is printed ("mantis - the Mantis corporate-actions agent from the command line", down to mantis -simple -logout).',
  })
  const invalid = [
    ['`-r` without `-d`', ['-r'], '-r needs the documents: -d <file or folder>.'],
    ['`--new` without `-in`', ['-r', '-d', path.join('notices', PDF_A), '--new'], '--new executes the new documents of an existing run: give it with -in <run>.'],
    ['`-simple -runs`', ['-simple', '-runs'], '-tel and -runs show your runs in the app; -simple runs never reach the app.'],
    ['`-simple -tel`', ['-simple', '-tel'], '-tel and -runs show your runs in the app; -simple runs never reach the app.'],
    ['an unknown option', ['-r', '-d', 'notices', '--bogus'], 'mantis: unrecognized arguments: --bogus'],
    ['two commands (`-auth -runs`)', ['-auth', '-runs'], 'choose one command: -r, -runs, -auth, -tel, -logout or -set-url, with -simple for the standalone ones (-runs -auth given).'],
    ['only options, no command (`-d`)', ['-d', 'notices'], 'choose one command: -r, -runs, -auth, -tel, -logout or -set-url, with -simple for the standalone ones (none given).'],
    ['`-gr` without `-r`', ['-runs', '-gr', GOLDEN], '-d, -gr and -o go with -r.'],
    ['`-in` with `-simple -r`', ['-simple', '-r', '-d', 'notices', '-gr', GOLDEN, '-in', '1'], '-in and --new go with -r (runs in the app).'],
    ['`--execution` without `-tel`', ['-runs', '--execution', '2'], '--execution goes with -tel.'],
    ['`--model` on an app run', ['-r', '-d', 'notices', '--model', 'gpt-6-sol'], '--model, --policy and --no-check go with -simple -r (app runs use your Run settings).'],
    ['`--execution` that is not a number', ['-tel', '1', '--execution', 'two'], "argument --execution: invalid int value: 'two'"],
  ]
  for (const [what, args, message] of invalid) {
    await suite.step(null, `Rejected with exit code 2: ${what}`, async (t) => {
      const p = await mantis(t, args, { url: UNREACHABLE })
      t.actual(`exit ${p.code}; "${line(p, message)}"`)
      t.actual(`mentions mantis -help: ${p.out.includes('mantis -help') ? 'yes' : 'no'}; "not reachable" in the output: ${p.out.includes('not reachable') ? 'yes' : 'no'}`)
      expectExit(t, p, 2)
      expectOut(t, p, message)
      expectOut(t, p, 'mantis -help')
      expectNoOut(t, p, 'not reachable', 'the arguments were not validated before looking for the app')
    }, {
      steps: [`Run \`${commandLine(args)}\` with MANTIS_URL set to a closed port (${UNREACHABLE})`],
      expected: `Exit code 2; the output says "${message}" and points to mantis -help; the app is never looked for (no "not reachable").`,
    })
  }

  // ================================================================== 2. before sign-in
  suite.startSection('Before sign-in', 'A fresh MANTIS_HOME with no saved sign-in and no terminal (stdin closed): commands that need the account ask to run mantis -auth instead of waiting for a browser.')
  for (const args of [['-runs'], ['-tel'], ['-tel', '1'], ['-r', '-d', 'notices', '-gr', GOLDEN]]) {
    await suite.step(null, `\`${commandLine(args)}\` when not signed in asks to run mantis -auth`, async (t) => {
      const p = await mantis(t, args)
      t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"`)
      t.actual(`device code requested: ${/Enter\s+[A-Z0-9]{4}-/.test(p.out) ? 'yes' : 'no'}; "New run" in the output: ${p.out.includes('New run') ? 'yes' : 'no'}`)
      expectExit(t, p, 1)
      expectOut(t, p, `Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first.`)
      expectNoOut(t, p, /Enter\s+[A-Z0-9]{4}-/, 'started a device sign-in without a terminal')
      expectNoOut(t, p, 'New run', 'created a run without a sign-in')
    }, {
      steps: [`Run \`${commandLine(args)}\` in a fresh MANTIS_HOME (no sign-in), stdin closed`],
      expected: `Exit code 1 with "Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first."; no device sign-in is started and no run is created.`,
    })
  }
  await suite.step(null, '`mantis -logout` when not signed in says so (exit 0) and writes nothing', async (t) => {
    const p = await mantis(t, ['-logout'])
    t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"; credentials.json exists: ${readCredentials(HOME_A).exists ? 'yes' : 'no'}`)
    expectExit(t, p, 0)
    expectOut(t, p, `Not signed in to Mantis at ${API_BASE}.`)
    t.check(!readCredentials(HOME_A).exists, 'a credentials file was written before any sign-in')
  }, {
    steps: ['Run `mantis -logout` in the fresh MANTIS_HOME', 'Look for MANTIS_HOME/credentials.json'],
    expected: `Exit code 0 with "Not signed in to Mantis at ${API_BASE}."; no credentials.json is written.`,
  })

  // ================================================================== 2b. app address (-set-url)
  suite.startSection('App address (-set-url)', 'Where the CLI finds the app, without MANTIS_URL: the Development backend writes its fixed address to app.json; in a fresh MANTIS_HOME nothing answers until `mantis -set-url` saves an address (a pasted /mcp URL is cut back to the app); a saved address that doesn\'t answer is not replaced by another one; `auto` goes back to discovery.')
  const HOME_URL = path.join(WORK, 'home-set-url')
  fs.mkdirSync(HOME_URL, { recursive: true })
  const plain = { home: HOME_URL, url: null }
  await suite.step(null, 'The Development backend writes its fixed address to MANTIS_HOME/app.json (what -r, -runs and -tel find by default)', async (t) => {
    const file = path.join(ROOT, '.stack', 'mantis-home', 'app.json')
    t.actual(`${path.relative(REPO, file)} exists: ${fs.existsSync(file) ? 'yes' : 'no'}`)
    t.check(fs.existsSync(file), `${path.relative(REPO, file)} was not written by the backend`)
    const disc = JSON.parse(fs.readFileSync(file, 'utf8'))
    t.capture('json', path.relative(REPO, file), disc)
    t.actual(`app.json url: ${disc.url}`)
    t.check(disc.url === API_BASE, `app.json url ${disc.url}, expected ${API_BASE} (the MCP URL's origin)`)
  }, {
    steps: ['Read e2e/.stack/mantis-home/app.json (the MANTIS_HOME of the running Development backend)'],
    expected: `The file exists and its url is ${API_BASE} (the origin of the app's MCP URL).`,
  })
  await suite.step(null, '`mantis -set-url` in a fresh MANTIS_HOME (no MANTIS_URL): nothing saved, no app answers (exit 1)', async (t) => {
    const p = await mantis(t, ['-set-url'], plain)
    t.actual(`exit ${p.code}; "${line(p, 'none: automatic')}"; "${line(p, 'mantis -set-url <address>')}"`)
    expectExit(t, p, 1)
    expectOut(t, p, 'none: automatic')
    expectOut(t, p, 'mantis -set-url <address>')
  }, {
    steps: ['Run `mantis -set-url` (no address) in a fresh MANTIS_HOME, without MANTIS_URL'],
    expected: 'Exit code 1; the saved address is "none: automatic" and the output tells to use mantis -set-url <address>.',
  })
  await suite.step(null, '`mantis -runs` there: not reachable, and the message says how to set the address', async (t) => {
    const p = await mantis(t, ['-runs'], plain)
    t.actual(`exit ${p.code}; "${line(p, 'The Mantis app is not reachable')}"; "${line(p, 'mantis -set-url <address>')}"`)
    expectExit(t, p, 1)
    expectOut(t, p, 'The Mantis app is not reachable')
    expectOut(t, p, 'mantis -set-url <address>')
  }, {
    steps: ['Run `mantis -runs` in the same MANTIS_HOME, without MANTIS_URL'],
    expected: 'Exit code 1 with "The Mantis app is not reachable" and a hint to run mantis -set-url <address>.',
  })
  await suite.step(null, `\`mantis -set-url ${API_BASE}/mcp\` saves ${API_BASE} (the app answers) in MANTIS_HOME/config.json`, async (t) => {
    const p = await mantis(t, ['-set-url', `${API_BASE}/mcp`], plain)
    t.actual(`exit ${p.code}; "${line(p, 'App address saved')}"; "${line(p, 'Mantis answers there')}"; "${line(p, 'Not signed in there yet')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, `App address saved: ${API_BASE}`)
    expectOut(t, p, 'Mantis answers there (Dev mode)')
    expectOut(t, p, 'Not signed in there yet')
    const saved = JSON.parse(fs.readFileSync(path.join(HOME_URL, 'config.json'), 'utf8'))
    t.capture('json', 'config.json', saved)
    t.actual(`config.json url: ${saved.url}`)
    t.check(saved.url === API_BASE, `config.json url ${saved.url}`)
  }, {
    steps: [`Run \`mantis -set-url ${API_BASE}/mcp\``, 'Read MANTIS_HOME/config.json'],
    expected: `Exit code 0 with "App address saved: ${API_BASE}", "Mantis answers there (Dev mode)" and "Not signed in there yet"; config.json has url ${API_BASE} (the /mcp path cut off).`,
  })
  await suite.step(null, '`mantis -set-url` shows the address in use and where it comes from', async (t) => {
    const p = await mantis(t, ['-set-url'], plain)
    t.actual(`exit ${p.code}; "${line(p, 'In use:')}"; "${line(p, 'not signed in')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, `In use: ${API_BASE} (saved with mantis -set-url)`)
    expectOut(t, p, 'not signed in (mantis -auth)')
  }, {
    steps: ['Run `mantis -set-url` (no address)'],
    expected: `Exit code 0 with "In use: ${API_BASE} (saved with mantis -set-url)" and "not signed in (mantis -auth)".`,
  })
  await suite.step(null, '`mantis -runs` now reaches the saved address (and asks to sign in there)', async (t) => {
    const p = await mantis(t, ['-runs'], plain)
    t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"`)
    expectExit(t, p, 1)
    expectOut(t, p, `Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first.`)
  }, {
    steps: ['Run `mantis -runs` without MANTIS_URL (address from config.json)'],
    expected: `Exit code 1 with "Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first." (the app is reached at the saved address).`,
  })
  await suite.step(null, 'A saved address that doesn\'t answer is kept and not replaced by another one', async (t) => {
    const set = await mantis(t, ['-set-url', 'http://127.0.0.1:9'], plain)
    t.actual(`-set-url: exit ${set.code}; "${line(set, 'Nothing answers as a Mantis app there')}"`)
    expectExit(t, set, 0)
    expectOut(t, set, 'Nothing answers as a Mantis app there right now; the address is saved anyway.')
    const p = await mantis(t, ['-runs'], plain)
    t.actual(`-runs: exit ${p.code}; "${line(p, 'http://127.0.0.1:9')}"; mentions localhost:8088: ${p.out.includes('localhost:8088') ? 'yes' : 'no'}`)
    expectExit(t, p, 1)
    expectOut(t, p, 'http://127.0.0.1:9 (saved with mantis -set-url)')
    expectNoOut(t, p, 'localhost:8088', 'fell back to the Production-style address')
  }, {
    steps: ['Run `mantis -set-url http://127.0.0.1:9` (a closed port)', 'Run `mantis -runs`'],
    expected: '-set-url exits 0 with "Nothing answers as a Mantis app there right now; the address is saved anyway."; -runs exits 1 naming "http://127.0.0.1:9 (saved with mantis -set-url)" and does not fall back to localhost:8088.',
  })
  await suite.step(null, '`mantis -set-url auto` goes back to discovery; an invalid address is refused (exit 2)', async (t) => {
    const p = await mantis(t, ['-set-url', 'auto'], plain)
    t.actual(`-set-url auto: exit ${p.code}; "${line(p, 'App address: automatic again')}"; config.json keys: ${Object.keys(JSON.parse(fs.readFileSync(path.join(HOME_URL, 'config.json'), 'utf8'))).join(', ') || '(none)'}`)
    expectExit(t, p, 0)
    expectOut(t, p, 'App address: automatic again')
    t.check(!('url' in JSON.parse(fs.readFileSync(path.join(HOME_URL, 'config.json'), 'utf8'))), 'the address is still saved')
    const bad = await mantis(t, ['-set-url', 'ftp://nope'], plain)
    t.actual(`-set-url ftp://nope: exit ${bad.code}; "${line(bad, 'Not an http(s) address')}"`)
    expectExit(t, bad, 2)
    expectOut(t, bad, 'Not an http(s) address')
  }, {
    steps: ['Run `mantis -set-url auto`', 'Read MANTIS_HOME/config.json', 'Run `mantis -set-url ftp://nope`'],
    expected: '-set-url auto exits 0 with "App address: automatic again" and config.json no longer has a url; ftp://nope is refused with exit 2 and "Not an http(s) address".',
  })

  // ================================================================== 3. sign-in
  suite.startSection('Sign-in (device flow)', `mantis -auth for a new account (${ACCOUNT_A.email}, no GitHub linked): the code is approved on the web page like a user would, the tokens are saved in MANTIS_HOME (file store), and a second -auth keeps the session.`)
  await deviceSignIn(webA, HOME_A, 'Account A')
  await suite.step(null, 'The sign-in is saved in MANTIS_HOME/credentials.json: OAuth tokens only, no password', async (t) => {
    const c = readCredentials(HOME_A)
    t.actual(`credentials.json exists: ${c.exists ? 'yes' : 'no'}; keys: ${Object.keys(c.data).join(', ') || '(none)'}`)
    t.check(c.exists, `${c.file} was not written`)
    t.capture('json', 'credentials.json (token values masked)', c.shape)
    const tokens = mantisTokens(HOME_A)
    t.actual(`${TOKEN_KEY}: access token ${tokens?.access_token ? 'present' : 'missing'}, refresh token ${tokens?.refresh_token ? 'present' : 'missing'}, expires_at ${typeof tokens?.expires_at === 'number' ? new Date(tokens.expires_at * 1000).toISOString() : tokens?.expires_at}`)
    t.actual(`password text in the file: ${c.text.includes(PASSWORD) || /password/i.test(c.text) ? 'yes' : 'no'}; GitHub credential: ${c.data.github ? 'yes' : 'no'}`)
    t.check(tokens?.access_token && tokens?.refresh_token, `no access/refresh token saved under ${TOKEN_KEY}`)
    t.check(typeof tokens.expires_at === 'number' && tokens.expires_at * 1000 > Date.now(), 'expires_at missing or in the past')
    t.check(!c.text.includes(PASSWORD), 'the account password is in the credentials file')
    t.check(!/password/i.test(c.text), 'a password field is in the credentials file')
    t.check(!c.data.github, 'a GitHub credential was saved by mantis -auth')
    t.note(`Keys: ${Object.keys(c.data).join(', ')}; access token expires ${new Date(tokens.expires_at * 1000).toISOString()}`)
  }, {
    steps: ['Read MANTIS_HOME/credentials.json of account A (token values masked in the capture)'],
    expected: `The file exists; under ${TOKEN_KEY} it holds an access token, a refresh token and a future expires_at; it contains no password and no GitHub credential.`,
  })
  await suite.step(null, '`mantis -auth` again keeps the session (no new code, same saved grant)', async (t) => {
    const before = mantisTokens(HOME_A)
    const p = await mantis(t, ['-auth'])
    t.actual(`exit ${p.code}; "${line(p, 'Signed in to Mantis as')}"; "${line(p, 'No GitHub account is linked')}"`)
    t.actual(`new device code requested: ${/Enter\s+[A-Z0-9]{4}-/.test(p.out) ? 'yes' : 'no'}; saved refresh token unchanged: ${mantisTokens(HOME_A)?.refresh_token === before?.refresh_token ? 'yes' : 'no'}`)
    expectExit(t, p, 0)
    expectOut(t, p, `Signed in to Mantis as ${ACCOUNT_A.email} at ${API}.`)
    expectNoOut(t, p, /Enter\s+[A-Z0-9]{4}-/, 'a new device code was requested')
    expectOut(t, p, 'No GitHub account is linked')
    t.check(mantisTokens(HOME_A)?.refresh_token === before?.refresh_token, 'the saved sign-in changed')
  }, {
    steps: ['Remember the saved refresh token', 'Run `mantis -auth` again', 'Compare the saved refresh token'],
    expected: `Exit code 0 with "Signed in to Mantis as ${ACCOUNT_A.email} at ${API}." and the GitHub-not-linked warning; no new device code; the saved refresh token is unchanged.`,
  })
  await suite.step(webA.page, 'Account → Connected devices lists the mantis CLI', async (t) => {
    const devices = await webA.get('/api/me/devices')
    t.capture('json', 'GET /api/me/devices', devices)
    t.actual(`GET /api/me/devices: ${devices.length} device(s); client ${devices[0]?.client}`)
    t.check(Array.isArray(devices) && devices.length === 1, `expected 1 connected device, got ${devices.length}`)
    t.check(devices[0].client === 'mantis-cli', `device client ${devices[0].client}`)
    await openDevices(webA)
    t.actual(`Connected devices tab: ${await webA.page.locator('[data-testid=device-row]').count()} row(s)`)
    t.check((await webA.page.locator('[data-testid=device-row]').count()) === 1, 'the Connected devices tab does not show one device')
    t.note(`Device "${devices[0].clientName}" · scopes ${devices[0].scopes?.join(' ')}`)
  }, {
    steps: ['GET /api/me/devices as account A', 'Open Account menu → Account → Connected devices'],
    expected: 'The API returns exactly 1 device with client mantis-cli, and the Connected devices tab shows 1 device row.',
  })

  // ================================================================== 4. run through the app
  suite.startSection('Run through the app', 'mantis -r -d <folder with 2 notices> -gr <golden records> -o <folder>: a new run named after the folder and the date, uploads, the golden set used by the run, execution #1 followed to the end, outputs saved, table of decisions; then the same run in the web app.')
  await suite.step(null, '`mantis -r -d notices -gr "golden records.csv" -o out-1` creates a run and executes it (execution #1)', async (t) => {
    const p = await mantis(t, ['-r', '-d', 'notices', '-gr', GOLDEN, '-o', 'out-1'], { timeout: 20 * 60_000 })
    RUN_NAME = p.out.match(/New run (notices \d{4}-\d{2}-\d{2} \d{2}:\d{2})/)?.[1] ?? null
    t.actual(`exit ${p.code}; run created: ${RUN_NAME ?? '(no "New run" line)'}; "${line(p, 'Uploading')}"`)
    t.actual(`"${line(p, 'Golden records:')}"; "${line(p, /Execution #1 of notices/)}"`)
    t.actual(`"${line(p, /Execution #1 \(\S+\) completed/)}"; "${line(p, /output file\(s\) in/)}"`)
    t.check(RUN_NAME, 'no "New run notices <date> <time>" line')
    expectOut(t, p, `Signed in as ${ACCOUNT_A.email}`)
    expectOut(t, p, /Models available for the \w+ pipeline/)
    expectOut(t, p, 'Uploading 2 document(s)')
    expectOut(t, p, `✓ ${PDF_A}`)
    expectOut(t, p, `✓ ${PDF_B}`)
    expectOut(t, p, /Golden records: golden records v\d+ · \d+ rows \(used by this run/)
    expectOut(t, p, /Execution #1 of notices .* started · 2 document\(s\)/)
    expectOut(t, p, /→ 01_energetica\S*: \w+/)
    expectOut(t, p, /Execution #1 \(\S+\) completed/)
    expectOut(t, p, /Document\s+Type\s+Decision\s+Priority\s+Conf\./)
    expectOut(t, p, /\d+ output file\(s\) in .*out-1/)
    expectExit(t, p, 0)
  }, {
    steps: ['Run `mantis -r -d notices -gr "golden records.csv" -o out-1` as account A (2 PDFs in notices)', 'Wait for the execution to finish (up to 20 min)'],
    expected: `Exit code 0; a run "notices <date> <time>" is created as ${ACCOUNT_A.email}; both PDFs are uploaded (✓); the golden records are used by the run; execution #1 starts with 2 documents, completes, prints the decisions table and saves the outputs in out-1.`,
  })
  await suite.step(null, 'Outputs saved in out-1: JSONs, exceptions report, run_manifest.json matching the files', async (t) => {
    checkOutputs(t, path.join(WORK, 'out-1'), [PDF_A, PDF_B])
  }, {
    steps: ['List the files in out-1', 'Read out-1/run_manifest.json and compute the SHA-256 of each output it lists'],
    expected: `out-1 holds JSON outputs, an exceptions report and run_manifest.json; every output listed in the manifest exists with the SHA-256 it records; the manifest inputs list ${PDF_A} and ${PDF_B}.`,
  })
  await suite.step(null, 'The app has the run (source CLI), its 2 documents and the golden set it uses', async (t) => {
    t.check(RUN_NAME, 'no run name from the previous step')
    const runs = await webA.get('/api/runs')
    t.actual(`GET /api/runs: ${runs.length} run(s): ${runs.map((r) => r.name).join(', ')}`)
    t.check(runs.length === 1, `account A has ${runs.length} runs, expected 1`)
    const run = runs.find((r) => r.name === RUN_NAME)
    t.check(run, `run "${RUN_NAME}" not in /api/runs`)
    RUN_ID = run.id
    const detail = await webA.get(`/api/runs/${run.id}`)
    t.capture('json', `GET /api/runs/${run.shortId ?? run.id}`, {
      name: detail.name, golden: detail.golden, documents: detail.documents.map((d) => d.fileName),
      executions: detail.executions.map((x) => ({ number: x.number, status: x.status, source: x.source, documents: x.documents })),
    })
    t.actual(`${detail.documents.length} document(s); golden set: ${detail.golden?.name ?? '(none)'}`)
    t.actual(`executions: ${detail.executions.map((x) => `#${x.number} ${x.status} · ${x.source} · ${x.documents} doc(s)`).join(', ')}`)
    t.check(detail.documents.length === 2, `${detail.documents.length} documents in the run`)
    t.check(detail.golden?.name === 'golden records', `run golden set: ${JSON.stringify(detail.golden)}`)
    const x = detail.executions[0]
    t.check(x?.number === 1 && x.status === 'completed' && x.source === 'cli' && x.documents === 2, `execution: ${JSON.stringify(x)}`)
    const sets = await webA.get('/api/golden-sets')
    t.note(`Golden library: ${sets.map((s) => `${s.name} v${s.version} (default for new runs: ${s.isDefaultForNewRuns ?? s.isActive})`).join('; ')}`)
  }, {
    steps: ['GET /api/runs as account A', 'GET /api/runs/<id> of the new run', 'GET /api/golden-sets'],
    expected: 'Account A has exactly 1 run, named as printed by the CLI, with 2 documents and the golden set "golden records"; its execution #1 is completed, source cli, 2 documents.',
  })
  await suite.step(webA.page, 'Web app: the run selected in the run bar, its 2 documents and execution #1 with the CLI badge', async (t) => {
    t.check(RUN_ID, 'no run id')
    await showRun(webA, RUN_ID)
    const p = webA.page
    const h2 = p.locator('.run-header h2')
    await waitFor(async () => (await h2.innerText()).includes('Execution #1'), { timeout: 20_000, what: 'the dashboard to show execution #1' })
    t.actual(`Dashboard header: "${(await h2.innerText()).replace(/\s+/g, ' ').trim()}"; CLI badges: ${await h2.locator('.badge', { hasText: 'CLI' }).count()}`)
    t.check(await h2.locator('.badge', { hasText: 'CLI' }).count() === 1, 'no CLI badge on the execution')
    const names = await p.locator('li.file-item .name').allInnerTexts()
    t.capture('text', 'Run bar and documents', `${await p.locator('select[data-action=pick-run] option:checked').innerText()}\n${names.join('\n')}`)
    t.actual(`Documents panel: ${names.join(', ')}`)
    t.check(names.some((n) => n.includes(PDF_A)) && names.some((n) => n.includes(PDF_B)), `documents panel: ${names.join(', ')}`)
  }, {
    steps: ['Open the web app as account A with the run selected in the run bar', 'Wait for the dashboard to show execution #1', 'Read the documents panel'],
    expected: `The dashboard header shows Execution #1 with a CLI badge; the documents panel lists ${PDF_A} and ${PDF_B}.`,
  })

  // ================================================================== 5. existing run
  suite.startSection('Existing run (-in, --new)', 'Documents added to the run of section 4 by name or by its number in mantis -runs: --new executes only the new one, without it the whole run; a duplicate is reported; an unknown run is an error.')
  await suite.step(null, '`mantis -r -d <new pdf> -in "<run name>" --new` executes only the new document (execution #2)', async (t) => {
    t.check(RUN_NAME, 'no run from section 4')
    const p = await mantis(t, ['-r', '-d', NEW_DOC, '-in', RUN_NAME, '--new', '-o', 'out-2'], { timeout: 20 * 60_000 })
    t.actual(`exit ${p.code}; "${line(p, `Run ${RUN_NAME}`)}"; "${line(p, PDF_NEW)}"`)
    t.actual(`"${line(p, 'Golden records:')}"; "${line(p, /Execution #2 of notices/)}"; "${line(p, /Execution #2 \(\S+\) completed/)}"`)
    expectOut(t, p, `Run ${RUN_NAME} · 2 document(s) already in it`)
    expectOut(t, p, `✓ ${PDF_NEW}`)
    expectNoOut(t, p, 'already in this run', 'the new document was reported as a duplicate')
    expectOut(t, p, "Golden records: the run's set")
    expectOut(t, p, /Execution #2 of notices .* started · 1 document\(s\)/)
    expectOut(t, p, /Execution #2 \(\S+\) completed/)
    expectExit(t, p, 0)
    checkOutputs(t, path.join(WORK, 'out-2'), [PDF_NEW])
  }, {
    steps: [`Run \`mantis -r -d ${NEW_DOC} -in "<run name>" --new -o out-2\``, 'Wait for the execution to finish', 'Check the files and run_manifest.json in out-2'],
    expected: `Exit code 0; "Run <name> · 2 document(s) already in it"; ${PDF_NEW} uploaded (not a duplicate); the run's golden set is used; execution #2 starts with 1 document and completes; out-2 has the outputs and a manifest listing ${PDF_NEW}.`,
  })
  await suite.step(null, '`mantis -r -d <same pdf> -in 1` reports the duplicate and executes the whole run (execution #3, 3 documents)', async (t) => {
    const p = await mantis(t, ['-r', '-d', NEW_DOC, '-in', '1', '-o', 'out-3'], { timeout: 20 * 60_000 })
    t.actual(`exit ${p.code}; "${line(p, `Run ${RUN_NAME}`)}"; "${line(p, PDF_NEW)}"`)
    t.actual(`"${line(p, /Execution #3 of notices/)}"; "${line(p, /Execution #3 \(\S+\) completed/)}"`)
    expectOut(t, p, `Run ${RUN_NAME} · 3 document(s) already in it`)
    expectOut(t, p, `✓ ${PDF_NEW} (already in this run)`)
    expectOut(t, p, /Execution #3 of notices .* started · 3 document\(s\)/)
    expectOut(t, p, /Execution #3 \(\S+\) completed/)
    expectExit(t, p, 0)
    const detail = await webA.get(`/api/runs/${RUN_ID}`)
    t.actual(`App: ${detail.documents.length} document(s); executions ${detail.executions.map((x) => `#${x.number} ${x.documents} doc(s) ${x.source}`).join(', ')}`)
    t.check(detail.documents.length === 3, `${detail.documents.length} documents in the run after the duplicate`)
    t.check(detail.executions.map((x) => `${x.number}:${x.documents}:${x.source}`).join(' ') === '3:3:cli 2:1:cli 1:2:cli',
      `executions ${detail.executions.map((x) => `#${x.number} ${x.documents} doc(s) ${x.source}`).join(', ')}`)
  }, {
    steps: [`Run \`mantis -r -d ${NEW_DOC} -in 1 -o out-3\` (run chosen by its number in mantis -runs)`, 'Wait for the execution to finish', 'GET /api/runs/<id>'],
    expected: `Exit code 0; "Run <name> · 3 document(s) already in it"; "✓ ${PDF_NEW} (already in this run)"; execution #3 starts with 3 documents and completes; the app still has 3 documents and executions #3 (3 docs), #2 (1), #1 (2), all from cli.`,
  })
  await suite.step(null, '`mantis -r -d <pdf> -in "no such run"` stops: no run of yours matches (nothing uploaded)', async (t) => {
    const p = await mantis(t, ['-r', '-d', NEW_DOC, '-in', 'no such run'])
    t.actual(`exit ${p.code}; "${line(p, 'No run of yours matches')}"; "Uploading" in the output: ${p.out.includes('Uploading') ? 'yes' : 'no'}`)
    expectExit(t, p, 1)
    expectOut(t, p, "No run of yours matches 'no such run'")
    expectNoOut(t, p, 'Uploading', 'documents were uploaded')
    const runCount = (await webA.get('/api/runs')).length
    t.actual(`App: ${runCount} run(s) in account A`)
    t.check(runCount === 1, 'a run was created')
  }, {
    steps: [`Run \`mantis -r -d ${NEW_DOC} -in "no such run"\``, 'GET /api/runs as account A'],
    expected: `Exit code 1 with "No run of yours matches 'no such run'"; nothing is uploaded and account A still has 1 run.`,
  })
  await suite.step(null, '`mantis -runs` lists the run with its 3 documents and latest execution #3 (CLI)', async (t) => {
    const p = await mantis(t, ['-runs'])
    const row = p.out.split('\n').find((l) => l.includes(RUN_NAME))
    t.actual(`exit ${p.code}; "${line(p, 'Your runs')}"; row: "${row?.trim() ?? '(none)'}"`)
    expectExit(t, p, 0)
    expectOut(t, p, 'Your runs')
    t.check(row, `no row for ${RUN_NAME}`)
    t.check(/^\s*1\s/.test(row) && /\s3\s/.test(row) && row.includes('#3 completed · cli'), `row: ${row?.trim()}`)
    expectOut(t, p, 'mantis -r -d <documents> -in <# or name>')
  }, {
    steps: ['Run `mantis -runs`'],
    expected: 'Exit code 0; "Your runs" table with a row for the run: number 1, 3 documents, "#3 completed · cli"; and the hint "mantis -r -d <documents> -in <# or name>".',
  })
  await suite.step(webA.page, 'Web app: the run has 3 documents and executions #3, #2, #1 started from the CLI', async (t) => {
    await showRun(webA, RUN_ID)
    const p = webA.page
    const h2 = p.locator('.run-header h2')
    await waitFor(async () => (await h2.innerText()).includes('Execution #3'), { timeout: 20_000, what: 'the dashboard to show execution #3' })
    t.actual(`Dashboard header: "${(await h2.innerText()).replace(/\s+/g, ' ').trim()}"; CLI badges: ${await h2.locator('.badge', { hasText: 'CLI' }).count()}`)
    t.check(await h2.locator('.badge', { hasText: 'CLI' }).count() === 1, 'no CLI badge on execution #3')
    const options = (await p.locator('select[data-action=pick-execution] option').allInnerTexts()).slice(1)
    t.capture('text', 'Executions picker', options.join('\n'))
    t.actual(`Executions picker: ${options.length} execution(s); documents panel: ${await p.locator('li.file-item').count()} document(s)`)
    t.check(options.length === 3, `${options.length} executions in the picker`)
    t.check((await p.locator('li.file-item').count()) === 3, 'the documents panel does not list 3 documents')
  }, {
    steps: ['Open the web app as account A with the run selected', 'Wait for the dashboard to show execution #3', 'Read the executions picker and the documents panel'],
    expected: 'The dashboard shows Execution #3 with a CLI badge; the executions picker has 3 executions; the documents panel lists 3 documents.',
  })

  // ================================================================== 6. telemetry
  suite.startSection('Telemetry (-tel)', 'KPIs of the latest execution or of a given one, chosen by run number or name; a missing execution and a missing choice (no terminal) are errors.')
  await suite.step(null, '`mantis -tel 1` shows the KPIs of the latest execution (#3)', async (t) => {
    const p = await mantis(t, ['-tel', '1'])
    t.actual(`exit ${p.code}; "${line(p, 'Executions of notices')}"`)
    t.actual(`"${line(p, `${RUN_NAME} · execution #`)}"; "${line(p, /Documents\s+total/)}"`)
    t.actual(`sections present: ${['Decisions', 'Event types', 'Data quality', 'Timing', 'AI usage', 'Cost per document'].filter((s) => p.out.includes(s)).join(', ')}`)
    expectExit(t, p, 0)
    expectOut(t, p, /Executions of notices .*: #3 completed · #2 completed · #1 completed/)
    expectOut(t, p, new RegExp(`${RUN_NAME} · execution #3`))
    expectOut(t, p, /Documents\s+total 3 · processed \d+/)
    for (const s of ['Decisions', 'Event types', 'Data quality', 'Timing', 'AI usage', 'Cost per document']) expectOut(t, p, s)
    expectOut(t, p, '· cli')
    for (const d of [PDF_A, PDF_B, PDF_NEW]) expectOut(t, p, d.slice(0, 20))
  }, {
    steps: ['Run `mantis -tel 1`'],
    expected: 'Exit code 0; "Executions of notices …: #3 completed · #2 completed · #1 completed"; the KPIs of "<run> · execution #3" (source cli): Documents total 3, Decisions, Event types, Data quality, Timing, AI usage, Cost per document, with the 3 documents listed.',
  })
  await suite.step(null, '`mantis -tel "<run name>" --execution 1` shows execution #1 (2 documents)', async (t) => {
    const p = await mantis(t, ['-tel', RUN_NAME, '--execution', '1'])
    t.actual(`exit ${p.code}; "${line(p, `${RUN_NAME} · execution #`)}"; "${line(p, /Documents\s+total/)}"`)
    t.actual(`${PDF_NEW} listed: ${p.out.includes(PDF_NEW.slice(0, 20)) ? 'yes' : 'no'}`)
    expectExit(t, p, 0)
    expectOut(t, p, `${RUN_NAME} · execution #1`)
    expectOut(t, p, /Documents\s+total 2 ·/)
    expectNoOut(t, p, PDF_NEW.slice(0, 20), 'execution #1 lists the document added later')
  }, {
    steps: ['Run `mantis -tel "<run name>" --execution 1`'],
    expected: `Exit code 0; the KPIs of "<run> · execution #1" with Documents total 2; ${PDF_NEW} (added later) is not listed.`,
  })
  await suite.step(null, '`mantis -tel 1 --execution 99` → no such execution (exit 2, lists the existing ones)', async (t) => {
    const p = await mantis(t, ['-tel', '1', '--execution', '99'])
    t.actual(`exit ${p.code}; "${line(p, 'has no execution #99')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, `Run '${RUN_NAME}' has no execution #99 (it has #3, #2, #1).`)
  }, {
    steps: ['Run `mantis -tel 1 --execution 99`'],
    expected: 'Exit code 2 with "Run \'<run name>\' has no execution #99 (it has #3, #2, #1)."',
  })
  await suite.step(null, '`mantis -tel` without a terminal lists the runs and asks to choose one (exit 2)', async (t) => {
    const p = await mantis(t, ['-tel'])
    t.actual(`exit ${p.code}; run listed: ${p.out.includes(RUN_NAME) ? 'yes' : 'no'}; "${line(p, 'Choose a run')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, RUN_NAME)
    expectOut(t, p, 'Choose a run: mantis -tel <number, name or run id>')
  }, {
    steps: ['Run `mantis -tel` with no run and stdin closed'],
    expected: 'Exit code 2; the run is listed and the output says "Choose a run: mantis -tel <number, name or run id>".',
  })
  await suite.step(null, '`mantis -tel "no such run"` → no run matches (exit 2)', async (t) => {
    const p = await mantis(t, ['-tel', 'no such run'])
    t.actual(`exit ${p.code}; "${line(p, 'No run of yours matches')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, "No run of yours matches 'no such run'")
  }, {
    steps: ['Run `mantis -tel "no such run"`'],
    expected: 'Exit code 2 with "No run of yours matches \'no such run\'".',
  })

  // ================================================================== 7. limits and errors
  suite.startSection('Limits and input errors', 'Files the app would refuse are skipped on this machine before anything is uploaded (format, empty, size); folders without supported files, missing paths, invalid golden records, and more files than one upload accepts.')
  const runsCount = async () => (await webA.get('/api/runs')).length
  const status = await (await fetch(`${API}/api/status`)).json()
  const appLimit = status.limits?.maxDocumentBytes ?? 20 * MB
  const perUpload = status.limits?.maxDocumentsPerUpload ?? 10
  const mkdir = (...p) => { const d = path.join(WORK, ...p); fs.mkdirSync(d, { recursive: true }); return d }
  const pdfOfSize = (file, bytes) => {
    fs.writeFileSync(file, '%PDF-1.4\n% e2e size test\n')
    fs.truncateSync(file, bytes)
  }
  await suite.step(null, 'An unsupported file type is skipped locally: no supported documents (exit 2)', async (t) => {
    const d = mkdir('limits')
    fs.writeFileSync(path.join(d, 'notice.exe'), 'MZ not a document')
    const before = await runsCount()
    const p = await mantis(t, ['-r', '-d', path.join('limits', 'notice.exe')])
    const afterExe = await runsCount()
    t.actual(`exit ${p.code}; "${line(p, 'skipped notice.exe')}"; "${line(p, 'No supported documents found')}"`)
    t.actual(`runs in account A: ${before} before, ${afterExe} after`)
    expectExit(t, p, 2)
    expectOut(t, p, '· skipped notice.exe: format not supported')
    expectOut(t, p, 'No supported documents found in limits\\notice.exe')
    t.check(afterExe === before, 'a run was created')
  }, {
    steps: ['Write limits\\notice.exe (not a document)', 'Count account A\'s runs (GET /api/runs)', 'Run `mantis -r -d limits\\notice.exe`', 'Count the runs again'],
    expected: 'Exit code 2; "· skipped notice.exe: format not supported" and "No supported documents found in limits\\notice.exe"; no run is created.',
  })
  await suite.step(null, "A 51 MB PDF (over the CLI's 50 MB limit) is skipped locally (exit 2)", async (t) => {
    const d = mkdir('huge')
    pdfOfSize(path.join(d, 'huge.pdf'), 51 * MB)
    const before = await runsCount()
    const p = await mantis(t, ['-r', '-d', 'huge'])
    const afterHuge = await runsCount()
    t.actual(`exit ${p.code}; "${line(p, 'skipped huge.pdf')}"; "${line(p, 'No supported documents found')}"`)
    t.actual(`runs in account A: ${before} before, ${afterHuge} after`)
    expectExit(t, p, 2)
    expectOut(t, p, '· skipped huge.pdf: 51.0 MB is over the 50 MB limit')
    expectOut(t, p, 'No supported documents found in huge')
    t.check(afterHuge === before, 'a run was created')
  }, {
    steps: ['Write huge\\huge.pdf of 51 MB', 'Count account A\'s runs', 'Run `mantis -r -d huge`', 'Count the runs again'],
    expected: 'Exit code 2; "· skipped huge.pdf: 51.0 MB is over the 50 MB limit" and "No supported documents found in huge"; no run is created.',
  })
  await suite.step(null, `A 25 MB PDF (over the app's ${Math.round(appLimit / MB)} MB per-document limit in /api/status) is rejected before any run is created`, async (t) => {
    const d = mkdir('too-big-for-app')
    pdfOfSize(path.join(d, 'big-notice.pdf'), 25 * MB)
    const before = await runsCount()
    const p = await mantis(t, ['-r', '-d', 'too-big-for-app'], { timeout: 5 * 60_000 })
    const after = await runsCount()
    t.note(`/api/status limits: ${JSON.stringify(status.limits)} · CLI local limit: 50 MB (ai-worker/app/mantis_cli/config.py MAX_DOCUMENT_BYTES)`)
    t.actual(`exit ${p.code}; runs in account A: ${before} before, ${after} after; "New run" in the output: ${/New run/.test(p.out) ? `yes (${p.out.match(/New run (.*)/)?.[1]?.trim()})` : 'no'}`)
    t.actual(`execution started: ${p.out.includes('Execution #') ? 'yes' : 'no'}; last lines: "${lastLine(p)}"`)
    t.check(p.code !== 0, 'the command succeeded')
    expectNoOut(t, p, 'Execution #', 'an execution was started')
    t.check(!/New run/.test(p.out) && after === before,
      `not rejected locally: the CLI created the run "${p.out.match(/New run (.*)/)?.[1] ?? '?'}" (runs ${before} → ${after}) and uploaded the 25 MB file, which the app refused ("${lastLine(p)}"); the CLI's 50 MB limit is not the app's ${Math.round(appLimit / MB)} MB`)
  }, {
    steps: ['Read the per-document limit from GET /api/status', 'Write too-big-for-app\\big-notice.pdf of 25 MB', 'Count account A\'s runs', 'Run `mantis -r -d too-big-for-app`', 'Count the runs again'],
    expected: `A non-zero exit code; the file is rejected before anything reaches the app (over its ${Math.round(appLimit / MB)} MB limit): no "New run", no execution, the run count unchanged.`,
  })
  await suite.step(null, 'A folder with no supported files (unsupported, empty, hidden) → no supported documents (exit 2)', async (t) => {
    const d = mkdir('nothing-supported')
    fs.writeFileSync(path.join(d, 'tool.exe'), 'MZ')
    fs.writeFileSync(path.join(d, 'data.bin'), 'binary')
    fs.writeFileSync(path.join(d, 'empty.pdf'), '')
    fs.copyFileSync(path.join(DOCS, PDF_A), path.join(d, '.hidden.pdf'))
    const p = await mantis(t, ['-r', '-d', 'nothing-supported'])
    t.actual(`exit ${p.code}; skipped: ${p.out.split('\n').filter((l) => l.includes('· skipped')).map((l) => l.trim().replace(/^· skipped /, '')).join(' | ')}`)
    t.actual(`.hidden.pdf mentioned: ${p.out.includes('.hidden.pdf') ? 'yes' : 'no'}; "${line(p, 'No supported documents found')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, '· skipped tool.exe: format not supported')
    expectOut(t, p, '· skipped data.bin: format not supported')
    expectOut(t, p, '· skipped empty.pdf: empty file')
    expectNoOut(t, p, '.hidden.pdf', 'the hidden file was considered')
    expectOut(t, p, 'No supported documents found in nothing-supported')
  }, {
    steps: ['Create nothing-supported\\ with tool.exe, data.bin, an empty empty.pdf and a valid .hidden.pdf', 'Run `mantis -r -d nothing-supported`'],
    expected: 'Exit code 2; tool.exe and data.bin skipped as "format not supported", empty.pdf as "empty file"; .hidden.pdf is ignored (not mentioned); "No supported documents found in nothing-supported".',
  })
  await suite.step(null, 'A path that does not exist → Not found (exit 2)', async (t) => {
    const p = await mantis(t, ['-r', '-d', 'missing-notice.pdf'])
    t.actual(`exit ${p.code}; "${line(p, 'Not found')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, 'Not found: missing-notice.pdf')
  }, {
    steps: ['Run `mantis -r -d missing-notice.pdf` (no such file)'],
    expected: 'Exit code 2 with "Not found: missing-notice.pdf".',
  })
  await suite.step(null, 'A golden records file that does not exist → error before contacting the app (exit 2)', async (t) => {
    const p = await mantis(t, ['-r', '-d', 'notices', '-gr', 'missing golden.csv'], { url: UNREACHABLE })
    t.actual(`exit ${p.code}; "${line(p, 'Golden records file not found')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, 'Golden records file not found: missing golden.csv')
  }, {
    steps: [`Run \`mantis -r -d notices -gr "missing golden.csv"\` with MANTIS_URL set to a closed port (${UNREACHABLE})`],
    expected: 'Exit code 2 with "Golden records file not found: missing golden.csv" (checked before the app is contacted).',
  })
  await suite.step(null, 'Invalid golden records are refused by the app (nothing executed)', async (t) => {
    fs.writeFileSync(path.join(WORK, 'bad golden.csv'), 'foo,bar\n1,2\n')
    const p = await mantis(t, ['-r', '-d', path.join('notices', PDF_A), '-in', RUN_NAME, '-gr', 'bad golden.csv'])
    t.actual(`exit ${p.code}; "${line(p, 'Golden records invalid')}"; execution started: ${p.out.includes('Execution #') ? 'yes' : 'no'}`)
    expectExit(t, p, 1)
    expectOut(t, p, 'Golden records invalid')
    expectNoOut(t, p, 'Execution #', 'an execution was started')
    const detail = await webA.get(`/api/runs/${RUN_ID}`)
    t.actual(`App: ${detail.executions.length} execution(s); golden set ${detail.golden?.name ?? '(none)'}`)
    t.check(detail.executions.length === 3 && detail.golden?.name === 'golden records', 'the run changed')
  }, {
    steps: ['Write "bad golden.csv" (columns foo,bar)', `Run \`mantis -r -d notices\\${PDF_A} -in "<run name>" -gr "bad golden.csv"\``, 'GET /api/runs/<id>'],
    expected: 'Exit code 1 with "Golden records invalid"; no execution is started; the run still has 3 executions and the golden set "golden records".',
  })
  await suite.step(null, `${perUpload + 1} documents in one -r (the app accepts ${perUpload} per upload): every one is uploaded`, async (t) => {
    // Copies of a notice already in the run: all duplicates, and --new then has nothing to execute (no model work).
    const d = mkdir('eleven')
    for (let i = 1; i <= perUpload + 1; i++) fs.copyFileSync(path.join(DOCS, PDF_A), path.join(d, `copy-${String(i).padStart(2, '0')}.pdf`))
    const p = await mantis(t, ['-r', '-d', 'eleven', '-in', RUN_NAME, '--new'])
    const dupes = (p.out.match(/\(already in this run\)/g) ?? []).length
    const refused = p.out.split('\n').filter((l) => l.includes('✗')).map((l) => l.trim())
    t.actual(`exit ${p.code}; "${line(p, 'Uploading')}"; ${dupes} uploaded as "(already in this run)", ${refused.length} refused (✗)`)
    t.actual(`execution started: ${p.out.includes('Execution #') ? 'yes' : 'no'}; "${line(p, 'Every document of this run was already executed')}"`)
    expectNoOut(t, p, 'Execution #', 'an execution was started')
    expectOut(t, p, `Uploading ${perUpload + 1} document(s)`)
    t.check(!refused.length && dupes === perUpload + 1,
      `${dupes} of ${perUpload + 1} uploaded; refused by the app: ${refused.join(' | ')} (the CLI sends all files in one request; the app takes at most ${perUpload})`)
    expectOut(t, p, 'Every document of this run was already executed')
  }, {
    steps: [`Copy ${PDF_A} ${perUpload + 1} times into eleven\\`, 'Run `mantis -r -d eleven -in "<run name>" --new`'],
    expected: `"Uploading ${perUpload + 1} document(s)"; all ${perUpload + 1} are accepted as "(already in this run)" with none refused (✗); no execution starts: "Every document of this run was already executed".`,
  })

  // ================================================================== 8. sign-out
  suite.startSection('Sign-out', 'mantis -logout revokes the device grant in the app and deletes the local sign-in; the account shows no connected device; the next command asks to sign in again, and a copy of the old sign-in no longer works.')
  const savedSignIn = readCredentials(HOME_A).text
  await suite.step(null, '`mantis -logout` ends the session in the app and deletes the local sign-in', async (t) => {
    const p = await mantis(t, ['-logout'])
    t.actual(`exit ${p.code}; "${line(p, 'Signed out of Mantis')}"; "didn't confirm" in the output: ${p.out.includes("didn't confirm") ? 'yes' : 'no'}`)
    expectExit(t, p, 0)
    expectOut(t, p, '✓ Signed out of Mantis')
    expectNoOut(t, p, "didn't confirm", 'the app did not confirm the revocation')
    const c = readCredentials(HOME_A)
    t.capture('json', 'credentials.json after -logout (token values masked)', c.shape)
    t.actual(`credentials.json keys after -logout: ${Object.keys(c.data).join(', ') || '(none)'}`)
    t.check(!c.data[TOKEN_KEY], 'the Mantis tokens are still saved')
  }, {
    steps: ['Run `mantis -logout` as account A', 'Read MANTIS_HOME/credentials.json'],
    expected: `Exit code 0 with "✓ Signed out of Mantis" (the app confirms the revocation); ${TOKEN_KEY} is no longer in credentials.json.`,
  })
  await suite.step(webA.page, 'Account → Connected devices shows no device', async (t) => {
    const devices = await webA.get('/api/me/devices')
    t.capture('json', 'GET /api/me/devices', devices)
    t.actual(`GET /api/me/devices: ${devices.length} device(s)`)
    t.check(Array.isArray(devices) && devices.length === 0, `${devices.length} device(s) still connected`)
    await openDevices(webA)
    t.actual(`Connected devices tab shows "No connected devices yet": ${await webA.page.getByText('No connected devices yet').count() === 1 ? 'yes' : 'no'}`)
    t.check(await webA.page.getByText('No connected devices yet').count() === 1, 'the tab does not say "No connected devices yet"')
  }, {
    steps: ['GET /api/me/devices as account A', 'Open Account menu → Account → Connected devices'],
    expected: 'The API returns no devices and the tab says "No connected devices yet".',
  })
  await suite.step(null, '`mantis -runs` after sign-out asks to run mantis -auth', async (t) => {
    const p = await mantis(t, ['-runs'])
    t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"`)
    expectExit(t, p, 1)
    expectOut(t, p, `Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first.`)
  }, {
    steps: ['Run `mantis -runs`'],
    expected: `Exit code 1 with "Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first."`,
  })
  await suite.step(null, '`mantis -logout` again: not signed in (exit 0)', async (t) => {
    const p = await mantis(t, ['-logout'])
    t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, `Not signed in to Mantis at ${API_BASE}.`)
  }, {
    steps: ['Run `mantis -logout` again'],
    expected: `Exit code 0 with "Not signed in to Mantis at ${API_BASE}."`,
  })
  await suite.step(null, 'A copy of the old sign-in, put back in MANTIS_HOME, is refused by the app (grant revoked)', async (t) => {
    t.check(savedSignIn.includes(TOKEN_KEY), 'no saved sign-in to restore')
    fs.writeFileSync(path.join(HOME_A, 'credentials.json'), savedSignIn)
    try {
      const p = await mantis(t, ['-runs'])
      t.actual(`exit ${p.code}; "${line(p, 'Not signed in to Mantis')}"; run listed: ${RUN_NAME && p.out.includes(RUN_NAME) ? 'yes' : 'no'}`)
      t.actual(`refused tokens still in credentials.json: ${mantisTokens(HOME_A) ? 'yes' : 'no'}`)
      expectExit(t, p, 1)
      expectOut(t, p, `Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first.`)
      expectNoOut(t, p, RUN_NAME, 'the revoked tokens still read the runs')
      t.check(!mantisTokens(HOME_A), 'the refused tokens were not deleted from MANTIS_HOME')
    } finally {
      const c = readCredentials(HOME_A)
      if (c.data[TOKEN_KEY]) { delete c.data[TOKEN_KEY]; fs.writeFileSync(c.file, JSON.stringify(c.data, null, 2)) }
    }
  }, {
    steps: ['Write back the credentials.json saved before -logout (revoked tokens)', 'Run `mantis -runs`', 'Read MANTIS_HOME/credentials.json', 'Clean-up: remove the Mantis tokens if still there'],
    expected: `Exit code 1 with "Not signed in to Mantis at ${API_BASE}. Run \`mantis -auth\` first."; the run is not listed; the refused tokens are deleted from MANTIS_HOME.`,
  })

  // ================================================================== 9. isolation
  suite.startSection('Isolation between accounts', `A second account (${ACCOUNT_B.email}) signed in with -auth in its own MANTIS_HOME sees none of the first account's runs and cannot add documents to them.`)
  await deviceSignIn(webB, HOME_B, 'Account B')
  await suite.step(null, "`mantis -runs` as account B: no runs (account A's run is not listed)", async (t) => {
    const p = await mantis(t, ['-runs'], { home: HOME_B })
    t.actual(`exit ${p.code}; "${line(p, 'No runs in')}"; "notices" in the output: ${p.out.includes('notices') ? 'yes' : 'no'}`)
    expectExit(t, p, 0)
    expectOut(t, p, `No runs in ${ACCOUNT_B.email}'s account yet.`)
    expectNoOut(t, p, 'notices', "account A's run is listed")
  }, {
    steps: ['Run `mantis -runs` with account B\'s MANTIS_HOME'],
    expected: `Exit code 0 with "No runs in ${ACCOUNT_B.email}'s account yet."; account A's run (notices …) is not listed.`,
  })
  await suite.step(null, '`mantis -tel 1` as account B: no runs', async (t) => {
    const p = await mantis(t, ['-tel', '1'], { home: HOME_B })
    t.actual(`exit ${p.code}; "${line(p, 'No runs in')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, `No runs in ${ACCOUNT_B.email}'s account yet.`)
  }, {
    steps: ['Run `mantis -tel 1` with account B\'s MANTIS_HOME'],
    expected: `Exit code 0 with "No runs in ${ACCOUNT_B.email}'s account yet."`,
  })
  await suite.step(null, "Account B cannot add documents to account A's run, by name or by id", async (t) => {
    for (const ref of [RUN_NAME, RUN_ID]) {
      const p = await mantis(t, ['-r', '-d', NEW_DOC, '-in', ref], { home: HOME_B })
      t.actual(`-in ${ref === RUN_ID ? 'run id' : 'run name'}: exit ${p.code}; "${line(p, 'No run of yours matches')}"; uploaded: ${p.out.includes('Uploading') ? 'yes' : 'no'}`)
      expectExit(t, p, 1)
      expectOut(t, p, `No run of yours matches '${ref}'`)
      expectNoOut(t, p, 'Uploading', 'documents were uploaded')
    }
    const runsB = (await webB.get('/api/runs')).length
    t.actual(`App: account B has ${runsB} run(s)`)
    t.check(runsB === 0, 'account B has runs')
    const docsA = (await webA.get(`/api/runs/${RUN_ID}`)).documents.length
    t.actual(`App: account A's run has ${docsA} document(s)`)
    t.check(docsA === 3, "account A's run changed")
  }, {
    steps: [`As account B run \`mantis -r -d ${NEW_DOC} -in "<account A's run name>"\``, 'Repeat with -in <account A\'s run id>', 'GET /api/runs as account B and GET /api/runs/<id> as account A'],
    expected: 'Both commands exit 1 with "No run of yours matches \'<ref>\'" and upload nothing; account B has 0 runs; account A\'s run still has 3 documents.',
  })
  await suite.step(webB.page, 'Web app as account B: no runs', async (t) => {
    await webB.page.goto(WEB)
    await webB.page.locator('header.titlebar').waitFor()
    await settle(webB.page)
    const options = await webB.page.locator('select[data-action=pick-run] option').allInnerTexts()
    t.capture('text', 'Run bar options', options.join('\n'))
    t.actual(`Run bar options: ${options.length ? options.map((o) => o.trim()).join(' | ') : '(none)'}`)
    t.check(!options.some((o) => o.includes('notices')), "account A's run is in account B's run bar")
  }, {
    steps: ['Open the web app as account B', 'Read the run bar options'],
    expected: "No option of the run bar is account A's run (notices …).",
  })

  // ================================================================== 10. standalone -simple
  suite.startSection('Standalone -simple', 'mantis -simple runs on this machine with Copilot through a GitHub sign-in, without the app: MANTIS_URL points to a closed port (127.0.0.1:9) to show the app is never contacted. Done in account B\'s MANTIS_HOME (still signed in to Mantis) to show -simple -logout deletes only the GitHub credential.')
  await suite.step(null, '`mantis -simple -r -d <pdf> -gr <csv>` without a GitHub sign-in → asks for mantis -simple -auth (app unreachable, never contacted)', async (t) => {
    const p = await mantis(t, ['-simple', '-r', '-d', NEW_DOC, '-gr', GOLDEN], { home: HOME_B, url: UNREACHABLE })
    t.actual(`exit ${p.code}; "${line(p, 'mantis -simple -auth')}"; app address used: ${/not reachable|Lost contact|127\.0\.0\.1/.test(p.out) ? 'yes' : 'no'}`)
    expectExit(t, p, 1)
    expectOut(t, p, '`-simple` uses Copilot through your GitHub account. Run `mantis -simple -auth` first.')
    expectNoOut(t, p, /not reachable|Lost contact|127\.0\.0\.1/, 'the app address was used')
  }, {
    steps: [`As account B (no GitHub credential) run \`mantis -simple -r -d ${NEW_DOC} -gr "golden records.csv"\` with MANTIS_URL set to ${UNREACHABLE}`],
    expected: 'Exit code 1 with "`-simple` uses Copilot through your GitHub account. Run `mantis -simple -auth` first."; nothing mentions the app address (not reachable, Lost contact, 127.0.0.1).',
  })
  await suite.step(null, '`mantis -simple -r -d <pdf>` without -gr → needs the golden records file (exit 2)', async (t) => {
    const p = await mantis(t, ['-simple', '-r', '-d', NEW_DOC], { home: HOME_B, url: UNREACHABLE })
    t.actual(`exit ${p.code}; "${line(p, 'needs the golden records file')}"`)
    expectExit(t, p, 2)
    expectOut(t, p, '-simple runs without the app, so it needs the golden records file: -gr <file.csv>')
  }, {
    steps: [`Run \`mantis -simple -r -d ${NEW_DOC}\` (no -gr) with MANTIS_URL set to ${UNREACHABLE}`],
    expected: 'Exit code 2 with "-simple runs without the app, so it needs the golden records file: -gr <file.csv>".',
  })
  let seeded = false
  await suite.step(null, 'GitHub credential for -simple seeded from the user variable COPILOT_GITHUB_TOKEN (credentials.save_github, file store)', async (t) => {
    let token = process.env.COPILOT_GITHUB_TOKEN
    if (!token) {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetEnvironmentVariable('COPILOT_GITHUB_TOKEN','User')"],
        { encoding: 'utf8', windowsHide: true })
      token = (r.stdout ?? '').trim()
    }
    if (!token) { t.actual('COPILOT_GITHUB_TOKEN not found in the process or user environment: nothing seeded'); t.warn(false, 'COPILOT_GITHUB_TOKEN is not set (process or user environment): the Copilot run of -simple is not tested'); return }
    const r = spawnSync(PY, ['-c', "import os; from app.mantis_cli import credentials; credentials.save_github(os.environ.pop('MANTIS_SEED_TOKEN'), None)"],
      { cwd: WORK, env: { ...cliEnv(HOME_B, UNREACHABLE), MANTIS_SEED_TOKEN: token }, encoding: 'utf8', windowsHide: true })
    t.actual(`credentials.save_github exit ${r.status}`)
    t.check(r.status === 0, `seeding failed: ${(r.stderr ?? '').split('\n').slice(-3).join(' ')}`)
    const c = readCredentials(HOME_B)
    t.capture('json', 'credentials.json of account B (token values masked)', c.shape)
    t.actual(`credentials.json keys: ${Object.keys(c.data).join(', ')}; saved GitHub token matches: ${JSON.parse(c.data.github ?? '{}').token === token ? 'yes' : 'no'}`)
    t.check(JSON.parse(c.data.github ?? '{}').token === token, 'the GitHub token was not saved')
    t.check(!!c.data[TOKEN_KEY], "account B's Mantis sign-in is missing")
    seeded = true
  }, {
    steps: ['Read COPILOT_GITHUB_TOKEN from the process environment, else from the Windows user environment', 'Save it with credentials.save_github in account B\'s MANTIS_HOME (file store)', 'Read MANTIS_HOME/credentials.json'],
    expected: `Seeding exits 0; credentials.json holds the GitHub token under "github" next to account B's ${TOKEN_KEY} sign-in. Without the variable the step is a warning and the Copilot run is skipped.`,
  })
  await suite.step(null, '`mantis -simple -r -d <pdf> -gr <csv> -o out-simple --no-check` runs with Copilot on this machine (app unreachable)', async (t) => {
    if (!seeded) { t.actual('not run: no GitHub credential was seeded'); t.warn(false, 'skipped: no GitHub credential for -simple (see the previous step)'); return }
    const p = await mantis(t, ['-simple', '-r', '-d', path.join('notices', PDF_A), '-gr', GOLDEN, '-o', 'out-simple', '--no-check'],
      { home: HOME_B, url: UNREACHABLE, timeout: 15 * 60_000 })
    t.actual(`exit ${p.code}; "${line(p, /Settings \(command line\)/)}"; "${line(p, 'Copilot ready')}"`)
    t.actual(`"${line(p, /Run \S+ · 1 document/)}"; "${line(p, /Run \S+ finished/)}"; app contacted: ${/not reachable|Lost contact/.test(p.out) ? 'yes' : 'no'}`)
    expectOut(t, p, /Settings \(command line\): pipeline copilot · Copilot double-check off · policy case/)
    expectOut(t, p, /Copilot ready \(.+\) · running locally, nothing is sent to the app/)
    expectOut(t, p, /Run \S+ · 1 document\(s\) · golden \d+ rows/)
    expectOut(t, p, /→ 01_energetica\S*: \w+/)
    expectOut(t, p, /Run \S+ finished · \d+ output file\(s\) in .*out-simple/)
    expectNoOut(t, p, /not reachable|Lost contact/, 'the app was contacted')
    expectExit(t, p, 0)
    checkOutputs(t, path.join(WORK, 'out-simple'), [PDF_A])
  }, {
    steps: [`As account B run \`mantis -simple -r -d notices\\${PDF_A} -gr "golden records.csv" -o out-simple --no-check\` with MANTIS_URL set to ${UNREACHABLE}`, 'Wait for the run (up to 15 min)', 'Check the files and run_manifest.json in out-simple'],
    expected: `Exit code 0; "Settings (command line): pipeline copilot · Copilot double-check off · policy case…"; "Copilot ready … running locally, nothing is sent to the app"; a run of 1 document finishes with its outputs in out-simple (manifest listing ${PDF_A}); the app is never contacted.`,
  })
  await suite.step(null, '`mantis -simple -logout` deletes only the GitHub credential (the Mantis sign-in stays and works)', async (t) => {
    const p = await mantis(t, ['-simple', '-logout'], { home: HOME_B, url: UNREACHABLE })
    t.actual(`-simple -logout: exit ${p.code}; "${line(p, /GitHub/)}"`)
    expectExit(t, p, 0)
    if (seeded) expectOut(t, p, 'GitHub token for `-simple` deleted from this machine.')
    else expectOut(t, p, 'Not signed in to GitHub for `-simple`.')
    const c = readCredentials(HOME_B)
    t.capture('json', 'credentials.json of account B after -simple -logout (token values masked)', c.shape)
    t.actual(`credentials.json keys after: ${Object.keys(c.data).join(', ') || '(none)'}`)
    t.check(!c.data.github, 'the GitHub credential is still saved')
    t.check(!!c.data[TOKEN_KEY], 'the Mantis sign-in was deleted too')
    const runs = await mantis(t, ['-runs'], { home: HOME_B })
    t.actual(`-runs: exit ${runs.code}; "${line(runs, 'No runs in')}"`)
    expectExit(t, runs, 0)
    expectOut(t, runs, `No runs in ${ACCOUNT_B.email}'s account yet.`)
  }, {
    steps: [`Run \`mantis -simple -logout\` as account B (MANTIS_URL ${UNREACHABLE})`, 'Read MANTIS_HOME/credentials.json', 'Run `mantis -runs` as account B (app reachable)'],
    expected: `-simple -logout exits 0 with "GitHub token for \`-simple\` deleted from this machine." (or "Not signed in to GitHub for \`-simple\`." if nothing was seeded); credentials.json keeps ${TOKEN_KEY} and has no "github"; -runs exits 0 with "No runs in ${ACCOUNT_B.email}'s account yet."`,
  })
  await suite.step(null, '`mantis -simple -logout` again: not signed in to GitHub (exit 0)', async (t) => {
    const p = await mantis(t, ['-simple', '-logout'], { home: HOME_B, url: UNREACHABLE })
    t.actual(`exit ${p.code}; "${line(p, 'Not signed in to GitHub')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, 'Not signed in to GitHub for `-simple`.')
  }, {
    steps: ['Run `mantis -simple -logout` again'],
    expected: 'Exit code 0 with "Not signed in to GitHub for `-simple`."',
  })
  await suite.step(null, 'Clean-up: `mantis -logout` for account B', async (t) => {
    const p = await mantis(t, ['-logout'], { home: HOME_B })
    t.actual(`exit ${p.code}; "${line(p, 'Signed out of Mantis')}"`)
    expectExit(t, p, 0)
    expectOut(t, p, '✓ Signed out of Mantis')
    const devicesB = (await webB.get('/api/me/devices')).length
    t.actual(`GET /api/me/devices as account B: ${devicesB} device(s)`)
    t.check(devicesB === 0, 'account B still has a connected device')
  }, {
    steps: ['Run `mantis -logout` as account B', 'GET /api/me/devices as account B'],
    expected: 'Exit code 0 with "✓ Signed out of Mantis"; account B has no connected device.',
  })
} finally {
  suite.finish()
  await browser.close()
}
const all = suite.data.sections.flatMap((s) => s.steps)
const count = (s) => all.filter((x) => x.status === s).length
console.log(`\n5-cli: ${count('pass')} pass · ${count('warn')} warn · ${count('fail')} fail (work files: ${path.relative(ROOT, BASE_DIR)})`)
