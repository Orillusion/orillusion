import { View3D } from '../../../core/View3D';
import { ClusterLightingPass } from '../graph/passes/ClusterLightingPass';
import { ColorPass } from '../graph/passes/ColorPass';
import { CullHooksLatePass } from '../graph/passes/CullHooksLatePass';
import { GBufferResourcePass } from '../graph/passes/GBufferResourcePass';
import { GUIPass } from '../graph/passes/GUIPass';
import { HiZPass } from '../graph/passes/HiZPass';
import { MotionVectorPass } from '../graph/passes/MotionVectorPass';
import { PointShadowPass } from '../graph/passes/PointShadowPass';
import { PostPass } from '../graph/passes/PostPass';
import { PreDepthPass } from '../graph/passes/PreDepthPass';
import { ReflectionPass } from '../graph/passes/ReflectionPass';
import { SceneCapturePass } from '../graph/passes/SceneCapturePass';
import { SceneColorPyramidPass } from '../graph/passes/SceneColorPyramidPass';
import { ShadowPass } from '../graph/passes/ShadowPass';
import { SkyPass } from '../graph/passes/SkyPass';
import { SortedTransparentPass } from '../graph/passes/SortedTransparentPass';
import { TransmissionOpaquePass } from '../graph/passes/TransmissionOpaquePass';
import { OptionalPasses } from '../graph/OptionalPasses';
import { RendererJob } from './RendererJob';
import { EngineSetting } from '../../../setting/EngineSetting';

// Order-independent transparency has no component of its own to bring its
// passes along: they are a chunk of their own, fetched when the setting is on.
OptionalPasses.lazy('useOIT', async () => {
    const [oit, peeling, resolve, peelingResolve] = await Promise.all([
        import('../graph/passes/TransparentOITPass'),
        import('../graph/passes/TransparentDualDepthPeelingPass'),
        import('../graph/passes/TransparentResolvePass'),
        import('../graph/passes/TransparentDualDepthPeelingResolvePass'),
    ]);
    return {
        TransparentOITPass: oit.TransparentOITPass,
        TransparentDualDepthPeelingPass: peeling.TransparentDualDepthPeelingPass,
        TransparentResolvePass: resolve.TransparentResolvePass,
        TransparentDualDepthPeelingResolvePass: peelingResolve.TransparentDualDepthPeelingResolvePass,
    };
});

// GPU culling likewise: the cull system, its compute shaders and the cached
// draw lists are fetched when `setting.render.gpuCull` is on.
OptionalPasses.lazy('gpuCull', async () => {
    const [cull, late] = await Promise.all([
        import('../graph/passes/GPUCullPass'),
        import('../graph/passes/GPUCullLatePass'),
    ]);
    return { GPUCullPass: cull.GPUCullPass, GPUCullLatePass: late.GPUCullLatePass };
});

/**
 * Forward+ rendering job — the engine's default. Composes the
 * standard pass set on construction:
 *
 *   ClusterLighting → [GPUCull] → [PreDepth] → MotionVector
 *     → Shadow → PointShadow → Reflection → [GI] → Color
 *     → SceneColorPyramid → HiZ → TransmissionOpaque → [Decal] → [Fluid]
 *     → SortedTransparent (+ optional WBOIT / DDP transparent path)
 *     → Post → GUI(present)
 *
 * Bracketed passes are gated on engine settings (`zPrePass`,
 * `gpuCull`, `gi.enable`, `decals`, , `water`, `fluid`, `useOIT`).
 *
 * @group GFX
 */
export class ForwardRendererJob extends RendererJob {
    /**
     * Fetch the passes that are loaded on demand (see {@link OptionalPasses})
     * for the features `setting` switches on. `Engine3D.init` waits for this.
     */
    public static async preload(setting: EngineSetting): Promise<void> {
        if ((setting.render as any).useOIT) await OptionalPasses.load('useOIT');
        if ((setting.render as any).gpuCull) await OptionalPasses.load('gpuCull');
    }

    constructor(view: View3D) {
        super(view);
        const setting = view.engine3D.setting;
        const gi = setting.gi.enable ? OptionalPasses.get('gi', 'GlobalIlluminationComponent') : null;
        const giEnabled = !!gi;
        // Without the pass nothing fills the irradiance maps the lit shaders
        // would be compiled to sample: the setting is off for this engine.
        if (setting.gi.enable && !gi) setting.gi.enable = false;
        const oit = (setting.render as any).useOIT ? OptionalPasses.get('useOIT') : null;
        const useOIT = !!oit;
        const cull = (setting.render as any).gpuCull ? OptionalPasses.get('gpuCull') : null;
        const useGPUCull = !!cull;
        const useDecals = !!(setting.render as any).decals;
        // Opt-in features bring their own passes (see OptionalPasses): they
        // are registered by the feature's component, and absent from an
        // application that does not use it.
        const water = setting.render.water ? OptionalPasses.get('water', 'WaterRenderer') : null;
        const fluid = setting.render.fluid ? OptionalPasses.get('fluid', 'FluidRenderer') : null;
        const decals = useDecals ? OptionalPasses.get('decals', 'DecalComponent') : null;

        // Cluster lighting — runs first so downstream passes can
        // sample _ClusterLightingBuffer.
        this.graph.add(ClusterLightingPass);

        // Z-prepass: gated on `setting.render.zPrePass`. When on,
        // ColorPass hooks its pipeline depth-load-op to the prepass
        // depth so opaque overdraw is skipped.
        if (setting.render.zPrePass) {
            this.graph.add(PreDepthPass);
        }

        // Hi-Z depth pyramid for SSR / GPU-cull occlusion / Volumetric
        // Fog visibility. Always allocated; sample at runtime. It executes
        // after the opaque scene is drawn (see HiZPass.setup).
        this.graph.add(HiZPass);

        // Motion Vector for TAA / motion blur / temporal denoisers.
        this.graph.add(MotionVectorPass);

        if (useGPUCull) {
            this.graph.add(cull.GPUCullPass);
        }

        // Shadow maps. Both passes register unconditionally; per-light
        // shadow on/off is decided inside execute via `setting.shadow`.
        this.graph.add(ShadowPass);
        this.graph.add(PointShadowPass);

        // Reflection probe pre-filter.
        this.graph.add(ReflectionPass);

        // GI (DDGI). Gated; depends on shadow inputs which are
        // already added above so its setup() can b.read them
        // and pull the textures from the pool.
        if (gi) {
            this.graph.add(gi.GIPass);
        }

        // Off-screen scene capture (mirrors / monitors / portals).
        // Reads shadow handles to force ordering after ShadowPass /
        // PointShadowPass; consumer materials sample the per-component
        // RT directly via SceneCaptureCameraComponent. ColorPass declares
        // an explicit `b.dependsOn('SceneCapturePass')` so the captured
        // RTs are ready before main-pass materials sample them.
        // No-op when no SceneCaptureCameraComponents are registered.
        this.graph.add(SceneCapturePass);

        // GBuffer resource provider. Owns the colorPass_GBuffer
        // singleton + RendererPassStates + RenderContext, and publishes
        // _ColorBuffer / _NormalBuffer / _TransparentDrawContext. Lives
        // as its own pass so multiple ColorPass instances can share the
        // same g-buffer without any of them being the resource creator.
        this.graph.add(GBufferResourcePass);

        // Simulated water (FFT waves, interactive ripples), stepped before the
        // passes that draw or sample it (opt-in via `setting.render.water`).
        if (water) {
            this.graph.add(water.WaterSimulationPass);
        }

        // Main color pass. Reads cluster + shadow + reflection inputs +
        // the shared GBuffer published by GBufferResourcePass. Pure
        // opaque draw — sky lives in its own pass below.
        this.graph.add(ColorPass, { giEnabled });

        // Sky. Continuation render pass on the shared color attachment,
        // gated by the depth written above. Mutator-write on
        // COLOR_BUFFER + insertion-order positioning keeps it slotted
        // after the primary opaque pass and before any downstream
        // reader (pyramid, post). Omit this `add` for a sky-less
        // pipeline; the rest of the graph keeps working.
        this.graph.add(SkyPass);

        // Sunlight caustics under water surfaces, on the opaque scene before
        // the pyramid captures it (opt-in via `setting.render.water`).
        if (water) {
            this.graph.add(water.CausticsPass);
        }

        // Scene color pyramid snapshot for transmission / refraction.
        this.graph.add(SceneColorPyramidPass);

        // Linear depth of the opaque scene for water (sampled by its material
        // in the transmission pass, while the depth texture is attached).
        if (water) {
            this.graph.add(water.SceneLinearDepthPass);
        }

        // Occlusion culling tests against the previous frame; this draws the
        // meshes that turn out to be in view in this one (see GPUCullLatePass).
        if (useGPUCull && setting.render.gpuCullOcclusion && !setting.render.useLogDepth) {
            this.graph.add(cull.GPUCullLatePass);
        }
        // The same for the nodes that cull for themselves (see CameraCullHooks).
        if (!setting.render.useLogDepth) {
            this.graph.add(CullHooksLatePass);
        }

        // Transmission split: opaque-with-transmission deferred to
        // after the pyramid so refraction samples the world behind.
        this.graph.add(TransmissionOpaquePass);

        // Projected decals — opt-in via `setting.render.decals`.
        // Placed between the opaque half and the transparent half.
        // Per-mesh decal occlusion (e.g. buildings that shouldn't get
        // painted) is composed by the application: exclude those meshes
        // from `ColorPass.layerMask` and draw them in a user pass
        // anchored after `DecalShadowVolumePass`.
        if (decals) {
            this.graph.add(decals.DecalShadowVolumePass);
        }

        // Screen-space fluid — opt-in via `setting.render.fluid`. Clipped
        // by opaque depth; transparents draw over it.
        if (fluid) {
            this.graph.add(fluid.FluidPass);
        }

        // Transparent half. With useOIT, sorted gets the 'sorted'
        // filter (skips weighted-OIT materials); without it, sorted
        // renders every transparent node.
        this.graph.add(SortedTransparentPass, useOIT ? 'sorted' : 'all');
        if (oit) {
            this.graph.add(oit.TransparentOITPass);
            this.graph.add(oit.TransparentDualDepthPeelingPass);
            this.graph.add(oit.TransparentResolvePass);
            this.graph.add(oit.TransparentDualDepthPeelingResolvePass);
        }

        // Underwater view of water surfaces — after every color write,
        // before post (opt-in via `setting.render.water`).
        if (water) {
            this.graph.add(water.UnderwaterPass);
        }

        // Post chain (FXAA + Tonemap default; user adds more via
        // PostProcessingComponent → RendererJob.addPost).
        this.graph.add(PostPass);

        // Present-to-canvas terminal.
        this.graph.add(GUIPass);
    }
}
