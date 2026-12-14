// The Vite dev server the Electron test runners start and stop, the same way on every system.
//
// `npx` is `npx.cmd` on Windows, which Node starts only through a shell, so spawning it failed
// there (ENOENT) and no test runner got going. Vite's own script is run instead, with this
// Electron executable as Node (ELECTRON_RUN_AS_NODE). On Windows a detached child gets a
// console window of its own and a process group cannot be signalled, so there the server is
// not detached and is ended with its children by taskkill.
import { spawn, spawnSync } from 'child_process'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const windows = process.platform === 'win32'

/** Starts `vite --port <port> --strictPort` in `cwd` (the repository by default). */
export function startVite(port, cwd = ROOT) {
    return spawn(process.execPath, [join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(port), '--strictPort'], {
        cwd,
        detached: !windows,
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
}

/** Ends the server and what it started; quietly when it is gone already. */
export function stopVite(vite) {
    if (!vite?.pid) return
    try {
        if (windows) spawnSync('taskkill', ['/pid', String(vite.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        else process.kill(-vite.pid)
    } catch (e) {
        if (e.code !== 'ESRCH' && e.code !== 'EPERM') console.error(e)
    }
}
