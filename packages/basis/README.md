# Basis Universal transcoder

`basis_transcoder.js` / `basis_transcoder.wasm` are the unmodified WebAssembly
transcoder build of [Basis Universal](https://github.com/BinomialLLC/basis_universal)
(Apache-2.0), with KTX2 and Zstandard support, as distributed in
`three@0.170.0/examples/jsm/libs/basis`.

The engine's `KTX2Loader` fetches both files at runtime and runs them in a Web
Worker. Host them next to your app and point the loader at the folder:

```ts
import { BasisTranscoder } from '@orillusion/core';
BasisTranscoder.transcoderPath = '/libs/basis/';
```
