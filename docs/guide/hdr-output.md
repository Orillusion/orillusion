# HDR output

```ts
const engine = await Engine3D.init({ canvasConfig: { hdr: true } });
console.log(engine.context3D.hdrOutput);   // true when the browser accepted it
```

With `hdr` the canvas is an `rgba16float` canvas with extended tone mapping. Colours above white are then shown brighter than white on a display with HDR headroom instead of being clipped. On a display or browser without HDR the picture is the same as without the flag.

What ends up above white is decided by the tone mapping (`setting.render.tonemap`):

| `mode` | Result on an HDR canvas |
| --- | --- |
| `'ACES'`, `'AgX'`, `'Neutral'`, `'Reinhard'`, `'Uncharted2'` | The curve compresses the scene into 0..1: the same picture as on an 8-bit canvas |
| `'None'` | The scene's linear values, scaled by `exposure`, pass through: highlights, emissive surfaces and bloom exceed white |

A typical setup for HDR is `mode: 'None'` with an `exposure` that puts diffuse white near 1.

`hdrOutput` tells whether the browser took the extended tone mapping. It does not tell whether the display has headroom; for that, use the CSS media query `(dynamic-range: high)`.
