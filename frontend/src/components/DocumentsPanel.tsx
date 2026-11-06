import { useCallback, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { effectivePipelineMode, useUi } from '../store'
import { formatBytes } from '../hooks'
import type { RunContainer, RunDocument } from '../types'
import { DecisionBadge, fileIcon } from './common'
import DocumentPreview from './DocumentPreview'
import { useCreateRun } from './runs'
import { addStrings, t } from '../i18n'

addStrings('en', {
  'gate.signIn': 'Sign in to see and upload documents.',
  'gate.signInGolden': 'Sign in to see the golden records.',
  'docs.maxSize': 'Up to {size} per document',
  'docs.tooLarge': '{name}: {size} is over the {limit} limit (not uploaded)',
  'docs.tooMany': 'At most {n} documents per upload: upload the rest separately',
  'docs.titleRun': 'Documents · this run',
  'docs.noRun': 'Documents belong to a run: create one to upload notices into it.',
  'docs.archived': 'This run is archived: restore it (Archived runs) to change it.',
  'docs.notExecuted': 'not executed yet',
  'docs.staleGolden': 'validated against an older golden set: execute again to re-validate',
  'docs.executeRun': 'Execute run',
  'docs.executeNew': 'Execute run · {n} new',
  'docs.executeSelectedOne': 'Execute {n} selected document',
  'docs.executeSelectedMany': 'Execute {n} selected documents',
  'docs.executing': 'An execution of this run is in progress',
})
addStrings('pt', {
  'gate.signIn': 'Entre para ver e enviar documentos.',
  'gate.signInGolden': 'Entre para ver os golden records.',
  'docs.maxSize': 'Até {size} por documento',
  'docs.tooLarge': '{name}: {size} passa do limite de {limit} (não enviado)',
  'docs.tooMany': 'No máximo {n} documentos por envio: envie o restante separadamente',
  'docs.titleRun': 'Documentos · este lote',
  'docs.noRun': 'Os documentos ficam em lotes: crie um para enviar avisos a ele.',
  'docs.archived': 'Este lote está arquivado: restaure-o (Lotes arquivados) para alterá-lo.',
  'docs.notExecuted': 'ainda não executado',
  'docs.staleGolden': 'validado com um conjunto de golden records anterior: execute de novo para revalidar',
  'docs.executeRun': 'Executar lote',
  'docs.executeNew': 'Executar lote · {n} novo(s)',
  'docs.executeSelectedOne': 'Executar {n} documento selecionado',
  'docs.executeSelectedMany': 'Executar {n} documentos selecionados',
  'docs.executing': 'Uma execução deste lote está em andamento',
})

const ACCEPT = '.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.docx,.doc,.rtf,.odt,.xlsx,.xlsm,.xls,.ods,.csv,.tsv,.pptx,.ppt,.odp,.txt,.md,.markdown,.html,.htm,.xml,.json,.eml,.msg,.zip'
const ACTIVE = ['queued', 'running', 'finalizing', 'awaiting_client']

/** The selected run's documents: upload into it, remove, pick some, and execute the run (planning/13 §6). */
export default function DocumentsPanel({ container }: { container?: RunContainer }) {
  const qc = useQueryClient()
  const meQ = useQuery<{ authenticated: boolean }>({ queryKey: ['me'], queryFn: api.me })
  const signedIn = !!meQ.data?.authenticated
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  const maxBytes = status.data?.limits?.maxDocumentBytes
  const maxFiles = status.data?.limits?.maxDocumentsPerUpload ?? 10
  const { selectedDocs, toggleDoc, setSelectedDocs, setExecutionId, setRightTab, policyProfile, useCopilot,
    pipelineMode: savedMode, models, setSettingsOpen, previewDocId, setPreviewDocId } = useUi()
  const pipelineMode = effectivePipelineMode(savedMode, status.data?.models)
  const me = qc.getQueryData<{ authenticated: boolean; copilot?: { ok: boolean } | null }>(['me'])
  const [drag, setDrag] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const input = useRef<HTMLInputElement>(null)
  const closePreview = useCallback(() => setPreviewDocId(undefined), [setPreviewDocId])
  const createRun = useCreateRun()
  const runId = container?.id
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['runContainer', runId] })
    qc.invalidateQueries({ queryKey: ['runs'] })
  }

  const upload = useMutation({
    mutationFn: (files: File[]) => api.upload(runId!, files),
    onSuccess: (res) => {
      setErrors((prev) => [...prev, ...res.filter((r) => r.error).map((r) => `${r.fileName}: ${r.error}`)])
      refresh()
    },
    onError: (e: Error) => setErrors([e.message]),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteDocument(runId!, id),
    onSuccess: (_, id) => {
      setSelectedDocs([...selectedDocs].filter((x) => x !== id))
      refresh()
    },
    onError: (e: Error) => setErrors([e.message]),
  })
  const execute = useMutation({
    mutationFn: () => {
      const runModels = pipelineMode === 'copilot'
        ? { classify: models.classify, extract: models.extract, investigate: models.investigate }
        : { local_extract: models.local_extract, investigate: models.investigate }
      const picked = all.filter((d) => selectedDocs.has(d.id)).map((d) => d.id)
      return api.execute(runId!, {
        documents: picked.length ? 'selected' : 'all', documentIds: picked.length ? picked : undefined,
        useCopilot: useCopilot && canCopilot, policyProfile, pipelineMode,
        models: Object.fromEntries(Object.entries(runModels).filter(([, v]) => v)) as Record<string, string>,
      })
    },
    onSuccess: (r) => {
      setExecutionId(undefined) // follow the new execution (the run's latest)
      setSelectedDocs([])
      setRightTab('dashboard')
      if (r.message) setErrors([r.message])
      refresh()
    },
    onError: (e: Error) => setErrors([e.message]),
  })

  // Oversized files are refused here, before any upload (the server checks again).
  const onFiles = (list: FileList | null) => {
    if (!list || !list.length || !runId) return
    const files = Array.from(list)
    const tooBig = maxBytes ? files.filter((f) => f.size > maxBytes) : []
    const ok = files.filter((f) => !tooBig.includes(f))
    const errs = tooBig.map((f) => t('docs.tooLarge', { name: f.name, size: formatBytes(f.size), limit: formatBytes(maxBytes!) }))
    if (ok.length > maxFiles) errs.push(t('docs.tooMany', { n: maxFiles }))
    setErrors(errs)
    if (ok.length) upload.mutate(ok.slice(0, maxFiles))
  }
  const all: RunDocument[] = container?.documents ?? []
  const canCopilot = !!me?.authenticated && !!me?.copilot?.ok
  const archived = !!container?.archivedAt
  const busy = (container?.executions ?? []).some((e) => ACTIVE.includes(e.status))
  const newCount = all.filter((d) => !d.latest).length
  const selectedCount = all.filter((d) => selectedDocs.has(d.id)).length
  const previewing = previewDocId ? all.find((d) => d.id === previewDocId) : undefined
  if (previewing) return <DocumentPreview doc={previewing} onClose={closePreview} />
  if (meQ.data && !signedIn) {
    return (
      <div className="panel" data-tour="documents">
        <div className="panel-header"><span className="title"><i className="codicon codicon-files" /> {t('docs.title')}</span></div>
        <div className="panel-body"><div className="empty" data-testid="sign-in-gate"><i className="codicon codicon-lock" />{t('gate.signIn')}</div></div>
      </div>
    )
  }
  if (!container) {
    return (
      <div className="panel" data-tour="documents">
        <div className="panel-header"><span className="title"><i className="codicon codicon-files" /> {t('docs.title')}</span></div>
        <div className="panel-body">
          <div className="empty cta" data-testid="no-run">
            <i className="codicon codicon-folder-library" />
            <span>{t('docs.noRun')}</span>
            <button className="btn primary" data-action="new-run-empty" disabled={createRun.isPending} onClick={() => createRun.mutate()}>
              <i className="codicon codicon-add" /> {t('runbar.new')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const label = selectedCount > 0
    ? t(selectedCount === 1 ? 'docs.executeSelectedOne' : 'docs.executeSelectedMany', { n: selectedCount })
    : newCount > 0 && newCount < all.length ? t('docs.executeNew', { n: newCount }) : t('docs.executeRun')
  const copilotBlocked = pipelineMode === 'copilot' && !canCopilot

  return (
    <div className="panel" data-tour="documents">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-files" /> {t('docs.titleRun')}</span>
        <button className="icon-btn" title={t('docs.selectAll')} onClick={() => setSelectedDocs(selectedCount === all.length ? [] : all.map((d) => d.id))}>
          <i className="codicon codicon-check-all" />
        </button>
        <button className="icon-btn" title={t('docs.upload')} disabled={archived} onClick={() => input.current?.click()}><i className="codicon codicon-cloud-upload" /></button>
        <button className="icon-btn" title={t('docs.refresh')} onClick={refresh}><i className="codicon codicon-refresh" /></button>
      </div>
      <div className="panel-body">
        {archived ? (
          <div className="small muted" style={{ padding: 12 }} data-testid="run-archived"><i className="codicon codicon-archive" /> {t('docs.archived')}</div>
        ) : (
          <div
            className={`dropzone ${drag ? 'active' : ''}`}
            onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); onFiles(e.dataTransfer.files) }}
          >
            <i className={`codicon codicon-${upload.isPending ? 'loading spin' : 'cloud-upload'}`} />
            <div><strong>{t('docs.dropHere')}</strong> {t('docs.orBrowse')}</div>
            <div className="small">{t('docs.formats')}</div>
            {maxBytes && <div className="small muted" data-testid="max-size">{t('docs.maxSize', { size: formatBytes(maxBytes) })}</div>}
            <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { onFiles(e.target.files); e.target.value = '' }} />
          </div>
        )}
        {errors.map((e) => <div key={e} className="error-text" style={{ padding: '0 12px' }}>{e}</div>)}
        {all.length === 0 && <div className="empty"><i className="codicon codicon-inbox" />{t('docs.empty')}</div>}
        <ul className="file-list">
          {all.map((d) => (
              <li key={d.id} className={`file-item ${selectedDocs.has(d.id) ? 'selected' : ''}`} onClick={() => toggleDoc(d.id)} title={`${d.fileName}\nSHA-256 ${d.sha256}`}
                data-document={d.fileName} data-state={!d.latest ? 'new' : d.stale ? 'stale' : 'executed'}>
                <input type="checkbox" checked={selectedDocs.has(d.id)} onChange={() => toggleDoc(d.id)} onClick={(e) => e.stopPropagation()} />
                <i className={`codicon codicon-${fileIcon(d.fileName)}`} />
                <span className="name">{d.fileName}</span>
                <DocumentState doc={d} />
                <span className="small muted">{formatBytes(d.sizeBytes)}</span>
                <span className="actions" onClick={(e) => e.stopPropagation()}>
                  <button className="icon-btn" title={t('docs.preview')} aria-label={t('docs.previewFile', { name: d.fileName })} data-preview={d.fileName} onClick={() => setPreviewDocId(d.id)}><i className="codicon codicon-eye" /></button>
                  {!archived && <button className="icon-btn" title={t('docs.remove')} onClick={() => remove.mutate(d.id)}><i className="codicon codicon-trash" /></button>}
                </span>
              </li>
          ))}
        </ul>
      </div>
      <div className="panel-footer">
        <div className="row" style={{ gap: 6 }}>
          <button className="btn icon-only" title={t('docs.runSettingsTitle')} aria-label={t('docs.runSettings')} data-action="run-settings" data-tour="run-settings"
            onClick={() => setSettingsOpen(true)}>
            <i className="codicon codicon-settings-gear" />
          </button>
          <button className="btn primary grow" data-tour="run-agent" data-action="execute-run"
            disabled={all.length === 0 || archived || busy || execute.isPending || copilotBlocked}
            title={copilotBlocked ? t('docs.copilotOnlyNeedsSignIn') : busy ? t('docs.executing') : ''}
            onClick={() => execute.mutate()}>
            <i className={`codicon codicon-${execute.isPending || busy ? 'loading spin' : 'play'}`} />
            {label}{pipelineMode === 'copilot' ? ` · ${t('status.copilotOnly')}` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}

function DocumentState({ doc }: { doc: RunDocument }) {
  if (!doc.latest) return <span className="badge neutral" title={t('docs.notExecuted')}><i className="codicon codicon-circle-large-outline" /></span>
  return (
    <span className="row" style={{ gap: 4 }}>
      {doc.stale && <i className="codicon codicon-sync" title={t('docs.staleGolden')} style={{ color: 'var(--warning)' }} />}
      {doc.latest.decision
        ? <DecisionBadge decision={doc.latest.decision} />
        : <span className="badge neutral" title={`#${doc.latest.number}`}>{doc.latest.status}</span>}
    </span>
  )
}
