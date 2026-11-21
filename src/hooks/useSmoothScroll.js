import { useEffect } from 'react';
import Lenis from 'lenis';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { glideDuration, glideEase } from '../lib/smoothScroll';

gsap.registerPlugin(ScrollTrigger);

if (import.meta.env.DEV) {
  window.__gsap = gsap;
  window.__ScrollTrigger = ScrollTrigger;
}

export default function useSmoothScroll() {
  useEffect(() => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) return undefined;

    const lenis = new Lenis({
      lerp: 0.085,
      smoothWheel: true,
      wheelMultiplier: 1,
      touchMultiplier: 1.1,
    });

    window.__lenis = lenis;

    if (document.body.style.overflow === 'hidden') {
      lenis.stop();
    }

    const updateScrollTrigger = () => ScrollTrigger.update();
    lenis.on('scroll', updateScrollTrigger);

    const raf = (time) => lenis.raf(time * 1000);
    gsap.ticker.add(raf);
    gsap.ticker.lagSmoothing(0);

    const handleAnchorClick = (event) => {
      if (!(event.target instanceof Element)) return;
      const link = event.target.closest('a[href^="#"]');
      if (!link) return;

      const href = link.getAttribute('href');
      if (!href || href.length < 2 || href.startsWith('#/')) return;

      const target = document.querySelector(href);
      if (!target) return;

      event.preventDefault();
      lenis.start();
      const targetY = target.getBoundingClientRect().top + window.scrollY;
      lenis.scrollTo(target, {
        duration: glideDuration(targetY - window.scrollY),
        easing: glideEase,
      });
      history.replaceState(null, '', href);
    };

    document.addEventListener('click', handleAnchorClick);

    const refresh = () => ScrollTrigger.refresh();
    window.addEventListener('load', refresh);
    if (document.fonts?.ready) document.fonts.ready.then(refresh);

    const initialHash = window.location.hash;
    if (initialHash.length > 1 && !initialHash.startsWith('#/')) {
      const target = document.querySelector(initialHash);
      if (target) {
        requestAnimationFrame(() => {
          lenis.scrollTo(target, { immediate: true });
          ScrollTrigger.refresh();
        });
      }
    }

    return () => {
      document.removeEventListener('click', handleAnchorClick);
      window.removeEventListener('load', refresh);
      gsap.ticker.remove(raf);
      lenis.destroy();
      if (window.__lenis === lenis) window.__lenis = undefined;
    };
  }, []);
}
