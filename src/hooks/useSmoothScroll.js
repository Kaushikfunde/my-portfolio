import { useEffect } from 'react';
import Lenis from 'lenis';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import {
  cancelGlide,
  glideTo,
  isGliding,
  setGlideSettledHandler,
} from '../lib/smoothScroll';

gsap.registerPlugin(ScrollTrigger);

if (import.meta.env.DEV) {
  window.__gsap = gsap;
  window.__ScrollTrigger = ScrollTrigger;
}

const SECTION_IDS = [
  'manifesto',
  'about',
  'projects',
  'experience',
  'education',
  'tools',
  'skills',
  'contact',
];

const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

const pathWithoutHash = () => window.location.pathname + window.location.search;

const hashForScroll = (y) => {
  const probe = y + 120;
  let active = '';
  for (const id of SECTION_IDS) {
    const element = document.getElementById(id);
    if (!element) continue;
    const top = element.getBoundingClientRect().top + window.scrollY;
    if (probe >= top) active = id;
  }
  return active ? `#${active}` : '';
};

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

    // The URL hash mirrors the section currently in view (and is cleared in
    // the hero), so reloading or reopening the page never restores a stale
    // hash from an earlier section and jumps back to the bottom. Browser
    // scroll restoration is disabled so it cannot fight the hash target.
    const previousScrollRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = 'manual';

    const initialHash = window.location.hash;
    const initialSectionHash = initialHash.length > 1 && !initialHash.startsWith('#/');
    let userMoved = false;
    let syncEnabled = false;
    let syncFrame = 0;

    const syncUrl = () => {
      syncFrame = 0;
      if (!syncEnabled || isGliding()) return;
      const currentHash = window.location.hash;
      if (currentHash.startsWith('#/')) return;
      const nextHash = hashForScroll(window.scrollY);
      if (nextHash === currentHash) return;
      window.history.replaceState(null, '', nextHash || pathWithoutHash());
    };

    const scheduleUrlSync = () => {
      if (!syncEnabled || syncFrame) return;
      syncFrame = window.requestAnimationFrame(syncUrl);
    };

    const unregisterGlide = setGlideSettledHandler(scheduleUrlSync);

    const updateScrollTrigger = () => {
      ScrollTrigger.update();
      scheduleUrlSync();
    };
    lenis.on('scroll', updateScrollTrigger);

    const raf = (time) => lenis.raf(time * 1000);
    gsap.ticker.add(raf);
    gsap.ticker.lagSmoothing(0);

    const handleAnchorClick = (event) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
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
      glideTo(lenis, target, { distance: targetY - window.scrollY });
      window.history.replaceState(null, '', href);
    };

    const markUserMoved = () => {
      userMoved = true;
    };
    const handleUserInterrupt = () => {
      userMoved = true;
      cancelGlide();
    };
    const handleKeyDown = (event) => {
      if (!SCROLL_KEYS.has(event.key)) return;
      userMoved = true;
      cancelGlide();
    };

    document.addEventListener('click', handleAnchorClick);
    window.addEventListener('wheel', handleUserInterrupt, { passive: true });
    window.addEventListener('touchstart', handleUserInterrupt, { passive: true });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('pointerdown', markUserMoved, { passive: true });

    const jumpToInitial = () => {
      if (!initialSectionHash) return;
      const target = document.querySelector(initialHash);
      if (!target) return;
      lenis.scrollTo(target, { immediate: true });
    };

    const realign = () => {
      if (!initialSectionHash || userMoved || isGliding()) return;
      ScrollTrigger.refresh();
      jumpToInitial();
      scheduleUrlSync();
    };

    window.addEventListener('load', realign);
    if (document.fonts?.ready) {
      document.fonts.ready.then(realign).catch(() => { });
    }

    if (initialSectionHash) {
      window.requestAnimationFrame(() => {
        ScrollTrigger.refresh();
        jumpToInitial();
        syncEnabled = true;
        scheduleUrlSync();
      });
    } else {
      syncEnabled = true;
      scheduleUrlSync();
    }

    return () => {
      if (syncFrame) window.cancelAnimationFrame(syncFrame);
      unregisterGlide();
      document.removeEventListener('click', handleAnchorClick);
      window.removeEventListener('wheel', handleUserInterrupt);
      window.removeEventListener('touchstart', handleUserInterrupt);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pointerdown', markUserMoved);
      window.removeEventListener('load', realign);
      window.history.scrollRestoration = previousScrollRestoration;
      gsap.ticker.remove(raf);
      lenis.destroy();
      if (window.__lenis === lenis) window.__lenis = undefined;
    };
  }, []);
}
