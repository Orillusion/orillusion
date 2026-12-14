import { Stats } from '@orillusion/stats'
import {
    Engine3D, Scene3D, CameraUtil, HoverCameraController, Object3D, LitMaterial, DirectLight, View3D, Color, SkyRenderer, SolidColorSky, Vector3,
} from '@orillusion/core';
import { ClusterMesh, ClusterRenderer } from '@orillusion/cluster';

// A cluster mesh file (`.oclm`, made with `orillusion-cluster`) opened from a URL and fetched
// page by page with requests for a range, as the camera needs its detail.
//
// Parameters: ?url=<path of the file on this server> (required), ?instances=1 (a square of
// them), ?threshold=1 (pixels of error), ?budget=0 (megabytes for the pages; 0 keeps them all),
// ?orbit=1 (the camera goes round the model and in and out; 0 to steer it with the mouse),
// ?lightY=210 (where the sun stands, degrees round the vertical), ?distance=3 (with orbit=0: how
// far the camera starts, in radii of the model).
export class Sample_ClusterFile {
    scene: Scene3D;

    async run() {
        const top: any = window.parent ?? window;
        const query = new URLSearchParams(top.location.search);
        const url = query.get('url');
        const instances = Math.max(1, Number(query.get('instances') ?? 1));
        const threshold = Number(query.get('threshold') ?? 1);
        const budget = Number(query.get('budget') ?? 0);
        const orbit = query.get('orbit') !== '0';
        const lightY = Number(query.get('lightY') ?? 210);
        const distance = Number(query.get('distance') ?? 3);

        const label = document.createElement('div');
        label.style.cssText = 'position:fixed;left:8px;bottom:8px;padding:6px 10px;background:rgba(0,0,0,.6);color:#fff;font:12px monospace;white-space:pre;z-index:10';
        document.body.appendChild(label);
        if (!url) {
            label.textContent = 'give the file: ?url=/path/to/model.oclm';
            return;
        }

        const engine = await Engine3D.init({ setting: { pick: { enable: false }, shadow: { enable: false } } as any });
        this.scene = new Scene3D();
        this.scene.addComponent(Stats);
        this.scene.addComponent(SkyRenderer).map = new SolidColorSky(new Color(0.55, 0.7, 0.9, 1), engine.context3D);

        label.textContent = `opening ${url}…`;
        const started = performance.now();
        let requests = 0;
        const fileBytes = Number((await fetch(url, { method: 'HEAD' })).headers.get('content-length') ?? 0);
        const mesh = await ClusterMesh.open(async (from, to) => {
            requests++;
            const answer = await fetch(url, { headers: { Range: `bytes=${from}-${to - 1}` } });
            return new Uint8Array(await answer.arrayBuffer());
        });
        const firstPicture = (performance.now() - started) / 1000;
        if (budget > 0) mesh.memoryBudget = budget * 1048576;

        // Instances in a square, a model's size apart, standing on the ground.
        const [cx, cy, cz, radius] = mesh.sphere;
        const side = Math.ceil(Math.sqrt(instances)), spacing = radius * 2.4;
        const matrices = new Float32Array(instances * 16);
        for (let i = 0; i < instances; i++) {
            const x = (i % side - (side - 1) / 2) * spacing, z = (Math.floor(i / side) - (side - 1) / 2) * spacing;
            matrices.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x - cx, -mesh.min[1], z - cz, 1], i * 16);
        }
        const material = new LitMaterial();
        material.baseColor = new Color(0.78, 0.74, 0.68, 1); material.roughness = 0.6; material.metallic = 0;
        const holder = new Object3D();
        const renderer = holder.addComponent(ClusterRenderer);
        renderer.clusterMesh = mesh;
        renderer.material = material;
        renderer.errorThreshold = threshold;
        renderer.maxDrawnClusters = 1 << 18;
        renderer.setInstances(matrices);
        this.scene.addChild(holder);

        const height = cy - mesh.min[1];
        const camera = CameraUtil.createCamera3D(null, this.scene);
        camera.perspective(50, engine.aspect, radius * 0.002, radius * side * 20);
        if (orbit) {
            // Round the middle model, from a whole view of the square down to a hand's breadth of its surface.
            const eye = new Vector3(), at = new Vector3(0, height, 0);
            const far = radius * (1.5 + side * 1.2);
            const step = () => {
                const t = performance.now() / 1000;
                const near = 0.5 + 0.5 * Math.cos(t * 0.35);
                const distance = radius * 0.35 + (far - radius * 0.35) * near * near;
                eye.set(Math.cos(t * 0.2) * distance, height + distance * 0.25, Math.sin(t * 0.2) * distance);
                camera.lookAt(eye, at);
                requestAnimationFrame(step);
            };
            step();
        } else {
            const controller = camera.object3D.addComponent(HoverCameraController);
            controller.setCamera(30, -15, radius * distance, new Vector3(0, height, 0));
            controller.maxDistance = radius * side * 10;
        }
        const lightObj = new Object3D();
        lightObj.rotationX = 45; lightObj.rotationY = lightY;
        lightObj.addComponent(DirectLight).intensity = 3;
        this.scene.addChild(lightObj);
        const view = new View3D();
        view.scene = this.scene;
        view.camera = camera;
        engine.startRenderView(view);

        const megabytes = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MB';
        const head = `${mesh.triangleCount.toLocaleString()} triangles in ${mesh.levels} levels, ${instances} instance${instances > 1 ? 's' : ''}; `
            + `a file of ${megabytes(fileBytes)} in ${mesh.pageCount} pages; first picture ${firstPicture.toFixed(2)} s after opening it\n`;
        const report = async () => {
            const stats = await renderer.readStats();
            const fetched = `fetched: ${megabytes(mesh.loadedBytes)} (${fileBytes ? Math.round(mesh.loadedBytes / fileBytes * 100) : '?'} %) in ${requests} requests, `
                + `unpacked in ${(mesh.unpackMilliseconds / Math.max(1, mesh.loadedPages + mesh.releasedPages)).toFixed(1)} ms a page\n`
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
}
