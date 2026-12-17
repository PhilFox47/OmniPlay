/*
 * One local read for a whole set of compiled files. Keep only the latest set per
 * game. The server manifest supplies every path, never the stored response.
 * The body is a table of little-endian lengths followed by the files in order.
 */
function loadCompiled(cfg, fetchFile, target, hash, startup) {
  var files = cfg.caches || []
  startup.compiledFiles = files.length
  if (!files.length) return Promise.resolve()
  var limit = 64 * 1024 * 1024
  var headerSize = files.length * 4
  var key = new URL('/g/' + encodeURIComponent(cfg.id) + '/compiled-v1', location.href).href

  function accept(file, data) {
    target.files[file.name] = data
    target.hashes[file.name] = hash(data)
  }

  function unpack(buffer) {
    if (buffer.byteLength < headerSize || buffer.byteLength > limit) return false
    var view = new DataView(buffer)
    var offset = headerSize
    var parts = []
    for (var i = 0; i < files.length; i++) {
      var size = view.getUint32(i * 4, true)
      if (!size || offset + size > buffer.byteLength) return false
      parts.push(new Uint8Array(buffer, offset, size))
      offset += size
    }
    if (offset !== buffer.byteLength) return false
    files.forEach(function (file, i) { accept(file, parts[i]) })
    return true
  }

  function download(cache) {
    startup.compiledSource = 'files'
    var size = headerSize
    // Leave room for engine and save requests when a game has thousands of scripts.
    var next = 0
    var parts = []
    function worker() {
      if (next >= files.length) return
      var index = next++
      var file = files[index]
      return fetchFile('cache/' + file.name.split('/').map(encodeURIComponent).join('/') + '?v=' + encodeURIComponent(file.v))
        .then(function (r) { return r.ok ? r.arrayBuffer() : null })
        .then(function (buffer) {
          if (!buffer || !buffer.byteLength) return null
          var data = new Uint8Array(buffer)
          accept(file, data)
          size += data.length
          return data
        }).catch(function () { return null }).then(function (data) {
          parts[index] = data
          return worker()
        })
    }
    return Promise.all(files.slice(0, 16).map(worker)).then(function () {
      if (!cache || size > limit || !parts.every(Boolean)) return
      // Snapshot before restore deletes the entries. A slow disk must not gate preRun.
      var table = new DataView(new ArrayBuffer(headerSize))
      parts.forEach(function (data, i) { table.setUint32(i * 4, data.length, true) })
      var response = new Response(new Blob([table].concat(parts)), { headers: { 'x-version': cfg.compiledVersion } })
      cache.put(key, response).catch(function () {})
    }).catch(function () {})
  }

  if (!cfg.compiledVersion || !('caches' in window)) return download(null)
  return Promise.resolve().then(function () {
    return caches.open('omniplay-compiled-v1')
  }).then(function (cache) {
    return Promise.resolve().then(function () { return cache.match(key) }).then(function (hit) {
      if (!hit || hit.headers.get('x-version') !== cfg.compiledVersion) return false
      return hit.arrayBuffer().then(unpack)
    }).catch(function () { return false }).then(function (ok) {
      if (!ok) return download(cache)
      startup.compiledSource = 'bundle'
    })
  }, function () { return download(null) })
}

// Compile while renpy.data is loading. Imports only become available when
// renpy.js runs, so Emscripten still controls instantiation and startup.
function prepareWasm(response, fetchPlain, mark) {
  var compiled = response.then(function (res) {
    if (WebAssembly.compileStreaming) return WebAssembly.compileStreaming(res)
    return res.arrayBuffer().then(function (bytes) { return WebAssembly.compile(bytes) })
  }).then(function (module) {
    mark('wasmCompiledMs')
    return module
  }).catch(function (error) {
    console.warn('[renplay] streaming compile failed, retrying', error)
    return null
  })
  return function (imports, receive) {
    compiled.then(function (module) {
      if (!module) return fetchPlain().then(function (r) { return r.arrayBuffer() })
        .then(function (bytes) { return WebAssembly.instantiate(bytes, imports) })
      return WebAssembly.instantiate(module, imports).then(function (instance) {
        return { instance: instance, module: module }
      })
    }).then(function (result) {
      mark('wasmMs')
      receive(result.instance, result.module)
    }).catch(function (error) {
      console.error('[renplay] could not start the engine', error)
    })
    return {}
  }
}

// The Python 2 shell extracts game.zip itself. Read ahead without delaying
// startup, then restore synchronously between extraction and pyapp_runmain.
// Keep generated Python code local to this account and separate from saves.
function legacyCompiled(cfg, startup, mark, mkdirp) {
  var key = JSON.stringify([cfg.userId, cfg.id, cfg.saveProfile || null])
  var version = JSON.stringify([cfg.build, cfg.engineBase])
  var paths = ['/game/cache/bytecode-27.rpyb', '/game/cache/pyanalysis.rpyb', '/game/cache/screens.rpyb']
  var limit = 64 * 1024 * 1024
  var pending = null
  var extracted = false
  var scriptsLoadedAt = 0
  var enabled = !cfg.projectFiles && !!cfg.build && !!cfg.engineBase
  startup.compiledSource = enabled ? 'cold' : 'disabled'
  startup.compiledFiles = 0

  function access(files) {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open('omniplay-legacy-compiled-v1', 1)
      req.onupgradeneeded = function () { req.result.createObjectStore('games') }
      req.onerror = function () { reject(req.error) }
      req.onblocked = function () { reject(new Error('Cache unavailable')) }
      req.onsuccess = function () {
        var db = req.result
        try {
          var tx = db.transaction('games', files ? 'readwrite' : 'readonly')
          var store = tx.objectStore('games')
          var op = files ? store.put({ version: version, files: files }, key) : store.get(key)
          tx.oncomplete = function () { resolve(op.result) }
          tx.onabort = function () { reject(tx.error) }
        } catch (e) { reject(e) }
        db.close()
      }
    })
  }

  if (enabled) access().then(function (entry) {
    mark('compiledMs')
    if (!extracted && entry && entry.version === version && Array.isArray(entry.files)) pending = entry.files
  }).catch(function () { startup.compiledSource = 'unavailable' })

  function allowed(path) {
    if (typeof path !== 'string') return false
    if (paths.indexOf(path) >= 0) return true
    if (!/^\/game\/.+\.rpyc$/i.test(path) || /\\|\0|\/(?:\.{0,2})\//.test(path)) return false
    // Never replace a distributed compiled-only script.
    try { return FS.isFile(FS.stat(path.slice(0, -1)).mode) } catch (e) { return false }
  }

  function printed(s) {
    if (s.indexOf('Python loaded') === 0) mark('pythonMs')
    if (s.indexOf('Extracting Story') === 0) mark('extractStartMs')
    if (extracted || s.indexOf('Extracted in ') !== 0) return
    extracted = true
    mark('extractedMs')
    try {
      if (!pending || !pending.length) return
      var size = 0
      if (!pending.every(function (file) {
        if (!file || !allowed(file.path) || Object.prototype.toString.call(file.data) !== '[object Uint8Array]' || !file.data.byteLength) return false
        size += file.data.byteLength
        return size <= limit
      })) return
      mkdirp('/game/cache')
      pending.forEach(function (file) {
        FS.writeFile(file.path, file.data)
        startup.compiledFiles++
      })
      startup.compiledSource = 'local'
    } catch (e) { console.warn('[renplay] legacy cache restore failed', e) }
    finally {
      pending = null
      scriptsLoadedAt = Date.now()
      mark('scriptsStartMs')
    }
  }

  function save() {
    if (!enabled || !extracted || startup.compiledSource !== 'cold') return
    var files = [], size = 0
    function add(path) {
      try {
        var bytes = FS.stat(path).size
        if (!bytes || size + bytes > limit || !allowed(path)) return
        files.push({ path: path, data: FS.readFile(path) })
        size += bytes
      } catch (e) {}
    }
    paths.forEach(add)
    collectCompiledScripts(scriptsLoadedAt).forEach(function (entry) { add(entry[1]) })
    if (files.length) access(files).then(function () {
      console.log('[renplay] stored legacy compiled files', files.length)
    }).catch(function () { console.warn('[renplay] legacy cache unavailable') })
  }
  return { printed: printed, save: save }
}

/** Scripts Ren'Py (re)compiled during this start, as cache names. */
function collectCompiledScripts(scriptsLoadedAt) {
  var out = []
  var walk = function (dir, rel) {
    var entries
    try {
      entries = FS.readdir(dir)
    } catch (e) {
      return
    }
    entries.forEach(function (n) {
      if (n === '.' || n === '..' || (dir === '/game' && n === 'cache')) return
      var full = dir + '/' + n
      var st
      try {
        st = FS.stat(full)
      } catch (e) {
        return
      }
      if (FS.isDir(st.mode)) walk(full, rel + n + '/')
      else if (/\.rpyc$/i.test(n) && +st.mtime >= scriptsLoadedAt) out.push(['rpyc/' + rel + n, full])
    })
  }
  if (scriptsLoadedAt) walk('/game', '')
  return out
}
