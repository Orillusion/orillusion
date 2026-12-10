/**
 * GPU-driven mesh-level culling. Tests the world-space AABB of every draw
 * slot against the six camera frustum planes — and, in the Hi-Z variant,
 * against the depth pyramid of the previous frame — and writes one indexed
 * indirect draw command per slot:
 *
 *   - `drawCmds[i]`: the slot's `drawIndexedIndirect` arguments. A culled or
 *     disabled slot keeps its arguments but gets `instanceCount = 0`, so the
 *     renderer can issue the same `drawIndexedIndirect(buffer, i * 20)` call
 *     for every slot and the GPU skips the culled ones.
 *   - `visibility[i]`: 1 if slot i is visible, 0 if culled.
 *   - `drawCount[0]`: number of visible slots this frame.
 *
 * Per-slot input struct (written by GPUCullSystem):
 *   - boundsMinMatrixIdx (vec4): xyz = world AABB min, w = bitcast(matrix index)
 *   - boundsMaxIndexCount (vec4): xyz = world AABB max, w = bitcast(index count)
 *   - drawArgs (vec4): bitcast (firstIndex, baseVertex, instanceCount, enable flag)
 *
 * Occlusion (Hi-Z variant): the box is projected with the view-projection
 * matrix the pyramid was rendered with (the previous frame's), and its
 * nearest depth is compared with the farthest depth stored over its screen
 * footprint. The test only ever answers "occluded" when the whole footprint
 * was on screen in that frame and the box was entirely in front of that
 * camera; everything else stays visible.
 *
 * Late variant: run after the frame's opaque scene is drawn and its pyramid
 * built. It looks only at the slots the first dispatch rejected, tests them
 * again — frustum, then occlusion against this frame's pyramid — and writes
 * a second set of commands that draws exactly the slots that turn out to be
 * visible after all (and marks them in `visibility` / `drawCount`). Drawing
 * that set makes up for the first test being a frame behind. The same slots
 * are also switched on in the first set of commands, for the passes that
 * draw from it later in the frame (the transparent ones).
 *
 * @internal
 */
const cullShader = (mode: 'frustum' | 'hiz' | 'late') => { const hiZ = mode !== 'frustum'; return /*wgsl*/`
    struct MeshMeta {
        boundsMinMatrixIdx: vec4<f32>,
        boundsMaxIndexCount: vec4<f32>,
        drawArgs: vec4<f32>,
    };

    struct DrawIndirectArgs {
        indexCount: u32,
        instanceCount: u32,
        firstIndex: u32,
        baseVertex: i32,
        firstInstance: u32,
    };

    struct CullSettings {
        // Six camera frustum planes (xyz = inward normal, w = offset).
        frustumPlanes: array<vec4<f32>, 6>,
        meshCount: u32,
        // 1 when this dispatch may reject slots by occlusion.
        occlusion: u32,
        hizMips: u32,
        _pad0: u32,
        // View-projection matrix of the frame the Hi-Z pyramid was built from.
        prevViewProj: mat4x4<f32>,
        hizSize: vec2<f32>,
        _pad1: vec2<f32>,
    };

    @group(0) @binding(0) var<uniform> cullSettings: CullSettings;
    @group(0) @binding(1) var<storage, read> meshes: array<MeshMeta>;
    @group(0) @binding(2) var<storage, read_write> visibility: array<u32>;
    @group(0) @binding(3) var<storage, read_write> drawCmds: array<DrawIndirectArgs>;
    @group(0) @binding(4) var<storage, read_write> drawCount: array<atomic<u32>, 1>;
${mode === 'late' ? /*wgsl*/`
    @group(0) @binding(6) var<storage, read_write> firstCmds: array<DrawIndirectArgs>;
` : ''}
${hiZ ? /*wgsl*/`
    @group(0) @binding(5) var hizTex: texture_2d<f32>;

    fn isOccluded(bMin: vec3<f32>, bMax: vec3<f32>) -> bool {
        // "unbounded" slots (see GPUCullSystem) have no footprint
        if (bMax.x - bMin.x > 1.0e20) { return false; }
        var lo = vec3<f32>(1.0e30);
        var hi = vec3<f32>(-1.0e30);
        for (var c: u32 = 0u; c < 8u; c = c + 1u) {
            let corner = vec3<f32>(
                select(bMin.x, bMax.x, (c & 1u) != 0u),
                select(bMin.y, bMax.y, (c & 2u) != 0u),
                select(bMin.z, bMax.z, (c & 4u) != 0u),
            );
            let clip = cullSettings.prevViewProj * vec4<f32>(corner, 1.0);
            // touching the camera plane of that frame: no usable footprint
            if (clip.w <= 1.0e-4) { return false; }
            let ndc = clip.xyz / clip.w;
            lo = min(lo, ndc);
            hi = max(hi, ndc);
        }
        // Nothing is known about what was outside that frame's view.
        if (lo.z < 0.0 || lo.x < -1.0 || hi.x > 1.0 || lo.y < -1.0 || hi.y > 1.0) { return false; }

        let pLo = vec2<f32>(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * cullSettings.hizSize;
        let pHi = vec2<f32>(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * cullSettings.hizSize;
        // The mip whose texels are at least as large as the footprint: the
        // footprint then touches at most 2 x 2 of them.
        let extent = max(pHi.x - pLo.x, pHi.y - pLo.y);
        let mip = u32(clamp(ceil(log2(max(extent, 1.0))), 0.0, f32(cullSettings.hizMips - 1u)));
        let last = vec2<i32>(textureDimensions(hizTex, mip)) - vec2<i32>(1);
        let tLo = clamp(vec2<i32>(pLo) >> vec2<u32>(mip), vec2<i32>(0), last);
        let tHi = clamp(vec2<i32>(pHi) >> vec2<u32>(mip), vec2<i32>(0), last);
        let farthest = max(
            max(textureLoad(hizTex, tLo, mip).r, textureLoad(hizTex, vec2<i32>(tHi.x, tLo.y), mip).r),
            max(textureLoad(hizTex, vec2<i32>(tLo.x, tHi.y), mip).r, textureLoad(hizTex, tHi, mip).r),
        );
        return lo.z > farthest;
    }
` : ''}
    fn aabbOutsidePlane(planeNormal: vec3<f32>, planeOffset: f32, bMin: vec3<f32>, bMax: vec3<f32>) -> bool {
        // Pick the AABB corner farthest along the plane normal — if even
        // that corner is on the negative side of the plane, the whole
        // box is culled.
        let p = vec3<f32>(
            select(bMin.x, bMax.x, planeNormal.x > 0.0),
            select(bMin.y, bMax.y, planeNormal.y > 0.0),
            select(bMin.z, bMax.z, planeNormal.z > 0.0),
        );
        return dot(planeNormal, p) + planeOffset < 0.0;
    }

    @compute @workgroup_size(64, 1, 1)
    fn CsMain(@builtin(global_invocation_id) gid: vec3<u32>) {
        let i = gid.x;
        if (i >= cullSettings.meshCount) { return; }
        let m = meshes[i];

        let bMin = m.boundsMinMatrixIdx.xyz;
        let bMax = m.boundsMaxIndexCount.xyz;

        var visible: bool = bitcast<u32>(m.drawArgs.w) != 0u;
${mode === 'late' ? /*wgsl*/`
        // Only what the first dispatch left out; its commands already draw the rest.
        visible = visible && visibility[i] == 0u;
` : ''}
        if (visible) {
            for (var p: i32 = 0; p < 6; p = p + 1) {
                let plane = cullSettings.frustumPlanes[p];
                if (aabbOutsidePlane(plane.xyz, plane.w, bMin, bMax)) {
                    visible = false;
                    break;
                }
            }
        }

${hiZ ? /*wgsl*/`
        if (visible && cullSettings.occlusion != 0u && isOccluded(bMin, bMax)) {
            visible = false;
        }
` : ''}
        if (visible) {
            atomicAdd(&drawCount[0], 1u);
        }
${mode === 'late' ? /*wgsl*/`
        if (visible) {
            visibility[i] = 1u;
            firstCmds[i].instanceCount = bitcast<u32>(m.drawArgs.z);
        }
` : /*wgsl*/`
        visibility[i] = select(0u, 1u, visible);
`}
        drawCmds[i] = DrawIndirectArgs(
            bitcast<u32>(m.boundsMaxIndexCount.w),
            select(0u, bitcast<u32>(m.drawArgs.z), visible),
            bitcast<u32>(m.drawArgs.x),
            bitcast<i32>(m.drawArgs.y),
            // The engine's vertex shaders index the model matrix by instance_index.
            bitcast<u32>(m.boundsMinMatrixIdx.w),
        );
    }
`; };

/** Frustum test only. @internal */
export let GPUFrustumCull_cs: string = cullShader('frustum');
/** Frustum test, then Hi-Z occlusion test against the previous frame's depth pyramid. @internal */
export let GPUFrustumCullHiZ_cs: string = cullShader('hiz');
/** Second look at the slots the Hi-Z variant rejected, against this frame's depth pyramid. @internal */
export let GPUFrustumCullLate_cs: string = cullShader('late');
