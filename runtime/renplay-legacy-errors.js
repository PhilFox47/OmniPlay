/* Keep diagnostics outside the old shell's own error handler. */
function legacyLogFiles() {
  var out = [], traceback = false
  if (typeof FS !== 'undefined') {
    var paths = ['/traceback.txt', '/game/traceback.txt', '/tmp/renpy-traceback.txt', '/log.txt', '/game/log.txt', '/tmp/renpy-log.txt', '/errors.txt', '/game/errors.txt']
    paths.forEach(function (path) {
      try {
        if (FS.stat(path).size > 1048576) {
          out.push(path + ': diagnostic file exceeds 1 MB')
          return
        }
        var body = FS.readFile(path, { encoding: 'utf8' }).trim()
        if (!body) return
        if (/traceback|errors\.txt/.test(path)) traceback = true
        out.push(path + ':\n' + body.slice(-8192))
      } catch (e) {}
    })
    try { out.push('/characters: ' + FS.readdir('/characters').filter(function (name) { return /\.chr$/i.test(name) }).join(', ')) }
    catch (e) { out.push('/characters: not present') }
  }
  return { text: out.join('\n\n').slice(0, 24576), traceback: traceback }
}

function legacyErrors(module, onQuit) {
  var started = false, failed = false, notified = false, stderr = '', stdout = ''
  // The upstream Python 2 web build sets Py_VerboseFlag. Filter only its
  // recognizable import/shutdown trace, retaining warnings and exceptions.
  function verbose(message) {
    return /^(?:# (?:clear |cleanup(?:\[|\b)|restore |destroy |installing zipimport hook|installed zipimport hook|wrote .*\.pyo$|.*\.pyo has bad mtime$)|import [\w.]+ # (?:builtin|precompiled from |directory |from ))/.test(message)
  }
  var originalErr = module.printErr, originalPrint = module.print
  module.printErr = function () {
    var message = Array.prototype.join.call(arguments, ' ')
    var lines = message.split('\n').filter(function (line) { return !verbose(line) })
    if (!lines.some(Boolean)) return
    var kept = lines.join('\n')
    stderr = (stderr + '\n' + kept).slice(-8192)
    if (originalErr) return originalErr.call(this, kept)
    console.error(kept)
  }
  module.print = function () {
    stdout = (stdout + '\n' + Array.prototype.join.call(arguments, ' ')).slice(-8192)
    if (originalPrint) return originalPrint.apply(this, arguments)
    console.log.apply(console, arguments)
  }
  function report(message) {
    if (failed || !inFrame) return
    failed = true
    var files = legacyLogFiles().text
    var details = [files, stderr.trim() && 'Python stderr:\n' + stderr.trim(), stdout.trim() && 'Engine output:\n' + stdout.trim()].filter(Boolean).join('\n\n')
    post('error', { message: String(message).slice(0, 2048) + (details ? '\n\n' + details.slice(0, 40960) : '') })
  }
  function exited() {
    if (!started) report('The legacy engine exited before the game was ready.')
    return failed
  }
  function notifyQuit() {
    if (notified) return
    notified = true
    exited()
    if (inFrame && onQuit) onQuit()
  }
  // The Python 2 shell calls Module.quit, which sets Bye!, not necessarily
  // window.atExit. Capture files synchronously before Emscripten tears down.
  var originalStatus = module.setStatus
  if (originalStatus) module.setStatus = function (message) {
    if (message === 'Bye!') notifyQuit()
    else if (typeof message === 'string' && /^(?:Error(?:[: ]|$)|Invalid \.zip|wasm instantiation failed)/i.test(message)) report(message)
    return originalStatus.apply(this, arguments)
  }
  var originalExit = module.onExit
  module.onExit = function (code) {
    if (code) report('Legacy engine exited with code ' + String(code))
    notifyQuit()
    if (originalExit) return originalExit.apply(this, arguments)
  }
  window.addEventListener('error', function (event) {
    if (event.message) report(event.message)
  })
  var originalAbort = module.onAbort
  module.onAbort = function (reason) {
    report('Legacy engine stopped: ' + String(reason))
    if (originalAbort) return originalAbort.apply(this, arguments)
  }
  return { ready: function () { started = true }, exited: exited }
}
