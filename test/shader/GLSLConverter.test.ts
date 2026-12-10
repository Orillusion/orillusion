import { test, expect, end } from '../util'
import { CameraUtil, GPUTextureFormat, RTDescriptor, RTFrame, RTResourceMap, Scene3D, ShaderConverter, View3D, ViewQuad } from '@orillusion/core';
import { createVisualEngine, settle } from '../visual/VisualHarness';

await test('GLSL converter: discard and break', async () => {
    const wgsl = ShaderConverter.convertGLSL(`#version 450
layout(location = 0) in vec2 uv;
layout(location = 0) out vec4 o_Target;
void main() {
    float sum = 0.0;
    for (int i = 0; i < 8; i++) {
        if (sum > 2.0) {
            break;
        }
        sum += uv.x;
    }
    if (uv.y < 0.5) {
        discard;
    }
    o_Target = vec4(sum);
}
`).sourceCode;
    if (!/\bbreak;/.test(wgsl)) throw new Error('no break in:\n' + wgsl);
    if (!/\bdiscard;/.test(wgsl)) throw new Error('no discard in:\n' + wgsl);
    expect(wgsl.includes('@fragment')).tobe(true);
})

await test('a ViewQuad created without shader names draws its base map', async () => {
    const engine = await createVisualEngine({});
    try {
        const scene = new Scene3D();
        const view = new View3D();
        view.scene = scene;
        view.camera = CameraUtil.createCamera3DObject(scene, 'camera');
        view.camera.perspective(50, 320 / 180, 0.1, 500);
        engine.startRenderView(view);
        await settle(engine, 4);

        const ctx = engine.context3D;
        const target = RTResourceMap.createRTTexture(ctx, 'defaultQuadTarget', 64, 64, GPUTextureFormat.rgba8unorm, false);
        const frame = new RTFrame([target], [new RTDescriptor()]);
        frame.customSize = true;
        // Both shader names left out: the defaults of ViewQuad / QuadShader.
        const quad = new ViewQuad(ctx, undefined, undefined, frame);
        const command = ctx.gpuContext.beginCommandEncoder();
        quad.renderToViewQuad(view, quad, command, engine.res.redTexture);
        ctx.gpuContext.endCommandEncoder(command);
        await settle(engine, 2);                    // the test wrapper fails on any GPU validation error

        const device = ctx.device;
        const buffer = device.createBuffer({ size: 256 * 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: target.getGPUTexture() }, { buffer, bytesPerRow: 256 }, { width: 64, height: 64 });
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const px = new Uint8Array(buffer.getMappedRange()).slice(32 * 256 + 32 * 4, 32 * 256 + 32 * 4 + 4);
        buffer.unmap();
        // the middle of the target shows the red base map
        if (!(px[0] > 200 && px[1] < 30 && px[2] < 30)) throw new Error(`center pixel is ${Array.from(px).join(',')}, expected red`);
    } finally {
        engine.dispose();
    }
})

setTimeout(end, 500)
