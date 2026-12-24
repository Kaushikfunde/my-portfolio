import { StrictMode } from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import 'lenis/dist/lenis.css'
import './index.css'
import App from './App.jsx'

// Kick off the lazily loaded 3D hero chunk immediately instead of waiting for
// hydration to reach the hero, so the model can appear sooner on first load.
import('./components/AluChip3D').catch(() => {})

const container = document.getElementById('root')

const app = (
  <StrictMode>
    <App />
  </StrictMode>
)

if (container.firstElementChild) {
  hydrateRoot(container, app)
} else {
  createRoot(container).render(app)
}
