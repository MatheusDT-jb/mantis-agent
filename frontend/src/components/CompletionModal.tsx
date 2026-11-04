import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { DecisionBadge, Modal } from './common'
import { formatBytes } from '../hooks'

export default function CompletionModal() {
  const { completionRunId, setCompletionRunId, setRightTab, setReviewOpen } = useUi()
  const run = useQuery({ queryKey: ['run', completionRunId], queryFn: () => api.run(completionRunId!), enabled: !!completionRunId })
  if (!completionRunId || !run.data) return null
  const r = run.data
  const count = (d: string) => r.records.filter((x) => x.decision === d).length
  const review = r.records.filter((x) => x.decision === 'HUMAN_REVIEW')
  const close = () => setCompletionRunId(undefined)

  return (
    <Modal title={`Run ${r.shortId} finished`} icon="pass-filled" onClose={close} wide
      footer={
        <>
          <button className="btn" onClick={() => { setRightTab('chat'); close() }}><i className="codicon codicon-comment-discussion" /> Open chat</button>
          {review.length > 0 && <button className="btn" onClick={() => { setReviewOpen(true); close() }}><i className="codicon codicon-person" /> Review {review.length} item(s)</button>}
          <a className="btn primary" href={`/api/runs/${r.id}/artifacts.zip`}><i className="codicon codicon-cloud-download" /> Download everything (.zip)</a>
        </>
      }>
      <div className="kpis">
        <div className="kpi"><span className="v" style={{ color: 'var(--success)' }}>{count('AUTO_APPROVED')}</span><span className="l">Auto-approved</span></div>
        <div className="kpi"><span className="v" style={{ color: 'var(--primary)' }}>{count('APPROVED_WITH_NOTES')}</span><span className="l">Approved with notes</span></div>
        <div className="kpi"><span className="v" style={{ color: 'var(--human)' }}>{count('HUMAN_REVIEW')}</span><span className="l">Human review</span></div>
        <div className="kpi"><span className="v" style={{ color: 'var(--danger)' }}>{count('REJECTED')}</span><span className="l">Rejected</span></div>
      </div>
      {review.length > 0 && (
        <div className="card">
          <strong><i className="codicon codicon-person" /> Needs your attention</strong>
          {review.map((x) => (
            <div key={x.id} className="row small"><DecisionBadge decision={x.decision} priority={x.priority} /> {x.documentName}</div>
          ))}
          <div className="small muted">The chat lists every missing/uncertain field with its reason.</div>
        </div>
      )}
      <div className="card">
        <strong><i className="codicon codicon-files" /> Outputs</strong>
        <table className="grid">
          <tbody>
            {r.artifacts.map((a) => (
              <tr key={a.name}>
                <td><i className={`codicon codicon-${a.kind === 'record' ? 'json' : a.kind === 'exceptions' ? 'report' : 'note'}`} /> {a.name}</td>
                <td className="muted">{a.kind}{a.version > 1 ? ` · v${a.version}` : ''}</td>
                <td className="muted">{formatBytes(a.sizeBytes)}</td>
                <td><a className="icon-btn" href={`/api/runs/${r.id}/artifacts/${encodeURIComponent(a.name)}`} download={a.name}><i className="codicon codicon-desktop-download" /></a></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Modal>
  )
}
