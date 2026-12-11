// vite.config.js
import { defineConfig, build } from 'vite'
import { readFile, writeFile, readdir, lstat } from 'fs/promises'
import { resolve, parse } from 'path'
const alias = {
    '@orillusion/core': resolve(__dirname, './src/index.ts'),
    '@orillusion': resolve(__dirname, './packages'),
    '@samples': resolve(__dirname, './samples'),
    'dat.gui': resolve(__dirname, './packages/debug/dat.gui.module')
}

/**
 * Dev-server only: `/__shaken__/<name>.js` answers with a production-style,
 * tree-shaken ES bundle of `test/shaken/<name>.ts`. The dev server itself
 * never tree-shakes, so this is how the test suite runs engine code the way
 * an application bundle would contain it (see test/visual/TreeShaken.test.ts).
 */
function shakenBundles() {
    const cache = new Map()
    async function bundle(name) {
        const result = await build({
            root: __dirname,
            configFile: false,
            logLevel: 'silent',
            publicDir: false,
            resolve: { alias },
            build: {
                write: false,
                target: 'esnext',
                minify: false,
                lib: { entry: resolve(__dirname, `./test/shaken/${name}.ts`), formats: ['es'] },
                rollupOptions: { output: { inlineDynamicImports: true } }
            }
        })
        return (Array.isArray(result) ? result[0] : result).output[0].code
    }
    return {
        name: 'shakenBundles',
        configureServer(server) {
            server.watcher.on('change', () => cache.clear())
            server.middlewares.use(async (req, res, next) => {
                const match = /^\/__shaken__\/([\w-]+)\.js/.exec(req.url || '')
                if (!match)
                    return next()
                try {
                    if (!cache.has(match[1]))
                        cache.set(match[1], bundle(match[1]))
                    const code = await cache.get(match[1])
                    res.setHeader('Content-Type', 'text/javascript')
                    res.end(code)
                } catch (e) {
                    cache.delete(match[1])
                    res.statusCode = 500
                    res.end(String(e && e.stack || e))
                }
            })
        }
    }
}

export default defineConfig(option => ({
    server: {
        host: '0.0.0.0',
        port: 8000,
        hmr: false // open this line if no auto hot-reload required
    },
    publicDir: option.command === 'build' ? false : 'public',
    resolve: {
        alias,
        mainFields: ['module:dev', 'module'],
        // the same for packages with an exports map: their sources, not a build that may be stale
        conditions: ['module:dev']
    },
    plugins: option.command === 'build' ? undefined : [shakenBundles(), {
        name: 'autoIndex',
        configureServer(server) {
            const tsFile = /\/src\/.*\.ts$(?<!\.d\.ts$)/
            async function dir(folder, ts = []) {
                let files = await readdir(folder)
                for (let f of files) {
                    let path = resolve(folder, f).replace(/\\/g, '/') // fix windows path
                    let ls = await lstat(path)
                    if (ls.isDirectory()) {
                        await dir(path, ts)
                    } else if (tsFile.test(path)) {
                        let name = parse(path).name
                        if (name !== 'index' && !name.startsWith('_') && !name.endsWith('-back'))
                            ts.push(path)
                    }
                }
                return ts
            }
            async function autoIndex(file) {
                if (file && !tsFile.test(file.replace(/\\/g, '/'))) // fix windows path
                    return
                let ts = await dir('./src')
                ts.sort() // make sure same sort on windows and unix
                let improts = '', _dir = __dirname.replace(/\\/g, '/') + '/src' // fix windows path
                for (let path of ts) {
                    improts += `export * from "${path.replace(_dir, '.').slice(0, -3)}"\r\n`
                }
                let content = await readFile(resolve(__dirname, './src/index.ts'), 'utf-8')
                if (improts !== content) {
                    console.log('[autoIndex] index.ts')
                    writeFile(resolve(__dirname, './src/index.ts'), improts)
                }
            }
            server.httpServer.on('listening', autoIndex)
            server.watcher.on('change', autoIndex)
            server.watcher.on('unlink', autoIndex)
        }
    }],
    build: {
        target: 'esnext',
        lib: {
            entry: resolve(__dirname, './src/index.ts'),
            name: 'Orillusion',
            fileName: (format) => `orillusion.${format}.max.js`,
        },
        rollupOptions: {
            output: [
                // single files: the loaders that the source imports on demand are part of them
                { format: 'es', entryFileNames: 'orillusion.es.max.js', inlineDynamicImports: true },
                { format: 'umd', name: 'Orillusion', entryFileNames: 'orillusion.umd.max.js', inlineDynamicImports: true },
                // One file per source module: with `sideEffects: false` in
                // package.json an application bundler keeps only the modules
                // it reaches. This is what `import '@orillusion/core'` resolves to.
                { format: 'es', dir: resolve(__dirname, './dist/es'), preserveModules: true, preserveModulesRoot: resolve(__dirname, './src'), entryFileNames: '[name].js' }
            ]
        },
        minify: false
    }
}))