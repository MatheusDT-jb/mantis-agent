// Test harness: named sections and steps, a screenshot per step, failures recorded without stopping the run.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.dirname(fileURLToPath(import.meta.url))
export const REPO = path.resolve(ROOT, '..')
export const RESULTS = path.join(ROOT, 'results')
export const SHOTS = path.join(RESULTS, 'shots')

/** The three parts of the report (planning: web application, the mantis command line, the MCP server). */
export const AREAS = ['Application', 'CLI', 'MCP']

/** Tokens, codes and passwords never reach the results or the report. */
export function redact(text) {
  return String(text ?? '')
    .replace(/cae_pat_[A-Za-z0-9_-]+/g, 'cae_pat_••••')
    .replace(/github_pat_[A-Za-z0-9_]+/g, 'github_pat_••••')
    .replace(/\bgh[opsu]_[A-Za-z0-9]{20,}/g, 'gh?_••••')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g, '$1••••')
    .replace(/("(?:access_token|refresh_token|id_token|device_code|password|token|content_base64|data_b64)"\s*:\s*")[^"]{8,}"/g, '$1••••"')
}

export class Suite {
  /** `area`: Application | CLI | MCP (the report's top-level sections). */
  constructor(id, title, { area = 'Application' } = {}) {
    this.id = id
    this.file = path.join(RESULTS, `${id}.json`)
    fs.mkdirSync(SHOTS, { recursive: true })
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { id, title, startedAt: new Date().toISOString(), sections: [] }
    this.data.title = title
    this.data.area = area
    this.section = null
    // Next screenshot index = highest one already used (sections can be replaced, so counting steps could collide)
    this.n = Math.max(0, ...this.data.sections.flatMap((s) => s.steps.map((x) => Number((x.screenshot ?? '').match(/-(\d+)\.jpg$/)?.[1] ?? 0))))
  }

  startSection(title, description = '') {
    this.section = { title, description, steps: [] }
    this.data.sections.push(this.section)
    this.save()
    console.log(`\n== ${title}`)
  }

  /**
   * Run one step. `fn` receives a context with `check(cond, msg)` (hard), `warn(cond, msg)` (soft), `note(msg)` and
   * `capture(kind, title, content)` (kind: terminal | json | text; a transcript shown in the report, secrets redacted).
   * The report shows each step as Steps → Expected → Actual → Evidence:
   *   `steps` (option, or `t.do(text)` at run time): what is done, in order;
   *   `expected` (option, or `t.expect(text)`): the result that should be observed;
   *   `t.actual(text)`: what was observed (values read during the step). On a failure the error is the actual result.
   * A screenshot of `page` is taken after the step (`page` null or `shot: false`: none; `shot: locator`: that element).
   */
  async step(page, name, fn, { shot = true, fullPage = false, steps = [], expected } = {}) {
    const step = { name, status: 'pass', notes: [], startedAt: new Date().toISOString(), steps: [...steps], expected: expected ?? null, actual: [], checks: 0 }
    this.section.steps.push(step)
    const t0 = Date.now()
    const ctx = {
      check: (cond, msg) => { step.checks++; if (!cond) throw new Error(msg) },
      warn: (cond, msg) => { step.checks++; if (!cond) { step.status = step.status === 'fail' ? 'fail' : 'warn'; step.notes.push(`⚠ ${msg}`) } },
      note: (msg) => step.notes.push(redact(msg)),
      do: (text) => step.steps.push(redact(text)),
      expect: (text) => { step.expected = redact(text) },
      actual: (text) => step.actual.push(redact(text)),
      capture: (kind, title, content) => {
        const text = redact(typeof content === 'string' ? content : JSON.stringify(content, null, 2))
        ;(step.captures ??= []).push({ kind, title, content: text.length > 20_000 ? `${text.slice(0, 20_000)}\n… (${text.length - 20_000} more characters)` : text })
      },
    }
    try {
      await fn(ctx)
    } catch (e) {
      step.status = 'fail'
      step.error = redact((e && e.message ? e.message : String(e)).split('\n').slice(0, 6).join('\n'))
    }
    step.durationMs = Date.now() - t0
    if (shot && page) {
      try {
        const file = `${this.id}-${String(++this.n).padStart(3, '0')}.jpg`
        const target = shot === true ? page : shot
        await target.screenshot({ path: path.join(SHOTS, file), type: 'jpeg', quality: 72, fullPage: shot === true && fullPage, timeout: 15000 })
        step.screenshot = file
      } catch (e) {
        step.notes.push(`(screenshot failed: ${e.message.split('\n')[0]})`)
      }
    }
    const icon = step.status === 'pass' ? '✔' : step.status === 'warn' ? '⚠' : '✘'
    console.log(`${icon} ${name} (${step.durationMs} ms)${step.error ? ' — ' + step.error.split('\n')[0] : ''}`)
    this.save()
    return step.status !== 'fail'
  }

  finish() {
    this.data.finishedAt = new Date().toISOString()
    this.save()
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2))
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Poll `fn` until it returns a truthy value or the timeout expires. */
export async function waitFor(fn, { timeout = 60_000, interval = 1000, what = 'condition' } = {}) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn()
      if (last) return last
    } catch { /* retry */ }
    await sleep(interval)
  }
  throw new Error(`Timed out after ${Math.round(timeout / 1000)} s waiting for ${what}`)
}

/**
 * The app opens the welcome tour on the first visit and follows the browser language (pt-BR Edge → Portuguese).
 * The functional suites select by English labels, so they start in English with the tour already dismissed
 * (only when nothing was chosen yet: a language picked during the run is kept across reloads).
 */
export const englishNoTour = (context) => context.addInitScript(() => {
  if (!localStorage.getItem('cae.tourDone')) localStorage.setItem('cae.tourDone', '1')
  if (!localStorage.getItem('cae.lang')) localStorage.setItem('cae.lang', 'en')
})

/** Click without Playwright's stability wait (the status bar polls and re-renders the header continuously). */
export const click = (locator) => locator.click({ force: true, timeout: 10_000 })
export const press = (locator) => locator.dispatchEvent('click')

/** The Mantis account the suites use: created on first use. */
export const E2E_ACCOUNT = { name: 'E2E Tester', email: 'e2e@mantis.test', password: 'mantis end to end test account' }

/** Visible Edge by default (the suites were written to be watched); HEADLESS=1 runs it in the background. */
export const HEADLESS = process.env.HEADLESS === '1'

/**
 * Every screen needs a Mantis account (planning/12): signs in through the API in `context`, so the browser pages of
 * that context share the session cookie. The account is created the first time.
 */
export async function signIn(context, base, account = E2E_ACCOUNT) {
  const headers = { 'X-CAE-Client': 'web' }
  const url = (p) => new URL(p, base).toString()
  let r = await context.request.post(url('/api/auth/login'), { headers, data: { email: account.email, password: account.password } })
  if (r.status() === 401) r = await context.request.post(url('/api/auth/signup'), { headers, data: { ...account, lang: 'en' } })
  if (!r.ok()) throw new Error(`e2e sign-in failed: ${r.status()} ${await r.text()}`)
  return r.json()
}

/** Links GitHub (Copilot) to the signed-in account with a fine-grained token. */
export const linkGitHub = (context, base, token) =>
  context.request.post(new URL('/api/github/pat', base).toString(), { headers: { 'X-CAE-Client': 'web' }, data: { token } })

export const unlinkGitHub = (context, base) =>
  context.request.post(new URL('/api/github/unlink', base).toString(), { headers: { 'X-CAE-Client': 'web' } })
