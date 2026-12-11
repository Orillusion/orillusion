import { GUIHelp } from '@orillusion/debug/GUIHelp';
import {
    BitmapTexture2D, BoxGeometry, CameraUtil, Color, Engine3D, HoverCameraController, LitMaterial, MeshRenderer, Object3D,
    PlaneGeometry, Scene3D, View3D,
} from '@orillusion/core';

/**
 * Baked lighting: `LitMaterial.lightMap` on the second UV set.
 *
 * There is no light in this scene. The floor is lit by a texture that stands in for a bake:
 * three coloured pools of light painted on a canvas. The base colour and its checker pattern
 * (first UV set, tiled) show through it.
 */
class Sample_LightMap {
    async run() {
        const engine = await Engine3D.init();
        const scene = new Scene3D();
        const camera = CameraUtil.createCamera3DObject(scene);
        camera.perspective(45, engine.aspect, 0.1, 500);
        camera.object3D.addComponent(HoverCameraController).setCamera(20, -35, 40);

        const material = new LitMaterial();
        // Baked light is diffuse light: a metal (the default metallic is 1) has no diffuse side to show it.
        material.roughness = 1; material.metallic = 0;
        material.baseMap = await this.texture(engine, 256, (g, s) => {
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
                g.fillStyle = (x + y) % 2 ? '#d8d8d8' : '#9a9a9a';
                g.fillRect(x * s / 8, y * s / 8, s / 8, s / 8);
            }
        });
        const lightMap = await this.texture(engine, 512, (g, s) => {
            g.fillStyle = '#05060a';
            g.fillRect(0, 0, s, s);
            g.globalCompositeOperation = 'lighter';
            const pool = (x: number, y: number, r: number, color: string) => {
                const gradient = g.createRadialGradient(x * s, y * s, 0, x * s, y * s, r * s);
                gradient.addColorStop(0, color);
                gradient.addColorStop(1, 'rgba(0,0,0,0)');
                g.fillStyle = gradient;
                g.fillRect(0, 0, s, s);
            };
            pool(0.28, 0.3, 0.3, 'rgba(255,190,110,1)');
            pool(0.72, 0.35, 0.26, 'rgba(110,170,255,1)');
            pool(0.5, 0.75, 0.3, 'rgba(160,255,170,0.9)');
        });
        material.lightMap = lightMap;

        const floor = new Object3D();
        const renderer = floor.addComponent(MeshRenderer);
        renderer.geometry = new PlaneGeometry(40, 40);
        renderer.material = material;
        scene.addChild(floor);

        // A box with the same bake, to show it is per mesh UV, not projected.
        const boxMaterial = new LitMaterial();
        boxMaterial.baseColor = new Color(0.9, 0.9, 0.9); boxMaterial.roughness = 1; boxMaterial.metallic = 0;
        boxMaterial.lightMap = lightMap;
        const box = new Object3D();
        const boxRenderer = box.addComponent(MeshRenderer);
        boxRenderer.geometry = new BoxGeometry(6, 6, 6);
        boxRenderer.material = boxMaterial;
        box.y = 3;
        scene.addChild(box);

        const view = new View3D();
        view.scene = scene; view.camera = camera;
        engine.startRenderView(view);

        GUIHelp.init();
        const state = { lightMap: true, intensity: 1 };
        const f = GUIHelp.addFolder('light map');
        f.add(state, 'lightMap').onChange((on: boolean) => { material.lightMap = on ? lightMap : null; boxMaterial.lightMap = on ? lightMap : null; });
        // compiled into the shader: every step of the slider builds a pipeline
        f.add(state, 'intensity', 0, 3, 0.25).onChange((v: number) => { material.lightMapIntensity = v; boxMaterial.lightMapIntensity = v; });
        f.open();
    }

    private async texture(engine: Engine3D, size: number, paint: (g: CanvasRenderingContext2D, size: number) => void): Promise<BitmapTexture2D> {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        paint(canvas.getContext('2d')!, size);
        const texture = new BitmapTexture2D(true, engine.context3D);
        texture.source = await createImageBitmap(canvas);
        return texture;
    }
}

new Sample_LightMap().run();
