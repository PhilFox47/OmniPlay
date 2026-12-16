/*
 * Ren'Py expects swapping buffers to block until vsync. In a browser it does
 * not, and the web build yields with emscripten_sleep(0) (a zero-delay
 * setTimeout), so Ren'Py redraws as fast as it can. The browser then shows a
 * frame only every 70-100 ms: the timer chain starves rendering and the GPU
 * queue fills with frames nobody sees.
 *
 * Fix: once Ren'Py has drawn (any WebGL clear), its next short sleep resumes
 * on the next animation frame instead. Ren'Py then draws at most once per
 * display refresh, inside requestAnimationFrame, like a normal web game.
 * Hidden pages keep plain timers so music and autosaves continue.
 *
 * Until Ren'Py draws its first frame, zero-delay yields go through a
 * MessageChannel: browsers stretch chained setTimeout(0) to 4 ms, and
 * unpacking game.zip (a yield every 25 files) and loading the script spent
 * most of their time waiting. Afterwards plain timers are kept for work
 * between frames, so it never competes with drawing.
 */
function renpyFramePacing() {
  var realSetTimeout = window.setTimeout.bind(window)
  var realClearTimeout = window.clearTimeout.bind(window)
  var drawn = false
  var started = false
  var waiting = []
  var byId = new Map()
  var raf = 0
  var fallback = 0
  var nextId = 0x40000000
  var stats = { frames: 0, deferred: 0, immediate: 0 }
  var immediate = []
  var channel = new MessageChannel()
  channel.port1.onmessage = function () {
    var list = immediate
    immediate = []
    runList(list)
  }

  ;[window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach(function (C) {
    if (!C || !C.prototype.clear) return
    var clear = C.prototype.clear
    C.prototype.clear = function (mask) {
      drawn = true
      started = true
      return clear.call(this, mask)
    }
  })

  function run(fromRaf) {
    if (fromRaf) {
      if (fallback) realClearTimeout(fallback)
    } else if (raf) cancelAnimationFrame(raf)
    raf = 0
    fallback = 0
    drawn = false
    stats.frames++
    var list = waiting
    waiting = []
    runList(list)
  }

  function runList(list) {
    for (var i = 0; i < list.length; i++) {
      var e = list[i]
      byId.delete(e.id)
      if (e.cancelled) continue
      try {
        e.fn.apply(window, e.args)
      } catch (err) {
        realSetTimeout(function () {
          throw err
        }, 0)
      }
    }
  }

  window.setTimeout = function (fn, ms) {
    if (drawn && typeof fn === 'function' && !(ms > 4) && !document.hidden) {
      var e = { id: nextId++, fn: fn, args: Array.prototype.slice.call(arguments, 2), cancelled: false }
      waiting.push(e)
      byId.set(e.id, e)
      stats.deferred++
      if (!raf) {
        raf = requestAnimationFrame(function () {
          run(true)
        })
        // rAF stops when the page is hidden mid-frame; never stall longer than this.
        fallback = realSetTimeout(function () {
          run(false)
        }, 250)
      }
      return e.id
    }
    if (!started && typeof fn === 'function' && !(ms > 0)) {
      var im = { id: nextId++, fn: fn, args: Array.prototype.slice.call(arguments, 2), cancelled: false }
      byId.set(im.id, im)
      stats.immediate++
      if (immediate.push(im) === 1) channel.port2.postMessage(0)
      return im.id
    }
    return realSetTimeout.apply(window, arguments)
  }

  window.clearTimeout = function (id) {
    var e = byId.get(id)
    if (e) {
      e.cancelled = true
      byId.delete(id)
      return
    }
    return realClearTimeout(id)
  }

  return stats
}
