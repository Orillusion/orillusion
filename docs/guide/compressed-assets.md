# Compressed assets

## KTX2 textures

```ts
const texture = await engine.res.loadKTX2Texture('textures/albedo.ktx2');
material.baseMap = texture;
```

* Basis Universal payloads (ETC1S, UASTC) are transcoded to ASTC, BC7 or ETC2, whichever the device has, and to RGBA8 otherwise. The texture stays compressed in GPU memory.
* Files that store a GPU format directly are uploaded as they are.
* 2D textures, cube maps, 2D arrays and cube arrays are supported. glTF files using `KHR_texture_basisu` load without setup.

The transcoder is fetched from a public CDN by default. To serve it yourself, host the two files of `packages/basis` and set `BasisTranscoder.transcoderPath = '/libs/basis/'`.

Files that store a GPU format with Zstandard supercompression need a decoder where the browser has none (`DecompressionStream('zstd')`): set `KTX2Loader.zstdDecoder`. Basis payloads do not need it.

## glTF

`EXT_meshopt_compression` (smaller geometry, fast to decode) and `EXT_mesh_gpu_instancing` (one draw for many copies of a mesh) load without setup. The meshopt decoder is fetched from a public CDN by default; to serve it yourself, set `EXT_meshopt_compression.decoderPath = '/libs/meshopt_decoder.js'`.

Tools that write such files: `gltf-transform` (`meshopt`, `instance`, `etc1s`, `uastc`) and `gltfpack`.
