import type { ReactNode } from 'react'
import type { StepStatus } from '../types'

const ICON: Record<string, string> = {
  success: 'pass-filled',
  warning: 'warning',
  failed: 'error',
  needs_human: 'person',
  running: 'loading',
  queued: 'circle-large-outline',
  skipped: 'circle-slash',
}

export function StatusIcon({ status }: { status: StepStatus | string }) {
  const icon = ICON[status] ?? 'circle-large-outline'
  return (
    <span className={`status-icon ${status}`} title={status}>
      <i className={`codicon codicon-${icon} ${status === 'running' ? 'spin' : ''}`} />
    </span>
  )
}

export function DecisionBadge({ decision, priority }: { decision?: string; priority?: string | null }) {
  if (!decision) return null
  const label: Record<string, string> = {
    AUTO_APPROVED: 'Auto-approved',
    APPROVED_WITH_NOTES: 'Approved w/ notes',
    HUMAN_REVIEW: 'Human review',
    REJECTED: 'Rejected',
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
          <button className="icon-btn" onClick={onClose} aria-label="Close"><i className="codicon codicon-close" /></button>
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
