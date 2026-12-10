import { test, end } from '../util'
import {
    BloomPost, BoxGeometry, CameraUtil, Color, ColorGradingPost, ContactShadowPost, DepthOfFieldPost, DirectLight, Engine3D, GBufferPost,
    GlobalFog, GodRayPost, GTAOPost, LensPost, LitMaterial, MeshRenderer, MotionBlurPost, Object3D, OutlinePost, PostProcessingComponent,
    Scene3D, SkylinePost, SphereGeometry, SSGIPost2, SSRPost, TAAPost, Vector3, View3D, VolumetricFogPost,
} from '@orillusion/core';
import { captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Every post effect is attached to a small lit scene, runs for a few frames, and has to leave
// a picture that is not flat, without a GPU error. (FXAA and tone mapping are always on.)

const POSTS: { [name: string]: any } = {
    BloomPost, ColorGradingPost, ContactShadowPost, DepthOfFieldPost, GBufferPost, GlobalFog, GodRayPost, GTAOPost, LensPost,
    MotionBlurPost, OutlinePost, SkylinePost, SSGIPost2, SSRPost, TAAPost, VolumetricFogPost,
};

for (const name in POSTS) {
    await test(`${name} runs`, async () => {
        const engine: Engine3D = await createVisualEngine({ shadow: { enable: true } });
        const errors: string[] = [];
        const onError = (e: any) => errors.push(String(e.error.message).slice(0, 300).replace(/[=?&;]/g, ' '));
        (engine.context3D.device as any).addEventListener('uncapturederror', onError);
        try {
            const scene = new Scene3D();
            const camera = CameraUtil.createCamera3DObject(scene, 'camera');
            camera.perspective(50, 320 / 180, 0.1, 500);
            camera.lookAt(new Vector3(0, 2, 6), new Vector3(0, 1, 0));
            const view = new View3D();
            view.scene = scene; view.camera = camera;
            const lightObj = new Object3D();
            lightObj.rotationX = 50; lightObj.rotationY = 20;
            const light = lightObj.addComponent(DirectLight);
            light.intensity = 3; light.castShadow = true;
            scene.addChild(lightObj);

            const add = (geometry: any, color: [number, number, number], y: number) => {
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = geometry;
                const m = new LitMaterial();
                m.baseColor = new Color(color[0], color[1], color[2], 1);
                mr.material = m;
                o.y = y;
                scene.addChild(o);
            };
            add(new BoxGeometry(20, 0.2, 20), [0.2, 0.3, 0.6], -0.1);
            add(new SphereGeometry(1, 24, 24), [0.9, 0.4, 0.2], 1.2);

            scene.addComponent(PostProcessingComponent).addPost(POSTS[name]);
            engine.startRenderView(view);
            await settle(engine, 12);
            if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
            const grid = await captureGrid(engine, view);
            const range = Math.max(...grid.grid) - Math.min(...grid.grid);
            if (!(range > 0.05)) throw new Error(`flat image (range ${range.toFixed(4)})`);
        } finally {
            (engine.context3D.device as any).removeEventListener('uncapturederror', onError);
            engine.dispose();
        }
    })
}

setTimeout(end, 500)
