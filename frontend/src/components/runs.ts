import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { addStrings, locale, t } from '../i18n'

addStrings('en', {
  'runbar.label': 'Run',
  'runbar.pick': 'Pick a run',
  'runbar.none': 'No runs yet',
  'runbar.new': 'New run',
  'runbar.newPrompt': 'Name of the new run',
  'runbar.defaultName': 'Run {date}',
  'runbar.rename': 'Rename run',
  'runbar.renamePrompt': 'New name for the run',
  'runbar.archive': 'Archive run',
  'runbar.archiveConfirm': 'Archive "{name}"? It leaves the run list and telemetry; you can restore it with everything in it from Archived runs.',
  'runbar.archived': 'Archived runs',
  'runbar.archivedBadge': 'archived',
  'runbar.restore': 'Restore',
  'runbar.noArchived': 'No archived runs.',
  'runbar.option': '{name} · {docs} doc(s){last}',
  'runbar.optionLast': ' · #{n} {status}',
  'runbar.execution': 'Execution #{n}',
  'runbar.notExecuted': 'not executed yet',
})
addStrings('pt', {
  'runbar.label': 'Lote',
  'runbar.pick': 'Escolha um lote',
  'runbar.none': 'Nenhum lote ainda',
  'runbar.new': 'Novo lote',
  'runbar.newPrompt': 'Nome do novo lote',
  'runbar.defaultName': 'Lote {date}',
  'runbar.rename': 'Renomear lote',
  'runbar.renamePrompt': 'Novo nome do lote',
  'runbar.archive': 'Arquivar lote',
  'runbar.archiveConfirm': 'Arquivar "{name}"? Ele sai da lista de lotes e da telemetria; você pode restaurá-lo com tudo o que tem em Lotes arquivados.',
  'runbar.archived': 'Lotes arquivados',
  'runbar.archivedBadge': 'arquivado',
  'runbar.restore': 'Restaurar',
  'runbar.noArchived': 'Nenhum lote arquivado.',
  'runbar.option': '{name} · {docs} doc(s){last}',
  'runbar.optionLast': ' · nº {n} {status}',
  'runbar.execution': 'Execução nº {n}',
  'runbar.notExecuted': 'ainda não executado',
})

/** Creates a run (asks its name) and selects it. Shared by the run bar and the empty Documents panel. */
export function useCreateRun() {
  const qc = useQueryClient()
  const setCurrentRunId = useUi((s) => s.setCurrentRunId)
  return useMutation({
    mutationFn: async () => {
      const suggested = t('runbar.defaultName', { date: new Date().toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) })
      const name = window.prompt(t('runbar.newPrompt'), suggested)
      if (name === null) return undefined
      return api.createRun(name.trim() || suggested)
    },
    onSuccess: (run) => {
      if (!run) return
      qc.setQueryData(['runContainer', run.id], run)
      setCurrentRunId(run.id)
      qc.invalidateQueries({ queryKey: ['runs'] })
    },
  })
}

export function sourceBadge(source?: string | null) {
  if (source === 'mcp-local') return 'MCP · local · '
  if (source === 'mcp') return 'MCP · '
  if (source === 'cli') return 'CLI · '
  return ''
}

/** Step-status icon for an execution status. */
export function executionStep(s: string) {
  if (s === 'completed') return 'success'
  if (s === 'failed' || s === 'cancelled') return 'failed'
  if (s === 'awaiting_client') return 'awaiting_client'
  if (s === 'running' || s === 'finalizing' || s === 'queued') return 'running'
  return 'queued'
}
