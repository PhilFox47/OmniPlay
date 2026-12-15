/*
 * A bounded, profile-owned overlay over immutable game.zip. The save upload
 * loop may only write while a project checkpoint is reserved on the server.
 * A pending local record survives reloads, including an unanswered commit.
 */
function projectFilesRuntime(config, io) {
  var policy = config.policy, base = config.baseBuild
  var key = 'project-files:' + cfg.userId + ':' + cfg.saveProfile
  var record = null, baseline = null, applied = false, busy = false, active = false, blocked = false
  var retryTimer = null, failures = 0, persistence = Promise.resolve(), scanning = false
  var limits = { files: 128, fileBytes: 262144, totalBytes: 1048576 }
  var session = newId(), viewRevision = 0, lastView = null, heartbeat = null

  function fail(error) {
    if (blocked) return
    blocked = true
    active = false
    io.state.online = false
    io.status()
    post('error', { message: 'Personal project files need attention. ' + (error && error.message || String(error)) })
    console.error('[omniplay] project files', error)
  }

  function allowed(path) {
    return typeof path === 'string' && path.length <= 128 &&
      (policy.characters && /^characters\/[A-Za-z0-9_-]{1,100}\.chr$/.test(path) ||
       policy.firstrun && path === 'game/firstrun' ||
       policy.rootFiles.indexOf(path) !== -1 ||
       policy.repeatedI && /^i{4,116}\.txt$/.test(path))
  }

  function absolute(path) {
    if (typeof path !== 'string') {
      if (!path) return ''
      path = path.path || (path.node && FS.getPath(path.node)) || ''
    }
    if (!path) return ''
    var parts = (path.charAt(0) === '/' ? path : FS.cwd() + '/' + path).split('/')
    var out = []
    parts.forEach(function (p) {
      if (p === '..') out.pop()
      else if (p && p !== '.') out.push(p)
    })
    return '/' + out.join('/')
  }

  function bytesToB64(bytes) {
    var binary = ''
    for (var i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192))
    return btoa(binary)
  }

  function validate(changes) {
    if (!Array.isArray(changes) || changes.length > limits.files) throw Error('Too many personal project files.')
    var seen = new Set(), total = 0
    return changes.map(function (item) {
      if (!item || !allowed(item.path) || seen.has(item.path.toLowerCase())) throw Error('Invalid personal project path.')
      seen.add(item.path.toLowerCase())
      if (item.kind === 'deleted') return { path: item.path, kind: 'deleted' }
      if (item.kind !== 'file' || typeof item.data !== 'string' || item.data.length > Math.ceil(limits.fileBytes / 3) * 4) throw Error('Invalid personal project file.')
      var bytes = io.decode(item.data)
      total += bytes.length
      if (bytes.length > limits.fileBytes || total > limits.totalBytes || bytesToB64(bytes) !== item.data) throw Error('Personal project files exceed their size limit.')
      return { path: item.path, kind: 'file', data: item.data }
    }).sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0 })
  }

  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b) }
  function newId() {
    var bytes = new Uint8Array(16)
    window.crypto.getRandomValues(bytes)
    return Array.prototype.map.call(bytes, function (n) { return ('0' + n.toString(16)).slice(-2) }).join('')
  }

  function entry() {
    return { key: key, projectRecord: JSON.parse(JSON.stringify(record)) }
  }

  function persist() {
    if (!record) return Promise.resolve()
    var copy = entry()
    // Separate key and shape from the normal save mirror. Serialize local
    // writes so a slow previous transaction cannot restore an older revision.
    persistence = persistence.catch(function () {}).then(function () {
      return io.idbTx('readwrite', function (store) { store.put(copy) })
    })
    return persistence
  }

  function lockBrowser() {
    // When supported, stop two frames in the same browser from sharing its
    // offline save mirror. The server CAS still protects different devices.
    if (!navigator.locks || !navigator.locks.request) return Promise.resolve()
    return new Promise(function (resolve, reject) {
      navigator.locks.request(key, { ifAvailable: true }, function (lock) {
        if (!lock) { reject(Error('Close this game in the other tab first.')); return }
        resolve()
        // The browser releases the lock when this game document is destroyed.
        return new Promise(function () {})
      }).catch(reject)
    })
  }

  function loadLocal() {
    return lockBrowser().then(function () {
      return io.idbTx('readonly', function (store) { return store.get(key) })
    }).then(function (value) {
      if (value) record = value.projectRecord
      if (record && (!Number.isSafeInteger(record.revision) || record.revision < 0 ||
          typeof record.baseBuild !== 'string' ||
          record.pending && (!/^[a-f0-9]{32}$/.test(record.pending.id) || record.pending.expectedRevision !== record.revision))) throw Error('The local project record needs recovery.')
      if (record && record.baseBuild === base) {
        record.changes = validate(record.changes)
        record.committed = validate(record.committed)
      } else if (record && record.pending) throw Error('Unsent personal files belong to a different build. Reopen that build or recover its files.')
      else record = null
    })
  }

  function headers() {
    var h = { 'x-omniplay-project-base': base, 'x-omniplay-project-session': session }
    if (record && record.pending) h['x-omniplay-project-checkpoint'] = record.pending.id
    return h
  }

  function request(url, body, tries) {
    var opts = { cache: 'no-store', headers: headers() }
    if (body !== undefined) {
      opts.method = 'POST'
      opts.headers['content-type'] = 'application/json'
      opts.body = JSON.stringify(body)
    }
    return fetch(io.api + url, opts).then(function (res) {
      if (res.ok) return res.json()
      return res.json().catch(function () { return {} }).then(function (data) {
        var e = Error(data.error || 'HTTP ' + res.status)
        e.status = res.status
        throw e
      })
    }).catch(function (e) {
      if (!tries || tries <= 1 || e.status && e.status < 500) throw e
      return new Promise(function (resolve) { setTimeout(resolve, 600) }).then(function () { return request(url, body, tries - 1) })
    })
  }

  function bootRequest() { return loadLocal().catch(function (e) { e.status = 409; throw e }).then(function () { return request('/boot', undefined, 3) }) }

  function acceptBoot(server, local) {
    var dirtySaves = local.some(function (e) { return !e.synced })
    if (!server) {
      if (!record) throw Error('Connect once before playing this game offline.')
      return
    }
    var data = server.project, snap = data && data.snapshot
    if (!snap || snap.format !== 1 || snap.baseBuild !== base || snap.policyVersion !== policy.version ||
        !Number.isSafeInteger(snap.revision) || snap.revision < 0) throw Error('The project build or save profile changed. Reopen the game.')
    var changes = validate(snap.changes)
    if (data.pending && (!record || !record.pending || data.pending.id !== record.pending.id)) throw Error('Another device has an unfinished project checkpoint.')
    if (record && (record.pending || dirtySaves)) {
      if (record.pending && data.lastCommit === record.pending.id && snap.revision === record.revision + 1) {
        // The server completed a checkpoint whose response was lost. Keep
        // changes made locally since that request and start a fresh revision.
        record.revision = snap.revision
        record.committed = changes
        record.pending = null
      } else if (snap.revision !== record.revision) throw Error('The personal project changed on another device. Unsent files are kept on this device.')
      else record.committed = changes
      if (data.pending && !record.pending) throw Error('An unfinished checkpoint needs recovery.')
    } else {
      record = { baseBuild: base, revision: snap.revision, changes: changes, committed: changes, pending: null }
    }
  }

  function statFile(path) {
    var st
    try { st = FS.lstat('/' + path) } catch (e) {
      // Only a missing path is a tombstone. Permission and I/O errors must not
      // turn a file into a deletion.
      if (e && (e.errno === 44 || e.errno === 2 || e.code === 'ENOENT')) return null
      throw e
    }
    if (!FS.isFile(st.mode)) throw Error('A personal project path is not a regular file: ' + path)
    return st
  }

  function directory(path) {
    var st
    try { st = FS.lstat(path) } catch (e) {
      if (e && (e.errno === 44 || e.errno === 2 || e.code === 'ENOENT')) return false
      throw e
    }
    if (!FS.isDir(st.mode)) throw Error('A personal project folder is not a directory.')
    return true
  }

  function scanFiles() {
    var paths = policy.rootFiles.slice()
    if (policy.firstrun && directory('/game')) paths.push('game/firstrun')
    if (policy.characters && directory('/characters')) FS.readdir('/characters').forEach(function (n) {
      if (allowed('characters/' + n)) paths.push('characters/' + n)
    })
    if (policy.repeatedI) FS.readdir('/').forEach(function (n) {
      if (/^i{4,116}\.txt$/.test(n)) paths.push(n)
    })
    var out = new Map(), total = 0, seen = new Set()
    Array.from(new Set(paths)).sort().forEach(function (path) {
      var st = statFile(path)
      if (!st) return
      if (seen.has(path.toLowerCase())) throw Error('Personal project file names collide.')
      seen.add(path.toLowerCase())
      total += st.size
      if (st.size > limits.fileBytes || total > limits.totalBytes || out.size >= limits.files) throw Error('Personal project files exceed their size limit.')
      out.set(path, bytesToB64(FS.readFile('/' + path)))
    })
    return out
  }

  function restore() {
    if (applied) return
    if (blocked || !record) throw Error('Personal project files were not restored.')
    try {
      baseline = scanFiles()
      record.changes.forEach(function (change) {
        var path = change.path, st = statFile(path)
        if (change.kind === 'deleted') {
          if (st) FS.unlink('/' + path)
        } else {
          if (path.indexOf('characters/') === 0 && !directory('/characters')) FS.mkdir('/characters')
          FS.writeFile('/' + path, io.decode(change.data))
        }
      })
      // Make sure restoring an overlay has not exceeded the runtime bounds or
      // collided with a base resource using a different spelling.
      scanFiles()
      applied = true
      presence(false)
      heartbeat = setInterval(function () { presence(false) }, 15000)
      kick()
    } catch (e) { fail(e); throw e }
  }

  function presence(close) {
    if (io.signedOut()) return
    if (close && heartbeat !== null) { clearInterval(heartbeat); heartbeat = null }
    // A lost connection can expire a lease, but cannot bypass the server CAS.
    var opts = { method: 'POST', headers: Object.assign(headers(), { 'content-type': 'application/json' }), body: JSON.stringify({ baseBuild: base, session: session, close: close }), keepalive: close }
    fetch(io.api + '/project/presence', opts).catch(function () {})
  }

  function liveView() {
    if (!applied || blocked) throw Error('Personal files are not ready.')
    var current = scanFiles()
    var files = Array.from(new Set(Array.from(baseline.keys()).concat(Array.from(current.keys())))).sort().map(function (path) {
      return { path: path, original: baseline.has(path) ? baseline.get(path) : null, data: current.has(path) ? current.get(path) : null }
    })
    var signature = JSON.stringify(files)
    if (lastView !== signature) { viewRevision++; lastView = signature }
    return { policy: policy, revision: viewRevision, files: files }
  }

  function changeLive(expected, action) {
    var view = liveView()
    if (view.revision !== expected) throw Error('The game changed its files. Refresh before editing.')
    if (!action || !allowed(action.path)) throw Error('Invalid personal file path.')
    var before = new Map(), current = new Map()
    view.files.forEach(function (file) { if (file.data !== null) before.set(file.path, file.data) })
    current = new Map(before)
    var path = action.path
    if (action.kind === 'write') {
      var data = validate([{ path: path, kind: 'file', data: action.data }])[0].data
      current.set(path, data)
    } else if (action.kind === 'delete') {
      if (!current.delete(path)) throw Error('The file no longer exists.')
    } else if (action.kind === 'restore') {
      if (baseline.has(path)) current.set(path, baseline.get(path))
      else current.delete(path)
    } else if (action.kind === 'rename') {
      if (!allowed(action.to) || !current.has(path) || current.has(action.to)) throw Error('The new name is not allowed or already exists.')
      current.set(action.to, current.get(path))
      current.delete(path)
    } else throw Error('Invalid personal file action.')
    validate(Array.from(current, function (pair) { return { path: pair[0], kind: 'file', data: pair[1] } }))
    var changes = []
    baseline.forEach(function (_data, name) { if (!current.has(name)) changes.push({ path: name, kind: 'deleted' }) })
    current.forEach(function (data, name) { if (baseline.get(name) !== data) changes.push({ path: name, kind: 'file', data: data }) })
    validate(changes)
    function apply(from, to) {
      from.forEach(function (_data, name) { if (!to.has(name) && statFile(name)) FS.unlink('/' + name) })
      to.forEach(function (data, name) {
        if (from.get(name) === data) return
        if (name.indexOf('characters/') === 0 && !directory('/characters')) FS.mkdir('/characters')
        FS.writeFile('/' + name, io.decode(data))
      })
    }
    try { apply(before, current) } catch (e) {
      try { apply(scanFiles(), before) } catch (rollback) { fail(rollback) }
      throw e
    }
    // Capture immediately, not at the next periodic scan. The result is only
    // reported after the local queue is durable, not as a completed server sync.
    capture()
    io.scheduleScan(0)
    return persistence.then(function () {
      if (blocked) throw Error('Personal files need recovery.')
      return liveView()
    })
  }

  function manage(message) {
    if (message.action) return Promise.resolve().then(function () { return changeLive(message.revision, message.action) })
    return Promise.resolve().then(liveView)
  }

  function ensurePending() {
    if (!record.pending) record.pending = { id: newId(), expectedRevision: record.revision }
    return record.pending
  }

  function capture() {
    if (!applied || blocked) return
    try {
      scanning = true
      var now = scanFiles(), changes = []
      baseline.forEach(function (_data, path) {
        if (!now.has(path)) changes.push({ path: path, kind: 'deleted' })
      })
      now.forEach(function (data, path) {
        if (baseline.get(path) !== data) changes.push({ path: path, kind: 'file', data: data })
      })
      changes = validate(changes)
      if (!same(changes, record.changes)) {
        record.changes = changes
        ensurePending()
        persist().catch(fail)
      }
    } catch (e) { fail(e) } finally { scanning = false }
  }

  function installHooks() {
    // The ZIP unpacker writes scripts. The first read of a game script or
    // script archive occurs after extraction, before any python early node.
    // Modern engines also have the explicit Loading script print hook.
    var originalOpen = FS.open
    FS.open = function (path, flags) {
      var full = absolute(path)
      var reading = typeof flags === 'string' ? flags.charAt(0) === 'r' : (flags & 3) === 0
      if (!applied && reading && /^\/game\/.+\.(?:rpyc?|rpymc?|rpa)$/i.test(full)) restore()
      return originalOpen.apply(this, arguments)
    }
    ;['write', 'close', 'unlink', 'rename', 'truncate', 'ftruncate', 'symlink'].forEach(function (method) {
      var original = FS[method]
      if (typeof original !== 'function') return
      FS[method] = function (first, second) {
        var paths = method === 'rename' || method === 'symlink' ? [first, second] : [first]
        var changed = applied && !scanning && !(method === 'close' && first && (first.flags & 3) === 0) && paths.some(function (p) { return allowed(absolute(p).slice(1)) })
        var answer = original.apply(this, arguments)
        if (changed) io.scheduleScan(100)
        return answer
      }
    })
  }

  function retry(error) {
    active = false
    if (blocked) return
    if (error.status && error.status >= 400 && error.status < 500 && error.status !== 401) { fail(error); return }
    io.state.online = false
    io.status()
    if (!retryTimer) retryTimer = setTimeout(function () { retryTimer = null; kick() }, Math.min(30000, 1000 * Math.pow(2, Math.min(5, ++failures))))
  }

  function kick() {
    if (!applied || blocked || busy || retryTimer || io.signedOut() || io.state.inflight) return
    if (active && io.state.queue.size) { io.pump(); return }
    if (!record.pending && !io.state.queue.size && same(record.changes, record.committed)) return
    var pending = ensurePending(), candidate = JSON.parse(JSON.stringify(record.changes))
    active = false
    busy = true
    io.status()
    // Write the complete local candidate before allowing any regular save
    // upload. A device crash can leave a prepared checkpoint, never a false
    // completed one.
    persist().catch(function (e) { fail(e); throw e }).then(function () {
      return request('/project/prepare', { baseBuild: base, id: pending.id, expectedRevision: pending.expectedRevision, changes: candidate })
    }).then(function (response) {
      if (response.committed) {
        if (io.state.queue.size) { var e = Error('A previous project commit needs recovery. Reopen the game.'); e.status = 409; throw e }
        return response.committed
      }
      if (io.state.queue.size) { active = true; return null }
      if (!same(candidate, record.changes)) return null
      return request('/project/commit', { baseBuild: base, id: pending.id }).then(function (r) { return r.snapshot })
    }).then(function (snapshot) {
      if (snapshot) {
        if (snapshot.baseBuild !== base || snapshot.revision !== pending.expectedRevision + 1 || !same(snapshot.changes, candidate)) { var e = Error('Unexpected project checkpoint response.'); e.status = 409; throw e }
        record.revision = snapshot.revision
        record.committed = candidate
        record.pending = null
        if (!same(record.changes, candidate) || io.state.queue.size) ensurePending()
        return persist().catch(function (e) { fail(e); throw e }).then(function () {
          io.state.online = true
          io.state.lastSync = Date.now()
          failures = 0
        })
      }
    }).catch(retry).then(function () {
      busy = false
      io.status()
      if (!retryTimer && !blocked) kick()
    })
  }

  return {
    bootRequest: bootRequest, acceptBoot: acceptBoot, entry: entry, installHooks: installHooks,
    restore: restore, capture: capture, kick: kick, headers: headers, fail: fail,
    manage: manage, close: function () { presence(true) },
    canUpload: function () { return applied && active && !busy && !blocked },
    pending: function () { return blocked || busy || !!(record && record.pending) },
    applied: function () { return applied }
  }
}
