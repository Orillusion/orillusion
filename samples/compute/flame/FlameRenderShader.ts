export let FlameRenderShader = /* wgsl */ `
    #include "Common_vert"
    #include "Common_frag"
    #include "UnLit_frag"
    #include "UnLitMaterialUniform_frag"
    #include "MathShader"

    struct Particle_global {
        instance_index : f32,
        particles_Radius : f32,
        time : f32,
        timeDelta : f32,
    };

    @group(1) @binding(0)
    var baseMapSampler: sampler;

    @group(1) @binding(1)
    var baseMap: texture_2d<f32>;

    @group(3) @binding(0)
    var<storage, read> particlePosition : array<vec4<f32>>;

    @group(3) @binding(1)
    var<storage, read> particleGlobalData: Particle_global;

    fn calcBillboard( pos : vec3<f32>, worldMatrix:mat4x4<f32> ) -> mat4x4<f32>{
        var dir:vec3<f32> = normalize(globalUniform.cameraWorldMatrix[3].xyz - pos.xyz) ;
        let mat3 = mat3x3<f32>(
           worldMatrix[0].xyz,
           worldMatrix[1].xyz,
           worldMatrix[2].xyz
        );
        var v3Look:vec3<f32> = normalize( dir * mat3 )  ;
        var v3Right:vec3<f32> = normalize( cross( vec3<f32>( 0.0 , 1.0 , 0.0 ) * mat3 , v3Look ));
        var v3Up:vec3<f32> = cross( v3Look , v3Right );
        var matLookAt : mat4x4<f32> = mat4x4<f32>(
           vec4<f32>( v3Right.xyz , 0.0 ),
           vec4<f32>( v3Up.xyz , 0.0 ),
           vec4<f32>( v3Look.xyz , 0.0 ),
           vec4<f32>( 0.0,0.0,0.0 , 1.0 )
        );
        return matLookAt ;
    }

    fn vert(vertex:VertexAttributes) -> VertexOutput {
        var particlePos = particlePosition[vertex.index];
        var worldMatrix = models.matrix[u32(particleGlobalData.instance_index)];

        var wPosition = vertex.position.xyz;

        // wPosition *= particleGlobalData.particles_Radius;

        // life left: 1 when the particle leaves the body, 0 when it dies (0.7 s later)
        let life = clamp(particlePos.w / 0.7, 0.0, 1.0);
        // flames narrow as they rise: a particle shrinks as it ages
        wPosition *= 0.35 + 0.65 * life;

        var v_mat4:mat4x4<f32> = calcBillboard(particlePos.xyz, worldMatrix);
        wPosition = ( v_mat4 * vec4(wPosition,1.0) ).xyz;

        wPosition.x += particlePos.x;
        wPosition.y += particlePos.y;
        wPosition.z += particlePos.z;

        ORI_VertexOut.varying_UV0 = vertex.uv;
    
        var worldPos = (worldMatrix * vec4<f32>(wPosition.xyz, 1.0));
        var viewPosition = ((globalUniform.viewMat) * worldPos);

        ORI_VertexOut.varying_WPos = worldPos;
        ORI_VertexOut.varying_WPos.w = f32(particleGlobalData.instance_index);

        var clipPosition = globalUniform.projMat * viewPosition ;

        //ORI_VertexOut.varying_ViewPos = clipPosition.xyz;

        ORI_VertexOut.member = clipPosition;
            
        //ORI_VertexOut.fragCoord = normalize(vertex.position.xy) + vec2<f32>(0.5, 0.5);
        // white-yellow at the body, orange, then dark red, fading out at the top
        let hot = vec3<f32>(1.0, 0.88, 0.55);
        let orange = vec3<f32>(1.0, 0.45, 0.08);
        let ember = vec3<f32>(0.55, 0.06, 0.01);
        var fire = mix(orange, hot, smoothstep(0.75, 1.0, life));
        fire = mix(ember, fire, smoothstep(0.0, 0.6, life));
        let strength = smoothstep(0.0, 0.35, life) * 0.45;
        ORI_VertexOut.varying_Color = vec4<f32>(fire * strength, 1.0);
        return ORI_VertexOut;
    }

    fn frag() {
        // a soft round spot rather than a square: added on top of what is behind
        let d = length(ORI_VertexVarying.fragUV0.xy - vec2<f32>(0.5)) * 2.0;
        let spot = pow(clamp(1.0 - d, 0.0, 1.0), 1.5);
        let color = ORI_VertexVarying.vColor.rgb * spot;
        ORI_ShadingInput.BaseColor = vec4<f32>(color, spot);
        UnLit();
    }`