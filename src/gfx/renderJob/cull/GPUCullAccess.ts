import type { Camera3D } from '../../../core/Camera3D';
import type { View3D } from '../../../core/View3D';
import type { PassType } from '../passRenderer/state/PassType';
import type { GPUCullPass } from '../graph/passes/GPUCullPass';
import type { GPUCullDrawList } from './GPUCullDrawList';
import type { GPUCullDraws, GPUCullSystem } from './GPUCullSystem';
import type { GPUCullView } from './GPUCullView';

/**
 * What the render passes ask of GPU culling, without importing it: the cull
 * system and its passes are a chunk of their own, fetched when
 * `setting.render.gpuCull` is on (see {@link OptionalPasses}). Everything
 * goes through the view's `GPUCullPass`, which is there only then.
 * @internal
 * @group Graph
 */
export class GPUCullAccess {
    private static _pass(view: View3D): GPUCullPass | null {
        return view.renderGraph?.getPass<GPUCullPass>('GPUCullPass') ?? null;
    }

    /** The view's GPU cull system when `setting.render.gpuCull` registered its pass, else null. */
    public static systemOf(view: View3D): GPUCullSystem | null {
        return this._pass(view)?.system ?? null;
    }

    /**
     * The view's draw slots culled for another camera — a shadow, probe or
     * capture camera, posed for this render — or null without GPU culling.
     * Call before the render pass that draws from it is begun: the cull is a
     * compute pass of its own.
     */
    public static cullFor(view: View3D, camera: Camera3D): GPUCullView | null {
        return this._pass(view)?.cullFor(view, camera) ?? null;
    }

    /** A list of cached draws from `draws`, which came from this view's cull system. */
    public static drawList(view: View3D, draws: GPUCullDraws, passType: PassType): GPUCullDrawList {
        return this._pass(view)!.drawList(draws, passType);
    }
}
