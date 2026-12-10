# Kitchen story (About page)

Six scroll-driven 3D chapters that show how Kaju Katli is made: milk, cashews, rolling, cutting, silver leaf, gift box.

| File | What it does |
| --- | --- |
| `KitchenStory.tsx` | The page section: the chapter list, the loading line, and the plain version for reduced motion, no WebGL 2 or a failed load. |
| `KitchenExperience.tsx` | The 3D canvas and the one GSAP ScrollTrigger timeline. It loads as its own chunk, after the page has loaded and the story is near the screen. |
| `layout.ts` | Story time (`t` runs from 0 to 6, one unit per chapter), where each table stands, and small helpers. |
| `scene/Camera.tsx` | The camera path: one shot per key moment, joined by a smooth curve. |
| `scene/*Scene.tsx`, `KatliPieces.tsx`, `GiftBox.tsx` | One file per chapter. Each pose is worked out from `story.t` alone, so scrolling back plays everything in reverse. |
| `scene/shapes.ts` | The stand-in models, made in code. |
| `scene/textures.ts` | Wood, foil, steam, knife lines and the brand, drawn on canvases. Nothing is downloaded. |

## Swapping in Blender models

The models are code-made placeholders until real ones exist. To use a Blender model instead:

1. Model it at the stand-in's size, with its origin where the stand-in's is (see `shapes.ts`). For example, the kadai's rim radius is 0.985 and its origin is the middle of its base.
2. Export GLB, then compress it with Meshopt (`gltf-transform optimize in.glb out.glb --compress meshopt`). Keep each file under about 300 KB and textures at 1024 px or less.
3. Put it in `public/models/kitchen/`, for example `public/models/kitchen/kadai.glb`.
4. In the chapter's file, load it with drei and use its geometry in place of the stand-in, keeping the same position, scale and material:

   ```tsx
   const { nodes } = useGLTF('/models/kitchen/kadai.glb', false) // false: Meshopt only, no Draco decoder from a CDN
   <mesh geometry={(nodes.Kadai as Mesh).geometry} material={brass} />
   ```

drei's Draco decoder comes from a Google CDN, which the site's Content Security Policy blocks. Use Meshopt, which is bundled, or self-host the Draco decoder in `public/draco/` and call `useGLTF.setDecoderPath('/draco/')`.

Keep the cashews as one instanced mesh, and keep the canvas transparent: the page's own background shows through it.
