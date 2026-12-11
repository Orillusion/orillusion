# Baked lighting

`LitMaterial.lightMap` takes a texture of the light arriving at the surface, baked in another tool.

```ts
material.lightMap = await engine.res.loadTexture('bake/room_lightmap.png');
material.lightMapIntensity = 1;
```

* It is mapped with the mesh's second UV set (`TEXCOORD_1`), the non-overlapping unwrap bakers produce.
* Values are linear RGB. An 8-bit texture loaded as colour is decoded from sRGB by the loader; for baked HDR use an HDR or KTX2 float texture.
* It is added to the ambient diffuse light: it shows through the base colour and ambient occlusion, next to whatever realtime lights and environment the scene has. Switch off the realtime lights that were baked, or they count twice. A metal has no diffuse side: with the default `metallic` of 1 the light map does not show, so set `metallic` for the surface (0 for most baked scenery).
* `lightMapIntensity` is compiled into the shader. Set it once.
