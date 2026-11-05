import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@vscode/codicons/dist/codicon.css'
import './theme.css'
import Root from './Root.tsx'
import { useUi } from './store'

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } },
})

document.documentElement.lang = useUi.getState().lang === 'pt' ? 'pt-BR' : 'en'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <Root />
    </QueryClientProvider>
  </StrictMode>,
)
