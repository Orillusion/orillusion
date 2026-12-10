import { test, expect, end } from '../util'
import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, Scene3D, UnLitMaterial, Vector3, View3D } from '@orillusion/core';

// CanvasConfig.hdr presents through an rgba16float canvas. Such a canvas has no sRGB view, so
// the present blit encodes in the shader; for colors up to white the page must show the same
// picture as the 8-bit canvas does.

const W = 160, H = 90;

async function shoot(hdr: boolean, alpha: boolean): Promise<{ pixels: Uint8ClampedArray; format: string; hdrOutput: boolean; errors: string[] }> {
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    canvas.style.cssText = `position:absolute;left:0;top:0;width:${W}px;height:${H}px`;
    document.body.appendChild(canvas);
    const copy = document.createElement('canvas');
    copy.width = W; copy.height = H;
    const context = copy.getContext('2d', { willReadFrequently: true })!;
    let grab = false, grabbed = false;
    // The canvas holds the frame only until it is presented: copy it in the task that drew it.
    const engine = await Engine3D.init({
        canvasConfig: { canvas, devicePixelRatio: 1, hdr, alpha },
        lateRender: () => {
            if (!grab) return;
            context.clearRect(0, 0, W, H);
            context.drawImage(canvas, 0, 0);
            grab = false; grabbed = true;
        },
    });
    const errors: string[] = [];
    (engine.context3D.device as any).addEventListener('uncapturederror', (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' ')));
    try {
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene, 'camera');
        camera.perspective(50, W / H, 0.1, 100);
        camera.lookAt(new Vector3(0, 0, 6), new Vector3(0, 0, 0));
        const view = new View3D();
        view.scene = scene; view.camera = camera;
        const lightObj = new Object3D();
        lightObj.rotationX = 30; lightObj.rotationY = 200;
        lightObj.addComponent(DirectLight).intensity = 2;
        scene.addChild(lightObj);
        // Flat patches from dark to white, and a lit box for gradients.
        const shades = [0.02, 0.1, 0.25, 0.5, 0.75, 1];
        shades.forEach((v, i) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = new BoxGeometry(1, 1, 0.1);
            const m = new UnLitMaterial();
            m.baseColor = new Color(v, v * 0.8, 1 - v, 1);
            mr.material = m;
            o.x = (i - 2.5) * 1.1; o.y = 1;
            scene.addChild(o);
        });
        const box = new Object3D();
        const mr = box.addComponent(MeshRenderer);
        mr.geometry = new BoxGeometry(5, 1.2, 1.2);
        const m = new LitMaterial();
        m.baseColor = new Color(0.8, 0.5, 0.3, 1);
        mr.material = m;
        box.y = -1; box.rotationY = 25;
        scene.addChild(box);

        engine.startRenderView(view);
        const until = engine.frameCount + 12;
        while (engine.frameCount < until) await new Promise(r => setTimeout(r, 20));
        grab = true;
        const deadline = performance.now() + 20000;
        while (!grabbed && performance.now() < deadline) await new Promise(r => setTimeout(r, 20));
        if (!grabbed) throw new Error('the frame was never copied');
        return { pixels: context.getImageData(0, 0, W, H).data, format: engine.context3D.presentationFormat, hdrOutput: engine.context3D.hdrOutput, errors };
    } finally {
        engine.dispose();
        canvas.remove();
    }
}

function compare(a: Uint8ClampedArray, b: Uint8ClampedArray): { max: number; mean: number; range: number } {
    let max = 0, sum = 0, lo = 255, hi = 0;
    for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i]);
        if (d > max) max = d;
        sum += d;
        if (i % 4 !== 3) { lo = Math.min(lo, a[i]); hi = Math.max(hi, a[i]); }
    }
    return { max, mean: sum / a.length, range: hi - lo };
}

for (const alpha of [false, true]) {
    await test(`an HDR canvas shows the same picture up to white (alpha: ${alpha})`, async () => {
        const sdr = await shoot(false, alpha);
        const hdr = await shoot(true, alpha);
        if (sdr.errors.length) throw new Error(`8-bit canvas: ${sdr.errors[0]}`);
        if (hdr.errors.length) throw new Error(`HDR canvas: ${hdr.errors[0]}`);
        expect(hdr.format).tobe('rgba16float');
        expect(sdr.format.endsWith('-srgb')).tobe(true);
        expect(sdr.hdrOutput).tobe(false);
        const d = compare(sdr.pixels, hdr.pixels);
        if (d.range < 100) throw new Error(`flat picture (range ${d.range})`);
        // Edges are anti-aliased in linear light on one canvas and in encoded values on the other.
        if (d.mean > 1.5 || d.max > 40) throw new Error(`the pictures differ: max ${d.max}, mean ${d.mean.toFixed(2)} (of 255)`);
    })
}

setTimeout(end, 500)
