import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Scene3D, SphereGeometry, Vector3, View3D } from '@orillusion/core';

// A scene and a readback that need neither window nor document, shared by the page and the worker.

export function buildScene(engine: Engine3D, aspect: number): View3D {
    const scene = new Scene3D();
    const camera = CameraUtil.createCamera3DObject(scene, 'camera');
    camera.perspective(50, aspect, 0.1, 200);
    camera.lookAt(new Vector3(0, 3, 8), new Vector3(0, 0.5, 0));
    const view = new View3D();
    view.scene = scene; view.camera = camera;
    const lightObj = new Object3D();
    lightObj.rotationX = 50; lightObj.rotationY = 20;
    const light = lightObj.addComponent(DirectLight);
    light.intensity = 3; light.castShadow = true;
    scene.addChild(lightObj);
    const add = (geometry: any, color: [number, number, number], x: number, y: number) => {
        const o = new Object3D();
        const mr = o.addComponent(MeshRenderer);
        mr.geometry = geometry;
        const m = new LitMaterial();
        m.baseColor = new Color(color[0], color[1], color[2], 1);
        mr.material = m;
        o.x = x; o.y = y;
        scene.addChild(o);
    };
    add(new BoxGeometry(20, 0.2, 20), [0.2, 0.3, 0.6], 0, -0.1);
    add(new SphereGeometry(1, 24, 24), [0.9, 0.4, 0.2], -1.5, 1);
    add(new BoxGeometry(1.5, 1.5, 1.5), [0.3, 0.8, 0.3], 1.5, 0.75);
    engine.startRenderView(view);
    return view;
}

export async function frames(engine: Engine3D, count: number): Promise<void> {
    const until = engine.frameCount + count;
    const deadline = performance.now() + 60000;
    while (engine.frameCount < until && performance.now() < deadline) await new Promise(r => setTimeout(r, 15));
    if (engine.frameCount < until) throw new Error(`only ${engine.frameCount} frames rendered`);
}

function halfToFloat(h: number): number {
    const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
    if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

export interface Grid { cols: number; rows: number; width: number; height: number; grid: number[] }

/** The tone-mapped picture, averaged into cells. */
export async function captureGrid(engine: Engine3D, view: View3D, cols = 16, rows = 9): Promise<Grid> {
    const post = (engine.getRenderJob(view) as any).graph.getPass('PostPass').postList.get('TonemapPost');
    const tex: GPUTexture = post.renderTexture.getGPUTexture();
    const w = tex.width, h = tex.height;
    const bytesPerRow = Math.ceil((w * 8) / 256) * 256;
    const device = engine.context3D.device;
    const buf = device.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow, rowsPerImage: h }, { width: w, height: h });
    device.queue.submit([enc.finish()]);
    await buf.mapAsync(GPUMapMode.READ);
    const u16 = new Uint16Array(buf.getMappedRange().slice(0));
    buf.unmap(); buf.destroy();
    const sums = new Float64Array(cols * rows * 3), counts = new Uint32Array(cols * rows);
    for (let y = 0; y < h; y++) {
        const gy = Math.min(rows - 1, Math.floor((y * rows) / h));
        for (let x = 0; x < w; x++) {
            const gx = Math.min(cols - 1, Math.floor((x * cols) / w));
            const o = y * (bytesPerRow / 2) + x * 4, c = gy * cols + gx;
            for (let k = 0; k < 3; k++) {
                const v = halfToFloat(u16[o + k]);
                sums[c * 3 + k] += Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 0;
            }
            counts[c]++;
        }
    }
    const grid: number[] = [];
    for (let c = 0; c < cols * rows; c++) for (let k = 0; k < 3; k++) grid.push(+(sums[c * 3 + k] / Math.max(counts[c], 1)).toFixed(4));
    return { cols, rows, width: w, height: h, grid };
}
