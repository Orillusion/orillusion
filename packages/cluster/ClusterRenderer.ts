import {
    BoundingBox, Camera3D, CameraCullHooks, CameraCulled, ClusterLightingBuffer, Context3D, GeometryBase, Matrix4, MeshRenderer,
    PassType, Reference, RenderContext, RendererPassState, StorageGPUBuffer, Time, Vector3, VertexAttributeName, View3D,
} from '@orillusion/core';
import { ClusterMesh, CLUSTER_STRIDE } from './ClusterMesh';
import { ClusterCull_cs } from './shader/ClusterCull_cs';
import { ClusterPull } from './shader/ClusterPull';

/** The buffers of a mesh on one device, shared by the renderers that draw it. */
interface MeshBuffers {
    vertices: StorageGPUBuffer;
    indices: StorageGPUBuffer;
    clusters: GPUBuffer;
    users: number;
}

/** What one camera of a frame draws from. */
interface CullRegion {
    /** `drawIndirect` arguments, then the clusters found and the triangles drawn. */
    args: GPUBuffer;
    settings: GPUBuffer;
    bindGroup: GPUBindGroup | null;
}

/** What {@link ClusterRenderer.readStats} reports. */
export interface ClusterStats {
    /** Clusters drawn. */
    clusters: number;
    /** Clusters that should have been drawn; more than `clusters` when {@link ClusterRenderer.maxDrawnClusters} is too small. */
    wanted: number;
    /** Triangles drawn. */
    triangles: number;
}

const SETTINGS_BYTES = 256;
const ARGS_BYTES = 32;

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
 * The mesh is rigid: no skin, no morph targets. The material is opaque or alpha-tested,
 * and belongs to this renderer alone: it carries the renderer's buffers, so neither a
 * `MeshRenderer` nor another cluster renderer can share it (give each a
 * `material.clone()`). Materials built on the engine's standard vertex stage work
 * (`LitMaterial`, `UnLitMaterial`).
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

    private _mesh: ClusterMesh | null = null;
    private _meshBuffers: MeshBuffers | null = null;
    private _meshCtx: Context3D | null = null;
    private _instanceData: Float32Array = new Float32Array(0);
    private _instanceCount: number = 0;
    private _instances: StorageGPUBuffer | null = null;
    private _instancesDirty: boolean = false;
    private _draws: StorageGPUBuffer | null = null;
    private _maxDrawn: number = 1 << 16;
    private readonly _regionCount: number = Math.max(1, ClusterRenderer.CULL_CAMERAS);
    private _regions: CullRegion[] = [];
    private _culledCameras: Map<Camera3D, number> = new Map();
    private _culledFrame: number = -1;
    private _hookScene: any = null;

    private static _meshBuffers: WeakMap<ClusterMesh, Map<Context3D, MeshBuffers>> = new WeakMap();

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
        this._mesh = mesh;
        this._releaseRegions();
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
        // Let go, not destroyed: bind groups of the frame in flight still name it.
        this._draws = null;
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
        let data: Float32Array;
        if (matrices instanceof Float32Array) {
            count = Math.min(count ?? Infinity, Math.floor(matrices.length / 16));
            data = matrices.slice(0, count * 16);
        } else {
            count = Math.min(count ?? Infinity, matrices.length);
            data = new Float32Array(count * 16);
            for (let i = 0; i < count; i++) data.set(matrices[i].rawData.subarray(0, 16), i * 16);
        }
        // A buffer of another size is another buffer; the old one is let go.
        if (count !== this._instanceCount) {
            this._instances = null;
            this._releaseRegions();
        }
        this._instanceData = data;
        this._instanceCount = count;
        this._instancesDirty = true;
        this._updateBounds();
    }

    /** The matrix of one instance; as {@link setInstances}, for one. */
    public setInstanceMatrix(index: number, matrix: Matrix4 | Float32Array): void {
        if (index < 0 || index >= this._instanceCount) return;
        this._instanceData.set((matrix instanceof Float32Array ? matrix : matrix.rawData).subarray(0, 16), index * 16);
        this._instancesDirty = true;
    }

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
            const o = i * 16;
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
            const vertices = new StorageGPUBuffer(Math.max(8, mesh.vertices.length));
            vertices.visibility = GPUShaderStage.VERTEX;
            vertices.setFloat32Array('data', mesh.vertices);
            vertices.apply(ctx);
            const indices = new StorageGPUBuffer(Math.max(4, mesh.indices.length));
            indices.visibility = GPUShaderStage.VERTEX;
            indices.setUint32Array('data', mesh.indices);
            indices.apply(ctx);
            const clusters = ctx.device.createBuffer({ label: 'Cluster table', size: Math.max(CLUSTER_STRIDE * 4, mesh.clusters.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            ctx.device.queue.writeBuffer(clusters, 0, mesh.clusters.buffer as ArrayBuffer, mesh.clusters.byteOffset, mesh.clusters.byteLength);
            buffers = { vertices, indices, clusters, users: 0 };
            byCtx.set(ctx, buffers);
        }
        buffers.users++;
        this._meshBuffers = buffers;
        this._meshCtx = ctx;
        return buffers;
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
        buffers.clusters.destroy();
    }

    private _releaseRegions(): void {
        for (const region of this._regions) {
            region?.args.destroy();
            region?.settings.destroy();
        }
        this._regions.length = 0;
        this._culledFrame = -1;
    }

    /** Create what is missing and upload what changed. False when there is nothing to draw. */
    private _prepare(ctx: Context3D): boolean {
        const mesh = this._mesh;
        if (!mesh || !this._instanceCount || !mesh.clusterCount) return false;
        this._buffersOf(ctx);
        if (!this._instances) {
            this._instances = new StorageGPUBuffer(this._instanceCount * 16);
            this._instances.visibility = GPUShaderStage.VERTEX;
            this._instancesDirty = true;
        }
        if (this._instancesDirty) {
            this._instancesDirty = false;
            this._instances.setFloat32Array('data', this._instanceData);
            this._instances.apply(ctx);
        }
        if (!this._draws) {
            // Without the feature an indirect draw starts at instance 0: one region.
            const regions = ctx.device.features.has('indirect-first-instance') ? this._regionCount : 1;
            this._draws = new StorageGPUBuffer(this._maxDrawn * 4 * regions);
            this._draws.visibility = GPUShaderStage.VERTEX;
            (this._draws as any)._boundCtx ||= ctx;
            (this._draws as any)._regions = regions;
        }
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

        const pipelines = ctx.cache(ClusterCull_cs, () => {
            const module = device.createShaderModule({ label: 'ClusterCull', code: ClusterCull_cs });
            const layout = device.createBindGroupLayout({
                label: 'ClusterCull',
                entries: [
                    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
                    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
                    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
                    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                    { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                ],
            });
            const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
            return {
                layout,
                cull: device.createComputePipeline({ label: 'ClusterCull', layout: pipelineLayout, compute: { module, entryPoint: 'CsMain' } }),
                finish: device.createComputePipeline({ label: 'ClusterCull finish', layout: pipelineLayout, compute: { module, entryPoint: 'CsFinish' } }),
            };
        });

        const slot = this._regions[region] ??= {
            args: device.createBuffer({ label: 'Cluster draw arguments', size: ARGS_BYTES, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
            settings: device.createBuffer({ label: 'ClusterCull settings', size: SETTINGS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
            bindGroup: null,
        };
        slot.bindGroup ??= device.createBindGroup({
            layout: pipelines.layout,
            entries: [
                { binding: 0, resource: { buffer: slot.settings } },
                { binding: 1, resource: { buffer: this._instances!.buffer } },
                { binding: 2, resource: { buffer: buffers.clusters } },
                { binding: 3, resource: { buffer: this._draws!.buffer } },
                { binding: 4, resource: { buffer: slot.args } },
            ],
        });

        const data = ClusterRenderer._settings, f32 = new Float32Array(data), u32 = new Uint32Array(data);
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
        f32[47] = 0;
        f32.set(mesh.sphere, 48);
        f32.set(mesh.lodSphere, 52);
        const offset = region * this._maxDrawn;
        u32[56] = this._instanceCount; u32[57] = mesh.clusterCount; u32[58] = this._maxDrawn; u32[59] = offset;
        u32[60] = planeCount; u32[61] = world.index; u32[62] = 0; u32[63] = 0;
        device.queue.writeBuffer(slot.settings, 0, data);
        const args = ClusterRenderer._args;
        args[0] = mesh.maxTriangles * 3; args[1] = 0; args[2] = 0; args[3] = offset;
        args[4] = 0; args[5] = 0; args[6] = 0; args[7] = 0;
        device.queue.writeBuffer(slot.args, 0, args.buffer as ArrayBuffer);

        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        const pass = command.beginComputePass({ label: 'ClusterCull' });
        pass.setBindGroup(0, slot.bindGroup);
        pass.setPipeline(pipelines.cull);
        pass.dispatchWorkgroups(Math.ceil(this._instanceCount / 64));
        pass.setPipeline(pipelines.finish);
        pass.dispatchWorkgroups(1);
        pass.end();
        gpu.endCommandEncoder(command);
        this._culledCameras.set(camera, region);
    }

    private static readonly _settings: ArrayBuffer = new ArrayBuffer(SETTINGS_BYTES);
    private static readonly _args: Uint32Array = new Uint32Array(ARGS_BYTES / 4);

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
        const read = device.createBuffer({ size: ARGS_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const command = device.createCommandEncoder();
        command.copyBufferToBuffer(args, 0, read, 0, ARGS_BYTES);
        device.queue.submit([command.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const words = new Uint32Array(read.getMappedRange().slice(0));
        read.unmap();
        read.destroy();
        return { clusters: words[1], wanted: words[4], triangles: words[5] };
    }

    public nodeUpdate(view: View3D, passType: PassType, renderPassState: RendererPassState, clusterLightingBuffer?: ClusterLightingBuffer): void {
        const group = PULL_GROUP[passType];
        const ctx = view.engine3D.context3D;
        if (group !== undefined && this._prepare(ctx)) {
            const buffers = this._meshBuffers!;
            const declarations = ClusterRenderer._declarations[group] ??= ClusterPull(group);
            for (const material of this.materials) {
                const owner = ClusterRenderer._materialOwners.get(material);
                if (owner !== this) {
                    if (owner && !owner.isDestroyed && owner.materials.includes(material) && !ClusterRenderer._warnedShared) {
                        ClusterRenderer._warnedShared = true;
                        console.warn('ClusterRenderer: a material is used by two cluster renderers, and only one of them will be drawn with it. Give each renderer a material.clone().');
                    }
                    ClusterRenderer._materialOwners.set(material, this);
                }
                const passes = material.getPass(passType);
                if (!passes) continue;
                for (const pass of passes) {
                    // The code first: a pass rebuilds when a define changes, and has to find it.
                    pass.setDefine('ORI_VERTEX_PULL_DECL', declarations as any);
                    pass.setDefine('USE_VERTEX_PULL', true);
                    pass.setStorageBuffer('clusterVertices', buffers.vertices);
                    pass.setStorageBuffer('clusterIndices', buffers.indices);
                    pass.setStorageBuffer('clusterInstances', this._instances!);
                    pass.setStorageBuffer('clusterDraws', this._draws!);
                }
            }
        }
        super.nodeUpdate(view, passType, renderPassState, clusterLightingBuffer);
    }

    private static _declarations: { [group: number]: string } = {};
    private static _materialOwners: WeakMap<object, ClusterRenderer> = new WeakMap();
    private static _warnedShared: boolean = false;

    private _draw(view: View3D, passType: PassType, camera: Camera3D | null | undefined, encoder: GPURenderPassEncoder): void {
        if (!this.enable || !this._geometry || PULL_GROUP[passType] === undefined) return;
        const args = this._argsFor(camera);
        if (!args) return;
        const gpu = view.engine3D.context3D.gpuContext;
        for (const material of this.materials) {
            if (!material.castShadow && (passType === PassType.SHADOW || passType === PassType.POINT_SHADOW)) continue;
            const passes = material.getPass(passType);
            if (!passes) continue;
            for (const pass of passes) {
                // A pass that was not told where its vertices come from draws nothing.
                if (!pass.pipeline || !pass.defineValue['USE_VERTEX_PULL']) continue;
                gpu.bindGeometryBuffer(encoder, this._geometry);
                gpu.bindPipeline(encoder, pass);
                encoder.drawIndirect(args, 0);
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
        this._instances = this._draws = null;
        this._mesh = null;
        super.destroy(force);
    }
}
