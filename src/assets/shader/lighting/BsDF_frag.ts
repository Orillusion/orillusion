/**
 * @internal
 */
export let BsDF_frag: string = /*wgsl*/ `
  #include "Clearcoat_frag"
  #include "BRDF_frag"
  #include "MathShader"
  #include "FastMathShader"
  #include "Common_frag"
  #include "GlobalUniform"

  #include "PhysicMaterialUniform_frag"
  #include "NormalMap_frag"
  #include "LightingFunction_frag"
  #include "Irradiance_frag"
  #include "ColorUtil_frag"
  #include "BxdfDebug_frag"
  #include "ReflectionCG"


 
  //ORI_ShadingInput
  fn initFragData() {
      fragData.Albedo = ORI_ShadingInput.BaseColor ;
      fragData.Ao = clamp( pow(ORI_ShadingInput.AmbientOcclusion,materialUniform.ao) , 0.0 , 1.0 ) ; 
      fragData.Roughness = clamp((ORI_ShadingInput.Roughness),0.003,1.0) ; 
      fragData.Metallic = ORI_ShadingInput.Metallic ; 
      fragData.Emissive = ORI_ShadingInput.EmissiveColor.rgb ; 
      fragData.N = ORI_ShadingInput.Normal;
      let viewDir = normalize(globalUniform.CameraPos.xyz - ORI_VertexVarying.vWorldPos.xyz) ;
      fragData.V = viewDir ;
      #if USE_TANGENT
        fragData.T = ORI_VertexVarying.TANGENT.xyz ;
      #endif
 
      let R = 2.0 * dot( fragData.V , fragData.N ) * fragData.N - fragData.V ;
      fragData.R = R ;//reflect( fragData.V , fragData.N ) ;

      fragData.NoV = saturate(dot(fragData.N, fragData.V)) ;

      // F0 follows the KHR_materials_specular convention:
      // for dielectrics, F0 starts at the canonical 0.04 (Schlick approx
      // for ior=1.5 glass) and is *modulated* by specularColor — i.e.
      // specularColor (1,1,1) keeps F0 at 0.04, tinting it shifts the
      // hue of grazing-angle reflection without inflating the overall
      // reflectance. Treating specularColor as F0 directly (the old
      // path) coupled the slider to the entire BRDF balance, so a
      // red picker turned the whole material red instead of just
      // tinting highlights.
      let dielectricF0 = vec3<f32>(0.04) * materialUniform.specularColor.rgb;
      fragData.F0 = mix(dielectricF0, fragData.Albedo.rgb, fragData.Metallic);
      
      fragData.F = computeFresnelSchlick(fragData.NoV, fragData.F0);
      fragData.KD = vec3<f32>(fragData.F) ;
      fragData.KS = vec3<f32>(0.0) ;

      fragData.Indirect = 0.0 ;
      fragData.Reflectance = 1.0 ;

      fragData.ClearcoatRoughness = materialUniform.clearcoatRoughnessFactor ;
      #if USE_CLEARCOAT_ROUGHNESS
        fragData.ClearcoatRoughness = getClearcoatRoughness() * materialUniform.clearcoatRoughnessFactor;
      #endif
  }

  fn BsDFShading(){
      initFragData();

      var irradiance = vec3<f32>(0.0) ;
      #if USEGI
          irradiance += getIrradiance().rgb ;
      #else
          let MAX_REFLECTION_LOD  = f32(textureNumLevels(prefilterMap)) ;
          irradiance += (globalUniform.skyExposure * textureSampleLevel(prefilterMap, prefilterMapSampler, fragData.N.xyz, 0.8 * (MAX_REFLECTION_LOD) ).rgb);
      #endif
      // Irradiance is sampled linear; keep linear (no in-shader gamma)
      // so the SSS sum stays in linear HDR for the linear-to-sRGB
      // encode the swapchain handles on present.
      irradiance = ORI_ShadingInput.SSS + irradiance.rgb;
      fragData.Irradiance = irradiance.rgb ;

   

      // The specular weight the punctual lights are given, as in BxDF_frag.
      var lightKD = (vec3(1.0) - FresnelSchlickRoughness(fragData.NoV, fragData.Albedo.rgb , fragData.Roughness)) * (1.0 - fragData.Metallic);
      var lightSpecular = FresnelLerp(fragData.NoV,fragData.F0.rgb,vec3<f32>(saturate(1.0 - fragData.Roughness + lightKD))) / (fragData.Roughness * fragData.Roughness + 1.0);

      //***********lighting-PBR part********* 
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
              specColor += pointLighting( ORI_VertexVarying.vWorldPos.xyz, light, lightSpecular ) ;
            }
            case DirectLightType: {
              specColor += directDulLighting( fragData.Albedo.rgb, fragData.N, fragData.V, fragData.Roughness, fragData.Metallic, light, light.shadowBias[0]);
            }
            case SpotLightType: {
              specColor += spotLighting( ORI_VertexVarying.vWorldPos.xyz, light, lightSpecular ) ;
            }
            default: {
            }
          }
      }


      fragData.LightChannel = specColor ;

      let sunLight = lightBuffer[0] ;
      //***********lighting-PBR part********* 
      var F = FresnelSchlickRoughness(fragData.NoV, fragData.F0, fragData.Roughness);
      var kS = F;
      var kD = vec3(1.0) - kS;
      kD = kD * (1.0 - fragData.Metallic);
      let envIBL =  materialUniform.envIntensity * approximateSpecularIBL( F , fragData.Roughness , fragData.R , fragData.NoV ) ;
      fragData.EnvColor = envIBL ;
      //***********indirect-specular part********* 
      
      var surfaceReduction = 1.0/(fragData.Roughness*fragData.Roughness+1.0);   
      var oneMinusReflectivity = oneMinusReflectivity(fragData.Metallic , materialUniform.materialF0.r );
      var grazingTerm = clamp((1.0 - fragData.Roughness ) + (1.0 - oneMinusReflectivity),0.0,1.0);
      var t = pow5(fragData.NoV);
      var fresnelLerp = FresnelLerp(fragData.NoV,fragData.F0.rgb,vec3<f32>(grazingTerm)) ;   
      var iblSpecularResult = surfaceReduction * fragData.EnvColor * fresnelLerp + envIBL;
      iblSpecularResult *= max(sunLight.quadratic,0.05) ;
      //***********indirect-specular part********* 
      
      //***********indirect-ambient part********* 
      var kdLast = (1.0 - fragData.F0.r) * (1.0 - fragData.Metallic);    
      //  Dim the edges, there should be more specular reflection at the edges
      var iblDiffuseResult = irradiance * 2.0 * kdLast * fragData.Albedo.rgb * (vec3(1.0) - kS) ;
      //irradiance
      //***********indirect-ambient part********* 
      var indirectResult = (iblSpecularResult + iblDiffuseResult) * fragData.Ao * max(sunLight.quadratic,0.05);
      // debugOut = vec4f(iblDiffuseResult,1.0);

      var color = specColor + indirectResult ;
      color += fragData.Emissive.xyz ;

      var clearCoatColor = vec3<f32>(0.0);
      #if USE_CLEARCOAT
        let clearCoatBaseColor = vec3<f32>(1.0) * materialUniform.baseColor.rgb ;
        let clearNormal = fragData.N ;
        let clearcoatRoughness = fragData.ClearcoatRoughness ;
        let att = sunLight.intensity ;
        let clearCoatLayer = ClearCoat_BRDF( color , materialUniform.clearcoatColor.rgb , materialUniform.ior , clearNormal , -sunLight.direction ,-fragData.V , materialUniform.clearcoatWeight , clearcoatRoughness , att );
        color = vec3<f32>(clearCoatLayer.rgb/fragData.Albedo.a) ; 
      #endif
      
      // Linear HDR out; swapchain does the linear-to-sRGB encode.
      let viewColorPremul = vec4<f32>( color.rgb * fragData.Albedo.a , fragData.Albedo.a) ;

      #if USE_OIT_DEPTH_PEEL
        ORI_FragmentOutput.color = viewColorPremul;
      #else
        let gBuffer = packNHMDGBuffer(
          getGBufferDepth(),
          fragData.Albedo.rgb,
          viewColorPremul.rgb,
          vec3f(fragData.Roughness,fragData.Metallic,fragData.Ao),
          ORI_VertexVarying.vWorldNormal.rgb,
          fragData.Albedo.a
        ) ;
        #if USE_CASTREFLECTION
          ORI_FragmentOutput.gBuffer = gBuffer;
        #else
          ORI_FragmentOutput.gBuffer = gBuffer;
          ORI_FragmentOutput.color = viewColorPremul;
        #endif
      #endif
  }

  `

