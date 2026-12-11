/**
 * Per-instance frustum culling of one InstanceDrawComponent group.
 *
 * `ids` holds the group's model matrix indices several times over: `[0, count)` is every
 * instance, as the application grouped them, and every camera the group is culled for in a
 * frame has a region of `count` entries after that, written here with the indices of the
 * instances whose bounding sphere touches its frustum. `args` holds one
 * `drawIndexedIndirect` argument set per sub-mesh; their instance counts are zero when the
 * pass starts and are counted up as instances are found, so drawing from them with
 * `firstInstance` at the start of the region draws exactly the visible instances.
 *
 * The order of the visible instances changes from frame to frame.
 *
 * @internal
 */
export const InstanceCull_cs: string = /*wgsl*/ `
    struct Settings {
        // xyz = inward normal, w = offset
        frustumPlanes: array<vec4<f32>, 6>,
        // The geometry's bounding sphere in object space: xyz = centre, w = radius.
        sphere: vec4<f32>,
        count: u32,
        subMeshes: u32,
        // Where the visible indices go: the start of this camera's region of ids.
        offset: u32,
        // Planes to test: 6 for a view camera, 4 (the sides) for a shadow camera.
        planes: u32,
    };

    struct Matrices {
        matrix: array<mat4x4<f32>>,
    };

    @group(0) @binding(0) var<uniform> settings: Settings;
    @group(0) @binding(1) var<storage, read> models: Matrices;
    @group(0) @binding(2) var<storage, read_write> ids: array<i32>;
    @group(0) @binding(3) var<storage, read_write> args: array<atomic<u32>>;

    @compute @workgroup_size(64)
    fn CsMain(@builtin(global_invocation_id) id: vec3<u32>) {
        let i = id.x;
        if (i >= settings.count) {
            return;
        }
        let matrixID = ids[i];
        let m = models.matrix[matrixID];
        let center = (m * vec4<f32>(settings.sphere.xyz, 1.0)).xyz;
        // The most the matrix stretches a vector. Its longest column when the columns are at
        // right angles; under a scaled parent of a rotated child they are not, and what
        // they share is added (Gershgorin's bound on the eigenvalues of the matrix's square).
        let c0 = m[0].xyz; let c1 = m[1].xyz; let c2 = m[2].xyz;
        let d01 = abs(dot(c0, c1)); let d02 = abs(dot(c0, c2)); let d12 = abs(dot(c1, c2));
        let scale = sqrt(max(dot(c0, c0) + d01 + d02, max(dot(c1, c1) + d01 + d12, dot(c2, c2) + d02 + d12)));
        let radius = settings.sphere.w * scale;
        for (var p = 0u; p < settings.planes; p = p + 1u) {
            let plane = settings.frustumPlanes[p];
            if (dot(plane.xyz, center) + plane.w < -radius) {
                return;
            }
        }
        // instanceCount is the second word of an argument set
        let slot = atomicAdd(&args[1], 1u);
        ids[settings.offset + slot] = matrixID;
        for (var s = 1u; s < settings.subMeshes; s = s + 1u) {
            atomicAdd(&args[s * 5u + 1u], 1u);
        }
    }
`;
