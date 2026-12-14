// Native save files stay in a single versioned snapshot. The trusted parent
// owns durable IndexedDB and authenticated server uploads; this frame is opaque.
const LIMIT = 32 * 1024 * 1024
const encoder = new TextEncoder()
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 1024 && !/[\x00-\x1f]/.test(name)
const encode = bytes => {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192))
  return btoa(binary)
}
const decode = data => Uint8Array.from(atob(data), c => c.charCodeAt(0))
const fingerprint = data => {
  const bytes = encoder.encode(data)
  let h = 0x811c9dc5
  for (const byte of bytes) h = Math.imul(h ^ byte, 0x01000193)
  return (h >>> 0).toString(16) + ':' + bytes.length
}
const serialize = files => JSON.stringify({format:1,files:[...files]})
const deferred = () => {
  let resolve
  const promise = new Promise(r=>{resolve=r})
  return {promise,resolve}
}
async function bounded(promise, ms) {
  let timer
  try {return await Promise.race([promise,new Promise(r=>{timer=setTimeout(()=>r(false),ms)})])}
  finally {clearTimeout(timer)}
}
export function createArtemisSaveStore(initial, initialBase, post, {timeout = 12000} = {}) {
  if (initial !== null && initial !== undefined && (initial.format !== 1 || !Array.isArray(initial.files))) throw Error('Invalid stored Artemis save directory')
  let records = new Map()
  for (const [name,data] of initial?.files ?? []) {
    if (!validName(name) || records.has(name) || typeof data !== 'string' || encode(decode(data)) !== data) throw Error('Invalid stored Artemis save record')
    records.set(name,data)
  }
  let base = Number.isSafeInteger(initialBase) && initialBase >= 0 ? initialBase : 0
  let previous = initial ? fingerprint(serialize(records)) : undefined
  let latest = null, tail = Promise.resolve(), blocked = false, writeFailed = false, lastSync = 0
  const requests = new Map()
  const status = () => post('sync',{pending:latest && latest.result !== true ? 1 : 0,online:globalThis.navigator?.onLine !== false,lastSync})
  const submit = (data, unanswered) => {
    const id = crypto.randomUUID(), kept = deferred(), uploaded = deferred()
    const request = {id,data,unanswered,kept,uploaded,result:null}
    requests.set(id,request)
    latest = request
    post('storage',{kind:'artemis',id,base,unanswered,data})
    status()
    return request
  }
  const receive = message => {
    if (message.kind !== 'artemis' || typeof message.id !== 'string') return
    const request = requests.get(message.id)
    if (!request) return
    if (message.type === 'renplay:storage-kept') {
      request.kept.resolve(message.ok === true)
      if (message.ok !== true) {
        request.result = false
        request.uploaded.resolve(false)
        requests.delete(message.id)
      }
    } else if (message.type === 'renplay:storage-uploaded') {
      if (message.ok === true && Number.isSafeInteger(message.mtime)) base = message.mtime
      if (message.conflict === 'kept') blocked = true
      if (message.conflict) post('save-conflict')
      request.result = message.ok === true && message.conflict !== 'kept'
      if (request.result) lastSync = Date.now()
      request.uploaded.resolve(request.result)
      requests.delete(message.id)
    }
    status()
  }
  const mutate = change => {
    const work = tail.then(async()=>{
      if (blocked) throw Error('Another device has a newer Artemis save. Both versions are in History. Reload before saving again.')
      if (writeFailed) throw Error('A previous native save could not be kept. Reload after checking your connection and storage before saving again.')
      const next = new Map(records)
      if (!change(next)) return
      const data = serialize(next)
      if (encoder.encode(data).length > LIMIT || next.size > 4096) throw Error('Artemis save directory is full (32 MiB). Delete older saves in the game.')
      const request = submit(data,previous)
      if (!await bounded(request.kept.promise,timeout)) throw Error('Could not keep the Artemis save on this device. Do not close the game.')
      records = next
      previous = fingerprint(data)
    })
    tail = work.then(()=>{writeFailed=false},()=>{writeFailed=true})
    return work
  }
  return {
    receive,
    read: async name=>{await tail;return records.has(name)?decode(records.get(name)):null},
    list: async()=>{await tail;return [...records.keys()]},
    write: (name,bytes)=>{
      if (!validName(name) || !(bytes instanceof Uint8Array) || bytes.length > LIMIT*3/4) return Promise.reject(Error('Invalid or oversized Artemis save file'))
      const data = encode(bytes)
      return mutate(next=>{if(next.get(name)===data)return false;next.set(name,data);return true})
    },
    delete: name=>{
      if(!validName(name))return Promise.reject(Error('Invalid Artemis save name'))
      return mutate(next=>next.delete(name))
    },
    async flush(){
      await tail
      if (blocked || writeFailed) return false
      if (!latest || latest.result===true) return true
      // The parent already kept the latest snapshot. Retry a failed upload on
      // explicit flush (or reconnection), never discard the queued local copy.
      if (latest.result===false) {
        const retry=submit(latest.data,latest.unanswered)
        if (!await bounded(retry.kept.promise,timeout)) return false
      }
      return await bounded(latest.uploaded.promise,timeout) && !blocked
    },
  }
}
