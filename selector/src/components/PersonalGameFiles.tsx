import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { PersonalFileEdit, PersonalFilesResponse, ProjectRecoveryEntry } from '@shared/project-files'
import { api, userHeader } from '../lib/api'
import { deviceHeaders } from '../lib/device'
import { Pill } from '../lantern/controls'
import { errorText } from '../lantern/ui'
import ProjectFileExplorer, { downloadProjectFile } from './ProjectFileExplorer'

export function usePersonalGameFiles(gameId: string, userId: number | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['personal-files', gameId, userId],
    queryFn: () => api<PersonalFilesResponse>('/api/saves/' + encodeURIComponent(gameId) + '/project', { headers: userHeader(userId!) }),
    enabled: enabled && userId !== undefined,
    retry: false,
    staleTime: 0,
  })
}

type FilesQuery = ReturnType<typeof usePersonalGameFiles>

async function localRecovery(userId: number, profile: string) {
  return new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open('renplay', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('files', { keyPath: 'key' })
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('files', 'readonly')
      const request = tx.objectStore('files').get('project-files:' + userId + ':' + profile)
      tx.oncomplete = () => { db.close(); resolve(request.result?.projectRecord ?? null) }
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error) }
    }
  })
}

export default function PersonalGameFiles({ gameId, userId, query, onProfiles }: { gameId: string; userId: number; query: FilesQuery; onProfiles: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<'reset' | ProjectRecoveryEntry | null>(null)
  const data = query.data
  const path = '/api/saves/' + encodeURIComponent(gameId) + '/project'
  const headers = { ...userHeader(userId), 'x-omniplay-save-profile': data?.profile ?? '' }
  const refresh = async () => { const result = await query.refetch(); if (result.error) throw result.error }
  const unavailable = !data || data.active || data.pending || !!data.previousBase || query.isError
  const manage = async (action: PersonalFileEdit | { kind: 'recover'; source: string; id: string }) => {
    if (!data || unavailable || busy || data.revision === undefined) throw new Error('Refresh the files after closing the game.')
    await api(path + '/manage', { method: 'POST', headers, json: { baseBuild: data.baseBuild, expectedRevision: data.revision, action } })
    await refresh()
  }
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(errorText(e)) } finally { setBusy(false); setConfirm(null) }
  }
  const exportJson = (name: string, value: unknown) => downloadProjectFile(name, new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
  if (!data && query.isLoading) return <p className="small muted">Checking personal files</p>
  if (!data || !data.available) return <div className="stack"><p className="small muted">{query.error ? errorText(query.error) : 'This game does not support personal files.'}</p><Pill variant="q" onClick={() => void run(refresh)}>Refresh</Pill></div>
  if (data.needsProfile) return <div className="notice stack"><p>Activate isolated saves for this game to use personal files.</p><Pill onClick={onProfiles}>Save profiles</Pill></div>
  return <div className="stack" style={{ gap: 16 }}>
    <p className="small muted">Close the game on all devices before editing here. These are your own files, not the shared installation or mods.</p>
    {!data.active && !data.pending && !data.previousBase && !query.isError && <p className="xs muted" role="status">Server revision {data.revision}. No unfinished server checkpoint.</p>}
    {data.active && <p role="status" className="notice">The game is open. Use Game files inside the player to make live changes.</p>}
    {data.pending && <p role="alert" className="notice">An unfinished checkpoint needs attention. Reopen the game on the device that made it to finish syncing. Do not reset the project or its saves.</p>}
    {data.previousBase && <p role="alert" className="notice">The installed build has changed. Export a recovery copy before resetting personal files to the new base. Regular saves will not be changed.</p>}
    {query.isError && <p role="alert" className="small red">{errorText(query.error)}</p>}
    {data.view ? <ProjectFileExplorer key={data.profile} view={data.view} disabled={!!unavailable || busy} onEdit={manage} onRefresh={refresh} /> : <Pill variant="q" onClick={() => void run(refresh)}>Refresh files</Pill>}
    <section className="stack" style={{ gap: 10 }}>
      <h3 className="h3">Recovery</h3>
      <p className="small muted">Restoring a previous file state does not restore regular save slots. Use the matching save when necessary.</p>
      <div className="row wrap" style={{ gap: 8 }}>
        <Pill size="sm" variant="q" disabled={busy} onClick={() => void run(async () => {
          const value = await localRecovery(userId, data.profile!)
          if (!value) throw new Error('No local project record on this device')
          exportJson(gameId + '-local-project.json', value)
        })}>Export local files</Pill>
        <Pill size="sm" variant="q" disabled={busy} onClick={() => void run(async () => {
          const res = await fetch('/api/saves/' + encodeURIComponent(gameId) + '/export?recovery=1&profile=' + encodeURIComponent(data.profile!), { headers: { ...deviceHeaders(), ...headers } })
          if (!res.ok) throw new Error('Could not export the profile')
          downloadProjectFile(gameId + '-recovery.zip', await res.blob())
        })}>Profile recovery ZIP</Pill>
        <Pill size="sm" variant="d" disabled={busy || data.active || data.pending || query.isError} onClick={() => setConfirm('reset')}>Reset personal files</Pill>
      </div>
      {(data.recovery ?? []).map(item => <div className="row wrap" key={item.kind + item.id} style={{ gap: 6 }}>
        <div className="grow"><b className="small">{item.kind === 'history' ? 'Previous revision ' : 'Conflict from revision '}{item.revision}</b><p className="xs muted">{item.changes} changes{item.baseBuild !== data.baseBuild ? ' · Other build' : ''}</p></div>
        <Pill size="sm" variant="q" disabled={busy} onClick={() => void run(async () => exportJson(gameId + '-' + item.kind + '-' + item.id + '.json', await api(path + '/recovery?kind=' + item.kind + '&id=' + item.id, { headers })))}>Export</Pill>
        <Pill size="sm" variant="q" disabled={!!unavailable || busy || item.baseBuild !== data.baseBuild} onClick={() => setConfirm(item)}>Restore</Pill>
      </div>)}
      {!data.recovery?.length && <p className="xs muted">No previous revisions or conflicts yet.</p>}
      {confirm && <div role="alert" className="notice stack">
        <p className="small">{confirm === 'reset' ? 'Reset personal files to the installed originals?' : 'Replace the current personal files with this recovery copy?'} Your regular saves stay unchanged. The current file state is archived.</p>
        <div className="row wrap"><Pill size="sm" variant="q" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Pill><Pill size="sm" variant="d" disabled={busy || data.active || data.pending || query.isError} onClick={() => {
          const choice = confirm
          void run(async () => {
            if (choice === 'reset') { await api(path + '/reset', { method: 'POST', headers, json: { baseBuild: data.baseBuild, expectedRevision: data.revision, previousBase: data.previousBase } }); await refresh() }
            else {
              await api(path + '/manage', { method: 'POST', headers, json: { baseBuild: data.baseBuild, expectedRevision: data.revision, action: { kind: 'recover', source: choice.kind, id: choice.id } } })
              await refresh()
            }
          })
        }}>Confirm recovery</Pill></div>
      </div>}
      {error && <p role="alert" className="small red">{error}</p>}
    </section>
  </div>
}
