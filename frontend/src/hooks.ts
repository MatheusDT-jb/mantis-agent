import { useEffect, useRef } from 'react'
import { HubConnectionBuilder, HubConnectionState, LogLevel, type HubConnection } from '@microsoft/signalr'
import { api } from './api'
import { useUi } from './store'
import type { UserSettings } from './types'

function currentSettings(): UserSettings {
  const s = useUi.getState()
  return { pipelineMode: s.pipelineMode, useCopilot: s.useCopilot, policyProfile: s.policyProfile, models: { ...s.models } }
}

/**
 * Keeps the Run settings (pipeline mode, models per step, policy, Copilot double-check) in the app for the signed-in
 * user, so the mantis CLI runs with the same choices. Saved settings win on sign-in; the first time, the browser's
 * choices are uploaded. Later changes are saved after a short pause.
 */
export function useSettingsSync(authenticated: boolean) {
  useEffect(() => {
    if (!authenticated) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: (() => void) | undefined
    api.mySettings()
      .then((r) => {
        if (cancelled) return
        if (r.saved) useUi.getState().applySettings(r.settings)
        else api.saveMySettings(currentSettings()).catch(() => undefined)
        // subscribe after applying, so the server's own settings are not echoed back
        unsubscribe = useUi.subscribe((s, prev) => {
          if (s.pipelineMode === prev.pipelineMode && s.useCopilot === prev.useCopilot && s.policyProfile === prev.policyProfile
            && s.models === prev.models) return
          clearTimeout(timer)
          timer = setTimeout(() => api.saveMySettings(currentSettings()).catch(() => undefined), 500)
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      clearTimeout(timer)
      unsubscribe?.()
    }
  }, [authenticated])
}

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
