import { Stats } from '@orillusion/stats'
import { Engine3D, Scene3D, CameraUtil, HoverCameraController, Object3D, LitMaterial, DirectLight, View3D, Color, SkyRenderer, SolidColorSky, Vector3 } from '@orillusion/core';
import { ClusterMesh, ClusterRenderer, buildClusterMeshInWorker } from '@orillusion/cluster';

// One large model, of which only what the camera passes is fetched: a landscape, built
// and written to a file in the page, then opened as a server would hand it out, stretch
// by stretch. The camera flies low over it; the label tells how much of the file that took.
// Parameters: ?nu=1024 (the landscape has 2 * nu * nu triangles: two million, which take
// some twenty seconds to build), ?mode=whole (read the whole file first, to compare),
// ?fly=0 (stand still and look around with the mouse), ?latency=30 (milliseconds a
// request takes), ?threshold=1 (error allowed, in pixels), ?page=8192 (triangles a page),
// ?budget=0 (megabytes the pages may take before those out of use are let go of; 0 for no limit).
export class Sample_ClusterTerrain {
    scene: Scene3D;

    async run() {
        const top: any = window.parent ?? window;
        top.__benchReady = (window as any).__benchReady = false;
        const query = new URLSearchParams(top.location.search);
        const nu = Number(query.get('nu') ?? 1024);
        const whole = query.get('mode') === 'whole';
        const fly = query.get('fly') !== '0';
        const latency = Number(query.get('latency') ?? 30);
        const threshold = Number(query.get('threshold') ?? 1);
        const pageTriangles = Number(query.get('page') ?? 8192);
        const budget = Number(query.get('budget') ?? 0);

        const engine = await Engine3D.init({ setting: { pick: { enable: false }, shadow: { enable: false } } as any });
        this.scene = new Scene3D();
        this.scene.addComponent(Stats);
        this.scene.addComponent(SkyRenderer).map = new SolidColorSky(new Color(0.55, 0.7, 0.9, 1), engine.context3D);
        const camera = CameraUtil.createCamera3D(null, this.scene);
        camera.perspective(60, engine.aspect, 0.5, 6000);
        const size = 2000;
        if (!fly) {
            const controller = camera.object3D.addComponent(HoverCameraController);
            controller.setCamera(35, -20, 300);
            controller.maxDistance = 4000;
        }
        const lightObj = new Object3D();
        lightObj.rotationX = 40; lightObj.rotationY = 60;
        lightObj.addComponent(DirectLight).intensity = 3;
        this.scene.addChild(lightObj);
        const view = new View3D();
        view.scene = this.scene;
        view.camera = camera;
        engine.startRenderView(view);

        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;left:8px;bottom:8px;padding:6px 10px;background:rgba(0,0,0,.6);color:#fff;font:12px monospace;white-space:pre;z-index:10';
        document.body.appendChild(label);
        label.textContent = `building a landscape of ${(nu * nu * 2).toLocaleString()} triangles…`;
        await new Promise(r => setTimeout(r, 50));

        let started = performance.now();
        const worker = new Worker(new URL('../../packages/cluster/worker.ts', import.meta.url), { type: 'module' });
        const built = await buildClusterMeshInWorker(worker, Sample_ClusterTerrain.model(nu, size), { transfer: true });
        worker.terminate();
        const buildSeconds = (performance.now() - started) / 1000;
        label.textContent = 'writing the file…';
        await new Promise(r => setTimeout(r, 50));
        const file = new Blob([await built.serialize({ pageTriangles })]);

        // The file as a server that answers requests for a range would hand it out.
        let requests = 0;
        started = performance.now();
        const read = async (from: number, to: number) => {
            requests++;
            if (latency > 0) await new Promise(r => setTimeout(r, latency));
            return new Uint8Array(await file.slice(from, to).arrayBuffer());
        };
        const mesh = whole ? await ClusterMesh.parse(await file.arrayBuffer()) : await ClusterMesh.open(read);
        const firstPicture = (performance.now() - started) / 1000;
        if (budget > 0) mesh.memoryBudget = budget * 1048576;

        const material = new LitMaterial();
        material.baseColor = new Color(0.55, 0.6, 0.4, 1); material.roughness = 0.9; material.metallic = 0;
        const holder = new Object3D();
        const renderer = holder.addComponent(ClusterRenderer);
        renderer.clusterMesh = mesh;
        renderer.material = material;
        renderer.errorThreshold = threshold;
        renderer.maxDrawnClusters = 1 << 17;
        this.scene.addChild(holder);

        if (fly) {
            // Round the middle, a little above the ground, looking ahead.
            const at = new Vector3(), ahead = new Vector3();
            const place = (angle: number, out: Vector3) => {
                const x = Math.cos(angle) * size * 0.3, z = Math.sin(angle * 2) * size * 0.2;
                out.set(x, Sample_ClusterTerrain.height(x, z) + 12, z);
            };
            const step = () => {
                const angle = performance.now() / 1000 * 0.05;
                place(angle, at);
                place(angle + 0.08, ahead);
                ahead.y = at.y - 4;
                camera.lookAt(at, ahead);
                requestAnimationFrame(step);
            };
            step();
        }

        const megabytes = (bytes: number) => (bytes / 1048576).toFixed(2) + ' MB';
        const head = `${built.triangleCount.toLocaleString()} triangles in ${built.clusterCount} clusters, built in ${buildSeconds.toFixed(1)} s; a file of ${megabytes(file.size)} in ${mesh.pageCount} pages\n`
            + `first picture ${firstPicture.toFixed(2)} s after opening it\n`;
        const report = async () => {
            const stats = await renderer.readStats();
            const fetched = whole ? '' : `fetched: ${megabytes(mesh.loadedBytes)} (${Math.round(mesh.loadedBytes / file.size * 100)} %) in ${requests} requests, unpacked in ${(mesh.unpackMilliseconds / Math.max(1, mesh.loadedPages + mesh.releasedPages)).toFixed(1)} ms a page\n`
                + `held: ${mesh.loadedPages} pages, ${megabytes(mesh.loadedMemory)}` + (mesh.releasedPages ? `; ${mesh.releasedPages} let go of` : '') + '\n';
            const drawn = stats ? `drawn: ${stats.clusters.toLocaleString()} clusters, ${stats.triangles.toLocaleString()} triangles` + (stats.waiting ? `, ${stats.waiting} waiting for finer ones` : '') : '';
            label.textContent = head + fetched + drawn;
            // what `npm run bench` prints next to the frame time
            top.__benchNote = (window as any).__benchNote = (fetched + drawn).replace(/\n/g, '; ');
            top.__benchReady = (window as any).__benchReady = true;
        };
        setTimeout(report, 1500);
        setInterval(report, 500);
    }

    /** How high the ground is at a place. */
    static height(x: number, z: number): number {
        return 70 * Math.sin(x * 0.004) * Math.cos(z * 0.003) + 22 * Math.sin(x * 0.013 + z * 0.011) + 6 * Math.sin(x * 0.05) * Math.sin(z * 0.043)
            + 1.5 * Math.sin(x * 0.21 + 1) * Math.sin(z * 0.17) + 0.35 * Math.sin(x * 0.9) * Math.sin(z * 0.8 + 2);
    }

    /** A square of ground, `size` along each side: `2 * nu * nu` triangles. */
    static model(nu: number, size: number) {
        const count = (nu + 1) * (nu + 1), height = Sample_ClusterTerrain.height;
        const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), uvs = new Float32Array(count * 2);
        const indices = new Uint32Array(nu * nu * 6);
        let k = 0;
        for (let i = 0; i <= nu; i++) for (let j = 0; j <= nu; j++, k++) {
            const x = (i / nu - 0.5) * size, z = (j / nu - 0.5) * size, y = height(x, z);
            positions[k * 3] = x; positions[k * 3 + 1] = y; positions[k * 3 + 2] = z;
            const dx = height(x + 0.05, z) - y, dz = height(x, z + 0.05) - y;
            const l = Math.hypot(dx, 0.05, dz);
            normals[k * 3] = -dx / l; normals[k * 3 + 1] = 0.05 / l; normals[k * 3 + 2] = -dz / l;
            uvs[k * 2] = x / 20; uvs[k * 2 + 1] = z / 20;
        }
        k = 0;
        for (let i = 0; i < nu; i++) for (let j = 0; j < nu; j++) {
            const p = i * (nu + 1) + j, q = p + nu + 1;
            indices[k++] = p; indices[k++] = p + 1; indices[k++] = q;
            indices[k++] = p + 1; indices[k++] = q + 1; indices[k++] = q;
        }
        return { positions, normals, uvs, indices };
    }
}
