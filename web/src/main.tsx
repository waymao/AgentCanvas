import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import 'tldraw/tldraw.css'
import './styles.css'
import { followVisibleArea } from './visible-area.ts'

followVisibleArea()

createRoot(document.getElementById('root')!).render(<App />)
