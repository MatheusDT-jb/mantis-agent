import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { formatBytes } from '../hooks'
import type { RunDetail } from '../types'
import { DecisionBadge, fileIcon } from './common'

const ACCEPT = '.pdf,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.docx,.doc,.rtf,.odt,.xlsx,.xlsm,.xls,.ods,.csv,.tsv,.pptx,.ppt,.odp,.txt,.md,.markdown,.html,.htm,.xml,.json,.eml,.msg,.zip'

export default function DocumentsPanel({ run }: { run?: RunDetail }) {
  const qc = useQueryClient()
  const docs = useQuery({ queryKey: ['documents'], queryFn: api.documents })
  const { selectedDocs, toggleDoc, setSelectedDocs, goldenSetId, setCurrentRunId, setRightTab, policyProfile, setPolicyProfile } = useUi()
  const me = qc.getQueryData<{ authenticated: boolean; copilot?: { ok: boolean } | null }>(['me'])
  const [drag, setDrag] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const [useCopilot, setUseCopilot] = useState(true)
  const input = useRef<HTMLInputElement>(null)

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
    mutationFn: () => api.createRun([...selectedDocs], goldenSetId, useCopilot, policyProfile),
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
  const decisionOf = (name: string) => run?.records.find((r) => r.documentName === name)
  const all = docs.data ?? []
  const canCopilot = !!me?.authenticated && !!me?.copilot?.ok

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-files" /> Documents</span>
        <button className="icon-btn" title="Select all" onClick={() => setSelectedDocs(selectedDocs.size === all.length ? [] : all.map((d) => d.id))}>
          <i className="codicon codicon-check-all" />
        </button>
        <button className="icon-btn" title="Upload" onClick={() => input.current?.click()}><i className="codicon codicon-cloud-upload" /></button>
        <button className="icon-btn" title="Refresh" onClick={() => qc.invalidateQueries({ queryKey: ['documents'] })}><i className="codicon codicon-refresh" /></button>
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
          <div><strong>Drop notices here</strong> or click to browse</div>
          <div className="small">PDF (native or scanned), images, Word, Excel, CSV, e-mail (.eml/.msg), HTML, XML, JSON, Markdown, ZIP…</div>
          <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { onFiles(e.target.files); e.target.value = '' }} />
        </div>
        {errors.map((e) => <div key={e} className="error-text" style={{ padding: '0 12px' }}>{e}</div>)}
        {all.length === 0 && !docs.isLoading && <div className="empty"><i className="codicon codicon-inbox" />No documents yet</div>}
        <ul className="file-list">
          {all.map((d) => {
            const rec = decisionOf(d.fileName)
            return (
              <li key={d.id} className={`file-item ${selectedDocs.has(d.id) ? 'selected' : ''}`} onClick={() => toggleDoc(d.id)} title={`${d.fileName}\nSHA-256 ${d.sha256}`}>
                <input type="checkbox" checked={selectedDocs.has(d.id)} onChange={() => toggleDoc(d.id)} onClick={(e) => e.stopPropagation()} />
                <i className={`codicon codicon-${fileIcon(d.fileName)}`} />
                <span className="name">{d.fileName}</span>
                {rec ? <DecisionBadge decision={rec.decision} /> : <span className="small muted">{formatBytes(d.sizeBytes)}</span>}
                <span className="actions" onClick={(e) => e.stopPropagation()}>
                  <a className="icon-btn" href={`/api/documents/${d.id}/content`} target="_blank" rel="noreferrer" title="Preview"><i className="codicon codicon-eye" /></a>
                  <button className="icon-btn" title="Remove" onClick={() => remove.mutate(d.id)}><i className="codicon codicon-trash" /></button>
                </span>
              </li>
            )
          })}
        </ul>
      </div>
      <div className="panel-footer">
        <div className="row small">
          <label className="row" style={{ gap: 4 }} title={canCopilot ? 'Low-confidence items are investigated by Copilot' : 'Sign in to Copilot to enable investigations'}>
            <input type="checkbox" checked={useCopilot && canCopilot} disabled={!canCopilot} onChange={(e) => setUseCopilot(e.target.checked)} />
            Copilot investigation
          </label>
          <span className="grow" />
          <select value={policyProfile} onChange={(e) => setPolicyProfile(e.target.value)} title="Policy profile (thresholds & rule severities)">
            <option value="case">policy: case</option>
            <option value="production">policy: production</option>
          </select>
        </div>
        <button className="btn primary block" disabled={selectedDocs.size === 0 || start.isPending} onClick={() => start.mutate()}>
          <i className={`codicon codicon-${start.isPending ? 'loading spin' : 'play'}`} />
          Run agent on {selectedDocs.size} document{selectedDocs.size === 1 ? '' : 's'}
        </button>
      </div>
    </div>
  )
}
