import { SHCommon_frag } from './../core/common/SHCommon_frag';
/**
 * @internal
 */
export let BxDF_frag: string = /*wgsl*/ `
  #include "Clearcoat_frag"
  #include "BRDF_frag"
  #include "MathShader"
  #include "FastMathShader"
  #include "BitUtil"
  #include "Common_frag"
  #include "GlobalUniform"
  #include "SHCommon_frag"

  #include "PhysicMaterialUniform_frag"
  #include "NormalMap_frag"
  #include "LightingFunction_frag"
  #include "Irradiance_frag"
  #include "ColorUtil_frag"
  #include "BxdfDebug_frag"
  #include "Sheen_frag"
  #include "Iridescence_frag"
  #include "Anisotropy_frag"
  #include "ReflectionCG"
 
  //ORI_ShadingInput
  #if USE_SPECULARMAP
    @group(1) @binding(auto)
    var specularMap: texture_2d<f32>;
  #endif
  #if USE_SPECULARCOLORMAP
    @group(1) @binding(auto)
    var specularColorMap: texture_2d<f32>;
  #endif
  #if USE_LIGHTMAP
    @group(1) @binding(auto)
    var lightMap: texture_2d<f32>;
  #endif

  fn initFragData() {
      // fragData.Albedo = vec4f(gammaToLiner(ORI_ShadingInput.BaseColor.rgb),ORI_ShadingInput.BaseColor.w) ;
      fragData.Albedo = vec4f((ORI_ShadingInput.BaseColor.rgb),ORI_ShadingInput.BaseColor.w) ;
      fragData.Ao = clamp( pow(ORI_ShadingInput.AmbientOcclusion,materialUniform.ao) , 0.0 , 1.0 ) ; 
      fragData.Roughness = clamp((ORI_ShadingInput.Roughness),0.0001,1.0) * 1.85 ; 
      fragData.Metallic = ORI_ShadingInput.Metallic ; 
      fragData.Emissive = gammaToLiner(ORI_ShadingInput.EmissiveColor.rgb) * materialUniform.emissiveIntensity ; 
      fragData.N = ORI_ShadingInput.Normal;
      let viewDir = normalize(globalUniform.CameraPos.xyz - ORI_VertexVarying.vWorldPos.xyz) ;
      fragData.V = viewDir ;

      #if USE_TANGENT
        fragData.T = ORI_VertexVarying.TANGENT.xyz * ORI_VertexVarying.TANGENT.w ;
      #endif
 
      let R = 2.0 * dot( fragData.V , fragData.N ) * fragData.N - fragData.V ;
      fragData.R = R ;//reflect( fragData.V , fragData.N ) ;

      fragData.NoV = saturate(dot(fragData.N, fragData.V)) ;

      // F0 derived from IOR via the Schlick approximation:
      //   F0 = ((ior - 1) / (ior + 1))^2
      // The standard KHR_materials_ior derivation. At the canonical
      // ior=1.5 this collapses to 0.04 (the legacy hard-coded value),
      // so existing demos that don't touch ior get unchanged visuals.
      // Pulling ior down (water = 1.33, F0 ≈ 0.02) softens the rim
      // Fresnel; pushing it up (sapphire / diamond, ior 1.77 / 2.42,
      // F0 ≈ 0.077 / 0.17) lights it up. This is also why IOR has
      // visible effect on a transmissive surface even at thickness=0
      // — F0 governs the lit-signal Fresnel split between
      // specular reflection and transmitted refraction.
      // specularColor (KHR_materials_specular) modulates the result
      // for non-physical hue tints (default white = no tint).
      let iorF0 = pow((materialUniform.ior - 1.0) / max(materialUniform.ior + 1.0, 1e-4), 2.0);
      var specularTint = materialUniform.specularColor.rgb;
      #if USE_SPECULARCOLORMAP
        // KHR_materials_specular specularColorTexture: rgb multiplies the F0 tint.
        specularTint = specularTint * textureSample(specularColorMap, baseMapSampler, ORI_VertexVarying.fragUV0.xy).rgb;
      #endif
      #if USE_SPECULARMAP
        // specularTexture: alpha multiplies the specular strength (specularColor.a), which
        // scales the IBL specular lobe in indirectionSpec_Function.
        specularWeightTex = textureSample(specularMap, baseMapSampler, ORI_VertexVarying.fragUV0.xy).a;
      #endif
      #if USE_KHR_SPECULAR
        // KHR_materials_specular as the extension defines it: the weight (specularFactor
        // times specularTexture alpha) scales the dielectric reflectance at every angle,
        // F0 and F90, under every light; metals keep theirs.
        let specularWeight = clamp(materialUniform.specularColor.a * specularWeightTex, 0.0, 1.0);
        let dielectricF0 = min(vec3<f32>(iorF0) * specularTint, vec3<f32>(1.0)) * specularWeight;
        specularF90 = mix(specularWeight, 1.0, fragData.Metallic);
      #else
        let dielectricF0 = vec3<f32>(iorF0) * specularTint;
      #endif
      fragData.F0 = mix(dielectricF0, fragData.Albedo.rgb, fragData.Metallic);
      #if USE_IRIDESCENCE
        fragData.F0 = applyIridescenceF0(fragData.F0, fragData.NoV);
      #endif
      // fragData.F0 = gammaToLiner(fragData.F0);
      
      fragData.F = computeFresnelSchlick(fragData.NoV, fragData.F0);
      fragData.KD = vec3<f32>(fragData.F) ;
      fragData.KS = vec3<f32>(0.0) ;

      fragData.Indirect = 0.0 ;
      fragData.Reflectance = 1.0 ;

      fragData.ClearcoatRoughness = materialUniform.clearcoatRoughnessFactor ;
      fragData.ClearcoatIor = materialUniform.clearcoatIor ;
      fragData.ClearcoatFactor = materialUniform.clearcoatFactor;
        
      #if USE_CLEARCOAT_ROUGHNESS
        fragData.ClearcoatRoughness *= getClearcoatRoughness() ;
        fragData.ClearcoatFactor *= getClearcoatWeight() ;
      #endif
  }

  fn BxDFShading(){
      initFragData();
      #if USE_ANISOTROPY
        initAnisotropy();
      #endif

      let sunLight = lightBuffer[0] ;

      var irradiance = vec3<f32>(0.0) ;
      #if USEGI
          irradiance += getIrradiance().rgb ;
      #else
          let MAX_REFLECTION_LOD  = f32(textureNumLevels(envMap)) ;
          #if USE_CASTREFLECTION
              irradiance += globalUniform.hdrExposure * (globalUniform.skyExposure * textureSampleLevel(envMap, envMapSampler, fragData.N.xyz, 0.8 * (MAX_REFLECTION_LOD) ).rgb);
          #else
              useSphereReflection();
              irradiance = getReflectionsEnv(fragData.N,ORI_VertexVarying.vWorldPos.xyz,1.0) ;
          #endif
       #endif
      #if USE_LIGHTMAP
          // Baked light arriving at the surface, on the second UV set. It joins the diffuse
          // ambient term: the surface's albedo and occlusion still apply.
          // A mesh without a second set is mapped with its first.
          #if USE_SECONDUV
              irradiance += textureSample(lightMap, baseMapSampler, ORI_VertexVarying.fragUV1.xy).rgb * f32(LIGHTMAP_INTENSITY);
          #else
              irradiance += textureSample(lightMap, baseMapSampler, ORI_VertexVarying.fragUV0.xy).rgb * f32(LIGHTMAP_INTENSITY);
          #endif
      #endif
      fragData.Irradiance = irradiance.rgb ;

      //***********lighting-PBR part********* 
      var F = FresnelSchlickRoughness(fragData.NoV, fragData.Albedo.rgb , fragData.Roughness);
      var kS = F;
      var kD = vec3(1.0) - kS;
      kD = kD * (1.0 - fragData.Metallic);
      //***********lighting-PBR part********* 
      
      //***********indirect-specular part********* 
      var surReduction = 1.0/(fragData.Roughness * fragData.Roughness + 1.0);
      var grazingTerm = saturate(1.0 - fragData.Roughness + kD);
      var surfaceReduction = 1.0 / (pow(fragData.Roughness,2.0) + 1.0);
      var fresnelLerp = FresnelLerp(fragData.NoV,fragData.F0.rgb,vec3<f32>(grazingTerm)) ;  
      var iblSpecularResult = fresnelLerp * surReduction ;
      //***********indirect-specular part********* 

      //***********lighting-PBR part********* 
      var diffuseColor = mix(fragData.Albedo.rgb,vec3f(0.04),fragData.Metallic);
      var specColor = vec3<f32>(0.0) ;
      let lightIndex = getCluster();
      let start = max(lightIndex.start, 0.0);
      let count = max(lightIndex.count, 0.0);
      let end = max(start + count , 0.0);
      for(var i:i32 = i32(start) ; i < i32(end); i += 1 )
      {
          let light = getLight(i32(i));
          switch (light.lightType) {
            case PointLightType: {
              specColor += pointLighting(ORI_VertexVarying.vWorldPos.xyz, light ,iblSpecularResult) ;
              break;
            }
            case DirectLightType: {
              specColor += directLighting(light,iblSpecularResult);
              // specColor = iblSpecularResult;
              break;
            }
            case SpotLightType: {
              specColor += spotLighting( ORI_VertexVarying.vWorldPos.xyz, light ,iblSpecularResult) ;
              break;
            }
            case RectLightType: {
              specColor += rectLighting( ORI_VertexVarying.vWorldPos.xyz, light ) ;
              break;
            }
            default: {
              break;
            }
          }
      }

      //***********indirect-ambient part********* 
      // var kdLast = (1.0 - 0.04) * (1.0 - fragData.Metallic);    
      var iblDiffuseResult : vec3f ;

      let MAX_LOD  = i32(textureNumLevels(envMap)) ;
      let mip = roughnessToMipmapLevel(fragData.Roughness,MAX_LOD) * f32(MAX_LOD) * 0.5;
    
      var indirectionDiffuse = indirectionDiffuse_Function(fragData.NoV,fragData.N,fragData.Metallic,fragData.Albedo.rgb,fragData.Roughness,fragData.Ao,fragData.F0);
      iblDiffuseResult += indirectionDiffuse / 3.14;

      var specReflectDir = fragData.R;
      #if USE_ANISOTROPY
        specReflectDir = anisotropyReflection(fragData.Roughness);
      #endif
      var indirectionSpec    = indirectionSpec_Function(specReflectDir,fragData.Roughness,fragData.NoV,fragData.Ao,gammaToLiner(fragData.F0));
      #if USE_CASTREFLECTION
        indirectionSpec *= globalUniform.hdrExposure ;
      #endif

      // Export the IBL specular term so material-level shaders can
      // pull a *clean* highlight signal — used by PBRLitShader's
      // transmission cutout path to preserve real highlights on top
      // of refraction without doubling diffuse contribution.
      fragData.Specular = indirectionSpec;

      var color = vec3f(iblDiffuseResult + indirectionSpec + specColor)  ;
      // var color = vec3f(indirectionDiffuse )  ;

      #if USE_SHEEN
        color = applySheen(color, start, end);
      #endif

      var clearCoatColor = vec3<f32>(0.0);
      #if USE_CLEARCOAT
        let clearCoatBaseColor = vec3<f32>(1.0) * materialUniform.baseColor.rgb ;
        let clearNormal = fragData.N ;
        let clearcoatRoughness = fragData.ClearcoatRoughness ;
           
        for(var i:i32 = i32(start) ; i < i32(end); i += 1 )
        {
            let light = getLight(i32(i));
            switch (light.lightType) {
              case PointLightType: {
                var lightColor = light.lightColor.rgb  ;
                var att = pointAtt(ORI_VertexVarying.vWorldPos.xyz, light);
                clearCoatColor += ClearCoat_BRDF( color , materialUniform.clearcoatColor.rgb , fragData.ClearcoatIor , clearNormal ,  light.direction , fragData.V , clearcoatRoughness , lightColor,  att );
                break;
              }
              case DirectLightType: {
                var lightColor = getHDRColor( light.lightColor.rgb , light.linear )  ;
                var att = max(0.0,light.intensity);
                clearCoatColor += ClearCoat_BRDF( color , materialUniform.clearcoatColor.rgb , fragData.ClearcoatIor , clearNormal ,  light.direction , fragData.V , clearcoatRoughness , lightColor,  att );
                break;
              }
              case SpotLightType: {
                // var lightColor = light.lightColor.rgb  ;
                // var att = pointAtt(ORI_VertexVarying.vWorldPos.xyz, light);
                // clearCoatColor += ClearCoat_BRDF( color , materialUniform.clearcoatColor.rgb , 1.5 , clearNormal ,  light.direction , fragData.V , clearcoatRoughness , lightColor,  att );
                break;
              }
              default: {
                break;
              }
            }
        }
       
        color = clearCoatColor ;
      #endif
      
        // Output linear HDR — the swapchain runs sRGB-srgb format
        // so the GPU does the linear-to-sRGB encode on present.
        // Doing both would double-encode (washed out). TonemapPost
        // is the LDR clamp/curve before this.
        var retColor = color.rgb;
        retColor += fragData.Emissive.xyz ;

        // Engine-wide premultiplied-alpha convention: COLOR pass output is
        // (rgb*alpha, alpha). BlendMode.NORMAL/ALPHA pair with srcFactor=one
        // so the final blend is rgb*alpha + dst*(1-alpha). ADD pairs with
        // (one, one) and transparent pixels zero out at source. OIT_DEPTH_PEEL
        // sub-passes premultiply downstream in Common_frag, so emit
        // straight-alpha there to avoid alpha^2.
        var viewColorPremul = vec4<f32>( retColor.rgb * fragData.Albedo.w, fragData.Albedo.a) ;

        var vNormal = ORI_VertexVarying.vWorldNormal.rgb ;

        let gBuffer = packNHMDGBuffer(
          getGBufferDepth(),
          fragData.Albedo.rgb,
          viewColorPremul.rgb,
          vec3f(fragData.Roughness,fragData.Metallic,fragData.Ao),
          vNormal,
          fragData.Albedo.a
        ) ;

        #if USE_OIT_DEPTH_PEEL
          ORI_FragmentOutput.color = viewColorPremul;
        #else
          #if USE_CASTREFLECTION
            ORI_FragmentOutput.gBuffer = gBuffer;
          #else
            ORI_FragmentOutput.gBuffer = gBuffer;
            ORI_FragmentOutput.color = viewColorPremul;
          #endif
        #endif
  }

  `

