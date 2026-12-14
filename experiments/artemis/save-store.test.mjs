import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createArtemisSaveStore} from './save-store.mjs'
import {ArtemisSaveDirectory} from '../dist/engines/artemis/save-directory.js'
const tick=()=>new Promise(r=>setImmediate(r))
test('native saves wait for local durability, sync, restore exact binary data and delete',async()=>{
  const requests=[]
  const store=createArtemisSaveStore(null,0,(type,data)=>{if(type==='storage')requests.push(data)},{timeout:200})
  const directory=await ArtemisSaveDirectory.open(store)
  let finished=false
  const saved=directory.write('save0001.dat',new Uint8Array([0,255,42])).then(()=>{finished=true})
  await tick()
  const first=requests[0]
  assert.equal(first.base,0)
  assert.equal(finished,false)
  store.receive({type:'renplay:storage-kept',kind:'artemis',id:first.id,ok:true})
  await saved
  assert.deepEqual(await directory.read('save0001.dat'),new Uint8Array([0,255,42]))
  let flushed=false
  const flush=store.flush().then(value=>{flushed=true;return value})
  await tick()
  assert.equal(flushed,false)
  store.receive({type:'renplay:storage-uploaded',kind:'artemis',id:first.id,ok:true,mtime:100})
  assert.equal(await flush,true)
  const restored=createArtemisSaveStore(JSON.parse(first.data),100,()=>{})
  assert.deepEqual(await restored.list(),['save0001.dat'])
  assert.deepEqual(await restored.read('save0001.dat'),new Uint8Array([0,255,42]))
  const removed=directory.remove('save0001.dat')
  await tick()
  const second=requests[1]
  assert.equal(second.base,100)
  assert.match(second.unanswered,/^[0-9a-f]+:\d+$/)
  assert.deepEqual(JSON.parse(second.data).files,[])
  store.receive({type:'renplay:storage-kept',kind:'artemis',id:second.id,ok:true})
  await removed
  store.receive({type:'renplay:storage-uploaded',kind:'artemis',id:second.id,ok:true,mtime:200})
  assert.equal(await store.flush(),true)
  assert.equal(await directory.read('save0001.dat'),null)
})
test('failed upload leaves a durable local snapshot and can be retried; conflicts are not reported as synced',async()=>{
  const requests=[]
  const store=createArtemisSaveStore(null,0,(type,data)=>{if(type==='storage')requests.push(data)},{timeout:200})
  const saved=store.write('system.dat',new Uint8Array([7]))
  await tick()
  const first=requests[0]
  store.receive({type:'renplay:storage-kept',kind:'artemis',id:first.id,ok:true})
  await saved
  store.receive({type:'renplay:storage-uploaded',kind:'artemis',id:first.id,ok:false})
  const flush=store.flush()
  await tick()
  const retry=requests[1]
  assert.equal(retry.data,first.data)
  store.receive({type:'renplay:storage-kept',kind:'artemis',id:retry.id,ok:true})
  store.receive({type:'renplay:storage-uploaded',kind:'artemis',id:retry.id,ok:true,mtime:200,conflict:'kept'})
  assert.equal(await flush,false)
  await assert.rejects(store.write('system.dat',new Uint8Array([8])),/Another device/)
  assert.deepEqual(await store.read('system.dat'),new Uint8Array([7]))
})
test('a failed local commit never reports success',async()=>{
  const store=createArtemisSaveStore(null,0,(type,data)=>{if(type==='storage')queueMicrotask(()=>store.receive({type:'renplay:storage-kept',kind:'artemis',id:data.id,ok:false}))},{timeout:200})
  await assert.rejects(store.write('save.dat',new Uint8Array([1])),/Could not keep/)
  assert.equal(await store.read('save.dat'),null)
  assert.equal(await store.flush(),false)
  await assert.rejects(store.write('second.dat',new Uint8Array([2])),/previous native save/)
})
