import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { it, expect } from 'vitest'

const source = readFileSync(new URL('../../../runtime/renplay-screen-layout.js', import.meta.url), 'utf8')
function variants(choice: string | null, mobile = true, userId = 1, game = 'story') {
  const localStorage = { getItem: (key: string) => key === 'renplay:screen-layout:1:story' ? choice : null }
  const navigator = { userAgent: mobile ? 'Android Mobile' : 'Desktop', maxTouchPoints: mobile ? 5 : 0 }
  return runInNewContext(source + '\nvar env = {}; renpyScreenLayout({id, userId}, env, {localStorage, navigator}); env.RENPY_VARIANT', { id: game, userId, localStorage, navigator })
}

it('keeps automatic layout and respects account and game scope', () => {
  for (const choice of [null, 'auto', 'unknown']) expect(variants(choice)).toBeUndefined()
  expect(variants('tablet', true, 2)).toBeUndefined()
  expect(variants('tablet', true, 1, 'other')).toBeUndefined()
})
it('changes only the size variant without impersonating a device', () => {
  expect(variants('phone', false)).toBe('phone small web')
  expect(variants('tablet')).toBe('tablet medium touch mobile web')
  expect(variants('desktop')).toBe('large touch mobile web')
})
