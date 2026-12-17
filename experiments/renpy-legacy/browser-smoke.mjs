// Real packaged runtime, normal ZIP import, genuine Python 2 execution and server save roundtrip.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from '../../server/node_modules/playwright/index.mjs'
const require = createRequire(new URL('../../server/package.json', import.meta.url))
const { ZipFile } = require('yazl')
const sharp = require('sharp')
const image = process.argv[2] || 'omniplay:verify'
const runtimeSwitch = process.argv.includes('--runtime-switch')
const name = 'omni-legacy-' + process.pid
const volumes = [name+'-data', name+'-games']
const mounts = ['-v',volumes[0]+':/data','-v',volumes[1]+':/games']
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8',timeout:120000}).trim()
let browser, base
async function api(path, method='GET', body, raw=false) {
  const res=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':raw?'application/octet-stream':'application/json'},body:body===undefined?undefined:raw?body:JSON.stringify(body)})
  const data=await res.text()
  assert.ok(res.ok,method+' '+path+' '+res.status+' '+data.slice(0,1000))
  return data ? JSON.parse(data) : null
}
async function fixture(major, switchable = false) {
  const title = switchable ? 'Doki Doki Literature Club (OmniPlay Runtime Switch)' : 'OmniPlay Legacy '+major
  const zip = new ZipFile()
  const add=(path,body)=>zip.addBuffer(Buffer.from(body),'Fixture/'+path)
  add('characters/sample.chr','original character resource')
  if(switchable) {
    add('game/images/streaming-proof.png', await sharp({ create: { width: 128, height: 128, channels: 3, background: '#597fa3' } }).png().toBuffer())
    add('game/images/prediction-proof.png', await sharp({ create: { width: 128, height: 128, channels: 3, background: '#b67c4e' } }).png().toBuffer())
    add('CAN YOU HEAR ME.txt','original root')
    add('game/firstrun','first run')
    add('game/project_early.rpy','python early:\n    import os\n    project_early = [os.path.exists(os.path.join(renpy.config.basedir, p)) for p in ("characters/sample.chr", "game/firstrun", "CAN YOU HEAR ME.txt", "have a nice weekend!")]\n')
  }
  // The desktop lock probe is specific to the Python 2 compatibility layer.
  // The cross-generation fixture must be portable without that legacy patch.
  if (!switchable) {
    add('game/python-packages/singleton.py', 'import sys\nclass SingleInstance:\n    def __init__(self, flavor_id=""):\n        self.initialized = False\n        import fcntl\n        fcntl.lockf(self.fp, fcntl.LOCK_EX | fcntl.LOCK_NB)\n    def __del__(self):\n        if not self.initialized:\n            return\n')
    add('game/python-packages/singleton.pyo', 'obsolete bytecode that must not shadow the patched source')
    add('game/00_desktop_lock.rpy', 'python early:\n    import singleton\n    instance = singleton.SingleInstance()\n    if instance.initialized:\n        raise Exception("Desktop lock must not be used in the browser")\n')
  }
  add('game/options.rpy','define config.name = "'+title+'"\ndefine config.save_directory = "'+(switchable ? 'OmniPlay-Runtime-Switch' : 'OmniPlay-Legacy-'+major)+'"\ndefine config.screen_width = 640\ndefine config.screen_height = 360\n')
  if(switchable) add('game/script.rpy','default proof = 0\nlabel main_menu:\n    return\nlabel start:\n    "Runtime switch fixture."\n    $ renpy.pause(hard=True)\n    return\n')
  else add('game/script.rpy','init python:\n    import sys\n    assert sys.version_info[0] == 2\n    from sets import Set, ImmutableSet\n    assert Set([1, 2]) == Set([2, 1])\n    assert ImmutableSet([1, 2]) == ImmutableSet([2, 1])\n    legacy_value = sum(xrange(4))\n    print "OMNIPLAY_LEGACY_OK"\nlabel main_menu:\n    return\nlabel start:\n    "Python 2 fixture."\n    $ renpy.pause(hard=True)\n    return\n')
  add('renpy/vc_version.py',major===6?'vc_version = 4\n':"version = '7.4.11.2'\n")
  if(major===6) {
    add('game/ui_code.rpy', 'init -1 python:\n    def is_glrenpy():\n        return int(renpy.version().split(".")[1]) > 10\n    assert is_glrenpy()\n    assert renpy.version().startswith("Ren\'Py 7.")\n    assert renpy.version(tuple=True)[0] == 7\n')
    add('renpy/__init__.py','version_tuple = (6, 99, 12, vc_version)\n')
    add('lib/windows-i686/python27.dll','synthetic version marker; not executable')
  }
  zip.end()
  const chunks=[]
  for await(const chunk of zip.outputStream) chunks.push(chunk)
  const data=Buffer.concat(chunks)
  const upload=await api('/api/uploads','POST',{name:switchable?'runtime-switch.zip':'legacy-'+major+'.zip',size:data.length})
  await api('/api/uploads/'+upload.id+'?offset=0','PUT',data,true)
  const done=await api('/api/uploads/'+upload.id+'/complete','POST',{})
  const job=await api('/api/imports','POST',{source:{kind:'archive',path:done.path}})
  for(let i=0;i<180;i++){
    const jobs=await api('/api/jobs')
    const entry=jobs.jobs.find(j=>j.id===job.jobId)
    if(entry && ['failed','error','cancelled'].includes(entry.status)) throw Error(JSON.stringify(entry))
    const games=await api('/api/games')
    const game=games.games.find(g=>g.title===title)
    if(game && game.status==='installed' && game.engine==='7.8.7' && game.playUrl) return game
    await sleep(1000)
  }
  throw Error('Legacy import did not complete: '+major)
}
async function execute(page, code) {
  return page.evaluate(code=>Promise.race([window.renpy_exec(code),new Promise((_,reject)=>setTimeout(()=>reject(Error('Python bridge timeout')),60000))]),code)
}
async function open(game, switchable = false, verifyStreaming = false) {
  const page=await browser.newPage()
  const diagnostics=[]
  const record=message=>{ diagnostics.push(message.slice(0,2000)); if(diagnostics.length>80) diagnostics.shift() }
  page.on('pageerror',e=>{ record(e.message); console.error('Ren’Py browser:',e.message) })
  page.on('console',m=>{ record(m.text()); if(m.type()==='error')console.error(m.text()) })
  page.on('requestfailed',req=>record('Request failed: '+req.url()+' '+req.failure()?.errorText))
  await page.goto(new URL(game.playUrl,base).href,{timeout:60000})
  await page.waitForFunction(()=>typeof window.renpy_exec==='function'&&window.__renplayRuntime?.state.ready,{},{timeout:90000})
  if(switchable) {
    try {
      assert.equal(await execute(page,'import sys\nresult = sys.version_info[0]'),game.engine.startsWith('7.')?2:3)
      if (!verifyStreaming) return page
      await page.waitForFunction(()=>window.__renplayRuntime.assets().installed,{},{timeout:20000})
      assert.equal(await execute(page,'result = renpy.loader.remote_files.get("images/streaming-proof.png", {}).get("type")'), 'image')
      assert.equal(await page.evaluate(()=>window.__renplayAssetStreaming.warm('images/streaming-proof.png')),1)
      await page.waitForFunction(()=>window.__renplayRuntime.assets().cacheEntries > 0,{},{timeout:20000})
      const before = await page.evaluate(()=>window.__renplayRuntime.assets())
      assert.equal(await execute(page,'f = renpy.loader.load("images/streaming-proof.png", directory="images")\nresult = len(f.read(4)) == 4\nf.close()'), true)
      const after = await page.evaluate(()=>window.__renplayRuntime.assets())
      assert.ok(after.prefetchedHits > before.prefetchedHits, 'The native image loader should restore prefetched bytes without a placeholder')
      assert.equal(after.downloads, before.downloads, 'A warmed image should not require another download')
      // In one synchronous bridge call, fetch cannot have completed yet.
      // An optional texture preload must not cache a scaled placeholder.
      assert.equal(await execute(page, [
        'image_probe = renpy.display.im.Image("images/prediction-proof.png")',
        'renpy.display.im.cache.preload_image(image_probe)',
        'renpy.display.im.cache.preload_texture(image_probe)',
        'result = image_probe not in renpy.display.im.cache.cache',
      ].join('\n')), true)
      await page.waitForFunction(count=>window.__renplayRuntime.assets().predictions > count,after.predictions,{timeout:20000})
    } catch (error) {
      console.error('Runtime switch startup diagnostics for '+game.engine,diagnostics.join('\n'))
      throw error
    }
    return page
  }
  assert.deepEqual(await execute(page,'import sys, os\nresult = [sys.version_info[0], sum(xrange(4)), open(os.path.join(renpy.config.basedir, "characters", "sample.chr"), "rb").read()]'),[2,6,'original character resource'])
  // Resolve the original common assets through the running engine's own loader.
  // The actual bytes must be PNGs, not just paths in the server's ZIP.
  assert.deepEqual(await execute(page, 'result = [renpy.file(name).read(8).encode("hex") for name in ("_theme_threeD/th_box.png", "_theme_threeD/thslider_full.png", "_roundrect/rrscrollbar_thumb.png", "_theme_austen/au_box.png")]'), Array(4).fill('89504e470d0a1a0a'))
  return page
}
async function verifyScreenLayout(game) {
  const page = await browser.newPage({
    viewport: { width: 844, height: 390 }, screen: { width: 844, height: 390 },
    isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  })
  const menu = page.getByRole('button', { name: 'Menu', exact: true })
  const control = page.getByRole('group', { name: 'Screen layout', exact: true })
  const select = async (label) => {
    const button = control.getByRole('button', { name: label, exact: true })
    await button.click()
    assert.equal(await button.getAttribute('aria-pressed'), 'true')
  }
  const launch = async (size, excluded) => {
    await page.goto(base+'/play/'+game.id)
    await menu.waitFor({ timeout: 90000 })
    const frame = page.frames().find(f=>f.url().includes('/g/'+game.id+'/'))
    assert.ok(frame)
    const variants=await execute(frame,'result = list(config.variants)')
    for(const v of [...size, 'touch', 'mobile', 'web']) assert.ok(variants.includes(v), JSON.stringify(variants))
    for(const v of excluded) assert.ok(!variants.includes(v), JSON.stringify(variants))
    return frame
  }
  try {
    await page.goto(base+'/game/'+game.id)
    const auto=control.getByRole('button',{name:'Auto',exact:true})
    await auto.waitFor()
    assert.equal(await auto.getAttribute('aria-pressed'),'true')
    let frame=await launch(['small','phone'],['medium','tablet','large'])
    assert.equal(await frame.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    await page.goto(base+'/game/'+game.id)
    await select('Tablet')
    frame=await launch(['tablet','medium'],['small','phone','large'])
    await menu.click()
    await page.getByRole('button',{name:'Options',exact:true}).click()
    assert.equal(await control.getByRole('button',{name:'Tablet',exact:true}).getAttribute('aria-pressed'),'true')
    await select('Desktop')
    assert.ok((await execute(frame,'result = list(config.variants)')).includes('medium'),'Layout changes only on boot')
    assert.equal(await frame.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    frame=await launch(['large'],['small','phone','medium','tablet'])
    assert.equal(await frame.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    await page.goto(base+'/game/'+game.id)
    await select('Auto')
    frame=await launch(['small','phone'],['medium','tablet','large'])
    assert.equal(await frame.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    console.log('Game Page and player screen layout, restart and Auto reset verified for '+game.engine)
  } finally { await page.context().close() }
}
async function verifyProject(page, expected) {
  assert.deepEqual(await execute(page,'result = project_early'),expected)
  assert.equal(await page.evaluate(()=>window.__renplayRuntime.project.applied()),true)
}
async function changeProject(page, marker) {
  await verifyProject(page,[true,true,true,false])
  await execute(page,'import os\nroot = renpy.config.basedir\nos.remove(os.path.join(root,"characters/sample.chr"))\nos.remove(os.path.join(root,"game/firstrun"))\nos.rename(os.path.join(root,"CAN YOU HEAR ME.txt"),os.path.join(root,"have a nice weekend!"))\nf = open(os.path.join(root,"characters/monika.chr"),"wb")\nf.write(bytes(bytearray([0,1,'+marker+'])))\nf.close()\nresult = True')
}
async function verifyChangedProject(page, marker) {
  await verifyProject(page,[false,false,false,true])
  assert.deepEqual(await execute(page,'import os\nresult = list(bytearray(open(os.path.join(renpy.config.basedir,"characters/monika.chr"),"rb").read()))'),[0,1,marker])
  assert.equal(await execute(page,'result = open(os.path.join(renpy.config.basedir,"have a nice weekend!"),"rb").read().decode("ascii")'),'original root')
}
async function verifyGameFiles(game) {
  const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true})
  await page.goto(base+'/game/'+game.id)
  await page.getByRole('tab',{name:'Personal files',exact:true}).click()
  await page.getByRole('button',{name:'sample.chr',exact:true}).click()
  await page.getByRole('button',{name:'Delete',exact:true}).click()
  await page.getByRole('button',{name:'Confirm change'}).click()
  await page.getByText('This file is deleted.',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Restore original'}).click()
  await page.getByRole('button',{name:'Confirm change'}).click()
  await page.getByLabel('Text contents').waitFor()
  assert.equal(await page.getByLabel('Text contents').inputValue(),'original character resource')
  await page.context().close()
}
async function verifyLiveFiles(game) {
  const page=await browser.newPage({viewport:{width:1280,height:800}})
  await page.goto(base+'/play/'+game.id)
  await page.getByRole('button',{name:'Menu',exact:true}).waitFor({timeout:120000})
  await page.getByRole('button',{name:'Menu',exact:true}).click()
  await page.getByRole('button',{name:'Game files',exact:true}).click()
  await page.getByRole('button',{name:'sample.chr',exact:true}).click()
  const frame=page.frames().find(f=>f.url().includes('/g/'+game.id+'/'))
  assert.ok(frame,'Running game frame')
  await page.getByRole('button',{name:'Delete',exact:true}).click()
  await page.getByRole('button',{name:'Confirm change'}).click()
  await page.getByText('This file is deleted.',{exact:true}).waitFor()
  assert.equal(await execute(frame,'import os\nresult = os.path.exists(os.path.join(renpy.config.basedir,"characters/sample.chr"))'),false)
  await page.getByRole('button',{name:'Restore original'}).click()
  await page.getByRole('button',{name:'Confirm change'}).click()
  await page.getByLabel('Text contents').waitFor()
  assert.equal(await execute(frame,'import os\nresult = os.path.exists(os.path.join(renpy.config.basedir,"characters/sample.chr"))'),true)
  assert.equal(await frame.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
  await page.context().close()
}
// Small, original synthetic projects, not redistributed DDLC assets.
function fixtureRpa(files) {
  const index=[Buffer.from([0x80,2,0x7d,0x28])], data=[]
  let position=34
  const integer=(n)=>{const b=Buffer.alloc(4);b.writeInt32LE(n);return b}
  for(const [name,value] of Object.entries(files)) {
    const key=Buffer.from(name), body=Buffer.from(value)
    index.push(Buffer.from([0x58]),integer(key.length),key,Buffer.from([0x5d,0x28,0x4a]),integer(position),Buffer.from([0x4a]),integer(body.length),Buffer.from([0x43,0,0x87,0x65]))
    data.push(body)
    position+=body.length
  }
  index.push(Buffer.from([0x75,0x2e]))
  return Buffer.concat([Buffer.from('RPA-3.0 '+position.toString(16).padStart(16,'0')+' 00000000\n'),...data,deflateSync(Buffer.concat(index))])
}
async function uploadConversionZip(name, entries) {
  const zip=new ZipFile()
  for(const [path,data] of Object.entries(entries)) zip.addBuffer(Buffer.from(data),path)
  zip.end()
  const chunks=[]
  for await(const chunk of zip.outputStream) chunks.push(chunk)
  const data=Buffer.concat(chunks)
  const upload=await api('/api/uploads','POST',{name,size:data.length})
  await api('/api/uploads/'+upload.id+'?offset=0','PUT',data,true)
  return (await api('/api/uploads/'+upload.id+'/complete','POST',{})).path
}
async function waitConversion(job,title) {
  for(let i=0;i<180;i++) {
    const entry=(await api('/api/jobs')).jobs.find(j=>j.id===job.jobId)
    if(entry && ['failed','error','cancelled','interrupted'].includes(entry.status)) throw Error(JSON.stringify(entry))
    const game=(await api('/api/games')).games.find(g=>g.title===title)
    if(entry?.status==='done' && game?.status==='installed') return game
    await sleep(1000)
  }
  throw Error('Conversion install timed out: '+title)
}
async function verifyConversions() {
  const originalTitle='Doki Doki Literature Club (Conversion Fixture)', classicTitle='OmniPlay Classic Conversion', modernTitle='OmniPlay Modern Conversion'
  const options=(title)=>'define config.name = "'+title+'"\ndefine config.save_directory = "OmniPlay-Conversion-Shared"\ndefine config.screen_width = 640\ndefine config.screen_height = 360\n'
  const archiveCheck='init -100 python:\n    for name in ("audio", "images", "fonts"):\n        if name not in config.archives:\n            renpy.error("DDLC archive files not found in /game folder.")\n'
  const script='default proof = 0\nlabel main_menu:\n    return\nlabel start:\n    "Conversion fixture."\n    $ renpy.pause(hard=True)\n    return\n'
  const originalPath=await uploadConversionZip('conversion-original.zip',{
    'Original/renpy/__init__.py':'version_tuple = (7, 4, 11, 2)\n',
    'Original/renpy/vc_version.py':"version = '7.4.11.2'\n",
    'Original/lib/windows-i686/python27.dll':'version marker',
    ...Object.fromEntries(['monika','sayori','natsuki','yuri'].map(n=>['Original/characters/'+n+'.chr',n])),
    'Original/game/audio.rpa':fixtureRpa({'audio/base.txt':'base audio'}),
    'Original/game/fonts.rpa':fixtureRpa({'fonts/base.txt':'base font'}),
    'Original/game/images.rpa':fixtureRpa({'images/proof.txt':'original image'}),
    'Original/game/python-packages/singleton.py':'import sys\nclass SingleInstance:\n    def __init__(self, flavor_id=""):\n        self.initialized = False\n        import fcntl\n        fcntl.lockf(self.fp, fcntl.LOCK_EX | fcntl.LOCK_NB)\n    def __del__(self):\n        if not self.initialized:\n            return\n',
    'Original/game/python-packages/singleton.pyo':'obsolete bytecode',
    'Original/game/scripts.rpa':fixtureRpa({'options.rpy':options(originalTitle),'script.rpy':script,'gui.rpy':'init offset = -2\ninit python:\n    gui.init(640, 360)\ndefine gui.text_color = "#ffffff"\n','effects.rpy':"init python:\n    def screenshot_srf():\n        return renpy.display.draw.screenshot(None, False)\n    class ParticleBurst(object):\n        pass\n    class TearProbe(renpy.Displayable):\n        def __init__(self):\n            super(TearProbe, self).__init__()\n            self.capture = screenshot_srf()\n            assert self.capture.get_width() >= 8 and self.capture.get_height() >= 8\n            self.piece = self.capture.subsurface((0, 0, 8, 8))\n        def render(self, width, height, st, at):\n            result = renpy.Render(8, 8)\n            result.blit(self.piece, (0, 0))\n            return result\nscreen tear(number, offtime, ontime, minimum, maximum):\n    add TearProbe()\n",'transforms.rpy':'define dissolve_scene_full = Dissolve(0.01)\n','glitchtext.rpy':"init python:\n    def glitchtext(length):\n        return u\"\\u2605\" * length\n"}),
  })
  const original=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:originalPath}}),originalTitle)
  // Reproduce the style restore performed by the engine's _after_load.
  const aliasScript='style window is default\nstyle compat_window is window\n'
  const firstRunProbe='default first_boot_probe = False\nlabel splashscreen:\n    python:\n        import os\n        marker = os.path.join(config.gamedir, "firstrun")\n        if not os.path.isfile(marker):\n            with open(marker, "wb") as f:\n                f.write(b"1")\n            with renpy.file("firstrun") as f:\n                assert f.read() == b"1"\n                assert f.name == marker\n                with open(f.name, "ab") as out:\n                    pass\n            first_boot_probe = True\n    return\n'
  const classicPath=await uploadConversionZip('conversion-classic.zip',{
    'Classic/scripts.rpa':fixtureRpa({'options.rpy':options(classicTitle),'script.rpy':script,'splash.rpy':archiveCheck+firstRunProbe,'styles.rpy':aliasScript,'images/proof.txt':'classic override'}),
  })
  const conversion={kind:'ddlc',baseArchive:originalPath,strategy:'auto'}
  const classic=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:classicPath},conversion}),classicTitle)
  assert.equal(classic.engine,'7.8.7')
  assert.equal(classic.source.conversion.strategy,'overlay')
  assert.notEqual(classic.id,original.id)
  const legacy=await open(classic,true)
  for(let i=0;i<60 && !(await execute(legacy,'result = first_boot_probe'));i++) await sleep(500)
  assert.equal(await execute(legacy,'result = first_boot_probe'),true,'Fresh conversion must complete its first-run file path before restarting')
  assert.equal(await execute(legacy,'with open(marker, "wb") as f: f.write(b"retained")\nresult = True'),true)
  assert.equal(await execute(legacy,'result = renpy.file("images/proof.txt").read().decode("ascii")'),'classic override')
  assert.equal(await execute(legacy,'result = renpy.file("fonts/base.txt").read().decode("ascii")'),'base font')
  assert.equal(await execute(legacy,'renpy.take_screenshot()\nrenpy.save("conversion-proof")\nresult = renpy.can_load("conversion-proof")'),true)
  assert.equal(await legacy.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
  // Reassigning a style after init must not turn a later restore into a
  // self-parent cycle. Use the same language rebuild as native _after_load.
  assert.equal(await execute(legacy,"style.window = style.compat_window\nrenpy.change_language(renpy.game.preferences.language, force=True)\nresult = renpy.style.styles[(\"window\",)] is not renpy.style.styles[(\"compat_window\",)]"),true)
  assert.equal(await execute(legacy,'result = renpy.style.styles[("window",)].__getstate__()["parent"] == ("default",)'),true)
  await legacy.context().close()
  // A legacy mod with loose replacement scripts still needs DDLC's separate
  // Python helper before Ren'Py finishes loading the scripts.
  const looseTitle='OmniPlay Legacy Loose Conversion'
  const loosePath=await uploadConversionZip('conversion-loose.zip',{
    'Loose/game/options.rpy':options(looseTitle),
    'Loose/game/script.rpy':script.replace('    "Conversion fixture."','    show compat_blur\n    show compat_loop\n    show screen legacy_completion_probe\n    "Conversion fixture [legacy_probe]."'),
    'Loose/game/01_text_completion.rpy':"init python:\n    def text_completion_probe():\n        renpy.store.text_completion_count += 1\n    class LegacyCompletionText(renpy.text.text.Text):\n        def render(self, width, height, st, at):\n            if self.slow:\n                if st >= 0.1:\n                    self.call_slow_done(st)\n                    self.call_slow_done(st)\n                else:\n                    renpy.redraw(self, 0.05)\n            return super(LegacyCompletionText, self).render(width, height, st, at)\ndefault text_completion_count = 0\nscreen legacy_completion_probe():\n    add LegacyCompletionText(\"Animated text probe\", slow=True, slow_done=text_completion_probe, slow_cps=1)\n",
    'Loose/game/splash.rpy':archiveCheck+"init -98 python:\n    import encoded_utf8_probe\n    import encoded_latin1_probe\n    import discord_rpc\n    import sys\n    assert encoded_utf8_probe.value == u\"Gr\\u00fc\\u00dfe\"\n    assert encoded_latin1_probe.value == u\"caf\\u00e9\"\n    assert discord_rpc.initialize(\"fixture\") is None\n    assert discord_rpc.update_presence(state=\"fixture\") is None\n    assert discord_rpc.run_callbacks() is None\n    assert discord_rpc.shutdown() is None\n    assert \"discord_rpc.connection.ipc\" not in sys.modules\n    assert \"fcntl\" not in sys.modules\n",
    'Loose/game/python-packages/encoded_utf8_probe.py':"# coding: utf-8\nvalue = u\"Grüße\"\n",
    'Loose/game/python-packages/encoded_latin1_probe.py':Buffer.from("#!/usr/bin/env python\n# -*- coding: latin-1 -*-\nvalue = u\"café\"\n",'latin1'),
    'Loose/game/python-packages/discord_rpc/__init__.py':'from .connection import ipc\n',
    'Loose/game/python-packages/discord_rpc/connection/__init__.py':'',
    'Loose/game/python-packages/discord_rpc/connection/ipc.py':'import fcntl\nraise AssertionError("Desktop IPC should not run in a browser")\n',
    'Loose/game/01blur.rpy':"python early:\n    from renpy.display.accelerator import transform_render\n    class TestFormatter(renpy.substitutions.Formatter):\n        def get_field(self, name, args, scope):\n            if name == \"legacy_probe\":\n                return 42, name\n            return super(TestFormatter, self).get_field(name, args, scope)\n    renpy.substitutions.formatter = TestFormatter()\ninit python:\n    def compat_render(self, width, height, st, at):\n        return transform_render(self, width, height, st, at)\n    renpy.display.transform.Transform.render = compat_render\nimage compat_blur = Transform(Solid(\"#ff0000\", xysize=(64, 64)), blur=3)\n"+"\ninit python:\n    renpy.register_shader(\"shader.gaussian\", variables=\"uniform sampler2D tex0;\\nattribute vec2 a_tex_coord;\\nvarying vec2 v_tex_coord;\\nuniform float u_fixture_radius;\", vertex_200=\"v_tex_coord = a_tex_coord;\", fragment_200=\"\"\"\n        vec4 total = vec4(0.0);\n        float samples = 0.0;\n        for (float offset = -u_fixture_radius; offset <= u_fixture_radius; offset++) {\n            total += texture2D(tex0, v_tex_coord + vec2(offset * 0.001, 0.0));\n            samples += 1.0;\n        }\n        gl_FragColor = total / samples;\n    \"\"\")\nimage compat_loop = Transform(Solid(\"#00ff00\", xysize=(64, 64)), mesh=True, shader=\"shader.gaussian\", u_fixture_radius=3.0)\n",
    'Loose/game/definitions.rpy':'python early:\n    import singleton\n    instance = singleton.SingleInstance()\n    assert not instance.initialized\n'+"\ninit -100 python in mas_utils:\n    import ctypes\n    class TinyPacked(ctypes.BigEndianStructure):\n        _pack_ = 1\n        _fields_ = [(\"sign\", ctypes.c_ubyte, 1), (\"bits\", ctypes.c_ubyte, 3)]\n    class NestedPacked(ctypes.BigEndianStructure):\n        _pack_ = 1\n        _fields_ = [(\"child\", TinyPacked)]\n    original = TinyPacked()\n    assert original.sign == 0 and original.bits == 0\n    original.sign = 1\n    original.bits = 9\n    assert original.bits == 1\n    nested = NestedPacked()\n    nested.child = original\n    original.bits = 2\n    assert nested.child.sign == 1 and nested.child.bits == 1\n",
  })
  const loose=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:loosePath},conversion}),looseTitle)
  assert.equal(loose.engine,'7.8.7')
  assert.equal(loose.source.conversion.strategy,'assets')
  const loosePage=await open(loose,true)
  for(let i=0;i<60 && !(await execute(loosePage,'result = text_completion_count'));i++) await sleep(500)
  assert.equal(await execute(loosePage,'result = text_completion_count'),1,'Legacy custom text must finish and dispatch its callback once')
  await sleep(500)
  assert.equal(await execute(loosePage,'result = text_completion_count'),1,'Rendering again must not repeat the completion callback')
  assert.equal(await execute(loosePage,'result = not instance.initialized'),true)
  assert.equal(await execute(loosePage,'result = store.mas_utils.nested.child.bits == 1'),true)
  assert.equal(await execute(loosePage,'result = any("omniplay_sample_" in body for priority, body in renpy.gl2.gl2shadercache.shader_part["shader.gaussian"].fragment_parts)'),true)
  assert.equal(await execute(loosePage,'result = renpy.substitutions.substitute("[legacy_probe]", force=True)[0]'), '42')
  assert.equal(await execute(loosePage,'result = "scripts" not in config.archives and all(n in config.archives for n in ("audio", "images", "fonts"))'),true)
  await loosePage.context().close()
  const masTitle='OmniPlay Four Archive Conversion'
  const masPath=await uploadConversionZip('conversion-four-archives.zip',{
    'MAS/game/options.rpy':options(masTitle).replace('define config.save_directory = "OmniPlay-Conversion-Shared"\n',''),
    'MAS/game/0config.rpy':'init -1200 python:\n    renpy.config.save_directory = "Monika After Story"\n',
    'MAS/game/screens.rpy':'init offset = -1\ninit python:\n    assert gui.text_color == "#ffffff"\nstyle default:\n    color gui.text_color\n',
    'MAS/game/script.rpy':script.replace('label start:\n','label start:\n    $ assert_gui_ready = gui.text_color == "#ffffff"\n'),
    'MAS/game/splash.rpy':archiveCheck.replace('("audio", "images", "fonts")','("audio", "images", "fonts", "scripts")'),
    ...Object.fromEntries(['0imports','definitions','script-ch30','zz_dockingstation'].map(n=>['MAS/game/'+n+'.rpy','init:\n    pass\n'])),
  })
  const mas=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:masPath},conversion}),masTitle)
  assert.equal(mas.source.conversion.strategy,'assets')
  assert.equal(mas.saveDir,'Monika After Story')
  const masPage=await open(mas,true)
  assert.equal(await execute(masPage,'result = all(n in config.archives for n in ("audio", "images", "fonts", "scripts"))'),true)
  assert.equal(await execute(masPage,'result = renpy.loadable("gui.rpy")'),true,'Inherited GUI script must be present in the browser')
  // The bridge is available while Ren'Py is still loading scripts. Storage
  // readiness and loadable() do not imply that init code has finished.
  // Require the real story label to run; an exception screen cannot pass.
  let started=false
  for(let i=0;i<60;i++) {
    started=await execute(masPage,'result = getattr(renpy.store, "assert_gui_ready", False)')
    if(started) break
    await sleep(500)
  }
  if(!started) {
    console.error('MAS GUI init diagnostics:',await execute(masPage,'result = [renpy.game.context().init_phase, renpy.game.exception_info, [(p, n.filename, n.linenumber) for p, n in renpy.game.script.initcode if hasattr(n, "filename") and ("gui.rpy" in n.filename or "screens.rpy" in n.filename)], hasattr(renpy.store.gui, "text_color")]'))
    console.error(await masPage.evaluate(()=>['/traceback.txt','/game/traceback.txt','/log.txt','/game/log.txt','/errors.txt'].map(p=>{try{return p+'\\n'+FS.readFile(p,{encoding:'utf8'}).slice(-6000)}catch{return ''}}).filter(Boolean).join('\\n')))
  }
  assert.equal(started,true,'MAS fixture must enter the story after GUI initialization')
  assert.equal(await execute(masPage,'result = gui.text_color == "#ffffff"'),true)
  await masPage.context().close()
  const effectsTitle='OmniPlay Inherited Effects Conversion'
  const effectsPath=await uploadConversionZip('conversion-effects.zip',{
    'Effects/game/options.rpy':options(effectsTitle),
    'Effects/game/script.rpy':script.replace('    "Conversion fixture."','    call ch00'),
    'Effects/game/script-ch00.rpy':'label ch00:\n    scene expression Solid("#663399")\n    with dissolve_scene_full\n    pause 0.1\n    show screen tear(20, 0.1, 0.1, 0, 40)\n    pause 0.1\n    hide screen tear\n    $ gtext = glitchtext(12)\n    $ effects_ready = ParticleBurst() is not None and len(gtext) == 12\n    "Effects fixture [gtext]."\n    return\n',
  })
  const effects=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:effectsPath},conversion}),effectsTitle)
  const effectsPage=await open(effects,true)
  let effectsReady=false
  for(let i=0;i<60;i++) {
    effectsReady=await execute(effectsPage,'result = getattr(renpy.store, "effects_ready", False)')
    if(effectsReady) break
    await sleep(500)
  }
  if(!effectsReady) console.error('Effects fixture logs:',await effectsPage.evaluate(()=>['/traceback.txt','/game/traceback.txt','/log.txt','/game/log.txt','/errors.txt'].map(p=>{try{return p+'\n'+FS.readFile(p,{encoding:'utf8'}).slice(-6000)}catch{return ''}}).filter(Boolean).join('\n')))
  assert.equal(effectsReady,true,'Inherited effects must capture and render a surface and generate glitch text in the story')
  assert.equal(await effectsPage.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
  await effectsPage.context().close()
  const modernPath=await uploadConversionZip('conversion-modern.zip',{
    'Modern/game/options.rpy':options(modernTitle)+'define config.save = False\n',
    'Modern/game/script.rpy':script.replace('label start:\n','label start:\n    $ modern_story_ready = core_probe_ready and web_splash_ready and modern_singleton_ready and not config.save\n'),
    'Modern/game/definitions/definitions.rpy':'python early:\n    import singleton\n    instance = singleton.SingleInstance()\n    modern_singleton_ready = not instance.initialized\n    assert modern_singleton_ready\n',
    'Modern/game/definitions/py/core_ren.py':"\"\"\"renpy\ninit -98 python:\n\"\"\"\nimport subprocess\n\ndef get_process_list():\n    return set(subprocess.run(\"ps -eo comm=\", check=False, shell=True, capture_output=True, text=True).stdout.splitlines())\n\ndef get_user_account_name(command=\"id -un\"):\n    if get_process_list():\n        raise AssertionError(\"Browser must not expose host processes\")\n    return subprocess.run(command, check=False, shell=True, capture_output=True, text=True).stdout.strip() or None\n\ndef other():\n    return subprocess.run(\"id -un\", shell=True, capture_output=True, text=True).stdout\n\nassert get_user_account_name() is None\nassert get_user_account_name(\"whoami\") is None\ntry:\n    other()\nexcept OSError:\n    pass\nelse:\n    raise AssertionError(\"Unexpected identity query outside supported helper\")\ncore_probe_ready = True\n",
    'Modern/game/splash.rpy':archiveCheck+"init -99 python:\n    import subprocess\n    result = subprocess.run([\"ps\", \"-A\", \"-o\", \"command\"], capture_output=True, text=True)\n    assert result.returncode == 0 and result.stdout.splitlines() == [\"COMMAND\"]\n    assert subprocess.check_output(\"ps -A --format cmd\", shell=True) == b\"CMD\\n\"\n    try:\n        subprocess.run([\"omniplay-nonexistent-program\"], capture_output=True)\n    except OSError:\n        pass\n    else:\n        raise AssertionError(\"Unexpected subprocess success\")\n",
    'Modern/game/definitions/splash.rpy': 'default web_splash_ready = False\nlabel splashscreen:\n    if renpy.mobile:\n        if not renpy.android:\n            $ raise NotImplementedError("DDLC mods are not supported on iOS devices. Please use an Android device or PC to play this mod.")\n        $ raise AssertionError("Native Android asset setup must not run on web")\n    if renpy.mobile:\n        $ web_splash_ready = renpy.emscripten and not renpy.android\n    return\n',
    'Modern/renpy/vc_version.py':"version = '8.5.3'\n",
    'Modern/lib/py3-windows-x86_64/python3.dll':'version marker',
  })
  const modern=await waitConversion(await api('/api/imports','POST',{source:{kind:'archive',path:modernPath},conversion}),modernTitle)
  assert.equal(modern.engine,'8.5.3')
  assert.equal(modern.source.conversion.strategy,'assets')
  // Test startup and the menu in the same live session. Closing the first
  // context during a persistent checkpoint can correctly block a fresh boot.
  const noSave=await browser.newPage({viewport:{width:1280,height:800}})
  await noSave.addInitScript(()=>{ window.__saveProbe=[]; window.addEventListener('message',e=>{ if(e.data?.type==='renplay:info'||e.data?.type==='renplay:ready'||e.data?.type==='renplay:error') window.__saveProbe.push({type:e.data.type,saveEnabled:e.data.saveEnabled,message:e.data.message}) }) })
  noSave.on('response',async r=>{ if(r.status()>=400 && r.url().includes('/api/saves/'+modern.id+'/boot')) console.error('Modern boot rejected:',r.status(),await r.text().catch(()=>'')) })
  await noSave.goto(base+'/play/'+modern.id)
  await noSave.getByRole('button',{name:'Menu',exact:true}).waitFor({timeout:120000}).catch(async error=>{console.error('Modern player startup:',await noSave.evaluate(()=>window.__saveProbe),(await noSave.locator('body').innerText()).slice(0,2000));throw error})
  const current=noSave.frames().find(f=>f.url().includes('/g/'+modern.id+'/'))
  assert.ok(current,'The modern game iframe must be present')
  assert.equal(await execute(current,'import sys\nresult = sys.version_info[0]'),3)
  let modernStarted=false
  for(let i=0;i<60;i++) {
    modernStarted=await execute(current,'result = getattr(renpy.store, "modern_story_ready", False)')
    if(modernStarted) break
    await sleep(500)
  }
  if(!modernStarted) {
    console.error('Modern init state:',await execute(current,'result = [getattr(renpy.store, "core_probe_ready", False), bool(config.save), renpy.game.exception_info, [(p, n.filename, n.linenumber) for p, n in renpy.game.script.initcode if hasattr(n, "filename") and ("core" in n.filename or "options" in n.filename or "splash" in n.filename)]]'))
    console.error(await current.evaluate(()=>['/traceback.txt','/game/traceback.txt','/log.txt','/game/log.txt','/errors.txt'].map(p=>{try{return p+'\n'+FS.readFile(p,{encoding:'utf8'}).slice(-6000)}catch{return ''}}).filter(Boolean).join('\n')))
  }
  assert.equal(modernStarted,true,'Modern singleton import, platform and process detection fixture must reach its story with saves disabled')
  assert.equal(await execute(current,'result = renpy.file("images/proof.txt").read().decode("ascii")'),'original image')
  assert.equal(await execute(current,'result = renpy.can_load("conversion-proof")'),false)
  await noSave.getByRole('button',{name:'Menu',exact:true}).click()
  try {
    await noSave.getByText('This game disables save slots.',{exact:true}).waitFor({timeout:20000})
  } catch(error) {
    console.error('Save capability messages:',await noSave.evaluate(()=>window.__saveProbe))
    const frame=noSave.frames().find(f=>f.url().includes('/g/'+modern.id+'/'))
    if(frame) console.error('Actual game save flag:',await execute(frame,'result = bool(config.save)').catch(e=>String(e)))
    console.error('Player UI:',(await noSave.locator('body').innerText()).slice(0,2000))
    throw error
  }
  assert.equal(await noSave.getByRole('button',{name:'Save now',exact:true}).count(),0)
  await noSave.getByRole('button',{name:'Sync and exit',exact:true}).waitFor()
  assert.equal(await current.evaluate(()=>window.__renplayRuntime.flush(10000)),true,'Persistent checkpoint must be committed before closing the test session')
  await noSave.context().close()
  await verifyScreenLayout(modern)
  const rebuilt=await waitConversion(await api('/api/games/'+classic.id+'/reinstall','POST',{}),classicTitle)
  assert.equal(rebuilt.id,classic.id)
  const reopened=await open(rebuilt,true)
  assert.equal(await execute(reopened,'import os\nresult = open(os.path.join(config.gamedir, "firstrun"), "rb").read() == b"retained"'),true)
  assert.equal(await execute(reopened,'result = renpy.can_load("conversion-proof")'),true)
  await reopened.context().close()
  assert.equal((await api('/api/games/'+original.id)).game.playUrl,original.playUrl)
  assert.equal((await api('/api/games/'+modern.id)).game.playUrl,modern.playUrl)
  const deletion=await fetch(base+'/api/archives?path='+encodeURIComponent(originalPath),{method:'DELETE'})
  assert.equal(deletion.status,409)
  console.log('DDLC-style classic and modern conversion install, archive precedence, browser execution, save isolation and reinstall verified.')
}
async function verifyPlayTime(game) {
  const url=base+'/game/'+game.id
  const desktop=await browser.newPage({viewport:{width:1280,height:800}})
  const errors=[]
  desktop.on('pageerror',e=>errors.push(e.message))
  await desktop.goto(url)
  await desktop.getByText('0 s',{exact:true}).waitFor()
  await desktop.getByRole('button',{name:'Edit play time'}).click()
  const dialog=desktop.getByRole('dialog',{name:'Edit play time'})
  await dialog.getByLabel('Hours').fill('12')
  await dialog.getByRole('button',{name:'Cancel'}).click()
  await desktop.getByText('0 s',{exact:true}).waitFor()
  await desktop.getByRole('button',{name:'Edit play time'}).click()
  await dialog.getByLabel('Hours').fill('12')
  await dialog.getByLabel('Minutes').fill('34')
  await dialog.getByLabel('Seconds').fill('5')
  await dialog.getByRole('button',{name:'Save',exact:true}).click()
  await desktop.getByText('12 h 34 min 5 s',{exact:true}).waitFor()
  await desktop.reload()
  await desktop.getByText('12 h 34 min 5 s',{exact:true}).waitFor()
  assert.deepEqual(errors,[])
  await desktop.context().close()
  const phone=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true})
  phone.on('pageerror',e=>errors.push(e.message))
  await phone.goto(url)
  await phone.getByText('12 h 34 min 5 s',{exact:true}).waitFor()
  await phone.getByRole('button',{name:'Edit play time'}).click()
  const mobileDialog=phone.getByRole('dialog',{name:'Edit play time'})
  assert.equal(await mobileDialog.getByLabel('Hours').inputValue(),'12')
  assert.equal(await mobileDialog.getByLabel('Minutes').inputValue(),'34')
  assert.equal(await mobileDialog.getByLabel('Seconds').inputValue(),'5')
  await mobileDialog.getByRole('button',{name:'Cancel'}).click()
  assert.deepEqual(errors,[])
  await phone.context().close()
  console.log('Game Page play time correction, cancel, reload and mobile display verified.')
}
try {
  for(const volume of volumes) docker('volume','create',volume)
  docker('run','--rm','--user','0:0',...mounts,'--entrypoint','sh',image,'-c','chown 1000:1000 /data /games')
  docker('run','-d','--name',name,'--read-only','--tmpfs','/tmp:rw,mode=1777','-p','127.0.0.1::8080',...mounts,'-e','RENPLAY_AUTH=off','-e','RENPLAY_CATALOG_URLS=http://127.0.0.1:9/catalog','-e','RENPLAY_ENGINES_URL='+(runtimeSwitch?'https://engines.renplay.org/index.json':'http://127.0.0.1:9/engines'),'-e','RENPLAY_KEEP_DOWNLOADS=true',image)
  base='http://127.0.0.1:'+docker('port',name,'8080/tcp').split(':').pop()
  let online=false
  for(let i=0;i<90;i++){try{online=(await fetch(base+'/api/games')).ok;if(online)break}catch{}await sleep(1000)}
  assert.ok(online,'Container failed to start')
  browser=await chromium.launch({headless:true,args:['--autoplay-policy=no-user-gesture-required','--enable-unsafe-swiftshader']})
  if(runtimeSwitch) {
    const original=await fixture(7,true)
    await verifyPlayTime(original)
    await verifyGameFiles(original)
    await verifyLiveFiles(original)
    const expectedPlayTime=(await api('/api/games/'+original.id)).game.playTime
    const reinstall=async (engine) => {
      const job=await api('/api/games/'+original.id+'/reinstall','POST',{engine,reapplyMods:false})
      for(let i=0;i<240;i++) {
        const entry=(await api('/api/jobs')).jobs.find(j=>j.id===job.jobId)
        if(entry && ['failed','error','cancelled'].includes(entry.status)) throw Error(JSON.stringify(entry))
        const game=(await api('/api/games/'+original.id)).game
        if(game.status==='installed' && game.engine===engine && game.playUrl && (!entry || ['done','completed','success'].includes(entry.status))) {
          assert.equal(game.playTime,expectedPlayTime,'Runtime reinstall must preserve the corrected total and live test play time')
          return game
        }
        await sleep(1000)
      }
      throw Error('Runtime reinstall did not complete: '+engine)
    }
    const legacy=await open(original,true,true)
    await changeProject(legacy,127)
    assert.equal(await execute(legacy,'renpy.take_screenshot()\nrenpy.save("legacy-proof")\nresult = renpy.can_load("legacy-proof")'),true)
    assert.equal(await legacy.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    await legacy.context().close()
    const legacyAgain=await open(original,true,true)
    await verifyChangedProject(legacyAgain,127)
    assert.equal(await execute(legacyAgain,'result = renpy.can_load("legacy-proof")'),true)
    await legacyAgain.context().close()
    const modernGame=await reinstall('8.5.3')
    const modern=await open(modernGame,true,true)
    await changeProject(modern,255)
    assert.equal(await execute(modern,'result = renpy.can_load("legacy-proof")'),false)
    assert.equal(await execute(modern,'renpy.take_screenshot()\nrenpy.save("modern-proof")\nresult = renpy.can_load("modern-proof")'),true)
    assert.equal(await modern.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    await modern.context().close()
    const modernAgain=await open(modernGame,true,true)
    await verifyChangedProject(modernAgain,255)
    assert.equal(await execute(modernAgain,'result = renpy.can_load("modern-proof")'),true)
    await modernAgain.context().close()
    const returned=await open(await reinstall('7.8.7'),true,true)
    await verifyChangedProject(returned,127)
    assert.equal(await execute(returned,'result = renpy.can_load("legacy-proof") and not renpy.can_load("modern-proof")'),true)
    assert.equal(await returned.evaluate(()=>window.__renplayRuntime.loadSlot('legacy-proof')),true)
    await returned.context().close()
    console.log('Native Ren’Py 7 to 8 to 7 save profile round-trip verified.')
    await verifyConversions()
  } else {
  const seven=await fixture(7)
  await api('/api/games/'+seven.id+'/play-time','PUT',{seconds:7200,expectedSeconds:0})
  const first=await open(seven)
  assert.equal(await execute(first,'renpy.take_screenshot()\nrenpy.save("legacy-proof", extra_info="Legacy save test")\nresult = renpy.can_load("legacy-proof")'),true)
  assert.equal(await first.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
  await first.context().close()
  const second=await open(seven)
  assert.equal(await execute(second,'result = renpy.can_load("legacy-proof")'),true)
  await second.context().close()
  {
    const job=await api('/api/imports','POST',{source:{kind:'archive',path:seven.source.archive},separate:true})
    let copy
    for(let i=0;i<180;i++){
      const entry=(await api('/api/jobs')).jobs.find(j=>j.id===job.jobId)
      if(entry && ['failed','error','cancelled'].includes(entry.status)) throw Error(JSON.stringify(entry))
      copy=(await api('/api/games')).games.find(g=>g.id!==seven.id && g.status==='installed' && g.engine==='7.8.7' && g.playUrl)
      if(copy) break
      await sleep(1000)
    }
    assert.ok(copy,'Separate installation did not complete')
    assert.equal(copy.playTime,0,'An independent installation must start with zero play time')
    const third=await open(copy)
    assert.equal(await execute(third,'result = renpy.can_load("legacy-proof")'),false)
    assert.equal(await execute(third,'renpy.take_screenshot()\nrenpy.save("copy-proof")\nresult = renpy.can_load("copy-proof")'),true)
    assert.equal(await third.evaluate(()=>window.__renplayRuntime.flush(10000)),true)
    await third.context().close()
    const original=await open(seven)
    assert.equal(await execute(original,'result = renpy.can_load("legacy-proof") and not renpy.can_load("copy-proof")'),true)
    await original.context().close()
    console.log('Separate installations have isolated native saves across browser contexts.')
  }
  await verifyScreenLayout(seven)
  const six=await fixture(6)
  const old=await open(six)
  await old.context().close()
  console.log('Ren’Py 6/7 import, native Python 2 and cross-browser save restoration verified.')
  }
} catch(error) {
  try{console.error(docker('logs','--tail','100',name))}catch{}
  throw error
} finally {
  await browser?.close()
  try{docker('rm','-f',name)}catch{}
  for(const volume of volumes)try{docker('volume','rm',volume)}catch{}
}
