import { ClusterBuilder, ClusterBuildInput, ClusterBuildOptions, ClusterSimplifier } from './ClusterBuilder';
import { ClusterMesh } from './ClusterMesh';

/** The arrays and numbers of a mesh, as they travel between a worker and its page. */
const FIELDS = ['vertices', 'indices', 'clusters', 'maxTriangles', 'triangleCount', 'levels', 'sphere', 'lodSphere', 'min', 'max', 'materialNames'] as const;

/**
 * What {@link buildClusterMeshInWorker} takes besides the options of the builder. The
 * simplifier is not among them: a function does not travel, the worker has its own.
 */
export interface ClusterWorkerOptions extends Omit<ClusterBuildOptions, 'simplifier'> {
    /**
     * Hand the arrays of the input over to the worker instead of copying them: faster,
     * and the page cannot use them afterwards. Default false.
     */
    transfer?: boolean;
}

let nextBuild = 1;

/**
 * Build a cluster mesh off the main thread: {@link ClusterBuilder.build} takes seconds
 * for a model of a million triangles, and a page that runs it stands still that long.
 *
 * The worker runs the module `@orillusion/cluster/worker`; how to start it depends on
 * what bundles the application:
 *
 * ```ts
 * // Vite
 * import ClusterWorker from '@orillusion/cluster/worker?worker';
 * const worker = new ClusterWorker();
 * // webpack 5 and others that follow the pattern
 * const worker = new Worker(new URL('@orillusion/cluster/worker', import.meta.url), { type: 'module' });
 *
 * const mesh = await buildClusterMeshInWorker(worker, { positions, normals, uvs, indices });
 * ```
 *
 * The module simplifies with meshoptimizer, which it brings along; see {@link serveClusterBuilds}
 * for a worker without it.
 *
 * A worker builds one mesh at a time and can be used again; `worker.terminate()` when done.
 */
export function buildClusterMeshInWorker(worker: Worker, input: ClusterBuildInput, options: ClusterWorkerOptions = {}): Promise<ClusterMesh> {
    const { transfer, onProgress, ...build } = options;
    const id = nextBuild++;
    return new Promise<ClusterMesh>((resolve, reject) => {
        const done = () => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
        };
        const onMessage = (event: MessageEvent) => {
            const data = event.data;
            if (!data || data.clusterBuild !== id) return;
            if (data.progress) { onProgress?.(data.progress[0], data.progress[1]); return; }
            done();
            if (data.error) { reject(new Error(data.error)); return; }
            const mesh = new ClusterMesh();
            for (const field of FIELDS) (mesh as any)[field] = data.mesh[field];
            mesh.setComplete();
            resolve(mesh);
        };
        const onError = (event: ErrorEvent) => {
            done();
            reject(new Error(event.message || 'ClusterBuilder: the worker failed'));
        };
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        const buffers: ArrayBuffer[] = [];
        if (transfer) {
            for (const array of [input.positions, input.normals, input.uvs, input.indices, input.materials]) {
                if (ArrayBuffer.isView(array) && array.buffer instanceof ArrayBuffer && !buffers.includes(array.buffer)) buffers.push(array.buffer);
            }
        }
        worker.postMessage({ clusterBuild: id, input, options: build }, buffers);
    });
}

/** What the worker's side decides for every build it runs. */
export interface ClusterServeOptions {
    /**
     * The simplifier of the builds, or the promise of one; the builder's own when missing
     * or when the promise fails (`meshoptSimplifier()` where WebAssembly is not allowed).
     */
    simplifier?: ClusterSimplifier | Promise<ClusterSimplifier>;
}

/**
 * The worker's side of {@link buildClusterMeshInWorker}: answer every request for a build
 * that arrives at `scope`. The module `@orillusion/cluster/worker` calls it, with the
 * simplifier of meshoptimizer; a worker that does other things as well, or wants another
 * simplifier, can call it itself.
 */
export function serveClusterBuilds(scope: any = globalThis, options: ClusterServeOptions = {}): void {
    const ready = Promise.resolve(options.simplifier).catch((): ClusterSimplifier => undefined);
    scope.addEventListener('message', async (event: MessageEvent) => {
        const data = event.data;
        if (!data || !data.clusterBuild) return;
        try {
            const simplifier = await ready;
            const onProgress = (level: number, clusters: number) => scope.postMessage({ clusterBuild: data.clusterBuild, progress: [level, clusters] });
            const built = ClusterBuilder.build(data.input, { ...data.options, simplifier, onProgress });
            const mesh: any = {};
            for (const field of FIELDS) mesh[field] = (built as any)[field];
            const buffers = new Set<ArrayBuffer>();
            for (const field of FIELDS) if (ArrayBuffer.isView(mesh[field])) buffers.add(mesh[field].buffer as ArrayBuffer);
            scope.postMessage({ clusterBuild: data.clusterBuild, mesh }, [...buffers]);
        } catch (error) {
            scope.postMessage({ clusterBuild: data.clusterBuild, error: String((error as any)?.message ?? error) });
        }
    });
}
