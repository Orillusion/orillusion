// Frame times of the benchmark samples, for a baseline to compare a change against.
//
//   npm run bench                    every case below
//   BENCH_FILTER=GPUCull npm run bench
//   BENCH_OUT=<file.json> npm run bench
//   BENCH_SHOTS=<directory> npm run bench     a picture of each case, after it was timed
//   BENCH_CASE='name|./benchmark/Sample_X.ts|query' npm run bench     one more case
//
// Each case is a sample (with its query string) in a 1280 x 720 window. After BENCH_WARMUP
// seconds (6) the page's animation frames are timed for BENCH_SECONDS (6); the frame rate
// limit is off, so a scene lighter than the display's refresh still shows its own time.
// Numbers are for one machine: compare runs on the same one, in the same state.
import { app, BrowserWindow, session } from 'electron/main'
import { spawn } from 'child_process'
import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
const __dirname = fileURLToPath(new URL('.', import.meta.url))

app.commandLine.appendSwitch('log-level', 'silent')
app.commandLine.appendSwitch('disable-frame-rate-limit')
app.commandLine.appendSwitch('disable-gpu-vsync')
const ROOT = resolve(join(__dirname, '../..'))
const PORT = process.env.BENCH_PORT || '4102'
const HOST = `http://localhost:${PORT}`
const WARMUP = +(process.env.BENCH_WARMUP || 6)
const SECONDS = +(process.env.BENCH_SECONDS || 6)
// Seconds a sample is given to say it is ready (BENCH_READY=600 for a model that takes long to build).
const READY = +(process.env.BENCH_READY || 240)
const FILTER = (process.env.BENCH_FILTER || '').toLowerCase()
const ASSETS = process.env.SAMPLE_ASSETS || 'https://cdn.orillusion.com/'
const SERVED = /^\/(src|samples|node_modules|test|packages|@|__)/

const CASES = [
    ['20 000 meshes, CPU culling', './benchmark/Sample_GPUCull.ts', 'gpuCull=0'],
    ['20 000 meshes, GPU culling', './benchmark/Sample_GPUCull.ts', 'gpuCull=1'],
    ['20 000 meshes, GPU culling, draws recorded every frame', './benchmark/Sample_GPUCull.ts', 'gpuCull=1&bundles=0'],
    ['20 000 meshes behind walls, CPU culling', './benchmark/Sample_GPUCull.ts', 'gpuCull=0&walls=1'],
    ['20 000 meshes behind walls, GPU culling with occlusion', './benchmark/Sample_GPUCull.ts', 'gpuCull=1&occlusion=1'],
    ['cluster LOD, 10 000 instances of a million triangles', './benchmark/Sample_ClusterLOD.ts', 'instances=10000&nu=1024'],
    ['cluster LOD, 2 500 instances of 130 000 triangles', './benchmark/Sample_ClusterLOD.ts', 'instances=2500&nu=362'],
    ['cluster LOD behind walls, 10 000 instances of a million triangles', './benchmark/Sample_ClusterLOD.ts', 'instances=10000&nu=1024&walls=1'],
    ['cluster LOD behind walls without occlusion culling, 10 000 instances of a million triangles', './benchmark/Sample_ClusterLOD.ts', 'instances=10000&nu=1024&walls=1&occlusion=0'],
    ['no LOD, 2 500 instances of 130 000 triangles', './benchmark/Sample_ClusterLOD.ts', 'mode=instanced&instances=2500&nu=362'],
    ['cluster LOD, a landscape of two million triangles fetched as the camera flies over it', './benchmark/Sample_ClusterTerrain.ts', 'nu=1024'],
    ['cluster LOD, the same landscape with all of its file read', './benchmark/Sample_ClusterTerrain.ts', 'nu=1024&mode=whole'],
    ['cluster LOD, the landscape fetched in flight with 24 MB for its pages', './benchmark/Sample_ClusterTerrain.ts', 'nu=1024&budget=24'],
    ['draw calls', './benchmark/Sample_drawCall.ts', ''],
    ['instanced draw calls', './benchmark/Sample_InstancedrawCall.ts', ''],
    ['instanced draw calls 2', './benchmark/Sample_InstancedrawCall2.ts', ''],
    // BENCH_CASE='a name|./benchmark/Sample.ts|a=1&b=2': one more case, for a look at something else
    ...(process.env.BENCH_CASE ? [process.env.BENCH_CASE.split('|')] : []),
].filter(c => (c[0] + c[1] + c[2]).toLowerCase().includes(FILTER))

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function run() {
    session.defaultSession.webRequest.onBeforeRequest({ urls: [HOST + '/*'] }, (details, callback) => {
        const path = decodeURIComponent(new URL(details.url).pathname)
        if (path === '/' || SERVED.test(path) || existsSync(join(ROOT, 'public', path)) || existsSync(join(ROOT, path))) callback({})
        else callback({ redirectURL: ASSETS + path.slice(1) })
    })
    const results = []
    for (const [name, target, query] of CASES) {
        const win = new BrowserWindow({ width: 1280, height: 720, webPreferences: { backgroundThrottling: false } })
        await win.loadURL(`${HOST}/test/samples/sample.html?target=${encodeURIComponent(target)}${query ? '&' + query : ''}`).catch(() => { })
        // A sample that prepares for long (builds a model) says when it is done.
        for (let waited = 0; waited < READY; waited++) {
            // (false while it prepares, true when done; a sample that says nothing is given three seconds to say so)
            const ready = await win.webContents.executeJavaScript('window.__benchReady').catch(() => true)
            if (ready === true || (ready === undefined && waited >= 3)) break
            await sleep(1000)
        }
        await sleep(WARMUP * 1000)
        const measure = `new Promise(resolve => {
            const times = []; let last = performance.now(); const until = last + ${SECONDS * 1000};
            const tick = now => { times.push(now - last); last = now; if (now < until) requestAnimationFrame(tick); else {
                times.sort((a, b) => a - b); const n = times.length;
                resolve({ frames: n, mean: times.reduce((a, b) => a + b, 0) / n, median: times[n >> 1], p95: times[Math.floor(n * 0.95)], errors: window.__errors, note: window.__benchNote })
            } };
            requestAnimationFrame(tick)
        })`
        const r = await Promise.race([win.webContents.executeJavaScript(measure).catch(e => ({ error: String(e) })), sleep((SECONDS + 30) * 1000).then(() => ({ error: 'no answer' }))])
        const row = { case: name, ...(r.error ? { error: r.error } : { 'mean ms': +r.mean.toFixed(2), 'median ms': +r.median.toFixed(2), 'p95 ms': +r.p95.toFixed(2), fps: +(1000 / r.mean).toFixed(1), errors: r.errors.length, ...(r.note ? { note: r.note } : {}) }) }
        results.push(row)
        console.log(JSON.stringify(row))
        if (process.env.BENCH_SHOTS) {
            mkdirSync(process.env.BENCH_SHOTS, { recursive: true })
            const image = await win.webContents.capturePage().catch(() => null)
            if (image) writeFileSync(join(process.env.BENCH_SHOTS, name.replace(/[^a-z0-9]+/gi, '-') + '.png'), image.toPNG())
        }
        win.destroy()
    }
    console.table(results)
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 1))
    close(0)
}

let vite
app.whenReady().then(() => {
    vite = spawn('npx', ['vite', '--port', PORT, '--strictPort'], { detached: true, cwd: ROOT })
    let started = false
    vite.stdout.on('data', data => {
        if (!started && data.toString().match(/vite.*.ready/i)) { started = true; run() }
    })
    vite.unref()
})
app.on('window-all-closed', () => { /* windows are replaced; the run ends through close() */ })

function close(code) {
    try { if (vite?.pid) process.kill(-vite.pid) } catch (e) { /* group already gone */ }
    app.exit(code)
}
