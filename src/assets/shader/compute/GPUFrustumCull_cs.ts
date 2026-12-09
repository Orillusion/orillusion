/**
 * GPU-driven mesh-level frustum culling. Tests the world-space AABB of every
 * draw slot against the six camera frustum planes and writes one indexed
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
 * @internal
 */
export let GPUFrustumCull_cs: string = /*wgsl*/`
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
        _pad0: u32,
        _pad1: u32,
        _pad2: u32,
    };

    @group(0) @binding(0) var<uniform> cullSettings: CullSettings;
    @group(0) @binding(1) var<storage, read> meshes: array<MeshMeta>;
    @group(0) @binding(2) var<storage, read_write> visibility: array<u32>;
    @group(0) @binding(3) var<storage, read_write> drawCmds: array<DrawIndirectArgs>;
    @group(0) @binding(4) var<storage, read_write> drawCount: array<atomic<u32>, 1>;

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
        if (visible) {
            for (var p: i32 = 0; p < 6; p = p + 1) {
                let plane = cullSettings.frustumPlanes[p];
                if (aabbOutsidePlane(plane.xyz, plane.w, bMin, bMax)) {
                    visible = false;
                    break;
                }
            }
        }

        if (visible) {
            atomicAdd(&drawCount[0], 1u);
        }
        visibility[i] = select(0u, 1u, visible);
        drawCmds[i] = DrawIndirectArgs(
            bitcast<u32>(m.boundsMaxIndexCount.w),
            select(0u, bitcast<u32>(m.drawArgs.z), visible),
            bitcast<u32>(m.drawArgs.x),
            bitcast<i32>(m.drawArgs.y),
            // The engine's vertex shaders index the model matrix by instance_index.
            bitcast<u32>(m.boundsMinMatrixIdx.w),
        );
    }
`;
