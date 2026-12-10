# KTX2 test fixtures

| File | What it is |
| --- | --- |
| `etc1s_512_mips.ktx2`, `uastc_zstd_1000x1392.ktx2` | Basis Universal sample textures, from the three.js examples (`examples/textures/compressed`). |
| `cube_uastc_*`, `array_uastc_*`, `cubearray_uastc_*` | 64x64 pieces of `uastc_zstd_1000x1392.ktx2`, regrouped into faces and layers. |
| `cube_etc1s_*`, `array_etc1s_*`, `cubearray_etc1s_*` | The mip levels of 64x64 and below of `cubemap_yokohama_blze.ktx2` from the [KTX-Software](https://github.com/KhronosGroup/KTX-Software) test resources (`tests/resources/ktx2`). The picture is the Yokohama cube map by Emil Persson, aka Humus (http://www.humus.name), licensed CC BY 3.0. |
| `raw_*` | Synthetic images (`pattern.mjs`) in plain Vulkan formats, without supercompression, with zlib and with Zstandard. |

Everything but the two 2D Basis files is written by `build-fixtures.mjs`; its
header says how. The ETC1S fixtures are only rebuilt when the script is given
the Yokohama source file, which is too large to keep here.
