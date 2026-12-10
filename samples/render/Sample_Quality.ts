import { GUIHelp } from '@orillusion/debug/GUIHelp';
import {
    AdaptiveResolution, AtmosphericComponent, BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, HoverCameraController,
    LitMaterial, MeshRenderer, Object3D, Quality, Scene3D, SphereGeometry, Time, View3D,
} from '@orillusion/core';

/**
 * Quality levels and adaptive resolution.
 *
 * `Quality.detect()` classifies the device; its settings (shadow map size and filtering,
 * probe size, anti-aliasing, pixel ratio cap) start the engine. `AdaptiveResolution` then
 * lowers the render resolution when frames take longer than the target and raises it again
 * when they do not: raise *spheres* until the frame rate drops and watch *pixel ratio*.
 */
class Sample_Quality {
    async run() {
        const level = await Quality.detect();
        let adaptive: AdaptiveResolution | undefined;
        const engine = await Engine3D.init({
            canvasConfig: Quality.canvasConfig(level),
            setting: Quality.settings(level),
            lateRender: () => { adaptive?.update(Time.delta); },
        });
        const scene = new Scene3D();
        scene.addComponent(AtmosphericComponent).sunY = 0.6;
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, engine.aspect, 0.1, 1000);
        camera.object3D.addComponent(HoverCameraController).setCamera(25, -20, 60);

        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = 130;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3; light.castShadow = true;
        scene.addChild(lightObj);

        const ground = new Object3D();
        const groundRenderer = ground.addComponent(MeshRenderer);
        groundRenderer.geometry = new BoxGeometry(120, 0.2, 120);
        const groundMaterial = new LitMaterial();
        groundMaterial.baseColor = new Color(0.6, 0.6, 0.55); groundMaterial.roughness = 0.9;
        groundRenderer.material = groundMaterial;
        ground.y = -0.1;
        scene.addChild(ground);

        // The load: finely tessellated spheres, added and removed by the slider.
        const geometry = new SphereGeometry(1, 96, 96);
        const material = new LitMaterial();
        material.baseColor = new Color(0.85, 0.4, 0.25); material.roughness = 0.5;
        const spheres: Object3D[] = [];
        const state = { level, spheres: 100, adaptive: true, targetFps: 60, pixelRatio: '', size: '' };
        const fill = () => {
            while (spheres.length < state.spheres) {
                const i = spheres.length;
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = geometry; mr.material = material;
                o.x = (i % 40 - 19.5) * 2.6; o.z = (Math.floor(i / 40) - 19.5) * 2.6; o.y = 1;
                scene.addChild(o);
                spheres.push(o);
            }
            while (spheres.length > state.spheres) spheres.pop()!.destroy();
        };
        fill();

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);
        adaptive = new AdaptiveResolution(engine, { targetMs: 1000 / state.targetFps, min: 0.4 });

        GUIHelp.init();
        const f = GUIHelp.addFolder(`quality: ${level}`);
        f.add(state, 'spheres', 0, 1600, 20).onChange(fill);
        f.add(state, 'adaptive').onChange((on: boolean) => { adaptive!.enabled = on; });
        f.add(state, 'targetFps', 20, 120, 5).onChange((fps: number) => { adaptive!.targetMs = 1000 / fps; });
        const ratio = f.add(state, 'pixelRatio');
        const size = f.add(state, 'size');
        f.open();
        setInterval(() => {
            state.pixelRatio = engine.context3D.pixelRatio.toFixed(3);
            state.size = `${engine.context3D.windowWidth}×${engine.context3D.windowHeight}`;
            ratio.updateDisplay?.();
            size.updateDisplay?.();
        }, 250);
    }
}

new Sample_Quality().run();
