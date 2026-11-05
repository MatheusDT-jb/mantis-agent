import type { ReactNode } from 'react'
import type { StepStatus } from '../types'
import { t } from '../i18n'
import { enumLabel } from '../reviewText'

const ICON: Record<string, string> = {
  success: 'pass-filled',
  warning: 'warning',
  failed: 'error',
  needs_human: 'person',
  awaiting_client: 'debug-pause',
  running: 'loading',
  queued: 'circle-large-outline',
  skipped: 'circle-slash',
}

export function StatusIcon({ status }: { status: StepStatus | string }) {
  const icon = ICON[status] ?? 'circle-large-outline'
  return (
    <span className={`status-icon ${status}`} title={enumLabel('stepStatus', status)}>
      <i className={`codicon codicon-${icon} ${status === 'running' ? 'spin' : ''}`} />
    </span>
  )
}

export function DecisionBadge({ decision, priority, reviewState }: { decision?: string; priority?: string | null; reviewState?: string | null }) {
  if (!decision) return null
  const label: Record<string, string> = {
    AUTO_APPROVED: t('decision.autoApproved'),
    APPROVED_WITH_NOTES: t('decision.approvedWithNotes'),
    HUMAN_REVIEW: t('decision.humanReview'),
    REJECTED: t('decision.rejected'),
  }
  // a resolved review wins: after a correction the rules re-run and the decision itself may change
  if (reviewState === 'approved_by_human' || reviewState === 'rejected_by_human') {
    const approved = reviewState === 'approved_by_human'
    return (
      <span className={`badge ${reviewState}`} title={approved ? t('decision.resolvedApprovedTitle') : t('decision.resolvedRejectedTitle')}>
        <i className={`codicon codicon-${approved ? 'pass-filled' : 'error'}`} />
        {approved ? t('decision.humanReviewApproved') : t('decision.humanReviewRejected')}
      </span>
    )
  }
  return (
    <span className={`badge ${decision}`}>
      {label[decision] ?? decision}
      {priority ? ` · ${priority}` : ''}
    </span>
  )
}

export function ConfidenceBar({ value }: { value: number }) {
  const pct = Math.max(0, Math.min(1, value)) * 100
  const color = value >= 0.9 ? 'var(--success)' : value >= 0.7 ? 'var(--warning)' : 'var(--danger)'
  return (
    <span className="row" style={{ gap: 6 }}>
      <span className="conf-bar"><span style={{ width: `${pct}%`, background: color }} /></span>
      <span className="mono">{value.toFixed(2)}</span>
    </span>
  )
}

export function Modal({ title, icon, onClose, children, footer, wide }: {
  title: ReactNode; icon?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean
}) {
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-header">
          <h3>{icon && <i className={`codicon codicon-${icon}`} />}{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label={t('common.close')} data-action="close"><i className="codicon codicon-close" /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  )
}

export function fileIcon(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'pdf') return 'file-pdf'
  if (['png', 'jpg', 'jpeg', 'tif', 'tiff', 'bmp', 'webp'].includes(ext)) return 'file-media'
  if (['xlsx', 'xls', 'xlsm', 'ods', 'csv', 'tsv'].includes(ext)) return 'table'
  if (['zip'].includes(ext)) return 'file-zip'
  if (['eml', 'msg'].includes(ext)) return 'mail'
  if (['json', 'xml', 'html', 'htm'].includes(ext)) return 'file-code'
  return 'file'
}
