# Custom shading with shader slots

`LitMaterial` and `UnLitMaterial` have three places where a material can add its own WGSL. The material keeps everything else: lighting, shadows, fog, transparency, the depth prepass.

```ts
const material = new LitMaterial();
material.setShaderSlots({
    vertex: `vertexPosition.x += sin(globalUniform.time * 0.002 + vertexPosition.y * 2.0) * 0.1;`,
    surface: `
        let stripe = step(0.5, fract(ORI_VertexVarying.vWorldPos.y * materialUniform.slotParam0.x));
        ORI_ShadingInput.BaseColor = vec4f(mix(ORI_ShadingInput.BaseColor.rgb, materialUniform.slotParam1.rgb, stripe), ORI_ShadingInput.BaseColor.a);`,
});
material.setSlotParam(0, new Vector4(4, 0, 0, 0));       // stripes per unit
material.setSlotParam(1, new Vector4(1, 0.2, 0.1, 0));   // stripe colour
```

## The slots

| Slot | Runs | May change | May read |
| --- | --- | --- | --- |
| `vertex` | in the vertex stage of every pass that draws the mesh: colour, depth prepass, shadow maps, motion vectors | `vertexPosition` (`vec3<f32>`, object space) | `vertex` (the attributes), `globalUniform` |
| `surface` | in the fragment stage, after the material's textures and factors are read and before lighting | `ORI_ShadingInput` (`BaseColor`, `Normal`, `Roughness`, `Metallic`, `EmissiveColor`, ...) | `ORI_VertexVarying` (`fragUV0`, `vWorldPos`, `vWorldNormal`), `materialUniform`, `globalUniform` |
| `color` | in the fragment stage, after lighting | `ORI_FragmentOutput.color` (premultiplied alpha) | the same |

`vertexDeclarations` and `declarations` take functions and constants for the vertex slot and for the two fragment slots.

## Parameters

Four `vec4` values reach the fragment slots as `materialUniform.slotParam0` .. `slotParam3`. `setSlotParam` is a uniform upload; use it for anything that changes while the application runs. Changing the slot code itself builds new pipelines.

The vertex slot runs in passes that bind neither the material's uniforms nor its textures, which is what keeps a displaced mesh in step with its own depth prepass and shadow. It therefore has `globalUniform` only (`time` in milliseconds, `frame`, the camera). Constants go into the code.

## Limits

* The vertex normal is not changed by the vertex slot; large displacements are lit with the undisplaced normal.
* Culling uses the object's bounds. Grow the bounds if the slot moves vertices outside them.
* Materials with their own shaders (`HairMaterial`, water, sky) do not have slots.
