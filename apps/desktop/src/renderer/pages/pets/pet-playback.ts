import type { PetClip } from '@hi-harness/contracts';

/** The next wakeup is for a different frame, including across the loop boundary. */
export function petPoseAt(clip: PetClip, elapsed: number) {
  const { frames, durationsMs } = clip;
  let time = Math.max(0, elapsed) % durationsMs.reduce((total, duration) => total + duration, 0);
  let index = 0;
  while (index < frames.length - 1 && time >= durationsMs[index]!) {
    time -= durationsMs[index]!;
    index++;
  }
  const frame = frames[index]!;
  let delay = durationsMs[index]! - time;
  for (let offset = 1; offset < frames.length; offset++) {
    const next = (index + offset) % frames.length;
    if (frames[next] !== frame) return { frame, delay };
    delay += durationsMs[next]!;
  }
  return { frame, delay: Infinity };
}
