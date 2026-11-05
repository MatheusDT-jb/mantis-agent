import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import * as pdfjs from 'pdfjs-dist'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { t } from '../i18n'

// Rendered with pdf.js (canvas) instead of an <iframe>: works in every browser, including embedded ones without a PDF viewer.
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const PAD = 12

export default function PdfViewer({ url }: { url: string }) {
  const outer = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fitWidth, setFitWidth] = useState(0)
  const [zoom, setZoom] = useState(1)
  const anchor = useRef<{ x: number; y: number } | null>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number; id: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    // pdf.js ≥ 4.2.67 never evaluates code from the PDF (CVE-2024-4367 fix), so no eval opt-out is needed.
    const task = pdfjs.getDocument({ url, withCredentials: true })
    const state = { active: true }
    // Ignore the outcome of a load superseded by a newer one (URL change, StrictMode re-mount → "Loading aborted").
    task.promise.then((d) => state.active && setDoc(d), (e: Error) => state.active && setError(e.message))
    return () => { state.active = false; task.destroy() }
  }, [url])

  // Measure the outer element (never has scrollbars), not the scroller: a scrollbar appearing when zoomed in would
  // shrink the width → re-fit → scrollbar disappears → grow… an endless re-render loop.
  useEffect(() => {
    const el = outer.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.floor(entry.contentRect.width)
      setFitWidth((prev) => (Math.abs(prev - w) >= 2 ? w : prev))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /** Zoom keeping the point at the viewport center in place. */
  const applyZoom = useCallback((next: number) => {
    const s = scroller.current
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, +next.toFixed(2)))
    if (s && s.scrollWidth > 0) {
      anchor.current = {
        x: (s.scrollLeft + s.clientWidth / 2) / s.scrollWidth,
        y: (s.scrollTop + s.clientHeight / 2) / s.scrollHeight,
      }
    }
    setZoom(z)
  }, [])

  // After a zoom re-layout (page boxes are sized synchronously, see PdfPage), restore the anchored center.
  useLayoutEffect(() => {
    const s = scroller.current
    const a = anchor.current
    if (!s || !a) return
    anchor.current = null
    s.scrollLeft = a.x * s.scrollWidth - s.clientWidth / 2
    s.scrollTop = a.y * s.scrollHeight - s.clientHeight / 2
  }, [zoom])

  // Ctrl + wheel zooms (needs a non-passive listener to prevent the browser's page zoom).
  useEffect(() => {
    const s = scroller.current
    if (!s) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      setZoom((z) => {
        anchor.current = {
          x: (s.scrollLeft + s.clientWidth / 2) / s.scrollWidth,
          y: (s.scrollTop + s.clientHeight / 2) / s.scrollHeight,
        }
        return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, +(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1)).toFixed(2)))
      })
    }
    s.addEventListener('wheel', onWheel, { passive: false })
    return () => s.removeEventListener('wheel', onWheel)
  }, [])

  // Click-and-drag panning.
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const s = scroller.current
    if (!s || e.button !== 0) return
    drag.current = { x: e.clientX, y: e.clientY, left: s.scrollLeft, top: s.scrollTop, id: e.pointerId }
    s.setPointerCapture(e.pointerId)
    setDragging(true)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const s = scroller.current
    const d = drag.current
    if (!s || !d) return
    s.scrollLeft = d.left - (e.clientX - d.x)
    s.scrollTop = d.top - (e.clientY - d.y)
  }
  const endDrag = () => {
    const s = scroller.current
    if (s && drag.current) s.releasePointerCapture(drag.current.id)
    drag.current = null
    setDragging(false)
  }

  const pageWidth = Math.max(120, fitWidth - 2 * PAD - 14) * zoom // 14 ≈ reserved scrollbar gutter

  return (
    <div className="pdf-viewer" ref={outer}>
      <div className="pdf-toolbar small">
        <span className="muted">{doc ? t(doc.numPages === 1 ? 'preview.pagesOne' : 'preview.pagesMany', { n: doc.numPages }) : error ? '' : t('common.loading')}</span>
        <span className="grow" />
        <span className="muted pdf-hint">{t('pdf.hint')}</span>
        <button className="icon-btn" title={t('pdf.zoomOut')} disabled={zoom <= MIN_ZOOM} onClick={() => applyZoom(zoom - 0.25)}><i className="codicon codicon-zoom-out" /></button>
        <button className="btn small" title={t('pdf.fitWidth')} onClick={() => applyZoom(1)}>{Math.round(zoom * 100)}%</button>
        <button className="icon-btn" title={t('pdf.zoomIn')} disabled={zoom >= MAX_ZOOM} onClick={() => applyZoom(zoom + 0.25)}><i className="codicon codicon-zoom-in" /></button>
      </div>
      <div
        className={`pdf-pages ${dragging ? 'dragging' : ''}`}
        ref={scroller}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {error && <div className="error-text" style={{ padding: 12 }}>{t('pdf.renderError', { error })}</div>}
        {!doc && !error && <div className="empty"><i className="codicon codicon-loading spin" />{t('pdf.rendering')}</div>}
        {doc && fitWidth > 0 && Array.from({ length: doc.numPages }, (_, i) => (
          <PdfPage key={i} doc={doc} pageNumber={i + 1} width={pageWidth} />
        ))}
      </div>
    </div>
  )
}

function PdfPage({ doc, pageNumber, width }: { doc: PDFDocumentProxy; pageNumber: number; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState<number | null>(null) // height / width of the page

  useEffect(() => {
    const state = { cancelled: false }
    doc.getPage(pageNumber).then((p) => {
      if (state.cancelled) return
      const v = p.getViewport({ scale: 1 })
      setRatio(v.height / v.width)
    })
    return () => { state.cancelled = true }
  }, [doc, pageNumber])

  // Size the box immediately (smooth zoom: the previous bitmap is stretched until the sharp one is ready).
  const cssW = Math.floor(width)
  const cssH = ratio ? Math.floor(width * ratio) : undefined

  useEffect(() => {
    const state: { task: RenderTask | null; cancelled: boolean } = { task: null, cancelled: false }
    const timer = window.setTimeout(() => {
      doc.getPage(pageNumber).then((page) => {
        if (state.cancelled || !canvas.current) return
        const dpr = window.devicePixelRatio || 1
        const base = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: (cssW / base.width) * dpr })
        // Render off-screen, then swap: assigning width/height to the visible canvas would blank it mid-render.
        const off = document.createElement('canvas')
        off.width = Math.floor(viewport.width)
        off.height = Math.floor(viewport.height)
        state.task = page.render({ canvas: off, viewport })
        state.task.promise.then(() => {
          const c = canvas.current
          if (state.cancelled || !c) return
          c.width = off.width
          c.height = off.height
          c.getContext('2d')?.drawImage(off, 0, 0)
        }, () => { /* cancelled by a newer render (zoom/resize) */ })
      })
    }, 80) // debounce rapid zoom steps (Ctrl+wheel)
    return () => { state.cancelled = true; window.clearTimeout(timer); state.task?.cancel() }
  }, [doc, pageNumber, cssW])

  return <canvas ref={canvas} className="pdf-page" style={{ width: cssW, height: cssH }} aria-label={t('pdf.page', { n: pageNumber })} />
}
