import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import ReactMarkdown from 'react-markdown'
import { api } from '../api'
import { formatBytes } from '../hooks'
import type { DocumentItem } from '../types'
import { fileIcon } from './common'
import { locale, t } from '../i18n'

// pdf.js is large: load it only when a PDF is previewed.
const PdfViewer = lazy(() => import('./PdfViewer'))

/** How the browser can show each format. Everything else falls back to the text the AI worker extracts. */
const PDF = ['pdf']
const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']
const TEXT = ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml']
const HTML = ['html', 'htm']

type View = 'original' | 'text'

export default function DocumentPreview({ doc, onClose }: { doc: DocumentItem; onClose: () => void }) {
  const ext = doc.fileName.split('.').pop()?.toLowerCase() ?? ''
  const native = PDF.includes(ext) || IMAGES.includes(ext) || TEXT.includes(ext) || HTML.includes(ext)
  // Text formats are already shown as text; the extracted view only adds value for rendered/binary formats.
  const canExtract = !TEXT.includes(ext)
  const [view, setView] = useState<View>(native ? 'original' : 'text')
  const url = `/api/documents/${doc.id}/content`

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="panel preview-panel">
      <div className="panel-header">
        <span className="title preview-title" title={doc.fileName}>
          <i className={`codicon codicon-${fileIcon(doc.fileName)}`} /> <span className="ellipsis">{doc.fileName}</span>
        </span>
        <a className="icon-btn" href={url} download={doc.fileName} title={t('preview.download')}><i className="codicon codicon-desktop-download" /></a>
        <button className="icon-btn" title={t('preview.closeTitle')} aria-label={t('preview.close')} data-action="close-preview" onClick={onClose}><i className="codicon codicon-close" /></button>
      </div>
      <div className="preview-meta small muted">
        {native && canExtract && (
          <div className="seg" role="tablist" aria-label={t('preview.mode')}>
            <button role="tab" aria-selected={view === 'original'} className={view === 'original' ? 'on' : ''} onClick={() => setView('original')}>{t('preview.original')}</button>
            <button role="tab" aria-selected={view === 'text'} className={view === 'text' ? 'on' : ''} onClick={() => setView('text')}
              title={t('preview.extractedTitle')}>{t('preview.extracted')}</button>
          </div>
        )}
        <span className="ellipsis" title={`${t('preview.uploaded', { date: new Date(doc.createdAt).toLocaleString(locale()) })}${doc.uploadedBy ? t('preview.uploadedBy', { user: doc.uploadedBy }) : ''}`}>
          {formatBytes(doc.sizeBytes)} · {new Date(doc.createdAt).toLocaleDateString(locale())}
        </span>
      </div>
      <div className="preview-body">
        {view === 'text' ? <ExtractedText id={doc.id} native={native} ext={ext} /> : <Original ext={ext} url={url} name={doc.fileName} />}
      </div>
    </div>
  )
}

function Original({ ext, url, name }: { ext: string; url: string; name: string }) {
  if (PDF.includes(ext)) {
    return (
      <Suspense fallback={<div className="empty"><i className="codicon codicon-loading spin" />{t('preview.loadingPdf')}</div>}>
        <PdfViewer url={url} />
      </Suspense>
    )
  }
  if (IMAGES.includes(ext)) return <div className="preview-image"><img src={`${url}?inline=true`} alt={name} /></div>
  return <FetchedText url={url} ext={ext} name={name} />
}

/** Text-based originals are fetched and rendered here, so nothing is executed (HTML goes into a sandboxed frame). */
function FetchedText({ url, ext, name }: { url: string; ext: string; name: string }) {
  const q = useQuery({ queryKey: ['doc-raw', url], queryFn: () => fetchText(url) })
  const body = useMemo(() => {
    const t = q.data ?? ''
    if (HTML.includes(ext)) return <iframe className="preview-frame" sandbox="" srcDoc={t} title={name} />
    if (ext === 'md' || ext === 'markdown') return <div className="preview-markdown"><ReactMarkdown
      // An uploaded document is untrusted: its images would load from any URL when the preview opens.
      components={{ img: ({ alt }) => <span className="muted">{alt ? `[${alt}]` : ''}</span> }}>{t}</ReactMarkdown></div>
    if (ext === 'csv' || ext === 'tsv') return <CsvTable text={t} delimiter={ext === 'tsv' ? '\t' : sniffDelimiter(t)} />
    if (ext === 'json') return <pre className="preview-text">{prettyJson(t)}</pre>
    return <pre className="preview-text">{t}</pre>
  }, [q.data, ext, name])
  if (q.isLoading) return <div className="empty"><i className="codicon codicon-loading spin" />{t('common.loading')}</div>
  if (q.error) return <div className="error-text" style={{ padding: 12 }}>{(q.error as Error).message}</div>
  return body
}

function ExtractedText({ id, native, ext }: { id: string; native: boolean; ext: string }) {
  const q = useQuery({ queryKey: ['doc-text', id], queryFn: () => api.documentText(id), staleTime: 5 * 60_000 })
  if (q.isLoading) {
    return <div className="empty"><i className="codicon codicon-loading spin" />{t('preview.extracting')}</div>
  }
  if (q.error) return <div className="error-text" style={{ padding: 12 }}>{(q.error as Error).message}</div>
  const parts = q.data?.parts ?? []
  return (
    <div className="col" style={{ gap: 10, padding: 10 }}>
      {!native && (
        <div className="card small preview-note">
          <i className="codicon codicon-info" /> {t('preview.cantDisplayBefore')} <b>.{ext}</b>{t('preview.cantDisplayAfter')}
        </div>
      )}
      {parts.length === 0 && <div className="empty">{t('preview.noText')}</div>}
      {parts.map((p, i) => (
        <div key={i} className="col" style={{ gap: 4 }}>
          {(parts.length > 1 || p.parser) && (
            <div className="small muted row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {parts.length > 1 && <b className="mono">{p.file_name}</b>}
              {p.parser && <span className="badge neutral">{p.parser}</span>}
              {p.source_kind && <span className="badge neutral">{p.source_kind}</span>}
              {p.pages ? <span>{t(p.pages === 1 ? 'preview.pagesOne' : 'preview.pagesMany', { n: p.pages })}</span> : null}
              {p.ocr_mean != null && <span className={`badge ${p.ocr_mean < 0.9 ? 'MEDIUM' : 'success'}`}>{t('preview.ocrMean', { value: p.ocr_mean.toFixed(3) })}</span>}
            </div>
          )}
          {p.error ? <div className="error-text">{p.error}</div> : <pre className="preview-text">{p.text || t('review.emptyValue')}</pre>}
          {p.warnings?.map((w) => <div key={w} className="small" style={{ color: 'var(--warning)' }}>{w}</div>)}
        </div>
      ))}
    </div>
  )
}

function CsvTable({ text, delimiter }: { text: string; delimiter: string }) {
  const rows = useMemo(() => parseCsv(text, delimiter).slice(0, 1000), [text, delimiter])
  if (rows.length === 0) return <div className="empty">{t('preview.emptyFile')}</div>
  const [head, ...rest] = rows
  return (
    <div style={{ overflow: 'auto', height: '100%' }}>
      <table className="grid">
        <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>{rest.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  )
}

async function fetchText(url: string): Promise<string> {
  let res: Response
  try {
    res = await fetch(url, { credentials: 'same-origin' })
  } catch {
    throw new Error(t('preview.backendUnreachable'))
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  const bytes = await res.arrayBuffer()
  const utf8 = new TextDecoder('utf-8').decode(bytes)
  // Brazilian notices are often Windows-1252: fall back when UTF-8 decoding produced replacement characters.
  return utf8.includes('\uFFFD') ? new TextDecoder('windows-1252').decode(bytes) : utf8
}

function prettyJson(t: string) {
  try {
    return JSON.stringify(JSON.parse(t), null, 2)
  } catch {
    return t
  }
}

function sniffDelimiter(text: string) {
  const first = text.split(/\r?\n/, 1)[0] ?? ''
  return (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ','
}

/** Minimal RFC 4180 parser (quoted fields, escaped quotes, newlines inside quotes). */
function parseCsv(text: string, d: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === d) { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.some((x) => x !== '')) rows.push(row)
      row = []
    } else field += c
  }
  row.push(field)
  if (row.some((x) => x !== '')) rows.push(row)
  return rows
}
