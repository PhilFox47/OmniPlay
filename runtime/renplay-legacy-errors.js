/* The legacy shell can stop inside its own error handler. Keep an independent
 * diagnostic path through the parent player, without touching saves. */
function legacyErrors(module) {
  var started = false, failed = false, stderr = ''
  var originalPrint = module.printErr
  module.printErr = function (message) {
    stderr = (stderr + '\n' + String(message)).slice(-8192)
    if (originalPrint) return originalPrint.apply(this, arguments)
    console.error(message)
  }
  function report(message) {
    if (failed || !inFrame) return
    failed = true
    var traceback = ''
    if (typeof FS !== 'undefined') {
      for (var i = 0, paths = ['/traceback.txt', '/game/traceback.txt', '/tmp/renpy-traceback.txt']; i < paths.length; i++) {
        try {
          traceback = FS.readFile(paths[i], { encoding: 'utf8' }).slice(0, 16384)
          if (traceback) break
        } catch (e) {}
      }
    }
    post('error', { message: String(message).slice(0, 2048) + (traceback || stderr ? '\n\n' + (traceback || stderr) : '') })
  }
  window.addEventListener('error', function (event) {
    if (event.message) report(event.message)
  })
  var originalAbort = module.onAbort
  module.onAbort = function (reason) {
    report('Legacy engine stopped: ' + String(reason))
    if (originalAbort) return originalAbort.apply(this, arguments)
  }
  return {
    ready: function () { started = true },
    exited: function () {
      if (!started) report('The legacy engine exited before the game was ready.')
      return failed
    },
  }
}
