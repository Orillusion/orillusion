import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, GPUProfiler, LitMaterial, MeshRenderer, Object3D, Scene3D, Vector3, View3D } from '@orillusion/core';
import { captureGrid, compareGrids, createVisualEngine, settle } from '../visual/VisualHarness';

// GPUProfiler times the render graph passes with timestamp queries on the GPU passes they begin.

const engine: Engine3D = await createVisualEngine({ shadow: { enable: true } });
const errors: string[] = [];
(engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
const scene = new Scene3D();
const camera = CameraUtil.createCamera3DObject(scene, 'camera');
camera.perspective(50, 320 / 180, 0.1, 500);
camera.lookAt(new Vector3(0, 3, 8), new Vector3(0, 0.5, 0));
const view = new View3D();
view.scene = scene; view.camera = camera;
const lightObj = new Object3D();
lightObj.rotationX = 50; lightObj.rotationY = 20;
const light = lightObj.addComponent(DirectLight);
light.intensity = 3; light.castShadow = true;
scene.addChild(lightObj);
for (let i = 0; i < 20; i++) {
    const o = new Object3D();
    const mr = o.addComponent(MeshRenderer);
    mr.geometry = new BoxGeometry(1, 1, 1);
    const m = new LitMaterial();
    m.baseColor = new Color(0.3 + (i % 3) * 0.3, 0.5, 0.8 - (i % 4) * 0.2, 1);
    mr.material = m;
    o.x = (i % 5) * 1.5 - 3; o.z = Math.floor(i / 5) * 1.5 - 2; o.y = 0.5;
    scene.addChild(o);
}
engine.startRenderView(view);
await settle(engine, 8);
const profiler: GPUProfiler = GPUProfiler.of(engine.context3D);
const before = await captureGrid(engine, view);

await test('off by default: nothing is measured', async () => {
    expect(profiler.enabled).tobe(false);
    expect(profiler.results.length).tobe(0);
    expect(profiler.measuredFrames).tobe(0);
})

await test('lists the graph passes that ran, in order, with their CPU time', async () => {
    profiler.enabled = true;
    let calls = 0;
    profiler.onResults = () => calls++;
    await settle(engine, 12);
    const names = profiler.results.map(r => r.name);
    const graph = (engine.getRenderJob(view) as any).graph;
    const ran = graph.passes.filter((p: any) => p.enabled).map((p: any) => p.name);
    for (const name of ['ShadowPass', 'ColorPass', 'PostPass']) if (!names.includes(name)) throw new Error(`${name} is missing from ${names.join(' ')}`);
    for (const name of names) if (name !== GPUProfiler.OUTSIDE && !ran.includes(name)) throw new Error(`${name} is not a pass of the graph`);
    expect(names.indexOf('ShadowPass') < names.indexOf('ColorPass')).tobe(true);
    expect(names.indexOf('ColorPass') < names.indexOf('PostPass')).tobe(true);
    if (!(profiler.frameCpuMs > 0)) throw new Error(`frame CPU time ${profiler.frameCpuMs}`);
    if (calls < 3) throw new Error(`onResults ran ${calls} times`);
    if (profiler.measuredFrames < 3) throw new Error(`${profiler.measuredFrames} frames measured`);
})

await test('GPU time comes from timestamp queries when the device has them', async () => {
    const color = profiler.results.find(r => r.name === 'ColorPass')!;
    if (color.passes < 1) throw new Error(`ColorPass began ${color.passes} GPU passes`);
    if (!profiler.supported) {
        expect(profiler.frameGpuMs).tobe(0);
        return;
    }
    // Browsers round the timestamps; the frame as a whole is still well above zero.
    if (!(profiler.frameGpuMs > 0)) throw new Error(`frame GPU time ${profiler.frameGpuMs}\n${profiler.format()}`);
    if (!(profiler.frameGpuMs < 1000)) throw new Error(`frame GPU time ${profiler.frameGpuMs}`);
    for (const r of profiler.results) if (!(r.gpuMs >= 0 && r.lastGpuMs >= 0)) throw new Error(`${r.name}: ${r.gpuMs}`);
    const text = profiler.format();
    if (!text.includes('ColorPass') || !text.includes('total')) throw new Error(text);
})

await test('measuring changes neither the picture nor the validity of the frame', async () => {
    await settle(engine, 4);
    const during = await captureGrid(engine, view);
    const d = compareGrids(before, during);
    if (d.max > 0.01) throw new Error(`the image changed: max ${d.max.toFixed(4)}`);
    if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
})

await test('switching it off stops the measuring; clear() forgets the averages', async () => {
    profiler.enabled = false;
    await settle(engine, 6);
    const frames = profiler.measuredFrames;
    await settle(engine, 6);
    expect(profiler.measuredFrames).tobe(frames);
    profiler.clear();
    expect(profiler.results.length).tobe(0);
    expect(profiler.frameGpuMs).tobe(0);
    if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
})

engine.dispose();
setTimeout(end, 500)
