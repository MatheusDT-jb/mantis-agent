import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { useUi } from '../store'
import { addStrings, t } from '../i18n'
import { formatBytes } from '../hooks'

addStrings('en', { 'golden.tooLarge': '{name}: {size} is over the {limit} limit for a golden-records CSV' })
addStrings('pt', { 'golden.tooLarge': '{name}: {size} passa do limite de {limit} para um CSV de golden records' })

export default function GoldenPanel() {
  const qc = useQueryClient()
  const { goldenSetId, setGoldenSetId } = useUi()
  const meQ = useQuery<{ authenticated: boolean }>({ queryKey: ['me'], queryFn: api.me })
  const signedIn = !!meQ.data?.authenticated
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  const maxGolden = status.data?.limits?.maxGoldenBytes
  const [sizeError, setSizeError] = useState('')
  const sets = useQuery({ queryKey: ['golden-sets'], queryFn: api.goldenSets, enabled: signedIn })
  const active = sets.data?.find((s) => s.id === goldenSetId) ?? sets.data?.find((s) => s.isActive)
  const records = useQuery({ queryKey: ['golden', active?.id], queryFn: () => api.goldenRecords(active!.id), enabled: !!active && signedIn })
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

  const pick = (f: File) => {
    if (maxGolden && f.size > maxGolden) { setSizeError(t('golden.tooLarge', { name: f.name, size: formatBytes(f.size), limit: formatBytes(maxGolden) })); return }
    setSizeError('')
    validate.mutate(f)
  }

  if (meQ.data && !signedIn) {
    return (
      <div className="panel" data-tour="golden">
        <div className="panel-header"><span className="title"><i className="codicon codicon-database" /> {t('golden.title')}</span></div>
        <div className="panel-body"><div className="empty"><i className="codicon codicon-lock" />{t('gate.signInGolden')}</div></div>
      </div>
    )
  }

  return (
    <div className="panel" data-tour="golden">
      <div className="panel-header">
        <span className="title"><i className="codicon codicon-database" /> {t('golden.title')}</span>
        <button className="icon-btn" title={t('golden.uploadCsvTitle')} onClick={() => input.current?.click()}><i className="codicon codicon-cloud-upload" /></button>
        <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = '' }} />
      </div>
      <div className="panel-body">
        <div className="col" style={{ padding: 10 }}>
          {sizeError && <div className="error-text">{sizeError}</div>}
          {sets.data && sets.data.length === 0 && !validation && (
            <div className="empty cta">
              <i className="codicon codicon-database" />
              <strong>{t('golden.empty')}</strong>
              <span>{t('golden.emptyHintBefore')} <span className="mono">emissor, cnpj, isin, ticker, classe, status</span> {t('golden.emptyHintAfter')}</span>
              <button className="btn primary" onClick={() => input.current?.click()}>
                <i className="codicon codicon-cloud-upload" /> {t('golden.uploadCsv')}
              </button>
            </div>
          )}
          {(sets.data?.length ?? 0) > 0 && (
          <div className="row">
            <select className="grow" value={active?.id ?? ''} onChange={(e) => setGoldenSetId(e.target.value)}>
              {(sets.data ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · v{s.version} · {t('golden.rows', { n: s.rows })}{s.isActive ? ` · ${t('golden.active')}` : ''}
                </option>
              ))}
            </select>
            {active && !active.isActive && (
              <button className="btn small" onClick={() => activate.mutate(active.id)}>{t('golden.setActive')}</button>
            )}
          </div>
          )}
          {active && (
            <div className="small muted">
              {t('golden.usedFor')} SHA-256 <span className="mono">{active.sha256.slice(0, 12)}…</span>
              {active.isDefault ? ` · ${t('golden.defaultSet')}` : ` · ${t('golden.uploadedBy', { user: active.uploadedBy })}`}
            </div>
          )}
          {validation && (
            <div className="card">
              <div className="row">
                <i className={`codicon codicon-${validation.valid ? 'pass-filled' : 'error'}`} style={{ color: validation.valid ? 'var(--success)' : 'var(--danger)' }} />
                <strong className="grow">{validation.file.name}</strong>
                <span className="small muted">{t('golden.rows', { n: validation.rows })}</span>
              </div>
              {validation.valid ? (
                <div className="row">
                  <input type="text" className="grow" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('golden.setName')} />
                  <button className="btn primary small" disabled={upload.isPending} onClick={() => upload.mutate()}>{t('golden.saveActivate')}</button>
                  <button className="btn small" onClick={() => setValidation(null)}>{t('common.cancel')}</button>
                </div>
              ) : (
                <>
                  <ul className="error-text" style={{ margin: 0, paddingLeft: 18 }}>
                    {validation.errors.slice(0, 12).map((e) => <li key={e}>{e}</li>)}
                  </ul>
                  <div className="small muted">{t('golden.requiredColumns')}</div>
                  <button className="btn small" onClick={() => setValidation(null)}>{t('common.dismiss')}</button>
                </>
              )}
            </div>
          )}
          {upload.error && <div className="error-text">{(upload.error as Error).message}</div>}
          {active && <input type="text" placeholder={t('golden.filter')} value={filter} onChange={(e) => setFilter(e.target.value)} />}
        </div>
        {active && (
        <table className="grid">
          <thead>
            <tr><th>{t('golden.colIssuer')}</th><th>Ticker</th><th>ISIN</th><th>{t('golden.colClass')}</th><th>{t('golden.colStatus')}</th></tr>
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
