import { useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { effectivePipelineMode, useUi, type PipelineMode } from '../store'
import type { Me } from '../types'
import { Modal } from './common'
import { t } from '../i18n'
import { stageLabel } from '../reviewText'

/** Title/summary/tip come from `settings.<key>Title|Summary|Tip`. */
const PROFILES: { id: string; key: string }[] = [
  { id: 'case', key: 'profileCase' },
  { id: 'production', key: 'profileProduction' },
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

const MODES: { id: PipelineMode; key: string }[] = [
  { id: 'hybrid', key: 'modeHybrid' },
  { id: 'copilot', key: 'modeCopilot' },
]

function ModelSelect({ value, onChange, options, defaultLabel, disabled, label }: {
  value: string; onChange: (v: string) => void; options: string[]; defaultLabel: string; disabled?: boolean; label: string
}) {
  const opts = value && !options.includes(value) ? [value, ...options] : options
  return (
    <select className="model-select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} aria-label={label}>
      <option value="">{t('settings.default', { label: defaultLabel })}</option>
      {opts.map((m) => <option key={m} value={m}>{m}</option>)}
    </select>
  )
}

interface StageProps { name: string; kind: 'local' | 'copilot' | 'rules'; engine: ReactNode; tip: string; note?: string; dim?: boolean }

function Stage({ name, kind, engine, tip, note, dim }: StageProps) {
  const badge = { local: t('settings.kindLocal'), copilot: 'Copilot', rules: t('settings.kindRules') }[kind]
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
  const { settingsOpen, setSettingsOpen, useCopilot, setUseCopilot, policyProfile, setPolicyProfile, pipelineMode: savedMode, setPipelineMode,
    models, setModel } = useUi()
  const me = useQuery<Me>({ queryKey: ['me'], queryFn: api.me, enabled: settingsOpen })
  const status = useQuery({ queryKey: ['status'], queryFn: api.status, enabled: settingsOpen })
  if (!settingsOpen) return null
  const pipelineMode = effectivePipelineMode(savedMode, status.data?.models)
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
      disabled={!canCopilot || disabled} label={t('settings.stepModel', { step })} />
  )

  return (
    <Modal wide icon="settings-gear" title={t('docs.runSettings')} onClose={() => setSettingsOpen(false)}
      footer={<button className="btn primary" onClick={() => setSettingsOpen(false)}>{t('settings.done')}</button>}>
      <div className="small muted">{t('settings.intro')}</div>

      <div className="section-label">{t('settings.sectionPipeline')}</div>
      <div className="choice-cards" role="radiogroup" aria-label={t('settings.pipelineMode')}>
        {MODES.map((m) => {
          const noLocal = m.id === 'hybrid' && noLocalModels
          const blocked = (m.id === 'copilot' && !canCopilot) || noLocal
          return (
            <label key={m.id} className={`choice-card ${pipelineMode === m.id ? 'active' : ''} ${blocked ? 'disabled' : ''}`}
              title={noLocal ? t('settings.notAvailableNoLocal')
                : blocked ? t('settings.signInFirst') : ''}>
              <input type="radio" name="mode" value={m.id} checked={pipelineMode === m.id} disabled={blocked} onChange={() => setPipelineMode(m.id)} />
              <span>
                <span className="row" style={{ gap: 6 }}><strong>{t(`settings.${m.key}Title`)}</strong><Tip text={t(`settings.${m.key}Tip`)} /></span>
                <span className="small muted">{t(`settings.${m.key}Summary`)}</span>
              </span>
            </label>
          )
        })}
      </div>
      {noLocalModels && <div className="small muted"><i className="codicon codicon-info" /> {t('settings.noLocalBefore')}<span className="mono">-Models Copilot</span>{t('settings.noLocalAfter')}</div>}
      {copilotOnly && !canCopilot && <div className="error-text">{t('settings.copilotOnlyNeedsSignIn')}</div>}

      <div className="pipeline" aria-label={t('settings.pipelineDiagram')}>
        <Stage name={stageLabel('parse')} kind="local" engine="pypdfium2 · RapidOCR"
          tip={t('settings.tipParse')} />
        {copilotOnly ? (
          <Stage name={stageLabel('classify')} kind="copilot" engine={copilotSelect('classify')} note={t('settings.keywordGuard')}
            tip={t('settings.tipClassifyCopilot')} />
        ) : (
          <Stage name={stageLabel('classify')} kind="local" engine={`Laya ${worker?.laya?.model ?? 'multilingual'}`} note={t('settings.keywordGuard')}
            tip={t('settings.tipClassifyLocal')} />
        )}
        {copilotOnly ? (
          <Stage name={stageLabel('extract')} kind="copilot" engine={copilotSelect('extract')}
            tip={t('settings.tipExtractCopilot')} />
        ) : (
          <Stage name={stageLabel('extract')} kind="local" engine={
            <ModelSelect value={models.local_extract} onChange={(v) => setModel('local_extract', v)} options={ollamaModels}
              defaultLabel={ollamaDefault} label={t('settings.localExtractionModel')} />}
            tip={t('settings.tipExtractLocal')} />
        )}
        <Stage name={stageLabel('validate')} kind="rules" engine={t('settings.engineValidate')}
          tip={t('settings.tipValidate')} />
        <Stage name={stageLabel('investigate')} kind="copilot" engine={copilotSelect('investigate', !useCopilot)} dim={!useCopilot}
          note={useCopilot ? t('settings.onlyUncertain') : t('settings.investigateOff')}
          tip={t('settings.tipInvestigate')} />
        <Stage name={stageLabel('route')} kind="rules" engine={t('settings.engineRoute')}
          tip={t('settings.tipRoute')} />
      </div>

      <div className="section-label">{t('settings.sectionAi')}</div>
      <Setting title={t('settings.copilotDoubleCheck')}
        tip={t('settings.copilotDoubleCheckTip')}
        description={canCopilot
          ? (useCopilot ? t('settings.copilotOn') : t('settings.copilotOff'))
          : t('settings.signInToEnable')}>
        <label className="switch" title={canCopilot ? '' : t('settings.signInFirst')}>
          <input type="checkbox" checked={useCopilot && canCopilot} disabled={!canCopilot} onChange={(e) => setUseCopilot(e.target.checked)} />
          <span className="slider" />
        </label>
      </Setting>

      <div className="section-label">{t('settings.sectionValidation')}</div>
      <Setting title={t('settings.rulesProfile')}
        tip={t('settings.rulesProfileTip')}
        description={t('settings.rulesProfileDesc')} />
      <div className="choice-cards" role="radiogroup" aria-label={t('settings.rulesProfile')}>
        {PROFILES.map((p) => (
          <label key={p.id} className={`choice-card ${policyProfile === p.id ? 'active' : ''}`}>
            <input type="radio" name="policy" value={p.id} checked={policyProfile === p.id} onChange={() => setPolicyProfile(p.id)} />
            <span>
              <span className="row" style={{ gap: 6 }}><strong>{t(`settings.${p.key}Title`)}</strong><Tip text={t(`settings.${p.key}Tip`)} /></span>
              <span className="small muted">{t(`settings.${p.key}Summary`)}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="section-label">{t('settings.sectionAssistants')}</div>
      <Setting title={t('settings.chatModel')}
        tip={t('settings.chatModelTip')}
        description={t('settings.chatModelDesc')}>
        {copilotSelect('chat')}
      </Setting>
      <Setting title={t('settings.reviewModel')}
        tip={t('settings.reviewModelTip')}
        description={t('settings.reviewModelDesc')}>
        {copilotSelect('review')}
      </Setting>
    </Modal>
  )
}
