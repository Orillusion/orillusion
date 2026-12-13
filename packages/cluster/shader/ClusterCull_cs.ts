/**
 * Picks what a {@link ClusterRenderer} draws for one camera.
 *
 * One thread per instance: an instance outside the frustum is done at once; of the
 * others, every cluster is drawn whose own error is small enough on screen while the
 * error of the coarser clusters that would replace it is not, and that is itself inside
 * the frustum. An instance with many clusters to look at (a large model from close by)
 * hands them out, a stretch of the table at a time, to the threads of `CsWork`: the
 * stretches are noted behind the entries of `found`, and counted in `args`.
 * What is found goes to `found`, in no order; `CsFinish` then gives each
 * material its stretch of the camera's region of `draws`, and `CsSort` moves every entry
 * into the stretch of its material. A material is drawn with one `drawIndirect`: as many
 * instances as it has entries.
 *
 * The clusters are ordered by the error of their replacement, largest first, so an
 * instance far away only reads the start of the table. The table holds the clusters that
 * are there. Of a mesh whose file is not all there, a cluster whose finer ones have not
 * arrived names their page (`want`): it is drawn whatever its error, and where that
 * error is too large the page is marked in `pages` (1), for the renderer to ask for. The
 * page of every cluster that is drawn is marked too (2): the others may be let go of.
 *
 * `args` holds, as 32-bit words: the clusters found (which may be more than the region
 * holds), the triangles found, the clusters drawn, the clusters drawn for want of finer ones
 * that have not arrived, the instances and the
 * clusters the second look found hidden, the stretches handed out, one unused; then four draw arguments for each
 * material; then, for each material, its entries; then where its next entry goes.
 *
 * With `occlusion` the view camera also leaves out what is hidden behind the opaque
 * scene. The first look (`CsMain`) tests the box around an instance, then around each
 * cluster it would draw, against the depth pyramid of the previous frame, and notes what
 * that hid in `late`: its count, an unused word, then pairs of an instance and a cluster
 * (or `ALL`, for an instance hidden as a whole). Once the opaque scene of the frame is
 * drawn and the pyramid built from it, the second look (`CsLate`) tests the noted ones
 * against it, and what is in view after all is drawn then. So nothing is missing in a
 * frame, however the camera or the occluders moved; and a cluster that is drawn is in
 * the pyramid, which holds nothing nearer than it in its place, so it stays drawn.
 *
 * @internal
 */
export function ClusterCull_cs(occlusion: boolean): string {
    return /*wgsl*/ `
    struct Settings {
        // xyz = inward normal, w = offset
        frustumPlanes: array<vec4<f32>, 6>,
        // The renderer's world matrix; the instance matrices are relative to it.
        objectMatrix: mat4x4<f32>,
        // Where the error is measured from: xyz = position, w = near distance.
        lodCamera: vec4<f32>,
        // x = pixels a unit length covers at distance 1 (of an orthographic camera: anywhere),
        // y = the error allowed, in pixels, z = 1 for an orthographic camera
        lod: vec4<f32>,
        // Bounding sphere of the mesh.
        sphere: vec4<f32>,
        // A sphere around every sphere of its clusters.
        lodSphere: vec4<f32>,
        instances: u32,
        clusters: u32,
        // Entries of this camera's region of draws, and where it starts.
        capacity: u32,
        offset: u32,
        // Planes to test: 6 for a view camera, 4 (the sides) for a shadow camera.
        planes: u32,
        // Index of the renderer's model matrix.
        model: u32,
        materials: u32,
        // Entries each material has room for, where draws cannot start at an instance
        // of their own; 0 where they can, and the materials share the region as it comes.
        slots: u32,
        // The view-projection the depth pyramid was drawn with, and the size of the pyramid.
        hizViewProj: mat4x4<f32>,
        hizSize: vec2<f32>,
        hizMips: u32,
        // 0: nothing is tested against the pyramid. 1: the first look; what is hidden is
        // noted. 2: the second look; what is hidden is counted.
        occlusion: u32,
        // Pairs the notes have room for.
        lateCapacity: u32,
        // Stretches of the table that can be handed out; they are kept in found, from capacity on.
        workCapacity: u32,
    };

    // Clusters one thread looks at.
    const STRETCH = 256u;

    const ALL = 0xffffffffu;
    const NONE = 0xffffffffu;

    struct Instance {
        matrix: mat4x4<f32>,
        // Below zero in w: not drawn.
        color: vec4<f32>,
    };

    struct Cluster {
        cull: vec4<f32>,
        own: vec4<f32>,
        parent: vec4<f32>,
        ownError: f32,
        parentError: f32,
        first: u32,
        triangles: u32,
        // The page with the finer clusters this one was made of, while it is not there; else NONE.
        want: u32,
        page: u32,
        unused0: u32,
        unused1: u32,
    };

    struct Draw {
        instance: u32,
        first: u32,
        // With the material in the high 16 bits, as in the cluster.
        triangles: u32,
        model: u32,
    };

    @group(0) @binding(0) var<uniform> settings: Settings;
    @group(0) @binding(1) var<storage, read> instances: array<Instance>;
    @group(0) @binding(2) var<storage, read> clusters: array<Cluster>;
    @group(0) @binding(3) var<storage, read_write> draws: array<Draw>;
    @group(0) @binding(4) var<storage, read_write> args: array<atomic<u32>>;
    @group(0) @binding(5) var<storage, read_write> found: array<Draw>;
    @group(0) @binding(8) var<storage, read_write> pages: array<atomic<u32>>;

    fn outside(center: vec3<f32>, radius: f32) -> bool {
        for (var p = 0u; p < settings.planes; p = p + 1u) {
            let plane = settings.frustumPlanes[p];
            if (dot(plane.xyz, center) + plane.w < -radius) {
                return true;
            }
        }
        return false;
    }

    // An error of a length, seen at a sphere: in pixels.
    fn projected(center: vec3<f32>, radius: f32, error: f32) -> f32 {
        if (settings.lod.z > 0.5) {
            return error * settings.lod.x;
        }
        let distance = max(distance(center, settings.lodCamera.xyz) - radius, settings.lodCamera.w);
        return error * settings.lod.x / distance;
    }

${occlusion ? /*wgsl*/ `
    @group(0) @binding(6) var hizTex: texture_2d<f32>;
    @group(0) @binding(7) var<storage, read_write> late: array<atomic<u32>>;

    // Whether the box around a sphere is behind everything the pyramid has in its place
    // (as GPUFrustumCull_cs tests the box of a mesh).
    fn occluded(center: vec3<f32>, radius: f32) -> bool {
        var lo = vec3<f32>(1.0e30);
        var hi = vec3<f32>(-1.0e30);
        for (var c = 0u; c < 8u; c = c + 1u) {
            let corner = center + radius * vec3<f32>(
                select(-1.0, 1.0, (c & 1u) != 0u),
                select(-1.0, 1.0, (c & 2u) != 0u),
                select(-1.0, 1.0, (c & 4u) != 0u),
            );
            let clip = settings.hizViewProj * vec4<f32>(corner, 1.0);
            // touching the camera plane of that frame: no usable footprint
            if (clip.w <= 1.0e-4) { return false; }
            let ndc = clip.xyz / clip.w;
            lo = min(lo, ndc);
            hi = max(hi, ndc);
        }
        // Nothing is known about what was outside that frame's view.
        if (lo.z < 0.0 || lo.x < -1.0 || hi.x > 1.0 || lo.y < -1.0 || hi.y > 1.0) { return false; }
        let pLo = vec2<f32>(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5) * settings.hizSize;
        let pHi = vec2<f32>(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5) * settings.hizSize;
        // The mip whose texels are at least as large as the footprint: the footprint
        // then touches at most 2 x 2 of them.
        let extent = max(pHi.x - pLo.x, pHi.y - pLo.y);
        let mip = u32(clamp(ceil(log2(max(extent, 1.0))), 0.0, f32(settings.hizMips - 1u)));
        let last = vec2<i32>(textureDimensions(hizTex, mip)) - vec2<i32>(1);
        let tLo = clamp(vec2<i32>(pLo) >> vec2<u32>(mip), vec2<i32>(0), last);
        let tHi = clamp(vec2<i32>(pHi) >> vec2<u32>(mip), vec2<i32>(0), last);
        let farthest = max(
            max(textureLoad(hizTex, tLo, mip).r, textureLoad(hizTex, vec2<i32>(tHi.x, tLo.y), mip).r),
            max(textureLoad(hizTex, vec2<i32>(tLo.x, tHi.y), mip).r, textureLoad(hizTex, tHi, mip).r),
        );
        return lo.z > farthest;
    }

    // True when the cluster (or, with ALL, the instance) is not to be drawn by this look.
    fn hidden(center: vec3<f32>, radius: f32, instance: u32, cluster: u32) -> bool {
        if (settings.occlusion == 0u || !occluded(center, radius)) {
            return false;
        }
        if (settings.occlusion == 2u) {
            atomicAdd(&args[select(5u, 4u, cluster == ALL)], 1u);
            return true;
        }
        // Without room for the note it is drawn.
        let slot = atomicAdd(&late[0], 1u);
        if (slot >= settings.lateCapacity) {
            return false;
        }
        atomicStore(&late[2u + slot * 2u], instance);
        atomicStore(&late[3u + slot * 2u], cluster);
        return true;
    }
` : /*wgsl*/ `
    fn hidden(center: vec3<f32>, radius: f32, instance: u32, cluster: u32) -> bool {
        return false;
    }
`}
    // The most a matrix stretches a vector (Gershgorin's bound; see InstanceCull_cs).
    fn stretch(m: mat4x4<f32>) -> f32 {
        let c0 = m[0].xyz; let c1 = m[1].xyz; let c2 = m[2].xyz;
        let d01 = abs(dot(c0, c1)); let d02 = abs(dot(c0, c2)); let d12 = abs(dot(c1, c2));
        return sqrt(max(dot(c0, c0) + d01 + d02, max(dot(c1, c1) + d01 + d12, dot(c2, c2) + d02 + d12)));
    }

    fn emit(i: u32, cluster: Cluster) {
        let slot = atomicAdd(&args[0], 1u);
        if (slot < settings.capacity) {
            found[slot] = Draw(i, cluster.first, cluster.triangles, settings.model);
            atomicAdd(&args[1], cluster.triangles & 0xffffu);
            atomicOr(&pages[cluster.page], 2u);
            atomicAdd(&args[8u + 4u * settings.materials + (cluster.triangles >> 16u)], 1u);
        }
    }

    // What is to be drawn of a stretch of the clusters of one instance.
    fn look(i: u32, m: mat4x4<f32>, scale: f32, start: u32, end: u32) {
        let threshold = settings.lod.y;
        for (var c = start; c < end; c = c + 1u) {
            let cluster = clusters[c];
            let own = (m * vec4<f32>(cluster.own.xyz, 1.0)).xyz;
            let coarse = projected(own, cluster.own.w * scale, cluster.ownError * scale) > threshold;
            if (coarse && cluster.want == NONE) {
                continue;
            }
            if (cluster.parentError < 1e29) {
                let parent = (m * vec4<f32>(cluster.parent.xyz, 1.0)).xyz;
                if (projected(parent, cluster.parent.w * scale, cluster.parentError * scale) <= threshold) {
                    continue;
                }
            }
            let at = (m * vec4<f32>(cluster.cull.xyz, 1.0)).xyz;
            if (outside(at, cluster.cull.w * scale) || hidden(at, cluster.cull.w * scale, i, c)) {
                continue;
            }
            // Drawn for want of finer ones that have not arrived.
            if (coarse) {
                atomicAdd(&args[3], 1u);
                atomicOr(&pages[cluster.want], 1u);
            }
            emit(i, cluster);
        }
    }

    // What is to be drawn of one instance.
    fn visit(i: u32) {
        let instance = instances[i];
        if (instance.color.w < 0.0) {
            return;
        }
        let m = settings.objectMatrix * instance.matrix;
        let scale = stretch(m);
        let center = (m * vec4<f32>(settings.sphere.xyz, 1.0)).xyz;
        let radius = settings.sphere.w * scale;
        if (outside(center, radius) || hidden(center, radius, i, ALL)) {
            return;
        }

        // No sphere of a cluster is nearer than the sphere around them all: a replacement
        // error that is small enough at that distance is small enough for every cluster,
        // and the clusters from the first such on are not drawn.
        let threshold = settings.lod.y;
        var bound = threshold / max(settings.lod.x * scale, 1e-20);
        if (settings.lod.z <= 0.5) {
            let around = (m * vec4<f32>(settings.lodSphere.xyz, 1.0)).xyz;
            bound = bound * max(distance(around, settings.lodCamera.xyz) - settings.lodSphere.w * scale, settings.lodCamera.w);
        }
        bound = bound * 0.98;
        var lo = 0u;
        var hi = settings.clusters;
        while (lo < hi) {
            let mid = (lo + hi) / 2u;
            if (clusters[mid].parentError > bound) { lo = mid + 1u; } else { hi = mid; }
        }
        if (lo <= STRETCH) {
            look(i, m, scale, 0u, lo);
            return;
        }
        let stretches = (lo + STRETCH - 1u) / STRETCH;
        let base = atomicAdd(&args[6], stretches);
        for (var k = 0u; k < stretches; k = k + 1u) {
            let start = k * STRETCH;
            let end = min(lo, start + STRETCH);
            if (base + k < settings.workCapacity) {
                found[settings.capacity + base + k] = Draw(i, start, end, 0u);
            } else {
                // no room for the note: this thread looks itself
                look(i, m, scale, start, end);
            }
        }
    }

    @compute @workgroup_size(64)
    fn CsMain(@builtin(global_invocation_id) id: vec3<u32>) {
        if (id.x < settings.instances) {
            visit(id.x);
        }
    }

    // One thread for each stretch that was handed out.
    @compute @workgroup_size(64)
    fn CsWork(@builtin(global_invocation_id) id: vec3<u32>) {
        if (id.x >= min(atomicLoad(&args[6]), settings.workCapacity)) {
            return;
        }
        let note = found[settings.capacity + id.x];
        let m = settings.objectMatrix * instances[note.instance].matrix;
        look(note.instance, m, stretch(m), note.first, note.triangles);
    }
${occlusion ? /*wgsl*/ `
    // The second look: one thread for each note of the first.
    @compute @workgroup_size(64)
    fn CsLate(@builtin(global_invocation_id) id: vec3<u32>) {
        if (id.x >= min(atomicLoad(&late[0]), settings.lateCapacity)) {
            return;
        }
        let i = atomicLoad(&late[2u + id.x * 2u]);
        let c = atomicLoad(&late[3u + id.x * 2u]);
        if (c == ALL) {
            visit(i);
            return;
        }
        let m = settings.objectMatrix * instances[i].matrix;
        let cluster = clusters[c];
        if (!hidden((m * vec4<f32>(cluster.cull.xyz, 1.0)).xyz, cluster.cull.w * stretch(m), i, c)) {
            emit(i, cluster);
        }
    }
` : ''}
    // After the counts are complete: where the entries of each material go, and how many
    // instances its draw has.
    @compute @workgroup_size(1)
    fn CsFinish() {
        let n = settings.materials;
        var running = 0u;
        var kept = 0u;
        for (var m = 0u; m < n; m = m + 1u) {
            let count = atomicLoad(&args[8u + 4u * n + m]);
            var take = count;
            var base = running;
            if (settings.slots > 0u) {
                take = min(count, settings.slots);
                base = m * settings.slots;
            } else {
                atomicStore(&args[8u + 4u * m + 3u], settings.offset + base);
            }
            atomicStore(&args[8u + 4u * m + 1u], take);
            atomicStore(&args[8u + 5u * n + m], base);
            running = running + count;
            kept = kept + take;
        }
        atomicStore(&args[2], kept);
    }

    @compute @workgroup_size(64)
    fn CsSort(@builtin(global_invocation_id) id: vec3<u32>) {
        let i = id.x;
        if (i >= min(atomicLoad(&args[0]), settings.capacity)) {
            return;
        }
        let draw = found[i];
        let material = draw.triangles >> 16u;
        let at = atomicAdd(&args[8u + 5u * settings.materials + material], 1u);
        if (settings.slots > 0u && at >= (material + 1u) * settings.slots) {
            return;
        }
        draws[settings.offset + at] = draw;
    }
`;
}
