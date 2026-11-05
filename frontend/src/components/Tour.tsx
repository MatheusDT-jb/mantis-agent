import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { addStrings, t } from '../i18n'
import { useUi } from '../store'
import { MantisMark } from './MantisMark'

/**
 * Welcome tour: offered on the first visit (and from the header). It creates a demo run from 3 fictional notices
 * (POST /api/demo/run, a recorded run replayed by the backend) and spotlights the UI step by step, including a
 * human review that is corrected and revalidated for real.
 */

addStrings('en', {
  'tour.welcomeTitle': 'Welcome to Mantis',
  'tour.welcomeBody': 'Mantis reads corporate-action notices (dividends, JCP, splits…), extracts every field with evidence, validates it and sends only what is uncertain to a person. In 2 minutes this tour runs 3 fictional notices and shows the three possible results: auto-approved, approved with notes and human review — and you will resolve a human review yourself.',
  'tour.start': 'Start the tour',
  'tour.skip': 'Skip',
  'tour.next': 'Next',
  'tour.back': 'Back',
  'tour.finish': 'Finish',
  'tour.close': 'Close the tour',
  'tour.step': 'Step {n} of {total}',
  'tour.preparing': 'Preparing the demo run…',
  'tour.demoFailed': 'The demo run could not be created ({error}). The tour will still show you around.',
  'tour.doIt': 'Do it for me',
  'tour.doing': 'Applying…',
  'tour.done': 'Done',
  'tour.documentsTitle': 'Documents',
  'tour.documentsBody': 'Each run has its own documents: upload notices here (PDF, native or scanned, images, Word, Excel, e-mails…). The tour has its own "Welcome tour" run with 3 fictional notices: Alfa Energia, Beta Siderurgia and Gama Varejo. Switch runs at the top.',
  'tour.goldenTitle': 'Golden records',
  'tour.goldenBody': 'Your library of reference issuer lists. The selector is the set this run validates every ISIN, ticker and CNPJ against; the star marks the default for new runs. The tour run uses its own demo set.',
  'tour.settingsTitle': 'Run settings',
  'tour.settingsBody': 'Choose how documents are processed: Hybrid (local models + Copilot) or Copilot only, the model of each step, the Copilot double-check and how strict the rules are. Each option explains itself.',
  'tour.runTitle': 'Execute the run',
  'tour.runBody': 'Press here to execute the run (all its documents, the new ones, or the ones you select). A run can be executed again after adding documents. For the tour, execution #1 is already done: the result is on the right.',
  'tour.stagesTitle': 'The pipeline',
  'tour.stagesBody': 'Every document goes through 6 stages: read the text (OCR for scans), classify the event, extract the fields, validate them, investigate what is uncertain (Copilot) and decide the route.',
  'tour.jobsTitle': 'Three possible results',
  'tour.jobsBody': 'Alfa Energia was auto-approved: everything confident and every rule passed. Beta Siderurgia was approved with notes: its title says “Dividendos” but the body is JCP, so Copilot double-checked it with quotes. Gama Varejo needs a person: its payment date is before the ex-date.',
  'tour.stepTitle': 'Click to see the details',
  'tour.stepBody': 'Click any stage of a document to see what passed, what was uncertain and why; click elsewhere on the row for the final decision. We opened Beta Siderurgia’s decision for you.',
  'tour.resultTitle': 'The full result',
  'tour.resultBody': 'Every detail panel has this button: it opens the complete record — each field with its value, confidence and the quote from the document — and the JSON you can download.',
  'tour.reviewQueueTitle': 'Human review queue',
  'tour.reviewQueueBody': 'Documents that need a person wait here. Next we will open Gama Varejo’s review.',
  'tour.problemsTitle': 'What needs your attention',
  'tour.problemsBody': 'Each problem is explained in plain language. Here the notice pays on 21/08/2026 but the shares only trade “ex” from 25/08/2026 — one of the dates is wrong.',
  'tour.fixTitle': 'Tell the agent how to fix it',
  'tour.fixBody': 'Type the fix in your own words, e.g. “the correct payment date is 31/08/2026”. Copilot prepares the change and you confirm it; the rules then check the record again. No Copilot? Use the Details tab. Or let the tour apply this fix for you:',
  'tour.fixedTitle': 'Resolved',
  'tour.fixedBody': 'The payment date was corrected, the rules ran again and the record is now approved by a reviewer — the result shows “Human review · approved”. Every change is kept in the audit trail.',
  'tour.fixedPendingTitle': 'After you resolve it',
  'tour.fixedPendingBody': 'Once you approve, correct or reject a review, the rules run again and the result changes to “Human review · approved” or “· rejected”. Every change is kept in the audit trail.',
  'tour.telemetryTitle': 'Telemetry',
  'tour.telemetryBody': 'Documents processed, confident vs. uncertain data, time to done and the AI cost (tokens, AI credits, cost per document).',
  'tour.langTitle': 'English or Portuguese',
  'tour.langBody': 'Switch the interface language at any time.',
  'tour.endTitle': 'You are ready',
  'tour.endBody': 'Upload your notices and run the agent. You can replay this tour from the ? button in the header.',
})

addStrings('pt', {
  'tour.welcomeTitle': 'Bem-vindo ao Mantis',
  'tour.welcomeBody': 'O Mantis lê avisos de eventos corporativos (dividendos, JCP, grupamentos…), extrai cada campo com evidência, valida e envia para uma pessoa apenas o que é incerto. Em 2 minutos este tour processa 3 avisos fictícios e mostra os três resultados possíveis: aprovado automaticamente, aprovado com ressalvas e revisão humana — e você mesmo resolverá uma revisão humana.',
  'tour.start': 'Começar o tour',
  'tour.skip': 'Pular',
  'tour.next': 'Próximo',
  'tour.back': 'Voltar',
  'tour.finish': 'Concluir',
  'tour.close': 'Fechar o tour',
  'tour.step': 'Passo {n} de {total}',
  'tour.preparing': 'Preparando a execução de demonstração…',
  'tour.demoFailed': 'Não foi possível criar a execução de demonstração ({error}). O tour ainda vai mostrar a interface.',
  'tour.doIt': 'Fazer por mim',
  'tour.doing': 'Aplicando…',
  'tour.done': 'Feito',
  'tour.documentsTitle': 'Documentos',
  'tour.documentsBody': 'Cada lote tem os seus documentos: envie os avisos aqui (PDF, nativo ou digitalizado, imagens, Word, Excel, e-mails…). O tour tem o seu próprio lote "Welcome tour" com 3 avisos fictícios: Alfa Energia, Beta Siderurgia e Gama Varejo. Troque de lote no topo.',
  'tour.goldenTitle': 'Golden records',
  'tour.goldenBody': 'Sua biblioteca de listas de referência de emissores. O seletor é o conjunto com que este lote confere cada ISIN, ticker e CNPJ; a estrela marca o padrão para novos lotes. O lote do tour usa um conjunto próprio de demonstração.',
  'tour.settingsTitle': 'Configurações da execução',
  'tour.settingsBody': 'Escolha como os documentos são processados: Híbrido (modelos locais + Copilot) ou só Copilot, o modelo de cada etapa, a verificação do Copilot e o rigor das regras. Cada opção explica a si mesma.',
  'tour.runTitle': 'Executar o lote',
  'tour.runBody': 'Clique aqui para executar o lote (todos os documentos, só os novos ou os selecionados). Um lote pode ser executado de novo depois de receber mais documentos. Para o tour, a execução nº 1 já foi feita: o resultado está à direita.',
  'tour.stagesTitle': 'O pipeline',
  'tour.stagesBody': 'Cada documento passa por 6 etapas: ler o texto (OCR para digitalizados), classificar o evento, extrair os campos, validá-los, investigar o que é incerto (Copilot) e decidir o encaminhamento.',
  'tour.jobsTitle': 'Três resultados possíveis',
  'tour.jobsBody': 'Alfa Energia foi aprovado automaticamente: tudo confiável e todas as regras passaram. Beta Siderurgia foi aprovado com ressalvas: o título diz “Dividendos”, mas o corpo é JCP, então o Copilot conferiu com citações. Gama Varejo precisa de uma pessoa: a data de pagamento é anterior à data ex.',
  'tour.stepTitle': 'Clique para ver os detalhes',
  'tour.stepBody': 'Clique em qualquer etapa de um documento para ver o que passou, o que ficou incerto e por quê; clique em outro ponto da linha para ver a decisão final. Abrimos a decisão da Beta Siderurgia para você.',
  'tour.resultTitle': 'O resultado completo',
  'tour.resultBody': 'Todo painel de detalhes tem este botão: ele abre o registro completo — cada campo com valor, confiança e a citação do documento — e o JSON para download.',
  'tour.reviewQueueTitle': 'Fila de revisão humana',
  'tour.reviewQueueBody': 'Os documentos que precisam de uma pessoa aguardam aqui. A seguir vamos abrir a revisão da Gama Varejo.',
  'tour.problemsTitle': 'O que precisa da sua atenção',
  'tour.problemsBody': 'Cada problema é explicado em linguagem simples. Aqui o aviso paga em 21/08/2026, mas as ações só são negociadas “ex” a partir de 25/08/2026 — uma das datas está errada.',
  'tour.fixTitle': 'Diga ao agente como corrigir',
  'tour.fixBody': 'Escreva a correção com suas palavras, por exemplo “a data de pagamento correta é 31/08/2026”. O Copilot prepara a alteração e você confirma; depois as regras verificam o registro de novo. Sem Copilot? Use a aba Detalhes. Ou deixe o tour aplicar esta correção:',
  'tour.fixedTitle': 'Resolvido',
  'tour.fixedBody': 'A data de pagamento foi corrigida, as regras rodaram de novo e o registro agora está aprovado por um revisor — o resultado mostra “Revisão humana · aprovado”. Toda alteração fica na trilha de auditoria.',
  'tour.fixedPendingTitle': 'Depois de resolver',
  'tour.fixedPendingBody': 'Quando você aprova, corrige ou rejeita uma revisão, as regras rodam de novo e o resultado muda para “Revisão humana · aprovado” ou “· rejeitado”. Toda alteração fica na trilha de auditoria.',
  'tour.telemetryTitle': 'Telemetria',
  'tour.telemetryBody': 'Documentos processados, dados confiáveis vs. incertos, tempo até a conclusão e o custo de IA (tokens, créditos de IA, custo por documento).',
  'tour.langTitle': 'Inglês ou português',
  'tour.langBody': 'Troque o idioma da interface quando quiser.',
  'tour.endTitle': 'Tudo pronto',
  'tour.endBody': 'Envie seus avisos e execute o agente. Você pode rever este tour pelo botão ? no cabeçalho.',
})

export const TOUR_DONE_KEY = 'cae.tourDone'
const DEMO_FIX = { field: 'payment_date', value: '31/08/2026' }

interface Step {
  key: string
  target?: string
  /** runs when the step is shown (open panels / modals) */
  enter?: () => void | Promise<void>
  action?: 'fix'
}

function el(target?: string): HTMLElement | null {
  return target ? document.querySelector<HTMLElement>(target) : null
}

export default function Tour() {
  const { tourOpen, setTourOpen, setCurrentRunId, setRightTab, openReview, setReviewOpen, setRecordView,
    setSettingsOpen, setPreviewDocId } = useUi()
  const qc = useQueryClient()
  const [stage, setStage] = useState<'welcome' | 'preparing' | 'steps'>('welcome')
  const [index, setIndex] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [demo, setDemo] = useState<{ id: string } | null>(null)
  const [fixing, setFixing] = useState(false)
  const [fixed, setFixed] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  // run selected before the tour switched to its own "Welcome tour" run; selected again when the tour ends
  const prevRun = useRef<{ id?: string } | null>(null)

  const clickRow = (doc: string, stageName?: string) => {
    const row = document.querySelector<HTMLElement>(`[data-doc="${doc}"]`)
    if (!row) return
    if (stageName) row.querySelector<HTMLElement>(`[data-stage="${stageName}"]`)?.click()
    else row.click()
  }

  const steps: Step[] = [
    { key: 'documents', target: '[data-tour="documents"]', enter: () => { setReviewOpen(false); setRecordView(undefined); setPreviewDocId(undefined) } },
    { key: 'golden', target: '[data-tour="golden"]' },
    { key: 'settings', target: '[data-tour="run-settings"]' },
    { key: 'run', target: '[data-tour="run-agent"]' },
    { key: 'stages', target: '[data-tour="stages"]', enter: () => setRightTab('dashboard') },
    { key: 'jobs', target: '[data-tour="jobs"]', enter: () => { setReviewOpen(false); setRecordView(undefined) } },
    { key: 'step', target: '[data-tour="step-details"]', enter: () => { setRecordView(undefined); clickRow('demo_02_beta_siderurgia_proventos.pdf') } },
    { key: 'result', target: '[data-tour="open-result"]', enter: () => setReviewOpen(false) },
    { key: 'reviewQueue', target: '[data-tour="review-queue"]', enter: () => setReviewOpen(false) },
    { key: 'problems', target: '[data-tour="review-problems"]', enter: () => openReview('demo_03_gama_varejo_dividendo_datas#1') },
    { key: 'fix', target: '[data-tour="review-input"]', action: 'fix', enter: () => openReview('demo_03_gama_varejo_dividendo_datas#1') },
    { key: 'fixed', target: '[data-tour="jobs"]', enter: () => { setReviewOpen(false); qc.invalidateQueries({ queryKey: ['run'] }) } },
    { key: 'telemetry', target: '[data-tour="telemetry"]' },
    { key: 'lang', target: '[data-tour="lang"]' },
    { key: 'end' },
  ]
  const step = steps[index]

  const close = useCallback(() => {
    localStorage.setItem(TOUR_DONE_KEY, '1')
    setTourOpen(false)
    if (prevRun.current) {
      if (prevRun.current.id) setCurrentRunId(prevRun.current.id)
      prevRun.current = null
    }
    setStage('welcome')
    setIndex(0)
    setFixed(false)
    setError(null)
  }, [setTourOpen, setCurrentRunId])

  const start = async () => {
    setStage('preparing')
    setSettingsOpen(false)
    try {
      const r = await api.startDemo()
      setDemo({ id: r.id })
      if (!prevRun.current) prevRun.current = { id: useUi.getState().currentRunId }
      setCurrentRunId(r.runId)
      useUi.getState().setExecutionId(undefined)
      setRightTab('dashboard')
      qc.invalidateQueries({ queryKey: ['runContainer', r.runId] })
      qc.invalidateQueries({ queryKey: ['golden-sets'] })
      qc.invalidateQueries({ queryKey: ['runs'] })
    } catch (e) {
      setError(t('tour.demoFailed', { error: (e as Error).message }))
    }
    setStage('steps')
    setIndex(0)
  }

  const applyFix = async () => {
    if (!demo) return
    setFixing(true)
    try {
      const tasks = await api.reviews(demo.id)
      const task = tasks.find((x) => x.recordId === 'demo_03_gama_varejo_dividendo_datas#1' && x.status === 'open')
      if (task) {
        await api.resolveReview(task.id, 'correct', 'Welcome tour: payment date confirmed with the issuer', [DEMO_FIX])
        qc.invalidateQueries({ queryKey: ['reviews', demo.id] })
        qc.invalidateQueries({ queryKey: ['run', demo.id] })
        qc.invalidateQueries({ queryKey: ['record', demo.id] })
      }
      setFixed(true)
      setIndex((i) => i + 1)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setFixing(false)
    }
  }

  // run the step's enter action, then follow the target (it may appear a moment later or move)
  useEffect(() => {
    if (!tourOpen || stage !== 'steps') return
    void step.enter?.()
  }, [tourOpen, stage, index]) // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!tourOpen || stage !== 'steps') return
    let frame = 0
    const track = () => {
      const node = el(step.target)
      if (node) {
        const r = node.getBoundingClientRect()
        setRect((old) => (old && old.top === r.top && old.left === r.left && old.width === r.width && old.height === r.height ? old : r))
        if (r.bottom < 0 || r.top > window.innerHeight) node.scrollIntoView({ block: 'center' })
      } else setRect(null)
      frame = requestAnimationFrame(track)
    }
    track()
    return () => cancelAnimationFrame(frame)
  }, [tourOpen, stage, index, step.target])

  useEffect(() => {
    if (!tourOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tourOpen, close])

  if (!tourOpen) return null

  if (stage !== 'steps') {
    return createPortal(
      <div className="tour-backdrop">
        <div className="tour-card welcome" role="dialog" aria-modal="true" aria-labelledby="tour-title">
          <div className="tour-logo"><MantisMark size={48} /></div>
          <h2 id="tour-title">{t('tour.welcomeTitle')}</h2>
          <p>{t('tour.welcomeBody')}</p>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn" onClick={close} disabled={stage === 'preparing'}>{t('tour.skip')}</button>
            <button className="btn primary" onClick={start} disabled={stage === 'preparing'}>
              <i className={`codicon codicon-${stage === 'preparing' ? 'loading spin' : 'play'}`} />
              {stage === 'preparing' ? t('tour.preparing') : t('tour.start')}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    )
  }

  const pad = 6
  const hole = rect ? { top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2 } : null
  const cardW = 360
  let card: React.CSSProperties = { top: '50%', left: '50%', transform: 'translate(-50%, -50%)' }
  if (hole) {
    const below = hole.top + hole.height + 12
    const roomBelow = window.innerHeight - below > 220
    const left = Math.min(Math.max(12, hole.left + hole.width / 2 - cardW / 2), window.innerWidth - cardW - 12)
    if (roomBelow) card = { top: below, left }
    else if (hole.top > 240) card = { top: hole.top - 12, left, transform: 'translateY(-100%)' }
    else card = { top: Math.min(Math.max(12, hole.top), window.innerHeight - 260), left: hole.left + hole.width + 12 > window.innerWidth - cardW ? Math.max(12, hole.left - cardW - 12) : hole.left + hole.width + 12 }
  }
  const last = index === steps.length - 1
  const isFix = step.action === 'fix'
  const textKey = step.key === 'fixed' && !fixed ? 'fixedPending' : step.key

  return createPortal(
    <div className="tour-layer">
      {hole ? <div className="tour-hole" style={hole} /> : <div className="tour-dim" />}
      <div className="tour-card" style={{ ...card, width: cardW }} role="dialog" aria-live="polite">
        <div className="row">
          <span className="small muted grow">{t('tour.step', { n: index + 1, total: steps.length })}</span>
          <button className="icon-btn" onClick={close} title={t('tour.close')} aria-label={t('tour.close')}><i className="codicon codicon-close" /></button>
        </div>
        <h3>{t(`tour.${textKey}Title`)}</h3>
        <p>{t(`tour.${textKey}Body`)}</p>
        {error && <div className="error-text">{error}</div>}
        {isFix && !fixed && (
          <button className="btn small primary" onClick={applyFix} disabled={fixing || !demo}>
            <i className={`codicon codicon-${fixing ? 'loading spin' : 'wand'}`} /> {fixing ? t('tour.doing') : `${t('tour.doIt')}: ${DEMO_FIX.value}`}
          </button>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          {index === 0 ? <button className="btn small" onClick={close}>{t('tour.skip')}</button>
            : <button className="btn small" onClick={() => setIndex(index - 1)}>{t('tour.back')}</button>}
          <button className="btn small primary" onClick={() => (last ? close() : setIndex(index + 1))}>
            {last ? t('tour.finish') : t('tour.next')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
