import { useEffect, useRef } from 'react'
import { HubConnectionBuilder, HubConnectionState, LogLevel, type HubConnection } from '@microsoft/signalr'

/** Subscribes to live run events (SignalR group per run). Invalidation is throttled to avoid refetch storms. */
export function useRunHub(runId: string | undefined, handlers: { onEvent: () => void; onCompleted: () => void }) {
  const ref = useRef(handlers)
  useEffect(() => {
    ref.current = handlers
  })

  useEffect(() => {
    if (!runId) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const throttled = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        ref.current.onEvent()
      }, 400)
    }
    const conn: HubConnection = new HubConnectionBuilder()
      .withUrl('/hubs/runs')
      .withAutomaticReconnect()
      .configureLogging(LogLevel.Warning)
      .build()
    conn.on('runEvent', throttled)
    conn.on('recordUpdated', throttled)
    conn.on('runCompleted', () => ref.current.onCompleted())
    conn.onreconnected(() => conn.invoke('Watch', runId))
    let disposed = false
    conn
      .start()
      .then(() => (disposed ? undefined : conn.invoke('Watch', runId)))
      .catch(() => undefined)
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      if (conn.state !== HubConnectionState.Disconnected) conn.stop()
    }
  }, [runId])
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function parseUtc(s?: string | null): Date | undefined {
  if (!s) return undefined
  return new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`)
}

export function formatDuration(ms?: number | null) {
  if (ms == null) return ''
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
}
