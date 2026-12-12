/**
 * Picks what a {@link ClusterRenderer} draws for one camera.
 *
 * One thread per instance: an instance outside the frustum is done at once; of the
 * others, every cluster is drawn whose own error is small enough on screen while the
 * error of the coarser clusters that would replace it is not, and that is itself inside
 * the frustum. What is found goes to `found`, in no order; `CsFinish` then gives each
 * material its stretch of the camera's region of `draws`, and `CsSort` moves every entry
 * into the stretch of its material. A material is drawn with one `drawIndirect`: as many
 * instances as it has entries.
 *
 * The clusters are ordered by the error of their replacement, largest first, so an
 * instance far away only reads the start of the table. Of a mesh that is still arriving
 * only the start is there: its finest clusters so far are drawn whatever their error.
 *
 * `args` holds, as 32-bit words: the clusters found (which may be more than the region
 * holds), the triangles found, the clusters drawn, five unused; then four draw arguments
 * for each material; then, for each material, its entries; then where its next entry goes.
 *
 * @internal
 */
export const ClusterCull_cs: string = /*wgsl*/ `
    struct Settings {
        // xyz = inward normal, w = offset
        frustumPlanes: array<vec4<f32>, 6>,
        // The renderer's world matrix; the instance matrices are relative to it.
        objectMatrix: mat4x4<f32>,
        // Where the error is measured from: xyz = position, w = near distance.
        lodCamera: vec4<f32>,
        // x = pixels a unit length covers at distance 1 (of an orthographic camera: anywhere),
        // y = the error allowed, in pixels, z = 1 for an orthographic camera,
        // w = the error below which a cluster is the finest there is so far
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
    };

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

    @compute @workgroup_size(64)
    fn CsMain(@builtin(global_invocation_id) id: vec3<u32>) {
        let i = id.x;
        if (i >= settings.instances) {
            return;
        }
        let instance = instances[i];
        if (instance.color.w < 0.0) {
            return;
        }
        let m = settings.objectMatrix * instance.matrix;
        // The most the matrix stretches a vector (Gershgorin's bound; see InstanceCull_cs).
        let c0 = m[0].xyz; let c1 = m[1].xyz; let c2 = m[2].xyz;
        let d01 = abs(dot(c0, c1)); let d02 = abs(dot(c0, c2)); let d12 = abs(dot(c1, c2));
        let scale = sqrt(max(dot(c0, c0) + d01 + d02, max(dot(c1, c1) + d01 + d12, dot(c2, c2) + d02 + d12)));
        let center = (m * vec4<f32>(settings.sphere.xyz, 1.0)).xyz;
        let radius = settings.sphere.w * scale;
        if (outside(center, radius)) {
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

        for (var c = 0u; c < lo; c = c + 1u) {
            let cluster = clusters[c];
            let own = (m * vec4<f32>(cluster.own.xyz, 1.0)).xyz;
            if (cluster.ownError >= settings.lod.w && projected(own, cluster.own.w * scale, cluster.ownError * scale) > threshold) {
                continue;
            }
            if (cluster.parentError < 1e29) {
                let parent = (m * vec4<f32>(cluster.parent.xyz, 1.0)).xyz;
                if (projected(parent, cluster.parent.w * scale, cluster.parentError * scale) <= threshold) {
                    continue;
                }
            }
            let at = (m * vec4<f32>(cluster.cull.xyz, 1.0)).xyz;
            if (outside(at, cluster.cull.w * scale)) {
                continue;
            }
            let slot = atomicAdd(&args[0], 1u);
            if (slot < settings.capacity) {
                found[slot] = Draw(i, cluster.first, cluster.triangles, settings.model);
                atomicAdd(&args[1], cluster.triangles & 0xffffu);
                atomicAdd(&args[8u + 4u * settings.materials + (cluster.triangles >> 16u)], 1u);
            }
        }
    }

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
