/**
 * @internal
 */
export let QuadGlsl_vs = /* wgsl */ `
    #include "WorldMatrixUniform"
    #include "GlobalUniform"

    struct VertexOutput {
        @location(auto) fragUV: vec2<f32>,
        @builtin(position) member: vec4<f32>
    };

    @vertex
    fn main(@builtin(instance_index) index : u32, @location(auto) position: vec3<f32>, @location(auto) TEXCOORD_1: vec2<f32>) -> VertexOutput {
        let id = u32(index);
        let worldMatrix = models.matrix[id];

        let screenPos = vec2(((TEXCOORD_1 * 2.0) - vec2<f32>(1.0))) * 0.5 ; 
        return VertexOutput(TEXCOORD_1, vec4<f32>(screenPos, 0.0, 1.0));
    }
`;

/**
 * Default fragment shader of `QuadShader` / `ViewQuad`: the base map, as it is.
 *
 * It used to be a GLSL source written against a bind group layout the engine
 * no longer has (and with a `discard` the converter could not parse), so a
 * quad shader created without shader names failed on first use. The name is
 * kept; the shader is WGSL now.
 * @internal
 */
export let QuadGlsl_fs = /* wgsl */`
    struct FragmentOutput {
        @location(auto) o_Target: vec4<f32>
    };

    @group(1) @binding(0)
    var baseMapSampler: sampler;
    @group(1) @binding(1)
    var baseMap: texture_2d<f32>;

    @fragment
    fn main(@location(auto) fragUV: vec2<f32>) -> FragmentOutput {
        var uv = fragUV;
        uv.y = 1.0 - uv.y;
        return FragmentOutput(textureSample(baseMap, baseMapSampler, uv));
    }
`;
