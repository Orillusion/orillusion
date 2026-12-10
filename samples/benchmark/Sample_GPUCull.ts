import { GUIHelp } from '@orillusion/debug/GUIHelp';
import { Stats } from '@orillusion/stats'
import { BoxGeometry, Engine3D, Scene3D, CameraUtil, HoverCameraController, Object3D, MeshRenderer, LitMaterial, DirectLight, View3D, Color, SphereGeometry, GPUCullPass, SkyRenderer, SolidColorSky } from '@orillusion/core';

// GPU-driven culling benchmark: a large field of high-poly spheres around the
// camera, most of them outside the view. Compare
//   ?gpuCull=1    (default) GPUCullPass + drawIndexedIndirect from cached bundles: culled meshes cost
//                 no vertex work and no draw is recorded per frame
//   ?gpuCull=0    every mesh is submitted and clipped by the GPU
//   ?bundles=0    with gpuCull: record the indirect draws every frame instead
//   ?occlusion=1  with gpuCull: also cull what the previous frame's depth hides (Hi-Z). Four
//                 walls are added around the camera, hiding most of what is in view; they are
//                 also added with ?walls=1 alone, to compare.
// Other parameters: ?count=20000 (number of spheres), ?segments=48 (sphere tessellation).
export class Sample_GPUCull {
    scene: Scene3D;
    info = { gpuCull: '', occlusion: '', meshes: 0, visible: 0, triangles: '' };

    async run() {
        const query = new URLSearchParams((window.parent ?? window).location.search);
        const gpuCull = query.get('gpuCull') !== '0';
        const count = Number(query.get('count') ?? 20000);
        const segments = Number(query.get('segments') ?? 48);
        const occlusion = gpuCull && query.get('occlusion') === '1';
        const bundles = query.get('bundles') !== '0';
        const walls = occlusion || query.get('walls') === '1';

        const engine = await Engine3D.init({
            setting: {
                pick: { enable: false },
                shadow: { enable: false },
                render: { gpuCull, gpuCullOcclusion: occlusion, gpuCullBundles: bundles },
            },
        });

        this.scene = new Scene3D();
        this.scene.addComponent(Stats);
        this.scene.addComponent(SkyRenderer).map = new SolidColorSky(new Color(0.5, 0.65, 0.9, 1), engine.context3D);

        const camera = CameraUtil.createCamera3D(null, this.scene);
        camera.perspective(60, engine.aspect, 1, 3000);
        // The camera sits in the middle of the field, so only about 1/8 of it is in view.
        camera.object3D.addComponent(HoverCameraController).setCamera(30, -10, 5);

        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = 60;
        lightObj.addComponent(DirectLight).intensity = 3;
        this.scene.addChild(lightObj);

        const view = new View3D();
        view.scene = this.scene;
        view.camera = camera;
        engine.startRenderView(view);

        // One geometry, a few materials: the cost is in the vertices, not in state changes.
        const geometry = new SphereGeometry(1.2, segments, segments);
        const colors = [[0.9, 0.35, 0.25], [0.3, 0.75, 0.4], [0.25, 0.5, 0.9], [0.9, 0.75, 0.25]];
        const materials = colors.map(c => {
            const m = new LitMaterial();
            m.baseColor = new Color(c[0], c[1], c[2], 1);
            m.roughness = 0.5; m.metallic = 0.1;
            return m;
        });
        const side = Math.ceil(Math.cbrt(count)), spacing = 6;
        for (let i = 0; i < count; i++) {
            const o = new Object3D();
            const mr = o.addComponent(MeshRenderer);
            mr.geometry = geometry;
            mr.material = materials[i % materials.length];
            mr.castShadow = false;
            o.x = ((i % side) - side / 2 + 0.5) * spacing;
            o.y = ((Math.floor(i / side) % side) - side / 2 + 0.5) * spacing;
            o.z = (Math.floor(i / (side * side)) - side / 2 + 0.5) * spacing;
            this.scene.addChild(o);
        }

        if (walls) {
            // A box of four walls with gaps at the corners, a little away from the camera.
            const wallMaterial = new LitMaterial();
            wallMaterial.baseColor = new Color(0.75, 0.75, 0.78, 1);
            wallMaterial.roughness = 0.8; wallMaterial.metallic = 0;
            const reach = side * spacing / 2;
            for (let i = 0; i < 4; i++) {
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = new BoxGeometry(i % 2 ? 1 : 34, reach * 1.2, i % 2 ? 34 : 1);
                mr.material = wallMaterial;
                mr.castShadow = false;
                o.x = i === 1 ? 21 : i === 3 ? -21 : 0;
                o.z = i === 0 ? 21 : i === 2 ? -21 : 0;
                this.scene.addChild(o);
            }
        }

        this.info.gpuCull = gpuCull ? 'on' : 'off (add ?gpuCull=1)';
        this.info.occlusion = occlusion ? 'on' : gpuCull ? 'off (add ?occlusion=1)' : 'off';
        this.info.meshes = count;
        this.info.triangles = `${(geometry.subGeometries[0].lodLevels[0].indexCount / 3 * count / 1e6).toFixed(1)} M in the scene`;
        GUIHelp.init();
        GUIHelp.addFolder('GPU cull');
        GUIHelp.add(this.info, 'gpuCull');
        GUIHelp.add(this.info, 'occlusion');
        GUIHelp.add(this.info, 'meshes');
        GUIHelp.add(this.info, 'triangles');
        if (gpuCull) GUIHelp.add(this.info, 'visible').listen();
        GUIHelp.open();
        GUIHelp.endFolder();

        if (gpuCull) this.watchVisible(engine, view);
    }

    /** Read the visible-draw counter back twice a second for the GUI. */
    private watchVisible(engine: Engine3D, view: View3D) {
        const device = engine.context3D.device;
        const staging = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        let busy = false;
        setInterval(async () => {
            const counter = view.renderGraph?.getPass<GPUCullPass>('GPUCullPass')?.system?.drawCountBuffer;
            if (busy || !counter || engine.context3D.lost) return;
            busy = true;
            const encoder = device.createCommandEncoder();
            encoder.copyBufferToBuffer(counter.buffer, 0, staging, 0, 4);
            device.queue.submit([encoder.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            this.info.visible = new Uint32Array(staging.getMappedRange())[0];
            staging.unmap();
            busy = false;
        }, 500);
    }
}
