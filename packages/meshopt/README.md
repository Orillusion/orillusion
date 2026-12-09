# meshopt

Files from [meshoptimizer](https://github.com/zeux/meshoptimizer) 0.22 (npm `meshoptimizer@0.22.0`, MIT License, © Arseny Kapoulkine), unmodified.

| File | Used by |
| --- | --- |
| `meshopt_decoder.js` | the glTF loader, for `EXT_meshopt_compression`. The WebAssembly module is embedded in the script. The loader fetches it from `EXT_meshopt_compression.decoderPath` and runs it in a Web Worker. |
| `meshopt_encoder.module.js` | tests and samples only, to build compressed `.glb` files in memory. The engine never loads it. |

Host `meshopt_decoder.js` next to your application and point the loader at it:

```ts
import { EXT_meshopt_compression } from '@orillusion/core';
EXT_meshopt_compression.decoderPath = '/libs/meshopt_decoder.js';
```
