import App from './App.tsx'
import { useUi } from './store'

/** Re-renders the whole UI when the language changes (components translate with the plain `t()` function). */
export default function Root() {
  const lang = useUi((s) => s.lang)
  return <App key={lang} />
}
