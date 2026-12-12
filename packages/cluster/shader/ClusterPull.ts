/**
 * The vertex of a {@link ClusterRenderer}, for the engine's vertex stage (`USE_VERTEX_PULL`).
 *
 * A cluster is drawn as one instance of as many vertices as the largest cluster has;
 * the instance index says which entry of the draws that is, the vertex index which
 * corner. Corners past the cluster's last triangle all become its first corner: triangles
 * without area.
 *
 * @param group bind group the pass has free for the four buffers
 * @param base where the entries of the pass's material start in the draws, on a device
 * whose draws cannot start at an instance of their own; 0 elsewhere
 * @internal
 */
export function ClusterPull(group: number, base: number = 0): string {
    return /*wgsl*/ `
    struct ORI_ClusterDraw {
        instance: u32,
        first: u32,
        triangles: u32,
        model: u32,
    };
    struct ORI_ClusterVertices { data: array<f32> };
    struct ORI_ClusterIndices { data: array<u32> };
    struct ORI_ClusterInstance {
        matrix: mat4x4<f32>,
        color: vec4<f32>,
    };
    struct ORI_ClusterInstances { data: array<ORI_ClusterInstance> };
    struct ORI_ClusterDraws { data: array<ORI_ClusterDraw> };
    @group(${group}) @binding(auto)
    var<storage, read> clusterVertices: ORI_ClusterVertices;
    @group(${group}) @binding(auto)
    var<storage, read> clusterIndices: ORI_ClusterIndices;
    @group(${group}) @binding(auto)
    var<storage, read> clusterInstances: ORI_ClusterInstances;
    @group(${group}) @binding(auto)
    var<storage, read> clusterDraws: ORI_ClusterDraws;

    fn ORI_PullVertex(instance: u32, vertexIndex: u32) -> VertexAttributes {
        let draw = clusterDraws.data[instance + ${base}u];
        var corner = vertexIndex;
        if (vertexIndex >= (draw.triangles & 0xffffu) * 3u) {
            corner = 0u;
        }
        let o = clusterIndices.data[draw.first + corner] * 8u;
        let m = clusterInstances.data[draw.instance].matrix;
        var v: VertexAttributes;
        // The renderer's model matrix; the instance's own is applied here.
        v.index = draw.model;
        v.position = (m * vec4<f32>(clusterVertices.data[o], clusterVertices.data[o + 1u], clusterVertices.data[o + 2u], 1.0)).xyz;
        let n = vec3<f32>(clusterVertices.data[o + 3u], clusterVertices.data[o + 4u], clusterVertices.data[o + 5u]);
        v.normal = normalize(mat3x3<f32>(m[0].xyz, m[1].xyz, m[2].xyz) * n);
        v.uv = vec2<f32>(clusterVertices.data[o + 6u], clusterVertices.data[o + 7u]);
        v.TEXCOORD_1 = v.uv;
        v.color = clusterInstances.data[draw.instance].color;
        v.TANGENT = vec4<f32>(1.0, 0.0, 0.0, 1.0);
        return v;
    }
`;
}
