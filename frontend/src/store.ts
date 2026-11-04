import { create } from 'zustand'

type RightTab = 'dashboard' | 'chat'

interface UiState {
  selectedDocs: Set<string>
  toggleDoc: (id: string) => void
  setSelectedDocs: (ids: string[]) => void
  goldenSetId?: string
  setGoldenSetId: (id?: string) => void
  currentRunId?: string
  setCurrentRunId: (id?: string) => void
  rightTab: RightTab
  setRightTab: (t: RightTab) => void
  completionRunId?: string
  setCompletionRunId: (id?: string) => void
  reviewOpen: boolean
  setReviewOpen: (open: boolean) => void
  recordView?: { runId: string; recordId: string }
  setRecordView: (v?: { runId: string; recordId: string }) => void
  theme: 'light' | 'dark'
  toggleTheme: () => void
  policyProfile: string
  setPolicyProfile: (p: string) => void
  telemetryOpen: boolean
  setTelemetryOpen: (open: boolean) => void
}

export const useUi = create<UiState>((set) => ({
  selectedDocs: new Set(),
  toggleDoc: (id) =>
    set((s) => {
      const next = new Set(s.selectedDocs)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return { selectedDocs: next }
    }),
  setSelectedDocs: (ids) => set({ selectedDocs: new Set(ids) }),
  setGoldenSetId: (goldenSetId) => set({ goldenSetId }),
  currentRunId: localStorage.getItem('cae.currentRun') ?? undefined,
  setCurrentRunId: (currentRunId) => {
    if (currentRunId) localStorage.setItem('cae.currentRun', currentRunId)
    else localStorage.removeItem('cae.currentRun')
    set({ currentRunId })
  },
  rightTab: 'dashboard',
  setRightTab: (rightTab) => set({ rightTab }),
  setCompletionRunId: (completionRunId) => set({ completionRunId }),
  reviewOpen: false,
  setReviewOpen: (reviewOpen) => set({ reviewOpen }),
  setRecordView: (recordView) => set({ recordView }),
  theme: (localStorage.getItem('cae.theme') as 'light' | 'dark') ?? 'light',
  toggleTheme: () =>
    set((s) => {
      const theme = s.theme === 'light' ? 'dark' : 'light'
      localStorage.setItem('cae.theme', theme)
      return { theme }
    }),
  policyProfile: 'case',
  setPolicyProfile: (policyProfile) => set({ policyProfile }),
  telemetryOpen: false,
  setTelemetryOpen: (telemetryOpen) => set({ telemetryOpen }),
}))
