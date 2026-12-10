import { RenderNode } from '../../../components/renderer/RenderNode';
import { View3D } from '../../../core/View3D';
import { BlendMode } from '../../../materials/BlendMode';
import { Material } from '../../../materials/Material';
import { bindCtx } from '../../graphics/webGpu/Context3D';
import { GlobalBindGroup } from '../../graphics/webGpu/core/bindGroups/GlobalBindGroup';
import { GeometryBase } from '../../../core/geometry/GeometryBase';
import { RenderShaderPass } from '../../graphics/webGpu/shader/RenderShaderPass';
import { GPUCompareFunction } from '../../graphics/webGpu/WebGPUConst';
import { ClusterLightingBuffer } from '../passRenderer/cluster/ClusterLightingBuffer';
import { PassType } from '../passRenderer/state/PassType';
import { RendererPassState } from '../passRenderer/state/RendererPassState';
import { GPUCullDraws, GPUCullSystem } from './GPUCullSystem';

/** Marks, in the recorded draw sequence, a node that has to be drawn in list order. */
const ORDERED = Symbol('ordered');
/** Words of one recorded draw before its bind groups. */
const DRAW_WORDS = 7;
/** Bits of {@link passFlags}. */
const FLAG_ORDERED = 1, FLAG_STENCIL = 2;

/** What of a shader pass's state decides how its node is drawn here. */
function passFlags(pass: RenderShaderPass): number {
    const state = pass.shaderState;
    let flags = 0;
    if ((state.blendMode ?? BlendMode.NONE) !== BlendMode.NONE || state.depthWriteEnabled === false
        || state.depthCompare === GPUCompareFunction.always) flags |= FLAG_ORDERED;
    if (state.stencilRef) flags |= FLAG_STENCIL;
    return flags;
}

/**
 * What a pass leaves out of a node list. The answers are cached with the
 * bundles, so each may only depend on what is watched for it.
 *
 * @group GFX
 */
export interface GPUCullDrawFilter {
    /**
     * True to leave a node out. May depend on the node's `castShadow` and
     * `shadowCacheMode` only — what `GPUCullSystem.sync` watches besides
     * the node's geometry, materials, layer and enabled state.
     */
    node?(node: RenderNode): boolean;
    /** True to leave a node out because of its first material (transmission partition). */
    firstMaterial?(material: Material): boolean;
    /** True to leave out the draws of one material of a node (a material that casts no shadow). */
    material?(material: Material): boolean;
}

/** Entries of `_materialState` per material. */
const MATERIAL_WORDS = 4;

/**
 * Replays the indirect draws of one pass from cached render bundles.
 *
 * With GPU culling every mesh that has a draw slot is drawn every frame with
 * the same commands — `drawIndexedIndirect` at a fixed offset, the cull
 * compute pass decides through the argument buffer whether anything comes
 * out. Recording those commands again each frame is pure CPU cost, so this
 * list records them once into `GPURenderBundle`s, sorted by shader pass and
 * geometry, and executes the bundles until what would be recorded changes.
 *
 * {@link draw} first asks whether anything that goes into the recording
 * changed since the last frame: the drawn set (`GPUCullSystem.structureVersion`),
 * the pass state, the materials' passes, their pipelines and bind groups.
 * If nothing did, it executes the bundles without looking at a single node.
 * Otherwise it walks the list, compares what it would record with what it
 * recorded last, draws that frame directly if they differ, and rebuilds the
 * bundles on the first frame that repeats the previous one — so a list that
 * changes every frame just stays on the direct path.
 *
 * Draw order is kept where it can matter. Nodes that blend, do not write
 * depth or do not depth-test are drawn directly at their place in the list,
 * and split the bundled draws into the group before and the group after
 * them. Nodes without a slot (skinned meshes, instanced groups, ...) are
 * drawn directly after the bundle of their group.
 *
 * @group GFX
 */
export class GPUCullDrawList {
    /** What the last walk would record, flattened; see {@link _walk}. */
    private readonly _recorded: unknown[] = [];
    private _bundles: (GPURenderBundle | null)[] | null = null;
    /** Nodes drawn directly, per group of bundled draws. */
    private readonly _direct: RenderNode[][] = [];
    private _groups: number = 0;
    private _cursor: number = 0;
    private _changed: boolean = false;

    /** Inputs of the last walk that are compared without walking; see {@link _unchanged}. */
    private readonly _key: unknown[] = [];
    private readonly _materials: Material[] = [];
    /** Per entry of `_materials`: its pass list, that list's length, and the filter's two answers. */
    private readonly _materialState: unknown[] = [];
    /**
     * One node per material: preparing these every frame (`nodeUpdate`) is
     * what uploads the materials' changed uniforms and rebinds their changed
     * textures, as the direct path does on its way through the list.
     */
    private readonly _updaters: RenderNode[] = [];
    private readonly _passes: RenderShaderPass[] = [];
    /** Per entry of `_passes`: its {@link passFlags} and its binding version. */
    private readonly _passState: number[] = [];

    /**
     * Draw only the nodes that have a slot. For a pass that draws a second
     * set of commands over the same list (see `GPUCullLatePass`): the other
     * nodes were drawn by the first pass and must not be drawn twice.
     */
    public slotsOnly: boolean = false;
    /** True when the last {@link draw} executed cached bundles. For tests and debugging. */
    public bundled: boolean = false;
    /** Number of indirect draws the current bundles hold. For tests and debugging. */
    public bundledDraws: number = 0;
    /** Number of times the bundles were (re)built. For tests and debugging. */
    public builds: number = 0;
    /** Number of times the node list was walked. For tests and debugging. */
    public walks: number = 0;

    constructor(private readonly _system: GPUCullDraws, private readonly _passType: PassType) { }

    /** The culled commands this list draws from. */
    public get system(): GPUCullDraws { return this._system; }

    /**
     * Draw `nodes` into `encoder`, whose camera bind group is already bound.
     * @param nodes list of the pass; a list filtered from the ones given to `GPUCullSystem.sync`
     * @param listKey what `nodes` was filtered by (layer mask), so a change of the filter is noticed
     * @param cluster cluster lighting buffer for passes that shade
     * @param filter what the pass leaves out; pass the same object every frame
     */
    public draw(view: View3D, encoder: GPURenderPassEncoder, passState: RendererPassState, nodes: RenderNode[],
        listKey: number = 0, cluster?: ClusterLightingBuffer, filter?: GPUCullDrawFilter): void {
        const camera = passState.camera3D;
        const gpu = view.engine3D.context3D.gpuContext;
        const passType = this._passType;

        // Stable: what would be recorded now is what the last walk saw.
        let stable = this._unchanged(view, passState, nodes, listKey, cluster, filter);
        if (!stable) {
            this._walk(view, passState, nodes, cluster, filter);
            stable = !this._changed;
            if (!stable) this._bundles = null;
        }
        if (stable && !this._bundles) this._build(view, passState);
        this.bundled = !!this._bundles;

        if (!this._bundles) {
            // A frame that differs from the one before: draw it as it comes.
            const render = view.engine3D.setting.render;
            const max = Math.min(nodes.length, render.drawOpMax);
            for (let n = render.drawOpMin; n < max; ++n) {
                const node = nodes[n];
                if (!node.transform.enable || !node.enable || node.isDestroyed) continue;
                if (filter?.node?.(node)) continue;
                if (filter?.firstMaterial && node.materials?.[0] && filter.firstMaterial(node.materials[0])) continue;
                if (this.slotsOnly && this._system.getDrawOffset(node, 0, camera) < 0) continue;
                node.renderPass2(view, passType, passState, cluster!, encoder, false);
            }
            return;
        }

        for (let g = 0; g < this._groups; g++) {
            const bundle = this._bundles[g];
            if (bundle) {
                // A bundle can not set the stencil reference; its draws were
                // only accepted with reference 0.
                encoder.setStencilReference(0);
                encoder.executeBundles([bundle]);
                // executeBundles leaves the pass without pipeline, bind groups and buffers.
                gpu.cleanCache();
                gpu.bindCamera(encoder, camera);
            }
            const direct = this._direct[g];
            for (let i = 0; i < direct.length; i++) {
                direct[i].renderPass2(view, passType, passState, cluster!, encoder, false);
            }
        }
    }

    /** Forget the bundles, e.g. when the pass is destroyed. */
    public reset(): void {
        this._recorded.length = 0;
        this._key.length = 0;
        this._bundles = null;
        this._direct.length = 0;
        this._groups = 0;
    }

    /**
     * True when nothing a walk reads changed since the last one, so its
     * result still stands. Stores the new inputs: call it once per frame.
     */
    private _unchanged(view: View3D, passState: RendererPassState, nodes: RenderNode[], listKey: number,
        cluster: ClusterLightingBuffer | undefined, filter: GPUCullDrawFilter | undefined): boolean {
        const system = this._system, camera = passState.camera3D, render = view.engine3D.setting.render;
        const key = this._key;
        let same = key.length > 0;
        const check = (at: number, value: unknown) => { if (key[at] !== value) { key[at] = value; same = false; } };
        check(0, system.structureVersion);
        check(1, RenderNode.passInitVersion);
        check(2, system.drawCmdsBuffer?.buffer);
        check(3, GlobalBindGroup.getCameraGroup(camera).globalBindGroup);
        check(4, passState.stateVersion);
        check(5, system.culledCamera === camera);
        check(6, nodes.length);
        check(7, listKey);
        check(8, render.drawOpMin);
        check(9, render.drawOpMax);
        check(10, filter);
        check(11, passState);
        if (!same) return false;

        const updaters = this._updaters;
        for (let u = 0; u < updaters.length; u++) updaters[u].nodeUpdate(view, this._passType, passState, cluster);

        // What changes without any of the above moving: a material given
        // other passes or another answer to the pass filter; a pass given
        // another pipeline or bind group, switched to blending, given a
        // stencil reference.
        const passType = this._passType;
        const materials = this._materials, materialState = this._materialState;
        for (let m = 0; m < materials.length; m++) {
            const passes = materials[m].getPass(passType);
            const s = m * MATERIAL_WORDS;
            if (passes !== materialState[s] || passes?.length !== materialState[s + 1]
                || !!filter?.firstMaterial?.(materials[m]) !== materialState[s + 2]
                || !!filter?.material?.(materials[m]) !== materialState[s + 3]) return false;
        }
        const passes = this._passes, state = this._passState;
        for (let p = 0; p < passes.length; p++) {
            const pass = passes[p];
            if (!pass.shaderState || passFlags(pass) !== state[p * 2] || pass._bindingVersion !== state[p * 2 + 1]) return false;
        }
        return true;
    }

    private _put(value: unknown): void {
        const recorded = this._recorded, at = this._cursor++;
        if (recorded[at] !== value) {
            recorded[at] = value;
            this._changed = true;
        }
    }

    /**
     * One pass over the list: prepares every node like the direct path does,
     * sorts nodes into bundled and direct ones, and writes the sequence
     *
     *   header:  indirect buffer, camera bind group, pass-state version
     *   draw:    shader pass, pipeline, geometry, index buffer, vertex buffer,
     *            byte offset of the indirect command, number of bind groups, bind groups...
     *   ordered: ORDERED, node      — ends the current group
     *
     * over the previous one, noting whether anything differs.
     */
    private _walk(view: View3D, passState: RendererPassState, nodes: RenderNode[],
        cluster: ClusterLightingBuffer | undefined, filter: GPUCullDrawFilter | undefined): void {
        const system = this._system, passType = this._passType, camera = passState.camera3D;
        const ctx = view.engine3D.context3D;
        this.walks++;
        this._cursor = 0;
        this._changed = false;
        this._groups = 1;
        (this._direct[0] ??= []).length = 0;

        // The materials and passes met on the way, for _unchanged. A pass is
        // noted the first time a node uses it: if preparing a later node
        // rebuilds it, the version noted here is old and the next frame walks again.
        const materialsSeen = this._materials, materialState = this._materialState;
        const passesSeen = this._passes, passState_ = this._passState;
        materialsSeen.length = materialState.length = passesSeen.length = passState_.length = 0;
        const materialSet = new Set<Material>(), passSet = new Set<RenderShaderPass>();
        const updaters = this._updaters;
        updaters.length = 0;
        let lastMaterial: Material | null = null;
        const skipFirst = filter?.firstMaterial, skipMaterial = filter?.material, skipNode = filter?.node;
        const watch = (material: Material) => {
            const passes = material.getPass(passType);
            materialSet.add(material);
            materialsSeen.push(material);
            materialState.push(passes, passes?.length, !!skipFirst?.(material), !!skipMaterial?.(material));
        };
        /** The passes a material of `node` draws with here, or null when the filter leaves it out. */
        const seeMaterial = (material: Material, node: RenderNode): RenderShaderPass[] | null => {
            if (material !== lastMaterial && !materialSet.has(material)) {
                if (updaters[updaters.length - 1] !== node) {
                    updaters.push(node);
                    // Its `preInit` may already hold, but nobody else prepares this material.
                    node.nodeUpdate(view, passType, passState, cluster);
                }
                watch(material);
            }
            lastMaterial = material;
            return skipMaterial?.(material) ? null : material.getPass(passType);
        };

        this._put(system.drawCmdsBuffer?.buffer);
        this._put(GlobalBindGroup.getCameraGroup(camera).globalBindGroup);
        this._put(passState.stateVersion);

        const render = view.engine3D.setting.render;
        const max = Math.min(nodes.length, render.drawOpMax);
        for (let n = render.drawOpMin; n < max; ++n) {
            const node = nodes[n];
            if (!node.transform.enable || !node.enable || node.isDestroyed) continue;
            const materials = node.materials;
            if (skipNode?.(node)) continue;
            if (skipFirst && materials?.[0] && skipFirst(materials[0])) {
                // Left out, but its material's answer to the filter has to be watched.
                if (!materialSet.has(materials[0])) watch(materials[0]);
                continue;
            }
            if (!node.preInit(passType)) node.nodeUpdate(view, passType, passState, cluster);
            const geometry = node.geometry;
            if (!geometry || !materials?.length) {
                // A node that draws other nodes' meshes (InstanceDrawComponent) has neither of
                // its own: it is drawn directly, and prepares what it draws every frame.
                if (!this.slotsOnly) {
                    updaters.push(node);
                    this._direct[this._groups - 1].push(node);
                }
                continue;
            }

            const offset = system.getDrawOffset(node, 0, camera);
            if (offset < 0 && this.slotsOnly) continue;
            const draws = Math.max(materials.length, geometry.subGeometries.length);
            // Decide for the node as a whole, so its draws stay together.
            let bundle = offset >= 0, ordered = false;
            for (let i = 0; i < draws; i++) {
                const passes = seeMaterial(i >= materials.length ? materials[0] : materials[i], node);
                if (!passes) continue;
                for (let p = 0; p < passes.length; p++) {
                    const pass = passes[p], flags = passFlags(pass);
                    if (!passSet.has(pass)) {
                        passSet.add(pass);
                        passesSeen.push(pass);
                        passState_.push(flags, pass._bindingVersion);
                    }
                    if (flags & FLAG_ORDERED) ordered = true;
                    if (flags & FLAG_STENCIL) bundle = false;
                }
            }
            if (ordered) {
                this._put(ORDERED);
                this._put(node);
                this._direct[this._groups - 1].push(node);
                (this._direct[this._groups++] ??= []).length = 0;
                continue;
            }
            if (!bundle) {
                this._direct[this._groups - 1].push(node);
                continue;
            }
            // Buffers attach to the device on first use, as in bindGeometryBuffer.
            const indices = geometry.indicesBuffer?.indicesGPUBuffer, vertices = geometry.vertexBuffer?.vertexGPUBuffer;
            if (indices && !indices._boundCtx) bindCtx(indices, ctx);
            if (vertices && !vertices._boundCtx) bindCtx(vertices, ctx);
            const indexBuffer = indices?.buffer, vertexBuffer = vertices?.buffer;
            for (let i = 0; i < draws; i++) {
                const passes = seeMaterial(i >= materials.length ? materials[0] : materials[i], node);
                if (!passes) continue;
                for (let p = 0; p < passes.length; p++) {
                    const pass = passes[p];
                    this._put(pass);
                    this._put(pass.pipeline);
                    this._put(geometry);
                    this._put(indexBuffer);
                    this._put(vertexBuffer);
                    this._put(offset + i * GPUCullSystem.DRAW_CMD_BYTES);
                    const bindGroups = pass.bindGroups;
                    this._put(bindGroups.length);
                    for (let b = 1; b < bindGroups.length; b++) this._put(bindGroups[b]);
                }
            }
        }
        if (this._cursor !== this._recorded.length) {
            this._recorded.length = this._cursor;
            this._changed = true;
        }
    }

    /** Record the sequence written by {@link _walk} into one bundle per group. */
    private _build(view: View3D, passState: RendererPassState): void {
        const recorded = this._recorded;
        const gpu = view.engine3D.context3D.gpuContext;
        // (null in a scene without a single slotted mesh: then nothing below draws from it)
        const indirect = this._system.drawCmdsBuffer?.buffer;
        const camera = passState.camera3D;
        const ids = new Map<unknown, number>();
        const idOf = (o: unknown) => ids.get(o) ?? (ids.set(o, ids.size), ids.size - 1);

        const bundles: (GPURenderBundle | null)[] = [];
        let draws: number[] = [];
        this.bundledDraws = 0;
        const finish = () => {
            if (draws.length === 0) { bundles.push(null); return; }
            this.bundledDraws += draws.length;
            // Group by shader pass, then geometry: state changes are what a draw costs.
            const keys = new Map<number, number>();
            for (const at of draws) keys.set(at, idOf(recorded[at]) * 0x100000 + idOf(recorded[at + 2]));
            draws.sort((a, b) => (keys.get(a)! - keys.get(b)!) || (a - b));

            const encoder = gpu.recordBundleEncoder(passState.renderBundleEncoderDescriptor);
            gpu.cleanCache();
            gpu.bindCamera(encoder, camera);
            for (const at of draws) {
                gpu.bindGeometryBuffer(encoder, recorded[at + 2] as GeometryBase);
                gpu.bindPipeline(encoder, recorded[at] as RenderShaderPass);
                encoder.drawIndexedIndirect(indirect, recorded[at + 5] as number);
            }
            gpu.cleanCache();
            bundles.push(encoder.finish());
            draws = [];
        };

        for (let at = 3; at < recorded.length;) {
            if (recorded[at] === ORDERED) {
                finish();
                at += 2;
                continue;
            }
            // A pass whose pipeline is not built yet draws nothing, as in renderPass2.
            if ((recorded[at] as RenderShaderPass).pipeline) draws.push(at);
            at += DRAW_WORDS + Math.max(0, (recorded[at + 6] as number) - 1);
        }
        finish();
        this._bundles = bundles;
        this.builds++;
    }
}
