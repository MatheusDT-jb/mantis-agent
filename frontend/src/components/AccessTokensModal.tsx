import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type AccessTokenItem } from '../api'
import { addStrings, locale, t } from '../i18n'
import { Modal } from './common'

addStrings('en', {
  'tokens.title': 'Access tokens',
  'tokens.intro': 'Tokens let scripts and MCP clients (VS Code, Copilot CLI, Claude…) use Mantis as you, with only the scopes you choose. A token is shown once; Mantis stores only its hash.',
  'tokens.new': 'New token',
  'tokens.name': 'Name',
  'tokens.namePlaceholder': 'e.g. VS Code MCP',
  'tokens.preset': 'Preset',
  'tokens.preset.mcp-workflow': 'MCP workflow',
  'tokens.preset.read-only': 'Read-only',
  'tokens.preset.full': 'Full',
  'tokens.scopes': 'Scopes',
  'tokens.expiry': 'Expires in (days)',
  'tokens.create': 'Create token',
  'tokens.copyNow': 'Copy your token now: it will not be shown again.',
  'tokens.copy': 'Copy',
  'tokens.copied': 'Copied',
  'tokens.mcpSnippet': 'VS Code .vscode/mcp.json (the token is asked for and stored by VS Code, never written to the file):',
  'tokens.list': 'Your tokens',
  'tokens.none': 'No tokens yet',
  'tokens.lastUsed': 'last used {when}',
  'tokens.neverUsed': 'never used',
  'tokens.expires': 'expires {when}',
  'tokens.revoke': 'Revoke',
  'tokens.status.active': 'active',
  'tokens.status.expired': 'expired',
  'tokens.status.revoked': 'revoked',
  'tokens.copilotWarning': 'The copilot scope lets the token spend your Copilot quota (server-side Copilot runs, double-check, review assistant).',
  'scope.documents:read': 'List and read documents',
  'scope.documents:write': 'Upload and delete documents',
  'scope.golden:read': 'Read golden records',
  'scope.golden:write': 'Upload and activate golden records',
  'scope.runs:read': 'Read runs, records and outputs',
  'scope.runs:write': 'Start and cancel runs',
  'scope.reviews:write': 'Resolve human reviews',
  'scope.chat': 'Ask Copilot about a run',
  'scope.telemetry:read': 'Read telemetry',
  'scope.copilot': 'Use your Copilot sign-in on the server',
})
addStrings('pt', {
  'tokens.title': 'Tokens de acesso',
  'tokens.intro': 'Tokens permitem que scripts e clientes MCP (VS Code, Copilot CLI, Claude…) usem o Mantis em seu nome, só com os escopos escolhidos. O token aparece uma única vez; o Mantis guarda apenas o hash.',
  'tokens.new': 'Novo token',
  'tokens.name': 'Nome',
  'tokens.namePlaceholder': 'ex.: VS Code MCP',
  'tokens.preset': 'Modelo',
  'tokens.preset.mcp-workflow': 'Fluxo MCP',
  'tokens.preset.read-only': 'Somente leitura',
  'tokens.preset.full': 'Completo',
  'tokens.scopes': 'Escopos',
  'tokens.expiry': 'Expira em (dias)',
  'tokens.create': 'Criar token',
  'tokens.copyNow': 'Copie o token agora: ele não será mostrado de novo.',
  'tokens.copy': 'Copiar',
  'tokens.copied': 'Copiado',
  'tokens.mcpSnippet': '.vscode/mcp.json do VS Code (o VS Code pede e guarda o token; ele nunca fica no arquivo):',
  'tokens.list': 'Seus tokens',
  'tokens.none': 'Nenhum token ainda',
  'tokens.lastUsed': 'usado {when}',
  'tokens.neverUsed': 'nunca usado',
  'tokens.expires': 'expira {when}',
  'tokens.revoke': 'Revogar',
  'tokens.status.active': 'ativo',
  'tokens.status.expired': 'expirado',
  'tokens.status.revoked': 'revogado',
  'tokens.copilotWarning': 'O escopo copilot permite que o token gaste sua cota do Copilot (execuções com Copilot no servidor, verificação dupla, assistente de revisão).',
  'scope.documents:read': 'Listar e ler documentos',
  'scope.documents:write': 'Enviar e excluir documentos',
  'scope.golden:read': 'Ler golden records',
  'scope.golden:write': 'Enviar e ativar golden records',
  'scope.runs:read': 'Ler execuções, registros e saídas',
  'scope.runs:write': 'Iniciar e cancelar execuções',
  'scope.reviews:write': 'Resolver revisões humanas',
  'scope.chat': 'Perguntar ao Copilot sobre uma execução',
  'scope.telemetry:read': 'Ler telemetria',
  'scope.copilot': 'Usar seu login do Copilot no servidor',
})

const MCP_SNIPPET = (url: string) => JSON.stringify({
  servers: {
    mantis: { type: 'http', url, headers: { Authorization: 'Bearer ${input:mantis-token}' } },
  },
  inputs: [{ id: 'mantis-token', type: 'promptString', password: true, description: 'Mantis access token' }],
}, null, 2)

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(locale(), { dateStyle: 'medium' }) : '')

export default function AccessTokensModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['tokens'], queryFn: api.tokens })
  const [name, setName] = useState('')
  const [preset, setPreset] = useState('mcp-workflow')
  const [scopes, setScopes] = useState<string[] | null>(null)
  const [days, setDays] = useState<number | null>(null)
  const [created, setCreated] = useState<{ token: string; name: string } | null>(null)
  const [copied, setCopied] = useState('')
  const [error, setError] = useState('')

  const chosen = useMemo(() => scopes ?? list.data?.presets[preset] ?? [], [scopes, list.data, preset])
  const expiry = days ?? list.data?.defaultDays ?? 30

  const create = useMutation({
    mutationFn: () => api.createToken(name.trim(), chosen, expiry),
    onSuccess: (r) => {
      setCreated({ token: r.token, name: r.name })
      setName('')
      setError('')
      qc.invalidateQueries({ queryKey: ['tokens'] })
    },
    onError: (e: Error) => setError(e.message),
  })
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeToken(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['tokens'] }),
  })

  const copy = async (text: string, what: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(what)
    setTimeout(() => setCopied(''), 1500)
  }
  const toggle = (s: string) => setScopes(chosen.includes(s) ? chosen.filter((x) => x !== s) : [...chosen, s])
  const status = useQuery({ queryKey: ['status'], queryFn: api.status })
  // The server tells where MCP lives (a fixed port in Dev); this origin + /mcp also works (proxied).
  const snippet = MCP_SNIPPET(status.data?.mcp?.url ?? `${window.location.origin}/mcp`)

  return (
    <Modal wide icon="key" title={t('tokens.title')} onClose={onClose}
      footer={<button className="btn primary" onClick={onClose}>{t('settings.done')}</button>}>
      <div className="small muted">{t('tokens.intro')}</div>

      {created && (
        <div className="token-created" data-testid="token-created">
          <div className="row" style={{ gap: 8 }}><i className="codicon codicon-warning" /><strong>{t('tokens.copyNow')}</strong></div>
          <div className="row" style={{ gap: 8 }}>
            <code className="mono grow token-value">{created.token}</code>
            <button className="btn" onClick={() => copy(created.token, 'token')}>
              <i className={`codicon codicon-${copied === 'token' ? 'check' : 'copy'}`} /> {copied === 'token' ? t('tokens.copied') : t('tokens.copy')}
            </button>
          </div>
          <div className="small muted">{t('tokens.mcpSnippet')}</div>
          <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
            <pre className="mono grow token-snippet">{snippet}</pre>
            <button className="btn" onClick={() => copy(snippet, 'snippet')}>
              <i className={`codicon codicon-${copied === 'snippet' ? 'check' : 'copy'}`} />
            </button>
          </div>
        </div>
      )}

      <div className="section-label">{t('tokens.new')}</div>
      <div className="token-form">
        <label className="field">
          <span>{t('tokens.name')}</span>
          <input value={name} maxLength={100} placeholder={t('tokens.namePlaceholder')} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('tokens.preset')}</span>
          <select value={scopes ? '' : preset} onChange={(e) => { setPreset(e.target.value); setScopes(null) }}>
            {scopes && <option value="">—</option>}
            {Object.keys(list.data?.presets ?? {}).map((p) => <option key={p} value={p}>{t(`tokens.preset.${p}`)}</option>)}
          </select>
        </label>
        <label className="field">
          <span>{t('tokens.expiry')}</span>
          <input type="number" min={1} max={list.data?.maxDays ?? 365} value={expiry} onChange={(e) => setDays(Number(e.target.value))} />
        </label>
      </div>
      <div className="small muted" style={{ marginTop: 8 }}>{t('tokens.scopes')}</div>
      <div className="scope-grid">
        {(list.data?.scopes ?? []).map((s) => (
          <label key={s} className="scope-item" title={t(`scope.${s}`)}>
            <input type="checkbox" checked={chosen.includes(s)} onChange={() => toggle(s)} />
            <span className="mono">{s}</span>
            <span className="small muted">{t(`scope.${s}`)}</span>
          </label>
        ))}
      </div>
      {chosen.includes('copilot') && <div className="small muted"><i className="codicon codicon-info" /> {t('tokens.copilotWarning')}</div>}
      {error && <div className="error-text">{error}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
        <button className="btn primary" disabled={!name.trim() || chosen.length === 0 || create.isPending} onClick={() => create.mutate()}>
          <i className={`codicon codicon-${create.isPending ? 'loading spin' : 'add'}`} /> {t('tokens.create')}
        </button>
      </div>

      <div className="section-label">{t('tokens.list')}</div>
      {(list.data?.tokens ?? []).length === 0 && <div className="small muted">{t('tokens.none')}</div>}
      <ul className="token-list">
        {(list.data?.tokens ?? []).map((tk: AccessTokenItem) => (
          <li key={tk.id} className={`token-item ${tk.status}`}>
            <div className="grow">
              <div className="row" style={{ gap: 8 }}>
                <strong>{tk.name}</strong>
                <code className="mono small">{tk.prefix}…</code>
                <span className={`pill ${tk.status}`}>{t(`tokens.status.${tk.status}`)}</span>
              </div>
              <div className="small muted">
                {tk.scopes.join(' · ')} — {tk.lastUsedAt ? t('tokens.lastUsed', { when: fmt(tk.lastUsedAt) }) : t('tokens.neverUsed')}
                {' · '}{t('tokens.expires', { when: fmt(tk.expiresAt) })}
              </div>
            </div>
            {tk.status === 'active' && (
              <button className="btn" onClick={() => revoke.mutate(tk.id)} disabled={revoke.isPending}>
                <i className="codicon codicon-trash" /> {t('tokens.revoke')}
              </button>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  )
}
