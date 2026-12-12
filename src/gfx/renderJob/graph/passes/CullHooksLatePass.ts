import { CameraCullHooks } from '../../cull/CameraCullHooks';
import { RenderGraphBuilder, RenderGraphPass, RenderGraphPassContext } from '../RenderGraphPass';
import { RenderGraphRenderTarget } from '../RenderGraphRenderTarget';
import { ClusterLightingPass, CLUSTER_LIGHTING_BUFFER } from './ClusterLightingPass';
import { MAIN_COLOR_RT } from './GBufferResourcePass';

/**
 * The second look of the nodes that cull for themselves ({@link CameraCullHooks}) and
 * leave out what the previous frame's depth hid. Once the opaque scene of the frame is
 * drawn and {@link HiZPass} has built the pyramid from it, the nodes test again what they
 * left out, and this pass draws what is in view after all on the color pass's targets.
 *
 * As with {@link GPUCullLatePass}, what is drawn here is missing from the z-prepass's
 * side buffer and from the scene color pyramid for that one frame. Without such a node
 * in the scene the pass does nothing.
 *
 * @group Graph
 */
export class CullHooksLatePass extends RenderGraphPass {
    public readonly name = 'CullHooksLatePass';

    protected _target!: RenderGraphRenderTarget;

    public setup(b: RenderGraphBuilder): void {
        // Borrowed like ColorPass does: ordering comes from the edges below.
        this._target = b.borrowRenderTarget(MAIN_COLOR_RT);
        b.read(CLUSTER_LIGHTING_BUFFER);
        // The pyramid of this frame; HiZPass itself runs after ColorPass.
        b.dependsOn('HiZPass');
        b.dependsOnIfPresent('GPUCullLatePass');
    }

    public execute(ctx: RenderGraphPassContext): void {
        const view = ctx.view;
        const camera = view.camera;
        const nodes = CameraCullHooks.notifyLate(view, camera);
        if (nodes.length === 0) return;
        const cluster = ctx.graph.getPass<ClusterLightingPass>('ClusterLightingPass')?.clusterLightingBuffer;
        // The targets were written by ColorPass this frame: this opens them with 'load'.
        const opened = this._target.beginPass(ctx, {});
        const { encoder, passState } = opened;
        passState.camera3D = camera;
        view.engine3D.context3D.gpuContext.bindCamera(encoder, camera);
        for (const node of nodes) node.drawLate?.(view, camera, passState, cluster, encoder);
        this._target.endPass(ctx, opened);
    }
}
