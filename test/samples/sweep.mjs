// Loads every sample for a few seconds and reports the ones that throw, log an error, raise a
// GPU error or never render a frame.
//
//   npm run test:samples                       all samples
//   SAMPLE_FILTER=water npm run test:samples   the samples whose path contains "water"
//   SAMPLE_SHOTS=<dir> npm run test:samples    also save a picture of each sample there, and shots.json with
//                                              its mean brightness, deviation and share of black and white pixels
//
// SAMPLE_SECONDS (7) is how long each one runs, SAMPLE_OUT a JSON file for the results,
// SAMPLE_PORT (4100) the port of the dev server, SAMPLE_ROOT the checkout to sweep (this one).
//
// Samples load their models and textures from the dev server's `public` folder, which is not
// part of the repository. Files missing there are fetched from SAMPLE_ASSETS
// (https://cdn.orillusion.com/). A sample whose only trouble is an asset the server does not
// have is listed but does not fail the sweep, and neither do the samples in known.json, which
// names what is wrong with each.
import { app, BrowserWindow, session } from 'electron/main'
import { startVite, stopVite } from '../viteProcess.mjs'
import { readdirSync, readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'fs'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
const __dirname = fileURLToPath(new URL('.', import.meta.url))

app.commandLine.appendSwitch('log-level', 'silent')
const ROOT = resolve(process.env.SAMPLE_ROOT || join(__dirname, '../..'))
const PORT = process.env.SAMPLE_PORT || '4100'
const HOST = `http://localhost:${PORT}`
const SECONDS = +(process.env.SAMPLE_SECONDS || 7)
const FILTER = process.env.SAMPLE_FILTER || ''
const SHOTS = process.env.SAMPLE_SHOTS ? resolve(process.env.SAMPLE_SHOTS) : ''
const shots = {}
const PAGE = 'test/samples/sample.html'
const ASSETS = process.env.SAMPLE_ASSETS || 'https://cdn.orillusion.com/'
// what the dev server answers itself
const KNOWN = JSON.parse(readFileSync(join(__dirname, 'known.json'), 'utf8'))
// samples that draw nothing on purpose: they pass when they run without an error
const NO_CANVAS = JSON.parse(readFileSync(join(__dirname, 'no-canvas.json'), 'utf8'))
const SERVED = /^\/(src|samples|node_modules|test|packages|@|__)/

function samples() {
    const list = []
    for (const dir of readdirSync(join(ROOT, 'samples'), { withFileTypes: true })) {
        if (!dir.isDirectory()) continue
        for (const file of readdirSync(join(ROOT, 'samples', dir.name))) {
            if (/^Sample_.*\.ts$/.test(file)) list.push(`./${dir.name}/${file}`)
        }
    }
    return list.sort().filter(p => p.toLowerCase().includes(FILTER.toLowerCase()))
}

function createWindow() {
    return new BrowserWindow({ width: 640, height: 400, webPreferences: { backgroundThrottling: false } })
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const within = (promise, ms, otherwise) => Promise.race([promise, sleep(ms).then(() => otherwise)])

async function sweep() {
    const results = {}
    const verdicts = {}
    const list = samples()
    session.defaultSession.webRequest.onBeforeRequest({ urls: [HOST + '/*'] }, (details, callback) => {
        const path = decodeURIComponent(new URL(details.url).pathname)
        if (path === '/' || SERVED.test(path) || existsSync(join(ROOT, 'public', path)) || existsSync(join(ROOT, path))) callback({})
        else callback({ redirectURL: ASSETS + path.slice(1) })
    })
    // an asset the server does not have is reported apart from what the engine does with it
    let missing = []
    session.defaultSession.webRequest.onCompleted({ urls: [ASSETS + '*'] }, details => {
        if (details.statusCode >= 400 && missing.length < 4) missing.push(`asset ${details.statusCode}: ${details.url.slice(ASSETS.length)}`)
    })
    if (SHOTS) mkdirSync(SHOTS, { recursive: true })
    let win = createWindow()
    for (let i = 0; i < list.length; i++) {
        const target = list[i]
        let gone = null
        const onGone = (_e, details) => { gone = details.reason }
        win.webContents.on('render-process-gone', onGone)
        const from = Date.now()
        missing = []
        const loaded = await within(win.loadURL(`${HOST}/${PAGE}?target=${encodeURIComponent(target)}`).then(() => true, e => String(e)), 30000, 'load timed out')
        let state = null
        if (loaded === true) {
            await sleep(SECONDS * 1000)
            const read = `(async () => { const a = __frames, s = window.__submits; await new Promise(r => setTimeout(r, 1000)); return { frames: __frames, last: __frames - a, submits: window.__submits, lastSubmits: s === undefined ? null : window.__submits - s, errors: __errors, canvas: !!document.querySelector('canvas') } })()`
            state = gone ? null : await within(win.webContents.executeJavaScript(read).catch(e => null), 15000, null)
        }
        // SAMPLE_SHOTS=<dir>: keep a picture of each sample and say how much there is to see in it
        if (SHOTS && state && !gone) {
            const image = await within(win.webContents.capturePage().catch(() => null), 10000, null)
            if (image && !image.isEmpty()) {
                const name = target.slice(2).replace(/\.ts$/, '').replace(/\//g, '__')
                writeFileSync(join(SHOTS, name + '.jpg'), image.resize({ width: 480 }).toJPEG(80))
                const small = image.resize({ width: 64 }), px = small.toBitmap(), n = px.length / 4
                let sum = 0, sq = 0, dark = 0, bright = 0
                for (let k = 0; k < px.length; k += 4) {
                    const l = (0.114 * px[k] + 0.587 * px[k + 1] + 0.299 * px[k + 2]) / 255     // BGRA
                    sum += l; sq += l * l
                    if (l < 0.02) dark++
                    if (l > 0.98) bright++
                }
                const mean = sum / n
                shots[target] = { mean: +mean.toFixed(3), deviation: +Math.sqrt(Math.max(0, sq / n - mean * mean)).toFixed(3), dark: +(dark / n).toFixed(2), bright: +(bright / n).toFixed(2) }
                writeFileSync(join(SHOTS, 'shots.json'), JSON.stringify(shots, null, 1))
            }
        }
        const errors = missing.concat(state ? state.errors : [])
        if (loaded !== true) errors.push(`page: ${loaded}`)
        if (gone) errors.push(`renderer gone: ${gone}`)
        else if (loaded === true && !state) errors.push('page does not answer')
        else if (state && !NO_CANVAS[target]) {
            if (!state.canvas) errors.push('no canvas')
            if (state.last === 0) errors.push(`no frame in the last second (${state.frames} before)`)
            // animation frames go on when the engine has stopped (a lost device, a stalled loop)
            else if (state.lastSubmits === 0) errors.push(`no GPU work in the last second (${state.submits} submits before)`)
        }
        results[target] = errors
        const assetOnly = errors.length > 0 && missing.length > 0 && errors.every(e => e.startsWith('asset ') || /status 404|could not be decoded|cannot be decoded|no supported source|no frame in the last second|is not valid JSON|invalid GLB/.test(e))
        const verdict = !errors.length ? 'ok' : KNOWN[target] ? 'known' : assetOnly ? 'asset' : 'FAIL'
        verdicts[target] = verdict
        console.log(`${verdict === 'ok' ? '\x1b[32mok   ' : verdict === 'FAIL' ? '\x1b[31mFAIL ' : '\x1b[33m' + verdict.padEnd(5)}\x1b[0m ${i + 1}/${list.length} ${target} (${((Date.now() - from) / 1000).toFixed(0)} s)${errors.length ? '\n     ' + errors.join('\n     ') : ''}`)
        if (process.env.SAMPLE_OUT) writeFileSync(process.env.SAMPLE_OUT, JSON.stringify(results, null, 1))
        win.webContents.off('render-process-gone', onGone)
        if (gone || !state) {
            // a crashed or blocked page is not reused
            win.destroy()
            win = createWindow()
        }
    }
    const count = v => Object.values(verdicts).filter(x => x === v).length
    const failed = Object.keys(verdicts).filter(k => verdicts[k] === 'FAIL')
    console.log(`\n${count('ok')} of ${list.length} samples ran clean, ${count('asset')} miss an asset, ${count('known')} have a known problem, ${failed.length} failed`)
    for (const k of failed) console.log(`  ${k}`)
    close(failed.length ? 1 : 0)
}

let vite
app.whenReady().then(() => {
    // a checkout without the page (an older revision swept for comparison) borrows this one
    if (!existsSync(join(ROOT, PAGE))) {
        mkdirSync(join(ROOT, 'test/samples'), { recursive: true })
        copyFileSync(join(__dirname, 'sample.html'), join(ROOT, PAGE))
    }
    vite = startVite(PORT, ROOT)
    let started = false
    vite.stdout.on('data', data => {
        if (!started && data.toString().match(/vite.*.ready/i)) {
            started = true
            sweep()
        }
    })
    vite.stderr.on('data', data => {
        const log = data.toString().split('\n').filter(l => l.trim() && !/^npm warn/i.test(l)).join('\n')
        if (log) console.error(log)
    })
    vite.unref()
})
app.on('window-all-closed', () => { /* the sweep replaces windows; it ends through close() */ })

function close(code) {
    stopVite(vite)
    process.exit(code)
}
