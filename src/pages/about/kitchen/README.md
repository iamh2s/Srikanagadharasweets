# Kitchen story (About page)

Six scroll-driven chapters that show how Kaju Katli is made: milk, cashews, rolling, cutting, silver leaf, gift box.
Real footage tells the milk, the cashews, the finished sweets and the gift box; a 3D kitchen tells the rolling and cutting.
From 768 px the words swap sides each chapter, and the footage or the 3D takes the other side.

| File | What it does |
| --- | --- |
| `KitchenStory.tsx` | The page section: the chapter list, the footage, the loading line, and the plain version for reduced motion, no WebGL 2 or a failed load. |
| `storyTimeline.ts` | The one GSAP ScrollTrigger timeline: the words, the footage, the 3D's story time and the progress line. It loads ahead of three.js, so the words and footage work while the 3D is on its way. |
| `KitchenExperience.tsx` | The 3D canvas. It loads as its own chunk, after the page has loaded and the story is near the screen. |
| `layout.ts` | Story time (`t` runs from 0 to 6, one unit per chapter, though chapter 2 gets more scroll), where each table stands, and small helpers. |
| `milk-pour.mp4`, `cashews-fall.mp4`, `paste-stir.mp4` | Footage for chapters 1 and 2, scrubbed by the scroll, each with its first frame as a `.jpg` poster. Chapters 5 and 6 use the shop's Kaju Katli video and gift box photo from Cloudinary. |
| `scene/Camera.tsx` | The camera path: one shot per key moment, joined by a smooth curve. |
| `scene/DoughScene.tsx`, `CutScene.tsx`, `KatliPieces.tsx`, `GiftBox.tsx` | The 3D chapters. Each pose is worked out from `story.t` alone, so scrolling back plays everything in reverse. Only the rolling and cutting show now; the footage covers the rest. |
| `scene/shapes.ts` | The stand-in models, made in code. |
| `scene/textures.ts` | Wood, foil, knife lines and the brand, drawn on canvases. Nothing is downloaded. |

## Replacing a video

The scroll seeks the videos back and forth, so they need a keyframe every second and no sound, and they must start playing before the whole file arrives. Re-encode a new clip the same way, for example with ffmpeg:

```sh
ffmpeg -i clip.mp4 -an -c:v libx264 -pix_fmt yuv420p -vf scale=1280:-2 -r 24 -g 24 -b:v 3M -movflags +faststart cashews-fall.mp4
ffmpeg -i cashews-fall.mp4 -frames:v 1 -vf scale=960:-2 -q:v 5 cashews-fall.jpg
```

Keep each video under about 2 MB. `storyTimeline.ts` says which part of the scroll each one follows.

## Swapping in Blender models

The models are code-made placeholders until real ones exist. To use a Blender model instead:

1. Model it at the stand-in's size, with its origin where the stand-in's is (see `shapes.ts`). For example, the rolling pin lies along x, 2.4 long, with its origin in the middle and a radius of `PIN_RADIUS`.
2. Export GLB, then compress it with Meshopt (`gltf-transform optimize in.glb out.glb --compress meshopt`). Keep each file under about 300 KB and textures at 1024 px or less.
3. Put it in `public/models/kitchen/`, for example `public/models/kitchen/rolling-pin.glb`.
4. In the chapter's file, load it with drei and use its geometry in place of the stand-in, keeping the same position, scale and material:

   ```tsx
   const { nodes } = useGLTF('/models/kitchen/rolling-pin.glb', false) // false: Meshopt only, no Draco decoder from a CDN
   <mesh ref={pin} geometry={(nodes.RollingPin as Mesh).geometry} material={kit.pinWood} />
   ```

drei's Draco decoder comes from a Google CDN, which the site's Content Security Policy blocks. Use Meshopt, which is bundled, or self-host the Draco decoder in `public/draco/` and call `useGLTF.setDecoderPath('/draco/')`.

Keep the canvas transparent: the page's own background shows through it.
