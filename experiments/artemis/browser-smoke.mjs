// Real browser test of the packaged modules and an opaque-origin frame, using
// synthetic non-game resources only. No native executable or proprietary assets.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { resolve, extname, sep } from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from '../../server/node_modules/playwright/index.mjs'
import { trial3067Hash } from './rev3067.mjs'
const root = resolve(process.argv[2])
const prefix = '/g/fixture/b1/s/synthetic/game/__artemis/'
const pack = Buffer.concat([Buffer.from('pf8'), Buffer.from([4,0,0,0,0,0,0,0]), Buffer.alloc(8)])
const manifest = { base: 'Game.pfs', executableSha256: trial3067Hash, files: [{ path: 'Game.pfs', url: 'native/0.bin', size: pack.length }] }
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/') {
      res.setHeader('Content-Type', 'text/html')
      res.end('<script>window.messages=[];addEventListener("message",e=>messages.push({origin:e.origin,data:e.data}))</script><iframe id="trial" sandbox="allow-scripts allow-modals allow-pointer-lock allow-popups allow-downloads allow-forms" src="'+prefix+'index.html"></iframe>')
      return
    }
    if (!path.startsWith(prefix)) { res.writeHead(404).end(); return }
    const name = decodeURIComponent(path.slice(prefix.length))
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-modals allow-pointer-lock allow-popups allow-downloads allow-forms')
    if (name === 'manifest.json') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(manifest)); return }
    if (name === 'native/0.bin') {
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
      if (!match) { res.writeHead(400).end(); return }
      const a = Number(match[1]), b = Number(match[2])
      res.writeHead(206, { 'Content-Range': 'bytes '+a+'-'+b+'/'+pack.length, 'Content-Length': b-a+1 })
      res.end(pack.subarray(a,b+1)); return
    }
    if (name === 'dist/omni-worker-probe.js') {
      res.setHeader('Content-Type', 'text/javascript'); res.end('self.onmessage = e => postMessage({ready: true, bytes: Array.from(new Uint8Array(e.data))})'); return
    }
    const target = resolve(root, name)
    if (!target.startsWith(root+sep)) { res.writeHead(404).end(); return }
    let bytes = await readFile(target)
    if (name === 'index.html') bytes = Buffer.from(bytes.toString().replace('<head>', '<head><script>window.__renplay={userId:7};window.automaticStarts=0;new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)if(n.nodeType===1&&n.matches(".live-player"))window.automaticStarts++}).observe(document,{childList:true,subtree:true})</script>'))
    res.setHeader('Content-Type', ({'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm'})[extname(name)] ?? 'application/octet-stream')
    res.end(bytes)
  } catch (e) { console.error(e); res.writeHead(404).end() }
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
let browser
try {
  browser = await chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required']})
  const page = await browser.newPage()
  page.on('console',m=>{ if(m.type()==='error') console.error(m.text()) })
  page.on('pageerror',e=>console.error(e))
  page.on('requestfailed', r => console.error('Browser request failed:', r.resourceType(), r.url().split('/game/').pop(), r.failure()?.errorText))
  await page.goto('http://127.0.0.1:'+server.address().port)
  const frame = page.frameLocator('#trial')
  await page.waitForFunction(()=>window.messages.some(m=>m.data?.type==='renplay:ready'||m.data?.type==='renplay:error'),{},{timeout:30000})
  const messages = await page.evaluate(()=>window.messages)
  assert.ok(messages.some(m=>m.origin==='null'&&m.data?.type==='renplay:ready'&&m.data.userId===7),JSON.stringify(messages))
  // The fixture has no story data. The real player must be mounted without
  // a click, then expose a retry only after boot fails on the empty archive.
  await frame.locator('#start').waitFor({state:'visible', timeout:30000})
  assert.equal(await frame.locator('body').evaluate(()=>window.automaticStarts),1)
  assert.equal(await frame.locator('#start').isEnabled(),true)
  assert.equal(await frame.locator('#start').innerText(),'Try again')
  assert.ok(await frame.locator('#status').isVisible())
  assert.notEqual(await frame.locator('#status').innerText(),'Mounting game resources...')
  const worker = await frame.locator('body').evaluate(()=>new Promise((resolve,reject)=>{
    const w=new Worker(new URL('./dist/omni-worker-probe.js',location.href),{type:'module'})
    const t=setTimeout(()=>{w.terminate();reject(Error('worker timeout'))},10000)
    w.onmessage=e=>{clearTimeout(t);w.terminate();resolve(e.data)}
    w.onerror=e=>{clearTimeout(t);w.terminate();reject(Error('Artemis sandbox worker: '+(e.message||'browser rejected worker bootstrap')+' '+(e.filename||'')))}
    const bytes = new Uint8Array([3, 1, 4]); w.postMessage(bytes.buffer, [bytes.buffer])
  }))
  assert.deepEqual(worker,{ready:true,bytes:[3,1,4]})
  // Run the real Artemis glyph worker, not only a generic worker probe. The
  // revision registry must be enabled inside that worker's separate realm.
  const glyphs = await frame.locator('body').evaluate(async (_, hash) => {
    const w = new Worker(new URL('./dist/engines/artemis/glyph-paint-worker.js', location.href), {type:'module'})
    try {
      const run = (executableSha256, id) => new Promise((resolve,reject) => {
        const pixels = new Uint8Array([255])
        const timeout = setTimeout(()=>reject(Error('Artemis glyph worker timed out')),10000)
        w.onmessage=e=>{clearTimeout(timeout);resolve(e.data)}
        w.onerror=e=>{clearTimeout(timeout);reject(Error(e.message||'Artemis glyph worker failed'))}
        w.postMessage({id,executableSha256,glyph:{width:1,height:1,left:0,top:0,advance:1,pixels},style:{color:0xffffff,shadowColor:0,outlineColor:0,shadow:0,outline:0}},[pixels.buffer])
      })
      const known = await run(hash,1)
      const unknown = await run('f'.repeat(64),2)
      return {known:{error:known.error,advance:known.surface?.advance,width:known.surface?.image?.width},unknown:unknown.error}
    } finally {w.terminate()}
  }, trial3067Hash)
  assert.equal(glyphs.known.error,undefined,JSON.stringify(glyphs))
  assert.equal(glyphs.known.advance,1)
  assert.equal(glyphs.known.width,1)
  assert.match(glyphs.unknown,/Unsupported Artemis executable/)
  // Compile the actual blur shaders, including all captured/unbound variants.
  // Desktop Chromium cannot emulate a physical mobile GPU's compiler, so also
  // assert that the problematic array constructor is absent from emitted GLSL.
  const shaders = await frame.locator('body').evaluate(async (_, hash) => {
    const {WebGLDrawTarget} = await import(new URL('./dist/graphics/webgl-draw.js',location.href).href)
    const {ArtemisDrawShaderResource,createArtemisDrawShaderPreset} = await import(new URL('./dist/engines/artemis/draw-shader.js',location.href).href)
    const {enableOmniPlay3067Trial} = await import(new URL('./dist/engines/artemis/revision.js',location.href).href)
    enableOmniPlay3067Trial(true)
    const canvas = document.createElement('canvas')
    const target = new WebGLDrawTarget(canvas,64,64,{direct:true})
    let compiled=0
    try {
      for (const kind of ['blur_h','blur_v']) {
        const preset=createArtemisDrawShaderPreset(hash,kind)
        if (!preset.fragment.includes('highp float uWeights[8];') || /float\s*\[\s*8\s*\]\s*\(/.test(preset.fragment)) throw Error('Unsafe shader array initialization')
        for(let i=0;i<8;i++) {
          const expected='uWeights['+i+']=parameters['+Math.floor(i/4)+'].'+'xyzw'[i%4]+';'
          if(!preset.fragment.includes(expected)) throw Error('Incorrect blur weight binding: '+expected)
        }
        const shader=new ArtemisDrawShaderResource(hash,kind,(fragment,count)=>{
          target.prepareTriangleShader(fragment,count)
          compiled++
        })
        shader.dispose()
      }
      return compiled
    } finally {target.sharedContext().getExtension('WEBGL_lose_context')?.loseContext();enableOmniPlay3067Trial(false)}
  },trial3067Hash)
  assert.equal(shaders,8)
  // Exercise the real AudioWorklet, in its own realm. A worker-only test
  // cannot detect a missing revision profile in the audio rendering thread.
  const audio = await frame.locator('body').evaluate(async (_, hash) => {
    const {createArtemisRollingVoice} = await import(new URL('./dist/engines/artemis/browser-rolling-voice.js',location.href).href)
    const {enableOmniPlay3067Trial} = await import(new URL('./dist/engines/artemis/revision.js',location.href).href)
    enableOmniPlay3067Trial(true)
    const context = new AudioContext()
    let voice, timer
    const timeout = new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Artemis PCM worklet timed out')),15000)})
    try {
      await Promise.race([context.resume(),timeout])
      if (!context.audioWorklet) throw Error('Expected real AudioWorklet in Chromium')
      const bytes = new Uint8Array(48000 * 2)
      const pcm = new Int16Array(bytes.buffer)
      for (let i=0;i<pcm.length;i++) pcm[i]=Math.round(1000*Math.sin(i/20))
      voice = await Promise.race([createArtemisRollingVoice(context,{hash,bufferMode:100,resource:{kind:'wave',format:{sampleRate:48000,channels:1,bitsPerSample:16,blockAlign:2},bytes,declaredSize:bytes.length}}),timeout])
      voice.pause(false)
      await Promise.race([voice.synchronize(),timeout])
      await new Promise(resolve=>setTimeout(resolve,150))
      return {failure:voice.failure?.message,position:voice.position(),sampleRate:voice.sampleRate}
    } finally {clearTimeout(timer);voice?.dispose();await context.close();enableOmniPlay3067Trial(false)}
  },trial3067Hash)
  assert.equal(audio.failure,undefined,JSON.stringify(audio))
  assert.equal(audio.sampleRate,48000)
  // Check that the actual player stylesheet scales and centers a native-size
  // canvas without changing its backing resolution or stretching the picture.
  const layout = await frame.locator('body').evaluate(()=>{
    document.querySelector('#controls').hidden=true
    document.querySelector('#status').hidden=true
    const surface=document.querySelector('#surface')
    const panel=document.createElement('section')
    panel.className='live-player'
    const canvas=document.createElement('canvas')
    canvas.width=1280;canvas.height=720
    panel.append(canvas);surface.append(panel)
    const rect=canvas.getBoundingClientRect(), parent=surface.getBoundingClientRect()
    const style=getComputedStyle(canvas)
    const result={fit:style.objectFit,position:style.objectPosition,dx:Math.abs(rect.x-parent.x),dy:Math.abs(rect.y-parent.y),dw:Math.abs(rect.width-parent.width),dh:Math.abs(rect.height-parent.height),width:canvas.width,height:canvas.height}
    panel.remove()
    return result
  })
  assert.equal(layout.fit,'contain')
  assert.equal(layout.position,'50% 50%')
  assert.ok(Math.max(layout.dx,layout.dy,layout.dw,layout.dh)<1,JSON.stringify(layout))
  assert.equal(layout.width,1280);assert.equal(layout.height,720)
  // The actual packaged save adapter must restore native bytes and wait for
  // both acknowledgements, even inside an opaque mobile-size frame.
  const nativeSaves = await frame.locator('body').evaluate(async()=>{
    const {createArtemisSaveStore}=await import(new URL('./save-store.mjs',location.href).href)
    const {ArtemisSaveDirectory}=await import(new URL('./dist/engines/artemis/save-directory.js',location.href).href)
    let snapshot
    const store=createArtemisSaveStore(null,0,(type,d)=>{
      if(type==='storage'){
        snapshot=JSON.parse(d.data)
        queueMicrotask(()=>store.receive({type:'renplay:storage-kept',kind:'artemis',id:d.id,ok:true}))
        setTimeout(()=>store.receive({type:'renplay:storage-uploaded',kind:'artemis',id:d.id,ok:true,mtime:100}),10)
      }
    })
    const dir=await ArtemisSaveDirectory.open(store)
    await dir.write('save0001.dat',new Uint8Array([0,255,42]))
    await dir.flush()
    const synced=await store.flush()
    const restored=createArtemisSaveStore(snapshot,100,()=>{})
    return {synced,bytes:Array.from(await restored.read('save0001.dat'))}
  })
  assert.deepEqual(nativeSaves,{synced:true,bytes:[0,255,42]})
  await page.evaluate(()=>document.querySelector('#trial').contentWindow.postMessage({type:'renplay:flush',id:'probe'},'*'))
  await page.waitForFunction(()=>window.messages.some(m=>m.data?.type==='renplay:flushed'&&m.data.id==='probe'&&m.data.ok===true))
  console.log('Packaged Artemis runtime mounted synthetic archive in an opaque sandbox, worker and parent bridge verified.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise(r=>server.close(r))
}
