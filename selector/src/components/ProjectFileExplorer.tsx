import { useEffect, useRef, useState } from 'react'
import { Download, File as FileIcon, FolderOpen, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react'
import { PROJECT_FILES_LIMITS, projectPathAllowed, type PersonalFileEdit, type PersonalFilesView } from '@shared/project-files'
import { Pill } from '../lantern/controls'
import { errorText } from '../lantern/ui'
import { bytes } from '@shared/format'

function decode(data: string) { return Uint8Array.from(atob(data), c => c.charCodeAt(0)) }
function encode(data: Uint8Array) {
  let binary = ''
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(binary)
}
function asText(data: string | null) {
  if (data === null) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decode(data))
    return /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) ? null : text
  } catch { return null }
}
export function downloadProjectFile(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name.split('/').pop() || 'personal-file'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** The same editor in the library and the player. The caller supplies the
 * authority: a revision on the server or the running engine's live view. */
export default function ProjectFileExplorer({ view, onEdit, onRefresh, disabled = false, live = false }: {
  view: PersonalFilesView
  onEdit: (action: PersonalFileEdit) => Promise<void>
  onRefresh: () => Promise<unknown>
  disabled?: boolean
  live?: boolean
}) {
  const [selected, setSelected] = useState('')
  const [showDeleted, setShowDeleted] = useState(false)
  const [target, setTarget] = useState('')
  const [draft, setDraft] = useState<string | null>(null)
  const [rename, setRename] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<PersonalFileEdit | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const upload = useRef<HTMLInputElement>(null)
  useEffect(() => { setDraft(null); setRename(null); setConfirm(null) }, [view.revision])
  const file = view.files.find(f => f.path === selected)
  const text = file ? asText(file.data) : null
  const locked = disabled || busy
  const allowed = (path: string) => projectPathAllowed(path, view.policy)
  const select = (path: string) => { setSelected(path); setDraft(null); setRename(null); setConfirm(null); setError('') }
  const act = async (action: PersonalFileEdit) => {
    if (locked) return
    setBusy(true); setError('')
    try {
      await onEdit(action)
      select(action.kind === 'rename' ? action.to : action.path)
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false); setConfirm(null) }
  }
  const refresh = async () => {
    setBusy(true); setError('')
    try { await onRefresh(); select(selected) } catch (e) { setError(errorText(e)) } finally { setBusy(false) }
  }
  const uploadFile = async (chosen: File | undefined) => {
    if (!chosen || locked) return
    const path = target || (selected && file ? selected : chosen.name)
    if (!allowed(path)) { setError('Enter an allowed file path first.'); return }
    if (chosen.size > PROJECT_FILES_LIMITS.fileBytes) { setError('The file is larger than 256 KiB.'); return }
    const action: PersonalFileEdit = { kind: 'write', path, data: encode(new Uint8Array(await chosen.arrayBuffer())) }
    if (view.files.some(f => f.path === path && f.data !== null)) setConfirm(action)
    else await act(action)
  }
  const visible = view.files.filter(f => showDeleted || f.data !== null)
  const groups = [
    { title: 'characters/', files: visible.filter(f => f.path.startsWith('characters/')) },
    { title: 'game/', files: visible.filter(f => f.path.startsWith('game/')) },
    { title: 'Game root', files: visible.filter(f => !f.path.includes('/')) },
  ]
  return <div className="stack" style={{ gap: 12 }}>
    <div className="row wrap">
      <b className="grow">Personal game files</b>
      <Pill size="sm" variant="q" icon={<RefreshCw />} disabled={busy} onClick={() => void refresh()}>Refresh</Pill>
    </div>
    {view.files.some(f => f.data === null) && <label className="row small muted"><input type="checkbox" checked={showDeleted} onChange={e => setShowDeleted(e.target.checked)} /> Show deleted originals</label>}
    {!visible.length && <p className="small muted">No personal story files here.</p>}
    {groups.filter(g => g.files.length).map(g => <div key={g.title} className="stack" style={{ gap: 4 }}>
      <div className="row small muted"><FolderOpen className="size-4" /> {g.title}</div>
      {g.files.map(f => <div className="row wrap" key={f.path} style={{ gap: 4, paddingLeft: 12 }}>
        <Pill size="sm" variant={f.path === selected ? 's' : 'q'} icon={<FileIcon />} onClick={() => select(f.path)} aria-pressed={f.path === selected} style={{ maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'normal', textAlign: 'left' }}>{f.path.split('/').pop()}</Pill>
        <span className="xs muted">{f.data === null ? 'Deleted' : (f.original === null ? 'Created' : f.original !== f.data ? 'Changed' : 'Original') + ' · ' + bytes(decode(f.data).length)}</span>
      </div>)}
    </div>)}
    {file && <div className="notice stack" style={{ gap: 10 }}>
      <b style={{ overflowWrap: 'anywhere' }}>{file.path}</b>
      {file.data === null ? <p className="small muted">This file is deleted.</p> : <>
        <p className="xs muted">{bytes(decode(file.data).length)}</p>
        {file.path.toLowerCase().endsWith('.png') && file.data.startsWith('iVBORw0KGgo') ? <img src={'data:image/png;base64,' + file.data} alt={file.path} className="max-h-64 max-w-full object-contain" /> :
          text !== null ? <label className="field"><span>Text contents</span><textarea className="input font-mono" rows={5} value={draft ?? text} readOnly={locked} onChange={e => setDraft(e.target.value)} /></label> :
          <p className="small muted">Binary file. Download or replace it to edit its contents.</p>}
        <div className="row wrap" style={{ gap: 6 }}>
          {draft !== null && draft !== text && <Pill size="sm" variant="p" disabled={locked} onClick={() => void act({ kind: 'write', path: file.path, data: encode(new TextEncoder().encode(draft)) })}>Save text</Pill>}
          <Pill size="sm" variant="q" icon={<Download />} onClick={() => downloadProjectFile(file.path, new Blob([decode(file.data!)]))}>Download</Pill>
          <Pill size="sm" variant="q" disabled={locked} onClick={() => { setTarget(file.path); upload.current?.click() }}>Replace</Pill>
          <Pill size="sm" variant="q" disabled={locked} onClick={() => setRename(file.path)}>Rename</Pill>
          <Pill size="sm" variant="d" icon={<Trash2 />} disabled={locked} onClick={() => setConfirm({ kind: 'delete', path: file.path })}>Delete</Pill>
        </div>
        {rename !== null && <label className="field"><span>New file path</span><input className="input" value={rename} onChange={e => setRename(e.target.value)} disabled={locked} /><Pill size="sm" disabled={locked || !allowed(rename) || rename === file.path} onClick={() => void act({ kind: 'rename', path: file.path, to: rename })}>Rename file</Pill></label>}
      </>}
      {file.original !== file.data && <Pill size="sm" variant="q" icon={<RotateCcw />} disabled={locked} onClick={() => setConfirm({ kind: 'restore', path: file.path })}>{file.original === null ? 'Remove personal file' : 'Restore original'}</Pill>}
    </div>}
    <label className="field"><span>New file path</span><input className="input" placeholder="characters/example.chr" value={target} disabled={locked} onChange={e => setTarget(e.target.value)} /></label>
    <div className="row wrap" style={{ gap: 6 }}>
      <input ref={upload} type="file" hidden onChange={e => { const chosen = e.target.files?.[0]; e.target.value = ''; void uploadFile(chosen).catch(e => setError(errorText(e))) }} />
      <Pill size="sm" icon={<Upload />} disabled={locked || !allowed(target)} onClick={() => upload.current?.click()}>Upload file</Pill>
      <Pill size="sm" disabled={locked || !allowed(target) || view.files.some(f => f.path === target && f.data !== null)} onClick={() => void act({ kind: 'write', path: target, data: '' })}>Create empty file</Pill>
    </div>
    {confirm && <div className="notice stack" role="alert" style={{ gap: 8 }}>
      <p className="small">{confirm.kind === 'delete' ? 'Delete ' : confirm.kind === 'restore' ? 'Restore or remove ' : 'Replace '}{confirm.path}? {live ? 'The game may react immediately.' : 'The previous personal state is kept in history.'}</p>
      <div className="row wrap"><Pill size="sm" variant="q" disabled={busy} onClick={() => setConfirm(null)}>Cancel</Pill><Pill size="sm" variant="d" disabled={locked} onClick={() => void act(confirm)}>Confirm change</Pill></div>
    </div>}
    {error && <p role="alert" className="small red">{error}</p>}
    <p className="xs muted">Only supported story data can be changed. Code and game assets are not included.</p>
  </div>
}
