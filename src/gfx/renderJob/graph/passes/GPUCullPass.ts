import { EntityCollect } from '../../collect/EntityCollect';
import { GPUCullSystem } from '../../cull/GPUCullSystem';
import { RenderGraphBuilder, RenderGraphPass, RenderGraphPassContext } from '../RenderGraphPass';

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
 *   2. Dispatch the frustum-cull compute pass for the view camera.
 *   3. {@link ColorPass} then draws every opaque slot with
 *      `drawIndexedIndirect` against `_DrawCmds`; culled slots carry
 *      `instanceCount = 0`.
 *
 * The output buffers (`_VisibilityBuffer`, `_DrawCmds`, `_DrawCount`) are
 * also published through the graph pool for other passes and for debugging.
 *
 * @group Graph
 */
export class GPUCullPass extends RenderGraphPass {
    public readonly name = 'GPUCullPass';

    protected _system!: GPUCullSystem;

    public setup(b: RenderGraphBuilder): void {
        this._system = new GPUCullSystem(b.context3D);
        b.write(VISIBILITY_BUFFER, () => this._system.visibilityBuffer);
        b.write(DRAW_CMDS_BUFFER, () => this._system.drawCmdsBuffer);
        b.write(DRAW_COUNT_BUFFER, () => this._system.drawCountBuffer);
    }

    public execute(ctx: RenderGraphPassContext): void {
        const camera = ctx.view.camera;
        // The same lists the color passes iterate, so every node they draw has a slot.
        const collectInfo = EntityCollect.instance.getRenderNodes(ctx.view.scene, camera);
        this._system.sync(collectInfo.opaqueList ?? [], collectInfo.transparentList ?? []);
        this._system.execute(camera);
    }

    public destroy(): void {
        this._system?.destroy();
    }

    public get system(): GPUCullSystem { return this._system; }
}
