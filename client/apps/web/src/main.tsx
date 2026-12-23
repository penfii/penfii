// Desktop packaging (Tauri) is later; this slice runs as the web client.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App, claimTab, loadInitialCatalog, loadPreview, startPushOwner } from '@penfii/client'

const root = document.getElementById('root')
if (!root) throw new Error('root element missing')

// Before anything asks who is signed in: what a tab of an earlier version did is recorded for the service worker.
startPushOwner()

// A demo build installs its sample content first (an ordinary build has nothing to load), and the texts of
// the language the app opens in are fetched, so the first render already has them. The tab's draft id is claimed
// too: no draft is read or written before it is known whether this tab is a duplicate of another (PFI-245).
void Promise.all([loadPreview(), loadInitialCatalog(), claimTab()]).then(() => {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
