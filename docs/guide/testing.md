# Testing

Tests run in Electron against the dev server, on the machine's GPU or on a software rasterizer.

| Command | What runs |
| --- | --- |
| `npm test` | Every `test/*/*.test.ts`, on the GPU |
| `TEST_FILTER=water npm test` | The test files whose path contains `water` |
| `npm run test:ci` | The same suite on SwiftShader, as CI runs it |
| `npm run test:visual` | The screenshot tests only |
| `npm run test:visual:update` | Rewrites the screenshot baselines |
| `npm run test:samples` | Loads every sample and reports the ones that fail |
| `SAMPLE_SHOTS=<dir> npm run test:samples` | The same, and saves a picture of each sample with its brightness statistics (`shots.json`) |
| `npm run bench` | Frame times of the benchmark samples, see [Performance baseline](performance-baseline.md) |

## Kinds of tests

* **Unit and component tests** (`test/math`, `test/components`, `test/graph`, ...): one file per feature.
* **Screenshot tests** (`test/visual`): a scene is rendered, reduced to a coarse grid of cell averages and compared with a baseline in `test/visual/baselines`. Tolerances absorb the differences between GPUs.
* **Smoke tests** (`test/smoke`): every material and every post effect is created and drawn for a few frames; a GPU error or an empty picture fails. Add a new material or post effect to the list in the test.
* **Sample sweep** (`test/samples`): every sample is loaded for a few seconds. Assets come from the `public` submodule (`Orillusion/assets`, the models in Git LFS) and, for files missing there, from the CDN. A sample that only misses an asset is listed and does not fail; `known.json` names samples with a known problem, `no-canvas.json` those that draw nothing on purpose. The sweep sees errors and stalled frames, not wrong pictures: look through the pictures of `SAMPLE_SHOTS` after a change to shading (a sample that ran clean was black for want of `metallic = 0`).

## Writing a test

```ts
import { test, expect, end } from '../util'

await test('what is expected, as a sentence', async () => {
    expect(1 + 1).tobe(2);
})

setTimeout(end, 500)
```

Things to know:

* An error thrown outside `test()` at the top level of the file stops the run without a report. Keep set-up that can fail inside a test.
* A software rasterizer takes seconds over the first frames of a scene. Wait for frames (`settle`, `frames`) or for a condition with a generous timeout, and make a timeout an error of its own.
* GPU validation errors do not throw. Listen for `uncapturederror` on `engine.context3D.device` and fail on it, as the smoke tests do.
