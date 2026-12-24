export const glideEase = (t) => (
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
);

export const glideDuration = (distance) => (
  Math.min(2.8, Math.max(0.85, 0.7 + Math.abs(distance) / 3800))
);

let glideToken = 0;
let glideActive = false;
let onGlideSettled = null;

export const isGliding = () => glideActive;

export const setGlideSettledHandler = (handler) => {
  onGlideSettled = handler;
  return () => {
    if (onGlideSettled === handler) onGlideSettled = null;
  };
};

export const cancelGlide = () => {
  if (!glideActive) return;
  glideToken += 1;
  glideActive = false;
  onGlideSettled?.();
};

export const glideTo = (lenis, target, { distance } = {}) => {
  const token = ++glideToken;
  glideActive = true;
  lenis.start?.();

  const targetY = typeof target === 'number'
    ? target
    : target.getBoundingClientRect().top + window.scrollY;
  const travel = distance ?? Math.abs(targetY - window.scrollY);

  lenis.scrollTo(target, {
    duration: glideDuration(travel),
    easing: glideEase,
    onComplete: () => {
      if (token !== glideToken) return;
      glideActive = false;
      onGlideSettled?.();
    },
  });
};
