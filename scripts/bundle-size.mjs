// Measures how much of @orillusion/core ends up in an application bundle.
//
//   node scripts/bundle-size.mjs               # bundle against src/
//   node scripts/bundle-size.mjs --dist        # bundle against the published entry (package.json `module`; run a build first)
//   node scripts/bundle-size.mjs --dist=<file> # bundle against another built file, e.g. dist/orillusion.es.max.js
//   node scripts/bundle-size.mjs --check       # exit 1 when an entry is over its budget
//
// Each entry is a tiny application; it is bundled and minified with vite and
// the gzip size of the emitted JavaScript is reported: what the page loads at
// start ("gzip") and what it fetches later, on demand ("lazy": the model
// loaders behind `engine.res.loadGltf` and friends, and the passes of
// `setting.render.useOIT`).
import { build } from 'vite';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const useDist = args.includes('--dist');
const check = args.includes('--check');

const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf-8'));
const distArg = args.find(a => a.startsWith('--dist='));
const core = distArg ? resolve(root, distArg.slice(7)) : useDist ? resolve(root, pkg.module) : resolve(root, 'src/index.ts');
if (!existsSync(core)) {
    console.error(`${core} does not exist` + (useDist ? ' — run `npm run build` first' : ''));
    process.exit(1);
}

/** name → [application source, gzip budget in bytes (only enforced with --check)] */
const entries = {
    'math-only': [`
        import { Vector3 } from '@orillusion/core';
        console.log(new Vector3(1, 2, 3).add(new Vector3(4, 5, 6)).length);
    `, 30 * 1024],
    'basic-scene': [`
        import { BoxGeometry, CameraUtil, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Scene3D, View3D } from '@orillusion/core';
        const engine = await Engine3D.init();
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(60, engine.aspect, 0.1, 1000);
        const light = new Object3D();
        light.addComponent(DirectLight);
        scene.addChild(light);
        const box = new Object3D();
        const mr = box.addComponent(MeshRenderer);
        mr.geometry = new BoxGeometry(1, 1, 1);
        mr.material = new LitMaterial();
        scene.addChild(box);
        const view = new View3D();
        view.scene = scene;
        view.camera = camera;
        engine.startRenderView(view);
    `, 265 * 1024],
};

const VIRTUAL = '\0bundle-size-entry:';
let failed = false;
const rows = [];
for (const [name, [code, budget]] of Object.entries(entries)) {
    const result = await build({
        root,
        configFile: false,
        logLevel: 'silent',
        resolve: { alias: { '@orillusion/core': core } },
        plugins: [{
            name: 'bundle-size-entry',
            resolveId: id => id === 'entry:' + name ? VIRTUAL + name : null,
            load: id => id === VIRTUAL + name ? code : null,
        }],
        build: {
            write: false,
            target: 'esnext',
            minify: 'esbuild',
            rollupOptions: { input: 'entry:' + name, output: { format: 'es' } },
        },
    });
    const chunks = (Array.isArray(result) ? result : [result]).flatMap(r => r.output).filter(o => o.type === 'chunk');
    // Loaded at start: the entry chunk and everything it imports statically.
    const byName = new Map(chunks.map(c => [c.fileName, c]));
    const initial = new Set();
    const visit = chunk => { if (!chunk || initial.has(chunk)) return; initial.add(chunk); chunk.imports.forEach(f => visit(byName.get(f))); };
    chunks.filter(c => c.isEntry).forEach(visit);
    const size = list => gzipSync(list.map(c => c.code).join('\n')).length;
    const start = [...initial], lazy = chunks.filter(c => !initial.has(c));
    const js = start.map(c => c.code).join('\n');
    const modules = start.reduce((n, o) => n + Object.values(o.modules).filter(m => m.renderedLength > 0).length, 0);
    const gzip = size(start);
    const over = gzip > budget;
    failed ||= over;
    rows.push({
        entry: name, modules, 'min (KB)': +(js.length / 1024).toFixed(1), 'gzip (KB)': +(gzip / 1024).toFixed(1),
        'lazy gzip (KB)': lazy.length ? +(size(lazy) / 1024).toFixed(1) : 0,
        'budget (KB)': Number.isFinite(budget) ? budget / 1024 : '-', ok: !over,
    });
}
console.log(`@orillusion/core → ${core.replace(root + '/', '')}`);
console.table(rows);
if (check && failed) {
    console.error('bundle size over budget');
    process.exit(1);
}
