# Kitchen story (About page)

Six scroll-driven chapters that show how Kaju Katli is made: milk, cashews, rolling, cutting, silver leaf, gift box.
Each chapter is real footage that follows the scroll frame by frame, both ways. Chapter 2 has two videos.
From 768 px the words swap sides each chapter, and the footage takes the other side.

| File | What it does |
| --- | --- |
| `KitchenStory.tsx` | The page section: the chapter list, the footage, and the plain version for reduced motion or a failed load. The videos are added only once the page has loaded and the story is near the screen. |
| `storyTimeline.ts` | The one GSAP ScrollTrigger timeline: the words, the footage and the progress line. Its `CUTS` say when each video fades in; each video plays from its first to its last frame while it shows. |
| `milk-pour`, `cashews-fall`, `paste-stir`, `dough-roll`, `dough-cut`, `katli-decorate`, `box-fill` | The footage, in story order, each `.mp4` with its first frame as a `.jpg` poster. The first loads when the story is near; each later one loads as the reader gets close to it. |

## Replacing a video

The scroll seeks the videos back and forth, so they need a keyframe every second and no sound, and they must start playing before the whole file arrives. Re-encode a new clip the same way, for example with ffmpeg. `-map_metadata -1` drops the phone's tags, such as its location:

```sh
ffmpeg -i clip.mp4 -map_metadata -1 -an -c:v libx264 -pix_fmt yuv420p -vf scale=1280:-2 -r 24 -g 24 -b:v 3M -movflags +faststart cashews-fall.mp4
ffmpeg -i cashews-fall.mp4 -map_metadata -1 -frames:v 1 -vf scale=960:-2 -q:v 5 cashews-fall.jpg
```

Keep each video under about 2 MB.
