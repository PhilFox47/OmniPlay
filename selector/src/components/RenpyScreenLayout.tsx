import { useState } from 'react'
import { Seg } from '../lantern/controls'
import { useToast } from '../lantern/ui'

const modes = [
  { value: 'auto', label: 'Auto' },
  { value: 'phone', label: 'Phone' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'desktop', label: 'Desktop' },
] as const
type ScreenLayout = typeof modes[number]['value']

/** Device-local choice read by the Ren'Py runtime before startup. */
export default function RenpyScreenLayout({ gameId, userId }: { gameId: string; userId: number }) {
  const toast = useToast()
  const key = `renplay:screen-layout:${userId}:${gameId}`
  const [choice, setChoice] = useState<ScreenLayout>(() => {
    try { return modes.find(m => m.value === localStorage.getItem(key))?.value ?? 'auto' } catch { return 'auto' }
  })
  const change = (next: ScreenLayout) => {
    try {
      if (next === 'auto') localStorage.removeItem(key)
      else localStorage.setItem(key, next)
      setChoice(next)
    } catch { toast('This browser could not keep the screen layout choice.', 'error') }
  }
  return (
    <>
      <Seg label="Screen layout" value={choice} onChange={change} options={[...modes]} scroll />
      <p className="text-sm font-normal text-(color:--fg-3)">Only for this game on this device. Takes effect on the next launch.</p>
    </>
  )
}
