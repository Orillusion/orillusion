import { View3D } from '../../../../core/View3D';
import { EntityCollect } from '../../collect/EntityCollect';
import { RTResourceMap } from '../../frame/RTResourceMap';
import { GPUCullDraws, GPUCullSystem } from '../../cull/GPUCullSystem';
import { GPUCullDrawList } from '../../cull/GPUCullDrawList';
import type { PassType } from '../../passRenderer/state/PassType';
import { GPUCullView } from '../../cull/GPUCullView';
import { Camera3D } from '../../../../core/Camera3D';
import type { RenderNode } from '../../../../components/renderer/RenderNode';
import { RenderGraphBuilder, RenderGraphPass, RenderGraphPassContext } from '../RenderGraphPass';
import { HIZ_PYRAMID } from './HiZPass';

export const VISIBILITY_BUFFER = '_VisibilityBuffer';
export const DRAW_CMDS_BUFFER = '_DrawCmds';
export const DRAW_COUNT_BUFFER = '_DrawCount';

/**
 * GPU-driven mesh culling. Wraps {@link GPUCullSystem}.
 * Registered when `engine.setting.render.gpuCull === true`.
 *
 * Each frame:
 *   1. Rebuild the draw-slot table from the view's opaque and transparent
 *      render lists and upload each slot's world AABB and draw arguments.
 *   2. Dispatch the cull compute pass for the view camera: frustum, and
 *      with `setting.render.gpuCullOcclusion` also Hi-Z occlusion against
 *      the previous frame's depth pyramid.
 *   3. The passes that draw with the view camera (pre-depth, color, sorted
 *      transparent, OIT, depth peeling) then draw every slot with
 *      `drawIndexedIndirect` against `_DrawCmds`; culled slots carry
 *      `instanceCount = 0`. The opaque ones replay those draws from cached
 *      bundles ({@link GPUCullDrawList}).
 *   4. {@link ShadowPass} culls the same slots for each shadow camera
 *      ({@link GPUCullSystem.viewFor}), and {@link GPUCullLatePass} draws
 *      what the occlusion test, a frame behind, rejected wrongly.
 *
 * The output buffers (`_VisibilityBuffer`, `_DrawCmds`, `_DrawCount`) are
 * also published through the graph pool for other passes and for debugging.
 *
 * @group Graph
 */
export class GPUCullPass extends RenderGraphPass {
    public readonly name = 'GPUCullPass';

    protected _system!: GPUCullSystem;
    protected _occlusion: boolean = false;
    /** The instanced groups of this frame's lists; see {@link cullFor}. */
    protected readonly _instanced: RenderNode[] = [];

    /** The view's GPU cull system when `setting.render.gpuCull` registered this pass, else null. */
    public static systemOf(view: View3D): GPUCullSystem | null {
        return view.renderGraph?.getPass<GPUCullPass>('GPUCullPass')?.system ?? null;
    }

    /**
     * The view's draw slots culled for another camera — a shadow, probe or
     * capture camera, posed for this render — or null without GPU culling.
     * Call before the render pass that draws from it is begun: the cull is a
     * compute pass of its own.
     */
    public static cullFor(view: View3D, camera: Camera3D): GPUCullView | null {
        return view.renderGraph?.getPass<GPUCullPass>('GPUCullPass')?.cullFor(view, camera) ?? null;
    }

    /** {@link GPUCullPass.cullFor} of this pass's view. */
    public cullFor(view: View3D, camera: Camera3D): GPUCullView | null {
        const pass: GPUCullPass = this;
        const system = pass._system;
        if (!system) return null;
        // Instanced groups cull their own instances; like the slots, by the side planes.
        // They do so in a scene that has no slot at all, too.
        for (const node of pass._instanced) (node as any).gpuCullInstances(view, camera, true);
        if (!system.culledCamera) return null;
        const cull = system.viewFor(camera);
        cull.execute(camera);
        if (!cull.culledCamera) return null;
        return cull;
    }

    /** A list of cached draws from this pass's culled commands. */
    public drawList(draws: GPUCullDraws, passType: PassType): GPUCullDrawList {
        return new GPUCullDrawList(draws, passType);
    }

    public setup(b: RenderGraphBuilder): void {
        this._system = new GPUCullSystem(b.context3D);
        const render = b.view.engine3D.setting.render;
        // The pyramid stores rasterizer depth; logarithmic depth is written
        // per fragment on another curve, so the two can not be compared.
        this._occlusion = !!render.gpuCullOcclusion && !render.useLogDepth;
        this._system.occlusion = this._occlusion;
        // No graph read of the pyramid: HiZPass runs later in the frame, and
        // what this pass wants is the pyramid it left behind the frame before.
        b.write(VISIBILITY_BUFFER, () => this._system.visibilityBuffer);
        b.write(DRAW_CMDS_BUFFER, () => this._system.drawCmdsBuffer);
        b.write(DRAW_COUNT_BUFFER, () => this._system.drawCountBuffer);
    }

    public execute(ctx: RenderGraphPassContext): void {
        const camera = ctx.view.camera;
        // The same lists the color passes iterate, so every node they draw has a slot.
        const collectInfo = EntityCollect.instance.getRenderNodes(ctx.view.scene, camera);
        this._system.sync(collectInfo.opaqueList ?? [], collectInfo.transparentList ?? []);
        if (this._occlusion) {
            const pyramid = RTResourceMap.getTexture(ctx.view.engine3D.context3D, HIZ_PYRAMID);
            this._system.setHiZ(pyramid ?? null, (pyramid?.textureDescriptor as GPUTextureDescriptor | undefined)?.mipLevelCount ?? 1);
        }
        this._system.execute(camera);
        // Instanced groups are one node each: their instances are culled by the group itself.
        this._instanced.length = 0;
        for (const list of [collectInfo.opaqueList, collectInfo.transparentList]) {
            if (!list) continue;
            for (const node of list) {
                if (!(node as any).gpuCullInstances) continue;
                (node as any).gpuCullInstances(ctx.view, camera);
                this._instanced.push(node);
            }
        }
    }

    public destroy(): void {
        this._system?.destroy();
    }

    public get system(): GPUCullSystem { return this._system; }
}
