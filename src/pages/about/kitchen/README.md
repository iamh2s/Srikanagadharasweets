# Kitchen story (About page)

Six scroll-driven chapters that show how Kaju Katli is made: milk, cashews, rolling, cutting, silver leaf, gift box.
Each chapter is real footage that follows the scroll frame by frame, both ways. Chapter 2 has two videos.
From 768 px the words swap sides each chapter, and the footage takes the other side.

| File | What it does |
| --- | --- |
| `KitchenStory.tsx` | The page section: the chapter list, the footage, and the plain version for reduced motion or a failed load. The videos are added only once the page has loaded and the story is near the screen. |
| `storyTimeline.ts` | The one GSAP ScrollTrigger timeline: the words, the footage and the progress line. Its `CUTS` say when each video fades in; each video plays from its first to its last frame while it shows. |
| `frameTime.ts` | The frame a video shows at a point in its part of the story: whole frames only, 24 a second, so a step within one frame seeks nowhere. |
| `milk-pour`, `cashews-fall`, `paste-stir`, `dough-roll`, `dough-cut`, `katli-decorate`, `box-fill` | The footage, in story order, each `.mp4` with its first frame as a `.jpg` poster. The first loads when the story is near; each later one loads as the reader gets close to it. Every poster loads with the story, because a video's poster is fetched when its element is added. |

## Footage

Six shots are 720p source clips. `dough-roll` is 640x360 at source, so it is kept at that size, and its poster is 640 px wide to match, rather than upscaled. The other posters are 960 px wide. No 1080p clip matches a chapter's shot: the 1080p clips from the same source folder show other sweets, so using one would mean changing a chapter's shot.

Before publishing new footage, confirm its source and licence. The current first frames show a small sparkle mark in the lower right corner.

## Replacing a video

The scroll seeks the videos back and forth, so they need a short keyframe interval (every 8 frames, a third of a second), 24 frames a second, no sound, and `faststart` so they can play before the whole file arrives. `-map_metadata -1` drops the phone's tags, such as its location. Keep the source size (no upscaling). The example scales a 720p-or-larger source to 1280 px wide; a smaller source needs no `scale` filter:

```sh
ffmpeg -i clip.mp4 -map_metadata -1 -an -c:v libx264 -profile:v high -pix_fmt yuv420p -vf scale=1280:-2 -r 24 -g 8 -b:v 3M -movflags +faststart cashews-fall.mp4
ffmpeg -i cashews-fall.mp4 -map_metadata -1 -frames:v 1 -vf scale=960:-2 -q:v 4 cashews-fall.jpg
```

The poster is 960 px wide, or the clip's own width when that is smaller: for dough-roll (640 px), drop the poster's `scale` filter so it is not upscaled. Keep each video under about 2 MB. The current clips were re-encoded in Chrome with WebCodecs (H.264 High, 24 fps, keyframe every 8 frames, about 1.4 to 3.1 Mbps for 720p), and the posters were drawn from each clip's first frame as JPEG at quality 0.8, because ffmpeg was not installed on the machine that made them.
