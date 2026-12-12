// The footage is 24 frames a second, and a seek lands on a whole frame, so a story step within one frame seeks nowhere.
const FPS = 24

/** The time, in seconds, of the frame a clip shows at `progress` (0 to 1) through its part of the story. */
export function frameTime(progress: number, duration: number) {
  const through = Math.min(1, Math.max(0, progress))
  return Math.round(through * (duration - 0.05) * FPS) / FPS
}
