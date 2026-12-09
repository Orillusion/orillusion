import { GPUFrustumCull_cs, GPUFrustumCullHiZ_cs } from '../../../assets/shader/compute/GPUFrustumCull_cs';
import { ShaderLib } from '../../../assets/shader/ShaderLib';
import { Camera3D } from '../../../core/Camera3D';
import { RenderNode } from '../../../components/renderer/RenderNode';
import { MeshRenderer } from '../../../components/renderer/MeshRenderer';
import { Context3D, bindCtx } from '../../graphics/webGpu/Context3D';
import { ComputeShader } from '../../graphics/webGpu/shader/ComputeShader';
import { StorageGPUBuffer } from '../../graphics/webGpu/core/buffer/StorageGPUBuffer';
import { UniformGPUBuffer } from '../../graphics/webGpu/core/buffer/UniformGPUBuffer';
import { Texture } from '../../graphics/webGpu/core/texture/Texture';

/**
 * GPU-driven mesh culling system.
 *
 * Every frame {@link sync} assigns each cullable draw of the scene a slot
 * and uploads its world-space AABB and draw arguments; {@link execute} then
 * runs a compute pass that tests every slot against the camera frustum and
 * writes one `drawIndexedIndirect` command per slot, with `instanceCount = 0`
 * for the culled ones. With {@link occlusion} it also rejects slots hidden
 * behind what the previous frame drew (Hi-Z). The renderer draws slot `i` with
 * `drawIndexedIndirect(drawCmdsBuffer, i * 20)` — see
 * {@link RenderNode.renderPass2} — so the visibility decision never comes
 * back to the CPU.
 *
 * What is culled on the GPU: non-instanced indexed draws of plain
 * `MeshRenderer` nodes, plus nodes that opt in (see {@link isCullable}).
 * Everything else keeps the direct draw path.
 *
 * **Output buffers** (one entry per slot):
 *   - `drawCmdsBuffer` — 5 × u32 indexed indirect arguments
 *   - `visibilityBuffer` — u32, 1 visible / 0 culled
 *   - `drawCountBuffer` — single u32, number of visible slots
 *
 * @group GFX
 */
export class GPUCullSystem {
    /** Bytes of one indexed indirect draw command. */
    public static readonly DRAW_CMD_BYTES = 20;
    /** 32-bit words of per-slot metadata: 3 × vec4. */
    private static readonly STRIDE = 12;
    /** 32-bit words of the settings uniform: 6 planes, 4 counters, a matrix, 4 Hi-Z words. */
    private static readonly SETTINGS_WORDS = 48;

    private static readonly UNBOUNDED_MIN = { x: -1e30, y: -1e30, z: -1e30 };
    private static readonly UNBOUNDED_MAX = { x: 1e30, y: 1e30, z: 1e30 };

    private readonly _ctx: Context3D;

    private _capacity: number = 0;
    private _slotCount: number = 0;

    private _staging: ArrayBuffer | null = null;
    private _stagingF32: Float32Array | null = null;
    private _stagingU32: Uint32Array | null = null;
    private readonly _settings = new ArrayBuffer(GPUCullSystem.SETTINGS_WORDS * 4);
    private readonly _settingsF32 = new Float32Array(this._settings);
    private readonly _settingsU32 = new Uint32Array(this._settings);
    private readonly _zero = new Uint32Array(1);

    private _meshMetadataBuffer: StorageGPUBuffer | null = null;
    private _visibilityBuffer: StorageGPUBuffer | null = null;
    private _drawCmdsBuffer: StorageGPUBuffer | null = null;
    private _drawCountBuffer: StorageGPUBuffer | null = null;
    private _settingsBuffer: UniformGPUBuffer | null = null;
    private _compute: ComputeShader | null = null;
    /** Same pass with the Hi-Z occlusion test; only built when {@link occlusion} is on. */
    private _computeHiZ: ComputeShader | null = null;

    /**
     * Also cull by occlusion against the depth pyramid given to
     * {@link setHiZ}. Set before the first {@link sync}.
     *
     * The pyramid holds the previous frame, so the test is one frame behind:
     * something that was hidden and comes into view (the camera or an
     * occluder moved) is drawn one frame late. Slots whose box was not
     * completely inside the previous frame's view are never rejected.
     */
    public occlusion: boolean = false;
    private _hiz: Texture | null = null;
    private _hizGpu: GPUTexture | null = null;
    private _hizMips: number = 1;
    /** View-projection the pyramid was rendered with, and the camera it belongs to. */
    private readonly _prevViewProj = new Float32Array(16);
    private _prevCamera: Camera3D | null = null;
    /** True when the last {@link execute} ran the occlusion test. For tests and debugging. */
    public occlusionActive: boolean = false;

    /** Bumped by every {@link sync}; a node's slot is valid only for the sync that wrote it. */
    private _syncId: number = 0;
    /** Camera the current draw commands were culled against; null until {@link execute} ran. */
    private _camera: Camera3D | null = null;

    constructor(ctx: Context3D) {
        this._ctx = ctx;
    }

    /** Number of draw slots synced this frame. */
    public get meshCount(): number { return this._slotCount; }
    public get visibilityBuffer(): StorageGPUBuffer | null { return this._visibilityBuffer; }
    public get drawCmdsBuffer(): StorageGPUBuffer | null { return this._drawCmdsBuffer; }
    public get drawCountBuffer(): StorageGPUBuffer | null { return this._drawCountBuffer; }

    /**
     * The max-depth pyramid of the previous frame's opaque scene (see
     * `HiZPass`), or null when there is none; call every frame before
     * {@link execute}.
     * @param mipLevelCount number of mip levels of `texture`
     */
    public setHiZ(texture: Texture | null, mipLevelCount: number = 1): void {
        this._hiz = texture;
        this._hizMips = Math.max(1, mipLevelCount);
    }

    /**
     * True for a node whose draws this system culls: a non-instanced indexed
     * mesh that is a plain {@link MeshRenderer} or opted in through
     * {@link RenderNode.gpuCull}. Renderer subclasses (skinned, morph, sprite,
     * water, dynamic graphics...) may draw outside their bound, so they stay
     * on the direct draw path unless they opt in.
     */
    public static isCullable(node: RenderNode): boolean {
        if (!node.geometry || !node.object3D || node.instanceCount > 0 || node.drawType === 2) return false;
        if (node.gpuCull !== undefined) return node.gpuCull;
        return node.constructor === MeshRenderer;
    }

    /** Number of draw calls {@link RenderNode.renderPass2} issues for a node, one slot each. */
    private static drawsOf(node: RenderNode): number {
        return Math.max(node.materials?.length ?? 0, node.geometry.subGeometries.length);
    }

    /**
     * Rebuild the slot table from this frame's render lists and stage every
     * slot's bounds and draw arguments. Slots are reassigned each frame, so
     * nodes that left the lists simply stop having one.
     */
    public sync(...lists: RenderNode[][]): void {
        this._camera = null;
        const syncId = ++this._syncId;
        // Worst case every node is cullable; sizing up front lets one loop assign and write.
        let draws = 0;
        for (const list of lists) {
            for (let n = 0; n < list.length; n++) {
                const node = list[n];
                if (node.geometry) draws += GPUCullSystem.drawsOf(node);
            }
        }
        this._ensureCapacity(draws);

        let count = 0;
        for (const list of lists) {
            for (let n = 0; n < list.length; n++) {
                const node = list[n];
                // The slot lives on the node (no per-frame map); owner + syncId tell
                // whether it belongs to this system and this frame.
                if (node._gpuCullOwner === this && node._gpuCullSync === syncId) continue;
                if (!GPUCullSystem.isCullable(node)) continue;
                node._gpuCullOwner = this;
                node._gpuCullSync = syncId;
                node._gpuCullSlot = count;
                count += this._writeMetadata(count, node);
            }
        }
        this._slotCount = count;
    }

    /**
     * Byte offset of a node's indirect draw command in {@link drawCmdsBuffer},
     * or -1 when the node has no slot this frame or the commands were culled
     * for a different camera (the caller then draws directly).
     * @param node render node about to be drawn
     * @param drawIndex index of the draw within the node (material / sub-geometry index)
     * @param camera camera of the pass that is drawing
     */
    public getDrawOffset(node: RenderNode, drawIndex: number, camera: Camera3D): number {
        if (this._camera !== camera || node._gpuCullOwner !== this || node._gpuCullSync !== this._syncId) return -1;
        return (node._gpuCullSlot + drawIndex) * GPUCullSystem.DRAW_CMD_BYTES;
    }

    /** Slot of a node's first draw this frame, or -1. For tests and debugging. */
    public getSlot(node: RenderNode): number {
        return node._gpuCullOwner === this && node._gpuCullSync === this._syncId ? node._gpuCullSlot : -1;
    }

    private _ensureCapacity(want: number): void {
        if (want <= this._capacity) return;
        this._capacity = Math.max(64, Math.ceil(want * 1.5));
        this._staging = new ArrayBuffer(this._capacity * GPUCullSystem.STRIDE * 4);
        this._stagingF32 = new Float32Array(this._staging);
        this._stagingU32 = new Uint32Array(this._staging);
        this._createBuffers();
    }

    private _createBuffers(): void {
        const ctx = this._ctx;
        // Growing happens in sync(), before this frame records any draw, and the
        // command buffers of earlier frames are already submitted.
        for (const b of [this._meshMetadataBuffer, this._visibilityBuffer, this._drawCmdsBuffer]) b?.destroy();

        ShaderLib.register('GPUFrustumCull_cs', GPUFrustumCull_cs);
        this._compute = new ComputeShader(GPUFrustumCull_cs);
        if (this.occlusion) {
            ShaderLib.register('GPUFrustumCullHiZ_cs', GPUFrustumCullHiZ_cs);
            this._computeHiZ = new ComputeShader(GPUFrustumCullHiZ_cs);
            this._hizGpu = null;
        }
        const bound = <T extends { _boundCtx: Context3D | null }>(b: T): T => { bindCtx(b, ctx); return b; };

        this._settingsBuffer ??= bound(new UniformGPUBuffer(GPUCullSystem.SETTINGS_WORDS));
        this._drawCountBuffer ??= bound(new StorageGPUBuffer(1, GPUBufferUsage.COPY_SRC));
        this._meshMetadataBuffer = bound(new StorageGPUBuffer(this._capacity * GPUCullSystem.STRIDE));
        this._visibilityBuffer = bound(new StorageGPUBuffer(this._capacity, GPUBufferUsage.COPY_SRC));
        this._drawCmdsBuffer = bound(new StorageGPUBuffer(this._capacity * 5, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));

        for (const compute of [this._compute, this._computeHiZ]) {
            if (!compute) continue;
            compute.setUniformBuffer('cullSettings', this._settingsBuffer);
            compute.setStorageBuffer('meshes', this._meshMetadataBuffer);
            compute.setStorageBuffer('visibility', this._visibilityBuffer);
            compute.setStorageBuffer('drawCmds', this._drawCmdsBuffer);
            compute.setStorageBuffer('drawCount', this._drawCountBuffer);
            compute.workerSizeX = Math.max(1, Math.ceil(this._capacity / 64));
            compute.workerSizeY = 1;
            compute.workerSizeZ = 1;
        }
    }

    /** Stage the metadata of every draw of a node; returns the number of slots written. */
    private _writeMetadata(slot: number, node: RenderNode): number {
        const f32 = this._stagingF32!, u32 = this._stagingU32!;
        // World-space AABB; Entity.bound re-transforms it when the transform changed.
        const bound = node.object3D.bound;
        let bMin: { x: number, y: number, z: number } = bound?.min, bMax: { x: number, y: number, z: number } = bound?.max;
        // A bound that is missing, inverted (empty) or not finite can not be trusted to
        // reject the mesh: give it a box no plane can exclude.
        if (!bMin || !bMax || !(bMin.x <= bMax.x && bMin.y <= bMax.y && bMin.z <= bMax.z)
            || !Number.isFinite(bMin.x + bMin.y + bMin.z + bMax.x + bMax.y + bMax.z)) {
            bMin = GPUCullSystem.UNBOUNDED_MIN; bMax = GPUCullSystem.UNBOUNDED_MAX;
        }
        const matrixIndex = node.object3D.transform._worldMatrix.index;
        const enabled = node.enable && node.transform.enable && !node.isDestroyed ? 1 : 0;
        const subGeometries = node.geometry.subGeometries;
        const draws = GPUCullSystem.drawsOf(node);
        for (let i = 0; i < draws; i++) {
            // Same sub-geometry / lod selection as RenderNode.renderPass2.
            const sub = i >= subGeometries.length ? subGeometries[0] : subGeometries[i];
            const lod = sub?.lodLevels?.[node.lodLevel];
            const base = (slot + i) * GPUCullSystem.STRIDE;
            f32[base + 0] = bMin.x; f32[base + 1] = bMin.y; f32[base + 2] = bMin.z;
            u32[base + 3] = matrixIndex;
            f32[base + 4] = bMax.x; f32[base + 5] = bMax.y; f32[base + 6] = bMax.z;
            u32[base + 7] = lod?.indexCount ?? 0;
            u32[base + 8] = lod?.indexStart ?? 0;
            u32[base + 9] = 0;      // baseVertex
            u32[base + 10] = 1;     // instanceCount
            u32[base + 11] = lod ? enabled : 0;
        }
        return draws;
    }

    /** Dispatch the cull compute pass for the slots staged by {@link sync}. */
    public execute(camera: Camera3D): void {
        if (this._slotCount === 0 || !this._compute) return;
        const ctx = this._ctx;
        const queue = ctx.device.queue;

        queue.writeBuffer(this._meshMetadataBuffer!.buffer, 0, this._staging!, 0, this._slotCount * GPUCullSystem.STRIDE * 4);

        // Camera3D keeps `frustum.planes` (xyz = inward normal, w = offset) current.
        const planes = camera.frustum.planes;
        for (let p = 0; p < 6; p++) {
            const plane = planes[p];
            this._settingsF32[p * 4 + 0] = plane.x;
            this._settingsF32[p * 4 + 1] = plane.y;
            this._settingsF32[p * 4 + 2] = plane.z;
            this._settingsF32[p * 4 + 3] = plane.w;
        }
        this._settingsU32[24] = this._slotCount;

        // Occlusion needs the pyramid and the matrix it was rendered with: the
        // previous execute() of this same camera. The first frame, and the
        // first frame after switching cameras, only cull by frustum.
        let compute = this._compute;
        const hiz = this._computeHiZ ? this._hiz : null;
        let occlusion = !!hiz && this._prevCamera === camera;
        if (hiz) {
            const gpuTexture = hiz.getGPUTexture();
            if (gpuTexture !== this._hizGpu) {
                // New or resized pyramid: nothing has been written to it yet,
                // so it can not be tested against this frame, and the bind
                // group has to be rebuilt.
                occlusion = false;
                this._hizGpu = gpuTexture;
                // The texture's own view shows a single mip level; the test reads
                // the level that fits each footprint, so bind a view of the whole chain.
                const allMips = gpuTexture.createView({ label: 'GPUCull_HiZ' });
                const pyramid: Texture = Object.create(hiz);
                pyramid.getGPUView = () => allMips;
                this._computeHiZ!.setSamplerTexture('hizTex', pyramid);
                this._computeHiZ!.bindGroups[0] = null;
            }
            compute = this._computeHiZ!;
            this._settingsF32.set(this._prevViewProj, 28);
            this._settingsF32[44] = hiz.width;
            this._settingsF32[45] = hiz.height;
        }
        this._settingsU32[25] = occlusion ? 1 : 0;
        this._settingsU32[26] = this._hizMips;
        this.occlusionActive = occlusion;
        queue.writeBuffer(this._settingsBuffer!.buffer, 0, this._settings);
        queue.writeBuffer(this._drawCountBuffer!.buffer, 0, this._zero);

        const gpu = ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        gpu.computeCommand(command, [compute]);
        gpu.endCommandEncoder(command);
        this._camera = camera;

        // What this frame renders is what the next frame's pyramid shows.
        this._prevViewProj.set(camera.pvMatrix.rawData);
        this._prevCamera = camera;
    }

    /** Release the GPU buffers. */
    public destroy(): void {
        for (const b of [this._meshMetadataBuffer, this._visibilityBuffer, this._drawCmdsBuffer, this._drawCountBuffer, this._settingsBuffer]) {
            b?.destroy();
        }
        this._meshMetadataBuffer = this._visibilityBuffer = this._drawCmdsBuffer = this._drawCountBuffer = null;
        this._settingsBuffer = null;
        this._compute = this._computeHiZ = null;
        this._hiz = this._hizGpu = null;
        this._prevCamera = null;
        this._syncId++;
        this._capacity = this._slotCount = 0;
        this._camera = null;
    }
}
