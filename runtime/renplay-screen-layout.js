/*
 * A screen variant choice is local to this game, account and browser. Read
 * it before the engine runs its GUI init blocks, not after the first frame.
 */
function renpyScreenLayout(cfg, env, browser) {
  if (!env) return
  var choice
  try { choice = browser.localStorage.getItem('renplay:screen-layout:' + cfg.userId + ':' + cfg.id) } catch (e) { return }
  var size = choice === 'phone' ? 'phone small' : choice === 'tablet' ? 'tablet medium' : choice === 'desktop' ? 'large' : null
  if (!size) return // Auto: Ren'Py selects the variants itself.
  var nav = browser.navigator || {}, agent = nav.userAgent || ''
  var mobile = /Mobile|Android|iPad|iPhone/.test(agent) || (agent.indexOf('Mac') !== -1 && nav.maxTouchPoints > 1)
  var touch = 'ontouchstart' in browser || nav.maxTouchPoints > 0 || nav.msMaxTouchPoints > 0
  // Only override the size. Do not impersonate a native OS or change input.
  env.RENPY_VARIANT = size + (mobile ? (touch ? ' touch mobile' : ' mobile') : '') + ' web'
}
