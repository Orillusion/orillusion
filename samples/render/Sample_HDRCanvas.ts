import { GUIHelp } from '@orillusion/debug/GUIHelp';
import {
    BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, HoverCameraController, LitMaterial, MeshRenderer, Object3D, Scene3D,
    SphereGeometry, UnLitMaterial, View3D,
} from '@orillusion/core';

/**
 * HDR output: `canvasConfig.hdr`.
 *
 * The row of spheres is unlit, 0.5× to 16× white. With tone mapping `None` on an HDR display
 * the ones above 1× are brighter than the page's white; on an SDR display, or with a filmic
 * curve, they all end at white. The label on the page says which canvas the browser gave us.
 */
class Sample_HDRCanvas {
    async run() {
        const engine = await Engine3D.init({ canvasConfig: { hdr: true }, setting: { render: { tonemap: { mode: 'None', exposure: 1 } } } as any });
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, engine.aspect, 0.1, 500);
        camera.object3D.addComponent(HoverCameraController).setCamera(0, -10, 32);

        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = 160;
        lightObj.addComponent(DirectLight).intensity = 2;
        scene.addChild(lightObj);

        const floor = new Object3D();
        const floorRenderer = floor.addComponent(MeshRenderer);
        floorRenderer.geometry = new BoxGeometry(60, 0.2, 30);
        const floorMaterial = new LitMaterial();
        floorMaterial.baseColor = new Color(0.5, 0.5, 0.5); floorMaterial.roughness = 0.9;
        floorRenderer.material = floorMaterial;
        floor.y = -2.2;
        scene.addChild(floor);

        const levels = [0.5, 1, 2, 4, 8, 16];
        const geometry = new SphereGeometry(1.8, 48, 48);
        levels.forEach((level, i) => {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry;
            const m = new UnLitMaterial();
            m.baseColor = new Color(level, level, level, 1);
            mr.material = m;
            o.x = (i - (levels.length - 1) / 2) * 4.4;
            scene.addChild(o);
        });

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);

        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;left:12px;bottom:12px;color:#fff;font:13px/1.5 sans-serif;background:rgba(0,0,0,.5);padding:6px 10px';
        const display = matchMedia('(dynamic-range: high)').matches ? 'the display reports HDR headroom' : 'the display reports no HDR headroom';
        label.textContent = `canvas ${engine.context3D.presentationFormat}, extended tone mapping ${engine.context3D.hdrOutput ? 'on' : 'not available'}; ${display}. Spheres: ${levels.map(l => l + '×').join('  ')} white.`;
        document.body.appendChild(label);

        GUIHelp.init();
        const tonemap = engine.setting.render.tonemap;
        const f = GUIHelp.addFolder('tone mapping');
        f.add(tonemap, 'mode', ['None', 'ACES', 'AgX', 'Neutral', 'Reinhard', 'Uncharted2']);
        f.add(tonemap, 'exposure', 0.1, 4, 0.01);
        f.open();
    }
}

new Sample_HDRCanvas().run();
