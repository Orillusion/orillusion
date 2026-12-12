import { test, expect, end, delay } from '../util'
import { Engine3D } from '@orillusion/core';

const engine = await Engine3D.init();

await test('webgpu context', async () => {
    expect(engine.context3D != null).toEqual(true);
})

await test('webgpu context adapter', async () => {
    expect(engine.context3D != null).toEqual(true);
    expect(engine.context3D.adapter != null).toEqual(true);
    expect(engine.context3D.device != null).toEqual(true);
})


await test('webgpu context pixelRatio', async () => {
    expect(engine.context3D != null).toEqual(true);
    expect(engine.context3D.pixelRatio >= 1).toEqual(true);
})

await test('webgpu canvas', async () => {
    expect(engine.context3D != null).toEqual(true);
    expect(engine.context3D.canvas != null).toEqual(true);
})

await test('webgpu size', async () => {
    expect(engine.context3D != null).toEqual(true);
    expect(engine.context3D.presentationSize[0] > 32).toEqual(true);
    expect(engine.context3D.presentationSize[1] > 32).toEqual(true);
    expect(engine.context3D.presentationSize[0] == engine.context3D.windowWidth).toEqual(true);
    expect(engine.context3D.presentationSize[1] == engine.context3D.windowHeight).toEqual(true);
})


await test('an application gets the device features and limits it asks for, where the adapter has them', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64; canvas.height = 64;
    document.body.appendChild(canvas);
    const probe = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    const offered = probe!.features.has('float32-filterable');
    const other = await Engine3D.init({
        canvasConfig: {
            canvas,
            requiredFeatures: ['float32-filterable', 'no-such-feature' as any],
            requiredLimits: { maxColorAttachmentBytesPerSample: 1e9, maxBindGroups: 4, noSuchLimit: 3 },
        },
    });
    const device = other.context3D.device;
    expect(device.features.has('float32-filterable')).tobe(offered);
    // more than the adapter has is what the adapter has
    expect(device.limits.maxColorAttachmentBytesPerSample).tobe(probe!.limits.maxColorAttachmentBytesPerSample);
    // what the engine asks for itself is still there
    expect(device.features.has('indirect-first-instance')).tobe(true);
    expect(device.limits.minUniformBufferOffsetAlignment).tobe(256);
    canvas.remove();
})

setTimeout(end, 500)
