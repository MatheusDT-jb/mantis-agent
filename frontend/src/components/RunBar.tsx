import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { parseUtc } from '../hooks'
import type { RunContainer, RunDetail, RunSummary } from '../types'
import { Modal, StatusIcon } from './common'
import { executionStep, sourceBadge, useCreateRun } from './runs'
import { locale, t } from '../i18n'
import { enumLabel } from '../reviewText'

/** Header: the selected run (pick, create, rename, archive, restore) and its execution being viewed (planning/13 §6). */
export default function RunBar({ runs, container, execution }: { runs?: RunSummary[]; container?: RunContainer; execution?: RunDetail }) {
  const qc = useQueryClient()
  const { currentRunId, setCurrentRunId } = useUi()
  const [archivedOpen, setArchivedOpen] = useState(false)
  const create = useCreateRun()
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['runs'] })
    qc.invalidateQueries({ queryKey: ['runContainer', currentRunId] })
  }
  const rename = useMutation({
    mutationFn: (name: string) => api.updateRun(container!.id, { name }),
    onSuccess: refresh,
  })
  const archive = useMutation({
    mutationFn: () => api.archiveRun(container!.id),
    onSuccess: () => {
      const next = (runs ?? []).find((r) => r.id !== container!.id)
      setCurrentRunId(next?.id)
      refresh()
    },
    onError: (e: Error) => window.alert(e.message),
  })
  const list = runs ?? []
  const selectedListed = !!container && list.some((r) => r.id === container.id)
  const archived = !!container?.archivedAt

  return (
    <div className="run-bar row" data-tour="run-bar" style={{ gap: 4 }}>
      <i className="codicon codicon-folder-library" title={t('runbar.label')} />
      <select aria-label={t('runbar.label')} data-action="pick-run" value={currentRunId ?? ''} style={{ maxWidth: 280 }}
        onChange={(e) => setCurrentRunId(e.target.value || undefined)}>
        {!currentRunId && <option value="">{list.length ? t('runbar.pick') : t('runbar.none')}</option>}
        {container && !selectedListed && <option value={container.id}>{container.name}{archived ? ` (${t('runbar.archivedBadge')})` : ''}</option>}
        {list.map((r) => (
          <option key={r.id} value={r.id}>
            {sourceBadge(r.lastExecution?.source)}{t('runbar.option', {
              name: r.name, docs: r.documents,
              last: r.lastExecution ? t('runbar.optionLast', { n: r.lastExecution.number, status: enumLabel('runStatus', r.lastExecution.status) }) : '',
            })}
          </option>
        ))}
      </select>
      <button className="icon-btn" title={t('runbar.new')} aria-label={t('runbar.new')} data-action="new-run" disabled={create.isPending} onClick={() => create.mutate()}>
        <i className="codicon codicon-add" />
      </button>
      {container && (
        <>
          <button className="icon-btn" title={t('runbar.rename')} aria-label={t('runbar.rename')} data-action="rename-run" onClick={() => {
            const name = window.prompt(t('runbar.renamePrompt'), container.name)
            if (name && name.trim()) rename.mutate(name.trim())
          }}>
            <i className="codicon codicon-edit" />
          </button>
          {!archived && (
            <button className="icon-btn" title={t('runbar.archive')} aria-label={t('runbar.archive')} data-action="archive-run" onClick={() => {
              if (window.confirm(t('runbar.archiveConfirm', { name: container.name }))) archive.mutate()
            }}>
              <i className="codicon codicon-archive" />
            </button>
          )}
        </>
      )}
      <button className="icon-btn" title={t('runbar.archived')} aria-label={t('runbar.archived')} data-action="archived-runs" onClick={() => setArchivedOpen(true)}>
        <i className="codicon codicon-history" />
      </button>
      {container && (
        <span className="run-pill" title={t('header.currentRun')} data-testid="execution-pill">
          {execution ? (
            <><StatusIcon status={executionStep(execution.status)} /> {t('runbar.execution', { n: execution.number ?? 1 })} · {enumLabel('runStatus', execution.status)}</>
          ) : <span className="muted">{t('runbar.notExecuted')}</span>}
          {archived && <span className="badge neutral" style={{ marginLeft: 6 }}>{t('runbar.archivedBadge')}</span>}
        </span>
      )}
      {archivedOpen && <ArchivedRuns onClose={() => setArchivedOpen(false)} />}
    </div>
  )
}

function ArchivedRuns({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const setCurrentRunId = useUi((s) => s.setCurrentRunId)
  const archived = useQuery({ queryKey: ['runs', 'archived'], queryFn: () => api.runs(true) })
  const restore = useMutation({
    mutationFn: (id: string) => api.restoreRun(id),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ['runs'] })
      qc.invalidateQueries({ queryKey: ['runContainer', id] })
      setCurrentRunId(id)
      onClose()
    },
  })
  return (
    <Modal title={t('runbar.archived')} icon="history" onClose={onClose}>
      {archived.data?.length === 0 && <div className="empty">{t('runbar.noArchived')}</div>}
      <ul className="file-list">
        {(archived.data ?? []).map((r) => (
          <li key={r.id} className="file-item" data-archived-run={r.name}>
            <i className="codicon codicon-archive" />
            <span className="name">{r.name}</span>
            <span className="small muted">{parseUtc(r.archivedAt)?.toLocaleString(locale())}</span>
            <button className="btn small" disabled={restore.isPending} onClick={() => restore.mutate(r.id)}>{t('runbar.restore')}</button>
          </li>
        ))}
      </ul>
    </Modal>
  )
}
