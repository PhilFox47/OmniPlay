import { useCallback, useEffect, useRef, useState } from 'react'
import type { PersonalFileEdit, PersonalFilesView } from '@shared/project-files'
import ProjectFileExplorer from '../../components/ProjectFileExplorer'
import { errorText } from '../../lantern/ui'
import { Pill } from '../../lantern/controls'

type Request = (revision?: number, action?: PersonalFileEdit) => Promise<PersonalFilesView>
type Waiter = { resolve: (view: PersonalFilesView) => void; reject: (error: Error) => void; timer: number }

/** Only the existing Player message handler accepts replies, after checking
 * the actual frame, origin and account. A fresh runtime invalidates waiters. */
export function useLiveProjectFiles(send: (message: Record<string, unknown>) => void, userId: number, attempt: number) {
  const [available, setAvailable] = useState(false)
  const waiters = useRef(new Map<string, Waiter>())
  const seq = useRef(0)
  useEffect(() => {
    setAvailable(false)
    return () => {
      for (const w of waiters.current.values()) { clearTimeout(w.timer); w.reject(new Error('The game was closed')) }
      waiters.current.clear()
    }
  }, [attempt])
  const request: Request = useCallback((revision, action) => new Promise((resolve, reject) => {
    const id = 'files-' + attempt + '-' + ++seq.current
    const timer = window.setTimeout(() => { waiters.current.delete(id); reject(new Error('The game did not answer. Refresh the files.')) }, 8000)
    waiters.current.set(id, { resolve, reject, timer })
    send({ type: 'renplay:project-files', userId, id, revision, action })
  }), [attempt, send, userId])
  const receive = (message: { id: string; view?: PersonalFilesView; error?: string }) => {
    const w = waiters.current.get(message.id)
    if (!w) return
    waiters.current.delete(message.id)
    clearTimeout(w.timer)
    if (message.view) w.resolve(message.view)
    else w.reject(new Error(message.error || 'The game did not return its files'))
  }
  return { available, setAvailable, request, receive }
}

export function LiveProjectFiles({ request, sync }: { request: Request; sync: { pending: number; online: boolean; lastSync: number } }) {
  const [view, setView] = useState<PersonalFilesView | null>(null)
  const [error, setError] = useState('')
  const refresh = useCallback(async () => {
    try { setView(await request()); setError('') }
    catch (e) { setError(errorText(e)) }
  }, [request])
  useEffect(() => { void refresh() }, [refresh])
  return <div className="stack px-3 pb-3" style={{ gap: 12 }}>
    <p className="small muted">Files in the running game. Changes take effect immediately and sync with your saves.</p>
    <p className="xs muted" role="status">{!sync.online ? 'Offline or sync blocked. Local changes are kept on this device.' : sync.pending ? 'Sync pending' : sync.lastSync ? 'Synced' : 'No pending sync'}</p>
    {error && <p role="alert" className="small">{error}</p>}
    {view ? <ProjectFileExplorer view={view} onRefresh={refresh} onEdit={async action => { setView(await request(view.revision, action)) }} live /> :
      <Pill variant="q" onClick={() => void refresh()}>Refresh files</Pill>}
  </div>
}
