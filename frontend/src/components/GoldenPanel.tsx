import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'

export default function GoldenPanel() {
  const qc = useQueryClient()
  const { goldenSetId, setGoldenSetId } = useUi()
  const sets = useQuery({ queryKey: ['golden-sets'], queryFn: api.goldenSets })
  const active = sets.data?.find((s) => s.id === goldenSetId) ?? sets.data?.find((s) => s.isActive)
  const records = useQuery({ queryKey: ['golden', active?.id], queryFn: () => api.goldenRecords(active!.id), enabled: !!active })
  const [filter, setFilter] = useState('')
  const [validation, setValidation] = useState<{ file: File; valid: boolean; errors: string[]; rows: number } | null>(null)
  const [name, setName] = useState('')
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!goldenSetId && active) setGoldenSetId(active.id)
  }, [active, goldenSetId, setGoldenSetId])

  const validate = useMutation({
    mutationFn: (file: File) => api.validateGolden(file).then((r) => ({ ...r, file })),
    onSuccess: (r) => { setValidation(r); setName(r.file.name.replace(/\.csv$/i, '')) },
  })
  const upload = useMutation({
    mutationFn: () => api.uploadGolden(validation!.file, name || validation!.file.name),
    onSuccess: (r) => {
      setValidation(null)
      setGoldenSetId(r.id)
      qc.invalidateQueries({ queryKey: ['golden-sets'] })
    },
  })
  const activate = useMutation({
    mutationFn: (id: string) => api.activateGolden(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['golden-sets'] }),
  })

  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return (records.data ?? []).filter((r) => !f || Object.values(r).some((v) => String(v ?? '').toLowerCase().includes(f)))
  }, [records.data, filter])

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-database" /> Golden records</span>
        <button className="icon-btn" title="Upload your own CSV" onClick={() => input.current?.click()}><i className="codicon codicon-cloud-upload" /></button>
        <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) validate.mutate(f); e.target.value = '' }} />
      </div>
      <div className="panel-body">
        <div className="col" style={{ padding: 10 }}>
          {sets.data && sets.data.length === 0 && !validation && (
            <div className="empty cta">
              <i className="codicon codicon-database" />
              <strong>No golden records yet</strong>
              <span>Upload a CSV with the columns <span className="mono">emissor, cnpj, isin, ticker, classe, status</span> before starting a run.</span>
              <button className="btn primary" onClick={() => input.current?.click()}>
                <i className="codicon codicon-cloud-upload" /> Upload CSV
              </button>
            </div>
          )}
          {(sets.data?.length ?? 0) > 0 && (
          <div className="row">
            <select className="grow" value={active?.id ?? ''} onChange={(e) => setGoldenSetId(e.target.value)}>
              {(sets.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · v{s.version} · {s.rows} rows{s.isActive ? ' · active' : ''}
                </option>
              ))}
            </select>
            {active && !active.isActive && (
              <button className="btn small" onClick={() => activate.mutate(active.id)}>Set active</button>
            )}
          </div>
          )}
          {active && (
            <div className="small muted">
              Used to validate issuer, ISIN, ticker, CNPJ and share class. SHA-256 <span className="mono">{active.sha256.slice(0, 12)}…</span>
              {active.isDefault ? ' · default set' : ` · uploaded by ${active.uploadedBy}`}
            </div>
          )}
          {validation && (
            <div className="card">
              <div className="row">
                <i className={`codicon codicon-${validation.valid ? 'pass-filled' : 'error'}`} style={{ color: validation.valid ? 'var(--success)' : 'var(--danger)' }} />
                <strong className="grow">{validation.file.name}</strong>
                <span className="small muted">{validation.rows} rows</span>
              </div>
              {validation.valid ? (
                <div className="row">
                  <input type="text" className="grow" value={name} onChange={(e) => setName(e.target.value)} placeholder="Set name" />
                  <button className="btn primary small" disabled={upload.isPending} onClick={() => upload.mutate()}>Save & activate</button>
                  <button className="btn small" onClick={() => setValidation(null)}>Cancel</button>
                </div>
              ) : (
                <>
                  <ul className="error-text" style={{ margin: 0, paddingLeft: 18 }}>
                    {validation.errors.slice(0, 12).map((e) => <li key={e}>{e}</li>)}
                  </ul>
                  <div className="small muted">Required columns: emissor, cnpj, isin, ticker, classe, status (segmento_listagem optional).</div>
                  <button className="btn small" onClick={() => setValidation(null)}>Dismiss</button>
                </>
              )}
            </div>
          )}
          {upload.error && <div className="error-text">{(upload.error as Error).message}</div>}
          {active && <input type="text" placeholder="Filter by issuer, ticker, ISIN…" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        </div>
        {active && (
        <table className="grid">
          <thead>
            <tr><th>Issuer</th><th>Ticker</th><th>ISIN</th><th>Class</th><th>Status</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.isin} title={`CNPJ ${r.cnpj}${r.segmentoListagem ? ` · ${r.segmentoListagem}` : ''}`}>
                <td>{r.emissor}</td>
                <td className="mono">{r.ticker}</td>
                <td className="mono">{r.isin}</td>
                <td>{r.classe}</td>
                <td><span className={`badge ${r.status === 'ativo' ? 'success' : 'neutral'}`}>{r.status}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
        )}
        {records.isLoading && <div className="empty"><i className="codicon codicon-loading spin" /></div>}
      </div>
    </div>
  )
}
