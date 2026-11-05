import { useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../api'
import { addStrings, t } from '../i18n'
import { formatBytes } from '../hooks'
import type { RunContainer } from '../types'

addStrings('en', {
  'golden.tooLarge': '{name}: {size} is over the {limit} limit for a golden-records CSV',
  'golden.library': 'Golden records · library',
  'golden.usedByRun': 'Used by this run',
  'golden.viewing': 'Your library',
  'golden.defaultStar': 'Default for new runs',
  'golden.makeDefault': 'Make it the default for new runs',
  'golden.useInRun': 'Use it in this run',
  'golden.save': 'Save',
  'golden.runsUsing': '{n} run(s)',
})
addStrings('pt', {
  'golden.tooLarge': '{name}: {size} passa do limite de {limit} para um CSV de golden records',
  'golden.library': 'Golden records · biblioteca',
  'golden.usedByRun': 'Usado por este lote',
  'golden.viewing': 'Sua biblioteca',
  'golden.defaultStar': 'Padrão para novos lotes',
  'golden.makeDefault': 'Tornar padrão para novos lotes',
  'golden.useInRun': 'Usar neste lote',
  'golden.save': 'Salvar',
  'golden.runsUsing': '{n} lote(s)',
})

/**
 * The account's golden-record library (planning/13 §6): the selector is the set the selected run validates against;
 * a star marks the default for new runs. A new CSV is added as a version, optionally used in this run.
 */
export default function GoldenPanel({ container }: { container?: RunContainer }) {
  const qc = useQueryClient()
  const meQ = useQuery<{ authenticated: boolean }>({ queryKey: ['me'], queryFn: api.me })
  const signedIn = !!meQ.data?.authenticated
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  const maxGolden = status.data?.limits?.maxGoldenBytes
  const [sizeError, setSizeError] = useState('')
  const sets = useQuery({ queryKey: ['golden-sets'], queryFn: api.goldenSets, enabled: signedIn })
  const [browsing, setBrowsing] = useState<string>()
  const editable = !!container && !container.archivedAt
  const fallback = sets.data?.find((s) => s.isActive) ?? sets.data?.[0]
  const shownId = container ? container.golden?.id ?? fallback?.id : browsing ?? fallback?.id
  const shown = sets.data?.find((s) => s.id === shownId)
  const records = useQuery({ queryKey: ['golden', shown?.id], queryFn: () => api.goldenRecords(shown!.id), enabled: !!shown && signedIn })
  const [filter, setFilter] = useState('')
  const [validation, setValidation] = useState<{ file: File; valid: boolean; errors: string[]; rows: number } | null>(null)
  const [name, setName] = useState('')
  const [useInRun, setUseInRun] = useState(true)
  const [makeDefault, setMakeDefault] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['golden-sets'] })
    qc.invalidateQueries({ queryKey: ['runContainer', container?.id] })
    qc.invalidateQueries({ queryKey: ['runs'] })
  }

  const validate = useMutation({
    mutationFn: (file: File) => api.validateGolden(file).then((r) => ({ ...r, file })),
    onSuccess: (r) => {
      setValidation(r)
      setName(r.file.name.replace(/\.csv$/i, ''))
      setUseInRun(editable)
      setMakeDefault(!(sets.data ?? []).some((s) => s.isActive))
    },
  })
  const upload = useMutation({
    mutationFn: () => api.uploadGolden(validation!.file, name || validation!.file.name,
      { runId: editable && useInRun ? container!.id : undefined, makeDefault }),
    onSuccess: (r) => {
      setValidation(null)
      if (!container) setBrowsing(r.id)
      refresh()
    },
  })
  const pickForRun = useMutation({
    mutationFn: (id: string) => api.updateRun(container!.id, { goldenSetId: id }),
    onSuccess: refresh,
  })
  const makeDefaultM = useMutation({
    mutationFn: (id: string) => api.makeDefaultGolden(id),
    onSuccess: refresh,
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
        <span className="title"><i className="codicon codicon-database" /> {t('golden.library')}</span>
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
            <>
              <label className="small muted">{container ? t('golden.usedByRun') : t('golden.viewing')}</label>
              <div className="row">
                <select className="grow" data-action="run-golden" value={shown?.id ?? ''} disabled={(!!container && !editable) || pickForRun.isPending}
                  onChange={(e) => (container ? pickForRun.mutate(e.target.value) : setBrowsing(e.target.value))}>
                  {container && !shown && <option value="">—</option>}
                  {(sets.data ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.isActive ? '★ ' : ''}{s.name} · v{s.version} · {t('golden.rows', { n: s.rows })}{s.runs ? ` · ${t('golden.runsUsing', { n: s.runs })}` : ''}
                    </option>
                  ))}
                </select>
                {shown && (
                  <button className="icon-btn" data-action="golden-default" disabled={shown.isActive || makeDefaultM.isPending}
                    title={shown.isActive ? t('golden.defaultStar') : t('golden.makeDefault')} aria-label={t('golden.makeDefault')}
                    onClick={() => makeDefaultM.mutate(shown.id)}>
                    <i className={`codicon codicon-${shown.isActive ? 'star-full' : 'star-empty'}`} />
                  </button>
                )}
              </div>
            </>
          )}
          {pickForRun.error && <div className="error-text">{(pickForRun.error as Error).message}</div>}
          {shown && (
            <div className="small muted">
              {t('golden.usedFor')} SHA-256 <span className="mono">{shown.sha256.slice(0, 12)}…</span>
              {shown.isDefault ? ` · ${t('golden.defaultSet')}` : ` · ${t('golden.uploadedBy', { user: shown.uploadedBy })}`}
              {shown.isActive ? ` · ★ ${t('golden.defaultStar')}` : ''}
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
                <>
                  <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('golden.setName')} />
                  {editable && (
                    <label className="row small"><input type="checkbox" checked={useInRun} onChange={(e) => setUseInRun(e.target.checked)} /> {t('golden.useInRun')}</label>
                  )}
                  <label className="row small"><input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} /> {t('golden.makeDefault')}</label>
                  <div className="row">
                    <button className="btn primary small" data-action="save-golden" disabled={upload.isPending} onClick={() => upload.mutate()}>{t('golden.save')}</button>
                    <button className="btn small" onClick={() => setValidation(null)}>{t('common.cancel')}</button>
                  </div>
                </>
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
          {shown && <input type="text" placeholder={t('golden.filter')} value={filter} onChange={(e) => setFilter(e.target.value)} />}
        </div>
        {shown && (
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
