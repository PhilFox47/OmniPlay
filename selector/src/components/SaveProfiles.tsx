import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { Game, SaveProfilesResponse } from '@shared/api'
import { bytes } from '@shared/format'
import { api, post } from '../lib/api'
import { Pill } from '../lantern/controls'
import { Confirm, errorText, useToast } from '../lantern/ui'
import { deviceHeaders } from '../lib/device'
import { exportLegacyBrowserSaves, recoveryFiles } from '../lib/browser-save-recovery'
import type { Me } from '@shared/api'

const runtime = (domain: string) => domain === 'python2' ? 'Ren’Py 7 / Python 2' : 'Ren’Py 8 / Python 3'

export default function SaveProfiles({ game }: { game: Game }) {
  const path = '/api/saves/' + game.id
  const qc = useQueryClient(), toast = useToast()
  const { data, isLoading, error } = useQuery({
    queryKey: ['save-profiles', game.id, game.engine],
    queryFn: () => api<SaveProfilesResponse>(path + '/profile'),
    retry: false,
  })
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const importRef = useRef<HTMLInputElement>(null)
  const importProfile = useRef<string | null>(null)
  if (isLoading) return <p className="small muted">Checking save profiles</p>
  if (error || !data) return null
  const current = data.profiles.find(p => p.current)
  const files = data.files.filter(f => !!f.sha256 && !!f.format?.protocol && f.format.compatibility !== 'incompatible')
  const selection = files.filter(f => chosen[f.name] === f.sha256).map(f => ({ name: f.name, sha256: f.sha256! }))
  const canMigrate = !current?.hasStorage
  const canAdopt = !!current?.hasStorage && !data.isolated
  const migrate = async () => {
    setConfirm(false)
    setBusy(true)
    try {
      await post(path + '/profile/migrate', { profile: data.profile, files: canAdopt ? [] : selection, keepExisting: canAdopt })
      setChosen({})
      for (const key of [['save-profiles', game.id], ['personal-files', game.id], ['saves', game.id], ['game', game.id], ['games']]) void qc.invalidateQueries({ queryKey: key })
      toast('Save profiles updated. Original files are kept.', 'success')
    } catch (e) { toast(errorText(e), 'error') } finally { setBusy(false) }
  }
  const upload = async (selected: FileList | null) => {
    const id = importProfile.current
    if (!selected?.length || !id) return
    setBusy(true)
    try {
      const body = new FormData()
      for (const file of Array.from(selected)) {
        const files = file.name.endsWith('.browser-saves.json') ? await recoveryFiles(file, game.saveDir!) : [file]
        for (const restored of files) body.append('files', restored, restored.name)
      }
      if (!body.has('files')) throw new Error('No recoverable files. Old deletions are never replayed.')
      const res = await fetch(path + '/import?profile=' + encodeURIComponent(id), { method: 'POST', headers: deviceHeaders(), body })
      const report = await res.json()
      if (!res.ok) throw new Error(report.error || 'Import failed')
      toast('Imported ' + report.imported.length + ' files' + (report.skipped.length ? '. Skipped ' + report.skipped.length + ': ' + report.skipped.map((f: { reason: string }) => f.reason).join('. ') : ''), report.imported.length ? 'success' : 'error')
      for (const key of [['save-profiles', game.id], ['saves', game.id], ['game', game.id], ['games']]) void qc.invalidateQueries({ queryKey: key })
    } catch (e) { toast(errorText(e), 'error') } finally {
      if (importRef.current) importRef.current.value = ''
      setBusy(false)
    }
  }
  const browserRecovery = async () => {
    try {
      const me = await api<Me>('/api/me')
      const result = await exportLegacyBrowserSaves(me.user.id, game.saveDir!)
      if (!result.count) { toast('No unsynced legacy saves for this game on this device.'); return }
      const url = URL.createObjectURL(result.blob), link = document.createElement('a')
      link.href = url
      link.download = game.id + '.browser-saves.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast('Local recovery file exported. Choose Import on the intended runtime profile to recover it.', 'success')
    } catch (e) { toast(errorText(e), 'error') }
  }
  const download = async (id: string | null, recovery = false) => {
    try {
      const res = await fetch(path + '/export?' + (id ? 'profile=' + encodeURIComponent(id) + (recovery ? '&recovery=1' : '') : 'legacy=1'), { headers: deviceHeaders() })
      if (!res.ok) throw new Error('Could not export this profile')
      const url = URL.createObjectURL(await res.blob()), link = document.createElement('a')
      link.href = url
      link.download = game.id + '-' + (id ? id.slice(0, 8) : 'legacy') + (recovery ? '-recovery.zip' : '-saves.zip')
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e) { toast(errorText(e), 'error') }
  }
  return (
    <details className="notice" style={{ display: 'block', marginBottom: 16 }} open={!data.isolated || undefined}>
      <summary className="t">Save profiles</summary>
      <div className="stack" style={{ gap: 12, marginTop: 12 }}>
        <input ref={importRef} type="file" multiple className="hidden" onChange={e => void upload(e.target.files)} />
        <Pill size="sm" variant="q" onClick={() => void browserRecovery()}>Export unsynced browser saves</Pill>
        <p className="xs muted">Only from this device. Legacy browser files have no verified runtime identity. Import them into the intended profile yourself.</p>
        <p className="small muted">{data.isolated ? 'Saves are isolated by installation, account and runtime.' : 'This game still uses its legacy save folder. Review the files below to switch to separate runtime profiles.'}</p>
        {data.profiles.map(p => (
          <div className="row wrap" key={p.id} style={{ gap: 8 }}>
            <div className="grow">
              <b>{runtime(p.domain)}</b>
              <p className="xs muted">{p.current && data.isolated ? 'Active' : p.current ? 'Ready to activate' : 'Inactive'} · {p.slots} saves · {p.files} files</p>
            </div>
            <Pill size="sm" variant="q" disabled={busy} onClick={() => { importProfile.current = p.id; importRef.current?.click() }}>Import</Pill>
            <Pill size="sm" variant="q" onClick={() => void download(p.id)}>Export</Pill>
            <Pill size="sm" variant="q" onClick={() => void download(p.id, true)}>Recovery ZIP</Pill>
          </div>
        ))}
        {(data.files.length > 0 || !data.isolated) && <>
          <div className="row wrap"><b className="grow">Legacy files</b>{data.files.length > 0 && <Pill size="sm" variant="q" onClick={() => void download(null)}>Export legacy files</Pill>}</div>
          <p className="small muted">Original files are never deleted. Select only files you know belong to this installation and runtime. An unknown format is not proof of compatibility.</p>
          {data.candidates.length > 1 && <p className="small amber">Several games share this legacy folder. Check the origin of each file.</p>}
          {data.files.map(f => {
            const eligible = files.includes(f)
            return <label className="row wrap" key={f.name} style={{ gap: 8 }}>
              <input type="checkbox" disabled={!eligible || !canMigrate || busy} checked={eligible && chosen[f.name] === f.sha256} onChange={e => setChosen(old => ({ ...old, [f.name]: e.target.checked ? f.sha256! : '' }))} />
              <span className="grow">{f.name}</span>
              <span className="xs muted">{bytes(f.size)} · {f.format?.compatibility === 'incompatible' ? 'Incompatible' : eligible ? 'Unknown origin' : 'Archive only'}</span>
            </label>
          })}
          {canMigrate ? <Pill variant="p" disabled={busy} onClick={() => setConfirm(true)}>{data.isolated ? 'Copy selected legacy files' : 'Activate save profiles'}</Pill> : canAdopt ? <Pill variant="p" disabled={busy} onClick={() => setConfirm(true)}>Activate existing profile</Pill> : <p className="small muted">This profile already contains files. Import individual saves from the save browser rather than replacing it.</p>}
        </>}
      </div>
      <Confirm open={confirm} onClose={() => setConfirm(false)} title="Activate save profiles?" confirmLabel="Continue" onConfirm={migrate}>
        Close the game on all devices first. {canAdopt ? 'The existing profile is kept unchanged.' : selection.length + ' selected files will be copied.'} All legacy files remain available in the original folder. Reopen the game after this change.
      </Confirm>
    </details>
  )
}
