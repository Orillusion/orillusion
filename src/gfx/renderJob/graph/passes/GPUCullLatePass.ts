import { View3D } from '../../../../core/View3D';
import { GPUCullDrawFilter, GPUCullDrawList } from '../../cull/GPUCullDrawList';
import { GPUCullDraws } from '../../cull/GPUCullSystem';
import { VisibleLayer } from '../../config/VisibleLayer';
import { PassType } from '../../passRenderer/state/PassType';
import { RenderGraphBuilder, RenderGraphPass, RenderGraphPassContext } from '../RenderGraphPass';
import { RenderGraphRenderTarget } from '../RenderGraphRenderTarget';
import { ClusterLightingPass, CLUSTER_LIGHTING_BUFFER } from './ClusterLightingPass';
import { MAIN_COLOR_RT } from './GBufferResourcePass';
import { GPUCullPass } from './GPUCullPass';
import { hasTransmission } from './_transparentDraw';

const OPAQUE_FILTER: GPUCullDrawFilter = { firstMaterial: hasTransmission };

/**
 * Second half of GPU occlusion culling. Registered with
 * `setting.render.gpuCullOcclusion`.
 *
 * {@link GPUCullPass} tests against the depth pyramid of the previous frame,
 * so a mesh that was hidden then and is in view now — the camera or the
 * occluder moved — is rejected one frame too long. This pass runs once the
 * opaque scene of the frame is drawn and {@link HiZPass} has rebuilt the
 * pyramid from it: it has the cull system test the rejected meshes again
 * against that pyramid and draws the ones that are visible after all, on
 * top of the color pass's targets. Transparent meshes need no drawing here:
 * their passes come later and find them switched on in the commands.
 *
 * What the late meshes miss: they are drawn by the color pass's pipelines
 * only, so they are absent from what the z-prepass wrote besides depth (its
 * `_ZBufferTexture`), and from the scene color pyramid, for that one frame.
 *
 * @group Graph
 */
export class GPUCullLatePass extends RenderGraphPass {
    public readonly name = 'GPUCullLatePass';

    protected _target!: RenderGraphRenderTarget;
    protected _drawList: GPUCullDrawList | null = null;
    /** The commands of the last frame, or null when there was no second test. For tests and debugging. */
    public lateDraws: GPUCullDraws | null = null;

    public setup(b: RenderGraphBuilder): void {
        // Borrowed like ColorPass does: ordering comes from the edges below.
        this._target = b.borrowRenderTarget(MAIN_COLOR_RT);
        b.read(CLUSTER_LIGHTING_BUFFER);
        // The pyramid of this frame; HiZPass itself runs after ColorPass.
        b.dependsOn('HiZPass');
        b.dependsOnIfPresent('GPUCullPass');
    }

    public execute(ctx: RenderGraphPassContext): void {
        const view = ctx.view;
        const camera = view.camera;
        const system = GPUCullPass.systemOf(view);
        const late = this.lateDraws = system?.executeLate(camera) ?? null;
        if (!late) return;

        const layered = this.collectLayered(view);
        if (layered.opaque.length === 0) return;
        const cluster = ctx.graph.getPass<ClusterLightingPass>('ClusterLightingPass')?.clusterLightingBuffer;
        // The targets were written by ColorPass this frame: this opens them with 'load'.
        const opened = this._target.beginPass(ctx, {});
        const { encoder, passState } = opened;
        passState.camera3D = camera;
        passState.gpuCull = late;
        view.engine3D.context3D.gpuContext.bindCamera(encoder, camera);
        if (this._drawList?.system !== late) {
            this._drawList = new GPUCullDrawList(late, PassType.COLOR);
            this._drawList.slotsOnly = true;
        }
        this._drawList.draw(view, encoder, passState, layered.opaque, this._listKey(view), cluster, OPAQUE_FILTER);
        passState.gpuCull = null;
        this._target.endPass(ctx, opened);
    }

    protected _listKey(view: View3D): number {
        return (this.layerMask & (view.camera?.cullingMask ?? VisibleLayer.All)) >>> 0;
    }
}
