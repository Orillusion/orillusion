import { Stats } from '@orillusion/stats'
import {
    Engine3D, Scene3D, CameraUtil, HoverCameraController, Object3D, MeshRenderer, LitMaterial, DirectLight, View3D, Color, SkyRenderer, SolidColorSky,
    PlaneGeometry, ColliderComponent, PointerEvent3D,
} from '@orillusion/core';
import { ClusterBuilder, ClusterMesh, ClusterRenderer } from '@orillusion/cluster';
import { Sample_ClusterLOD } from './Sample_ClusterLOD';

// A cluster mesh as an application gets it: a file that arrives over the network, with
// several materials, and instances one can tell apart.
//
// The model is built and written to a file in the page, then read back at the speed of a
// slow connection: it is drawn from the first page on and gets finer as the rest arrives.
// Click an instance to mark it; click it again with shift to hide it.
// Parameters: ?kbps=300 (speed of the connection, kilobytes a second; 0 for no limit),
// ?nu=362 (the model has nu * nu triangles), ?instances=400, ?demand=1 (fetch the finer
// levels only when the camera comes close enough to need them: zoom in and watch).
export class Sample_ClusterModel {
    scene: Scene3D;

    async run() {
        const top: any = window.parent ?? window;
        const query = new URLSearchParams(top.location.search);
        const kbps = Number(query.get('kbps') ?? 300);
        const nu = Number(query.get('nu') ?? 362);
        const instances = Number(query.get('instances') ?? 400);
        const demand = query.get('demand') === '1';

        const engine = await Engine3D.init({ setting: { pick: { enable: true, mode: 'pixel' }, shadow: { enable: false } } as any });
        this.scene = new Scene3D();
        this.scene.addComponent(Stats);
        this.scene.addComponent(SkyRenderer).map = new SolidColorSky(new Color(0.55, 0.7, 0.9, 1), engine.context3D);

        const side = Math.ceil(Math.sqrt(instances)), spacing = 4.5;
        const camera = CameraUtil.createCamera3D(null, this.scene);
        camera.perspective(60, engine.aspect, 0.2, 3000);
        const controller = camera.object3D.addComponent(HoverCameraController);
        controller.setCamera(35, -25, 14);
        controller.maxDistance = 2000;

        const lightObj = new Object3D();
        lightObj.rotationX = 50; lightObj.rotationY = 60;
        lightObj.addComponent(DirectLight).intensity = 3;
        this.scene.addChild(lightObj);

        const floorObj = new Object3D();
        const floor = floorObj.addComponent(MeshRenderer);
        floor.geometry = new PlaneGeometry(side * spacing * 1.2, side * spacing * 1.2);
        const ground = new LitMaterial();
        ground.baseColor = new Color(0.45, 0.47, 0.42, 1); ground.roughness = 0.95; ground.metallic = 0;
        floor.material = ground;
        floorObj.y = -0.75;
        this.scene.addChild(floorObj);

        const view = new View3D();
        view.scene = this.scene;
        view.camera = camera;
        engine.startRenderView(view);

        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;left:8px;bottom:8px;padding:6px 10px;background:rgba(0,0,0,.6);color:#fff;font:12px monospace;white-space:pre;z-index:10';
        document.body.appendChild(label);
        label.textContent = 'building the model…';
        await new Promise(r => setTimeout(r, 50));

        // The model, in three materials around the ring, as a file.
        const model = Sample_ClusterLOD.model(nu, nu >> 1);
        const triangles = model.indices.length / 3;
        const materialOf = new Uint8Array(triangles);
        for (let t = 0; t < triangles; t++) materialOf[t] = Math.floor(t / triangles * 3);
        const built = ClusterBuilder.build({ ...model, materials: materialOf, materialNames: ['clay', 'brass', 'jade'] });
        const file = new Uint8Array(await built.serialize());
        const arrays = built.vertices.byteLength + built.indices.byteLength + built.clusters.byteLength;

        // The file, at the speed of the connection.
        let sent = 0;
        const started = performance.now();
        const stream = new ReadableStream<Uint8Array>({
            async pull(feed) {
                if (kbps > 0) await new Promise(r => setTimeout(r, 100));
                const until = kbps > 0 ? Math.min(file.length, Math.ceil((performance.now() - started) * kbps * 1.024)) : file.length;
                if (until > sent) feed.enqueue(file.slice(sent, until));
                sent = Math.max(sent, until);
                if (sent >= file.length) feed.close();
            },
        });
        // Or stretch by stretch, as a server answers requests for a range.
        const mesh = demand ? await ClusterMesh.open(async (from, to) => {
            const bytes = file.slice(from, to);
            if (kbps > 0) await new Promise(r => setTimeout(r, 30 + bytes.length / (kbps * 1.024)));
            sent += bytes.length;
            return bytes;
        }) : await ClusterMesh.fromStream(stream);
        const firstPicture = performance.now() - started;

        const lit = (r: number, g: number, b: number, roughness: number, metallic: number) => {
            const material = new LitMaterial();
            material.baseColor = new Color(r, g, b, 1); material.roughness = roughness; material.metallic = metallic;
            return material;
        };
        const holder = new Object3D();
        const renderer = holder.addComponent(ClusterRenderer);
        renderer.clusterMesh = mesh;
        // One material for each name of the mesh, in its order.
        renderer.materials = [lit(0.8, 0.45, 0.3, 0.8, 0), lit(0.9, 0.7, 0.3, 0.35, 1), lit(0.25, 0.65, 0.45, 0.5, 0)];
        const matrices = new Float32Array(instances * 16);
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (let i = 0; i < instances; i++) {
            const angle = random() * Math.PI * 2, size = 0.8 + random() * 0.5, o = i * 16;
            const cos = Math.cos(angle) * size, sin = Math.sin(angle) * size;
            matrices[o] = cos; matrices[o + 2] = -sin; matrices[o + 5] = size; matrices[o + 8] = sin; matrices[o + 10] = cos; matrices[o + 15] = 1;
            matrices[o + 12] = (i % side - side / 2 + 0.5) * spacing;
            matrices[o + 14] = (Math.floor(i / side) - side / 2 + 0.5) * spacing;
        }
        renderer.setInstances(matrices);
        // What the engine picks is the object; the renderer tells which instance it was.
        holder.addComponent(ColliderComponent);
        this.scene.addChild(holder);

        let marked = -1, picked = 'click an instance to mark it, shift-click the marked one to hide it';
        view.pickFire.addEventListener(PointerEvent3D.PICK_CLICK, (e: PointerEvent3D) => {
            if (e.target !== holder) return;
            const instance = renderer.instanceAt(e.data.worldPos);
            if (instance < 0) return;
            if (e.shiftKey && instance === marked) {
                renderer.setInstanceVisible(instance, false);
                picked = `instance ${instance} hidden`;
                marked = -1;
                return;
            }
            if (marked >= 0) renderer.setInstanceColor(marked, 1, 1, 1);
            renderer.setInstanceColor(instance, 1, 0.25, 0.25);
            marked = instance;
            picked = `instance ${instance} marked`;
        }, this);

        const megabytes = (bytes: number) => (bytes / 1048576).toFixed(2) + ' MB';
        let complete = 0;
        mesh.whenComplete.then(() => complete = performance.now() - started, () => picked = 'the file broke off');
        const report = async () => {
            const stats = await renderer.readStats();
            label.textContent = `${triangles.toLocaleString()} triangles: ${megabytes(file.length)} as a file, ${megabytes(arrays)} as arrays\n`
                + `first picture after ${(firstPicture / 1000).toFixed(1)} s, `
                + (complete ? `all of it after ${(complete / 1000).toFixed(1)} s` : `${Math.round(mesh.progress * 100)} % there`)
                + (demand ? `, ${megabytes(sent)} fetched on demand` : '') + '\n'
                + (stats ? `drawn: ${stats.clusters.toLocaleString()} clusters, ${stats.triangles.toLocaleString()} triangles\n` : '')
                + picked;
        };
        setInterval(report, 250);
    }
}
