import { useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { useUi, type PipelineMode } from '../store'
import type { Me } from '../types'
import { Modal } from './common'

const PROFILES: { id: string; title: string; summary: string; tip: string }[] = [
  {
    id: 'case',
    title: 'Test data (case)',
    summary: 'For the sample notices. CNPJ/ISIN check digits are informational.',
    tip: 'Use with the synthetic sample batch. Its CNPJs and ISINs are made up, so their check digits always fail: here those checks are listed as minor notes and never block approval. Thresholds: field 90%, classification 90%, OCR line 90%.',
  },
  {
    id: 'production',
    title: 'Real data (production)',
    summary: 'Invalid CNPJ/ISIN check digits block approval; stricter thresholds.',
    tip: 'Use with real notices. An invalid ISIN check digit is blocking and an invalid CNPJ is a major issue, so the document goes to human review. Thresholds: field 90%, classification 92%, OCR line 92%, issuer-name match 95%.',
  },
]

/** Explanation shown on hover/focus of the (i) icon, rendered in a fixed layer so the modal never clips or scrolls it. */
function Tip({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; above: boolean } | null>(null)
  const show = () => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    const width = 320
    const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8)
    const above = r.top > window.innerHeight / 2
    setPos({ left, top: above ? r.top - 8 : r.bottom + 8, above })
  }
  return (
    <span ref={ref} className="tip" tabIndex={0} aria-label={text} onMouseEnter={show} onMouseLeave={() => setPos(null)} onFocus={show} onBlur={() => setPos(null)}>
      <i className="codicon codicon-info" />
      {pos && createPortal(
        <div role="tooltip" className={`tip-bubble ${pos.above ? 'above' : ''}`} style={{ left: pos.left, top: pos.top }}>{text}</div>,
        document.body,
      )}
    </span>
  )
}

function Setting({ title, tip, description, children }: { title: string; tip: string; description: ReactNode; children?: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting-text">
        <div className="row" style={{ gap: 6 }}><strong>{title}</strong><Tip text={tip} /></div>
        <div className="small muted">{description}</div>
      </div>
      {children && <div className="setting-control">{children}</div>}
    </div>
  )
}

const MODES: { id: PipelineMode; title: string; summary: string; tip: string }[] = [
  {
    id: 'hybrid',
    title: 'Hybrid (local + Copilot)',
    summary: 'Laya classifies and Ollama extracts on this machine; Copilot only double-checks uncertain documents.',
    tip: 'Cheapest: classification and extraction run on local models at no cost, and Copilot is called only for documents with low confidence, rule issues or scans. Needs Ollama running with the extraction model pulled.',
  },
  {
    id: 'copilot',
    title: 'Copilot only',
    summary: 'Copilot classifies, extracts and double-checks. No Laya or Ollama; RapidOCR still reads scans.',
    tip: 'Every document uses 2 Copilot calls (classify + extract), plus the double-check when uncertain. Copilot reports its own confidence (no token probabilities), so it is capped at 90% unless a rule corroborates the value; every value must still be found in the document. Needs a Copilot sign-in.',
  },
]

function ModelSelect({ value, onChange, options, defaultLabel, disabled, label }: {
  value: string; onChange: (v: string) => void; options: string[]; defaultLabel: string; disabled?: boolean; label: string
}) {
  const opts = value && !options.includes(value) ? [value, ...options] : options
  return (
    <select className="model-select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      <option value="">Default ({defaultLabel})</option>
      {opts.map((m) => <option key={m} value={m}>{m}</option>)}
    </select>
  )
}

interface StageProps { name: string; kind: 'local' | 'copilot' | 'rules'; engine: ReactNode; tip: string; note?: string; dim?: boolean }

function Stage({ name, kind, engine, tip, note, dim }: StageProps) {
  const badge = { local: 'Local', copilot: 'Copilot', rules: 'Rules' }[kind]
  return (
    <div className={`pipe-stage ${kind} ${dim ? 'dim' : ''}`}>
      <div className="row" style={{ gap: 6 }}><strong className="grow">{name}</strong><Tip text={tip} /></div>
      <span className={`pipe-kind ${kind}`}>{badge}</span>
      <div className="pipe-engine">{engine}</div>
      {note && <div className="small muted">{note}</div>}
    </div>
  )
}

export default function SettingsModal() {
  const { settingsOpen, setSettingsOpen, useCopilot, setUseCopilot, policyProfile, setPolicyProfile, pipelineMode, setPipelineMode,
    models, setModel } = useUi()
  const me = useQuery<Me>({ queryKey: ['me'], queryFn: api.me, enabled: settingsOpen })
  const status = useQuery({ queryKey: ['status'], queryFn: api.status, enabled: settingsOpen })
  if (!settingsOpen) return null
  const canCopilot = !!me.data?.authenticated && !!me.data?.copilot?.ok
  const copilotModels = me.data?.copilot?.models ?? []
  const worker = status.data?.worker
  const ollamaModels = worker?.ollama_models ?? []
  const preferred = (worker?.copilot_preference ?? []).find((m) => copilotModels.includes(m)) ?? 'auto'
  const ollamaDefault = worker?.model ?? 'llama3.1:8b'
  const copilotOnly = pipelineMode === 'copilot'
  const noLocalModels = status.data?.models === 'Copilot'
  const copilotSelect = (step: 'classify' | 'extract' | 'investigate' | 'chat' | 'review', disabled = false) => (
    <ModelSelect value={models[step]} onChange={(v) => setModel(step, v)} options={copilotModels} defaultLabel={preferred}
      disabled={!canCopilot || disabled} label={`${step} model`} />
  )

  return (
    <Modal wide icon="settings-gear" title="Run settings" onClose={() => setSettingsOpen(false)}
      footer={<button className="btn primary" onClick={() => setSettingsOpen(false)}>Done</button>}>
      <div className="small muted">These settings apply to the next run you start (and to the chat / review assistant). They are remembered in this browser.</div>

      <div className="section-label">Pipeline</div>
      <div className="choice-cards" role="radiogroup" aria-label="Pipeline mode">
        {MODES.map((m) => {
          const noLocal = m.id === 'hybrid' && noLocalModels
          const blocked = (m.id === 'copilot' && !canCopilot) || noLocal
          return (
            <label key={m.id} className={`choice-card ${pipelineMode === m.id ? 'active' : ''} ${blocked ? 'disabled' : ''}`}
              title={noLocal ? 'Not available: this environment was started without local models (start.ps1 -Models Copilot)'
                : blocked ? 'Sign in to Copilot first' : ''}>
              <input type="radio" name="mode" value={m.id} checked={pipelineMode === m.id} disabled={blocked} onChange={() => setPipelineMode(m.id)} />
              <span>
                <span className="row" style={{ gap: 6 }}><strong>{m.title}</strong><Tip text={m.tip} /></span>
                <span className="small muted">{m.summary}</span>
              </span>
            </label>
          )
        })}
      </div>
      {noLocalModels && <div className="small muted"><i className="codicon codicon-info" /> This environment was started without local models (<span className="mono">-Models Copilot</span>): only the Copilot-only pipeline is available.</div>}
      {copilotOnly && !canCopilot && <div className="error-text">Copilot-only mode needs a Copilot sign-in: runs will be rejected until you sign in.</div>}

      <div className="pipeline" aria-label="Pipeline diagram">
        <Stage name="Parse / OCR" kind="local" engine="pypdfium2 · RapidOCR"
          tip="Reads the PDF text layer with pypdfium2; scanned pages are read by RapidOCR, a small local OCR model. The same in both modes." />
        {copilotOnly ? (
          <Stage name="Classify" kind="copilot" engine={copilotSelect('classify')} note="+ keyword guard"
            tip="Copilot decides the event type from the body text and reports its confidence (capped at 90% unless the legal/tax keyword markers agree). The deterministic keyword guard still lowers the confidence when it disagrees." />
        ) : (
          <Stage name="Classify" kind="local" engine={`Laya ${worker?.laya?.model ?? 'multilingual'}`} note="+ keyword guard"
            tip="Laya, a local decision model, picks the event type with a calibrated probability. Legal/tax keyword markers cross-check it and set the label when Laya is unsure. No model to choose: Laya has one multilingual checkpoint." />
        )}
        {copilotOnly ? (
          <Stage name="Extract" kind="copilot" engine={copilotSelect('extract')}
            tip="Copilot copies every field verbatim from the document (scanned pages are attached as images) with a self-reported confidence capped at 90%. Values not found in the document are rejected." />
        ) : (
          <Stage name="Extract" kind="local" engine={
            <ModelSelect value={models.local_extract} onChange={(v) => setModel('local_extract', v)} options={ollamaModels}
              defaultLabel={ollamaDefault} label="local extraction model" />}
            tip="An Ollama model on this machine copies every field verbatim; its token probabilities become the confidence. Only models already pulled in Ollama are listed (ollama pull <model> to add more)." />
        )}
        <Stage name="Validate" kind="rules" engine="Rules + golden records"
          tip="Deterministic checks: dates, amounts (gross × IRRF = net), ratios, identifiers and the golden records. No model involved." />
        <Stage name="Investigate" kind="copilot" engine={copilotSelect('investigate', !useCopilot)} dim={!useCopilot}
          note={useCopilot ? 'only uncertain documents' : 'off (double-check disabled)'}
          tip="Copilot re-reads uncertain documents with validation tools and confirms or corrects values with quotes, which are re-verified by code." />
        <Stage name="Route" kind="rules" engine="Policy thresholds"
          tip="Decides auto-approved / approved with notes / human review from the confidences and rule results. No model involved." />
      </div>

      <div className="section-label">AI</div>
      <Setting title="Copilot double-check"
        tip="When a document has low-confidence values, a rule issue, a title/body conflict or is a scanned page, Copilot re-reads it with the validation tools (document search, golden-record lookup, date/amount checks, B3 calendar) and confirms or corrects each value with a quote from the document. Quotes are re-verified by code, and a failed blocking rule can never be overridden. Uses AI credits (see Telemetry). When off, those documents go straight to human review."
        description={canCopilot
          ? (useCopilot ? 'On: uncertain documents are re-checked by Copilot before reaching a person.' : 'Off: uncertain documents go straight to human review.')
          : 'Sign in to Copilot (right panel) to enable it.'}>
        <label className="switch" title={canCopilot ? '' : 'Sign in to Copilot first'}>
          <input type="checkbox" checked={useCopilot && canCopilot} disabled={!canCopilot} onChange={(e) => setUseCopilot(e.target.checked)} />
          <span className="slider" />
        </label>
      </Setting>

      <div className="section-label">Validation</div>
      <Setting title="Rules profile"
        tip="Sets the confidence thresholds and how strict each validation rule is (blocking, major or minor). Defined in ai-worker/config/policy.yaml."
        description="How strict the validation rules are." />
      <div className="choice-cards" role="radiogroup" aria-label="Rules profile">
        {PROFILES.map((p) => (
          <label key={p.id} className={`choice-card ${policyProfile === p.id ? 'active' : ''}`}>
            <input type="radio" name="policy" value={p.id} checked={policyProfile === p.id} onChange={() => setPolicyProfile(p.id)} />
            <span>
              <span className="row" style={{ gap: 6 }}><strong>{p.title}</strong><Tip text={p.tip} /></span>
              <span className="small muted">{p.summary}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="section-label">Assistants</div>
      <Setting title="Chat model"
        tip="Copilot model used by the run chat (right panel → Chat), which answers questions about the processed documents."
        description="Answers questions about a run.">
        {copilotSelect('chat')}
      </Setting>
      <Setting title="Review assistant model"
        tip="Copilot model used in the human review modal to turn your instruction (e.g. 'the payment date is 17/07/2026') into a proposal you confirm."
        description="Turns your fix into a proposal in the review modal.">
        {copilotSelect('review')}
      </Setting>
    </Modal>
  )
}
