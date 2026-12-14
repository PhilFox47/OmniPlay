import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Game, GameMetadata } from '@shared/api'
import { put } from '../lib/api'
import { Pill } from '../lantern/controls'
import { errorText, useToast } from '../lantern/ui'
import Sheet from '../lantern/Sheet'

export default function MetadataEditor({ game }: { game: Game }) {
  const [open, setOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const qc = useQueryClient()
  const toast = useToast()
  const close = () => { if (!busy) setOpen(false) }
  const start = () => {
    setTitle(game.title)
    setSummary(game.summary ?? '')
    setError('')
    setOpen(true)
  }
  const save = async (reset = false) => {
    const patch: { [K in keyof GameMetadata]?: string | null } = reset ? { title: null, summary: null } : {}
    if (!reset && title.trim() !== game.title) patch.title = title.trim()
    if (!reset && summary.trim() !== (game.summary ?? '')) patch.summary = summary.trim()
    if (!Object.keys(patch).length) { setOpen(false); return }
    setBusy(true)
    setError('')
    try {
      const { game: updated } = await put<{ game: Game }>('/api/games/' + encodeURIComponent(game.id) + '/metadata', patch)
      qc.setQueryData(['game', game.id], updated)
      qc.setQueryData<Game[]>(['games'], (games) => games?.map((g) => g.id === updated.id ? updated : g))
      void qc.invalidateQueries({ queryKey: ['game', game.id] })
      void qc.invalidateQueries({ queryKey: ['games'] })
      setOpen(false)
      toast(reset ? 'Automatic metadata restored' : 'Game details saved', 'success')
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  return (
    <div style={{ marginTop: 12 }}>
      <Pill variant="s" size="sm" onClick={start}>Edit game details</Pill>
      <Sheet open={open} onClose={close} title="Edit game details" initial="input" footer={
        <>
          {game.metadata && <Pill variant="s" disabled={busy} onClick={() => void save(true)}>Restore automatic details</Pill>}
          <Pill variant="p" disabled={busy || !title.trim()} onClick={() => void save()}>Save</Pill>
        </>
      }>
        <div className="stack">
          <p className="small muted">Changes apply to everyone in your library. They stay when you reinstall the game or refresh the catalog.</p>
          <label className="field">
            <span>Title</span>
            <input className="input" value={title} maxLength={200} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="field">
            <span>Description</span>
            <textarea className="input" style={{ minHeight: 150, resize: 'vertical' }} value={summary} maxLength={12000} disabled={busy} onChange={(e) => setSummary(e.target.value)} />
          </label>
          {error && <p className="small red" role="alert">{error}</p>}
        </div>
      </Sheet>
    </div>
  )
}
