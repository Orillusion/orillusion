import { BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, LitMaterial, MeshRenderer, Object3D, PointerEvent3D, Scene3D, Vector3, View3D } from '@orillusion/core';

// The worker side of Sample_WorkerRendering: the whole engine runs here, on the OffscreenCanvas
// the page transferred. Dragging on the page orbits the camera through forwarded input.

let engine: Engine3D;

self.onmessage = async ({ data }: MessageEvent) => {
    if (data.type === 'init') {
        engine = await Engine3D.init({ canvasConfig: { canvas: data.canvas as OffscreenCanvas, devicePixelRatio: data.pixelRatio }, setting: { shadow: { enable: true, shadowBound: 60 } } as any });
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, data.canvas.width / data.canvas.height, 0.1, 500);
        let angle = 0.6, height = 14;
        const place = () => camera.lookAt(new Vector3(Math.sin(angle) * 34, height, Math.cos(angle) * 34), new Vector3(0, 2, 0));
        place();

        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = 130;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3; light.castShadow = true;
        scene.addChild(lightObj);

        const add = (size: [number, number, number], color: Color, x: number, y: number, z: number) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = new BoxGeometry(size[0], size[1], size[2]);
            const m = new LitMaterial();
            m.baseColor = color; m.roughness = 0.7;
            mr.material = m;
            o.x = x; o.y = y; o.z = z;
            scene.addChild(o);
            return o;
        };
        add([60, 0.2, 60], new Color(0.6, 0.6, 0.6), 0, -0.1, 0);
        const boxes: Object3D[] = [];
        for (let i = 0; i < 400; i++) {
            const h = 1 + (i * 7 % 5);
            boxes.push(add([1.2, h, 1.2], new Color(0.3 + (i % 5) * 0.15, 0.5, 0.9 - (i % 7) * 0.1), (i % 20 - 9.5) * 2.4, h / 2, (Math.floor(i / 20) - 9.5) * 2.4));
        }

        // Input arrives as PointerEvent3D, exactly as on the page.
        let dragging = false;
        engine.inputSystem.addEventListener(PointerEvent3D.POINTER_DOWN, () => { dragging = true; }, null);
        engine.inputSystem.addEventListener(PointerEvent3D.POINTER_UP, () => { dragging = false; }, null);
        engine.inputSystem.addEventListener(PointerEvent3D.POINTER_MOVE, (e: PointerEvent3D) => {
            if (!dragging) return;
            angle -= e.movementX * 0.01;
            height = Math.min(40, Math.max(3, height + e.movementY * 0.1));
            place();
        }, null);

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);
        let frames = 0, since = performance.now();
        setInterval(() => {
            const now = performance.now();
            (self as any).postMessage({ type: 'stats', fps: Math.round((engine.frameCount - frames) * 1000 / (now - since)), size: [engine.context3D.windowWidth, engine.context3D.windowHeight] });
            frames = engine.frameCount; since = now;
        }, 500);
    } else if (data.type === 'input') {
        engine?.inputSystem.forward(data.event.type, data.event.event);
    } else if (data.type === 'resize') {
        engine?.context3D.resize(data.width, data.height, data.pixelRatio);
        for (const view of (engine as any)?.views ?? []) view.camera?.perspective(45, data.width / data.height, 0.1, 500);
    }
};
