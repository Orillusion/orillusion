import { test, expect, end } from '../util'
import { Engine3D, RectLight } from '@orillusion/core';
import { CANVAS_H, CANVAS_W, DEFAULT_TOLERANCE, expectVisual, settle, UPDATE_MODE } from './VisualHarness';

// The dev server serves every module untouched, so nothing in the rest of the
// suite notices when package.json `sideEffects` lets a bundler drop a module
// whose top-level code something else relied on. Here the visual scenes run
// from a tree-shaken production-style bundle and must match the same
// baselines as the regular run.
const url = '/__shaken__/visual-scenes.js';
let shaken: any = null, loadError = '';
try {
    shaken = await import(/* @vite-ignore */ url);
} catch (e) {
    loadError = String(e?.stack || e);
}

await test('tree-shaken bundle loads as its own copy of the engine', async () => {
    if (loadError) throw new Error('cannot load ' + url + ': ' + loadError);
    expect(typeof shaken.Engine3D.init).tobe('function');
    expect(shaken.Engine3D === Engine3D).tobe(false);
    expect(shaken.VISUAL_SCENES.length > 0).tobe(true);
})

// Prefabs name their components and shaders as strings. The application behind this bundle
// mentions only a few of those classes, so the prefab loader itself has to bring the rest.
await test('tree-shaken bundle: the prefab loader registers every built-in component and shader', async () => {
    const w = window as any, saved = [w.__Component__, w.__shader__];
    w.__Component__ = undefined; w.__shader__ = undefined;          // forget what the dev-server copy of the engine registered
    try {
        expect(shaken.GetComponentClass('RectLight')).tobe(null);
        let threw = false;
        try { await new shaken.PrefabParser().parseBuffer(new ArrayBuffer(0)); } catch (e) { threw = true; }
        expect(threw).tobe(true);                                    // an empty file is not a prefab, but the loader got as far as registering
        const components = ['AnimatorComponent', 'APatch', 'DirectLight', 'Light', 'LODGroup', 'MaterialVariants', 'MeshFilter', 'MeshRenderer', 'MirrorComponent', 'PointLight',
            'RectLight', 'SceneCaptureCameraComponent', 'SkeletonAnimationComponent', 'SkinnedMeshRenderer', 'SkinnedMeshRenderer2', 'SpotLight', 'SpriteBatch', 'SpriteRenderer'];
        const shaders = ['EarthAtmShader', 'EarthSkyShader', 'LitHairShader', 'LitShader', 'LitSSSShader', 'QuadShader', 'SkyShader', 'SpriteShader', 'UnLitShader', 'UnLitTexArrayShader'];
        const missing = [...components.filter(n => typeof shaken.GetComponentClass(n) !== 'function'), ...shaders.filter(n => typeof shaken.GetShader(n) !== 'function')];
        if (missing.length) throw new Error('not registered in the tree-shaken bundle: ' + missing.join(', '));
        expect(shaken.GetComponentClass('RectLight') === RectLight).tobe(false);      // the bundle's own class, not the dev server's
    } finally {
        w.__Component__ = saved[0]; w.__shader__ = saved[1];
    }
})

// A software rasterizer (CI) needs several seconds per scene, and the regular visual test has
// already rendered all of them there. Three scenes that between them use lights, shadows, post
// effects and the glTF loader are enough to notice a module that went missing.
const adapterInfo: any = (await navigator.gpu?.requestAdapter())?.info;
const software = !!adapterInfo && /swiftshader|software|llvmpipe/i.test(`${adapterInfo.vendor} ${adapterInfo.architecture} ${adapterInfo.device} ${adapterInfo.description}`);
const onSoftware = ['directional-shadow', 'post-stack', 'gltf-variants'];

if (shaken && !UPDATE_MODE) {
    for (const def of shaken.VISUAL_SCENES) {
        if (software && !onSoftware.includes(def.name)) continue;
        await test(`tree-shaken visual: ${def.name}`, async () => {
            const canvas = document.createElement('canvas');
            canvas.width = CANVAS_W; canvas.height = CANVAS_H;
            canvas.style.cssText = `position:absolute;left:0;top:0;width:${CANVAS_W}px;height:${CANVAS_H}px`;
            document.body.appendChild(canvas);
            const engine = await shaken.Engine3D.init({ canvasConfig: { canvas, devicePixelRatio: 1 }, setting: def.setting ?? {} });
            try {
                const view = await def.build(engine);
                engine.startRenderView(view);
                await settle(engine, def.frames ?? 40);
                await expectVisual(def.name, engine, view, def.tolerance ?? DEFAULT_TOLERANCE);
            } finally {
                engine.dispose();
                canvas.remove();
            }
        })
    }
}

setTimeout(end, 500)
