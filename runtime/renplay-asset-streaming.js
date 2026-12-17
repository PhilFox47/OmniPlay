/*
 * Per-frame Ren'Py image transport. The engine still owns its decoded image
 * cache, placeholder replacement, and file lifetime. Only compressed bytes
 * are cached here, never saves, scripts, audio, or another game's resources.
 */
function renpyAssetStreaming(options) {
  var MiB = 1024 * 1024
  var nav = options.navigator || {}
  var mobile = /Android|iPhone|iPad|iPod/i.test(nav.userAgent || '') ||
    (nav.maxTouchPoints > 1 && /Mac/i.test(nav.platform || ''))
  var connection = nav.connection || {}
  var restricted = connection.saveData || /^(slow-2g|2g)$/.test(connection.effectiveType || '')
  var slow = connection.effectiveType === '3g'
  var lowMemory = nav.deviceMemory > 0 && nav.deviceMemory <= 4
  var constrained = mobile || lowMemory
  var capable = !lowMemory && (!mobile || nav.hardwareConcurrency >= 4 || nav.deviceMemory >= 6)
  // Look ahead in script order. This window is independent of the number
  // of simultaneous transfers and only stores compressed image files.
  var deep = capable && !restricted
  var depth = restricted ? 32 : deep ? (mobile ? 160 : 256) : constrained ? 48 : 64
  var queueLimit = deep ? (mobile ? 96 : 160) : 24
  var memory = constrained ? 64 : 256
  if (deep && nav.deviceMemory >= 6) memory = mobile ? 192 : 384
  var budget = options.budget || memory * MiB
  var maxFile = Math.min(budget, (constrained ? 8 : 16) * MiB)
  // Leave room for an unexpected draw even on a six-connection HTTP/1 origin.
  var ceiling = deep ? (mobile ? 4 : 5) : constrained ? 2 : 3
  var parallel = ceiling + 1
  // The estimate can say 3G even on a LAN. Start with one transfer and
  // use the actual response times for the rest of the session.
  var speculative = constrained ? (connection.effectiveType === '4g' ? 2 : 1) : 3
  if (slow) speculative = 1
  if (restricted) speculative = 0
  var generation = null, rank = 0
  var cache = new Map(), tasks = new Map(), requests = new Map(), cooldown = new Map()
  var bytes = 0, active = 0, activeSpec = 0, nextId = 1, closed = false
  var counters = { predictions: 0, downloads: 0, bytes: 0, cacheHits: 0, prefetchedHits: 0, misses: 0, retries: 0, failures: 0, deduplicated: 0 }

  function valid(path) {
    return typeof path === 'string' && path.length > 0 && path.length <= 4096 &&
      path.split('/').every(function (p) { return p && p !== '.' && p !== '..' && !/[\\\x00-\x1f\x7f]/.test(p) })
  }

  function url(path) {
    return new URL('game/' + path.split('/').map(encodeURIComponent).join('/'), options.base).href
  }

  function hit(path) {
    var entry = cache.get(path)
    if (entry) {
      cache.delete(path)
      cache.set(path, entry)
    }
    return entry
  }

  function remember(path, data, predicted) {
    if (!data.byteLength || data.byteLength > maxFile) return
    var prev = cache.get(path)
    if (prev) { bytes -= prev.data.byteLength; cache.delete(path) }
    cache.set(path, { data: data, predicted: predicted })
    bytes += data.byteLength
    while (bytes > budget || cache.size > 1024) {
      var oldest = cache.keys().next().value
      bytes -= cache.get(oldest).data.byteLength
      cache.delete(oldest)
    }
  }

  function touch(entry) {
    counters.cacheHits++
    if (entry.predicted) { counters.prefetchedHits++; entry.predicted = false }
  }

  // Never hand the cache's backing buffer to MEMFS with canOwn. Game code
  // could write to the file, and that must not mutate our immutable bytes.
  function write(path, data) {
    var fs = options.fs()
    var full = '/game/' + path
    // Another alias or game code may have supplied the file while the request
    // was in flight. Its contents win over cached remote bytes.
    try { if (fs.stat(full)) return false } catch (e) {}
    fs.writeFile(full, new Uint8Array(data))
    return true
  }

  function promote(path) {
    var job = tasks.get(path)
    if (job && !job.foreground) {
      job.foreground = true
      pump()
    }
  }

  function restore(path, foreground) {
    if (closed || !valid(path)) return 0
    var entry = hit(path)
    if (!entry) {
      if (foreground) { counters.misses++; promote(path) }
      return 0
    }
    try {
      if (!write(path, entry.data)) return 0
      touch(entry)
      return 1
    } catch (e) { return 0 }
  }

  function complete(job, status, message) {
    if (tasks.get(job.path) !== job) return
    tasks.delete(job.path)
    job.ids.forEach(function (id) {
      var req = requests.get(id)
      if (req) { req.readyState = 4; req.status = status; req.statusText = message }
    })
  }

  function makeJob(path, foreground) {
    var job = { path: path, foreground: foreground, ids: [], state: 'queued', attempts: 0, created: Date.now() }
    tasks.set(path, job)
    return job
  }

  function warm(path, tick) {
    if (closed || !speculative || !valid(path) || hit(path)) return 0
    if ((cooldown.get(path) || 0) > Date.now()) return 0
    // A choice or jump can change the whole forecast. Prefer this tick's
    // paths in Ren'Py order without restarting transfers or dropping demands.
    if (generation !== tick) { generation = tick; rank = 0 }
    var existing = tasks.get(path)
    if (existing && (existing.state !== 'queued' || existing.foreground || existing.ids.length || existing.tick === tick)) return 0
    var job = existing
    if (!job) {
      var waiting = 0, stale = null
      tasks.forEach(function (other) {
        if (other.foreground || other.state !== 'queued' || other.ids.length) return
        waiting++
        if (other.tick !== tick && (!stale || other.rank > stale.rank)) stale = other
      })
      if (waiting >= queueLimit) {
        if (!stale) return 0
        tasks.delete(stale.path)
      }
      counters.predictions++
      job = makeJob(path, false)
    }
    job.tick = tick
    job.rank = rank++
    job.created = Date.now()
    pump()
    return 1
  }

  // Ren'Py can try to decode a predicted texture before fetch has had a
  // single turn. Only skip that optional decode for a real pending warmup.
  function warming(paths) {
    return paths.some(function (path) {
      var job = tasks.get(path)
      return job && !job.foreground && !job.ids.length
    }) ? 1 : 0
  }

  function request(path, foreground) {
    if (closed || !valid(path)) return -1
    var id = nextId++
    var req = { readyState: 1, status: 0, statusText: '', path: path }
    requests.set(id, req)
    var entry = hit(path)
    if (entry) {
      try {
        write(path, entry.data)
        touch(entry)
        req.readyState = 4; req.status = 200; req.statusText = 'OK'
        return id
      } catch (e) { /* fall through to the normal download */ }
    }
    var job = tasks.get(path)
    if (job) {
      counters.deduplicated++
      if (foreground) job.foreground = true
    } else {
      job = makeJob(path, foreground)
    }
    job.ids.push(id)
    pump()
    return id
  }

  function release(id) {
    var req = requests.get(id)
    if (!req) return
    requests.delete(id)
    var job = tasks.get(req.path)
    if (job) job.ids = job.ids.filter(function (other) { return other !== id })
  }

  function next() {
    var foreground = null, nativePrediction = null, prediction = null
    tasks.forEach(function (job, path) {
      if (job.state !== 'queued') return
      if (!job.foreground && !job.ids.length && Date.now() - job.created > 12000) {
        tasks.delete(path)
        return
      }
      if (job.foreground && !foreground) foreground = job
      else if (!job.foreground && job.ids.length && !nativePrediction) nativePrediction = job
      else if (!job.foreground && !job.ids.length && (!prediction ||
        (job.tick === generation && (prediction.tick !== generation || job.rank < prediction.rank)))) prediction = job
    })
    // Keep at least one slot for demands. If data saving is enabled, native
    // prediction requests still need to finish, but no extra warmups run.
    return foreground || (activeSpec < Math.max(1, speculative) && active < parallel - 1 ? nativePrediction || prediction : null)
  }

  function pump() {
    if (closed) return
    while (active < parallel) {
      var job = next()
      if (!job) return
      start(job)
    }
  }

  function failure(job, err) {
    if (closed) return
    if (err && err.tooLarge && job.ids.length) {
      // A demand joined a speculative download just as the size limit was
      // reached. Retry without the speculative size cap.
      job.foreground = true
      job.state = 'queued'
      return
    }
    if (job.ids.length && job.attempts < 3 && (!err.status || err.status === 408 || err.status === 429 || err.status >= 500) && !err.tooLarge) {
      counters.retries++
      job.state = 'retry'
      options.delay(function () {
        if (closed || tasks.get(job.path) !== job) return
        job.state = 'queued'
        pump()
      }, job.attempts * 350)
      return
    }
    counters.failures++
    if (!job.ids.length) {
      cooldown.delete(job.path)
      cooldown.set(job.path, Date.now() + 15000)
      if (cooldown.size > 256) cooldown.delete(cooldown.keys().next().value)
    }
    complete(job, err.status || 0, err.message || 'Image download failed')
  }

  function start(job) {
    var started = Date.now()
    var wasSpec = !job.foreground
    active++
    if (wasSpec) activeSpec++
    job.state = 'active'
    job.attempts++
    counters.downloads++
    var control = new AbortController()
    job.control = control
    var timeout = options.delay(function () {
      // A slow but necessary image gets the same longer opportunity even if
      // its request initially started as a disposable prediction.
      if (!wasSpec || !job.ids.length) control.abort()
      else timeout = options.delay(function () { control.abort() }, 90000)
    }, wasSpec ? 30000 : 120000)
    Promise.resolve().then(function () {
      return options.fetch(url(job.path), { credentials: 'same-origin', cache: 'no-store', signal: control.signal })
    }).then(function (response) {
      if (!response.ok || response.status !== 200) {
        var err = new Error('HTTP ' + response.status)
        err.status = response.status
        throw err
      }
      // Only additional warmups are size-limited. An engine request must
      // retain the ability to load an unusually large image.
      var len = Number(response.headers.get('content-length'))
      var streamable = response.body && response.body.getReader
      if (!job.ids.length && ((!len && !streamable) || len > maxFile)) {
        control.abort()
        var tooLarge = new Error('Speculative image exceeds the byte limit')
        tooLarge.tooLarge = true
        throw tooLarge
      }
      if (job.ids.length || !streamable) return response.arrayBuffer()
      var reader = response.body.getReader(), chunks = [], loaded = 0
      function read() {
        return reader.read().then(function (part) {
          if (part.done) {
            var data = new Uint8Array(loaded), offset = 0
            chunks.forEach(function (chunk) { data.set(chunk, offset); offset += chunk.byteLength })
            return data.buffer
          }
          loaded += part.value.byteLength
          if (!job.ids.length && loaded > maxFile) {
            reader.cancel().catch(function () {})
            var error = new Error('Speculative image exceeds the byte limit')
            error.tooLarge = true
            throw error
          }
          chunks.push(part.value)
          return read()
        })
      }
      return read()
    }).then(function (data) {
      if (closed) return
      counters.bytes += data.byteLength
      if (!data.byteLength) throw new Error('Empty image')
      var elapsed = Date.now() - started
      if (!restricted && elapsed < 600) speculative = Math.min(ceiling, speculative + 1)
      if (!restricted && elapsed > 1800) speculative = Math.max(1, speculative - 1)
      remember(job.path, data, !job.ids.length)
      if (job.ids.length) write(job.path, data)
      complete(job, 200, 'OK')
    }).catch(function (err) {
      failure(job, err || new Error('Image download failed'))
    }).finally(function () {
      options.cancel(timeout)
      active--
      if (wasSpec) activeSpec--
      job.control = null
      pump()
    })
  }

  function close() {
    closed = true
    tasks.forEach(function (job) { if (job.control) job.control.abort() })
    tasks.clear(); requests.clear(); cache.clear(); cooldown.clear(); bytes = 0
  }

  return {
    depth: depth,
    warm: warm,
    warming: warming,
    request: request,
    restore: restore,
    promote: promote,
    release: release,
    status: function (id) { return requests.get(id) || { readyState: 4, status: 0, statusText: 'Image request released' } },
    snapshot: function () {
      var buffered = 0
      cache.forEach(function (entry) { if (entry.predicted) buffered++ })
      return Object.assign({}, counters, {
        cacheBytes: bytes, cacheEntries: cache.size, budget: budget, active: active,
        speculative: speculative, queued: Math.max(0, tasks.size - active), depth: depth,
        queueLimit: queueLimit, buffered: buffered,
      })
    },
    close: close,
  }
}
