import {
    BoundingBox, Camera3D, CameraCullHooks, CameraCulled, ClusterLightingBuffer, Context3D, GeometryBase, Matrix4, MeshRenderer,
    PassType, RTResourceMap, Reference, RenderContext, RendererPassState, StorageGPUBuffer, Time, Vector3, VertexAttributeName, View3D,
    HIZ_PYRAMID,
} from '@orillusion/core';
import { invertAffine } from './ClusterGeometry';
import { ClusterMesh, CLUSTER_STRIDE, CLUSTER_VERTEX_STRIDE } from './ClusterMesh';
import { ClusterCull_cs } from './shader/ClusterCull_cs';
import { ClusterPull } from './shader/ClusterPull';

const CULL_PLAIN = {}, CULL_OCCLUSION = {};

/** The buffers of a mesh on one device, shared by the renderers that draw it. */
interface MeshBuffers {
    /**
     * The vertices and indices of the pages that are there, each page in a stretch of its
     * own; larger buffers when they run out of room. The indices name vertices by where
     * they are in the buffer.
     */
    vertices: GPUBuffer;
    indices: GPUBuffer;
    vertexSpace: Space;
    indexSpace: Space;
    /** Where the vertices and the indices of each page start, or -1 for a page that is not in the buffers. */
    vertexSlot: Int32Array;
    indexSlot: Int32Array;
    /** What the passes of a material are given to hold in place of the buffers; a draw binds the buffers themselves. */
    standIn: StorageGPUBuffer;
    /**
     * The clusters that are there, by the error of their replacement, largest first:
     * {@link TABLE_STRIDE} words each. Another buffer when more are there than it has room
     * for; `generation` tells.
     */
    clusters: GPUBuffer;
    capacity: number;
    generation: number;
    /** Clusters in the table. */
    rows: number;
    /**
     * A word for each page, set by the compute pass: 1 where it drew a cluster for want of
     * the finer ones of that page, 2 where it drew a cluster of that page.
     */
    feedback: GPUBuffer;
    /** Whether the words are being read back. */
    asking: boolean;
    users: number;
    /** The version of the mesh that is in them. */
    version: number;
}

/** Room in a buffer, handed out in stretches and taken back. */
class Space {
    /** The free stretches, in order: where each starts and how long it is. */
    private _free: number[] = [];

    constructor(public capacity: number) {
        this._free.push(0, capacity);
    }

    /** Where a stretch of `length` starts, or -1 when there is no room. */
    public take(length: number): number {
        const free = this._free;
        for (let i = 0; i < free.length; i += 2) {
            if (free[i + 1] < length) continue;
            const at = free[i];
            if (free[i + 1] === length) free.splice(i, 2); else { free[i] += length; free[i + 1] -= length; }
            return at;
        }
        return -1;
    }

    public give(at: number, length: number): void {
        if (!length) return;
        const free = this._free;
        let i = 0;
        while (i < free.length && free[i] < at) i += 2;
        free.splice(i, 0, at, length);
        // One stretch with the neighbour after, and with the one before.
        if (i + 2 < free.length && free[i] + free[i + 1] === free[i + 2]) { free[i + 1] += free[i + 3]; free.splice(i + 2, 2); }
        if (i > 0 && free[i - 2] + free[i - 1] === free[i]) { free[i - 1] += free[i + 1]; free.splice(i, 2); }
    }

    public grow(capacity: number): void {
        this.give(this.capacity, capacity - this.capacity);
        this.capacity = capacity;
    }
}

/**
 * Words per cluster of the table on the GPU: the sixteen of the mesh; the page to ask for
 * when the cluster is drawn for want of finer ones, or NONE; its own page; two unused.
 */
const TABLE_STRIDE = 20;
const NONE = 0xffffffff;

/** What one camera of a frame draws from. */
interface CullRegion {
    /** Counts, then the `drawIndirect` arguments of each material; see `ClusterCull_cs`. */
    args: GPUBuffer;
    settings: GPUBuffer;
    bindGroup: GPUBindGroup | null;
    /** With the depth pyramid and the notes of what it hid, for a camera that tests against it. */
    occlusionGroup: GPUBindGroup | null;
}

/** What {@link ClusterRenderer.readStats} reports. */
export interface ClusterStats {
    /** Clusters drawn, those of the second look included. */
    clusters: number;
    /** Clusters that should have been drawn; more than `clusters` when {@link ClusterRenderer.maxDrawnClusters} is too small. */
    wanted: number;
    /** Triangles drawn. */
    triangles: number;
    /** Of `clusters`: drawn for want of finer ones, which have not arrived yet (see {@link ClusterMesh.stream}, {@link ClusterMesh.open}). */
    waiting: number;
    /** Of `clusters`: hidden in the frame before, found in view and drawn by the second look. */
    late: number;
    /** Instances in the frustum that were left out as a whole, hidden behind the opaque scene. */
    occludedInstances: number;
    /** Clusters of the other instances that were left out, hidden behind the opaque scene. */
    occludedClusters: number;
}

const SETTINGS_BYTES = 352;
/** Words of the draw arguments before those of the first material. */
const ARGS_HEAD = 8;
/** Floats per instance: a matrix and a colour. */
const INSTANCE_FLOATS = 20;

/**
 * Bind group each kind of pass has free for the buffers of the vertex stage. Passes that
 * are not listed do not draw the clusters.
 */
const PULL_GROUP: { [passType: number]: number } = {
    [PassType.COLOR]: 3,
    [PassType.REFLECTION]: 3,
    [PassType.SHADOW]: 2,
    [PassType.POINT_SHADOW]: 2,
    [PassType.DEPTH]: 1,
    [PassType.VELOCITY]: 1,
};

/**
 * Draws many instances of a {@link ClusterMesh}, each at the level of detail its size on
 * screen asks for — piece by piece, so a large instance is fine where the camera is
 * close and coarse at its far end.
 *
 * ```ts
 * const mesh = ClusterBuilder.build({ positions, normals, uvs, indices });
 * const renderer = object.addComponent(ClusterRenderer);
 * renderer.clusterMesh = mesh;
 * renderer.material = new LitMaterial();
 * renderer.setInstances(matrices);   // 16 floats each, relative to the object
 * ```
 *
 * What is drawn is decided on the GPU for every camera of the frame: the view camera,
 * the shadow cameras, reflection probes and captures. Shadows use the level of detail
 * the view camera sees.
 *
 * A mesh of several materials ({@link ClusterMesh.materialNames}) takes as many in
 * `materials`, in that order. An instance can have a colour ({@link setInstanceColor}),
 * be hidden ({@link setInstanceVisible}) and be found from a point on it ({@link instanceAt}).
 *
 * A mesh that is still arriving ({@link ClusterMesh.stream}) is drawn with what is there.
 * Of a mesh that is fetched on demand ({@link ClusterMesh.open}) the renderer asks for
 * the pieces a camera comes closer to than what is there allows, at the level it needs.
 *
 * The mesh is rigid: no skin, no morph targets. The materials are opaque or alpha-tested.
 * Cluster renderers can share a material; a `MeshRenderer` cannot use the material of a
 * cluster renderer (give it a `material.clone()`). Materials built on the engine's
 * standard vertex stage work (`LitMaterial`, `UnLitMaterial`).
 *
 * @group Components
 */
export class ClusterRenderer extends MeshRenderer implements CameraCulled {
    /**
     * Cameras the renderer picks clusters for in one frame, first come first served.
     * Further ones draw what the view camera draws. Read when a renderer is created.
     */
    public static CULL_CAMERAS = 8;

    /** How far the drawn surface may be from the original, in pixels. */
    public errorThreshold: number = 1;

    /**
     * Leave out, for the view camera, the instances and clusters that are hidden behind
     * the opaque scene (the clusters of this renderer and of others included). They are
     * tested against the depth of the previous frame; what that hid is tested again once
     * the opaque scene of this frame is drawn, and drawn then if it came into view, so
     * nothing appears a frame late. What is drawn that way is missing from the scene
     * color pyramid (what refraction shows) for that one frame.
     *
     * Not done with `setting.render.useLogDepth`, nor on a device without
     * `indirect-first-instance`. Shadow cameras, probes and captures draw everything
     * in their frustum.
     */
    public occlusionCulling: boolean = true;

    private _mesh: ClusterMesh | null = null;
    private _meshBuffers: MeshBuffers | null = null;
    private _meshCtx: Context3D | null = null;
    private _instanceData: Float32Array = new Float32Array(0);
    private _instanceCount: number = 0;
    private _instances: StorageGPUBuffer | null = null;
    private _instancesDirty: boolean = false;
    private _instancesFrom: number = 0;
    private _instancesTo: number = 0;
    private _useColors: boolean = false;
    private _draws: StorageGPUBuffer | null = null;
    /** What a camera found, before it is sorted by material into `_draws`. */
    private _found: GPUBuffer | null = null;
    /** Entries a material has room for where draws all start at instance 0; else 0. */
    private _slots: number = 0;
    private _maxDrawn: number = 1 << 16;
    private readonly _regionCount: number = Math.max(1, ClusterRenderer.CULL_CAMERAS);
    private _regions: CullRegion[] = [];
    private _culledCameras: Map<Camera3D, number> = new Map();
    /** What the first look found hidden: a count, then pairs of an instance and a cluster. */
    private _late: GPUBuffer | null = null;
    private _lateRegion: CullRegion | null = null;
    /** The frame the first look of the view camera noted what was hidden, and that camera. */
    private _lateFrame: number = -1;
    private _lateCamera: Camera3D | null = null;
    private _hizTexture: GPUTexture | null = null;
    private _culledFrame: number = -1;
    private _hookScene: any = null;

    private static _meshBuffers: WeakMap<ClusterMesh, Map<Context3D, MeshBuffers>> = new WeakMap();
    /** @internal For tests: draw as a device without `indirect-first-instance` does. */
    public static noFirstInstance: boolean = false;

    constructor() {
        super();
        // Its draws are its own; the engine's GPU culling of whole meshes leaves it alone.
        this.gpuCull = false;
        // What it casts changes with the view camera.
        this.shadowCacheMode = 'dynamic';
    }

    /** The mesh to draw. */
    public get clusterMesh(): ClusterMesh | null {
        return this._mesh;
    }

    public set clusterMesh(mesh: ClusterMesh | null) {
        if (mesh === this._mesh) return;
        this._releaseMesh();
        this._mesh?.pageListeners.delete(this._onPage);
        this._mesh = mesh;
        if (mesh?.onDemand) mesh.pageListeners.add(this._onPage);
        this._lod = null;
        this._releaseRegions();
        this._leaves = null;
        if (mesh && !this._instanceCount) this.setInstances(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
        else this._updateBounds();
    }

    /**
     * Clusters one camera can draw in a frame; what does not fit is not drawn (see
     * {@link readStats}). Sixteen bytes each, for every camera of {@link CULL_CAMERAS}.
     */
    public get maxDrawnClusters(): number {
        return this._maxDrawn;
    }

    public set maxDrawnClusters(value: number) {
        value = Math.max(1, Math.floor(value));
        if (value === this._maxDrawn) return;
        this._maxDrawn = value;
        // Let go, not destroyed: bind groups of the frame in flight still name them.
        this._draws = null;
        this._found = null;
        this._late = null;
        this._releaseRegions();
    }

    /** Instances set with {@link setInstances}. */
    public get instanceTotal(): number {
        return this._instanceCount;
    }

    /**
     * Where the instances are: a matrix each, relative to the object of this component.
     * @param matrices sixteen floats per instance, column by column, or matrices
     * @param count instances to take from `matrices`; all of them by default
     */
    public setInstances(matrices: Float32Array | Matrix4[], count?: number): void {
        const flat = matrices instanceof Float32Array;
        count = Math.min(count ?? Infinity, flat ? Math.floor(matrices.length / 16) : matrices.length);
        const data = new Float32Array(count * INSTANCE_FLOATS);
        for (let i = 0; i < count; i++) {
            const o = i * INSTANCE_FLOATS;
            data.set(flat ? matrices.subarray(i * 16, i * 16 + 16) : matrices[i].rawData.subarray(0, 16), o);
            data[o + 16] = data[o + 17] = data[o + 18] = data[o + 19] = 1;
        }
        // A buffer of another size is another buffer; the old one is let go.
        if (count !== this._instanceCount) {
            this._instances = null;
            this._releaseRegions();
        }
        this._instanceData = data;
        this._instanceCount = count;
        this._touch(0, count);
        this._updateBounds();
    }

    /** Instances `from` up to `to` changed, and are uploaded before the next frame. */
    private _touch(from: number, to: number): void {
        if (!this._instancesDirty) { this._instancesFrom = from; this._instancesTo = to; }
        else { this._instancesFrom = Math.min(this._instancesFrom, from); this._instancesTo = Math.max(this._instancesTo, to); }
        this._instancesDirty = true;
    }

    /** The matrix of one instance; as {@link setInstances}, for one. */
    public setInstanceMatrix(index: number, matrix: Matrix4 | Float32Array): void {
        if (!(index >= 0 && index < this._instanceCount)) return;
        this._instanceData.set((matrix instanceof Float32Array ? matrix : matrix.rawData).subarray(0, 16), index * INSTANCE_FLOATS);
        this._touch(index, index + 1);
    }

    /**
     * A colour for one instance, multiplied into the base colour of its materials; white
     * leaves them as they are. {@link setInstances} makes every instance white again.
     */
    public setInstanceColor(index: number, r: number, g: number, b: number, a: number = 1): void {
        if (!(index >= 0 && index < this._instanceCount)) return;
        const o = index * INSTANCE_FLOATS, data = this._instanceData;
        data[o + 16] = r; data[o + 17] = g; data[o + 18] = b;
        // A hidden instance keeps its alpha as a number below zero.
        a = Math.max(0, a);
        data[o + 19] = data[o + 19] < 0 ? -1 - a : a;
        this._useColors = true;
        this._touch(index, index + 1);
    }

    /** Show or hide one instance. {@link setInstances} shows them all. */
    public setInstanceVisible(index: number, visible: boolean): void {
        if (!(index >= 0 && index < this._instanceCount)) return;
        const at = index * INSTANCE_FLOATS + 19, data = this._instanceData;
        if (data[at] >= 0 === visible) return;
        data[at] = -1 - data[at];
        this._touch(index, index + 1);
    }

    public isInstanceVisible(index: number): boolean {
        return index >= 0 && index < this._instanceCount && this._instanceData[index * INSTANCE_FLOATS + 19] >= 0;
    }

    /**
     * The instance a point of the drawn surface belongs to, or -1 when there is none:
     * the way from a picked position (`pickInfo.worldPos` of a pick event of this object)
     * to the instance under the pointer. Hidden instances are passed over.
     * @param position in world space
     */
    public instanceAt(position: Vector3): number {
        const mesh = this._mesh;
        if (!mesh || !this._instanceCount || !this.transform) return -1;
        const toObject = invertAffine(this.transform.worldMatrix.rawData);
        const px = toObject[0] * position.x + toObject[4] * position.y + toObject[8] * position.z + toObject[12];
        const py = toObject[1] * position.x + toObject[5] * position.y + toObject[9] * position.z + toObject[13];
        const pz = toObject[2] * position.x + toObject[6] * position.y + toObject[10] * position.z + toObject[14];
        const min = mesh.min, max = mesh.max, data = this._instanceData;
        // What is drawn may be a little off the original surface, and so outside its box.
        const slack = mesh.sphere[3] * 0.02;
        const inside: number[] = [], local: number[] = [];
        let nearest = -1, nearestDistance = Infinity;
        for (let i = 0; i < this._instanceCount; i++) {
            const o = i * INSTANCE_FLOATS;
            if (data[o + 19] < 0) continue;
            const inverse = invertAffine(data, o);
            const x = inverse[0] * px + inverse[4] * py + inverse[8] * pz + inverse[12];
            const y = inverse[1] * px + inverse[5] * py + inverse[9] * pz + inverse[13];
            const z = inverse[2] * px + inverse[6] * py + inverse[10] * pz + inverse[14];
            const dx = Math.max(min[0] - x, 0, x - max[0]), dy = Math.max(min[1] - y, 0, y - max[1]), dz = Math.max(min[2] - z, 0, z - max[2]);
            // Told apart in the space of the object: by how far the instance stretches.
            const stretch = Math.cbrt(Math.abs(determinant(data, o))) || 1;
            const distance = Math.hypot(dx, dy, dz) * stretch;
            if (distance < nearestDistance) { nearestDistance = distance; nearest = i; }
            if (dx <= slack && dy <= slack && dz <= slack) { inside.push(i); local.push(x, y, z, stretch); }
        }
        if (inside.length <= 1) return inside.length ? inside[0] : nearest;
        // Several boxes hold the point: the instance whose surface is nearest to it.
        let best = -1, bestDistance = Infinity;
        for (let k = 0; k < inside.length; k++) {
            const distance = this._surfaceDistance(local[k * 4], local[k * 4 + 1], local[k * 4 + 2]) * local[k * 4 + 3];
            if (distance < bestDistance) { bestDistance = distance; best = inside[k]; }
        }
        return best;
    }

    /** The finest clusters that are there, for {@link _surfaceDistance}; and the version of the mesh they were read from. */
    private _leaves: { clusters: Uint32Array, version: number } | null = null;

    /** How far a point, in the space of the mesh, is from its finest surface that is there. */
    private _surfaceDistance(x: number, y: number, z: number): number {
        const mesh = this._mesh!, clusters = mesh.clusters;
        const words = new Uint32Array(clusters.buffer, clusters.byteOffset, clusters.length);
        if (!this._leaves || this._leaves.version !== mesh.version) {
            const list: number[] = [];
            for (let c = 0; c < mesh.clusterCount; c++) if (mesh.isFinestLoaded(c)) list.push(c);
            this._leaves = { clusters: Uint32Array.from(list), version: mesh.version };
        }
        let best = Infinity;
        const corners = ClusterRenderer._corners;
        for (const c of this._leaves.clusters) {
            const o = c * CLUSTER_STRIDE;
            if (Math.hypot(clusters[o] - x, clusters[o + 1] - y, clusters[o + 2] - z) - clusters[o + 3] >= best) continue;
            const first = words[o + 14], count = (words[o + 15] & 0xffff) * 3, page = mesh.pageOfCluster(c);
            for (let i = 0; i < count; i += 3) {
                // The corners may be vertices of different pages: side by side first.
                for (let k = 0; k < 3; k++) {
                    const at = mesh.vertexAt(mesh.indexAt(first + i + k, page)), from = mesh.vertexArray;
                    corners[k * 3] = from[at]; corners[k * 3 + 1] = from[at + 1]; corners[k * 3 + 2] = from[at + 2];
                }
                const d = pointToTriangle(x, y, z, corners, 0, 3, 6);
                if (d < best) best = d;
            }
        }
        return best;
    }

    private static readonly _corners: Float32Array = new Float32Array(9);

    /**
     * Fit the bound of the object around the instances again, after
     * {@link setInstanceMatrix} moved some. {@link setInstances} does it itself.
     */
    public updateBounds(): void {
        this._updateBounds();
    }

    private _updateBounds(): void {
        const mesh = this._mesh;
        if (!mesh) return;
        const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity);
        const s = mesh.sphere, m = this._instanceData;
        for (let i = 0; i < this._instanceCount; i++) {
            const o = i * INSTANCE_FLOATS;
            const x = m[o] * s[0] + m[o + 4] * s[1] + m[o + 8] * s[2] + m[o + 12];
            const y = m[o + 1] * s[0] + m[o + 5] * s[1] + m[o + 9] * s[2] + m[o + 13];
            const z = m[o + 2] * s[0] + m[o + 6] * s[1] + m[o + 10] * s[2] + m[o + 14];
            // As the compute pass bounds the stretch of a matrix.
            const d01 = Math.abs(m[o] * m[o + 4] + m[o + 1] * m[o + 5] + m[o + 2] * m[o + 6]);
            const d02 = Math.abs(m[o] * m[o + 8] + m[o + 1] * m[o + 9] + m[o + 2] * m[o + 10]);
            const d12 = Math.abs(m[o + 4] * m[o + 8] + m[o + 5] * m[o + 9] + m[o + 6] * m[o + 10]);
            const l0 = m[o] ** 2 + m[o + 1] ** 2 + m[o + 2] ** 2, l1 = m[o + 4] ** 2 + m[o + 5] ** 2 + m[o + 6] ** 2, l2 = m[o + 8] ** 2 + m[o + 9] ** 2 + m[o + 10] ** 2;
            const r = s[3] * Math.sqrt(Math.max(l0 + d01 + d02, l1 + d01 + d12, l2 + d02 + d12));
            if (x - r < min.x) min.x = x - r; if (x + r > max.x) max.x = x + r;
            if (y - r < min.y) min.y = y - r; if (y + r > max.y) max.y = y + r;
            if (z - r < min.z) min.z = z - r; if (z + r > max.z) max.z = z + r;
        }
        if (!this._instanceCount) { min.set(0, 0, 0); max.set(0, 0, 0); }
        const bounds = this._bounds ??= new BoundingBox();
        bounds.setFromMinMax(min, max);
        if (this.object3D && this._geometry) this.object3D.bound = bounds.clone();
    }

    private _bounds: BoundingBox | null = null;
    /** The stand-in geometry of each device; see {@link initPipeline}. */
    private static _placeholders: WeakMap<Context3D, GeometryBase> = new WeakMap();

    protected initPipeline(): void {
        const ctx = this.transform?.view3D?.engine3D?.context3D;
        if (!ctx) return;
        if (this._mesh) {
            // The engine wants a geometry of every renderer, to build the passes with:
            // one triangle that is never drawn. The renderers of a device share it, so
            // that the pipelines of a material they share fit them all.
            let placeholder = ClusterRenderer._placeholders.get(ctx);
            if (!placeholder) {
                placeholder = new GeometryBase();
                placeholder.setIndices(new Uint16Array([0, 1, 2]));
                placeholder.setAttribute(VertexAttributeName.position, new Float32Array(9));
                placeholder.setAttribute(VertexAttributeName.normal, new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]));
                placeholder.setAttribute(VertexAttributeName.uv, new Float32Array(6));
                placeholder.setAttribute(VertexAttributeName.TEXCOORD_1, new Float32Array(6));
                placeholder.addSubGeometry({ indexStart: 0, indexCount: 3, vertexStart: 0, vertexCount: 0, firstStart: 0, index: 0, topology: 0 });
                placeholder.bounds = new BoundingBox(new Vector3(), new Vector3(1, 1, 1));
                // Kept while the device lives, whatever renderers come and go.
                Reference.getInstance().attached(placeholder, ClusterRenderer);
                ClusterRenderer._placeholders.set(ctx, placeholder);
            }
            if (this._geometry !== placeholder) this.geometry = placeholder;
        }
        super.initPipeline();
        // The engine took the bound of the geometry; the instances have their own.
        if (this._bounds && this.object3D && this._geometry) this.object3D.bound = this._bounds.clone();
    }

    public onEnable(): void {
        super.onEnable();
        const scene = this.transform?.scene3D;
        if (scene && this._hookScene !== scene) {
            if (this._hookScene) CameraCullHooks.remove(this._hookScene, this);
            CameraCullHooks.add(scene, this);
            this._hookScene = scene;
        }
    }

    public onDisable(): void {
        if (this._hookScene) CameraCullHooks.remove(this._hookScene, this);
        this._hookScene = null;
        super.onDisable();
    }

    private _buffersOf(ctx: Context3D): MeshBuffers {
        if (this._meshBuffers && this._meshCtx === ctx) return this._meshBuffers;
        this._releaseMesh();
        const mesh = this._mesh!;
        let byCtx = ClusterRenderer._meshBuffers.get(mesh);
        if (!byCtx) ClusterRenderer._meshBuffers.set(mesh, byCtx = new Map());
        let buffers = byCtx.get(ctx);
        if (!buffers) {
            // Room for the whole mesh, or, of a mesh that is fetched piece by piece, for
            // twice what is there: more is made as it is needed (see _upload).
            const all = !mesh.onDemand;
            const vertexRoom = Math.max(1, all ? mesh.vertexCount : Math.max(mesh.loadedVertices * 2, 16384));
            const indexRoom = Math.max(3, all ? mesh.storedTriangles * 3 : Math.max(mesh.loadedIndices * 2, 65536));
            const capacity = Math.max(1, mesh.pageCount ? mesh.loadedClusters * 2 : mesh.clusterCount);
            const pages = Math.max(1, mesh.pageCount);
            const standIn = new StorageGPUBuffer(32);
            standIn.visibility = GPUShaderStage.VERTEX;
            (standIn as any)._boundCtx ||= ctx;
            const device = ctx.device, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
            buffers = {
                vertices: device.createBuffer({ label: 'Cluster vertices', size: vertexRoom * CLUSTER_VERTEX_STRIDE * 4, usage }),
                indices: device.createBuffer({ label: 'Cluster indices', size: indexRoom * 4, usage }),
                vertexSpace: new Space(vertexRoom), indexSpace: new Space(indexRoom),
                vertexSlot: new Int32Array(pages).fill(-1), indexSlot: new Int32Array(pages).fill(-1), standIn,
                capacity, generation: 0, rows: 0, users: 0, version: -1, asking: false,
                clusters: device.createBuffer({ label: 'Cluster table', size: capacity * TABLE_STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
                feedback: device.createBuffer({ label: 'Cluster pages wanted', size: pages * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }),
            };
            byCtx.set(ctx, buffers);
        }
        buffers.users++;
        this._meshBuffers = buffers;
        this._meshCtx = ctx;
        return buffers;
    }

    /**
     * Bring the buffers to what the mesh has: the pages that went give their room back,
     * those that arrived are sent, and the table of the clusters that are there is written.
     */
    private _upload(ctx: Context3D, buffers: MeshBuffers): void {
        const mesh = this._mesh!, device = ctx.device, queue = device.queue;
        const pages = Math.max(1, mesh.pageCount), paged = mesh.pageCount > 0;
        const there = (p: number) => paged ? mesh.isPageLoaded(p) : mesh.loadedClusters > 0;
        const sizeOf = (p: number): { vertices: number, indices: number } => {
            if (!paged) return { vertices: mesh.vertexCount, indices: mesh.storedTriangles * 3 };
            const page = mesh.pageInfo(p)!;
            return { vertices: page.vertexEnd - page.vertexStart, indices: page.indexEnd - page.indexStart };
        };
        for (let p = 0; p < pages; p++) {
            if (buffers.vertexSlot[p] < 0 || there(p)) continue;
            const size = sizeOf(p);
            buffers.vertexSpace.give(buffers.vertexSlot[p], size.vertices);
            buffers.indexSpace.give(buffers.indexSlot[p], size.indices);
            buffers.vertexSlot[p] = buffers.indexSlot[p] = -1;
        }
        // A stretch of `length` in one of the two buffers; a larger buffer, with what the old one held, when there is no room.
        const take = (space: Space, length: number, floats: number, vertices: boolean): number => {
            let at = space.take(length);
            if (at >= 0) return at;
            const old = vertices ? buffers.vertices : buffers.indices, held = space.capacity;
            space.grow(Math.max(Math.ceil(held * 1.5), held + length));
            const larger = device.createBuffer({ label: old.label, size: space.capacity * floats * 4, usage: old.usage });
            const command = device.createCommandEncoder();
            command.copyBufferToBuffer(old, 0, larger, 0, held * floats * 4);
            queue.submit([command.finish()]);
            // The old one is let go, not destroyed: draws of the frame in flight still name it.
            if (vertices) buffers.vertices = larger; else buffers.indices = larger;
            at = space.take(length);
            return at;
        };
        // In the order of the file: a page follows the pages whose vertices it names.
        const rows = new Uint32Array(mesh.loadedClusters);
        let count = 0;
        for (let p = 0; p < pages; p++) {
            if (!there(p)) continue;
            if (buffers.vertexSlot[p] < 0) {
                const data = mesh.pageData(p)!;
                const vertexStart = mesh.vertexStartOf(p), own = data.vertices.length / CLUSTER_VERTEX_STRIDE;
                const slot = buffers.vertexSlot[p] = take(buffers.vertexSpace, own, CLUSTER_VERTEX_STRIDE, true);
                buffers.indexSlot[p] = take(buffers.indexSpace, data.indices.length, 1, false);
                // The indices by where the vertices are in the buffer: its own, and those of the pages it needs.
                const indices = new Uint32Array(data.indices.length);
                let other = -1, otherStart = 0, otherEnd = 0, otherSlot = 0;
                for (let i = 0; i < indices.length; i++) {
                    const v = data.indices[i];
                    if (v >= vertexStart && v < vertexStart + own) { indices[i] = slot + v - vertexStart; continue; }
                    if (v < otherStart || v >= otherEnd) {
                        other = mesh.pageOfVertex(v);
                        otherStart = mesh.vertexStartOf(other); otherEnd = mesh.vertexStartOf(other + 1);
                        otherSlot = buffers.vertexSlot[other];
                    }
                    indices[i] = otherSlot + v - otherStart;
                }
                if (data.vertices.length) queue.writeBuffer(buffers.vertices, slot * CLUSTER_VERTEX_STRIDE * 4, data.vertices.buffer as ArrayBuffer, data.vertices.byteOffset, data.vertices.byteLength);
                if (indices.length) queue.writeBuffer(buffers.indices, buffers.indexSlot[p] * 4, indices.buffer as ArrayBuffer);
            }
            if (!paged) for (let c = 0; c < rows.length; c++) rows[count++] = c;
            else for (let page = mesh.pageInfo(p)!, c = page.clusterStart; c < page.clusterEnd; c++) rows[count++] = c;
        }
        // The table last: it names the indices, which name the vertices. By the error of
        // what replaces a cluster, largest first: an instance far away reads only its start.
        const errors = mesh.clusters;
        let ordered = true;
        for (let i = 1; i < count && ordered; i++) ordered = errors[rows[i - 1] * CLUSTER_STRIDE + 13] >= errors[rows[i] * CLUSTER_STRIDE + 13];
        if (!ordered) rows.subarray(0, count).sort((a, b) => errors[b * CLUSTER_STRIDE + 13] - errors[a * CLUSTER_STRIDE + 13] || a - b);
        const table = new Uint32Array(count * TABLE_STRIDE);
        const words = new Uint32Array(errors.buffer, errors.byteOffset, errors.length);
        const source = mesh.sourcePage;
        for (let i = 0; i < count; i++) {
            const c = rows[i], o = i * TABLE_STRIDE, page = paged ? mesh.pageOfCluster(c) : 0;
            table.set(words.subarray(c * CLUSTER_STRIDE, (c + 1) * CLUSTER_STRIDE), o);
            // Where its indices are in the buffer.
            table[o + 14] += buffers.indexSlot[page] - mesh.indexStartOf(page);
            table[o + 16] = source && source[c] >= 0 && !mesh.isPageLoaded(source[c]) ? source[c] : NONE;
            table[o + 17] = page;
        }
        if (count > buffers.capacity) {
            // Let go, not destroyed: bind groups of the frame in flight still name it.
            buffers.capacity = Math.max(count, Math.min(mesh.clusterCount, buffers.capacity * 2));
            buffers.clusters = device.createBuffer({ label: 'Cluster table', size: buffers.capacity * TABLE_STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            buffers.generation++;
        }
        queue.writeBuffer(buffers.clusters, 0, table.buffer as ArrayBuffer);
        buffers.rows = count;
        buffers.version = mesh.version;
    }

    private _releaseMesh(): void {
        const buffers = this._meshBuffers, mesh = this._mesh, ctx = this._meshCtx;
        this._meshBuffers = null;
        this._meshCtx = null;
        if (!buffers || !mesh || !ctx) return;
        if (--buffers.users > 0) return;
        ClusterRenderer._meshBuffers.get(mesh)?.delete(ctx);
        buffers.vertices.destroy();
        buffers.indices.destroy();
        buffers.standIn.destroy();
        buffers.clusters.destroy();
        buffers.feedback.destroy();
    }

    private _releaseRegions(): void {
        for (const region of this._regions) {
            region?.args.destroy();
            region?.settings.destroy();
        }
        this._lateRegion?.args.destroy();
        this._lateRegion?.settings.destroy();
        this._lateRegion = null;
        this._regions.length = 0;
        this._culledFrame = -1;
        this._lateFrame = -1;
    }

    /** Create what is missing and upload what changed. False when there is nothing to draw. */
    private _prepare(ctx: Context3D): boolean {
        const mesh = this._mesh;
        if (!mesh || !this._instanceCount || !mesh.loadedClusters) return false;
        const buffers = this._buffersOf(ctx);
        if (buffers.version !== mesh.version) this._upload(ctx, buffers);
        if (!this._instances) {
            this._instances = new StorageGPUBuffer(this._instanceCount * INSTANCE_FLOATS);
            this._instances.visibility = GPUShaderStage.VERTEX;
            (this._instances as any)._boundCtx ||= ctx;
            this._touch(0, this._instanceCount);
        }
        if (this._instancesDirty) {
            this._instancesDirty = false;
            const data = this._instanceData, from = this._instancesFrom * INSTANCE_FLOATS, until = this._instancesTo * INSTANCE_FLOATS;
            ctx.device.queue.writeBuffer(this._instances.buffer, from * 4, data.buffer as ArrayBuffer, data.byteOffset + from * 4, (until - from) * 4);
        }
        if (!this._draws) {
            // Without the feature an indirect draw starts at instance 0: one region, and
            // in it a stretch of a fixed length for each material.
            const packed = ctx.device.features.has('indirect-first-instance') && !ClusterRenderer.noFirstInstance;
            const regions = packed ? this._regionCount : 1;
            // The last region is for what the second look of the view camera finds.
            this._draws = new StorageGPUBuffer(this._maxDrawn * 4 * (regions + (packed ? 1 : 0)));
            this._draws.visibility = GPUShaderStage.VERTEX;
            (this._draws as any)._boundCtx ||= ctx;
            (this._draws as any)._regions = regions;
            (this._draws as any)._packed = packed;
        }
        this._slots = (this._draws as any)._packed ? 0 : Math.max(1, Math.floor(this._maxDrawn / mesh.materialCount));
        // And behind what is found, as many stretches of the table handed out to be looked at.
        this._found ??= ctx.device.createBuffer({ label: 'Clusters found', size: this._maxDrawn * 32, usage: GPUBufferUsage.STORAGE });
        if ((this._draws as any)._packed) this._late ??= ctx.device.createBuffer({ label: 'Clusters hidden', size: (2 + this._maxDrawn * 2) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        return true;
    }

    /** @internal See {@link CameraCullHooks}. */
    public cullForCamera(view: View3D, camera: Camera3D, sidePlanesOnly: boolean): void {
        const ctx = view.engine3D?.context3D;
        if (!ctx || !this.enable || !this.transform?.enable || !this.object3D || this.transform.scene3D !== view.scene) return;
        if (this._culledFrame !== Time.frame) {
            this._culledFrame = Time.frame;
            this._culledCameras.clear();
        }
        if (this._culledCameras.has(camera)) return;
        if (!this._prepare(ctx)) return;
        const region = this._culledCameras.size;
        if (region >= (this._draws as any)._regions) return;
        const device = ctx.device, mesh = this._mesh!, buffers = this._meshBuffers!;

        // Against the depth pyramid: the view camera alone, where the depth in it is the
        // depth of the rasterizer and a draw can start at an instance of its own.
        const pyramid = this.occlusionCulling && !sidePlanesOnly && camera === view.camera && this._late && !view.engine3D.setting.render.useLogDepth
            ? RTResourceMap.getTexture(ctx, HIZ_PYRAMID) : null;
        const hiz = pyramid?.getGPUTexture() ?? null;
        const pipelines = ClusterRenderer._pipelines(ctx, !!hiz);
        if (hiz && hiz !== this._hizTexture) {
            this._hizTexture = hiz;
            for (const each of this._regions) if (each) each.occlusionGroup = null;
            if (this._lateRegion) this._lateRegion.occlusionGroup = null;
        }

        if (this._tableGeneration !== buffers.generation) {
            // Another table: the bind groups name the one before.
            this._tableGeneration = buffers.generation;
            for (const each of this._regions) if (each) each.bindGroup = each.occlusionGroup = null;
            if (this._lateRegion) this._lateRegion.bindGroup = this._lateRegion.occlusionGroup = null;
        }
        const materialCount = mesh.materialCount;
        const argWords = ARGS_HEAD + 6 * materialCount;
        const slot = this._regions[region] ??= {
            args: device.createBuffer({ label: 'Cluster draw arguments', size: argWords * 4, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
            settings: device.createBuffer({ label: 'ClusterCull settings', size: SETTINGS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
            bindGroup: null,
            occlusionGroup: null,
        };
        const bindGroup = this._bindGroupOf(ctx, slot, hiz);

        const data = ClusterRenderer._settings, f32 = new Float32Array(data), u32 = new Uint32Array(data);
        f32.fill(0, 64);
        const m = camera.pvMatrix.rawData;
        // Rows of the matrix, added to or taken from its last: the sides, then the two ends.
        const planeCount = sidePlanesOnly ? 4 : 6;
        for (let p = 0; p < planeCount; p++) {
            let x: number, y: number, z: number, w: number;
            if (p < 4) {
                const axis = p >> 1, sign = p & 1 ? 1 : -1;
                x = m[3] + sign * m[axis]; y = m[7] + sign * m[4 + axis]; z = m[11] + sign * m[8 + axis]; w = m[15] + sign * m[12 + axis];
            } else if (p === 4) {
                x = m[2]; y = m[6]; z = m[10]; w = m[14];
            } else {
                x = m[3] - m[2]; y = m[7] - m[6]; z = m[11] - m[10]; w = m[15] - m[14];
            }
            const length = Math.hypot(x, y, z) || 1;
            f32[p * 4] = x / length; f32[p * 4 + 1] = y / length; f32[p * 4 + 2] = z / length; f32[p * 4 + 3] = w / length;
        }
        const world = this.transform.worldMatrix;
        f32.set(world.rawData.subarray(0, 16), 24);
        // A shadow shows the surface the view shows.
        const lodCamera = sidePlanesOnly ? view.camera : camera;
        const at = lodCamera.transform.worldPosition;
        f32[40] = at.x; f32[41] = at.y; f32[42] = at.z; f32[43] = Math.max(lodCamera.near, 1e-6);
        const projection = lodCamera.projectionMatrix.rawData;
        const height = ctx.presentationSize[1] || 1;
        f32[44] = Math.abs(projection[5]) * height * 0.5;
        f32[45] = Math.max(this.errorThreshold, 1e-4);
        f32[46] = projection[15] === 1 ? 1 : 0;
        f32.set(mesh.sphere, 48);
        f32.set(mesh.lodSphere, 52);
        const offset = region * this._maxDrawn;
        u32[56] = this._instanceCount; u32[57] = buffers.rows; u32[58] = this._maxDrawn; u32[59] = offset;
        u32[60] = planeCount; u32[61] = world.index; u32[62] = materialCount; u32[63] = this._slots;
        u32[85] = this._maxDrawn;
        if (hiz) {
            // The pyramid is what the camera saw a frame ago, if it drew then.
            const seen = ClusterRenderer._seen(camera);
            if (seen.previousFrame === Time.frame - 1) {
                f32.set(seen.previous, 64);
                u32[83] = 1;
                this._lateFrame = Time.frame;
                this._lateCamera = camera;
                device.queue.writeBuffer(this._late!, 0, ClusterRenderer._zero);
            }
            f32[80] = pyramid!.width; f32[81] = pyramid!.height;
            u32[82] = (pyramid!.textureDescriptor as GPUTextureDescriptor | undefined)?.mipLevelCount ?? 1;
            u32[84] = this._maxDrawn;
            new Uint8Array(this._lateSettings).set(new Uint8Array(data));
        }
        device.queue.writeBuffer(slot.settings, 0, data);
        const args = new Uint32Array(argWords);
        for (let i = 0; i < materialCount; i++) args[ARGS_HEAD + i * 4] = mesh.maxTriangles * 3;
        device.queue.writeBuffer(slot.args, 0, args.buffer as ArrayBuffer);

        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        const pass = command.beginComputePass({ label: 'ClusterCull' });
        pass.setBindGroup(0, bindGroup);
        pass.setPipeline(pipelines.cull);
        pass.dispatchWorkgroups(Math.ceil(this._instanceCount / 64));
        pass.setPipeline(pipelines.work);
        pass.dispatchWorkgroups(Math.ceil(this._maxDrawn / 64));
        pass.setPipeline(pipelines.finish);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(pipelines.sort);
        pass.dispatchWorkgroups(Math.ceil(this._maxDrawn / 64));
        pass.end();
        gpu.endCommandEncoder(command);
        this._culledCameras.set(camera, region);
        if (mesh.onDemand && (!mesh.complete || mesh.memoryBudget < Infinity) && camera === view.camera) {
            // As the view camera saw it, for the pages that arrive before it looks again.
            (this._lod ??= new Float32Array(48)).set(f32.subarray(0, 48));
            this._lodPlanes = planeCount;
            if (!buffers.asking) this._askForPages(device, mesh, buffers);
        }
    }

    private _tableGeneration: number = -1;
    /** The start of the settings of the view camera's last look: planes, matrix of the object, where the error is measured from. */
    private _lod: Float32Array | null = null;
    private _lodPlanes: number = 0;

    /**
     * A page has arrived. The compute pass would find out in a frame or two which of its
     * clusters are still too coarse, and the answer would take as long again to be read:
     * for a few instances the same is worked out here, as the view camera last saw them,
     * and the next finer pages are asked for at once. A piece gets from its coarsest
     * level to the one it needs in a row of requests with nothing in between.
     */
    private _onPage = (page: number): void => {
        const mesh = this._mesh, lod = this._lod;
        if (!mesh || !lod || !mesh.sourcePage || this._instanceCount > 16 || !this.enable) return;
        const info = mesh.pageInfo(page)!, clusters = mesh.clusters, source = mesh.sourcePage;
        const threshold = lod[45], pixels = lod[44], flat = lod[46] > 0.5;
        const wanted = new Set<number>();
        const m = new Float32Array(16);
        for (let i = 0; i < this._instanceCount; i++) {
            const o = i * INSTANCE_FLOATS, data = this._instanceData;
            if (data[o + 19] < 0) continue;
            // The matrix of the object times that of the instance, and the most it stretches.
            for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
                m[c * 4 + r] = lod[24 + r] * data[o + c * 4] + lod[28 + r] * data[o + c * 4 + 1] + lod[32 + r] * data[o + c * 4 + 2] + lod[36 + r] * data[o + c * 4 + 3];
            }
            const d01 = Math.abs(m[0] * m[4] + m[1] * m[5] + m[2] * m[6]), d02 = Math.abs(m[0] * m[8] + m[1] * m[9] + m[2] * m[10]), d12 = Math.abs(m[4] * m[8] + m[5] * m[9] + m[6] * m[10]);
            const scale = Math.sqrt(Math.max(m[0] ** 2 + m[1] ** 2 + m[2] ** 2 + d01 + d02, m[4] ** 2 + m[5] ** 2 + m[6] ** 2 + d01 + d12, m[8] ** 2 + m[9] ** 2 + m[10] ** 2 + d02 + d12));
            for (let c = info.clusterStart; c < info.clusterEnd; c++) {
                if (source[c] < 0 || wanted.has(source[c]) || mesh.isPageLoaded(source[c])) continue;
                const k = c * CLUSTER_STRIDE;
                // Too coarse where it is seen from, as the compute pass tells it.
                let x = m[0] * clusters[k + 4] + m[4] * clusters[k + 5] + m[8] * clusters[k + 6] + m[12];
                let y = m[1] * clusters[k + 4] + m[5] * clusters[k + 5] + m[9] * clusters[k + 6] + m[13];
                let z = m[2] * clusters[k + 4] + m[6] * clusters[k + 5] + m[10] * clusters[k + 6] + m[14];
                const distance = flat ? 1 : Math.max(Math.hypot(x - lod[40], y - lod[41], z - lod[42]) - clusters[k + 7] * scale, lod[43]);
                if (clusters[k + 12] * scale * pixels / distance <= threshold) continue;
                // And in view.
                x = m[0] * clusters[k] + m[4] * clusters[k + 1] + m[8] * clusters[k + 2] + m[12];
                y = m[1] * clusters[k] + m[5] * clusters[k + 1] + m[9] * clusters[k + 2] + m[13];
                z = m[2] * clusters[k] + m[6] * clusters[k + 1] + m[10] * clusters[k + 2] + m[14];
                let inside = true;
                for (let p = 0; p < this._lodPlanes && inside; p++) inside = lod[p * 4] * x + lod[p * 4 + 1] * y + lod[p * 4 + 2] * z + lod[p * 4 + 3] >= -clusters[k + 3] * scale;
                if (inside) wanted.add(source[c]);
            }
        }
        if (wanted.size) mesh.requestPages([...wanted]);
    };

    /**
     * Of a mesh that is fetched on demand: have it fetch the pages the cameras marked
     * since this was last done, where they drew clusters for want of finer ones, and tell
     * it which pages they drew from.
     */
    private _askForPages(device: GPUDevice, mesh: ClusterMesh, buffers: MeshBuffers): void {
        buffers.asking = true;
        const bytes = buffers.feedback.size;
        const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const command = device.createCommandEncoder();
        command.copyBufferToBuffer(buffers.feedback, 0, read, 0, bytes);
        device.queue.submit([command.finish()]);
        // The marks start again: a page that is still wanted is marked again.
        device.queue.writeBuffer(buffers.feedback, 0, new ArrayBuffer(bytes));
        read.mapAsync(GPUMapMode.READ).then(() => {
            const marks = new Uint32Array(read.getMappedRange());
            const wanted: number[] = [], drawn: number[] = [];
            for (let p = 0; p < marks.length; p++) {
                if (marks[p] & 1) wanted.push(p);
                if (marks[p] & 2) drawn.push(p);
            }
            read.unmap();
            mesh.touchPages(drawn);
            if (wanted.length) mesh.requestPages(wanted);
        }, () => { }).then(() => {
            read.destroy();
            buffers.asking = false;
        });
    }

    /** @internal See {@link CameraCullHooks}: what the first look left out is tested against the depth of this frame. */
    public cullLate(view: View3D, camera: Camera3D): boolean {
        const ctx = view.engine3D?.context3D;
        if (!ctx || this._lateFrame !== Time.frame || this._lateCamera !== camera || this._culledFrame !== Time.frame) return false;
        const first = this._regions[this._culledCameras.get(camera) ?? -1];
        const pyramid = RTResourceMap.getTexture(ctx, HIZ_PYRAMID);
        const hiz = pyramid?.getGPUTexture();
        if (!first || !hiz || hiz !== this._hizTexture || !this._late || !this._draws || !this._meshBuffers) return false;
        const device = ctx.device, mesh = this._mesh!;
        const pipelines = ClusterRenderer._pipelines(ctx, true);
        const argWords = ARGS_HEAD + 6 * mesh.materialCount;
        const slot = this._lateRegion ??= {
            args: device.createBuffer({ label: 'Cluster draw arguments, second look', size: argWords * 4, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
            settings: device.createBuffer({ label: 'ClusterCull settings, second look', size: SETTINGS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
            bindGroup: null,
            occlusionGroup: null,
        };
        // As the first look, but against what the camera sees now, into the last region.
        const data = this._lateSettings, f32 = new Float32Array(data), u32 = new Uint32Array(data);
        f32.set(camera.pvMatrix.rawData.subarray(0, 16), 64);
        u32[59] = (this._draws as any)._regions * this._maxDrawn;
        u32[83] = 2;
        device.queue.writeBuffer(slot.settings, 0, data);
        const args = new Uint32Array(argWords);
        for (let i = 0; i < mesh.materialCount; i++) args[ARGS_HEAD + i * 4] = mesh.maxTriangles * 3;
        device.queue.writeBuffer(slot.args, 0, args.buffer as ArrayBuffer);

        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        const pass = command.beginComputePass({ label: 'ClusterCull, second look' });
        pass.setBindGroup(0, this._bindGroupOf(ctx, slot, hiz));
        pass.setPipeline(pipelines.late!);
        pass.dispatchWorkgroups(Math.ceil(this._maxDrawn / 64));
        pass.setPipeline(pipelines.work);
        pass.dispatchWorkgroups(Math.ceil(this._maxDrawn / 64));
        pass.setPipeline(pipelines.finish);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(pipelines.sort);
        pass.dispatchWorkgroups(Math.ceil(this._maxDrawn / 64));
        pass.end();
        gpu.endCommandEncoder(command);
        return true;
    }

    /** @internal See {@link CameraCullHooks}. */
    public drawLate(view: View3D, camera: Camera3D, passState: RendererPassState, clusterLightingBuffer: ClusterLightingBuffer | undefined, encoder: GPURenderPassEncoder): void {
        if (this._lateRegion) this._draw(view, PassType.COLOR, camera, encoder, this._lateRegion.args);
    }

    private _bindGroupOf(ctx: Context3D, slot: CullRegion, hiz: GPUTexture | null): GPUBindGroup {
        const entries: GPUBindGroupEntry[] = [
            { binding: 0, resource: { buffer: slot.settings } },
            { binding: 1, resource: { buffer: this._instances!.buffer } },
            { binding: 2, resource: { buffer: this._meshBuffers!.clusters } },
            { binding: 3, resource: { buffer: this._draws!.buffer } },
            { binding: 4, resource: { buffer: slot.args } },
            { binding: 5, resource: { buffer: this._found! } },
            { binding: 8, resource: { buffer: this._meshBuffers!.feedback } },
        ];
        if (!hiz) return slot.bindGroup ??= ctx.device.createBindGroup({ layout: ClusterRenderer._pipelines(ctx, false).layout, entries });
        return slot.occlusionGroup ??= ctx.device.createBindGroup({
            layout: ClusterRenderer._pipelines(ctx, true).layout,
            entries: [...entries, { binding: 6, resource: hiz.createView() }, { binding: 7, resource: { buffer: this._late! } }],
        });
    }

    private static _pipelines(ctx: Context3D, occlusion: boolean) {
        return ctx.cache(occlusion ? CULL_OCCLUSION : CULL_PLAIN, () => {
            const device = ctx.device;
            const module = device.createShaderModule({ label: 'ClusterCull', code: ClusterCull_cs(occlusion) });
            const entries: GPUBindGroupLayoutEntry[] = [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
                { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
                { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            ];
            if (occlusion) {
                entries.push(
                    { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
                    { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                );
            }
            const layout = device.createBindGroupLayout({ label: 'ClusterCull', entries });
            const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
            const pipeline = (entryPoint: string) => device.createComputePipeline({ label: 'ClusterCull ' + entryPoint, layout: pipelineLayout, compute: { module, entryPoint } });
            return { layout, cull: pipeline('CsMain'), work: pipeline('CsWork'), finish: pipeline('CsFinish'), sort: pipeline('CsSort'), late: occlusion ? pipeline('CsLate') : null };
        });
    }

    /** The view-projection a camera drew with in this frame and in the one it drew before. */
    private static _seen(camera: Camera3D): { frame: number, current: Float32Array, previousFrame: number, previous: Float32Array } {
        let seen = ClusterRenderer._seenBy.get(camera);
        if (!seen) ClusterRenderer._seenBy.set(camera, seen = { frame: -1, current: new Float32Array(16), previousFrame: -1, previous: new Float32Array(16) });
        if (seen.frame !== Time.frame) {
            seen.previous.set(seen.current);
            seen.previousFrame = seen.frame;
            seen.current.set(camera.pvMatrix.rawData.subarray(0, 16));
            seen.frame = Time.frame;
        }
        return seen;
    }

    private static _seenBy: WeakMap<Camera3D, { frame: number, current: Float32Array, previousFrame: number, previous: Float32Array }> = new WeakMap();
    private static readonly _zero: ArrayBuffer = new ArrayBuffer(8);
    private static readonly _settings: ArrayBuffer = new ArrayBuffer(SETTINGS_BYTES);
    /** The settings of the first look of the view camera, for its second. */
    private readonly _lateSettings: ArrayBuffer = new ArrayBuffer(SETTINGS_BYTES);

    /** The draw arguments for `camera` this frame; the view camera's for a camera that had no region. */
    private _argsFor(camera: Camera3D | null | undefined): GPUBuffer | null {
        if (this._culledFrame !== Time.frame) return null;
        const region = (camera && this._culledCameras.get(camera)) ?? (this._culledCameras.size ? 0 : undefined);
        return region === undefined ? null : this._regions[region]?.args ?? null;
    }

    /**
     * What was drawn for a camera in the frame before this call; the view camera by default.
     * Null when nothing was picked for it.
     */
    public async readStats(camera?: Camera3D): Promise<ClusterStats | null> {
        const ctx = this._meshCtx;
        const region = camera ? this._culledCameras.get(camera) : this._culledCameras.size ? 0 : undefined;
        const args = region === undefined ? null : this._regions[region]?.args;
        if (!ctx || !args) return null;
        const device = ctx.device;
        // The second look, when the camera had one in that frame.
        const late = this._lateFrame === this._culledFrame && this._culledCameras.get(this._lateCamera!) === region ? this._lateRegion?.args : null;
        const read = device.createBuffer({ size: ARGS_HEAD * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const command = device.createCommandEncoder();
        command.copyBufferToBuffer(args, 0, read, 0, ARGS_HEAD * 4);
        if (late) command.copyBufferToBuffer(late, 0, read, ARGS_HEAD * 4, ARGS_HEAD * 4);
        device.queue.submit([command.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(read.getMappedRange().slice(0));
        read.unmap();
        read.destroy();
        return {
            clusters: words[2] + words[10], wanted: words[0] + words[8], triangles: words[1] + words[9],
            late: words[10], occludedInstances: words[12], occludedClusters: words[13], waiting: words[3] + words[11],
        };
    }

    public nodeUpdate(view: View3D, passType: PassType, renderPassState: RendererPassState, clusterLightingBuffer?: ClusterLightingBuffer): void {
        const group = PULL_GROUP[passType];
        const ctx = view.engine3D.context3D;
        if (group !== undefined && this._prepare(ctx)) {
            const buffers = this._meshBuffers!;
            const materials = this.materials;
            for (let index = 0; index < materials.length; index++) {
                const material = materials[index];
                const base = index * this._slots;
                const declarations = ClusterRenderer._declarations[`${group}:${base}`] ??= ClusterPull(group, base);
                // The colour of an instance arrives as the colour of its vertices.
                if (this._useColors && !material.vertexColors) material.vertexColors = true;
                // A material may be shared by renderers: its passes hold the buffers of the
                // first of them in a frame, and each draws with a bind group of its own.
                let owner = ClusterRenderer._materialOwners.get(material);
                if (!owner) ClusterRenderer._materialOwners.set(material, owner = { renderer: this, frame: Time.frame });
                else if (owner.frame !== Time.frame || owner.renderer.isDestroyed) { owner.renderer = this; owner.frame = Time.frame; }
                const passes = material.getPass(passType);
                if (!passes) continue;
                if (owner.renderer !== this) {
                    // Where the entries of a material start is part of the code of the pass,
                    // on a device whose draws cannot start at an instance of their own.
                    this._refused[index] = passes.some(pass => pass.defineValue['ORI_VERTEX_PULL_DECL'] !== declarations);
                    if (this._refused[index] && !ClusterRenderer._warnedShared) {
                        ClusterRenderer._warnedShared = true;
                        console.warn('ClusterRenderer: on this device (no indirect-first-instance) two cluster renderers can share a material only at the same place of their materials and with the same maxDrawnClusters. One of them is not drawn; give it a material.clone().');
                    }
                    continue;
                }
                this._refused[index] = false;
                for (const pass of passes) {
                    // The code first: a pass rebuilds when a define changes, and has to find it.
                    pass.setDefine('ORI_VERTEX_PULL_DECL', declarations as any);
                    pass.setDefine('USE_VERTEX_PULL', true);
                    pass.setStorageBuffer('clusterVertices', buffers.standIn);
                    pass.setStorageBuffer('clusterIndices', buffers.standIn);
                    pass.setStorageBuffer('clusterInstances', this._instances!);
                    pass.setStorageBuffer('clusterDraws', this._draws!);
                }
            }
        }
        super.nodeUpdate(view, passType, renderPassState, clusterLightingBuffer);
    }

    private static _declarations: { [key: string]: string } = {};
    /** The renderer whose buffers the passes of a material hold, and the frame it put them there. */
    private static _materialOwners: WeakMap<object, { renderer: ClusterRenderer, frame: number }> = new WeakMap();
    private static _warnedShared: boolean = false;
    /** Materials, by their place, this renderer cannot draw with (see nodeUpdate). */
    private _refused: boolean[] = [];
    private _pullGroups: WeakMap<object, { layout: GPUBindGroupLayout, buffers: GPUBuffer[], group: GPUBindGroup }> = new WeakMap();

    /** The buffers of this renderer as the bind group a pass keeps for them. */
    private _pullGroupOf(ctx: Context3D, pass: any, index: number): GPUBindGroup | null {
        const layout: GPUBindGroupLayout = pass.bindGroupLayouts?.[index];
        const infos: { varName: string, binding: number }[] = pass.shaderReflection?.groups?.[index];
        if (!layout || !infos || !this._meshBuffers || !this._instances || !this._draws) return null;
        const named: { [name: string]: GPUBuffer } = {
            clusterVertices: this._meshBuffers.vertices, clusterIndices: this._meshBuffers.indices,
            clusterInstances: this._instances.buffer, clusterDraws: this._draws.buffer,
        };
        const buffers = Object.values(named);
        let entry = this._pullGroups.get(pass);
        if (!entry || entry.layout !== layout || entry.buffers.some((buffer, i) => buffer !== buffers[i])) {
            const entries: GPUBindGroupEntry[] = [];
            for (const info of infos) {
                if (!info) continue;
                if (!named[info.varName]) return null;
                entries.push({ binding: info.binding, resource: { buffer: named[info.varName] } });
            }
            // Draws that were recorded with the old group are recorded again.
            if (entry) pass._bindingVersion++;
            entry = { layout, buffers, group: ctx.device.createBindGroup({ label: 'Cluster buffers', layout, entries }) };
            this._pullGroups.set(pass, entry);
        }
        return entry.group;
    }

    private _draw(view: View3D, passType: PassType, camera: Camera3D | null | undefined, encoder: GPURenderPassEncoder, args: GPUBuffer | null = this._argsFor(camera)): void {
        if (!this.enable || !this._geometry || PULL_GROUP[passType] === undefined) return;
        if (!args) return;
        const ctx = view.engine3D.context3D, gpu = ctx.gpuContext;
        const materials = this.materials, count = Math.min(materials.length, this._mesh?.materialCount ?? 0);
        for (let index = 0; index < count; index++) {
            const material = materials[index];
            if (this._refused[index]) continue;
            if (!material.castShadow && (passType === PassType.SHADOW || passType === PassType.POINT_SHADOW)) continue;
            const passes = material.getPass(passType);
            if (!passes) continue;
            for (const pass of passes) {
                // A pass that was not told where its vertices come from draws nothing.
                if (!pass.pipeline || !pass.defineValue['USE_VERTEX_PULL']) continue;
                const own = this._pullGroupOf(ctx, pass, PULL_GROUP[passType]);
                if (!own) continue;
                gpu.bindGeometryBuffer(encoder, this._geometry);
                gpu.bindPipeline(encoder, pass);
                encoder.setBindGroup(PULL_GROUP[passType], own);
                encoder.drawIndirect(args, (ARGS_HEAD + index * 4) * 4);
                gpu.drawCount++;
            }
        }
    }

    public renderPass2(view: View3D, passType: PassType, rendererPassState: RendererPassState, clusterLightingBuffer: ClusterLightingBuffer, encoder: GPURenderPassEncoder, useBundle: boolean = false): void {
        this._draw(view, passType, rendererPassState?.camera3D ?? view.camera, encoder);
    }

    public recordRenderPass2(view: View3D, passType: PassType, rendererPassState: RendererPassState, clusterLightingBuffer: ClusterLightingBuffer, encoder: GPURenderPassEncoder, useBundle: boolean = false): void {
        // Recorded once and replayed: the arguments of the view camera, whatever replays it.
        this._draw(view, passType, view.camera, encoder);
    }

    public renderPass(view: View3D, passType: PassType, renderContext: RenderContext): void {
        this._draw(view, passType, renderContext.gpuCullCamera ?? view.camera, renderContext.encoder);
    }

    public destroy(force?: boolean): void {
        if (this._hookScene) CameraCullHooks.remove(this._hookScene, this);
        this._hookScene = null;
        this._releaseRegions();
        this._releaseMesh();
        this._instances?.destroy();
        this._draws?.destroy();
        this._found?.destroy();
        this._instances = this._draws = null;
        this._late?.destroy();
        this._found = this._late = null;
        this._mesh?.pageListeners.delete(this._onPage);
        this._mesh = null;
        super.destroy(force);
    }
}

/** The determinant of the upper 3 x 3 of the matrix at `o`. */
function determinant(m: ArrayLike<number>, o: number): number {
    return m[o] * (m[o + 5] * m[o + 10] - m[o + 6] * m[o + 9]) + m[o + 1] * (m[o + 6] * m[o + 8] - m[o + 4] * m[o + 10]) + m[o + 2] * (m[o + 4] * m[o + 9] - m[o + 5] * m[o + 8]);
}

/** How far a point is from a triangle; `a`, `b` and `c` are where its corners start in `v`. */
function pointToTriangle(px: number, py: number, pz: number, v: Float32Array, a: number, b: number, c: number): number {
    const abx = v[b] - v[a], aby = v[b + 1] - v[a + 1], abz = v[b + 2] - v[a + 2];
    const acx = v[c] - v[a], acy = v[c + 1] - v[a + 1], acz = v[c + 2] - v[a + 2];
    const apx = px - v[a], apy = py - v[a + 1], apz = pz - v[a + 2];
    // The nearest point as a + s * ab + t * ac, by the region of the triangle it falls in.
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    let s: number, t: number;
    if (d1 <= 0 && d2 <= 0) { s = 0; t = 0; } else {
        const bpx = px - v[b], bpy = py - v[b + 1], bpz = pz - v[b + 2];
        const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
        const cpx = px - v[c], cpy = py - v[c + 1], cpz = pz - v[c + 2];
        const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
        const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
        if (d3 >= 0 && d4 <= d3) { s = 1; t = 0; }
        else if (vc <= 0 && d1 >= 0 && d3 <= 0) { s = d1 / (d1 - d3 || 1); t = 0; }
        else if (d6 >= 0 && d5 <= d6) { s = 0; t = 1; }
        else if (vb <= 0 && d2 >= 0 && d6 <= 0) { s = 0; t = d2 / (d2 - d6 || 1); }
        else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { t = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1); s = 1 - t; }
        else { const sum = va + vb + vc || 1; s = vb / sum; t = vc / sum; }
    }
    return Math.hypot(apx - s * abx - t * acx, apy - s * aby - t * acy, apz - s * abz - t * acz);
}
