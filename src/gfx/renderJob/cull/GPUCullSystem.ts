import { GPUFrustumCull_cs, GPUFrustumCullHiZ_cs, GPUFrustumCullLate_cs } from '../../../assets/shader/compute/GPUFrustumCull_cs';
import { ShaderLib } from '../../../assets/shader/ShaderLib';
import { Camera3D } from '../../../core/Camera3D';
import { Entity } from '../../../core/entities/Entity';
import { RenderNode } from '../../../components/renderer/RenderNode';
import { MeshRenderer } from '../../../components/renderer/MeshRenderer';
import { Context3D, bindCtx } from '../../graphics/webGpu/Context3D';
import { ComputeShader } from '../../graphics/webGpu/shader/ComputeShader';
import { StorageGPUBuffer } from '../../graphics/webGpu/core/buffer/StorageGPUBuffer';
import { UniformGPUBuffer } from '../../graphics/webGpu/core/buffer/UniformGPUBuffer';
import { Texture } from '../../graphics/webGpu/core/texture/Texture';
import { GPUCullView } from './GPUCullView';

/**
 * Indirect draw commands culled for one camera: what a pass needs to draw
 * the slots of a {@link GPUCullSystem}. The system itself is the one of the
 * view camera; {@link GPUCullView} is one of another camera.
 *
 * @group GFX
 */
export interface GPUCullDraws {
    /** One 5 x u32 indexed indirect command per slot. */
    readonly drawCmdsBuffer: StorageGPUBuffer | null;
    /** See {@link GPUCullSystem.structureVersion}. */
    readonly structureVersion: number;
    /** Camera the current commands were culled for, or null when there are none this frame. */
    readonly culledCamera: Camera3D | null;
    /** Byte offset of a node's command in {@link drawCmdsBuffer}, or -1 to draw it directly. */
    getDrawOffset(node: RenderNode, drawIndex: number, camera: Camera3D): number;
}

/**
 * GPU-driven mesh culling system.
 *
 * Every frame {@link sync} assigns each cullable draw of the scene a slot
 * and uploads its world-space AABB and draw arguments; {@link execute} then
 * runs a compute pass that tests every slot against the camera frustum and
 * writes one `drawIndexedIndirect` command per slot, with `instanceCount = 0`
 * for the culled ones. With {@link occlusion} it also rejects slots hidden
 * behind what the previous frame drew (Hi-Z), and {@link executeLate} brings
 * back the ones that are in view this frame. The renderer draws slot `i` with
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
export class GPUCullSystem implements GPUCullDraws {
    /** Bytes of one indexed indirect draw command. */
    public static readonly DRAW_CMD_BYTES = 20;
    /** 32-bit words of per-slot metadata: 3 × vec4. */
    private static readonly STRIDE = 12;
    /** 32-bit words of the settings uniform: 6 planes, 4 counters, a matrix, 4 Hi-Z words. */
    public static readonly SETTINGS_WORDS = 48;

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
    /** The second look of {@link executeLate}, its settings and its commands. */
    private _computeLate: ComputeShader | null = null;
    private _lateSettingsBuffer: UniformGPUBuffer | null = null;
    private _lateCmdsBuffer: StorageGPUBuffer | null = null;
    private _lateSync: number = -1;
    private readonly _late: GPUCullDraws = {
        getDrawOffset: (node, drawIndex, camera) =>
            this._lateSync === this._syncId && this._camera === camera ? this.slotOffset(node, drawIndex) : -1,
    } as GPUCullDraws;

    /**
     * Also cull by occlusion against the depth pyramid given to
     * {@link setHiZ}. Set before the first {@link sync}.
     *
     * The pyramid holds the previous frame, so the test is one frame behind:
     * something that was hidden and comes into view (the camera or an
     * occluder moved) is rejected once more. {@link executeLate} finds those
     * slots so they can still be drawn in the same frame. Slots whose box
     * was not completely inside the previous frame's view are never rejected.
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

    /** Bumped by every {@link sync}: what was culled for a camera is valid for one sync. */
    private _syncId: number = 0;
    /** Bumped by every full pass of {@link sync}; a node's slot is valid for the layout that assigned it. */
    private _layoutId: number = 0;
    /**
     * Bumped by {@link sync} when what the lists draw changed since the sync
     * before: a node entered, left or moved in the lists, was enabled or
     * disabled, or got another geometry, material, layer or shadow setting. While it stands
     * still every node keeps its slot, which is what lets
     * {@link GPUCullDrawList} replay its draws from a bundle.
     */
    public structureVersion: number = 0;
    /** What the last sync saw, flattened, to tell whether this one sees the same. */
    private readonly _structure: unknown[] = [];
    /** Per first slot of a node: the node, its bound version and draw count when the box was staged. */
    private readonly _slotNodes: RenderNode[] = [];
    private readonly _slotBoundVersions: number[] = [];
    private readonly _slotDraws: number[] = [];
    private _structureAt: number = 0;
    private _structureChanged: boolean = false;
    /** Camera the current draw commands were culled against; null until {@link execute} ran. */
    private _camera: Camera3D | null = null;

    constructor(ctx: Context3D) {
        this._ctx = ctx;
        GPUCullSystem._systems.add(this);
        Entity._cullQueue ??= [];
        Object.defineProperties(this._late, {
            drawCmdsBuffer: { get: () => this._lateCmdsBuffer },
            structureVersion: { get: () => this.structureVersion },
            culledCamera: { get: () => this._lateSync === this._syncId ? this._camera : null },
        });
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
        // A plain mesh, or one that keeps a world-space box of where it is drawn (skinned).
        return node.constructor === MeshRenderer || node._cullWorldBound !== null;
    }

    /** Number of draw calls {@link RenderNode.renderPass2} issues for a node, one slot each. */
    private static drawsOf(node: RenderNode): number {
        return Math.max(node.materials?.length ?? 0, node.geometry?.subGeometries.length ?? 0);
    }

    /**
     * Bring the slot table and the staged bounds and draw arguments up to
     * date with this frame's render lists.
     *
     * Most frames change little, and looking at every node costs: a node's
     * box lives four objects away from it. So the lists are only compared
     * with what the last full pass saw — each node's own fields, nothing
     * behind them — and when they match, only the entities that reported a
     * change of their bound or enabled state (`Entity._cullQueue`) and the
     * nodes whose level of detail moved are staged again. Anything else —
     * a node added, removed, enabled, given another geometry, material,
     * layer or shadow setting — runs the full pass, which reassigns the slots.
     */
    public sync(...lists: RenderNode[][]): void {
        this._camera = null;
        this._syncId++;
        // Skinned and morphed meshes say where this frame's pose draws them.
        // The set is every engine's: only the nodes of the scene these lists are of.
        const scene = (lists[0]?.[0] ?? lists[1]?.[0])?.transform?.scene3D;
        if (scene) for (const node of RenderNode._cullBoundSources) if (node.transform?.scene3D === scene) node._updateCullBound!();
        Entity._drainCullQueue(GPUCullSystem._distribute);
        if (this._pendingOverflow || !this._sameNodes(lists)) {
            this._syncAll(lists);
        } else {
            this._syncChanged();
        }
        this._pending.length = 0;
        this._pendingOverflow = false;
        if (this._buffersFor !== this._capacity) this._createBuffers();
    }

    /** Systems alive, to share out the entity change queue. */
    private static readonly _systems = new Set<GPUCullSystem>();
    private static _distribute(entity: Entity): void {
        for (const system of GPUCullSystem._systems) {
            // A system that is not syncing (a paused view) must not hoard entities.
            if (system._pending.length > system._seenNodes.length * 4 + 4096) system._pendingOverflow = true;
            else system._pending.push(entity);
        }
    }

    /** Number of full passes {@link sync} ran. For tests and debugging. */
    public fullSyncs: number = 0;
    /** Entities that reported a change since the last sync. */
    private readonly _pending: Entity[] = [];
    private _pendingOverflow: boolean = true;
    /** What the last full pass saw of every node in the lists, in list order. */
    private readonly _seenNodes: RenderNode[] = [];
    private readonly _seenGeometries: unknown[] = [];
    private readonly _seenMaterials: unknown[] = [];
    /** What the materials array held: its one material, or a copy of the array. Catches a write into the array. */
    private readonly _seenMaterialItems: unknown[] = [];
    private readonly _seenFlags: number[] = [];
    private readonly _seenLayers: number[] = [];
    private readonly _seenDraws: number[] = [];
    /** Slots each node took in the last full pass. */
    private readonly _seenCounts: number[] = [];
    /** The nodes of each entity in the lists. */
    private readonly _entityNodes = new Map<Entity, RenderNode | RenderNode[]>();
    private readonly _restage: RenderNode[] = [];

    /** What of a node's own fields decides whether and how it is drawn. */
    private static nodeFlags(node: RenderNode): number {
        return (node.enable ? 1 : 0) | (node.isDestroyed ? 2 : 0) | (node.castShadow ? 4 : 0) | (node.shadowCacheMode === 'static' ? 8 : 0)
            | (node.instanceCount > 0 ? 16 : 0) | (node.drawType === 2 ? 32 : 0) | (node.gpuCull === undefined ? 0 : node.gpuCull ? 64 : 128)
            | (node.constructor === MeshRenderer ? 256 : 0) | (node.object3D ? 512 : 0) | (node._cullWorldBound ? 1024 : 0);
    }

    /** The draw arguments of a node, folded into one number: level of detail and index ranges. */
    private static drawKey(node: RenderNode): number {
        const subGeometries = node.geometry?.subGeometries;
        let key = node.lodLevel;
        if (subGeometries) {
            for (let i = 0; i < subGeometries.length; i++) {
                const lod = subGeometries[i].lodLevels?.[node.lodLevel];
                key = (key * 31 + (lod ? lod.indexCount * 7 + lod.indexStart : -1)) | 0;
            }
        }
        return key;
    }

    /**
     * True when the lists hold the nodes of the last full pass, with the
     * same fields. Nodes whose draw arguments changed are noted in `_restage`.
     */
    private _sameNodes(lists: RenderNode[][]): boolean {
        const nodes = this._seenNodes, geometries = this._seenGeometries, materials = this._seenMaterials;
        const flags = this._seenFlags, layers = this._seenLayers, draws = this._seenDraws;
        const items = this._seenMaterialItems;
        const restage = this._restage;
        restage.length = 0;
        let k = 0;
        for (const list of lists) {
            for (let n = 0; n < list.length; n++, k++) {
                const node = list[n];
                const own = node.materials;
                if (node !== nodes[k] || node.geometry !== geometries[k] || own !== materials[k]
                    || GPUCullSystem.nodeFlags(node) !== flags[k] || node.visibleLayer !== layers[k]
                    // a geometry that gained or lost a sub-geometry needs other slots, not only other arguments
                    || GPUCullSystem.drawsOf(node) !== this._seenCounts[k]) return false;
                if (own) {
                    const seen: any = items[k];
                    if (own.length <= 1) {
                        if (own[0] !== seen) return false;
                    } else {
                        if (!Array.isArray(seen) || seen.length !== own.length) return false;
                        for (let m = 0; m < own.length; m++) if (own[m] !== seen[m]) return false;
                    }
                }
                const key = GPUCullSystem.drawKey(node);
                if (key !== draws[k]) {
                    draws[k] = key;
                    restage.push(node);
                }
            }
        }
        return k === nodes.length;
    }

    /** Stage again what changed while the lists stayed the same. */
    private _syncChanged(): void {
        for (const node of this._restage) this._stageAgain(node);
        const pending = this._pending;
        for (let i = 0; i < pending.length; i++) {
            const nodes = this._entityNodes.get(pending[i]);
            if (!nodes) continue;
            if (Array.isArray(nodes)) for (const node of nodes) this._stageAgain(node);
            else this._stageAgain(nodes);
        }
    }

    private _stageAgain(node: RenderNode): void {
        const transform = node.transform;
        const drawn = node.enable && !!transform && transform.enable && !node.isDestroyed;
        if (drawn !== node._gpuCullDrawn) {
            // Passes leave out what is not drawn: their recorded draws are stale.
            node._gpuCullDrawn = drawn;
            this.structureVersion++;
        }
        if (node._gpuCullOwner === this && node._gpuCullSync === this._layoutId) this._writeMetadata(node._gpuCullSlot, node, drawn);
    }

    /** The full pass: reassign the slots and stage every one of them. */
    private _syncAll(lists: RenderNode[][]): void {
        const layoutId = ++this._layoutId;
        this.fullSyncs++;
        this._structureAt = 0;
        this._structureChanged = false;
        const seenNodes = this._seenNodes, entityNodes = this._entityNodes;
        entityNodes.clear();
        // Every slot is staged anew: what a slot held before says nothing once the slots
        // are handed out again (a node of several draws writes slots it is not noted in).
        this._slotNodes.length = this._slotBoundVersions.length = this._slotDraws.length = 0;
        // The views of cameras that are gone (a light or a capture that was destroyed).
        if (this._views.size) this._views.forEach((view, key) => {
            if ((key as any).isDestroyed) { view.destroy(); this._views.delete(key); }
        });

        let count = 0, k = 0;
        for (const list of lists) {
            for (let n = 0; n < list.length; n++, k++) {
                const node = list[n];
                // The slot lives on the node (no per-frame map); owner + layout id tell
                // whether it belongs to this system and this layout.
                const again = node._gpuCullOwner === this && node._gpuCullSync === layoutId;
                const cullable = !again && GPUCullSystem.isCullable(node);
                const transform = node.transform;
                const drawn = node.enable && !!transform && transform.enable && !node.isDestroyed;
                const materials = node.materials;
                this._note(node);
                this._note(node.geometry);
                this._note(materials);
                for (let m = 0; m < (materials?.length ?? 0); m++) this._note(materials[m]);
                this._note((drawn ? 1 : 0) | (cullable ? 2 : 0) | (node.castShadow ? 4 : 0) | (node.shadowCacheMode === 'static' ? 8 : 0));
                this._note(node.visibleLayer);

                seenNodes[k] = node;
                this._seenGeometries[k] = node.geometry;
                this._seenMaterials[k] = materials;
                this._seenMaterialItems[k] = materials && materials.length > 1 ? materials.slice() : materials?.[0];
                this._seenFlags[k] = GPUCullSystem.nodeFlags(node);
                this._seenLayers[k] = node.visibleLayer;
                this._seenDraws[k] = GPUCullSystem.drawKey(node);
                this._seenCounts[k] = GPUCullSystem.drawsOf(node);
                node._gpuCullDrawn = drawn;
                const entity = node.object3D;
                if (entity && !again) {
                    const known = entityNodes.get(entity);
                    if (!known) entityNodes.set(entity, node);
                    else if (Array.isArray(known)) known.push(node);
                    else entityNodes.set(entity, [known, node]);
                }

                if (!cullable) continue;
                this._reserve(count + GPUCullSystem.drawsOf(node));
                node._gpuCullOwner = this;
                node._gpuCullSync = layoutId;
                node._gpuCullSlot = count;
                count += this._writeMetadata(count, node, drawn);
            }
        }
        seenNodes.length = this._seenGeometries.length = this._seenMaterials.length = this._seenMaterialItems.length = k;
        this._seenFlags.length = this._seenLayers.length = this._seenDraws.length = this._seenCounts.length = k;
        this._slotCount = count;
        if (this._structureAt !== this._structure.length) {
            this._structure.length = this._structureAt;
            this._structureChanged = true;
        }
        if (this._structureChanged) this.structureVersion++;
    }

    private _note(value: unknown): void {
        const structure = this._structure, at = this._structureAt++;
        if (structure[at] !== value) {
            structure[at] = value;
            this._structureChanged = true;
        }
    }

    /** Camera the current draw commands were culled for, or null before {@link execute}. */
    public get culledCamera(): Camera3D | null { return this._camera; }

    /**
     * Byte offset of a node's indirect draw command in {@link drawCmdsBuffer},
     * or -1 when the node has no slot this frame or the commands were culled
     * for a different camera (the caller then draws directly).
     * @param node render node about to be drawn
     * @param drawIndex index of the draw within the node (material / sub-geometry index)
     * @param camera camera of the pass that is drawing
     */
    public getDrawOffset(node: RenderNode, drawIndex: number, camera: Camera3D): number {
        if (this._camera !== camera || node._gpuCullOwner !== this || node._gpuCullSync !== this._layoutId) return -1;
        return (node._gpuCullSlot + drawIndex) * GPUCullSystem.DRAW_CMD_BYTES;
    }

    /** Like {@link getDrawOffset} without the camera: the node's slot this frame as a byte offset, or -1. */
    public slotOffset(node: RenderNode, drawIndex: number): number {
        if (node._gpuCullOwner !== this || node._gpuCullSync !== this._layoutId) return -1;
        return (node._gpuCullSlot + drawIndex) * GPUCullSystem.DRAW_CMD_BYTES;
    }

    /** Id of the last {@link sync}; it changes every frame. */
    public get syncId(): number { return this._syncId; }
    /** Number of slots the buffers hold. */
    public get capacity(): number { return this._buffersFor; }
    /** Per-slot bounds and draw arguments; current on the GPU after {@link execute}. */
    public get meshMetadataBuffer(): StorageGPUBuffer | null { return this._meshMetadataBuffer; }

    private readonly _views = new Map<object, GPUCullView>();

    /**
     * The slots culled for another camera than the view's, e.g. a shadow
     * camera. Created on first use and kept for `key` (the camera itself, or
     * whatever identifies the render); call its `execute` each time before drawing.
     */
    public viewFor(key: object): GPUCullView {
        let view = this._views.get(key);
        if (!view) this._views.set(key, view = new GPUCullView(this, this._ctx));
        return view;
    }

    /** Slot of a node's first draw this frame, or -1. For tests and debugging. */
    public getSlot(node: RenderNode): number {
        return node._gpuCullOwner === this && node._gpuCullSync === this._layoutId ? node._gpuCullSlot : -1;
    }

    /** Grow the staging area to hold `want` slots, keeping what is already staged. */
    private _reserve(want: number): void {
        if (want <= this._capacity) return;
        this._capacity = Math.max(64, Math.ceil(want * 1.5));
        const staged = this._stagingU32;
        this._staging = new ArrayBuffer(this._capacity * GPUCullSystem.STRIDE * 4);
        this._stagingF32 = new Float32Array(this._staging);
        this._stagingU32 = new Uint32Array(this._staging);
        if (staged) this._stagingU32.set(staged);
    }

    /** Capacity the GPU buffers were created for. */
    private _buffersFor: number = 0;

    private _createBuffers(): void {
        const ctx = this._ctx;
        this._buffersFor = this._capacity;
        // Growing happens in sync(), before this frame records any draw, and the
        // command buffers of earlier frames are already submitted.
        for (const b of [this._meshMetadataBuffer, this._visibilityBuffer, this._drawCmdsBuffer, this._lateCmdsBuffer]) b?.destroy();

        ShaderLib.register('GPUFrustumCull_cs', GPUFrustumCull_cs);
        this._compute = new ComputeShader(GPUFrustumCull_cs);
        if (this.occlusion) {
            ShaderLib.register('GPUFrustumCullHiZ_cs', GPUFrustumCullHiZ_cs);
            this._computeHiZ = new ComputeShader(GPUFrustumCullHiZ_cs);
            ShaderLib.register('GPUFrustumCullLate_cs', GPUFrustumCullLate_cs);
            this._computeLate = new ComputeShader(GPUFrustumCullLate_cs);
            this._hizGpu = null;
        }
        const bound = <T extends { _boundCtx: Context3D | null }>(b: T): T => { bindCtx(b, ctx); return b; };

        this._settingsBuffer ??= bound(new UniformGPUBuffer(GPUCullSystem.SETTINGS_WORDS));
        this._drawCountBuffer ??= bound(new StorageGPUBuffer(1, GPUBufferUsage.COPY_SRC));
        this._meshMetadataBuffer = bound(new StorageGPUBuffer(this._capacity * GPUCullSystem.STRIDE));
        this._visibilityBuffer = bound(new StorageGPUBuffer(this._capacity, GPUBufferUsage.COPY_SRC));
        this._drawCmdsBuffer = bound(new StorageGPUBuffer(this._capacity * 5, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));

        if (this.occlusion) {
            this._lateSettingsBuffer ??= bound(new UniformGPUBuffer(GPUCullSystem.SETTINGS_WORDS));
            this._lateCmdsBuffer = bound(new StorageGPUBuffer(this._capacity * 5, GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC));
        }

        for (const compute of [this._compute, this._computeHiZ, this._computeLate]) {
            if (!compute) continue;
            const late = compute === this._computeLate;
            compute.setUniformBuffer('cullSettings', late ? this._lateSettingsBuffer : this._settingsBuffer);
            compute.setStorageBuffer('meshes', this._meshMetadataBuffer);
            compute.setStorageBuffer('visibility', this._visibilityBuffer);
            compute.setStorageBuffer('drawCmds', late ? this._lateCmdsBuffer : this._drawCmdsBuffer);
            if (late) compute.setStorageBuffer('firstCmds', this._drawCmdsBuffer);
            compute.setStorageBuffer('drawCount', this._drawCountBuffer);
            compute.workerSizeX = Math.max(1, Math.ceil(this._capacity / 64));
            compute.workerSizeY = 1;
            compute.workerSizeZ = 1;
        }
    }

    /** Stage the metadata of every draw of a node; returns the number of slots written. */
    private _writeMetadata(slot: number, node: RenderNode, drawn: boolean): number {
        const f32 = this._stagingF32!, u32 = this._stagingU32!;
        const entity = node.object3D;
        // World-space AABB; Entity.bound re-transforms it when the transform changed.
        const bound = node._cullWorldBound ?? entity.bound;
        // Both counters only go up, so their sum changes when either does.
        const boundVersion = entity._boundVersion + node._cullWorldBoundVersion;
        const draws = GPUCullSystem.drawsOf(node);
        // The staged box of a slot stays valid while the same node sits in it
        // and its bound was not recomputed: most nodes of most frames, and
        // each skipped one saves reading four more objects.
        const fresh = this._slotNodes[slot] !== node || this._slotBoundVersions[slot] !== boundVersion
            || this._slotDraws[slot] !== draws;
        if (fresh) {
            this._slotNodes[slot] = node;
            this._slotBoundVersions[slot] = boundVersion;
            this._slotDraws[slot] = draws;
            let bMin: { x: number, y: number, z: number } = bound?.min, bMax: { x: number, y: number, z: number } = bound?.max;
            // A bound that is missing, inverted (empty) or not finite can not be trusted to
            // reject the mesh: give it a box no plane can exclude.
            if (!bMin || !bMax || !(bMin.x <= bMax.x && bMin.y <= bMax.y && bMin.z <= bMax.z)
                || !Number.isFinite(bMin.x + bMin.y + bMin.z + bMax.x + bMax.y + bMax.z)) {
                bMin = GPUCullSystem.UNBOUNDED_MIN; bMax = GPUCullSystem.UNBOUNDED_MAX;
            }
            const matrixIndex = entity.transform._worldMatrix.index;
            for (let i = 0; i < draws; i++) {
                const base = (slot + i) * GPUCullSystem.STRIDE;
                f32[base + 0] = bMin.x; f32[base + 1] = bMin.y; f32[base + 2] = bMin.z;
                u32[base + 3] = matrixIndex;
                f32[base + 4] = bMax.x; f32[base + 5] = bMax.y; f32[base + 6] = bMax.z;
            }
        }
        const enabled = drawn ? 1 : 0;
        const subGeometries = node.geometry.subGeometries;
        for (let i = 0; i < draws; i++) {
            // Same sub-geometry / lod selection as RenderNode.renderPass2.
            const sub = i >= subGeometries.length ? subGeometries[0] : subGeometries[i];
            const lod = sub?.lodLevels?.[node.lodLevel];
            const base = (slot + i) * GPUCullSystem.STRIDE;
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
                for (const c of [this._computeHiZ!, this._computeLate!]) {
                    c.setSamplerTexture('hizTex', pyramid);
                    c.bindGroups[0] = null;
                }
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

    /**
     * Second look at the slots {@link execute} rejected, once this frame's
     * opaque scene is drawn and the pyramid given to {@link setHiZ} rebuilt
     * from it. Returns the commands that draw the slots which are visible
     * after all — hidden a frame ago, in view now — or null when occlusion
     * did not run this frame. Those slots also count in
     * {@link visibilityBuffer} and {@link drawCountBuffer} from then on, and
     * are switched on in {@link drawCmdsBuffer} for the passes still to come.
     */
    public executeLate(camera: Camera3D): GPUCullDraws | null {
        if (!this.occlusionActive || this._camera !== camera || !this._computeLate || this._slotCount === 0) return null;
        // Same planes and counters; the pyramid now belongs to this frame's
        // view-projection, which execute() left in _prevViewProj.
        this._settingsF32.set(this._prevViewProj, 28);
        this._settingsU32[25] = 1;
        this._ctx.device.queue.writeBuffer(this._lateSettingsBuffer!.buffer, 0, this._settings);
        const gpu = this._ctx.gpuContext;
        const command = gpu.beginCommandEncoder();
        gpu.computeCommand(command, [this._computeLate]);
        gpu.endCommandEncoder(command);
        this._lateSync = this._syncId;
        return this._late;
    }

    /** Release the GPU buffers. */
    public destroy(): void {
        for (const b of [this._meshMetadataBuffer, this._visibilityBuffer, this._drawCmdsBuffer, this._drawCountBuffer, this._settingsBuffer,
            this._lateCmdsBuffer, this._lateSettingsBuffer]) {
            b?.destroy();
        }
        this._meshMetadataBuffer = this._visibilityBuffer = this._drawCmdsBuffer = this._drawCountBuffer = null;
        this._settingsBuffer = null;
        this._views.forEach(v => v.destroy());
        this._views.clear();
        this._compute = this._computeHiZ = this._computeLate = null;
        this._lateCmdsBuffer = null;
        this._lateSettingsBuffer = null;
        this._hiz = this._hizGpu = null;
        this._prevCamera = null;
        this._syncId++;
        this._layoutId++;
        this._seenNodes.length = 0;
        this._entityNodes.clear();
        this._pending.length = 0;
        this._pendingOverflow = true;
        GPUCullSystem._systems.delete(this);
        if (GPUCullSystem._systems.size === 0) {
            Entity._drainCullQueue(() => { });
            Entity._cullQueue = null;
        }
        this._capacity = this._slotCount = this._buffersFor = 0;
        this._staging = this._stagingF32 = this._stagingU32 = null;
        this._structure.length = this._slotNodes.length = this._slotBoundVersions.length = this._slotDraws.length = 0;
        this.structureVersion++;
        this._camera = null;
    }
}
