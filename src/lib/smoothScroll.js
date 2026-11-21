export const glideEase = (t) => (
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
);

export const glideDuration = (distance) => (
  Math.min(2.8, Math.max(0.85, 0.7 + Math.abs(distance) / 3800))
);
