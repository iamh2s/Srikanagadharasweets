// A timer longer than 2^31-1 ms (about 24.8 days) fires at once, and customer sessions now last 30 days: wait at most a day, then
// the caller reads the session again and sets the next timer.
export const sessionTimerDelay = (deadline: number, now = Date.now()) => Math.min(Math.max(500, deadline - now + 100), 86_400_000)
