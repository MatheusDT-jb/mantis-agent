import { useCallback, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { formatBytes } from '../hooks'
import { fileIcon } from './common'
import DocumentPreview from './DocumentPreview'
import { addStrings, t } from '../i18n'

addStrings('en', {
  'gate.signIn': 'Sign in (column on the right) to see and upload documents.',
  'gate.signInGolden': 'Sign in to see the golden records.',
  'docs.maxSize': 'Up to {size} per document',
  'docs.tooLarge': '{name}: {size} is over the {limit} limit (not uploaded)',
  'docs.tooMany': 'At most {n} documents per upload: upload the rest separately',
})
addStrings('pt', {
  'gate.signIn': 'Entre (coluna à direita) para ver e enviar documentos.',
  'gate.signInGolden': 'Entre para ver os golden records.',
  'docs.maxSize': 'Até {size} por documento',
  'docs.tooLarge': '{name}: {size} passa do limite de {limit} (não enviado)',
  'docs.tooMany': 'No máximo {n} documentos por envio: envie o restante separadamente',
})

const ACCEPT = '.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.docx,.doc,.rtf,.odt,.xlsx,.xlsm,.xls,.ods,.csv,.tsv,.pptx,.ppt,.odp,.txt,.md,.markdown,.html,.htm,.xml,.json,.eml,.msg,.zip'

export default function DocumentsPanel() {
  const qc = useQueryClient()
  const meQ = useQuery<{ authenticated: boolean }>({ queryKey: ['me'], queryFn: api.me })
  const signedIn = !!meQ.data?.authenticated
  const docs = useQuery({ queryKey: ['documents'], queryFn: api.documents, enabled: signedIn })
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  const maxBytes = status.data?.limits?.maxDocumentBytes
  const maxFiles = status.data?.limits?.maxDocumentsPerUpload ?? 10
  const { selectedDocs, toggleDoc, setSelectedDocs, goldenSetId, setCurrentRunId, setRightTab, policyProfile, useCopilot,
    pipelineMode, models, setSettingsOpen, previewDocId, setPreviewDocId } = useUi()
  const me = qc.getQueryData<{ authenticated: boolean; copilot?: { ok: boolean } | null }>(['me'])
  const [drag, setDrag] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const input = useRef<HTMLInputElement>(null)
  const closePreview = useCallback(() => setPreviewDocId(undefined), [setPreviewDocId])

  const upload = useMutation({
    mutationFn: (files: File[]) => api.upload(files),
    onSuccess: (res) => {
      setErrors((prev) => [...prev, ...res.filter((r) => r.error).map((r) => `${r.fileName}: ${r.error}`)])
      const ids = res.filter((r) => r.id).map((r) => r.id!)
      setSelectedDocs([...selectedDocs, ...ids])
      qc.invalidateQueries({ queryKey: ['documents'] })
    },
    onError: (e: Error) => setErrors([e.message]),
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteDocument(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['documents'] }),
  })
  const start = useMutation({
    mutationFn: () => {
      const runModels = pipelineMode === 'copilot'
        ? { classify: models.classify, extract: models.extract, investigate: models.investigate }
        : { local_extract: models.local_extract, investigate: models.investigate }
      return api.createRun([...selectedDocs], goldenSetId, useCopilot && canCopilot, policyProfile, pipelineMode,
        Object.fromEntries(Object.entries(runModels).filter(([, v]) => v)))
    },
    onSuccess: (r) => {
      setCurrentRunId(r.id)
      setRightTab('dashboard')
      if (r.message) setErrors([r.message])
      qc.invalidateQueries({ queryKey: ['runs'] })
    },
    onError: (e: Error) => setErrors([e.message]),
  })

  // Oversized files are refused here, before any upload (the server checks again).
  const onFiles = (list: FileList | null) => {
    if (!list || !list.length) return
    const files = Array.from(list)
    const tooBig = maxBytes ? files.filter((f) => f.size > maxBytes) : []
    const ok = files.filter((f) => !tooBig.includes(f))
    const errs = tooBig.map((f) => t('docs.tooLarge', { name: f.name, size: formatBytes(f.size), limit: formatBytes(maxBytes!) }))
    if (ok.length > maxFiles) errs.push(t('docs.tooMany', { n: maxFiles }))
    setErrors(errs)
    if (ok.length) upload.mutate(ok.slice(0, maxFiles))
  }
  const all = docs.data ?? []
  const canCopilot = !!me?.authenticated && !!me?.copilot?.ok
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

  return (
    <div className="panel" data-tour="documents">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-files" /> {t('docs.title')}</span>
        <button className="icon-btn" title={t('docs.selectAll')} onClick={() => setSelectedDocs(selectedDocs.size === all.length ? [] : all.map((d) => d.id))}>
          <i className="codicon codicon-check-all" />
        </button>
        <button className="icon-btn" title={t('docs.upload')} onClick={() => input.current?.click()}><i className="codicon codicon-cloud-upload" /></button>
        <button className="icon-btn" title={t('docs.refresh')} onClick={() => qc.invalidateQueries({ queryKey: ['documents'] })}><i className="codicon codicon-refresh" /></button>
      </div>
      <div className="panel-body">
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
        {errors.map((e) => <div key={e} className="error-text" style={{ padding: '0 12px' }}>{e}</div>)}
        {all.length === 0 && !docs.isLoading && <div className="empty"><i className="codicon codicon-inbox" />{t('docs.empty')}</div>}
        <ul className="file-list">
          {all.map((d) => (
              <li key={d.id} className={`file-item ${selectedDocs.has(d.id) ? 'selected' : ''}`} onClick={() => toggleDoc(d.id)} title={`${d.fileName}\nSHA-256 ${d.sha256}`}>
                <input type="checkbox" checked={selectedDocs.has(d.id)} onChange={() => toggleDoc(d.id)} onClick={(e) => e.stopPropagation()} />
                <i className={`codicon codicon-${fileIcon(d.fileName)}`} />
                <span className="name">{d.fileName}</span>
                <span className="small muted">{formatBytes(d.sizeBytes)}</span>
                <span className="actions" onClick={(e) => e.stopPropagation()}>
                  <button className="icon-btn" title={t('docs.preview')} aria-label={t('docs.previewFile', { name: d.fileName })} data-preview={d.fileName} onClick={() => setPreviewDocId(d.id)}><i className="codicon codicon-eye" /></button>
                  <button className="icon-btn" title={t('docs.remove')} onClick={() => remove.mutate(d.id)}><i className="codicon codicon-trash" /></button>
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
          <button className="btn primary grow" data-tour="run-agent" disabled={selectedDocs.size === 0 || start.isPending || (pipelineMode === 'copilot' && !canCopilot)}
            title={pipelineMode === 'copilot' && !canCopilot ? t('docs.copilotOnlyNeedsSignIn') : ''}
            onClick={() => start.mutate()}>
            <i className={`codicon codicon-${start.isPending ? 'loading spin' : 'play'}`} />
            {t(selectedDocs.size === 1 ? 'docs.runAgentOne' : 'docs.runAgentMany', { n: selectedDocs.size })}{pipelineMode === 'copilot' ? ` · ${t('status.copilotOnly')}` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
