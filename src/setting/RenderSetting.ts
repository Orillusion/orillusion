import { DepthOfViewSetting } from "./post/DepthOfViewSetting";
import { GlobalFogSetting } from "./post/GlobalFogSetting";
import { GTAOSetting } from "./post/GTAOSetting";
import { OutlineSetting } from "./post/OutlineSetting";
import { SkylineSetting } from "./post/SkylineSetting";
import { LensSetting } from "./post/LensSetting";
import { MotionBlurSetting } from "./post/MotionBlurSetting";
import { ColorGradingSetting } from "./post/ColorGradingSetting";
import { SSRSetting } from "./post/SSRSetting";
import { TAASetting } from "./post/TAASetting";
import { BloomSetting } from "./post/BloomSetting";
import { GodRaySetting } from "./post/GodRaySetting";
import { TonemapSetting } from "./post/TonemapSetting";
import { VolumetricFogSetting } from "./post/VolumetricFogSetting";

export type RenderSetting = {
    debug: boolean;
    renderPassState: number;
    renderState_left: number;
    renderState_right: number;
    renderState_split: number;
    quadScale: number;
    hdrExposure: number;
    drawOpMin: number;
    drawOpMax: number;
    drawTrMin: number;
    drawTrMax: number;
    zPrePass: boolean;
    useLogDepth: boolean;
    useCompressGBuffer: boolean;
    /** GPU-driven culling. When true, `GPUCullPass` tests every
     *  non-instanced mesh's world AABB against the camera frustum in a
     *  compute pass and writes one indirect draw command per mesh. The
     *  passes that draw with the view camera (z-prepass, color, sorted
     *  transparent, OIT, depth peeling) then draw with `drawIndexedIndirect`,
     *  and the GPU skips the culled meshes (`instanceCount = 0`).
     *  The passes of other cameras cull the meshes once more for their own
     *  frustum: `ShadowPass` (every cascade), the faces of point light
     *  shadow cubes and scene captures.
     *
     *  Culled meshes cost no vertex work, and with `gpuCullBundles` the
     *  draws of the opaque and shadow passes are not recorded per frame
     *  either. What remains per frame is comparing the render lists with
     *  the previous frame's (about 0.1..0.2 ms per 1000 meshes) and staging
     *  again the meshes that moved. Measured on an Apple M-series GPU,
     *  camera in the middle of the field, about a tenth of it in view
     *  (samples/benchmark Sample_GPUCull; 16.6 ms is the display's limit):
     *    20k boxes:                     about 47 -> 17..22 ms per frame
     *    20k spheres of 4.6k triangles: about 107 -> 17..24 ms
     *    60k boxes:                     about 133 -> 45..50 ms
     *    20k boxes casting cascaded shadows: about 81 -> 21..25 ms
     *  Default false. */
    gpuCull?: boolean;
    /** With `gpuCull`: also cull meshes hidden behind the opaque scene
     *  (Hi-Z occlusion against `HiZPass`'s depth pyramid).
     *
     *  The first test runs against the previous frame's depth. Meshes it
     *  rejects are tested again once this frame's opaque scene is drawn,
     *  and `GPUCullLatePass` draws the ones that came into view, so nothing
     *  appears a frame late; such a mesh is only missing from that frame's
     *  z-prepass side buffer and scene color pyramid. Meshes that were not
     *  completely on screen in the previous frame are never rejected, and
     *  see-through surfaces do not occlude. Ignored with `useLogDepth`.
     *
     *  It saves the vertex and fragment work of hidden meshes: in the
     *  sphere benchmark above with walls around the camera it cut the drawn
     *  meshes from 2005 to 807 and the frame from about 20..25 to 18..21 ms.
     *  Default false. */
    gpuCullOcclusion?: boolean;
    /** With `gpuCull`: replay the culled draws of the z-prepass, the color
     *  pass and the shadow pass from cached render bundles instead of
     *  recording them every frame. The bundles are rebuilt when the set of
     *  drawn meshes, a pipeline or a material binding changes; a scene that
     *  changes that way every frame is simply recorded as before.
     *  Default true. */
    gpuCullBundles?: boolean;
    /** Per-object motion vectors. When true, the engine keeps a copy of the
     *  previous frame's model matrices and MotionVectorPass draws every
     *  opaque mesh's own screen-space velocity (camera + object motion) into
     *  `_MotionVector`; MotionBlurPost then blurs moving objects too, not
     *  only the camera's motion. Skinned meshes use the previous model
     *  matrix with the current pose (rigid motion only). Default false. */
    objectMotionVectors?: boolean;
    /** Per-instance MSAA sample count for the main color pass.
     *  0 disables MSAA (default). Valid non-zero values: 2 | 4 | 8
     *  depending on device support. Enabling MSAA unlocks
     *  alpha-to-coverage (set LitMaterial.alphaMode = 'MASK'). */
    msaa: 0 | 2 | 4 | 8;
    /** Opt-in order-independent transparency (Weighted Blended OIT).
     *  When true, materials with `oitMode === 'weighted'` are routed
     *  through the OIT accum/resolve features instead of the sorted
     *  transparent path. Default false — matches legacy behavior. */
    useOIT: boolean;
    /** Opt-in projected decals. When true, ForwardRendererJob inserts
     *  `DecalShadowVolumePass` between the opaque/transmission half and
     *  the sorted transparent half — every active `DecalComponent`
     *  projects its texture onto the opaque scene via stencil shadow
     *  volumes. Default false. */
    decals?: boolean;
    /** Opt-in water support. When true, ForwardRendererJob adds
     *  `SceneLinearDepthPass` after the scene color pyramid, so
     *  `WaterRenderer` surfaces use the real distance to the bottom for
     *  absorption and refraction, `CausticsPass` before the pyramid for
     *  sunlight caustics under the surface, and `UnderwaterPass` before
     *  post-processing for the view with the camera in the water.
     *  Default false. */
    water?: boolean;
    /** Opt-in screen-space fluid rendering. When true, ForwardRendererJob
     *  inserts `FluidPass` between the opaque/transmission half and the
     *  sorted transparent half, drawing every active `FluidRenderer`.
     *  Default false. */
    fluid?: boolean;
    /** Opt-in 8-bit stencil buffer on the main color pass.
     *  When true, `GBufferFrame` allocates its depth attachment as
     *  `depth24plus-stencil8` instead of the default `depth32float`,
     *  so material-level stencil state (`Material.stencilFront/Back/
     *  ReadMask/WriteMask/Ref`) is actually validated and bound at
     *  pipeline build time. Off by default — adding stencil makes the
     *  depth attachment incompatible with depth-only sampling paths
     *  (SSR/SSGI/Outline read `_MainDepthTexture` as `sampleType: depth`),
     *  so opt in only when the project actually needs stencil and the
     *  z-prepass is disabled (`zPrePass: false`) — the prepass path
     *  routes the color pass through a separate `depth32float`
     *  `zPreTexture` and the stencil attachment is silently dropped. */
    useStencil?: boolean;
    /**
     * Final HDR→LDR tonemap. Runs after every other post (Bloom,
     * FXAA, GodRay, etc.) so the ACES curve sees the composited HDR
     * signal. Setting `enable=false` reverts to a passthrough pass —
     * lighting and bloom shaders no longer apply inline ACES, so the
     * frame will be raw HDR clamped at swapchain encode time.
     */
    tonemap: TonemapSetting;
    /**
     * post effect
     */
    postProcessing: {
        enable?: boolean;
        bloom?: BloomSetting,
        ssao?: {
            debug: any;
            enable: boolean;
            radius: number;
            bias: number;
            aoPower: number;
        };
        ssr?: SSRSetting;
        taa?: TAASetting;
        gtao?: GTAOSetting;
        ssgi?: GTAOSetting;
        outline?: OutlineSetting;
        globalFog?: GlobalFogSetting;
	skyline?: SkylineSetting;
        lens?: LensSetting;
        motionBlur?: MotionBlurSetting;
        colorGrading?: ColorGradingSetting;
        godRay?: GodRaySetting;
        fxaa?: {
            enable: boolean;
        };
        depthOfView?: DepthOfViewSetting;
        volumetricFog?: VolumetricFogSetting;
    };
}
