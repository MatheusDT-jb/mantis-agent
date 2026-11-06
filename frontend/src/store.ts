import { create } from 'zustand'
import { detectLang, type Lang } from './i18n'

type RightTab = 'dashboard' | 'chat'
export type PipelineMode = 'hybrid' | 'copilot'

/**
 * The mode a run uses here: an environment started without local models (`-Models Copilot`) can only run Copilot-only.
 * That limit belongs to the environment, so it is applied here and never written over the user's saved choice (which
 * the app and the mantis CLI share): back on local models, the saved mode applies again.
 */
export const effectivePipelineMode = (saved: PipelineMode, envModels?: string): PipelineMode =>
  envModels === 'Copilot' ? 'copilot' : saved
/** Copilot model ids for classify / extract / investigate / chat / review; Ollama model for local_extract */
export interface ModelChoices { classify: string; extract: string; investigate: string; local_extract: string; chat: string; review: string }

const EMPTY_MODELS: ModelChoices = { classify: '', extract: '', investigate: '', local_extract: '', chat: '', review: '' }

function loadModels(): ModelChoices {
  try {
    return { ...EMPTY_MODELS, ...(JSON.parse(localStorage.getItem('cae.models') ?? '{}') as Partial<ModelChoices>) }
  } catch {
    return EMPTY_MODELS
  }
}

interface UiState {
  selectedDocs: Set<string>
  toggleDoc: (id: string) => void
  setSelectedDocs: (ids: string[]) => void
  /** The selected run (a container of documents, planning/13); remembered by the browser. */
  currentRunId?: string
  setCurrentRunId: (id?: string) => void
  /** The execution picked in the Executions selector (undefined: the run's latest). */
  executionId?: string
  setExecutionId: (id?: string) => void
  /** The execution the dashboard, chat and reviews show (the picked one or the latest). */
  viewedExecutionId?: string
  setViewedExecutionId: (id?: string) => void
  rightTab: RightTab
  setRightTab: (t: RightTab) => void
  completionRunId?: string
  setCompletionRunId: (id?: string) => void
  reviewOpen: boolean
  setReviewOpen: (open: boolean) => void
  /** recordId to focus when the review modal opens (e.g. from a "Human review" badge) */
  reviewFocus?: string
  openReview: (recordId?: string) => void
  recordView?: { runId: string; recordId: string }
  setRecordView: (v?: { runId: string; recordId: string }) => void
  theme: 'light' | 'dark'
  toggleTheme: () => void
  policyProfile: string
  setPolicyProfile: (p: string) => void
  /** run setting: let Copilot double-check uncertain documents */
  useCopilot: boolean
  setUseCopilot: (on: boolean) => void
  /** hybrid: Laya + Ollama + Copilot · copilot: Copilot classifies, extracts and investigates */
  pipelineMode: PipelineMode
  setPipelineMode: (m: PipelineMode) => void
  /** model per LLM step ('' = default) */
  models: ModelChoices
  setModel: (step: keyof ModelChoices, model: string) => void
  /** applies the run settings saved in the app for the signed-in user (also kept in the browser) */
  applySettings: (s: { pipelineMode: PipelineMode; useCopilot: boolean; policyProfile: string; models: Partial<ModelChoices> }) => void
  settingsOpen: boolean
  setSettingsOpen: (open: boolean) => void
  lang: Lang
  setLang: (lang: Lang) => void
  tourOpen: boolean
  setTourOpen: (open: boolean) => void
  telemetryOpen: boolean
  setTelemetryOpen: (open: boolean) => void
  /** The account window and its tab (null: closed). */
  accountTab: 'profile' | 'password' | 'github' | 'devices' | 'delete' | null
  setAccountTab: (tab: UiState['accountTab']) => void
  previewDocId?: string
  setPreviewDocId: (id?: string) => void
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
  currentRunId: localStorage.getItem('cae.currentRun') ?? undefined,
  setCurrentRunId: (currentRunId) => {
    if (currentRunId) localStorage.setItem('cae.currentRun', currentRunId)
    else localStorage.removeItem('cae.currentRun')
    set((s) => (s.currentRunId === currentRunId ? {} : { currentRunId, executionId: undefined, selectedDocs: new Set() }))
  },
  setExecutionId: (executionId) => set({ executionId }),
  setViewedExecutionId: (viewedExecutionId) => set({ viewedExecutionId }),
  rightTab: 'dashboard',
  setRightTab: (rightTab) => set({ rightTab }),
  setCompletionRunId: (completionRunId) => set({ completionRunId }),
  reviewOpen: false,
  setReviewOpen: (reviewOpen) => set({ reviewOpen, ...(reviewOpen ? {} : { reviewFocus: undefined }) }),
  openReview: (reviewFocus) => set({ reviewOpen: true, reviewFocus }),
  setRecordView: (recordView) => set({ recordView }),
  theme: (localStorage.getItem('cae.theme') as 'light' | 'dark') ?? 'light',
  toggleTheme: () =>
    set((s) => {
      const theme = s.theme === 'light' ? 'dark' : 'light'
      localStorage.setItem('cae.theme', theme)
      return { theme }
    }),
  policyProfile: localStorage.getItem('cae.policyProfile') ?? 'case',
  setPolicyProfile: (policyProfile) => {
    localStorage.setItem('cae.policyProfile', policyProfile)
    set({ policyProfile })
  },
  useCopilot: localStorage.getItem('cae.useCopilot') !== 'false',
  setUseCopilot: (useCopilot) => {
    localStorage.setItem('cae.useCopilot', String(useCopilot))
    set({ useCopilot })
  },
  pipelineMode: localStorage.getItem('cae.pipelineMode') === 'copilot' ? 'copilot' : 'hybrid',
  setPipelineMode: (pipelineMode) => {
    localStorage.setItem('cae.pipelineMode', pipelineMode)
    set({ pipelineMode })
  },
  models: loadModels(),
  setModel: (step, model) =>
    set((s) => {
      const models = { ...s.models, [step]: model }
      localStorage.setItem('cae.models', JSON.stringify(models))
      return { models }
    }),
  applySettings: ({ pipelineMode, useCopilot, policyProfile, models }) => {
    const merged = { ...EMPTY_MODELS, ...models }
    localStorage.setItem('cae.pipelineMode', pipelineMode)
    localStorage.setItem('cae.useCopilot', String(useCopilot))
    localStorage.setItem('cae.policyProfile', policyProfile)
    localStorage.setItem('cae.models', JSON.stringify(merged))
    set({ pipelineMode, useCopilot, policyProfile, models: merged })
  },
  settingsOpen: false,
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  lang: detectLang(),
  setLang: (lang) => {
    localStorage.setItem('cae.lang', lang)
    document.documentElement.lang = lang === 'pt' ? 'pt-BR' : 'en'
    set({ lang })
  },
  // offered automatically on the first visit
  tourOpen: localStorage.getItem('cae.tourDone') !== '1',
  setTourOpen: (tourOpen) => set({ tourOpen }),
  telemetryOpen: false,
  setTelemetryOpen: (telemetryOpen) => set({ telemetryOpen }),
  accountTab: null,
  setAccountTab: (accountTab) => set({ accountTab }),
  setPreviewDocId: (previewDocId) => set({ previewDocId }),
}))
