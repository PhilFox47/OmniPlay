import { useId, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { MAX_PLAY_TIME_SECONDS, type Game, type GameResponse, type PlayTimeCorrection } from '@shared/api'
import { api, userHeader } from '../lib/api'
import { duration } from '../lib/format'
import { Pill } from '../lantern/controls'
import { errorText, useToast } from '../lantern/ui'
import Sheet from '../lantern/Sheet'

/** The personal total is independent of the recorded session history. */
export default function GameTime({ game, userId }: { game: Game; userId?: number }) {
  const qc = useQueryClient()
  const toast = useToast()
  const formId = useId()
  const [open, setOpen] = useState(false)
  const [expectedSeconds, setExpected] = useState(0)
  const [hours, setHours] = useState('0')
  const [minutes, setMinutes] = useState('0')
  const [seconds, setSeconds] = useState('0')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => { if (!busy) setOpen(false) }
  const start = () => {
    setExpected(game.playTime)
    setHours(String(Math.floor(game.playTime / 3600)))
    setMinutes(String(Math.floor(game.playTime % 3600 / 60)))
    setSeconds(String(game.playTime % 60))
    setError('')
    setOpen(true)
  }
  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['game', game.id] }),
    qc.invalidateQueries({ queryKey: ['games'] }),
  ])
  const save = async () => {
    if (busy || userId === undefined) return
    const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
    if (![hours, minutes, seconds].every(v => /^\d+$/.test(v)) ||
        Number(minutes) > 59 || Number(seconds) > 59 || !Number.isSafeInteger(total) || total > MAX_PLAY_TIME_SECONDS) {
      setError('Enter whole, non-negative hours and minutes and seconds from 0 to 59. The total must fit within 68 years.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const correction: PlayTimeCorrection = { seconds: total, expectedSeconds }
      await api<GameResponse>('/api/games/' + encodeURIComponent(game.id) + '/play-time', {
        method: 'PUT', json: correction, headers: userHeader(userId),
      })
      await refresh()
      setOpen(false)
      toast('Play time saved', 'success')
    } catch (e) {
      setError(errorText(e))
      void refresh()
    } finally { setBusy(false) }
  }
  return (
    <div className="row wrap" style={{ gap: 12, marginBottom: 10 }}>
      <span className="small muted">Play time</span>
      <span className="tnum" style={{ fontWeight: 600 }}>{duration(game.playTime, true)}</span>
      {userId !== undefined && <Pill variant="q" size="sm" onClick={start}>Edit play time</Pill>}
      <Sheet open={open} onClose={close} title="Edit play time" initial="input" footer={
        <>
          <Pill variant="q" disabled={busy} onClick={close}>Cancel</Pill>
          <Pill variant="p" type="submit" form={formId} loading={busy}>Save</Pill>
        </>
      }>
        <form id={formId} className="stack" onSubmit={e => { e.preventDefault(); void save() }}>
          <p className="small muted">Set your total play time, not extra time. Your recorded sessions stay unchanged. Close the game on all devices for an exact correction.</p>
          <label className="field">
            <span>Hours</span>
            <input className="input" inputMode="numeric" value={hours} disabled={busy} onChange={e => setHours(e.target.value)} />
          </label>
          <label className="field">
            <span>Minutes</span>
            <input className="input" inputMode="numeric" value={minutes} disabled={busy} onChange={e => setMinutes(e.target.value)} />
          </label>
          <label className="field">
            <span>Seconds</span>
            <input className="input" inputMode="numeric" value={seconds} disabled={busy} onChange={e => setSeconds(e.target.value)} />
          </label>
          {error && <p className="small red" role="alert">{error}</p>}
        </form>
      </Sheet>
    </div>
  )
}
