import { Stats } from '@orillusion/stats'
import {
    Engine3D, Scene3D, CameraUtil, HoverCameraController, Object3D, MeshRenderer, LitMaterial, DirectLight, View3D, Color, SkyRenderer, SolidColorSky,
    GeometryBase, VertexAttributeName, InstanceDrawComponent, PlaneGeometry, BoxGeometry,
} from '@orillusion/core';
import { ClusterRenderer, buildClusterMeshInWorker } from '@orillusion/cluster';

// Cluster level of detail: one detailed model, many instances, each drawn piece by piece at
// the detail its size on screen asks for.
//   ?mode=cluster    (default) ClusterRenderer
//   ?mode=instanced  the same model through InstanceDrawComponent: every triangle of every
//                    instance in view, to compare (use fewer instances or a smaller model)
// Other parameters: ?instances=2500, ?nu=362 (the model has nu * nu triangles: 362 is 130 000,
// 1024 a million, which takes some twenty seconds to build), ?threshold=1 (error allowed, in pixels), ?shadow=1,
// ?walls=1 (a wall after every fourth row, and the camera low: most instances are behind one),
// ?occlusion=0 (draw what is hidden behind the walls and other instances as well).
export class Sample_ClusterLOD {
    scene: Scene3D;

    async run() {
        const top: any = window.parent ?? window;
        top.__benchReady = (window as any).__benchReady = false;
        const query = new URLSearchParams(top.location.search);
        const mode = query.get('mode') === 'instanced' ? 'instanced' : 'cluster';
        const instances = Number(query.get('instances') ?? 2500);
        const nu = Number(query.get('nu') ?? 362);
        const threshold = Number(query.get('threshold') ?? 1);
        const shadow = query.get('shadow') === '1';
        const walls = query.get('walls') === '1';

        const engine = await Engine3D.init({ setting: { pick: { enable: false }, shadow: { enable: shadow } } as any });
        this.scene = new Scene3D();
        this.scene.addComponent(Stats);
        this.scene.addComponent(SkyRenderer).map = new SolidColorSky(new Color(0.55, 0.7, 0.9, 1), engine.context3D);

        const side = Math.ceil(Math.sqrt(instances)), spacing = 4.5;
        const camera = CameraUtil.createCamera3D(null, this.scene);
        camera.perspective(60, engine.aspect, 0.5, 6000);
        const controller = camera.object3D.addComponent(HoverCameraController);
        controller.setCamera(walls ? 0 : 35, walls ? -7 : -18, Math.min(side * spacing * 0.45, 400));
        controller.maxDistance = 5000;

        const lightObj = new Object3D();
        lightObj.rotationX = 50; lightObj.rotationY = 60;
        const light = lightObj.addComponent(DirectLight);
        light.intensity = 3;
        light.castShadow = shadow;
        this.scene.addChild(lightObj);

        const floorObj = new Object3D();
        const floor = floorObj.addComponent(MeshRenderer);
        floor.geometry = new PlaneGeometry(side * spacing * 1.2, side * spacing * 1.2);
        const ground = new LitMaterial();
        ground.baseColor = new Color(0.45, 0.47, 0.42, 1); ground.roughness = 0.95; ground.metallic = 0;
        floor.material = ground;
        floor.castShadow = false;
        floorObj.y = -0.75;
        this.scene.addChild(floorObj);

        if (walls) {
            const brick = new LitMaterial();
            brick.baseColor = new Color(0.6, 0.5, 0.42, 1); brick.roughness = 0.9; brick.metallic = 0;
            const geometry = new BoxGeometry(side * spacing, 4.5, 0.3);
            for (let row = 4; row < side; row += 4) {
                const wallObj = new Object3D();
                const wall = wallObj.addComponent(MeshRenderer);
                wall.geometry = geometry;
                wall.material = brick;
                wall.castShadow = shadow;
                wallObj.y = 1.5; wallObj.z = (row - side / 2) * spacing;
                this.scene.addChild(wallObj);
            }
        }

        const view = new View3D();
        view.scene = this.scene;
        view.camera = camera;
        engine.startRenderView(view);

        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;left:8px;bottom:8px;padding:6px 10px;background:rgba(0,0,0,.6);color:#fff;font:12px monospace;white-space:pre;z-index:10';
        document.body.appendChild(label);
        label.textContent = `building a model of ${(nu * (nu >> 1) * 2).toLocaleString()} triangles…`;
        await new Promise(r => setTimeout(r, 50));

        const model = Sample_ClusterLOD.model(nu, nu >> 1);
        const material = new LitMaterial();
        material.baseColor = new Color(0.85, 0.6, 0.35, 1); material.roughness = 0.6; material.metallic = 0;

        // The instances: a field of them, each turned and sized a little differently.
        const matrices = new Float32Array(instances * 16);
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        for (let i = 0; i < instances; i++) {
            const angle = random() * Math.PI * 2, size = 0.8 + random() * 0.5, o = i * 16;
            const cos = Math.cos(angle) * size, sin = Math.sin(angle) * size;
            // turned about y, column by column
            matrices[o] = cos; matrices[o + 2] = -sin; matrices[o + 5] = size; matrices[o + 8] = sin; matrices[o + 10] = cos; matrices[o + 15] = 1;
            matrices[o + 12] = (i % side - side / 2 + 0.5) * spacing;
            matrices[o + 14] = (Math.floor(i / side) - side / 2 + 0.5) * spacing;
        }

        const holder = new Object3D();
        let renderer: ClusterRenderer | null = null;
        const start = performance.now();
        if (mode === 'cluster') {
            // Built in a worker: a million triangles take a while, and the page stays alive.
            const worker = new Worker(new URL('../../packages/cluster/worker.ts', import.meta.url), { type: 'module' });
            const mesh = await buildClusterMeshInWorker(worker, model);
            worker.terminate();
            renderer = holder.addComponent(ClusterRenderer);
            renderer.clusterMesh = mesh;
            renderer.material = material;
            renderer.errorThreshold = threshold;
            renderer.castShadow = shadow;
            renderer.occlusionCulling = query.get('occlusion') !== '0';
            renderer.maxDrawnClusters = 1 << 18;
            renderer.setInstances(matrices);
            label.textContent = `${mesh.triangleCount.toLocaleString()} triangles in ${mesh.clusterCount} clusters, ${mesh.levels} levels, built in ${((performance.now() - start) / 1000).toFixed(1)} s`;
        } else {
            const geometry = new GeometryBase();
            geometry.setIndices(model.indices);
            geometry.setAttribute(VertexAttributeName.position, model.positions);
            geometry.setAttribute(VertexAttributeName.normal, model.normals);
            geometry.setAttribute(VertexAttributeName.uv, model.uvs);
            geometry.setAttribute(VertexAttributeName.TEXCOORD_1, model.uvs);
            geometry.addSubGeometry({ indexStart: 0, indexCount: model.indices.length, vertexStart: 0, vertexCount: 0, firstStart: 0, index: 0, topology: 0 });
            for (let i = 0; i < instances; i++) {
                const o = new Object3D();
                const mr = o.addComponent(MeshRenderer);
                mr.geometry = geometry;
                mr.material = material;
                mr.castShadow = shadow;
                const r = matrices.subarray(i * 16, i * 16 + 16);
                o.x = r[12]; o.z = r[14];
                o.rotationY = Math.atan2(r[8], r[0]) * 180 / Math.PI; // the same turn, as the engine counts it
                o.scaleX = o.scaleY = o.scaleZ = Math.hypot(r[0], r[1], r[2]);
                holder.addChild(o);
            }
            holder.addComponent(InstanceDrawComponent);
        }
        this.scene.addChild(holder);

        const total = model.indices.length / 3 * instances;
        const head = label.textContent && mode === 'cluster' ? label.textContent + '\n' : '';
        const report = async () => {
            if (renderer) {
                const stats = await renderer.readStats();
                if (stats) label.textContent = `${head}${instances.toLocaleString()} instances = ${total.toLocaleString()} triangles\ndrawn: ${stats.clusters.toLocaleString()} clusters, ${stats.triangles.toLocaleString()} triangles`
                    + (stats.occludedInstances || stats.occludedClusters ? `, hidden: ${stats.occludedInstances.toLocaleString()} instances and ${stats.occludedClusters.toLocaleString()} clusters` : '')
                    + (stats.wanted > stats.clusters ? `  (${(stats.wanted - stats.clusters).toLocaleString()} clusters did not fit)` : '');
            } else {
                label.textContent = `${instances.toLocaleString()} instances = ${total.toLocaleString()} triangles, all of those in view drawn`;
            }
            // what `npm run bench` prints next to the frame time
            if (renderer) top.__benchNote = (window as any).__benchNote = label.textContent!.split('\n').pop();
            top.__benchReady = (window as any).__benchReady = true;
        };
        setTimeout(report, 1500);
        setInterval(report, 1000);
    }

    /** A closed, knobbly ring: `nu * nv * 2` triangles. */
    static model(nu: number, nv: number) {
        const count = (nu + 1) * (nv + 1);
        const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
        const indices = new Uint32Array(nu * nv * 6);
        const at = (u: number, v: number, out: number[]) => {
            const r = 0.42 * (1 + 0.12 * Math.sin(u * 9) * Math.cos(v * 5) + 0.04 * Math.sin(u * 37 + v * 23) + 0.015 * Math.sin(u * 151) * Math.sin(v * 97));
            const R = 1 + 0.1 * Math.sin(u * 3);
            out[0] = (R + r * Math.cos(v)) * Math.cos(u); out[1] = r * Math.sin(v) + 0.15 * Math.sin(u * 2); out[2] = (R + r * Math.cos(v)) * Math.sin(u);
        };
        const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0], e = 1e-3;
        let k = 0;
        for (let i = 0; i <= nu; i++) for (let j = 0; j <= nv; j++, k++) {
            const u = (i % nu) / nu * Math.PI * 2, v = (j % nv) / nv * Math.PI * 2;
            at(u, v, a); at(u + e, v, b); at(u, v + e, c);
            positions.set(a, k * 3);
            const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
            let nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux;
            const l = Math.hypot(nx, ny, nz) || 1;
            normals[k * 3] = nx / l; normals[k * 3 + 1] = ny / l; normals[k * 3 + 2] = nz / l;
            uvs[k * 2] = i / nu * 8; uvs[k * 2 + 1] = j / nv * 4;
        }
        k = 0;
        for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
            const p = i * (nv + 1) + j, q = p + nv + 1;
            indices[k++] = p; indices[k++] = p + 1; indices[k++] = q;
            indices[k++] = p + 1; indices[k++] = q + 1; indices[k++] = q;
        }
        return { positions, normals, uvs, indices };
    }
}
