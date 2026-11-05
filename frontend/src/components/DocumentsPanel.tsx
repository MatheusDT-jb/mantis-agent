import { useCallback, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { formatBytes } from '../hooks'
import { fileIcon } from './common'
import DocumentPreview from './DocumentPreview'
import { t } from '../i18n'

const ACCEPT = '.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.docx,.doc,.rtf,.odt,.xlsx,.xlsm,.xls,.ods,.csv,.tsv,.pptx,.ppt,.odp,.txt,.md,.markdown,.html,.htm,.xml,.json,.eml,.msg,.zip'

export default function DocumentsPanel() {
  const qc = useQueryClient()
  const docs = useQuery({ queryKey: ['documents'], queryFn: api.documents })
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
      setErrors(res.filter((r) => r.error).map((r) => `${r.fileName}: ${r.error}`))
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

  const onFiles = (list: FileList | null) => {
    if (list && list.length) upload.mutate(Array.from(list))
  }
  const all = docs.data ?? []
  const canCopilot = !!me?.authenticated && !!me?.copilot?.ok
  const previewing = previewDocId ? all.find((d) => d.id === previewDocId) : undefined
  if (previewing) return <DocumentPreview doc={previewing} onClose={closePreview} />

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
