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
