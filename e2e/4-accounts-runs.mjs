// Accounts and runs/executions, end to end in the web UI (planning/12 accounts, planning/13 runs and executions).
// Usage: $env:BASE_URL='http://localhost:5399'; $env:API_URL='http://localhost:5391'; node 4-accounts-runs.mjs
// Needs a Development stack with the "Clean" data profile (e2e/stack.ps1): password-reset emails go to e2e/.stack/backend.log.
// Executions come from the welcome-tour demo (POST /api/demo/run: no model calls); the only real execution is a
// 1-document one started and cancelled at once to check that archiving is refused while it is in progress.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ROOT, REPO, RESULTS, SHOTS, Suite, sleep, waitFor, click, englishNoTour } from './lib.mjs'

const BASE = process.env.BASE_URL
const API = process.env.API_URL ?? 'http://localhost:5391'
if (!BASE) throw new Error('Set BASE_URL to the frontend URL')
const SUITE_ID = '4-accounts-runs'
fs.rmSync(path.join(RESULTS, `${SUITE_ID}.json`), { force: true })
if (fs.existsSync(SHOTS)) for (const f of fs.readdirSync(SHOTS)) if (f.startsWith(`${SUITE_ID}-`) && f.endsWith('.jpg')) fs.rmSync(path.join(SHOTS, f))
const suite = new Suite(SUITE_ID, 'Accounts and runs (Development · no data)', { area: 'Application' })

const BACKEND_LOG = path.join(ROOT, '.stack', 'backend.log')
const DOCS = path.join(REPO, 'documents')
const GOLDEN_CSV = path.join(REPO, 'golden_records', 'golden records.csv')
const PDF = {
  one: '01_energetica_vale_tiete_dividendo.pdf',
  two: '02_banco_meridional_jcp.pdf',
  three: '03_siderurgica_paranaense_proventos.pdf',
  four: '04_rede_varejo_jcp_sem_data.pdf',
  five: '05_aurora_saneamento_dividendo_datas.pdf',
}
const GAMA = 'demo_03_gama_varejo_dividendo_datas.pdf'

const stamp = Date.now()
// Passwords are never printed: notes and errors only say which one was used.
const A = { name: 'Accounts Tester A', email: `e2e-acct-a-${stamp}@mantis.test`, password: 'green lanterns over the quiet harbor' }
const B = { name: 'Accounts Tester B', email: `e2e-acct-b-${stamp}@mantis.test`, password: 'seven copper kettles on a windy hill' }
const PW_RESET = 'a brand new sentence after the reset'
const PW_CHANGED = 'changed again inside the account window'
const nameA = `Run A ${stamp}`
const nameARenamed = `Run A renamed ${stamp}`
const nameB = `Run B ${stamp}`

const browser = await chromium.launch({ channel: 'msedge', headless: process.env.HEADLESS !== '0' })
async function newContext() {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 940 }, locale: 'en-US' })
  await englishNoTour(ctx)
  return ctx
}

const url = (p) => new URL(p, BASE).toString()
/** Any API call through a browser context (its session cookie); never throws on HTTP errors. */
async function call(ctx, method, p, { data, multipart } = {}) {
  const r = await ctx.request.fetch(url(p), { method, headers: { 'X-CAE-Client': 'web' }, data, multipart, failOnStatusCode: false })
  const text = await r.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { status: r.status(), body }
}
const getJson = async (ctx, p) => {
  const r = await call(ctx, 'GET', p)
  if (r.status !== 200) throw new Error(`GET ${p} → ${r.status} ${JSON.stringify(r.body)}`)
  return r.body
}
/** Sign-in/up/recovery share a per-IP limit (20/min) with the other suites on this stack: wait and retry when hit. */
async function authCall(ctx, p, data) {
  for (let i = 0; i < 4; i++) {
    const r = await call(ctx, 'POST', p, { data })
    if (r.status === 429 && r.body?.code === 'rate_limited') { console.log('  (auth rate limit: waiting 61 s)'); await sleep(61_000); continue }
    return r
  }
  throw new Error(`${p}: rate limited 4 times`)
}
const apiLogin = (ctx, account, password = account.password) => authCall(ctx, '/api/auth/login', { email: account.email, password })

function wireDialogs(page) {
  const state = { answer: null, seen: [] }
  page.on('dialog', async (d) => {
    state.seen.push({ type: d.type(), message: d.message() })
    if (d.type() === 'prompt') await d.accept(state.answer ?? d.defaultValue())
    else await d.accept()
  })
  return state
}

const auth = (page) => page.locator('[data-testid="auth-screen"]')
const authTitle = async (page) => (await auth(page).locator('h2').innerText()).trim()
const authLink = (page, label) => auth(page).locator('.auth-links button', { hasText: label })
const authAlert = async (page) => {
  const a = auth(page).locator('[role=alert]')
  return (await a.count()) ? (await a.innerText()).trim() : ''
}
const authNote = async (page) => {
  const a = auth(page).locator('.auth-note')
  return (await a.count()) ? (await a.innerText()).trim() : ''
}
/** Submits the sign-in page form; retries after a minute when the per-IP limit answered. Returns the error shown. */
async function submitAuth(page) {
  const btn = auth(page).locator('button[type=submit]')
  for (let i = 0; i < 4; i++) {
    await click(btn)
    await sleep(300)
    await waitFor(async () => (await page.locator('header.titlebar').count()) > 0 || (await btn.count()) === 0 || !(await btn.isDisabled()),
      { timeout: 30_000, interval: 250, what: 'the form to answer' })
    const err = (await auth(page).count()) ? await authAlert(page) : ''
    if (/Wait a minute/.test(err)) { console.log('  (auth rate limit: waiting 61 s)'); await sleep(61_000); continue }
    return err
  }
  return 'rate limited 4 times'
}
async function fillSignUp(page, { name, email, password, confirm = password }) {
  const box = auth(page)
  await box.locator('input[autocomplete="name"]').fill(name)
  await box.locator('input[type="email"]').fill(email)
  await box.locator('input[autocomplete="new-password"]').nth(0).fill(password)
  await box.locator('input[autocomplete="new-password"]').nth(1).fill(confirm)
}
async function fillSignIn(page, email, password) {
  const box = auth(page)
  await box.locator('input[type="email"]').fill(email)
  await box.locator('input[autocomplete="current-password"]').fill(password)
}
const ready = async (page) => { await page.locator('header.titlebar').waitFor({ timeout: 30_000 }); await sleep(1200) }
const openAccountMenu = async (page) => { await click(page.locator('[data-testid="account-menu"]')); await page.locator('.account-dropdown').waitFor() }
async function signOutUi(page) {
  await openAccountMenu(page)
  await click(page.locator('[data-testid="sign-out"]'))
  await auth(page).waitFor({ timeout: 15_000 })
}
async function openAccount(page, tab = 'profile') {
  if (!(await page.locator('.modal [data-testid="account-tab-profile"]').count())) {
    await openAccountMenu(page)
    await click(page.locator('.account-dropdown button[role=menuitem]', { hasText: 'Your account' }))
    await page.locator('[data-testid="account-tab-profile"]').waitFor()
  }
  await click(page.locator(`[data-testid="account-tab-${tab}"]`))
  await sleep(500)
}
const closeModal = async (page) => {
  const btn = page.locator('.modal .modal-header [data-action="close"]').last()
  if (await btn.count()) { await click(btn); await sleep(400) }
}

const docsPanel = (page) => page.locator('[data-tour="documents"]')
const docItems = (page) => docsPanel(page).locator('li.file-item')
const docStates = (page) => docItems(page).evaluateAll((ns) => ns.map((n) => `${n.dataset.document}=${n.dataset.state}`).sort())
const runSelect = (page) => page.locator('select[data-action="pick-run"]')
const runOptions = (page) => runSelect(page).locator('option').evaluateAll((os) => os.map((o) => ({ value: o.value, text: o.textContent ?? '' })))
const currentRun = (page) => page.evaluate(() => localStorage.getItem('cae.currentRun'))
const execSelect = (page) => page.locator('select[data-action="pick-execution"]')
const execTitle = async (page) => {
  const h = page.locator('.run-header h2')
  return (await h.count()) ? (await h.innerText()).replace(/\s+/g, ' ').trim() : ''
}
const pillText = async (page) => (await page.locator('[data-testid="execution-pill"]').innerText()).replace(/\s+/g, ' ').trim()
async function pickRun(page, id, expectDocs) {
  await runSelect(page).selectOption(id)
  await waitFor(async () => (await currentRun(page)) === id, { timeout: 10_000, what: `run ${id} selected` })
  if (expectDocs) await waitFor(async () => JSON.stringify((await docStates(page)).map((s) => s.split('=')[0])) === JSON.stringify([...expectDocs].sort()),
    { timeout: 15_000, what: `documents ${expectDocs.join(', ')}` })
  await sleep(600)
}
const runByName = async (ctx, name, archived = false) => (await getJson(ctx, `/api/runs${archived ? '?archived=true' : ''}`)).find((r) => r.name === name)

/** Reads the password-reset link of `email` written by the backend's Development email sender after `offset`. */
async function resetLinkFromLog(email, offset) {
  const enc = encodeURIComponent(email).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\?reset=1&email=${enc}&token=([^\\s"<>]+)`, 'g')
  return waitFor(() => {
    const buf = fs.readFileSync(BACKEND_LOG)
    const text = buf.subarray(Math.min(offset, buf.length)).toString('utf8')
    const all = [...text.matchAll(re)]
    return all.length ? `/?reset=1&email=${encodeURIComponent(email)}&token=${all.at(-1)[1]}` : null
  }, { timeout: 45_000, interval: 1000, what: `the reset email of ${email} in e2e/.stack/backend.log` })
}

// shared state between sections
const ids = {}
let pwA = A.password

// ------------------------------------------------------------------ 1. sign-up and sign-in
const ctxA = await newContext()
const pageA = await ctxA.newPage()
pageA.setDefaultTimeout(20_000)
const dialogsA = wireDialogs(pageA)

suite.startSection('Sign-up and sign-in',
  'Signed out, every screen is the sign-in page. Creating an account checks the password (length, common, containing the email) and the email (taken); a new account in the "no data" profile starts with no runs, no golden records and no samples. Sign out and sign in again (wrong password refused).')
await suite.step(pageA, 'Signed out: the sign-in page is shown', async (t) => {
  await pageA.goto(BASE)
  await auth(pageA).waitFor({ timeout: 30_000 })
  t.actual(`Page title: "${await authTitle(pageA)}"; workspace title bar: ${await pageA.locator('header.titlebar').count() ? 'shown' : 'not shown'}`)
  t.check(await authTitle(pageA) === 'Sign in to Mantis', `title: ${await authTitle(pageA)}`)
  t.check(await pageA.locator('header.titlebar').count() === 0, 'the workspace is rendered while signed out')
  t.actual(`Links: "Forgot password?" ×${await authLink(pageA, 'Forgot password?').count()}, "Create account" ×${await authLink(pageA, 'Create account').count()}`)
  t.check(await authLink(pageA, 'Forgot password?').count() === 1, 'no "Forgot password?" link')
  t.check(await authLink(pageA, 'Create account').count() === 1, 'no "Create account" link')
  const me = await getJson(ctxA, '/api/auth/me')
  t.actual(`GET /api/auth/me → authenticated=${me.authenticated}`)
  t.check(me.authenticated === false, `/api/auth/me: ${JSON.stringify(me)}`)
}, {
  steps: ['Open the app signed out', 'Read the sign-in page title and links', 'GET /api/auth/me'],
  expected: 'The sign-in page "Sign in to Mantis" is shown (no workspace title bar) with the "Forgot password?" and "Create account" links; /api/auth/me answers authenticated=false.',
})
await suite.step(pageA, 'Sign-up: a password shorter than 12 characters is refused', async (t) => {
  await click(authLink(pageA, 'Create account'))
  await sleep(300)
  t.check(await authTitle(pageA) === 'Create your Mantis account', `title: ${await authTitle(pageA)}`)
  await fillSignUp(pageA, { ...A, password: 'short pass' })
  const err = await submitAuth(pageA)
  t.actual(`Sign-up page title: "${await authTitle(pageA)}"; error shown: "${err}"`)
  t.check(err.includes('The password needs at least 12 characters.'), `message: "${err}"`)
  t.check(await pageA.locator('header.titlebar').count() === 0, 'signed in anyway')
  t.actual('Still on the sign-up page (no workspace)')
  t.note(`message: ${err}`)
}, {
  steps: ['Click "Create account" on the sign-in page', 'Fill name, email and a 10-character password (confirmed)', 'Submit the form'],
  expected: 'The page "Create your Mantis account" refuses the sign-up with "The password needs at least 12 characters."; no workspace opens.',
})
await suite.step(pageA, 'Sign-up: a common password is refused', async (t) => {
  await fillSignUp(pageA, { ...A, password: 'password1234' })
  const err = await submitAuth(pageA)
  t.actual(`Error shown: "${err}"`)
  t.check(/too common or too easy to guess/.test(err), `message: "${err}"`)
  t.note(`message: ${err}`)
}, {
  steps: ['Fill the sign-up form with the common password "password1234"', 'Submit the form'],
  expected: 'The sign-up is refused with a message saying the password is too common or too easy to guess.',
})
await suite.step(pageA, 'Sign-up: a password containing the email is refused', async (t) => {
  await fillSignUp(pageA, { ...A, password: `my ${A.email.split('@')[0]} secret` })
  const err = await submitAuth(pageA)
  t.actual(`Error shown: "${err}"`)
  t.check(err.includes("Don't use your email address in the password."), `message: "${err}"`)
  t.note(`message: ${err}`)
}, {
  steps: ['Fill the sign-up form with a password containing the local part of the email', 'Submit the form'],
  expected: 'The sign-up is refused with "Don\'t use your email address in the password."',
})
await suite.step(pageA, 'Sign-up succeeds: the workspace opens empty (no runs, no golden records, no "Example notices")', async (t) => {
  await fillSignUp(pageA, A)
  const err = await submitAuth(pageA)
  t.actual(`Sign-up error: ${err ? `"${err}"` : 'none'}`)
  t.check(!err, `sign-up error: ${err}`)
  await ready(pageA)
  await docsPanel(pageA).locator('[data-testid="no-run"]').waitFor()
  t.check(await docsPanel(pageA).locator('[data-action="new-run-empty"]').count() === 1, 'no "New run" button in the empty Documents card')
  const opts = await runOptions(pageA)
  t.actual(`Run bar options: ${opts.map((o) => `"${o.text}"`).join(', ')}`)
  t.check(opts.length === 1 && /No runs yet/.test(opts[0].text), `run bar options: ${JSON.stringify(opts)}`)
  t.check(!opts.some((o) => /Example notices/.test(o.text)), 'an "Example notices" run exists in the Clean profile')
  const golden = await pageA.locator('[data-tour="golden"]').innerText()
  t.actual(`Golden library: ${golden.includes('No golden records yet') ? '"No golden records yet"' : 'not empty'}`)
  t.check(golden.includes('No golden records yet'), 'the golden library is not empty')
  t.check((await pageA.locator('[data-testid="account-menu"]').innerText()).includes(A.name), 'account menu does not show the name')
  const me = await getJson(ctxA, '/api/auth/me')
  t.actual(`GET /api/auth/me → authenticated=${me.authenticated}, email ${me.account?.email}, GitHub linked=${me.github?.linked}`)
  t.check(me.authenticated && me.account.email === A.email, `/api/auth/me: ${JSON.stringify(me.account)}`)
  t.check(!me.github.linked, 'GitHub linked on a new account')
  t.check((await getJson(ctxA, '/api/runs')).length === 0 && (await getJson(ctxA, '/api/golden-sets')).length === 0, 'the new account has runs or golden sets')
  t.note(`account ${A.email} created; runs 0, golden sets 0`)
}, {
  steps: ['Fill the sign-up form with a valid name, email and password', 'Submit the form', 'Read the Documents card, run bar, golden library and account menu', 'GET /api/auth/me, /api/runs and /api/golden-sets'],
  expected: 'The workspace opens with the empty Documents card (with a "New run" button), the run bar shows only "No runs yet" (no "Example notices"), the golden library says "No golden records yet" and the account menu shows the name; the API reports the new account signed in, GitHub not linked, 0 runs and 0 golden sets.',
})
await suite.step(pageA, 'Sign out from the account menu: back to the sign-in page', async (t) => {
  await openAccountMenu(pageA)
  const who = await pageA.locator('.account-dropdown .who').innerText()
  t.actual(`Account menu shows: "${who.replace(/\s+/g, ' ').trim()}"`)
  t.check(who.includes(A.email), 'the account menu does not show the email')
  await click(pageA.locator('[data-testid="sign-out"]'))
  await auth(pageA).waitFor({ timeout: 15_000 })
  t.actual(`Page title after sign-out: "${await authTitle(pageA)}"`)
  t.check(await authTitle(pageA) === 'Sign in to Mantis', `title: ${await authTitle(pageA)}`)
  t.check((await getJson(ctxA, '/api/auth/me')).authenticated === false, 'still signed in on the server')
  t.check((await call(ctxA, 'GET', '/api/runs')).status === 401, 'GET /api/runs is not 401 after signing out')
  t.actual('GET /api/auth/me → authenticated=false; GET /api/runs → 401')
}, {
  steps: ['Open the account menu', 'Click "Sign out"', 'GET /api/auth/me and /api/runs'],
  expected: 'The account menu shows the email; after signing out the "Sign in to Mantis" page is shown, /api/auth/me answers authenticated=false and GET /api/runs answers 401.',
})
await suite.step(pageA, 'Sign-up with an email that already has an account is refused', async (t) => {
  await click(authLink(pageA, 'Create account'))
  await sleep(300)
  await fillSignUp(pageA, { ...A, name: 'Someone else', password: 'another long and unusual phrase' })
  const err = await submitAuth(pageA)
  t.actual(`Error shown: "${err}"`)
  t.check(err.includes('An account with this email already exists'), `message: "${err}"`)
  t.note(`message: ${err}`)
}, {
  steps: ['Click "Create account"', 'Fill the form with the email of account A, another name and a valid password', 'Submit the form'],
  expected: 'The sign-up is refused with "An account with this email already exists".',
})
await suite.step(pageA, 'Sign in with a wrong password: refused', async (t) => {
  await click(authLink(pageA, 'Sign in'))
  await sleep(300)
  await fillSignIn(pageA, A.email, 'not the right password at all')
  const err = await submitAuth(pageA)
  t.actual(`Error shown: "${err}"`)
  t.check(err.includes('Email or password is incorrect.'), `message: "${err}"`)
  t.check(await pageA.locator('header.titlebar').count() === 0, 'signed in with a wrong password')
  t.actual('Still on the sign-in page (no workspace)')
  t.note(`message: ${err}`)
}, {
  steps: ['Click "Sign in" on the sign-up page', 'Fill the email of account A and a wrong password', 'Submit the form'],
  expected: 'The sign-in is refused with "Email or password is incorrect."; no workspace opens.',
})
await suite.step(pageA, 'Sign in with the right password: the workspace opens', async (t) => {
  await fillSignIn(pageA, A.email, pwA)
  const err = await submitAuth(pageA)
  t.actual(`Sign-in error: ${err ? `"${err}"` : 'none'}`)
  t.check(!err, `sign-in error: ${err}`)
  await ready(pageA)
  t.check(await docsPanel(pageA).locator('[data-testid="no-run"]').count() === 1, 'the empty Documents card is not shown')
  t.actual('Workspace opened with the empty Documents card')
}, {
  steps: ['Fill the email and the right password of account A', 'Submit the form'],
  expected: 'The sign-in succeeds without an error and the workspace opens with the empty Documents card.',
})

// ------------------------------------------------------------------ 2. password recovery
suite.startSection('Password recovery',
  '"Forgot password?" sends a one-time link (in Development it is written to the backend log instead of an email). The link opens the reset page; the new password works and the old one no longer does.')
let resetPath
await suite.step(pageA, 'Forgot password: request the link (same answer for any email)', async (t) => {
  await signOutUi(pageA)
  await click(authLink(pageA, 'Forgot password?'))
  await sleep(300)
  t.actual(`Page title: "${await authTitle(pageA)}"`)
  t.check(await authTitle(pageA) === 'Reset your password', `title: ${await authTitle(pageA)}`)
  const offset = fs.existsSync(BACKEND_LOG) ? fs.statSync(BACKEND_LOG).size : 0
  await auth(pageA).locator('input[type="email"]').fill(A.email)
  const err = await submitAuth(pageA)
  t.check(!err, `error: ${err}`)
  const note = await authNote(pageA)
  t.actual(`Notice shown: "${note}"`)
  t.check(note.includes(`If an account uses ${A.email}, a reset link is on its way`), `notice: "${note}"`)
  // no account discovery: an unknown email gets the same 200
  const unknown = await authCall(ctxA, '/api/auth/password/forgot', { email: `nobody-${stamp}@mantis.test`, lang: 'en' })
  t.actual(`POST /api/auth/password/forgot (unknown email) → ${unknown.status}`)
  t.check(unknown.status === 200, `unknown email → ${unknown.status}`)
  resetPath = await resetLinkFromLog(A.email, offset)
  t.actual(`Reset link found in the backend log: ${resetPath ? 'yes' : 'no'}`)
  t.note('reset link found in e2e/.stack/backend.log (Development log email sender); unknown email answered 200 too')
}, {
  steps: ['Sign out from the account menu', 'Click "Forgot password?"', 'Fill the email of account A and submit', 'POST /api/auth/password/forgot with an unknown email', 'Read the reset link from e2e/.stack/backend.log'],
  expected: 'The "Reset your password" page shows "If an account uses <email>, a reset link is on its way"; an unknown email also answers 200 (no account discovery); the reset link of account A is written to the backend log.',
})
await suite.step(pageA, 'The reset link opens the "Choose a new password" page', async (t) => {
  t.check(resetPath, 'no reset link')
  await pageA.goto(url(resetPath))
  await auth(pageA).waitFor()
  t.actual(`Page title: "${await authTitle(pageA)}"`)
  t.check(await authTitle(pageA) === 'Choose a new password', `title: ${await authTitle(pageA)}`)
  t.check((await auth(pageA).innerText()).includes(`For ${A.email}`), 'the page does not say which account')
  t.actual(`The page says "For ${A.email}"`)
}, {
  steps: ['Open the reset link read from the backend log'],
  expected: 'The "Choose a new password" page opens and names the account ("For <email of account A>").',
})
await suite.step(pageA, 'Save the new password: back to sign-in with a notice', async (t) => {
  const box = auth(pageA)
  await box.locator('input[autocomplete="new-password"]').nth(0).fill(PW_RESET)
  await box.locator('input[autocomplete="new-password"]').nth(1).fill(PW_RESET)
  const err = await submitAuth(pageA)
  t.check(!err, `error: ${err}`)
  await waitFor(async () => (await authTitle(pageA)) === 'Sign in to Mantis', { timeout: 10_000, what: 'the sign-in page' })
  const note = await authNote(pageA)
  t.actual(`Back on "${await authTitle(pageA)}"; notice: "${note}"`)
  t.check(note.includes('Password changed. Sign in with the new password'), `notice: "${note}"`)
  t.actual(`Address bar contains the token: ${pageA.url().includes('token=') ? 'yes' : 'no'}`)
  t.check(!pageA.url().includes('token='), 'the reset token stays in the address bar')
  pwA = PW_RESET
}, {
  steps: ['Fill the new password twice', 'Submit the form'],
  expected: 'The "Sign in to Mantis" page opens with the notice "Password changed. Sign in with the new password"; the reset token is no longer in the address bar.',
})
await suite.step(pageA, 'The old password no longer works', async (t) => {
  await fillSignIn(pageA, A.email, A.password)
  const err = await submitAuth(pageA)
  t.actual(`Sign-in with the old password: "${err}"`)
  t.check(err.includes('Email or password is incorrect.'), `message: "${err}"`)
  const again = await authCall(ctxA, '/api/auth/password/reset', { email: A.email, token: decodeURIComponent(resetPath.split('token=')[1]), password: 'reusing the same link twice', lang: 'en' })
  t.actual(`Reusing the reset link → ${again.status} ${again.body?.code ?? ''}`)
  t.check(again.status === 400 && again.body?.code === 'invalid_token', `reusing the link → ${again.status} ${again.body?.code}`)
  t.note('the link is single-use: a second reset with it → 400 invalid_token')
}, {
  steps: ['Fill the email and the original password of account A', 'Submit the form', 'POST /api/auth/password/reset again with the same reset link'],
  expected: 'The old password is refused with "Email or password is incorrect."; reusing the reset link answers 400 invalid_token (single-use).',
})
await suite.step(pageA, 'The new password works', async (t) => {
  await fillSignIn(pageA, A.email, pwA)
  const err = await submitAuth(pageA)
  t.actual(`Sign-in error: ${err ? `"${err}"` : 'none'}`)
  t.check(!err, `sign-in error: ${err}`)
  await ready(pageA)
  t.actual('Workspace opened (title bar shown)')
}, {
  steps: ['Fill the email of account A and the password chosen on the reset page', 'Submit the form'],
  expected: 'The sign-in succeeds without an error and the workspace opens.',
})

// ------------------------------------------------------------------ 3. account window
suite.startSection('Account window and access tokens',
  'Account menu → Your account: profile name, password change (signs out the other sessions, this one stays), GitHub & Copilot not linked (not linked here), no connected devices. The key icon opens the access tokens: a token is shown once, listed, works as a Bearer token and stops working once revoked.')
await suite.step(pageA, 'Profile: change the name (the account menu follows)', async (t) => {
  await openAccount(pageA, 'profile')
  const section = pageA.locator('.modal .account-section')
  t.actual(`Email field (read-only): ${await section.locator('input[type=text][disabled]').inputValue()}`)
  t.check((await section.locator('input[type=text][disabled]').inputValue()) === A.email, 'the email is not shown (read-only)')
  const name = section.locator('input[type=text]:not([disabled])')
  t.actual(`Name field before the change: "${await name.inputValue()}"`)
  t.check((await name.inputValue()) === A.name, `name field: ${await name.inputValue()}`)
  A.name = 'Accounts Tester A (renamed)'
  await name.fill(A.name)
  await click(section.locator('button[type=submit]'))
  await section.locator('text=Saved.').waitFor({ timeout: 10_000 })
  await waitFor(async () => (await pageA.locator('[data-testid="account-menu"]').innerText()).includes(A.name), { timeout: 10_000, what: 'the account menu to show the new name' })
  t.actual(`"Saved." shown; account menu: "${(await pageA.locator('[data-testid="account-menu"]').innerText()).replace(/\s+/g, ' ').trim()}"`)
  t.check((await getJson(ctxA, '/api/auth/me')).account.name === A.name, 'the name was not saved on the server')
  t.check((await section.innerText()).includes('Account created'), 'no "Account created" date')
  t.actual(`GET /api/auth/me → name "${A.name}"; "Account created" date shown`)
}, {
  steps: ['Open Account menu → Your account → Profile', 'Read the email (read-only) and name fields', 'Change the name and click Save', 'GET /api/auth/me'],
  expected: 'The profile shows the email read-only and the current name; after saving, "Saved." is shown, the account menu shows the new name, /api/auth/me returns it and the "Account created" date is shown.',
})
await suite.step(pageA, 'Password: change it; the other sessions are signed out, this one stays', async (t) => {
  // a second session of the same account (another browser)
  const other = await newContext()
  const login = await apiLogin(other, A, pwA)
  t.actual(`Second session (another browser) sign-in → ${login.status}`)
  t.check(login.status === 200, `second session sign-in → ${login.status}`)
  t.check((await getJson(other, '/api/auth/me')).authenticated, 'the second session is not signed in')
  await openAccount(pageA, 'password')
  const section = pageA.locator('.modal .account-section')
  // client-side checks first: different confirmation
  await section.locator('input[autocomplete="current-password"]').fill(pwA)
  await section.locator('input[autocomplete="new-password"]').nth(0).fill(PW_CHANGED)
  await section.locator('input[autocomplete="new-password"]').nth(1).fill(`${PW_CHANGED} typo`)
  await click(section.locator('button[type=submit]'))
  await section.locator('.error-text').waitFor()
  t.actual(`Different confirmation: "${(await section.locator('.error-text').innerText()).trim()}"`)
  t.check((await section.locator('.error-text').innerText()).includes('The two passwords are different.'), 'no "passwords are different" message')
  for (let i = 0; i < 4; i++) {
    await section.locator('input[autocomplete="new-password"]').nth(1).fill(PW_CHANGED)
    await click(section.locator('button[type=submit]'))
    await waitFor(async () => (await section.locator('.auth-note').count()) > 0 || (await section.locator('.error-text').count()) > 0 && !(await section.locator('button[type=submit]').isDisabled()),
      { timeout: 20_000, interval: 250, what: 'the password change' })
    const err = (await section.locator('.error-text').count()) ? await section.locator('.error-text').innerText() : ''
    if (/Wait a minute/.test(err)) { await sleep(61_000); continue }
    break
  }
  const note = (await section.locator('.auth-note').count()) ? await section.locator('.auth-note').innerText() : ''
  t.actual(`Notice after the change: "${note.trim()}"`)
  t.check(note.includes('Password changed. Other sessions and connected devices were signed out.'), `notice: "${note}" error: "${(await section.locator('.error-text').count()) ? await section.locator('.error-text').innerText() : ''}"`)
  pwA = PW_CHANGED
  const otherMe = await getJson(other, '/api/auth/me')
  t.actual(`Other session: /api/auth/me authenticated=${otherMe.authenticated}`)
  t.check(otherMe.authenticated === false, 'the other session is still signed in')
  const otherRuns = await call(other, 'GET', '/api/runs')
  t.actual(`Other session: GET /api/runs → ${otherRuns.status}`)
  t.check(otherRuns.status === 401, `the other session still reads /api/runs (${otherRuns.status})`)
  t.check((await getJson(ctxA, '/api/auth/me')).authenticated, 'this browser was signed out too')
  t.actual('This browser: /api/auth/me authenticated=true')
  await other.close()
  t.note('second session: /api/auth/me authenticated=false, GET /api/runs → 401; this browser stays signed in')
}, {
  steps: ['Sign account A in from a second browser (API)', 'Open Your account → Password', 'Fill the current password and a different confirmation; submit', 'Fix the confirmation and submit', 'GET /api/auth/me and /api/runs from both sessions'],
  expected: 'A different confirmation shows "The two passwords are different."; the change then shows "Password changed. Other sessions and connected devices were signed out."; the second session gets authenticated=false and 401 on /api/runs, while this browser stays signed in.',
})
await suite.step(pageA, 'GitHub & Copilot: not linked (offers to link; not linked by this suite)', async (t) => {
  await openAccount(pageA, 'github')
  const text = await pageA.locator('.modal .account-section').innerText()
  t.actual(`GitHub tab says "No GitHub account is linked.": ${text.includes('No GitHub account is linked.') ? 'yes' : 'no'}; "Link GitHub" buttons: ${await pageA.locator('.modal [data-testid="github-link"]').count()}`)
  t.check(text.includes('No GitHub account is linked.'), 'the tab does not say GitHub is not linked')
  t.check(await pageA.locator('.modal [data-testid="github-link"]').count() === 1, 'no "Link GitHub" button')
  t.check((await getJson(ctxA, '/api/auth/me')).github.linked === false, '/api/auth/me says GitHub is linked')
  t.actual('GET /api/auth/me → github.linked=false')
}, {
  steps: ['Open Your account → GitHub & Copilot', 'GET /api/auth/me'],
  expected: 'The tab says "No GitHub account is linked." and offers one "Link GitHub" button; /api/auth/me reports github.linked=false.',
})
await suite.step(pageA, 'Connected devices: none yet', async (t) => {
  await openAccount(pageA, 'devices')
  await pageA.locator('.modal .account-section').getByText('No connected devices yet.').waitFor({ timeout: 10_000 })
  t.actual(`"No connected devices yet." shown; device rows: ${await pageA.locator('.modal [data-testid="device-row"]').count()}`)
  t.check(await pageA.locator('.modal [data-testid="device-row"]').count() === 0, 'device rows listed')
  t.check((await getJson(ctxA, '/api/me/devices')).length === 0, '/api/me/devices is not empty')
  t.actual('GET /api/me/devices → []')
}, {
  steps: ['Open Your account → Connected devices', 'GET /api/me/devices'],
  expected: 'The tab says "No connected devices yet." with no device rows; /api/me/devices returns an empty list.',
})
let tokenName
await suite.step(pageA, 'Access tokens: create one (shown once) and call the API with it', async (t) => {
  await closeModal(pageA)
  await click(pageA.locator('[data-action="access-tokens"]'))
  const modal = pageA.locator('.modal').last()
  await modal.getByText('No tokens yet').waitFor({ timeout: 10_000 })
  tokenName = `e2e token ${stamp}`
  await modal.locator('input[placeholder="e.g. VS Code MCP"]').fill(tokenName)
  await click(modal.locator('button', { hasText: 'Create token' }))
  const value = modal.locator('[data-testid="token-created"] .token-value')
  await value.waitFor({ timeout: 10_000 })
  const token = (await value.innerText()).trim()
  // never in the screenshot
  await value.evaluate((n) => { n.style.filter = 'blur(6px)' })
  t.actual(`Token shown once with the cae_pat_ prefix: ${token.startsWith('cae_pat_') ? 'yes' : 'no'} (value blurred, not reported)`)
  t.check(token.startsWith('cae_pat_'), 'the created token does not look like a personal access token')
  t.check((await modal.innerText()).includes('Copy your token now: it will not be shown again.'), 'no "shown once" warning')
  t.actual('Warning shown: "Copy your token now: it will not be shown again."')
  const item = modal.locator('li.token-item', { hasText: tokenName })
  await item.waitFor()
  t.actual(`Token "${tokenName}" listed with class "${await item.getAttribute('class')}"`)
  t.check((await item.getAttribute('class')).includes('active'), 'the token is not listed as active')
  const r = await fetch(new URL('/api/runs', API), { headers: { Authorization: `Bearer ${token}` } })
  t.actual(`GET /api/runs with the token → ${r.status}`)
  t.check(r.status === 200, `GET /api/runs with the token → ${r.status}`)
  const list = (await getJson(ctxA, '/api/me/tokens')).tokens
  t.actual(`GET /api/me/tokens: "${tokenName}" status ${list.find((x) => x.name === tokenName)?.status}, secret returned: ${list.some((x) => 'token' in x) ? 'yes' : 'no'}`)
  t.check(list.some((x) => x.name === tokenName && x.status === 'active' && !('token' in x)), 'the token list is wrong or returns the secret')
  ids.token = token
  t.note(`token "${tokenName}" created (${list.find((x) => x.name === tokenName)?.prefix}…); GET /api/runs with it → ${r.status}`)
}, {
  steps: ['Close the account window', 'Click the key icon (Access tokens)', 'Type a token name and click "Create token"', 'GET /api/runs with the token as Bearer', 'GET /api/me/tokens'],
  expected: 'The new cae_pat_ token is shown once with "Copy your token now: it will not be shown again." and listed as active; GET /api/runs with it answers 200; /api/me/tokens lists it as active without returning the secret.',
})
await suite.step(pageA, 'Access tokens: revoke it (stops working)', async (t) => {
  const modal = pageA.locator('.modal').last()
  const item = modal.locator('li.token-item', { hasText: tokenName })
  await click(item.locator('button', { hasText: 'Revoke' }))
  await waitFor(async () => (await item.getAttribute('class')).includes('revoked'), { timeout: 10_000, what: 'the token to show as revoked' })
  t.actual(`Token row: "${(await item.innerText()).replace(/\s+/g, ' ').trim()}"`)
  t.check((await item.innerText()).includes('revoked'), 'no "revoked" pill')
  const value = modal.locator('[data-testid="token-created"] .token-value')
  if (await value.count()) await value.evaluate((n) => { n.style.filter = 'blur(6px)' })
  const r = await fetch(new URL('/api/runs', API), { headers: { Authorization: `Bearer ${ids.token}` } })
  t.actual(`GET /api/runs with the revoked token → ${r.status}`)
  t.check(r.status === 401, `GET /api/runs with the revoked token → ${r.status}`)
  delete ids.token
  t.note(`after revoking: GET /api/runs with the token → ${r.status}`)
}, {
  steps: ['Click "Revoke" on the token row', 'GET /api/runs with the revoked token as Bearer'],
  expected: 'The token row shows the "revoked" pill and GET /api/runs with the revoked token answers 401.',
})
await suite.step(pageA, 'Connected devices → VS Code (MCP): no token step; the install links, mcp.json and code --add-mcp hold only the URL (OAuth); VS Code adds the server; /mcp points it to the sign-in', async (t) => {
  await closeModal(pageA)
  await openAccount(pageA, 'devices')
  const card = pageA.locator('.modal [data-testid="mcp-vscode"]')
  await card.waitFor({ timeout: 10_000 })
  const mcpUrl = (await getJson(ctxA, '/api/status')).mcp.url
  t.actual(`MCP server URL (/api/status): ${mcpUrl}; shown on the card: ${(await card.innerText()).includes(mcpUrl) ? 'yes' : 'no'}; token step visible: ${(await card.locator('[data-testid="mcp-create-token"]').isVisible()) ? 'yes' : 'no'}`)
  t.check((await card.innerText()).includes(mcpUrl), `the card does not show the server ${mcpUrl}`)
  t.check(!(await card.locator('[data-testid="mcp-create-token"]').isVisible()), 'a token step is shown on the main path')
  t.check((await card.innerText()).includes('VS Code signs in to your Mantis account in the browser'), 'the card does not explain the browser sign-in')

  const decode = (href) => JSON.parse(decodeURIComponent(href.slice(href.indexOf('?') + 1)))
  const stable = await card.locator('[data-testid="mcp-install-vscode"]').getAttribute('href')
  const insiders = await card.locator('[data-testid="mcp-install-insiders"]').getAttribute('href')
  t.check(stable.startsWith('vscode:mcp/install?') && insiders.startsWith('vscode-insiders:mcp/install?'), `links: ${stable.slice(0, 30)} · ${insiders.slice(0, 40)}`)
  const install = decode(stable)
  t.capture('json', 'VS Code install link payload (decoded)', JSON.stringify(install, null, 2))
  t.actual(`Install links: ${stable.split('?')[0]} and ${insiders.split('?')[0]}; payload ${JSON.stringify(install)}`)
  t.check(JSON.stringify(install) === JSON.stringify({ name: 'mantis', type: 'http', url: mcpUrl }), 'the install link holds more than the URL')
  t.check(JSON.stringify(decode(insiders)) === JSON.stringify(install), 'the Insiders link differs')

  const [download] = await Promise.all([pageA.waitForEvent('download'), click(card.locator('[data-testid="mcp-download"]'))])
  const file = path.join(SHOTS, '..', 'mcp.json')
  await download.saveAs(file)
  const json = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.rmSync(file)
  t.capture('json', 'Downloaded mcp.json', JSON.stringify(json, null, 2))
  t.actual(`Downloaded ${download.suggestedFilename()}: ${JSON.stringify(json)}`)
  t.check(download.suggestedFilename() === 'mcp.json', `file name ${download.suggestedFilename()}`)
  t.check(JSON.stringify(json) === JSON.stringify({ servers: { mantis: { type: 'http', url: mcpUrl } } }), 'mcp.json holds more than the URL')

  // Copy command: record what goes to the clipboard.
  await pageA.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (s) => { window.__copied.push(s) } })
  await click(card.locator('[data-testid="mcp-copy-command"]'))
  const command = (await pageA.evaluate(() => window.__copied)).at(-1) ?? ''
  t.capture('terminal', 'Copied command', command)
  const m = command.match(/^code --add-mcp '(.*)'$/)
  t.actual(`Copied command: ${m ? `code --add-mcp with payload ${m[1]}` : `"${command}"`}`)
  t.check(!!m && JSON.stringify(JSON.parse(m[1])) === JSON.stringify(install), 'the command does not carry the install payload')

  // VS Code itself (when installed) adds the server from that payload: a throwaway profile, never the user's.
  const vscodeDir = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code')
  const cli = fs.existsSync(vscodeDir)
    ? [path.join(vscodeDir, 'resources', 'app', 'out', 'cli.js'), ...fs.readdirSync(vscodeDir).map((d) => path.join(vscodeDir, d, 'resources', 'app', 'out', 'cli.js'))].find((f) => fs.existsSync(f))
    : undefined
  if (cli) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mantis-vscode-'))
    const r = spawnSync(path.join(vscodeDir, 'Code.exe'), [cli, '--user-data-dir', profile, '--add-mcp', m?.[1] ?? '{}'],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000 })
    const added = path.join(profile, 'User', 'mcp.json')
    const written = fs.existsSync(added) ? JSON.parse(fs.readFileSync(added, 'utf8')) : null
    fs.rmSync(profile, { recursive: true, force: true })
    t.capture('terminal', 'code --add-mcp (throwaway profile)', `${(r.stdout + r.stderr).trim()}\n\nUser/mcp.json:\n${JSON.stringify(written, null, 2)}`)
    t.actual(`code --add-mcp (throwaway profile) exit ${r.status}; User/mcp.json servers.mantis: ${JSON.stringify(written?.servers?.mantis ?? null)}`)
    t.check(r.status === 0 && JSON.stringify(written?.servers?.mantis) === JSON.stringify(json.servers.mantis), `VS Code did not add the server as mcp.json has it (exit ${r.status})`)
  } else {
    t.actual('VS Code is not installed: code --add-mcp not run')
    t.note('VS Code is not installed here: the code --add-mcp check was skipped')
  }

  // What VS Code meets on its first call: 401 pointing to the sign-in (the MCP suite then signs in like VS Code).
  const first = await fetch(install.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  const challenge = first.headers.get('www-authenticate') ?? ''
  t.capture('json', `POST ${install.url} (no credentials, as VS Code starts)`, { status: first.status, 'www-authenticate': challenge })
  t.actual(`POST ${install.url} without credentials → ${first.status}; WWW-Authenticate: ${challenge}`)
  t.check(first.status === 401 && /resource_metadata="[^"]+"/.test(challenge), `first call: ${first.status} ${challenge}`)
  ids.mcpUrl = install.url
}, {
  steps: ['Close the access tokens window; open Your account → Connected devices', 'Read the VS Code (MCP) card and GET /api/status', 'Decode the VS Code and VS Code Insiders install links', 'Download mcp.json', 'Click "Copy command" (clipboard recorded)', 'Run code --add-mcp with that payload in a throwaway VS Code profile (when VS Code is installed)', 'POST tools/list to the MCP URL without credentials'],
  expected: 'The card shows the MCP server URL, explains the browser sign-in and shows no token step; both install links, mcp.json ({ servers: { mantis: { type: "http", url } } }) and the copied code --add-mcp command hold only name, type and URL; VS Code writes the same server to its mcp.json (exit 0); the unauthenticated MCP call answers 401 with a WWW-Authenticate resource_metadata pointer.',
})
await suite.step(pageA, 'Connected devices → "Use an access token instead": create a token; its links and mcp.json prompt for it (never contain it); MCP accepts the token', async (t) => {
  const card = pageA.locator('.modal [data-testid="mcp-vscode"]')
  await click(card.locator('[data-testid="mcp-token-fallback"] > summary'))
  await click(card.locator('[data-testid="mcp-create-token"]'))
  const value = card.locator('[data-testid="mcp-token"] .token-value')
  await value.waitFor({ timeout: 10_000 })
  const token = (await value.innerText()).trim()
  await value.evaluate((n) => { n.style.filter = 'blur(6px)' })
  t.actual(`Access token shown with the cae_pat_ prefix: ${token.startsWith('cae_pat_') ? 'yes' : 'no'} (value blurred, not reported)`)
  t.check(token.startsWith('cae_pat_'), 'no access token shown')
  const listed = (await getJson(ctxA, '/api/me/tokens')).tokens.find((x) => x.name === 'VS Code MCP' && x.status === 'active')
  t.actual(`GET /api/me/tokens: "VS Code MCP" ${listed ? `active, scopes ${listed.scopes}` : 'not listed'}`)
  t.check(!!listed, 'the "VS Code MCP" token is not listed')
  t.check(['runs:write', 'documents:write', 'golden:write'].every((s) => listed?.scopes.includes(s)), `scopes: ${listed?.scopes}`)

  const href = await card.locator('[data-testid="mcp-token-install-vscode"]').getAttribute('href')
  const install = JSON.parse(decodeURIComponent(href.slice(href.indexOf('?') + 1)))
  t.capture('json', 'Install link with the token prompt (decoded)', JSON.stringify(install, null, 2))
  t.actual(`Install link: Authorization header "${install.headers?.Authorization}", input "${install.inputs?.[0]?.id}" (password=${install.inputs?.[0]?.password}); link contains a token: ${href.includes('cae_pat_') ? 'yes' : 'no'}`)
  t.check(install.headers?.Authorization === 'Bearer ${input:mantis-token}', `Authorization: ${install.headers?.Authorization}`)
  t.check(install.inputs?.[0]?.id === 'mantis-token' && install.inputs[0].password === true, 'no password input for the token')
  t.check(!href.includes(token) && !href.includes('cae_pat_'), 'the install link contains a token')
  const [download] = await Promise.all([pageA.waitForEvent('download'), click(card.locator('[data-testid="mcp-token-download"]'))])
  const file = path.join(SHOTS, '..', 'mcp-token.json')
  await download.saveAs(file)
  const json = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.rmSync(file)
  t.actual(`Downloaded mcp.json: same Authorization header as the link: ${json.servers?.mantis?.headers?.Authorization === install.headers.Authorization ? 'yes' : 'no'}, input "${json.inputs?.[0]?.id}", contains a token: ${JSON.stringify(json).includes('cae_pat_') ? 'yes' : 'no'}`)
  t.check(json.servers?.mantis?.headers?.Authorization === install.headers.Authorization && json.inputs?.[0]?.id === 'mantis-token', 'mcp.json differs from the link')
  t.check(!JSON.stringify(json).includes('cae_pat_'), 'mcp.json contains a token')

  // What VS Code does with that config once the token is pasted: connect and list the tools.
  const headers = { Authorization: install.headers.Authorization.replace('${input:mantis-token}', token) }
  const client = new Client({ name: 'vscode-install-check', version: '1.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(install.url), { requestInit: { headers } }))
  const tools = (await client.listTools()).tools.map((x) => x.name)
  await client.close()
  t.actual(`MCP listTools with the token: ${tools.length} tools (execute-run: ${tools.includes('execute-run') ? 'yes' : 'no'}, add-documents: ${tools.includes('add-documents') ? 'yes' : 'no'})`)
  t.check(tools.includes('execute-run') && tools.includes('add-documents'), `tools: ${tools.join(', ')}`)
  t.note(`MCP ${install.url} with the "VS Code MCP" token: ${tools.length} tools (${tools.slice(0, 5).join(', ')}…)`)
  ids.vscodeToken = listed?.id
  ids.vscodeMcp = { url: install.url, headers }
}, {
  steps: ['Open "Use an access token instead" on the VS Code (MCP) card', 'Click "Create token"', 'GET /api/me/tokens', 'Decode the token install link and download its mcp.json', 'Connect an MCP client with the pasted token and list the tools'],
  expected: 'A cae_pat_ token is shown and listed as "VS Code MCP" (active, with runs:write, documents:write and golden:write); the install link and mcp.json carry an Authorization header that prompts for the "mantis-token" password input and never contain the token; MCP with the token lists the tools, including execute-run and add-documents.',
})
await suite.step(null, 'Revoke the VS Code token: MCP refuses it', async (t) => {
  const r = await call(ctxA, 'DELETE', `/api/me/tokens/${ids.vscodeToken}`)
  t.actual(`DELETE /api/me/tokens/{VS Code MCP} → ${r.status}`)
  t.check(r.status === 200 || r.status === 204, `DELETE /api/me/tokens → ${r.status}`)
  t.check((await getJson(ctxA, '/api/me/tokens')).tokens.find((x) => x.id === ids.vscodeToken)?.status === 'revoked', 'not revoked')
  t.actual('GET /api/me/tokens: "VS Code MCP" status revoked')
  const res = await fetch(ids.vscodeMcp.url, { method: 'POST', headers: { ...ids.vscodeMcp.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  t.actual(`MCP tools/list with the revoked token → ${res.status}`)
  t.check(res.status === 401, `MCP with the revoked token → ${res.status}`)
  t.note(`MCP tools/list with the revoked token → ${res.status}`)
  delete ids.vscodeMcp
}, {
  steps: ['DELETE /api/me/tokens/{VS Code MCP token}', 'GET /api/me/tokens', 'POST tools/list to MCP with the revoked token'],
  expected: 'The delete answers 200 or 204, the token is listed as revoked and MCP refuses it with 401.',
})
await closeModal(pageA)

// ------------------------------------------------------------------ 4. runs in the UI
suite.startSection('Runs: create, golden records, documents',
  'Runs are containers of documents with the golden set they use. Created from the empty Documents card and from the run bar (the name is asked); a golden CSV joins the account library, used in this run and starred as the default for new runs; documents are uploaded into the selected run and switching runs switches them; rename; one document per file name in a run; remove a document.')
await suite.step(pageA, 'Create run A from the empty Documents card (name asked)', async (t) => {
  dialogsA.answer = nameA
  await click(docsPanel(pageA).locator('[data-action="new-run-empty"]'))
  await waitFor(async () => (await runOptions(pageA)).some((o) => o.text.startsWith(nameA)), { timeout: 15_000, what: 'run A in the run bar' })
  const run = await runByName(ctxA, nameA)
  t.actual(`Prompt: "${dialogsA.seen.at(-1)?.message}"; GET /api/runs has "${nameA}": ${run ? 'yes' : 'no'}`)
  t.check(run, 'run A not returned by /api/runs')
  ids.runA = run.id
  t.check(await currentRun(pageA) === run.id, 'run A is not the selected run')
  t.check(dialogsA.seen.at(-1)?.message === 'Name of the new run', `prompt: ${dialogsA.seen.at(-1)?.message}`)
  await docsPanel(pageA).getByText('No documents yet').waitFor()
  t.actual(`Selected run: ${await currentRun(pageA) === run.id ? 'run A' : await currentRun(pageA)}; Documents panel: "${(await docsPanel(pageA).locator('.panel-header .title').textContent()).trim()}", "No documents yet"; pill: "${await pillText(pageA)}"`)
  t.check((await docsPanel(pageA).locator('.panel-header .title').textContent()).includes('Documents · this run'), 'Documents panel title')
  t.check((await pillText(pageA)).includes('not executed yet'), `execution pill: ${await pillText(pageA)}`)
  t.note(`run A ${run.id} (${run.shortId})`)
}, {
  steps: ['Click "New run" in the empty Documents card', 'Answer the name prompt with the run A name', 'GET /api/runs'],
  expected: 'The prompt "Name of the new run" is asked; run A appears in the run bar and in /api/runs and is selected; the Documents panel "Documents · this run" says "No documents yet" and the execution pill says "not executed yet".',
})
await suite.step(pageA, 'Golden records: upload the CSV, use it in this run and make it the default (★)', async (t) => {
  const golden = pageA.locator('[data-tour="golden"]')
  await golden.locator('input[type=file]').setInputFiles(GOLDEN_CSV)
  const card = golden.locator('.card', { has: pageA.locator('[data-action="save-golden"]') })
  await card.waitFor({ timeout: 15_000 })
  const useInRun = card.locator('label', { hasText: 'Use it in this run' }).locator('input[type=checkbox]')
  const makeDefault = card.locator('label', { hasText: 'Make it the default for new runs' }).locator('input[type=checkbox]')
  t.actual(`Save card: "Use it in this run" options ${await useInRun.count()}; "Make it the default" preselected: ${await makeDefault.isChecked() ? 'yes' : 'no'}`)
  t.check(await useInRun.count() === 1, 'no "Use it in this run" option')
  t.check(await makeDefault.isChecked(), '"Make it the default" is not preselected for the first set')
  await useInRun.check()
  await makeDefault.check()
  await click(card.locator('[data-action="save-golden"]'))
  const select = golden.locator('select[data-action="run-golden"]')
  await select.waitFor({ timeout: 15_000 })
  await waitFor(async () => (await select.evaluate((s) => s.selectedOptions[0]?.textContent ?? '')).startsWith('★ golden records'), { timeout: 15_000, what: 'the starred set selected for the run' })
  const sets = await getJson(ctxA, '/api/golden-sets')
  t.actual(`GET /api/golden-sets: ${sets.length} set(s) ${JSON.stringify(sets.map((s) => ({ name: s.name, isActive: s.isActive })))}; run selector: "${await select.evaluate((s) => s.selectedOptions[0]?.textContent ?? '')}"`)
  t.check(sets.length === 1 && sets[0].isActive, `golden sets: ${JSON.stringify(sets.map((s) => ({ name: s.name, isActive: s.isActive })))}`)
  ids.golden = sets[0].id
  const star = golden.locator('[data-action="golden-default"]')
  t.check(await star.locator('.codicon-star-full').count() === 1 && await star.isDisabled(), 'the star is not full (default)')
  t.check((await getJson(ctxA, `/api/runs/${ids.runA}`)).golden?.id === ids.golden, 'run A does not use the uploaded set')
  t.actual('Star full (default); GET /api/runs/{A} uses the uploaded set')
  await golden.locator('table.grid tbody tr').first().waitFor()
  const rows = await golden.locator('table.grid tbody tr').count()
  t.actual(`${rows} rows shown, ${sets[0].rows} rows in the set`)
  t.check(rows === sets[0].rows, `${rows} rows shown, ${sets[0].rows} in the set`)
  t.note(`"${sets[0].name}" v${sets[0].version}: ${sets[0].rows} rows, default for new runs, used by run A`)
}, {
  steps: ['Upload golden records.csv in the Golden records panel', 'Tick "Use it in this run" and "Make it the default for new runs"', 'Click Save', 'GET /api/golden-sets and /api/runs/{A}'],
  expected: 'The save card offers "Use it in this run" with "Make it the default" preselected; after saving, the run selector shows "★ golden records…", /api/golden-sets has 1 active set, the star is full (default), run A uses the set and the grid shows as many rows as the set has.',
})
await suite.step(pageA, 'Create run B from the run bar: the default golden set is preselected', async (t) => {
  dialogsA.answer = nameB
  await click(pageA.locator('[data-action="new-run"]'))
  await waitFor(async () => (await runOptions(pageA)).some((o) => o.text.startsWith(nameB)), { timeout: 15_000, what: 'run B in the run bar' })
  const run = await runByName(ctxA, nameB)
  ids.runB = run.id
  t.actual(`Run B in the run bar and selected: ${await currentRun(pageA) === run.id ? 'yes' : 'no'}`)
  t.check(await currentRun(pageA) === run.id, 'run B is not the selected run')
  await docsPanel(pageA).getByText('No documents yet').waitFor()
  const detail = await getJson(ctxA, `/api/runs/${run.id}`)
  t.actual(`GET /api/runs/{B} golden: ${detail.golden?.id === ids.golden ? 'the default set' : JSON.stringify(detail.golden)}`)
  t.check(detail.golden?.id === ids.golden, `run B golden set: ${JSON.stringify(detail.golden)}`)
  const sel = await pageA.locator('[data-tour="golden"] select[data-action="run-golden"]').evaluate((s) => s.selectedOptions[0]?.textContent ?? '')
  t.actual(`Golden selector for run B: "${sel}"`)
  t.check(sel.startsWith('★ golden records'), `golden selector for run B: ${sel}`)
  t.note(`run B ${run.id}; golden: ${sel}`)
}, {
  steps: ['Click "New run" in the run bar', 'Answer the name prompt with the run B name', 'GET /api/runs/{B}'],
  expected: 'Run B appears in the run bar, is selected and has no documents; it uses the default golden set (API) and the golden selector shows "★ golden records…".',
})
await suite.step(pageA, 'Upload 1 PDF into run B (state "new")', async (t) => {
  await docsPanel(pageA).locator('input[type=file]').setInputFiles(path.join(DOCS, PDF.three))
  await waitFor(async () => (await docItems(pageA).count()) === 1, { timeout: 20_000, what: 'the document in run B' })
  const states = await docStates(pageA)
  t.actual(`Documents of run B: ${states.join(', ')}`)
  t.check(JSON.stringify(states) === JSON.stringify([`${PDF.three}=new`]), `documents: ${states}`)
  t.actual(`Run bar option: "${(await runOptions(pageA)).find((o) => o.value === ids.runB)?.text}"`)
  t.check((await runOptions(pageA)).find((o) => o.value === ids.runB)?.text.includes('1 doc(s)'), 'run bar option does not count 1 doc')
}, {
  steps: [`Upload ${PDF.three} in the Documents panel of run B`],
  expected: `Run B lists 1 document, ${PDF.three}, in state "new"; its run bar option counts "1 doc(s)".`,
})
await suite.step(pageA, 'Switch to run A and upload 2 PDFs (state "new")', async (t) => {
  await pickRun(pageA, ids.runA, [])
  await docsPanel(pageA).locator('input[type=file]').setInputFiles([path.join(DOCS, PDF.one), path.join(DOCS, PDF.two)])
  await waitFor(async () => (await docItems(pageA).count()) === 2, { timeout: 20_000, what: 'the 2 documents in run A' })
  const states = await docStates(pageA)
  t.actual(`Documents of run A: ${states.join(', ')}`)
  t.check(JSON.stringify(states) === JSON.stringify([`${PDF.one}=new`, `${PDF.two}=new`]), `documents: ${states}`)
  const apiDocs = await getJson(ctxA, `/api/runs/${ids.runA}/documents`)
  t.actual(`GET /api/runs/{A}/documents: ${apiDocs.length} document(s)`)
  t.check(apiDocs.length === 2, `/api/runs/A/documents: ${apiDocs.length}`)
  ids.docA = apiDocs.find((d) => d.fileName === PDF.one)?.id
}, {
  steps: ['Pick run A in the run bar', `Upload ${PDF.one} and ${PDF.two} in the Documents panel`, 'GET /api/runs/{A}/documents'],
  expected: `Run A lists ${PDF.one} and ${PDF.two}, both in state "new"; the API returns 2 documents for run A.`,
})
await suite.step(pageA, 'Switching runs switches the documents (B: 1, A: 2)', async (t) => {
  await pickRun(pageA, ids.runB, [PDF.three])
  t.actual(`Run B shows: ${(await docStates(pageA)).join(', ')}`)
  t.check(JSON.stringify(await docStates(pageA)) === JSON.stringify([`${PDF.three}=new`]), `run B: ${await docStates(pageA)}`)
  t.note(`run B: ${(await docStates(pageA)).join(', ')}`)
  await pickRun(pageA, ids.runA, [PDF.one, PDF.two])
  t.note(`run A: ${(await docStates(pageA)).join(', ')}`)
  t.actual(`Run A shows ${await docItems(pageA).count()} document(s): ${(await docStates(pageA)).join(', ')}`)
  t.check((await docItems(pageA).count()) === 2, 'run A does not show its 2 documents')
}, {
  steps: ['Pick run B in the run bar', 'Pick run A in the run bar'],
  expected: `Run B shows only ${PDF.three} (new); run A shows its 2 documents (${PDF.one}, ${PDF.two}).`,
})
await suite.step(pageA, 'Rename run A (name asked)', async (t) => {
  dialogsA.answer = nameARenamed
  await click(pageA.locator('[data-action="rename-run"]'))
  await waitFor(async () => (await runOptions(pageA)).some((o) => o.value === ids.runA && o.text.startsWith(nameARenamed)), { timeout: 15_000, what: 'the new name in the run bar' })
  t.actual(`Prompt: "${dialogsA.seen.at(-1)?.message}"; run bar option: "${(await runOptions(pageA)).find((o) => o.value === ids.runA)?.text}"`)
  t.check(dialogsA.seen.at(-1)?.message === 'New name for the run', `prompt: ${dialogsA.seen.at(-1)?.message}`)
  t.check((await getJson(ctxA, `/api/runs/${ids.runA}`)).name === nameARenamed, 'the new name was not saved')
  t.actual(`GET /api/runs/{A} → name "${nameARenamed}"`)
}, {
  steps: ['Click "Rename run" in the run bar', 'Answer the name prompt with the new name', 'GET /api/runs/{A}'],
  expected: 'The prompt "New name for the run" is asked; the run bar shows the new name for run A and the API returns it.',
})
await suite.step(pageA, 'Same file name with different content is refused (NAME_EXISTS); the same file is reused', async (t) => {
  const original = fs.readFileSync(path.join(DOCS, PDF.one))
  const variant = Buffer.concat([original, Buffer.from(`\n% e2e variant ${stamp}\n`)])
  await docsPanel(pageA).locator('input[type=file]').setInputFiles({ name: PDF.one, mimeType: 'application/pdf', buffer: variant })
  const err = docsPanel(pageA).locator('.error-text', { hasText: 'already in this run' })
  await err.waitFor({ timeout: 15_000 })
  const msg = (await err.innerText()).trim()
  t.actual(`UI message: "${msg}"`)
  t.check(msg.startsWith(`${PDF.one}: Another document named ${PDF.one} is already in this run`), `message: ${msg}`)
  await sleep(800)
  t.actual(`Documents after the refused upload: ${await docItems(pageA).count()}`)
  t.check((await docItems(pageA).count()) === 2, `${await docItems(pageA).count()} documents after the refused upload`)
  const api = await call(ctxA, 'POST', `/api/runs/${ids.runA}/documents`, { multipart: { files: { name: PDF.one, mimeType: 'application/pdf', buffer: variant } } })
  t.capture('json', `POST /api/runs/{A}/documents (${PDF.one}, other content) → ${api.status}`, api.body)
  t.actual(`API, same name with other content → ${api.status} code ${api.body?.[0]?.code}`)
  t.check(api.status === 200 && api.body?.[0]?.code === 'NAME_EXISTS', `API: ${api.status} ${JSON.stringify(api.body)}`)
  const same = await call(ctxA, 'POST', `/api/runs/${ids.runA}/documents`, { multipart: { files: { name: PDF.one, mimeType: 'application/pdf', buffer: original } } })
  t.actual(`API, identical file → ${same.status} duplicate=${same.body?.[0]?.duplicate}, same id: ${same.body?.[0]?.id === ids.docA ? 'yes' : 'no'}`)
  t.check(same.status === 200 && same.body?.[0]?.duplicate === true && same.body[0].id === ids.docA, `same file again: ${JSON.stringify(same.body)}`)
  t.note(`UI: "${msg}"; the identical file is reused (duplicate=true, same id)`)
}, {
  steps: [`Upload a file named ${PDF.one} with different content into run A`, `POST /api/runs/{A}/documents with that file`, `POST /api/runs/{A}/documents with the original ${PDF.one}`],
  expected: `The UI shows "${PDF.one}: Another document named ${PDF.one} is already in this run…" and run A keeps 2 documents; the API answers 200 with code NAME_EXISTS; the identical file answers 200 with duplicate=true and the existing document id.`,
})
await suite.step(pageA, 'Remove a document from the run', async (t) => {
  await docsPanel(pageA).locator('input[type=file]').setInputFiles(path.join(DOCS, PDF.four))
  await waitFor(async () => (await docItems(pageA).count()) === 3, { timeout: 20_000, what: 'the third document' })
  // the row actions show on hover
  await docsPanel(pageA).locator(`li.file-item[data-document="${PDF.four}"]`).hover()
  await click(docsPanel(pageA).locator(`li.file-item[data-document="${PDF.four}"] button[title="Remove"]`))
  await waitFor(async () => (await docItems(pageA).count()) === 2, { timeout: 15_000, what: 'the document to disappear' })
  const names = (await getJson(ctxA, `/api/runs/${ids.runA}/documents`)).map((d) => d.fileName).sort()
  t.actual(`GET /api/runs/{A}/documents: ${names.join(', ')}`)
  t.check(JSON.stringify(names) === JSON.stringify([PDF.one, PDF.two]), `run A documents: ${names}`)
  t.actual(`Run bar option: "${(await runOptions(pageA)).find((o) => o.value === ids.runA)?.text}"`)
  t.check((await runOptions(pageA)).find((o) => o.value === ids.runA)?.text.includes('2 doc(s)'), 'run bar option does not count 2 docs')
}, {
  steps: [`Upload ${PDF.four} into run A (3 documents)`, 'Hover its row and click "Remove"', 'GET /api/runs/{A}/documents'],
  expected: `The removed document disappears (2 left); the API lists only ${PDF.one} and ${PDF.two}; the run bar option counts "2 doc(s)".`,
})

// ------------------------------------------------------------------ 5. executions
suite.startSection('Executions',
  'Executions without the worker: the welcome-tour demo (POST /api/demo/run, recorded results, no model calls) twice makes executions #1 and #2 of the account\'s "Welcome tour" run. The Executions selector lists the history (latest first), the dashboard header and the execution pill follow the picked execution, the review queue belongs to the latest one and the open review of #1 is superseded (read-only) once #2 processed the same document.')
const demo = []
await suite.step(pageA, 'Welcome-tour demo twice: executions #1 and #2 of the "Welcome tour" run', async (t) => {
  for (let i = 0; i < 2; i++) {
    const r = await call(ctxA, 'POST', '/api/demo/run')
    t.actual(`POST /api/demo/run (${i + 1}) → ${r.status}, execution #${r.body?.number}`)
    t.check(r.status === 200, `POST /api/demo/run → ${r.status} ${JSON.stringify(r.body)}`)
    demo.push(r.body)
  }
  t.check(demo[0].runId === demo[1].runId, 'the two demo executions are in different runs')
  t.check(demo[0].number === 1 && demo[1].number === 2, `numbers ${demo[0].number}, ${demo[1].number}`)
  ids.tourRun = demo[0].runId
  ids.exec1 = demo[0].id
  ids.exec2 = demo[1].id
  const run = await getJson(ctxA, `/api/runs/${ids.tourRun}`)
  t.actual(`Same run for both: ${demo[0].runId === demo[1].runId ? 'yes' : 'no'}; GET /api/runs/{id}: "${run.name}", executions ${run.executions.map((e) => `#${e.number} ${e.status}`).join(', ')}`)
  t.check(run.name === 'Welcome tour', `run name ${run.name}`)
  t.check(run.executions.map((e) => e.number).join(',') === '2,1', `executions ${run.executions.map((e) => e.number)}`)
  t.check(run.executions.every((e) => e.status === 'completed'), `statuses ${run.executions.map((e) => e.status)}`)
  t.capture('json', `GET /api/runs/{Welcome tour} (executions)`, run.executions.map((e) => ({ number: e.number, status: e.status, documents: e.documents, shortId: e.shortId })))
  await pageA.reload()
  await ready(pageA)
  await pickRun(pageA, ids.tourRun)
  await waitFor(async () => (await execTitle(pageA)).includes('Execution #2'), { timeout: 15_000, what: 'the dashboard of execution #2' })
  t.actual(`Dashboard header: "${await execTitle(pageA)}"`)
  t.note(`"Welcome tour" run ${ids.tourRun}: #1 ${demo[0].shortId}, #2 ${demo[1].shortId}`)
}, {
  steps: ['POST /api/demo/run twice', 'GET /api/runs/{Welcome tour}', 'Reload the page and pick the "Welcome tour" run'],
  expected: 'Both demo calls answer 200 with executions #1 and #2 of the same run, named "Welcome tour"; the run lists executions 2,1, all completed; the dashboard opens on "Execution #2".',
})
await suite.step(pageA, 'Executions selector lists #2 then #1; header "Execution #2 · Welcome tour"; pill "Execution #2"', async (t) => {
  const opts = await execSelect(pageA).locator('option').evaluateAll((os) => os.map((o) => ({ value: o.value, text: o.textContent ?? '' })))
  t.actual(`Executions selector: ${opts.map((o) => `"${o.text}"`).join(', ')}`)
  t.check(opts.length === 3, `options: ${JSON.stringify(opts.map((o) => o.text))}`)
  t.check(opts[0].value === '' && opts[0].text === 'Latest execution', `first option: ${opts[0].text}`)
  t.check(opts[1].value === ids.exec2 && opts[1].text.startsWith('#2 · '), `second option: ${opts[1].text}`)
  t.check(opts[2].value === ids.exec1 && opts[2].text.startsWith('#1 · '), `third option: ${opts[2].text}`)
  const title = await execTitle(pageA)
  t.actual(`Header: "${title}"; pill: "${await pillText(pageA)}"; run bar option: "${(await runOptions(pageA)).find((o) => o.value === ids.tourRun)?.text}"`)
  t.check(title.includes('Execution #2 · Welcome tour'), `header: ${title}`)
  t.check((await pillText(pageA)).startsWith('Execution #2'), `pill: ${await pillText(pageA)}`)
  t.check((await runOptions(pageA)).find((o) => o.value === ids.tourRun)?.text.includes('#2'), 'run bar option does not show #2')
  t.note(`options: ${opts.slice(1).map((o) => o.text).join(' | ')} · header: ${title} · pill: ${await pillText(pageA)}`)
  ids.exec1Shown = opts[2].text.split(' · ').at(-1)
}, {
  steps: ['Read the options of the Executions selector', 'Read the dashboard header, the execution pill and the run bar option'],
  expected: 'The selector lists "Latest execution", then "#2 · …", then "#1 · …"; the header reads "Execution #2 · Welcome tour", the pill starts with "Execution #2" and the run bar option shows #2.',
})
await suite.step(pageA, 'Pick #1: the header, the pill and the data are those of #1', async (t) => {
  await execSelect(pageA).selectOption(ids.exec1)
  await waitFor(async () => (await execTitle(pageA)).includes('Execution #1 · Welcome tour'), { timeout: 15_000, what: 'the dashboard of execution #1' })
  t.actual(`Header: "${await execTitle(pageA)}"; pill: "${await pillText(pageA)}"`)
  t.check((await pillText(pageA)).startsWith('Execution #1'), `pill: ${await pillText(pageA)}`)
  await pageA.locator(`a[href^="/api/executions/${ids.exec1}/records/"]`).first().waitFor({ timeout: 10_000 })
  t.actual(`Record links of #1: ${await pageA.locator(`a[href^="/api/executions/${ids.exec1}/records/"]`).count()}, of #2: ${await pageA.locator(`a[href^="/api/executions/${ids.exec2}/records/"]`).count()}`)
  t.check(await pageA.locator(`a[href^="/api/executions/${ids.exec2}/records/"]`).count() === 0, 'records of #2 shown while #1 is picked')
  const rows = await pageA.locator('table.matrix tbody tr[data-doc]').count()
  t.actual(`${rows} job rows`)
  t.check(rows === 3, `${rows} job rows`)
  t.note(`header: ${await execTitle(pageA)} · pill: ${await pillText(pageA)} · ${rows} job rows, record links of #1`)
}, {
  steps: ['Pick #1 in the Executions selector', 'Read the header, the pill, the record links and the job rows'],
  expected: 'The header reads "Execution #1 · Welcome tour" and the pill "Execution #1"; record links point to execution #1 only (none of #2) and the matrix shows 3 job rows.',
})
await suite.step(pageA, 'Review queue of the latest execution (#2): the Gama notice waits for a person', async (t) => {
  await execSelect(pageA).selectOption('')
  await waitFor(async () => (await execTitle(pageA)).includes('Execution #2'), { timeout: 15_000, what: 'the latest execution' })
  const queue = pageA.locator('button', { hasText: 'Review queue (1)' })
  await queue.waitFor({ timeout: 10_000 })
  await click(queue)
  const modal = pageA.locator('.modal').last()
  await modal.locator('.review-item').first().waitFor()
  t.actual(`Review queue (1) opened: ${await modal.locator('.review-item').count()} item(s), first "${((await modal.locator('.review-item').first().textContent()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)}"; editable: ${await modal.locator('.chat-input textarea').count() ? 'yes' : 'no'}`)
  t.check((await modal.locator('.review-item').count()) === 1, `${await modal.locator('.review-item').count()} items`)
  t.check((await modal.locator('.review-item').first().textContent()).includes('demo 03 gama'), 'the item is not the Gama notice')
  t.check(await modal.locator('.chat-input textarea').count() === 1, 'the review of #2 is not editable')
  const tasks = await getJson(ctxA, `/api/reviews?executionId=${ids.exec2}`)
  t.actual(`GET /api/reviews?executionId={#2}: ${JSON.stringify(tasks.map((x) => [x.documentName, x.status]))}`)
  t.check(tasks.length === 1 && tasks[0].status === 'open' && tasks[0].documentName === GAMA, `reviews of #2: ${JSON.stringify(tasks.map((x) => [x.documentName, x.status]))}`)
  ids.task2 = tasks[0].id
}, {
  steps: ['Pick "Latest execution" in the Executions selector', 'Click "Review queue (1)"', 'GET /api/reviews?executionId={#2}'],
  expected: `The review queue of #2 has 1 item, the Gama notice, editable (chat input shown); the API lists 1 open review for ${GAMA}.`,
})
await closeModal(pageA)
await suite.step(pageA, 'Viewing #1: its open review was superseded by #2 (kept, read-only)', async (t) => {
  await execSelect(pageA).selectOption(ids.exec1)
  await waitFor(async () => (await execTitle(pageA)).includes('Execution #1'), { timeout: 15_000, what: 'execution #1' })
  const row = pageA.locator('table.grid tbody tr', { hasText: GAMA })
  await row.waitFor({ timeout: 10_000 })
  await click(row.locator('button.link'))
  const modal = pageA.locator('.modal').last()
  await modal.locator('.review-item').first().waitFor()
  const tasks = await getJson(ctxA, `/api/reviews?executionId=${ids.exec1}`)
  ids.task1 = tasks[0]?.id
  const editable = await modal.locator('.chat-input textarea').count()
  const icon = await modal.locator('.review-item .codicon-history').count()
  t.note(`review of #1: status ${tasks[0]?.status}; UI editable=${editable > 0}, superseded icon=${icon > 0}`)
  t.actual(`GET /api/reviews?executionId={#1}: status "${tasks[0]?.status}"`)
  t.actual(`UI: editable=${editable > 0}, superseded icon=${icon > 0}`)
  t.check(tasks[0]?.status === 'superseded',
    `BUG: the review of execution #1 is still "${tasks[0]?.status}" after execution #2 processed ${GAMA} (planning/13 E10: open reviews of older executions become superseded). ` +
    'The demo endpoint (backend/Cae.Backend/Endpoints/DemoEndpoints.cs, POST /api/demo/run) adds the execution without RunService.SupersedeOlderReviewsAsync.')
  t.check(editable === 0, 'the superseded review can still be resolved in the UI')
  t.check(icon === 1, 'no "superseded" icon on the review item')
}, {
  steps: ['Pick #1 in the Executions selector', `Click the ${GAMA} row link to open its review`, 'GET /api/reviews?executionId={#1}'],
  expected: 'The review of #1 is kept with status "superseded" (API); in the UI it is read-only (no chat input) and shows the superseded (history) icon.',
})
await closeModal(pageA)
await suite.step(pageA, 'API: /api/reviews?runId= lists #1 superseded and #2 open', async (t) => {
  const tasks = await getJson(ctxA, `/api/reviews?runId=${ids.tourRun}`)
  const summary = tasks.map((x) => ({ executionNumber: x.executionNumber, documentName: x.documentName, status: x.status }))
  t.capture('json', 'GET /api/reviews?runId={Welcome tour}', summary)
  t.check(tasks.length === 2, `${tasks.length} reviews`)
  const s1 = tasks.find((x) => x.executionNumber === 1)?.status
  const s2 = tasks.find((x) => x.executionNumber === 2)?.status
  t.actual(`GET /api/reviews?runId={Welcome tour}: ${tasks.length} review(s); #1 "${s1}", #2 "${s2}"`)
  t.check(s2 === 'open', `#2: ${s2}`)
  t.check(s1 === 'superseded', `BUG: #1 is "${s1}", expected "superseded" (DemoEndpoints.cs does not supersede older reviews)`)
  if (s1 === 'superseded') {
    const r = await call(ctxA, 'POST', `/api/reviews/${ids.task1}/resolve`, { data: { action: 'approve', justification: 'e2e: a superseded review is read-only' } })
    t.capture('json', `POST /api/reviews/{#1 review}/resolve → ${r.status}`, r.body)
    t.actual(`Resolving the superseded review → ${r.status} ${r.body?.code ?? ''}`)
    t.check(r.status === 409 && r.body?.code === 'superseded', `resolving the superseded review → ${r.status}`)
  }
}, {
  shot: false,
  steps: ['GET /api/reviews?runId={Welcome tour}', 'POST /api/reviews/{#1 review}/resolve (approve)'],
  expected: 'The run has 2 reviews: #1 "superseded" and #2 "open"; resolving the superseded review answers 409 with code "superseded".',
})

// ------------------------------------------------------------------ 6. archive and restore
suite.startSection('Archive and restore a run',
  'Archiving (after a confirmation) hides the run from the run bar; it is listed under Archived runs and restored with its documents. Archiving is refused while an execution of the run is in progress.')
await suite.step(pageA, 'Archive run B (confirmed): it leaves the run bar', async (t) => {
  await pickRun(pageA, ids.runB, [PDF.three])
  await click(pageA.locator('[data-action="archive-run"]'))
  await waitFor(async () => !(await runOptions(pageA)).some((o) => o.value === ids.runB), { timeout: 15_000, what: 'run B to leave the run bar' })
  const confirm = dialogsA.seen.at(-1)
  t.actual(`Confirmation (${confirm?.type}): "${confirm?.message}"`)
  t.check(confirm?.type === 'confirm' && confirm.message.startsWith(`Archive "${nameB}"?`), `confirmation: ${JSON.stringify(confirm)}`)
  t.check(await currentRun(pageA) !== ids.runB, 'run B is still selected')
  t.actual('Run B left the run bar and is no longer selected')
  t.check(!(await getJson(ctxA, '/api/runs')).some((r) => r.id === ids.runB), 'run B still in GET /api/runs')
  t.check((await getJson(ctxA, '/api/runs?archived=true')).some((r) => r.id === ids.runB), 'run B not in GET /api/runs?archived=true')
  t.actual('Run B: not in GET /api/runs, listed in GET /api/runs?archived=true')
  t.note(`confirmation: "${confirm?.message}"`)
}, {
  steps: ['Pick run B in the run bar', 'Click "Archive run"', 'Accept the confirmation', 'GET /api/runs and /api/runs?archived=true'],
  expected: `A confirmation "Archive "${nameB}"?…" is asked; run B leaves the run bar and is no longer selected; it is missing from /api/runs and listed in /api/runs?archived=true.`,
})
await suite.step(pageA, 'Archived runs lists run B', async (t) => {
  await click(pageA.locator('[data-action="archived-runs"]'))
  const item = pageA.locator(`.modal li[data-archived-run="${nameB}"]`)
  await item.waitFor({ timeout: 10_000 })
  t.actual(`Archived runs listed: ${(await pageA.locator('.modal li[data-archived-run]').evaluateAll((ns) => ns.map((n) => n.dataset.archivedRun))).join(', ')}`)
  t.check(await pageA.locator('.modal li[data-archived-run]').count() === 1, 'other runs are listed as archived')
}, {
  steps: ['Click "Archived runs" in the run bar'],
  expected: 'The Archived runs window lists exactly one run: run B.',
})
await suite.step(pageA, 'Restore run B: back in the run bar, selected, with its document', async (t) => {
  await click(pageA.locator(`.modal li[data-archived-run="${nameB}"] button`, { hasText: 'Restore' }))
  await pageA.locator('.modal li[data-archived-run]').waitFor({ state: 'detached', timeout: 10_000 })
  await waitFor(async () => (await runOptions(pageA)).some((o) => o.value === ids.runB), { timeout: 15_000, what: 'run B back in the run bar' })
  await waitFor(async () => (await currentRun(pageA)) === ids.runB, { timeout: 10_000, what: 'run B selected' })
  await waitFor(async () => (await docItems(pageA).count()) === 1, { timeout: 15_000, what: 'run B documents' })
  t.actual(`Run B back in the run bar and selected; documents: ${(await docStates(pageA)).join(', ')}`)
  t.check(JSON.stringify(await docStates(pageA)) === JSON.stringify([`${PDF.three}=new`]), `documents: ${await docStates(pageA)}`)
  t.check(await docsPanel(pageA).locator('[data-testid="run-archived"]').count() === 0, 'the run still shows as archived')
  t.check(!(await getJson(ctxA, `/api/runs/${ids.runB}`)).archivedAt, 'archivedAt still set')
  t.actual('No "archived" banner; GET /api/runs/{B} archivedAt empty')
}, {
  steps: ['Click "Restore" on run B in the Archived runs window', 'GET /api/runs/{B}'],
  expected: `The archived list empties; run B is back in the run bar, selected, with ${PDF.three} (new) and no archived banner; the API returns it without archivedAt.`,
})
let busyExec
await suite.step(pageA, 'Archive refused while an execution is in progress (1-document execution, cancelled right after)', async (t) => {
  const start = await call(ctxA, 'POST', `/api/runs/${ids.runB}/executions`, { data: { documents: 'all', useCopilot: false, pipelineMode: 'hybrid', policyProfile: 'case', models: {} } })
  t.capture('json', `POST /api/runs/{B}/executions → ${start.status}`, start.body)
  t.actual(`POST /api/runs/{B}/executions → ${start.status}, execution #${start.body?.number} ${start.body?.status}`)
  t.check(start.status === 202, `start → ${start.status}`)
  busyExec = start.body.id
  t.check(['queued', 'running'].includes(start.body.status), `execution status ${start.body.status} (${start.body.message ?? ''})`)
  const api = await call(ctxA, 'POST', `/api/runs/${ids.runB}/archive`)
  t.capture('json', `POST /api/runs/{B}/archive while #${start.body.number} is ${start.body.status} → ${api.status}`, api.body)
  t.actual(`POST /api/runs/{B}/archive → ${api.status} ${api.body?.error ?? ''}`)
  t.check(api.status === 409 && api.body?.error === 'execution_in_progress', `archive → ${api.status} ${JSON.stringify(api.body)}`)
  // the same through the UI: the run bar shows the server's refusal in an alert
  await pageA.reload()
  await ready(pageA)
  await waitFor(async () => (await pillText(pageA)).startsWith('Execution #1'), { timeout: 15_000, what: 'the execution pill' })
  const before = dialogsA.seen.length
  await click(pageA.locator('[data-action="archive-run"]'))
  await waitFor(() => dialogsA.seen.length >= before + 2, { timeout: 15_000, what: 'the confirmation and the refusal alert' })
  const alert = dialogsA.seen.at(-1)
  t.actual(`UI: last dialog ${alert.type}: "${alert.message}"`)
  t.check(alert.type === 'alert', `last dialog: ${JSON.stringify(alert)}`)
  t.warn(/in progress/i.test(alert.message), `the refusal shows the error code, not a sentence: "${alert.message}"`)
  t.check((await runOptions(pageA)).some((o) => o.value === ids.runB), 'run B left the run bar')
  t.check(!(await getJson(ctxA, `/api/runs/${ids.runB}`)).archivedAt, 'run B was archived')
  t.actual('Run B still in the run bar and not archived (API)')
  t.note(`UI alert: "${alert.message}" · pill: ${await pillText(pageA)}`)
  const cancel = await call(ctxA, 'POST', `/api/executions/${busyExec}/cancel`)
  t.actual(`POST /api/executions/{id}/cancel → ${cancel.status} ${cancel.body?.status ?? ''}`)
  t.note(`cancel → ${cancel.status} ${cancel.body?.status ?? ''}`)
}, {
  steps: ['POST /api/runs/{B}/executions (all documents, no Copilot)', 'POST /api/runs/{B}/archive while it is queued/running', 'Reload, then click "Archive run" in the run bar and accept the confirmation', 'POST /api/executions/{id}/cancel'],
  expected: 'The execution starts (202, queued or running); archiving answers 409 execution_in_progress; in the UI the confirmation is followed by an alert with the refusal (a sentence saying an execution is in progress), run B stays in the run bar and is not archived; the execution is then cancelled.',
})
await suite.step(pageA, 'After the cancelled execution ends, archiving and restoring run B works again', async (t) => {
  t.check(busyExec, 'no execution was started')
  const end = await waitFor(async () => {
    const e = await getJson(ctxA, `/api/executions/${busyExec}`)
    return ['cancelled', 'failed', 'completed'].includes(e.status) ? e : null
  }, { timeout: 300_000, interval: 3000, what: 'the cancelled execution to end' })
  t.note(`execution #${end.number} of run B: ${end.status}`)
  t.actual(`Execution #${end.number} of run B ended: ${end.status}`)
  t.warn(end.status === 'cancelled', `execution ended ${end.status}`)
  const a = await call(ctxA, 'POST', `/api/runs/${ids.runB}/archive`)
  const r = await call(ctxA, 'POST', `/api/runs/${ids.runB}/restore`)
  t.actual(`POST /api/runs/{B}/archive → ${a.status}; POST /api/runs/{B}/restore → ${r.status}`)
  t.check(a.status === 200 && r.status === 200, `archive → ${a.status}, restore → ${r.status}`)
  await pageA.reload()
  await ready(pageA)
  await pickRun(pageA, ids.runB, [PDF.three])
  t.actual(`After reload run B is selectable with ${(await docStates(pageA)).join(', ')}`)
}, {
  steps: ['Poll GET /api/executions/{id} until the execution ends', 'POST /api/runs/{B}/archive, then POST /api/runs/{B}/restore', 'Reload and pick run B'],
  expected: `The execution ends "cancelled"; archive and restore both answer 200; after reloading, run B can be picked and shows ${PDF.three}.`,
})

// ------------------------------------------------------------------ 7. isolation
suite.startSection('Isolation between accounts',
  'A second account (another browser) sees none of the first account\'s runs, golden sets, documents, executions or reviews: its lists are empty, a link to the other account\'s run opens nothing, and every call with the other account\'s ids answers 404.')
const ctxB = await newContext()
const pageB = await ctxB.newPage()
pageB.setDefaultTimeout(20_000)
wireDialogs(pageB)
await suite.step(pageB, 'Account B signs up in another browser: no runs, no golden sets, no documents', async (t) => {
  const r = await authCall(ctxB, '/api/auth/signup', { name: B.name, email: B.email, password: B.password, lang: 'en' })
  t.actual(`POST /api/auth/signup (account B) → ${r.status}`)
  t.check(r.status === 200, `sign-up → ${r.status} ${JSON.stringify(r.body)}`)
  await pageB.goto(BASE)
  await ready(pageB)
  await docsPanel(pageB).locator('[data-testid="no-run"]').waitFor()
  const opts = await runOptions(pageB)
  t.actual(`Run bar: ${opts.map((o) => `"${o.text}"`).join(', ')}; golden library empty: ${(await pageB.locator('[data-tour="golden"]').innerText()).includes('No golden records yet') ? 'yes' : 'no'}`)
  t.check(opts.length === 1 && /No runs yet/.test(opts[0].text), `run bar: ${JSON.stringify(opts.map((o) => o.text))}`)
  t.check((await pageB.locator('[data-tour="golden"]').innerText()).includes('No golden records yet'), 'B sees golden records')
  const lists = {
    runs: await getJson(ctxB, '/api/runs'), archivedRuns: await getJson(ctxB, '/api/runs?archived=true'),
    goldenSets: await getJson(ctxB, '/api/golden-sets'), telemetryRuns: await getJson(ctxB, '/api/telemetry/runs'),
  }
  t.capture('json', 'Account B lists', Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length])))
  t.actual(`Account B lists: ${Object.entries(lists).map(([k, v]) => `${k} ${v.length}`).join(', ')}`)
  for (const [k, v] of Object.entries(lists)) t.check(v.length === 0, `B ${k}: ${v.length}`)
}, {
  steps: ['POST /api/auth/signup for account B in a second browser', 'Open the app as B', 'Read the Documents card, run bar and golden library', 'GET /api/runs, /api/runs?archived=true, /api/golden-sets and /api/telemetry/runs as B'],
  expected: 'The sign-up answers 200; B sees the empty Documents card, only "No runs yet" in the run bar and "No golden records yet"; all four lists are empty (0).',
})
await suite.step(pageB, 'B opens /?run=<run A id>: nothing of A is shown (falls back to no run)', async (t) => {
  await pageB.goto(url(`/?run=${ids.runA}`))
  await ready(pageB)
  await waitFor(async () => (await currentRun(pageB)) !== ids.runA, { timeout: 15_000, what: 'the app to drop the unknown run' })
  await docsPanel(pageB).locator('[data-testid="no-run"]').waitFor()
  const text = await pageB.locator('body').innerText()
  t.actual(`Page shows run A name / ${PDF.one} / golden set of A: ${text.includes(nameARenamed) ? 'yes' : 'no'} / ${text.includes(PDF.one) ? 'yes' : 'no'} / ${text.includes('golden records ·') ? 'yes' : 'no'}; empty Documents card shown`)
  t.check(!text.includes(nameARenamed) && !text.includes(PDF.one) && !text.includes('golden records ·'), 'something of account A is shown')
  t.actual(`Address bar: ${new URL(pageB.url()).pathname}${new URL(pageB.url()).search}`)
  t.check(!pageB.url().includes('run='), 'the address bar keeps ?run=')
  t.note(`cae.currentRun after the link: ${await currentRun(pageB) ?? 'none'}`)
}, {
  steps: ['As B, open /?run=<run A id>'],
  expected: `The app drops the unknown run and shows the empty Documents card; nothing of account A (run name, ${PDF.one}, golden set) is shown and ?run= is removed from the address bar.`,
})
await suite.step(pageB, 'B calls the API with A\'s ids: 404 everywhere', async (t) => {
  const pdf = fs.readFileSync(path.join(DOCS, PDF.five))
  const probes = [
    ['GET', `/api/runs/${ids.runA}`],
    ['GET', `/api/runs/${ids.runA}/documents`],
    ['GET', `/api/runs/${ids.runA}/executions`],
    ['PATCH', `/api/runs/${ids.runA}`, { data: { name: 'taken over' } }],
    ['POST', `/api/runs/${ids.runA}/archive`],
    ['POST', `/api/runs/${ids.runA}/documents`, { multipart: { files: { name: PDF.five, mimeType: 'application/pdf', buffer: pdf } } }],
    ['DELETE', `/api/runs/${ids.runA}/documents/${ids.docA}`],
    ['GET', `/api/documents/${ids.docA}/content`],
    ['GET', `/api/documents/${ids.docA}/text`],
    ['GET', `/api/runs/${ids.tourRun}`],
    ['POST', `/api/runs/${ids.tourRun}/executions`, { data: { documents: 'all', useCopilot: false, pipelineMode: 'hybrid' } }],
    ['GET', `/api/executions/${ids.exec1}`],
    ['POST', `/api/executions/${ids.exec2}/cancel`],
    ['GET', `/api/golden-sets/${ids.golden}/records`],
    ['POST', `/api/golden-sets/${ids.golden}/default`],
    ['POST', `/api/reviews/${ids.task2}/resolve`, { data: { action: 'reject', justification: 'e2e: another account' } }],
  ]
  const results = []
  for (const [method, p, opts] of probes) {
    const r = await call(ctxB, method, p, opts)
    results.push({ request: `${method} ${p.replace(ids.runA, '{A run}').replace(ids.tourRun, '{A tour run}').replace(ids.docA, '{A doc}').replace(ids.exec1, '{A #1}').replace(ids.exec2, '{A #2}').replace(ids.golden, '{A golden}').replace(ids.task2, '{A review}')}`, status: r.status })
  }
  const reviews = await call(ctxB, 'GET', `/api/reviews?runId=${ids.tourRun}`)
  results.push({ request: 'GET /api/reviews?runId={A tour run}', status: reviews.status, items: Array.isArray(reviews.body) ? reviews.body.length : null })
  const tele = await call(ctxB, 'GET', `/api/telemetry/summary?runId=${ids.tourRun}`)
  results.push({ request: 'GET /api/telemetry/summary?runId={A tour run}', status: tele.status, processed: tele.body?.documents?.processed ?? null })
  t.capture('json', 'Account B → account A ids', results)
  t.actual(`${results.slice(0, probes.length).filter((r) => r.status === 404).length}/${probes.length} calls with A's ids → 404; others: ${results.slice(0, probes.length).filter((r) => r.status !== 404).map((r) => `${r.request} → ${r.status}`).join('; ') || 'none'}`)
  const golden = results.find((r) => r.request.startsWith('GET /api/golden-sets/{A golden}/records'))
  if (golden?.status === 200) {
    const leaked = await call(ctxB, 'GET', `/api/golden-sets/${ids.golden}/records`)
    const unknown = await call(ctxB, 'GET', `/api/golden-sets/${crypto.randomUUID()}/records`)
    t.capture('json', 'GET /api/golden-sets/{A golden | random id}/records as B', { aGolden: { status: leaked.status, body: leaked.body }, randomId: { status: unknown.status, body: unknown.body } })
    t.actual(`GET /api/golden-sets/{A golden}/records as B → ${leaked.status} with ${Array.isArray(leaked.body) ? leaked.body.length : '?'} record(s); random id → ${unknown.status}`)
    t.check(Array.isArray(leaked.body) && leaked.body.length === 0, `B reads A's golden records: ${JSON.stringify(leaked.body).slice(0, 200)}`)
    t.note(`no golden record of A leaks, but /api/golden-sets/{id}/records answers ${leaked.status} [] for another account's set (and ${unknown.status} for an id that does not exist) instead of 404`)
  }
  const not404 = results.slice(0, probes.length).filter((r) => r.status !== 404)
  t.actual(`GET /api/reviews?runId={A tour run} → ${reviews.status}, ${Array.isArray(reviews.body) ? reviews.body.length : '?'} item(s); telemetry summary processed: ${tele.body?.documents?.processed ?? 0}`)
  t.check(reviews.status === 200 && reviews.body.length === 0, `B sees A's reviews: ${JSON.stringify(reviews.body)}`)
  t.check(!tele.body?.documents?.processed, `B's telemetry counts A's documents: ${tele.body?.documents?.processed}`)
  // nothing of A changed
  const a = await getJson(ctxA, `/api/runs/${ids.runA}`)
  t.actual(`Run A as A: "${a.name}", archived=${!!a.archivedAt}, ${a.documents.length} documents`)
  t.check(a.name === nameARenamed && !a.archivedAt && a.documents.length === 2, `run A changed: ${a.name} archived=${a.archivedAt} docs=${a.documents.length}`)
  t.check((await getJson(ctxA, `/api/reviews?executionId=${ids.exec2}`))[0]?.status === 'open', 'A\'s review was resolved by B')
  t.actual('Review of A\'s #2 still open')
  t.check(not404.length === 0, `not 404: ${not404.map((r) => `${r.request} → ${r.status}`).join('; ')}` +
    (golden?.status === 200 ? ' — BUG (planning/13 §4.4 "someone else\'s id is a 404"): GoldenEndpoints GET /{id}/records (backend/Cae.Backend/Endpoints/DocumentEndpoints.cs:143) never checks that the set exists for the caller; the GoldenRecord query filter only empties the list' : ''))
}, {
  shot: false,
  steps: ['As B, call 16 run/document/execution/golden/review endpoints (GET, PATCH, POST, DELETE) with account A\'s ids', 'GET /api/reviews?runId= and /api/telemetry/summary?runId= with A\'s "Welcome tour" run', 'As A, GET /api/runs/{A} and the review of #2'],
  expected: 'Every call with A\'s ids answers 404 (golden records of A never leak); B gets 200 with no reviews and no processed documents in telemetry; run A is unchanged (same name, not archived, 2 documents) and A\'s review of #2 is still open.',
})
await suite.step(pageB, 'B creates its own run with a document (A does not see it)', async (t) => {
  const run = await call(ctxB, 'POST', '/api/runs', { data: { name: `B's run ${stamp}` } })
  t.actual(`POST /api/runs as B → ${run.status}`)
  t.check(run.status === 200, `create → ${run.status}`)
  ids.runOfB = run.body.id
  const up = await call(ctxB, 'POST', `/api/runs/${ids.runOfB}/documents`, { multipart: { files: { name: PDF.one, mimeType: 'application/pdf', buffer: fs.readFileSync(path.join(DOCS, PDF.one)) } } })
  t.actual(`Upload of ${PDF.one} → ${up.status}`)
  t.check(up.status === 200 && up.body?.[0]?.id, `upload → ${up.status} ${JSON.stringify(up.body)}`)
  await pageB.reload()
  await ready(pageB)
  await waitFor(async () => (await docItems(pageB).count()) === 1, { timeout: 15_000, what: 'B\'s document' })
  t.actual('B\'s page shows 1 document')
  t.check((await call(ctxA, 'GET', `/api/runs/${ids.runOfB}`)).status === 404, 'A can open B\'s run')
  t.check(!(await getJson(ctxA, '/api/runs')).some((r) => r.id === ids.runOfB), 'B\'s run is in A\'s list')
  t.actual('As A: GET /api/runs/{B\'s run} → 404; B\'s run is not in A\'s GET /api/runs')
  t.note(`B's run ${ids.runOfB} with ${PDF.one} (the same file A has: two documents, isolated)`)
}, {
  steps: ['POST /api/runs as B', `POST ${PDF.one} into B's run`, 'Reload B\'s page', 'As A, GET /api/runs/{B\'s run} and /api/runs'],
  expected: `B's run is created (200) and the upload answers 200; B's page shows 1 document; A gets 404 for B's run and does not see it in its list.`,
})

// ------------------------------------------------------------------ 8. telemetry
suite.startSection('Telemetry by run and execution',
  'The telemetry window filters by run (its executions only) and by execution; the KPIs follow the filter and match the API.')
const kpiProcessed = async (page) => {
  const v = page.locator('.modal .kpi', { hasText: 'Documents processed' }).locator('.kpi-value')
  return (await v.count()) ? Number((await v.innerText()).replace(/[^\d]/g, '')) : NaN
}
await suite.step(pageA, 'Telemetry: filter by the "Welcome tour" run', async (t) => {
  await click(pageA.locator('[data-tour="telemetry"]'))
  const runSel = pageA.locator('select[data-action="telemetry-run"]')
  await waitFor(async () => (await runSel.locator(`option[value="${ids.tourRun}"]`).count()) === 1, { timeout: 15_000, what: 'the "Welcome tour" run in the filter' })
  const runOpts = await runSel.locator('option').evaluateAll((os) => os.map((o) => o.textContent))
  t.note(`run filter: ${runOpts.join(' | ')}`)
  await runSel.selectOption(ids.tourRun)
  const execOpts = await pageA.locator('select[data-action="telemetry-execution"] option').evaluateAll((os) => os.map((o) => ({ value: o.value, text: o.textContent ?? '' })))
  t.actual(`Execution filter: ${execOpts.map((o) => `"${o.text}"`).join(', ')}`)
  t.check(execOpts.length === 3 && execOpts.slice(1).every((o) => o.text.startsWith('Welcome tour · #')), `execution filter: ${JSON.stringify(execOpts.map((o) => o.text))}`)
  t.check(execOpts.some((o) => o.value === ids.exec1) && execOpts.some((o) => o.value === ids.exec2), 'the run\'s executions are not offered')
  const api = await getJson(ctxA, `/api/telemetry/summary?runId=${ids.tourRun}`)
  await waitFor(async () => (await kpiProcessed(pageA)) === api.documents.processed, { timeout: 15_000, what: `"Documents processed" = ${api.documents.processed}` })
  t.actual(`"Documents processed": UI ${await kpiProcessed(pageA)}, API ${api.documents.processed}`)
  t.note(`run "Welcome tour": ${api.documents.processed} documents processed (API and UI); executions offered: ${execOpts.slice(1).map((o) => o.text).join(' | ')}`)
  ids.teleRun = api.documents.processed
}, {
  steps: ['Open the telemetry window', 'Pick the "Welcome tour" run in the run filter', 'Read the execution filter options', 'GET /api/telemetry/summary?runId={Welcome tour}'],
  expected: 'The execution filter offers only the run\'s executions #1 and #2 ("Welcome tour · #…") after the "all" option; the "Documents processed" KPI equals the API summary for the run.',
})
await suite.step(pageA, 'Telemetry: the execution filter shows the same time as the Executions selector', async (t) => {
  const opt = await pageA.locator(`select[data-action="telemetry-execution"] option[value="${ids.exec1}"]`).textContent()
  const shown = opt.split(' · ')[2]
  const tele = (await getJson(ctxA, '/api/telemetry/runs')).find((r) => r.id === ids.exec1)
  const run = (await getJson(ctxA, `/api/runs/${ids.tourRun}`)).executions.find((e) => e.id === ids.exec1)
  t.capture('json', 'createdAt of execution #1 as the API returns it', { 'GET /api/telemetry/runs': tele?.createdAt, 'GET /api/runs/{id} executions': run?.createdAt })
  t.note(`execution #1: Executions selector "${ids.exec1Shown}" · telemetry filter "${shown}" (browser time zone ${await pageA.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)})`)
  t.actual(`Execution #1 time: Executions selector "${ids.exec1Shown}", telemetry filter "${shown}"; API createdAt "${tele?.createdAt}"`)
  t.check(shown === ids.exec1Shown,
    `BUG: the telemetry execution filter shows "${shown}" for execution #1, the Executions selector "${ids.exec1Shown}": the API sends UTC times without "Z" ("${tele?.createdAt}") ` +
    'and frontend/src/components/TelemetryModal.tsx:49 (executions option) parses them with new Date() as local time instead of parseUtc() like Dashboard.tsx')
}, {
  steps: ['Read the execution #1 option of the telemetry execution filter', 'GET /api/telemetry/runs and /api/runs/{Welcome tour} (createdAt of #1)', 'Compare with the time shown by the Executions selector'],
  expected: 'The telemetry filter shows the same time for execution #1 as the Executions selector (both in the browser time zone).',
})
await suite.step(pageA, 'Telemetry: filter by execution #1', async (t) => {
  await pageA.locator('select[data-action="telemetry-execution"]').selectOption(ids.exec1)
  const api = await getJson(ctxA, `/api/telemetry/summary?executionId=${ids.exec1}`)
  await waitFor(async () => (await kpiProcessed(pageA)) === api.documents.processed, { timeout: 15_000, what: `"Documents processed" = ${api.documents.processed}` })
  t.actual(`"Documents processed": UI ${await kpiProcessed(pageA)}, API ${api.documents.processed} (whole run: ${ids.teleRun}); model calls ${api.usage?.total?.calls ?? 0}`)
  t.check(api.documents.processed === 3, `execution #1: ${api.documents.processed} documents`)
  t.check(api.documents.processed < ids.teleRun, `execution (${api.documents.processed}) is not a part of the run (${ids.teleRun})`)
  t.check((api.usage.total.calls ?? 0) === 0, `the demo execution has model calls: ${JSON.stringify(api.usage.total)}`)
  t.note(`execution #1: ${api.documents.processed} documents processed, ${api.usage.total.calls ?? 0} model calls`)
}, {
  steps: ['Pick execution #1 in the telemetry execution filter', 'GET /api/telemetry/summary?executionId={#1}'],
  expected: '"Documents processed" equals the API summary: 3 documents, fewer than the whole run, with 0 model calls (demo execution).',
})
await suite.step(pageA, 'Telemetry: run A (never executed) has nothing', async (t) => {
  const runSel = pageA.locator('select[data-action="telemetry-run"]')
  const hasA = await runSel.locator(`option[value="${ids.runA}"]`).count()
  t.note(hasA ? 'run A is offered in the run filter' : 'run A (no executions) is not offered in the run filter')
  const api = await getJson(ctxA, `/api/telemetry/summary?runId=${ids.runA}`)
  t.actual(`Run A offered in the run filter: ${hasA ? 'yes' : 'no'}; GET /api/telemetry/summary?runId={A} processed: ${api.documents.processed ?? 0}`)
  t.check(!api.documents.processed, `run A: ${api.documents.processed} documents processed`)
  await runSel.selectOption('')
  await waitFor(async () => (await pageA.locator('select[data-action="telemetry-execution"] option').count()) >= 3, { timeout: 10_000, what: 'all executions offered again' })
  t.actual(`Run filter cleared: ${await pageA.locator('select[data-action="telemetry-execution"] option').count()} execution options`)
}, {
  steps: ['Look for run A in the telemetry run filter', 'GET /api/telemetry/summary?runId={A}', 'Clear the run filter'],
  expected: 'Run A (never executed) has no processed documents in the API summary; clearing the run filter offers all executions again (at least 3 options).',
})
await closeModal(pageA)

// ------------------------------------------------------------------ 9. delete the account
suite.startSection('Delete the account',
  'Account → Delete account asks for the password, deletes everything the account owns and returns to the sign-in page; the account can no longer sign in. The other account is untouched.')
await suite.step(pageA, 'Delete account: a wrong password is refused', async (t) => {
  await openAccount(pageA, 'delete')
  const section = pageA.locator('.modal .account-section')
  t.actual(`Warning "This can’t be undone." shown: ${(await section.innerText()).includes('This can’t be undone.') ? 'yes' : 'no'}`)
  t.check((await section.innerText()).includes('This can’t be undone.'), 'no warning')
  await section.locator('input[autocomplete="current-password"]').fill('surely not my password')
  await click(section.locator('button[type=submit]'))
  await section.locator('.error-text').waitFor({ timeout: 15_000 })
  t.actual(`Error shown: "${(await section.locator('.error-text').innerText()).trim()}"`)
  t.check((await section.locator('.error-text').innerText()).includes('The password is incorrect.'), `message: ${await section.locator('.error-text').innerText()}`)
  t.check((await getJson(ctxA, '/api/auth/me')).authenticated, 'signed out after a wrong password')
  t.actual('GET /api/auth/me → still authenticated')
}, {
  steps: ['Open Your account → Delete account', 'Fill a wrong password', 'Click the delete button'],
  expected: 'The tab warns "This can’t be undone."; the wrong password is refused with "The password is incorrect." and the account stays signed in.',
})
await suite.step(pageA, 'Delete account with the password: back to the sign-in page', async (t) => {
  const section = pageA.locator('.modal .account-section')
  for (let i = 0; i < 4; i++) {
    await section.locator('input[autocomplete="current-password"]').fill(pwA)
    // The wrong-password error of the previous step is still shown: wait for this request's answer, not for the page.
    const [res] = await Promise.all([
      pageA.waitForResponse((r) => r.url().endsWith('/api/auth/account') && r.request().method() === 'DELETE', { timeout: 30_000 }),
      click(section.locator('button[type=submit]')),
    ])
    if (res.ok()) {
      t.actual(`DELETE /api/auth/account → ${res.status()}`)
      break
    }
    const body = await res.json().catch(() => ({}))
    if (res.status() === 429) { await sleep(61_000); continue }
    throw new Error(`delete refused: ${res.status()} ${body.message ?? body.error ?? ''}`)
  }
  await auth(pageA).waitFor()
  t.actual(`Page title: "${await authTitle(pageA)}"`)
  t.check(await authTitle(pageA) === 'Sign in to Mantis', `title: ${await authTitle(pageA)}`)
  t.check((await getJson(ctxA, '/api/auth/me')).authenticated === false, 'still signed in')
  t.actual('GET /api/auth/me → authenticated=false')
}, {
  steps: ['Fill the current password in Delete account', 'Click the delete button (retried after a minute if rate limited)'],
  expected: 'DELETE /api/auth/account succeeds; the "Sign in to Mantis" page is shown and /api/auth/me answers authenticated=false.',
})
await suite.step(pageA, 'Signing in again fails', async (t) => {
  await fillSignIn(pageA, A.email, pwA)
  const err = await submitAuth(pageA)
  t.actual(`Error shown: "${err}"`)
  t.check(err.includes('Email or password is incorrect.'), `message: "${err}"`)
  t.check(await pageA.locator('header.titlebar').count() === 0, 'signed in after deletion')
  t.actual('Still on the sign-in page (no workspace)')
}, {
  steps: ['Fill the email and the last password of the deleted account A', 'Submit the sign-in form'],
  expected: 'The sign-in is refused with "Email or password is incorrect."; no workspace opens.',
})
await suite.step(pageB, 'Account B is unchanged (its run and document); A\'s data is gone', async (t) => {
  t.check((await getJson(ctxB, '/api/auth/me')).authenticated, 'B was signed out')
  const runs = await getJson(ctxB, '/api/runs')
  t.actual(`B signed in; GET /api/runs as B: ${JSON.stringify(runs.map((r) => [r.name, r.documents]))}`)
  t.check(runs.length === 1 && runs[0].id === ids.runOfB && runs[0].documents === 1, `B's runs: ${JSON.stringify(runs.map((r) => [r.name, r.documents]))}`)
  const docs = await getJson(ctxB, `/api/runs/${ids.runOfB}/documents`)
  const content = await call(ctxB, 'GET', `/api/documents/${docs[0]?.id}/content`)
  t.actual(`B's document ${docs[0]?.fileName}: content → ${content.status}`)
  t.check(content.status === 200, `B's document content → ${content.status} (the blob shared with A's copy must survive)`)
  await pageB.reload()
  await ready(pageB)
  await waitFor(async () => (await docItems(pageB).count()) === 1, { timeout: 15_000, what: 'B\'s document' })
  for (const p of [`/api/runs/${ids.runA}`, `/api/executions/${ids.exec1}`]) t.check((await call(ctxB, 'GET', p)).status === 404, `${p} is not 404`)
  t.actual('B\'s page shows 1 document; GET /api/runs/{A} and /api/executions/{A #1} → 404')
  t.note(`B: ${runs[0].name} · ${docs.map((d) => d.fileName).join(', ')} (content ${content.status})`)
}, {
  steps: ['GET /api/auth/me and /api/runs as B', 'GET the content of B\'s document', 'Reload B\'s page', 'GET run A and execution #1 of A as B'],
  expected: `B is still signed in with its 1 run holding 1 document; the document content answers 200 (the file shared with A's copy survives); B's page shows 1 document; A's run and execution answer 404.`,
})

suite.finish()
await browser.close()
const steps = suite.data.sections.flatMap((s) => s.steps)
const count = (st) => steps.filter((s) => s.status === st).length
console.log(`\n${count('pass')}/${steps.length} passed, ${count('warn')} warning(s), ${count('fail')} failed`)
