import { test, end } from '../util'
import {
    BoxGeometry, CameraUtil, Color, DirectLight, Engine3D, HairMaterial, LambertMaterial, LitMaterial, LitSSSShader, Material,
    MeshRenderer, Object3D, ReflectionMaterial, Scene3D, SoftParticleMaterial, SphereGeometry, UnLitMaterial, Vector3, View3D,
} from '@orillusion/core';
import { captureGrid, createVisualEngine, settle } from '../visual/VisualHarness';

// Every material that can be put on a mesh is created, drawn for a few frames in a lit scene
// with shadows, and has to leave a picture without a GPU error. A material that stops
// compiling shows up here and not in an application.

const EXTENSION_MAPS = ['sheenColorMap', 'sheenRoughnessMap', 'iridescenceMap', 'iridescenceThicknessMap', 'specularMap', 'specularColorMap', 'anisotropyMap'];

const MATERIALS: { [name: string]: (engine: Engine3D) => any } = {
    LitMaterial: () => new LitMaterial(),
    UnLitMaterial: () => new UnLitMaterial(),
    LambertMaterial: () => new LambertMaterial(),
    // Every glTF extension map at once, next to shadows and the environment: the most sampled
    // textures a lit pipeline binds short of transmission. See the limit check below.
    'LitMaterial with every extension map': (engine) => {
        const m = new LitMaterial();
        m.sheenColor = new Color(1, 0.5, 0.5, 1); m.sheenRoughness = 0.5; m.iridescence = 1; m.anisotropy = 1;
        for (const name of EXTENSION_MAPS) (m as any)[name] = engine.res.whiteTexture;
        return m;
    },
    HairMaterial: () => new HairMaterial(),
    // what the prefab loader builds for a material that names this shader
    LitSSSShader: () => { const m = new Material(); m.shader = new LitSSSShader(); return m; },
    ReflectionMaterial: () => new ReflectionMaterial(),
    SoftParticleMaterial: () => new SoftParticleMaterial(),
};

for (const name in MATERIALS) {
    await test(`${name} renders`, async () => {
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

            const floor = new Object3D();
            const floorRenderer = floor.addComponent(MeshRenderer);
            floorRenderer.geometry = new BoxGeometry(20, 0.2, 20);
            const floorMaterial = new LitMaterial();
            floorMaterial.baseColor = new Color(0.2, 0.3, 0.6, 1);
            floorRenderer.material = floorMaterial;
            floor.y = -0.1;
            scene.addChild(floor);

            engine.startRenderView(view);
            await settle(engine, 4);
            const before = await captureGrid(engine, view);

            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = new SphereGeometry(1, 24, 24);
            mr.material = MATERIALS[name](engine);
            o.y = 1.2;
            scene.addChild(o);
            await settle(engine, 10);
            if (errors.length) throw new Error(`${errors.length} GPU errors, first: ${errors[0]}`);
            // WebGPU guarantees 16 sampled textures per shader stage; phones often offer no more.
            for (const pass of (mr.material.shader as any).getDefaultShaders()) {
                const textures: string[] = [];
                for (const group of pass.shaderReflection.groups) for (const v of group || []) if (v && /texture/.test(v.varType + ' ' + v.dataType)) textures.push(v.varName);
                if (textures.length > 16) throw new Error(`${textures.length} sampled textures: ${textures.join(' ')}`);
                if (name.includes('extension') && textures.length < 16) throw new Error(`expected the extension maps to be bound, got ${textures.join(' ')}`);
            }
            const after = await captureGrid(engine, view);
            let changed = 0;
            for (let i = 0; i < after.grid.length; i++) changed = Math.max(changed, Math.abs(after.grid[i] - before.grid[i]));
            if (changed < 0.02) throw new Error(`the mesh does not show (largest change ${changed.toFixed(4)})`);
        } finally {
            (engine.context3D.device as any).removeEventListener('uncapturederror', onError);
            engine.dispose();
        }
    })
}

setTimeout(end, 500)
