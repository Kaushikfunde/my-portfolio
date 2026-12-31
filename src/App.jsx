import React, { lazy, Suspense, useState, useEffect, useLayoutEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { CSSPlugin } from 'gsap/CSSPlugin';
import {
  Github, Twitter, Linkedin, ArrowUpRight, ArrowDown, Mail, BookOpen, Download,
  Cpu, CircuitBoard, Command, Zap, Terminal, Layers, Globe, Code,
  Send, Loader, CheckCircle, GraduationCap, X,
  User, Heart
} from 'lucide-react';
import useSmoothScroll from './hooks/useSmoothScroll';
import { glideTo } from './lib/smoothScroll';
import Manifesto from './components/Manifesto';
import ScrollProgress from './components/ScrollProgress';

const AluChip3D = lazy(() => import('./components/AluChip3D'));

const emptySubscribe = () => () => { };
const clientSnapshot = () => true;
const serverSnapshot = () => false;

const AluChipViewport = () => {
  const ready = useSyncExternalStore(emptySubscribe, clientSnapshot, serverSnapshot);

  if (!ready) return <div className="absolute inset-0" aria-hidden="true" />;

  return (
    <Suspense fallback={<div className="absolute inset-0" aria-hidden="true" />}>
      <AluChip3D />
    </Suspense>
  );
};
import vscodeSvg from './assets/tools/vscode.svg?raw';
import androidStudioSvg from './assets/tools/androidstudio.svg?raw';
import gitSvg from './assets/tools/git.svg?raw';
import githubSvg from './assets/tools/github.svg?raw';
import obsidianSvg from './assets/tools/obsidian.svg?raw';
import dockerSvg from './assets/tools/docker.svg?raw';
import matlabSvg from './assets/tools/matlab.svg?raw';
import arduinoSvg from './assets/tools/arduino.svg?raw';
import kicadSvg from './assets/tools/kicad.svg?raw';

gsap.registerPlugin(ScrollTrigger);
gsap.registerPlugin(CSSPlugin);

if (typeof window !== 'undefined') {
  window.__gsap = gsap;
  window.__ScrollTrigger = ScrollTrigger;
}

const ScrollReveal = ({ children, delay = 0, className = "" }) => {
  const ref = useRef(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      gsap.set(element, { opacity: 1, y: 0 });
      return undefined;
    }

    const animation = gsap.fromTo(
      element,
      { opacity: 0, y: 32 },
      {
        opacity: 1,
        y: 0,
        duration: 0.9,
        delay: delay / 1000,
        ease: 'power3.out',
        scrollTrigger: {
          trigger: element,
          start: 'top 88%',
          once: true,
        },
      }
    );

    return () => {
      animation.scrollTrigger?.kill();
      animation.kill();
    };
  }, [delay]);

  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
};

const ScrollWordReveal = ({ children, className = '' }) => (
  <h2 className={className}>{children}</h2>
);

const eyebrowTones = {
  blue: 'bg-blue-400 shadow-[0_0_12px_rgba(96,165,250,0.7)]',
  emerald: 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.7)]',
  violet: 'bg-violet-400 shadow-[0_0_12px_rgba(167,139,250,0.7)]',
  amber: 'bg-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.7)]',
  red: 'bg-red-400 shadow-[0_0_12px_rgba(248,113,113,0.7)]',
};

const SectionEyebrow = ({ children, tone = 'blue', className = '' }) => (
  <p className={`flex items-center gap-3 font-mono text-[10px] uppercase tracking-[0.24em] text-zinc-400 md:text-[11px] ${className}`}>
    <span
      className={`h-1.5 w-1.5 shrink-0 rounded-full ${eyebrowTones[tone] || eyebrowTones.blue}`}
      aria-hidden="true"
    />
    <span>{children}</span>
  </p>
);


const navLinks = ['About', 'Projects', 'Experience', 'Education', 'Tools', 'Skills', 'Contact'];

const Nav = () => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const barRef = useRef(null);
  const brandRef = useRef(null);
  const linksRef = useRef(null);
  const rightRef = useRef(null);
  const pillRef = useRef(null);
  const inkRef = useRef(null);
  const linkRefs = useRef([]);
  const sectionTopsRef = useRef([]);

  const openMenu = () => setIsMenuOpen(true);
  const closeMenu = () => setIsMenuOpen(false);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return undefined;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const desktop = window.matchMedia('(min-width: 1024px)');
    let frame = 0;

    const measure = () => {
      const brand = brandRef.current;
      const links = linksRef.current;
      const right = rightRef.current;
      if (!brand || !right) return;

      const styles = getComputedStyle(bar);
      const compactPad = parseFloat(styles.getPropertyValue('--nav-pad-compact')) || 14;
      const gap = parseFloat(styles.getPropertyValue('--nav-gap')) || 16;
      const isDesktop = desktop.matches;
      const compactWidth =
        brand.offsetWidth +
        (isDesktop ? links?.offsetWidth || 0 : 0) +
        right.offsetWidth +
        gap * (isDesktop ? 2 : 1) +
        compactPad * 2;

      bar.style.setProperty('--nav-cw', `${Math.ceil(compactWidth)}px`);

      const tops = [];
      for (const label of navLinks) {
        const section = document.getElementById(label.toLowerCase());
        tops.push(section ? section.getBoundingClientRect().top + window.scrollY : Infinity);
      }
      sectionTopsRef.current = tops;
    };

    const smoothstep = (value) => {
      const t = Math.min(1, Math.max(0, value));
      return t * t * (3 - 2 * t);
    };

    const setVar = (name, value) => {
      if (bar.style.getPropertyValue(name) !== value) bar.style.setProperty(name, value);
    };

    const update = () => {
      frame = 0;
      const y = window.scrollY || 0;

      const probe = y + 120;
      const tops = sectionTopsRef.current;
      let nextActive = -1;
      for (let i = 0; i < tops.length; i += 1) {
        if (probe >= tops[i]) nextActive = i;
      }
      setActiveIndex((prev) => (prev === nextActive ? prev : nextActive));

      if (reduceMotion.matches) {
        setVar('--nav-m', '0');
        setVar('--nav-mg', y > 20 ? '1' : '0');
        return;
      }

      setVar('--nav-m', smoothstep(y / 300).toFixed(4));
      setVar('--nav-mg', smoothstep(y / 90).toFixed(4));
    };

    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    const onResize = () => {
      measure();
      onScroll();
    };

    const onLoad = () => {
      measure();
      onScroll();
    };

    measure();
    update();
    if (document.readyState === 'complete') onLoad();

    window.addEventListener('load', onLoad);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    desktop.addEventListener?.('change', onResize);
    reduceMotion.addEventListener?.('change', onScroll);
    document.fonts?.ready.then(measure).catch(() => { });

    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('load', onLoad);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      desktop.removeEventListener?.('change', onResize);
      reduceMotion.removeEventListener?.('change', onScroll);
    };
  }, []);

  useEffect(() => {
    const links = linksRef.current;
    const pill = pillRef.current;
    const ink = inkRef.current;
    if (!links || !pill || !ink) return undefined;

    const place = () => {
      if (!links.offsetWidth) return;

      if (activeIndex < 0) {
        pill.style.opacity = '0';
        ink.style.opacity = '0';
        return;
      }

      const el = linkRefs.current[activeIndex];
      if (!el) return;

      const left = el.offsetLeft;
      const width = el.offsetWidth;

      pill.style.width = `${width}px`;
      pill.style.transform = `translate3d(${left}px, -50%, 0)`;
      pill.style.opacity = '1';

      ink.style.clipPath = `inset(0 ${links.clientWidth - (left + width)}px 0 ${left}px)`;
      ink.style.opacity = '1';
    };

    place();
    window.addEventListener('resize', place);
    document.fonts?.ready.then(place).catch(() => { });

    return () => window.removeEventListener('resize', place);
  }, [activeIndex]);

  const scrollToTop = () => {
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    if (window.__lenis) {
      glideTo(window.__lenis, 0, { distance: window.scrollY });
    } else {
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
    }
    closeMenu();
  };

  useEffect(() => {
    if (!isMenuOpen) return undefined;

    document.body.style.overflow = 'hidden';
    window.__lenis?.stop();

    return () => {
      document.body.style.overflow = '';
      window.__lenis?.start();
    };
  }, [isMenuOpen]);

  useEffect(() => {
    if (!isMenuOpen) return undefined;

    const onKeyDown = (event) => {
      if (event.key === 'Escape') setIsMenuOpen(false);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMenuOpen]);

  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 1024px)');
    const onChange = (event) => {
      if (event.matches) setIsMenuOpen(false);
    };

    desktop.addEventListener?.('change', onChange);
    return () => desktop.removeEventListener?.('change', onChange);
  }, []);

  return (
    <>
      <nav className="site-nav" aria-label="Primary">
        <div ref={barRef} className="site-nav__bar">
          <div className="site-nav__inner">

            <button
              ref={brandRef}
              onClick={scrollToTop}
              className="flex shrink-0 items-center gap-3 min-h-11 font-bold text-xl tracking-tight text-white hover:opacity-80 transition-opacity cursor-pointer group"
            >
              <svg
                width="24" height="24" viewBox="0 0 75 65" fill="white" xmlns="http://www.w3.org/2000/svg"
                className="group-hover:-translate-y-0.5 transition-transform duration-300"
              >
                <path d="M37.59.25l36.95 64H.64l36.95-64z" />
              </svg>
              <span>Kaushik</span>
            </button>

            <div ref={linksRef} className="site-nav__links hidden lg:flex items-center text-sm font-medium text-zinc-400 whitespace-nowrap">
              <span ref={pillRef} className="site-nav__pill" aria-hidden="true" />

              {navLinks.map((item, index) => (
                <a
                  key={item}
                  ref={(el) => { linkRefs.current[index] = el; }}
                  href={`#${item.toLowerCase()}`}
                  aria-current={activeIndex === index ? 'location' : undefined}
                  className="site-nav__link"
                >
                  {item}
                </a>
              ))}

              <span ref={inkRef} className="site-nav__ink" aria-hidden="true">
                {navLinks.map((item) => (
                  <span key={item} className="site-nav__link">{item}</span>
                ))}
              </span>
            </div>

            <div ref={rightRef} className="flex shrink-0 items-center gap-3">
              <a
                href="https://www.linkedin.com/in/kaushik-funde-239925373/"
                target="_blank"
                rel="noopener noreferrer"
                className="hidden lg:inline-block bg-white text-black px-5 py-2 rounded-full text-sm font-bold hover:bg-zinc-200 transition-all active:scale-95 duration-200"
              >
                Hire Me
              </a>

              <button
                className={`site-nav__burger lg:hidden flex items-center justify-center text-white ${isMenuOpen ? 'is-open' : ''}`}
                onClick={isMenuOpen ? closeMenu : openMenu}
                aria-label={isMenuOpen ? 'Close menu' : 'Open menu'}
                aria-expanded={isMenuOpen}
                aria-controls="mobile-menu"
              >
                <span className="site-nav__burger-box" aria-hidden="true">
                  <span className="site-nav__burger-line" />
                  <span className="site-nav__burger-line" />
                  <span className="site-nav__burger-line" />
                </span>
              </button>
            </div>
          </div>
        </div>
      </nav>

      <div
        id="mobile-menu"
        aria-hidden={!isMenuOpen}
        inert={!isMenuOpen}
        className={`mobile-menu fixed inset-0 z-[100] overflow-y-auto overscroll-contain bg-black p-6 py-24 ${isMenuOpen ? 'is-open' : ''}`}
      >
        <div className="menu-inner mx-auto flex w-full max-w-sm flex-col items-center gap-2 text-center sm:gap-6">
          {navLinks.map((item, index) => (
            <a
              key={item}
              href={`#${item.toLowerCase()}`}
              onClick={closeMenu}
              style={{ '--menu-i': index }}
              className="inline-flex min-h-11 items-center justify-center px-3 text-2xl sm:text-3xl font-bold text-zinc-400 hover:text-white transition-colors"
            >
              {item}
            </a>
          ))}

          <div
            className="h-px bg-white/10 w-full my-2 sm:my-4"
            style={{ '--menu-i': navLinks.length }}
          />

          <a
            href="https://www.linkedin.com/in/kaushik-funde-239925373/"
            target="_blank"
            rel="noopener noreferrer"
            onClick={closeMenu}
            style={{ '--menu-i': navLinks.length + 1 }}
            className="bg-white text-black px-8 py-4 rounded-full text-xl font-bold hover:bg-zinc-200 transition-all w-full text-center block"
          >
            Hire Me
          </a>
        </div>
      </div>

    </>
  );
};

const Hero = () => (
  <section className="relative overflow-hidden pt-32 pb-12 md:pt-40 md:pb-14 lg:flex lg:min-h-[100svh] lg:flex-col lg:pt-36">
    <div
      className="absolute inset-0 pointer-events-none opacity-40"
      style={{
        background: `
          radial-gradient(circle at 18% 28%, rgba(29, 78, 216, 0.42) 0%, transparent 46%),
          radial-gradient(circle at 50% 82%, rgba(16, 185, 129, 0.24) 0%, transparent 44%),
          radial-gradient(circle at 84% 26%, rgba(220, 38, 38, 0.32) 0%, transparent 46%)
        `,
        filter: 'blur(64px)',
      }}
    />

    <div className="shell relative z-10 flex flex-1 flex-col">
      <div className="flex flex-1 items-center py-2 lg:py-0">
        <div className="grid w-full grid-cols-1 items-center gap-10 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:gap-10 xl:gap-12">
          <div className="text-center lg:text-left">
            <div className="hero-badge inline-flex items-center gap-2 px-3 py-1 rounded-full bg-black/40 backdrop-blur-md border border-white/10 text-xs font-medium text-zinc-300 mb-6 hover:border-white/30 transition-colors cursor-default">
              <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse"></span>
              Available for new projects
            </div>

            <h1 className="hero-heading text-4xl sm:text-5xl md:text-6xl lg:text-[4.25rem] xl:text-[clamp(4.6rem,6vw,7rem)] font-bold tracking-tighter text-white mb-6 drop-shadow-xl leading-[1.02] break-words">
              Kaushik Funde.
            </h1>

            <p className="hero-subhead text-base sm:text-lg md:text-xl xl:text-[1.3rem] text-zinc-300 max-w-2xl mb-9 leading-relaxed drop-shadow-lg mx-auto lg:mx-0">
              Electronics engineering student.
              <br />
              I design embedded systems, custom PCBs, and full-stack web applications.
            </p>

            <div className="flex flex-col sm:flex-row gap-4 justify-center lg:justify-start w-full">
              <a href="#projects" className="hero-btn h-12 px-8 rounded-full bg-white text-black font-bold flex items-center justify-center gap-2 hover:bg-zinc-200 transition-all active:scale-95 duration-200 w-full sm:w-auto hover:-translate-y-1">
                View Work <ArrowUpRight size={18} />
              </a>
              <a href="/resume.pdf" download title="Download resume (PDF)" className="hero-btn h-12 px-8 rounded-full border border-white/20 bg-black/50 backdrop-blur-sm text-white font-medium flex items-center justify-center gap-2 hover:bg-black hover:border-white transition-all active:scale-95 duration-200 w-full sm:w-auto hover:-translate-y-1">
                <Download size={18} /> Résumé
              </a>
              <a href="https://github.com/Kaushikfunde" target="_blank" rel="me noopener noreferrer" className="hero-btn h-12 px-8 rounded-full border border-white/20 bg-black/50 backdrop-blur-sm text-white font-medium flex items-center justify-center gap-2 hover:bg-black hover:border-white transition-all active:scale-95 duration-200 w-full sm:w-auto hover:-translate-y-1">
                <Github size={18} /> GitHub
              </a>
            </div>
          </div>

          <div className="relative mx-auto aspect-square w-full max-w-[500px] sm:max-w-[540px] lg:max-w-[640px] lg:justify-self-end">
            <div
              className="pointer-events-none absolute inset-4 rounded-full opacity-80 blur-3xl"
              style={{
                background: 'radial-gradient(circle, rgba(37, 99, 235, 0.32) 0%, rgba(56, 189, 248, 0.12) 45%, transparent 72%)',
              }}
            />
            <AluChipViewport />
          </div>
        </div>
      </div>

      <div className="mt-6 hidden items-center justify-between gap-6 border-t border-white/10 pt-5 font-mono text-[10px] uppercase tracking-[0.24em] text-zinc-500 lg:flex">
        <a
          href="#about"
          className="group inline-flex items-center gap-3 text-zinc-400 transition-colors hover:text-white"
        >
          <span>Scroll to explore</span>
          <ArrowDown size={14} className="transition-transform duration-300 group-hover:translate-y-0.5" />
        </a>
        <span className="hidden text-zinc-600 xl:inline">Electronics · Embedded · Full-stack</span>
        <span className="text-zinc-500">Portfolio / 2026</span>
      </div>
    </div>
  </section>
);

const About = () => {
  const sectionRef = useRef(null);
  const blobRef = useRef(null);

  useEffect(() => {
    const ctx = gsap.context(() => {
      gsap.to(blobRef.current, {
        y: 60,
        x: -40,
        rotate: 8,
        ease: 'none',
        scrollTrigger: {
          trigger: sectionRef.current,
          start: 'top bottom',
          end: 'bottom top',
          scrub: 1,
        },
      });
    }, sectionRef);

    return () => ctx.revert();
  }, []);

  return (
    <section ref={sectionRef} id="about" className="scroll-mt-24 py-20 md:py-28 bg-black border-t border-white/5 relative overflow-hidden">
      <div ref={blobRef} className="absolute top-0 right-0 w-96 h-96 md:h-[34rem] md:w-[34rem] bg-blue-900/10 rounded-full blur-[100px] pointer-events-none" />

      <div className="shell relative z-10 grid gap-10 lg:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] xl:gap-14">
        <div className="lg:sticky lg:top-28 lg:self-start">
          <SectionEyebrow tone="blue">About</SectionEyebrow>
          <ScrollWordReveal className="mt-5 text-3xl md:text-4xl lg:text-[2.75rem] lg:leading-[1.05] font-bold tracking-tight text-white">About Me</ScrollWordReveal>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-zinc-500 md:text-[15px] lg:max-w-[15rem]">
            Where firmware, copper, and interface design meet.
          </p>
        </div>

        <div className="grid gap-10 md:grid-cols-12 md:gap-8">
          <div className="md:col-span-7 space-y-5">
            <ScrollReveal delay={100}>
              <p className="text-zinc-300 text-lg md:text-xl leading-relaxed">
                I'm <span className="text-white font-medium">Kaushik Funde</span>, an Electronics Engineering student with a deep passion for the intersection of hardware and software.
              </p>
              <p className="text-zinc-400 text-base md:text-lg leading-relaxed mt-4">
                My journey began with dismantling household electronics to see how they worked, which naturally evolved into designing my own circuits and eventually writing the software that brings them to life.
              </p>
              <p className="text-zinc-400 text-base md:text-lg leading-relaxed mt-4">
                Unlike many who specialize in just one end of the stack, I thrive in the middle—where code meets copper. Whether it's optimizing a React frontend for speed or squeezing the last byte of memory out of a microcontroller, I love solving complex engineering problems.
              </p>
            </ScrollReveal>
          </div>

          <div className="md:col-span-5 flex flex-col gap-4">
            <ScrollReveal delay={200}>
              <div className="p-6 rounded-2xl bg-zinc-900/20 border border-white/5 hover:border-white/10 transition-colors">
                <div className="flex items-center gap-3 mb-2">
                  <Cpu className="text-blue-400" size={20} />
                  <h3 className="text-white font-bold">Hardware Enthusiast</h3>
                </div>
                <p className="text-zinc-400 text-sm leading-relaxed">
                  Obsessed with embedded systems, PCB design, and making dumb devices smart via IoT.
                </p>
              </div>
            </ScrollReveal>

            <ScrollReveal delay={400}>
              <div className="p-6 rounded-2xl bg-zinc-900/20 border border-white/5 hover:border-white/10 transition-colors">
                <div className="flex items-center gap-3 mb-2">
                  <Heart className="text-red-400" size={20} />
                  <h3 className="text-white font-bold">Open Source</h3>
                </div>
                <p className="text-zinc-400 text-sm leading-relaxed">
                  I document my builds and share the schematics, firmware, and lessons so others can reproduce them.
                </p>
              </div>
            </ScrollReveal>
          </div>
        </div>
      </div>
    </section>
  );
};

const projects = [
  {
    id: "atmos",
    title: "Project Atmos",
    subtitle: "ESP32 Environmental Data Logger",
    category: "Embedded system",
    year: "2026",
    status: "Completed",
    icon: Cpu,
    desc: "A headless ESP32 logger that captures temperature, humidity, and barometric pressure to microSD with NTP-stamped CSV rows.",
    tags: ["ESP32", "Embedded C++", "I²C", "SPI", "Sensors"],
    specs: [
      { label: "MCU", value: "ESP32 DevKit" },
      { label: "Sensors", value: "DHT11 · LM35 · BMP280" },
      { label: "Storage", value: "microSD · CSV via SPI" },
      { label: "Timekeeping", value: "NTP-synced timestamps" },
    ],
    sections: [
      {
        title: "The problem",
        body: "Environmental logging usually means leaving a laptop attached or trusting a cloud connection. I wanted a self-contained logger that could run unattended, timestamp its own readings, and keep the data locally.",
      },
      {
        title: "The build",
        body: "DHT11 and BMP280 handle humidity, pressure, and ambient temperature; an LM35 adds an analog temperature channel. The ESP32 syncs time over NTP at boot, then writes CSV rows to a microSD card over SPI.",
      },
      {
        title: "What went wrong",
        body: "Bring-up surfaced a WPA3 incompatibility, an exFAT mount failure, and an async NTP race that discarded timestamps. An overnight stress test also destroyed the OLED when the SD card's current spikes hit the shared 3.3 V rail. The fix was proper rail decoupling and a pivot to a headless build with an LED heartbeat.",
      },
      {
        title: "The result",
        body: "A stable, display-free logger that records long runs to CSV. The post-mortem documents the failure and the next revision: an RTC for offline timekeeping and a local ESP32 web dashboard.",
      },
    ],
    images: [
      {
        src: "/projects/atmos-esp32.jpg",
        wash: "/projects/atmos-esp32-wash.jpg",
        alt: "ESP32 development board used in Project Atmos",
        caption: "ESP32 DevKit — the core of the headless logger.",
      },
      {
        src: "/projects/atmos-bmp280.jpg",
        alt: "BMP280 barometric pressure sensor on a breadboard",
        caption: "BMP280 pressure and temperature sensor.",
      },
      {
        src: "/projects/atmos-oled.jpg",
        cover: true,
        alt: "OLED display showing live temperature, humidity, pressure and log count during a bench test",
        caption: "Bench OLED: live temperature, humidity and pressure readings.",
      },
    ],
    note: "Personal project · August 2026",
  },
  {
    id: "pwm-analyzer",
    title: "PWM Signal Generator & Analyzer",
    subtitle: "NE555 + ESP32 + custom KiCad PCB",
    category: "Course project",
    year: "2026",
    status: "Prototype",
    icon: CircuitBoard,
    repo: "https://github.com/Kaushikfunde/PWM-Signal-Generator",
    desc: "A dual-range NE555 PWM generator paired with an ESP32 frequency counter, designed as a custom single-sided PCB.",
    tags: ["NE555", "ESP32", "KiCad", "PCB Design", "Embedded C"],
    specs: [
      { label: "Generator", value: "NE555 astable · 5 V" },
      { label: "Ranges", value: "1 µF / 150 nF · DPDT select" },
      { label: "Analyzer", value: "ESP32 frequency counter · GPIO34 interrupt" },
      { label: "Display", value: "128 × 64 I²C OLED" },
      { label: "Input stage", value: "330 Ω series · 10 kΩ load (rev A)" },
      { label: "PCB", value: "KiCad · single-sided · hand-assembled" },
    ],
    sections: [
      {
        title: "The problem",
        body: "A standalone 555 timer can generate a square wave, but it cannot report its own frequency, and its 5 V output is not safe to feed directly into a 3.3 V ESP32.",
      },
      {
        title: "The build",
        body: "The NE555 runs in astable mode with two switchable timing capacitors and a potentiometer for tuning. A series resistor limits current into GPIO34 while a 10 kΩ load holds the input node low. The firmware counts rising edges over a one-second gate, computes frequency, and refreshes the OLED about four times a second. Duty-cycle measurement and automatic range sensing are scoped for the next board revision.",
      },
      {
        title: "The board",
        body: "The full circuit was drawn and laid out in KiCad as a single-sided board, then etched and partly assembled by hand. The breadboard prototype validated the oscillator and measurement firmware; final PCB integration is the remaining step.",
      },
      {
        title: "The result",
        body: "A compact generator with live frequency on an onboard display and a screw-terminal output for external probing. Built as a five-person course project; the frequency counter is validated on the breadboard, while final PCB integration remains in progress.",
      },
    ],
    images: [
      {
        src: "/projects/pwm-pcb.jpg",
        wash: "/projects/pwm-pcb-wash.jpg",
        alt: "Custom single-sided KiCad PCB for the PWM analyzer",
        caption: "Single-sided KiCad board, etched and partly assembled by hand.",
      },
      {
        src: "/projects/pwm-breadboard.jpg",
        cover: true,
        alt: "Breadboard prototype of the NE555 oscillator and ESP32 analyzer",
        caption: "Breadboard bring-up of the NE555 oscillator and ESP32 analyzer.",
      },
    ],
    note: "Five-person course project",
  },
];

const projectCover = (project) => (
  project.images.find((image) => image.cover) ?? project.images[0]
);

const projectCoverPosition = (project) => (
  project.id === 'atmos' ? '50% 54%' : '56% 68%'
);

const projectArt = (project) => (
  project.id === 'atmos'
    ? {
      ghost: 'ATMOS',
      kicker: 'Env logger',
      meta: 'ESP32 · BMP280',
      readout: 'TEMP · PRESS · RH',
      index: '01',
      plate: 'Live OLED readout',
    }
    : {
      ghost: 'PWM',
      kicker: 'Signal lab',
      meta: 'NE555 · ESP32',
      readout: '1 kHz · DUTY 50%',
      index: '02',
      plate: 'Breadboard bring-up',
    }
);

const ProjectCard = ({ project, index, hasNext, onClick }) => {
  const Icon = project.icon;
  const wrapperRef = useRef(null);
  const cardRef = useRef(null);
  const plateImageRef = useRef(null);
  const cover = projectCover(project);
  const coverPosition = projectCoverPosition(project);
  const art = projectArt(project);
  const plateImage = cover;
  const backdropImage = project.images.find((image) => image.src !== cover?.src) ?? cover;
  const backdropSrc = backdropImage?.wash ?? backdropImage?.src;

  useEffect(() => {
    if (!hasNext) return undefined;

    const wrapper = wrapperRef.current;
    const card = cardRef.current;
    if (!wrapper || !card) return undefined;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;

    const docTop = (element) => {
      let y = 0;
      let node = element;
      while (node) {
        y += node.offsetTop;
        node = node.offsetParent;
      }
      return y;
    };

    const gap = () => (
      parseFloat(getComputedStyle(wrapper.parentElement).getPropertyValue('--stack-gap')) || 0
    );
    const pin = (el = wrapper) => parseFloat(getComputedStyle(el).top) || 0;
    const nextWrapper = () => (
      wrapper.parentElement?.querySelectorAll('.project-sticky')[index + 1] ?? null
    );
    const nextPinOffset = () => {
      const next = nextWrapper();
      return next ? Math.max(0, pin(next) - pin()) : 0;
    };
    const start = () => docTop(wrapper) - pin();
    const end = () => start() + wrapper.offsetHeight + gap() - nextPinOffset();

    const ctx = gsap.context(() => {
      const tl = gsap.timeline({
        defaults: { ease: 'none' },
        scrollTrigger: {
          start,
          end,
          scrub: true,
          invalidateOnRefresh: true,
        },
      });

      tl.fromTo(
        card,
        {
          scale: 1,
          transformOrigin: 'top center',
        },
        {
          scale: 0.92,
          duration: 0.9,
        },
        0
      );
      tl.set(card, {}, 1);

    }, wrapper);

    return () => ctx.revert();
  }, [hasNext, index]);

  return (
    <div
      ref={wrapperRef}
      className="project-sticky"
      style={{
        zIndex: index + 1,
        '--stack-offset': `calc(${index} * var(--stack-step))`,
      }}
    >
      <article ref={cardRef} className={`project-card project-card--${project.id} group`}>
        <button
          type="button"
          onClick={() => {
            const plateRect = plateImageRef.current?.getBoundingClientRect();
            onClick(
              plateRect && plateRect.width > 0
                ? plateRect
                : cardRef.current?.getBoundingClientRect() ?? null
            );
          }}
          aria-haspopup="dialog"
          aria-label={`View case study: ${project.title}`}
          className="project-card__hit"
        />

        <div className="project-card__media" aria-hidden="true">
          {backdropImage && (
            <img
              src={backdropSrc}
              alt=""
              loading="lazy"
              decoding="async"
            />
          )}
        </div>
        <div className="project-card__scrim" aria-hidden="true" />

        <div className="project-card__art" aria-hidden="true">
          <div className="project-card__dossier">
            <figure className="project-card__plate">
              {plateImage && (
                <img
                  ref={plateImageRef}
                  src={plateImage.src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  style={{ objectPosition: coverPosition }}
                />
              )}
              <figcaption>
                <span className="project-card__plate-dot" />
                <span>{art.plate}</span>
                <span className="project-card__plate-index">{art.index} / 02</span>
              </figcaption>
            </figure>

            <dl className="project-card__specs">
              {project.specs.slice(0, 3).map((spec) => (
                <div key={spec.label}>
                  <dt>{spec.label}</dt>
                  <dd>{spec.value}</dd>
                </div>
              ))}
            </dl>
          </div>

          <span className="project-card__ghost">{art.ghost}</span>

          <div className="project-card__kicker">
            <span className="project-card__kicker-dot" />
            <span>{art.kicker}</span>
            <span className="project-card__kicker-rule" />
            <span className="project-card__kicker-meta">{art.meta}</span>
          </div>

          <div className="project-card__readout">
            <span>{art.readout}</span>
            <span className="project-card__readout-rule" />
            <span>{art.index} / 02</span>
          </div>
        </div>

        <div className="project-card__status" aria-hidden="true">
          <span className={`project-card__status-dot ${project.status === 'Completed' ? 'is-live' : 'is-wip'}`} />
          {project.status}
        </div>

        <div className="project-card__panel pointer-events-none">
          <p className="project-card__eyebrow">
            <span className="project-card__icon"><Icon size={13} /></span>
            <span>{project.category}</span>
            <span aria-hidden="true">·</span>
            <span>{project.year}</span>
          </p>
          <h3 className="project-card__title">{project.title}</h3>
          <p className="project-card__subtitle">{project.subtitle}</p>
          <div className="project-card__tags">
            {project.tags.slice(0, 4).map((tag) => (
              <span key={tag}>{tag}</span>
            ))}
          </div>
          <span className="project-card__cta">
            View case study <ArrowUpRight size={14} />
          </span>
        </div>
      </article>
    </div>
  );
};

const parseObjectPosition = (position = '50% 50%') => {
  const [x, y] = position.split(/\s+/);
  const px = Number.parseFloat(x);
  const py = Number.parseFloat(y);
  return {
    x: Number.isFinite(px) ? Math.min(1, Math.max(0, px / 100)) : 0.5,
    y: Number.isFinite(py) ? Math.min(1, Math.max(0, py / 100)) : 0.5,
  };
};

const measureMorph = (originRect, heroRect, naturalWidth, naturalHeight, objectPosition) => {
  if (!originRect || !heroRect || !naturalWidth || !naturalHeight) return null;

  const union = {
    top: Math.min(originRect.top, heroRect.top),
    left: Math.min(originRect.left, heroRect.left),
    right: Math.max(originRect.right, heroRect.right),
    bottom: Math.max(originRect.bottom, heroRect.bottom),
  };
  union.width = union.right - union.left;
  union.height = union.bottom - union.top;
  if (union.width <= 0 || union.height <= 0) return null;

  const plate = {
    top: originRect.top - union.top,
    left: originRect.left - union.left,
    width: originRect.width,
    height: originRect.height,
  };
  const hero = {
    top: heroRect.top - union.top,
    left: heroRect.left - union.left,
    width: heroRect.width,
    height: heroRect.height,
  };

  const anchor = parseObjectPosition(objectPosition);
  const plateScale = Math.max(plate.width / naturalWidth, plate.height / naturalHeight);
  const plateArtWidth = naturalWidth * plateScale;
  const plateArtHeight = naturalHeight * plateScale;
  const plateOffsetX = (plate.width - plateArtWidth) * anchor.x;
  const plateOffsetY = (plate.height - plateArtHeight) * anchor.y;

  const heroScale = Math.max(hero.width / naturalWidth, hero.height / naturalHeight);
  const heroArtWidth = naturalWidth * heroScale;
  const heroArtHeight = naturalHeight * heroScale;
  const heroOffsetX = (hero.width - heroArtWidth) * anchor.x;
  const heroOffsetY = (hero.height - heroArtHeight) * anchor.y;

  const scale = plateScale / heroScale;

  return {
    union,
    hero,
    art: { left: heroOffsetX, top: heroOffsetY, width: heroArtWidth, height: heroArtHeight },
    media: {
      x: plate.left + plateOffsetX - hero.left - scale * heroOffsetX,
      y: plate.top + plateOffsetY - hero.top - scale * heroOffsetY,
      scale,
    },
    startClip: `inset(${plate.top}px ${union.width - plate.left - plate.width}px ${union.height - plate.top - plate.height
      }px ${plate.left}px round 8px 8px 8px 8px)`,
    endClip: `inset(${hero.top}px ${union.width - hero.left - hero.width}px ${union.height - hero.top - hero.height
      }px ${hero.left}px round 16px 16px 0px 0px)`,
  };
};

const morphScrimBackground = (hero) => (
  `linear-gradient(180deg, rgba(5, 5, 6, 0.38) ${hero.top}px, rgba(5, 5, 6, 0) ${hero.top + hero.height * 0.3
  }px), linear-gradient(180deg, rgba(10, 10, 11, 0) ${hero.top + hero.height * 0.4
  }px, rgba(10, 10, 11, 0.6) ${hero.top + hero.height * 0.74}px, #0a0a0b ${hero.top + hero.height
  }px)`
);

const ProjectModal = ({ project, originRect, onClose }) => {
  const panelRef = useRef(null);
  const frameRef = useRef(null);
  const backdropRef = useRef(null);
  const morphRef = useRef(null);
  const morphHeroRef = useRef(null);
  const morphMediaRef = useRef(null);
  const heroRef = useRef(null);
  const heroMediaRef = useRef(null);
  const heroContentRef = useRef(null);
  const closeRef = useRef(null);
  const previousFocus = useRef(null);
  const closeHandlerRef = useRef(() => { });
  const openTimelineRef = useRef(null);
  const closeTimelineRef = useRef(null);
  const closingRef = useRef(false);

  const cover = projectCover(project);
  const coverPosition = projectCoverPosition(project);
  const gallery = cover
    ? project.images.filter((image) => image.src !== cover.src)
    : project.images;

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const frame = frameRef.current;
    const backdrop = backdropRef.current;
    const morph = morphRef.current;
    const hero = heroRef.current;
    if (!panel || !frame || !backdrop || !morph || !hero) return undefined;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const heroMedia = heroMediaRef.current;
    const heroContent = heroContentRef.current;
    const reveals = panel.querySelectorAll('.modal-reveal');
    const morphScrim = morph.querySelector('.modal-morph__scrim');

    if (reduceMotion) {
      gsap.set([backdrop, frame, heroMedia].filter(Boolean), { opacity: 1 });
      gsap.set(reveals, { opacity: 1, y: 0 });
      if (heroContent) gsap.set(heroContent.children, { opacity: 1, y: 0 });
      gsap.set(morph, { display: 'none' });
      return undefined;
    }

    gsap.set(backdrop, { opacity: 0 });
    gsap.set(frame, { opacity: 0 });
    if (heroMedia) gsap.set(heroMedia, { opacity: 0 });
    if (morphScrim) gsap.set(morphScrim, { opacity: 0 });
    gsap.set(reveals, { opacity: 0, y: 10 });
    if (heroContent) gsap.set(heroContent.children, { opacity: 0, y: 10 });

    if (!originRect) {
      const tl = gsap.timeline({
        onComplete: () => gsap.set(frame, { clearProps: 'opacity' }),
      });
      openTimelineRef.current = tl;
      tl.to(backdrop, { opacity: 1, duration: 0.7, ease: 'expo.inOut' }, 0)
        .to(frame, { opacity: 1, duration: 0.5, ease: 'expo.out' }, 0.1)
        .to(heroMedia, { opacity: 1, duration: 0.5, ease: 'expo.out' }, 0.15)
        .to(heroContent ? heroContent.children : [], {
          opacity: 1,
          y: 0,
          duration: 0.65,
          stagger: 0.025,
          ease: 'expo.out',
        }, 0.2)
        .to(reveals, {
          opacity: 1,
          y: 0,
          duration: 0.6,
          stagger: 0.025,
          ease: 'expo.out',
        }, 0.25);
      gsap.set(morph, { display: 'none' });
      return () => tl.kill();
    }

    const heroRect = hero.getBoundingClientRect();
    const morphHero = morphHeroRef.current;
    const morphMedia = morphMediaRef.current;
    const morphImage = morphMedia?.querySelector('img');
    const geometry = measureMorph(
      originRect,
      heroRect,
      morphImage?.naturalWidth,
      morphImage?.naturalHeight,
      coverPosition
    );

    if (!morphHero || !morphMedia || !morphImage || !geometry) {
      const tl = gsap.timeline({
        onComplete: () => gsap.set(frame, { clearProps: 'opacity' }),
      });
      openTimelineRef.current = tl;
      tl.to(backdrop, { opacity: 1, duration: 0.45, ease: 'power2.out' }, 0)
        .to(frame, { opacity: 1, duration: 0.36, ease: 'power2.out' }, 0.04)
        .to(heroMedia, { opacity: 1, duration: 0.3, ease: 'power1.inOut' }, 0.1)
        .to(heroContent ? heroContent.children : [], {
          opacity: 1,
          y: 0,
          duration: 0.45,
          stagger: 0.012,
          ease: 'power3.out',
        }, 0.15)
        .to(reveals, {
          opacity: 1,
          y: 0,
          duration: 0.42,
          stagger: 0.012,
          ease: 'power3.out',
        }, 0.2);
      gsap.set(morph, { display: 'none' });
      return () => tl.kill();
    }

    gsap.set(morph, {
      display: 'block',
      top: geometry.union.top,
      left: geometry.union.left,
      width: geometry.union.width,
      height: geometry.union.height,
      borderRadius: 0,
      opacity: 1,
      clipPath: geometry.startClip,
    });
    gsap.set(morphHero, {
      top: geometry.hero.top,
      left: geometry.hero.left,
      width: geometry.hero.width,
      height: geometry.hero.height,
    });
    gsap.set(morphImage, {
      position: 'absolute',
      left: geometry.art.left,
      top: geometry.art.top,
      width: geometry.art.width,
      height: geometry.art.height,
      maxWidth: 'none',
    });
    gsap.set(morphMedia, {
      x: geometry.media.x,
      y: geometry.media.y,
      scale: geometry.media.scale,
      transformOrigin: '0 0',
    });
    if (morphScrim) {
      gsap.set(morphScrim, {
        opacity: 0,
        background: morphScrimBackground(geometry.hero),
      });
    }

    const tl = gsap.timeline({
      onComplete: () => {
        gsap.set(morph, { display: 'none' });
        gsap.set(frame, { clearProps: 'opacity' });
      },
    });
    openTimelineRef.current = tl;

    tl.to(backdrop, { opacity: 1, duration: 0.45, ease: 'power2.out' }, 0)
      .to(morph, {
        clipPath: geometry.endClip,
        duration: 0.58,
        ease: 'power3.out',
      }, 0)
      .to(morphMedia, {
        x: 0,
        y: 0,
        scale: 1,
        duration: 0.58,
        ease: 'power3.out',
      }, 0)
      .to(frame, { opacity: 1, duration: 0.36, ease: 'power2.out' }, 0.1)
      .to(morphScrim, { opacity: 1, duration: 0.28, ease: 'power1.out' }, 0.06)
      .to(heroMedia, { opacity: 1, duration: 0.18, ease: 'power1.inOut' }, 0.44)
      .to(morph, { opacity: 0, duration: 0.18, ease: 'power1.inOut' }, 0.52)
      .to(heroContent ? heroContent.children : [], {
        opacity: 1,
        y: 0,
        duration: 0.45,
        stagger: 0.012,
        ease: 'power3.out',
      }, 0.5)
      .to(reveals, {
        opacity: 1,
        y: 0,
        duration: 0.42,
        stagger: 0.012,
        ease: 'power3.out',
      }, 0.56);

    return () => tl.kill();
  }, [originRect, coverPosition]);

  useEffect(() => {
    previousFocus.current = document.activeElement;
    const root = document.documentElement;
    const previousRootOverflow = root.style.overflow;
    root.style.overflow = 'hidden';
    window.__lenis?.stop();
    closeRef.current?.focus();

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeHandlerRef.current?.();
        return;
      }

      if (event.key !== 'Tab') return;
      const focusable = frameRef.current?.querySelectorAll(
        'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable || focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      root.style.overflow = previousRootOverflow;
      window.__lenis?.start();
      if (previousFocus.current instanceof HTMLElement) {
        previousFocus.current.focus();
      }
    };
  }, []);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    openTimelineRef.current?.kill();

    const panel = panelRef.current;
    const frame = frameRef.current;
    const backdrop = backdropRef.current;
    const morph = morphRef.current;
    const hero = heroRef.current;
    const heroMedia = heroMediaRef.current;
    const heroContent = heroContentRef.current;
    const reveals = panel.querySelectorAll('.modal-reveal');
    const morphScrim = morph.querySelector('.modal-morph__scrim');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!panel || !frame || !backdrop || !morph || !hero || reduceMotion) {
      onClose();
      return;
    }

    const frameRect = frame.getBoundingClientRect();
    const heroRect = hero.getBoundingClientRect();
    const heroIsVisible = Boolean(originRect)
      && panel.scrollTop < 16
      && heroRect.bottom > frameRect.top + 8;

    if (!heroIsVisible) {
      gsap.set(frame, { transformOrigin: 'center center' });
      const tl = gsap.timeline({ onComplete: onClose });
      closeTimelineRef.current = tl;
      tl.to(frame, { opacity: 0, scale: 0.98, duration: 0.4, ease: 'expo.in' }, 0)
        .to(backdrop, { opacity: 0, duration: 0.45, ease: 'expo.in' }, 0.05);
      return;
    }

    const morphHero = morphHeroRef.current;
    const morphMedia = morphMediaRef.current;
    const morphImage = morphMedia?.querySelector('img');
    const geometry = measureMorph(
      originRect,
      heroRect,
      morphImage?.naturalWidth,
      morphImage?.naturalHeight,
      coverPosition
    );

    if (!morphHero || !morphMedia || !morphImage || !geometry) {
      gsap.set(frame, { transformOrigin: 'center center' });
      const tl = gsap.timeline({ onComplete: onClose });
      closeTimelineRef.current = tl;
      tl.to(frame, { opacity: 0, scale: 0.98, duration: 0.4, ease: 'expo.in' }, 0)
        .to(backdrop, { opacity: 0, duration: 0.45, ease: 'expo.in' }, 0.05);
      return;
    }

    gsap.set(morph, {
      display: 'block',
      top: geometry.union.top,
      left: geometry.union.left,
      width: geometry.union.width,
      height: geometry.union.height,
      borderRadius: 0,
      opacity: 1,
      clipPath: geometry.endClip,
    });
    gsap.set(morphHero, {
      top: geometry.hero.top,
      left: geometry.hero.left,
      width: geometry.hero.width,
      height: geometry.hero.height,
    });
    gsap.set(morphImage, {
      position: 'absolute',
      left: geometry.art.left,
      top: geometry.art.top,
      width: geometry.art.width,
      height: geometry.art.height,
      maxWidth: 'none',
    });
    gsap.set(morphMedia, {
      x: 0,
      y: 0,
      scale: 1,
      transformOrigin: '0 0',
    });
    if (morphScrim) {
      gsap.set(morphScrim, {
        opacity: 1,
        background: morphScrimBackground(geometry.hero),
      });
    }

    const tl = gsap.timeline({ onComplete: onClose });
    closeTimelineRef.current = tl;
    tl.to([heroContent?.children, reveals].flat().filter(Boolean), {
      opacity: 0,
      y: -8,
      duration: 0.18,
      stagger: 0.01,
      ease: 'power2.in',
    }, 0)
      .to(heroMedia, { opacity: 0, duration: 0.16, ease: 'power2.in' }, 0.02)
      .to(frame, { opacity: 0, duration: 0.24, ease: 'power2.in' }, 0.04)
      .to(morph, {
        clipPath: geometry.startClip,
        duration: 0.62,
        ease: 'power2.inOut',
      }, 0.06)
      .to(morphMedia, {
        x: geometry.media.x,
        y: geometry.media.y,
        scale: geometry.media.scale,
        duration: 0.62,
        ease: 'power2.inOut',
      }, 0.06)
      .to(backdrop, { opacity: 0, duration: 0.32, ease: 'power2.in' }, 0.42)
      .to(morph, { opacity: 0, duration: 0.12, ease: 'power1.in' }, 0.64);
  }, [originRect, onClose, coverPosition]);

  useEffect(() => {
    closeHandlerRef.current = requestClose;
  }, [requestClose]);

  useEffect(() => () => {
    closeTimelineRef.current?.kill();
  }, []);

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`project-${project.id}-title`}
    >
      <div
        ref={backdropRef}
        className="absolute inset-0 bg-black/85"
        onClick={requestClose}
        aria-hidden="true"
      />

      <div ref={frameRef} className="modal-frame relative z-10 w-full max-w-5xl">
        <div
          ref={panelRef}
          data-lenis-prevent
          className="modal-scroll w-full max-h-[calc(100dvh-2rem)] sm:max-h-[90vh] overflow-y-auto overscroll-contain touch-pan-y rounded-2xl border border-white/10 bg-[#0A0A0A] shadow-2xl"
          style={{ WebkitOverflowScrolling: 'touch' }}
        >
          <div ref={heroRef} className="modal-hero relative isolate overflow-hidden">
            {cover && (
              <img
                ref={heroMediaRef}
                src={cover.src}
                alt={cover.alt}
                style={{ objectPosition: coverPosition }}
                className="absolute inset-0 h-full w-full object-cover"
              />
            )}
            <div className="modal-hero__veil" aria-hidden="true" />

            <div
              ref={heroContentRef}
              className="relative z-10 flex h-full flex-col justify-end gap-3 p-6 sm:p-8 md:p-10"
            >
              <p className="text-[10px] font-mono uppercase tracking-[0.22em] text-zinc-300">
                Case study
              </p>
              <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono uppercase tracking-[0.18em] text-zinc-300">
                <span>{project.category}</span>
                <span aria-hidden="true">·</span>
                <span>{project.year}</span>
                <span className="rounded-full border border-white/15 bg-black/40 px-2.5 py-1 text-zinc-200">
                  {project.status}
                </span>
              </div>
              <h3
                id={`project-${project.id}-title`}
                className="max-w-3xl text-3xl font-bold tracking-tight text-white sm:text-4xl md:text-5xl"
              >
                {project.title}
              </h3>
              <p className="max-w-2xl text-base text-zinc-300 sm:text-lg">{project.subtitle}</p>
            </div>
          </div>

          <div className="modal-body px-6 py-8 sm:px-8 md:px-10 md:py-10">
            <p className="modal-reveal max-w-3xl text-base leading-relaxed text-zinc-300 md:text-lg">
              {project.desc}
            </p>

            <div className="mt-8 grid gap-10 lg:grid-cols-[minmax(0,1fr)_280px] lg:gap-12">
              <div className="min-w-0">
                {gallery.length > 0 && (
                  <div
                    className={`modal-reveal ${gallery.length === 1 ? 'space-y-3' : 'grid gap-4 sm:grid-cols-2'
                      }`}
                  >
                    {gallery.map((image) => (
                      <figure
                        key={image.src}
                        className={gallery.length === 1 ? 'text-center' : 'overflow-hidden rounded-xl border border-white/10 bg-black'}
                      >
                        <div
                          className={
                            gallery.length === 1
                              ? 'mx-auto w-fit max-w-full overflow-hidden rounded-xl border border-white/10 bg-black'
                              : ''
                          }
                        >
                          <img
                            src={image.src}
                            alt={image.alt}
                            loading="lazy"
                            decoding="async"
                            className={
                              gallery.length === 1
                                ? 'block h-auto max-h-[440px] w-auto max-w-full'
                                : 'block h-auto w-full'
                            }
                          />
                        </div>
                        <figcaption
                          className={
                            gallery.length === 1
                              ? 'mx-auto mt-3 max-w-md text-xs leading-relaxed text-zinc-400'
                              : 'border-t border-white/5 px-4 py-3 text-xs text-zinc-400'
                          }
                        >
                          {image.caption}
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                )}

                <div className="mt-10 space-y-6">
                  {project.sections.map((section) => (
                    <div key={section.title} className="modal-reveal">
                      <h4 className="text-sm font-semibold uppercase tracking-[0.08em] text-white">
                        {section.title}
                      </h4>
                      <p className="mt-2 text-sm leading-relaxed text-zinc-400 md:text-base">
                        {section.body}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              <aside className="modal-reveal space-y-8 lg:border-l lg:border-white/5 lg:pl-8">
                <div>
                  <p className="text-[10px] font-mono uppercase tracking-[0.2em] text-zinc-500">
                    Specifications
                  </p>
                  <dl className="mt-4 divide-y divide-white/5 border-y border-white/5">
                    {project.specs.map((spec) => (
                      <div key={spec.label} className="py-3">
                        <dt className="text-[10px] font-mono uppercase tracking-[0.15em] text-zinc-500">
                          {spec.label}
                        </dt>
                        <dd className="mt-1 text-sm leading-snug text-zinc-200">{spec.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>

                <div>
                  <p className="text-[10px] font-mono uppercase tracking-[0.2em] text-zinc-500">Stack</p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {project.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-white/5 bg-white/5 px-2 py-1 text-xs font-medium text-zinc-400"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                {project.repo && (
                  <a
                    href={project.repo}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-full items-center justify-center gap-2 rounded-full border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                  >
                    <Github size={16} />
                    View source
                    <ArrowUpRight size={14} className="text-zinc-400" />
                  </a>
                )}

                <p className="border-t border-white/5 pt-4 text-xs leading-relaxed text-zinc-500">
                  {project.note}
                </p>
              </aside>
            </div>
          </div>
        </div>

        <button
          ref={closeRef}
          type="button"
          onClick={requestClose}
          aria-label="Close project details"
          className="absolute -right-2 -top-2 lg:-right-3 lg:-top-3 z-20 rounded-full border border-white/15 bg-black/80 p-3 lg:p-2.5 text-zinc-300 shadow-[0_12px_30px_-10px_rgba(0,0,0,0.9)] backdrop-blur-md transition-colors hover:bg-white hover:text-black focus:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <X size={20} />
        </button>
      </div>

      <div ref={morphRef} className="modal-morph" aria-hidden="true" style={{ display: 'none' }}>
        <div ref={morphHeroRef} className="modal-morph__hero">
          <div ref={morphMediaRef} className="modal-morph__media">
            {cover && <img src={cover.src} alt="" />}
          </div>
        </div>
        <span className="modal-morph__scrim" aria-hidden="true" />
      </div>
    </div>,
    document.body
  );
};

const getProjectFromHash = () => {
  if (typeof window === 'undefined') return null;
  const match = window.location.hash.match(/^#\/work\/([^/?#]+)/);
  if (!match) return null;
  return projects.find((project) => project.id === match[1]) ?? null;
};

const Projects = () => {
  const [activeProject, setActiveProject] = useState(() => getProjectFromHash());
  const [modalOrigin, setModalOrigin] = useState(null);
  const returnHashRef = useRef('');
  const sectionRef = useRef(null);
  const underlineRef = useRef(null);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const ctx = gsap.context(() => {
      if (reduceMotion) {
        gsap.set(underlineRef.current, { scaleX: 1 });
      } else {
        const lines = section.querySelectorAll('.projects-headline-line > span');
        gsap.set(lines, { yPercent: 110 });

        const tl = gsap.timeline({
          scrollTrigger: {
            trigger: section,
            start: 'top 78%',
            once: true,
          },
        });

        tl.from('.projects-eyebrow', { opacity: 0, y: 10, duration: 0.5, ease: 'power2.out' })
          .to(lines, { yPercent: 0, duration: 1, stagger: 0.1, ease: 'power4.out' }, 0.08)
          .from('.projects-aside', { opacity: 0, y: 18, duration: 0.6, ease: 'power2.out' }, 0.4)
          .to(underlineRef.current, { scaleX: 1, duration: 0.9, ease: 'power3.out' }, 0.15);
      }
    }, section);

    const syncFromUrl = () => setActiveProject(getProjectFromHash());
    window.addEventListener('popstate', syncFromUrl);
    window.addEventListener('hashchange', syncFromUrl);
    return () => {
      window.removeEventListener('popstate', syncFromUrl);
      window.removeEventListener('hashchange', syncFromUrl);
      ctx.revert();
    };
  }, []);

  const openProject = (project, originRect = null) => {
    if (project.id === activeProject?.id) return;
    const currentHash = window.location.hash;
    if (!currentHash.startsWith('#/work/')) {
      returnHashRef.current = currentHash;
    }
    window.history.pushState(null, '', `#/work/${project.id}`);
    setModalOrigin(originRect);
    setActiveProject(project);
  };

  const closeProject = () => {
    setActiveProject(null);
    setModalOrigin(null);
    window.history.replaceState(
      null,
      '',
      window.location.pathname + window.location.search + returnHashRef.current
    );
  };

  return (
    <section
      ref={sectionRef}
      id="projects"
      className="scroll-mt-24 border-t border-white/5 bg-black py-20 md:py-28"
    >
      <div className="shell">
        <div className="mb-10 flex flex-col gap-6 md:mb-14 md:flex-row md:items-end md:justify-between md:gap-12">
          <div className="min-w-0">
            <div className="projects-eyebrow flex items-center gap-3">
              <span
                className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.7)]"
                aria-hidden="true"
              />
              <p className="font-mono text-[10px] uppercase tracking-[0.24em] text-zinc-400 md:text-[11px]">
                Selected Work
              </p>
              <div className="h-px w-16 overflow-hidden bg-white/10 sm:w-24" aria-hidden="true">
                <div
                  ref={underlineRef}
                  className="h-full w-full origin-left scale-x-0 bg-gradient-to-r from-blue-500 via-violet-500 to-red-500"
                />
              </div>
            </div>

            <h2 className="projects-headline mt-5 font-bold tracking-[-0.04em] text-white">
              <span className="sr-only">Selected Work: </span>
              <span className="projects-headline-line block overflow-hidden pb-1">
                <span className="block">From idea to board.</span>
              </span>{' '}
              <span className="projects-headline-line block overflow-hidden pb-1">
                <span className="block text-zinc-500">Built to last.</span>
              </span>
            </h2>
          </div>

          <div className="projects-aside flex shrink-0 flex-col gap-3 md:items-end md:pb-2 md:text-right">
            <p className="max-w-[22rem] text-sm leading-relaxed text-zinc-400">
              Two builds from the bench — embedded firmware, sensors, and a custom PCB.
            </p>
            <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-600">
              {String(projects.length).padStart(2, '0')} case studies
            </span>
          </div>
        </div>

        <div className="project-stack">
          {projects.map((project, index) => (
            <React.Fragment key={project.id}>
              {index > 0 && <div className="project-stack__gap" aria-hidden="true" />}
              <ProjectCard
                project={project}
                index={index}
                hasNext={index < projects.length - 1}
                onClick={(originRect) => openProject(project, originRect)}
              />
            </React.Fragment>
          ))}
          <div className="project-stack__tail" aria-hidden="true" />
        </div>
      </div>

      {activeProject && (
        <ProjectModal
          project={activeProject}
          originRect={modalOrigin}
          onClose={closeProject}
        />
      )}
    </section>
  );
};

const Experience = () => {
  const sectionRef = useRef(null);
  const lineRef = useRef(null);

  useEffect(() => {
    const ctx = gsap.context(() => {
      gsap.fromTo(
        lineRef.current,
        { scaleY: 0, origin: 'top' },
        {
          scaleY: 1,
          duration: 1.2,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: sectionRef.current,
            start: 'top 70%',
            once: true,
          },
        }
      );

      gsap.fromTo(
        sectionRef.current?.querySelectorAll('.tl-item'),
        { opacity: 0, y: 30 },
        {
          opacity: 1,
          y: 0,
          stagger: 0.2,
          duration: 0.7,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: sectionRef.current,
            start: 'top 75%',
            once: true,
          },
        }
      );
    }, sectionRef);

    return () => ctx.revert();
  }, []);

  return (
    <section ref={sectionRef} id="experience" className="scroll-mt-24 border-t border-white/5 bg-black py-20 md:py-28">
      <div className="shell grid gap-10 lg:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] xl:gap-16">
        <div className="lg:sticky lg:top-28 lg:self-start">
          <SectionEyebrow tone="violet">Experience</SectionEyebrow>
          <ScrollWordReveal className="mt-5 text-3xl font-bold tracking-tight md:text-4xl lg:text-[2.75rem] lg:leading-[1.05]">Work History</ScrollWordReveal>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-zinc-500 md:text-[15px]">
            Hands-on builds from schematic capture and PCB layout through firmware bring-up and testing.
          </p>
        </div>

        <div className="relative ml-3 space-y-12 border-l border-zinc-800 lg:ml-0 lg:pt-1">
          <div ref={lineRef} className="absolute -left-[2px] top-0 bottom-0 w-[2px] bg-gradient-to-b from-transparent via-zinc-600 to-transparent origin-top scale-y-0" />
          {[
            {
              role: "Independent Hardware & Firmware Projects",
              company: "Self-Initiated Builds",
              period: "2024 — Present",
              desc: "Designing and building embedded systems end-to-end: ESP32 sensor nodes, custom KiCad PCBs, sensor bring-up, and C/C++ firmware. Recent builds include an environmental data logger and a NE555/ESP32 PWM analyzer."
            },
          ].map((job, i) => (
            <ScrollReveal key={i} delay={i * 100}>
              <div className="tl-item group relative pl-8 md:pl-12">
                <div className="absolute -left-[5px] top-2.5 h-2.5 w-2.5 rounded-full border border-zinc-600 bg-black ring-4 ring-black transition-all duration-300 group-hover:scale-125 group-hover:border-white" />

                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <h3 className="text-2xl font-bold tracking-tight text-zinc-100 md:text-3xl">{job.role}</h3>
                    <p className="mt-2 text-sm font-medium text-blue-400 md:text-base">{job.company}</p>
                  </div>
                  <span className="mt-1 w-fit shrink-0 rounded-full border border-white/10 bg-zinc-900/70 px-3 py-1 font-mono text-[11px] text-zinc-300 sm:mt-0">{job.period}</span>
                </div>

                <p className="mt-5 max-w-2xl text-sm leading-relaxed text-zinc-400 md:text-base">{job.desc}</p>
              </div>
            </ScrollReveal>
          ))}
        </div>
      </div>
    </section>
  );
};

const Education = () => {
  const sectionRef = useRef(null);
  const lineRef = useRef(null);

  useEffect(() => {
    const ctx = gsap.context(() => {
      gsap.fromTo(
        lineRef.current,
        { scaleY: 0, origin: 'top' },
        {
          scaleY: 1,
          duration: 1.2,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: sectionRef.current,
            start: 'top 70%',
            once: true,
          },
        }
      );

      gsap.fromTo(
        sectionRef.current?.querySelectorAll('.edu-item'),
        { opacity: 0, y: 30 },
        {
          opacity: 1,
          y: 0,
          stagger: 0.2,
          duration: 0.7,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: sectionRef.current,
            start: 'top 75%',
            once: true,
          },
        }
      );
    }, sectionRef);

    return () => ctx.revert();
  }, []);

  return (
    <section ref={sectionRef} id="education" className="scroll-mt-24 border-t border-white/5 bg-black py-20 md:py-28">
      <div className="shell grid gap-10 lg:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] xl:gap-16">
        <div className="lg:sticky lg:top-28 lg:self-start">
          <SectionEyebrow tone="amber">Education</SectionEyebrow>
          <ScrollWordReveal className="mt-5 text-3xl font-bold tracking-tight md:text-4xl lg:text-[2.75rem] lg:leading-[1.05]">Education</ScrollWordReveal>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-zinc-500 md:text-[15px]">
            Academic foundation in electronics, embedded programming, and engineering fundamentals.
          </p>
        </div>

        <div className="relative ml-3 space-y-10 border-l border-zinc-800 lg:ml-0 lg:pt-1">
          <div ref={lineRef} className="absolute -left-[2px] top-0 bottom-0 w-[2px] bg-gradient-to-b from-transparent via-zinc-600 to-transparent origin-top scale-y-0" />
          <ScrollReveal delay={100}>
            <div className="edu-item group relative pl-8 md:pl-12">
              <div className="absolute -left-[5px] top-3 h-2.5 w-2.5 rounded-full border border-zinc-600 bg-black ring-4 ring-black transition-all duration-300 group-hover:scale-125 group-hover:border-blue-500" />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h3 className="text-xl font-bold tracking-tight text-white md:text-2xl">Bachelor of Technology</h3>
                  <p className="mt-1.5 text-sm font-medium text-blue-400 md:text-base">Electronics Engineering</p>
                </div>
                <span className="mt-1 w-fit shrink-0 rounded-full border border-blue-500/20 bg-blue-500/10 px-3 py-1 font-mono text-[11px] text-blue-300 sm:mt-0">2025 - Present</span>
              </div>
              <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400 md:text-base">Focusing on core electronics, embedded programming, and hardware fundamentals.</p>
            </div>
          </ScrollReveal>

          <ScrollReveal delay={200}>
            <div className="edu-item group relative pl-8 md:pl-12">
              <div className="absolute -left-[5px] top-2.5 h-2.5 w-2.5 rounded-full border border-zinc-600 bg-black ring-4 ring-black transition-all duration-300 group-hover:scale-125 group-hover:border-white" />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <h3 className="text-lg font-bold tracking-tight text-zinc-200 md:text-xl">Higher Secondary</h3>
                <span className="w-fit shrink-0 rounded-full border border-white/5 bg-zinc-900 px-3 py-1 font-mono text-[11px] text-zinc-400">2022 - 2024</span>
              </div>
            </div>
          </ScrollReveal>

          <ScrollReveal delay={300}>
            <div className="edu-item group relative pl-8 md:pl-12">
              <div className="absolute -left-[5px] top-2.5 h-2.5 w-2.5 rounded-full border border-zinc-600 bg-black ring-4 ring-black transition-all duration-300 group-hover:scale-125 group-hover:border-green-500" />
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <h3 className="text-lg font-bold tracking-tight text-zinc-200 md:text-xl">Secondary School</h3>
                <span className="w-fit shrink-0 rounded-full border border-white/5 bg-zinc-900 px-3 py-1 font-mono text-[11px] text-zinc-400">2021 - 2022</span>
              </div>
            </div>
          </ScrollReveal>
        </div>
      </div>
    </section>
  );
};

const FavoriteTools = () => {
  const sectionRef = useRef(null);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;

    const images = section.querySelectorAll('img');
    for (const image of images) {
      if (typeof image.decode === 'function') {
        image.decode().catch(() => { });
      }
    }
    return undefined;
  }, []);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;

    const mm = gsap.matchMedia();

    mm.add('(prefers-reduced-motion: no-preference)', () => {
      const stage = section.querySelector('.tools-stage');
      const frontDeck = section.querySelector('.tools-deck--front');
      const backDeck = section.querySelector('.tools-deck--back');
      if (!stage || !frontDeck || !backDeck) return undefined;

      const frontSlots = [...frontDeck.querySelectorAll('.tools-slot')];
      const backSlots = [...backDeck.querySelectorAll('.tools-slot')];
      const flipSlot = frontSlots[frontSlots.length - 1];
      const coverSlot = backSlots[backSlots.length - 1];
      const flipper = flipSlot?.querySelector('.tool-flip__inner');
      const header = section.querySelector('.tools-header');
      const outro = section.querySelector('.tools-outro');
      const glow = section.querySelector('.tools-glow');
      const frontSubtitle = section.querySelector('.tools-subtitle--front');
      const backSubtitle = section.querySelector('.tools-subtitle--back');
      if (!flipper || !header || !outro || !glow) return undefined;

      const frontBodies = frontSlots.map((slot) => slot.querySelector('.tool-card__body'));
      const backBodies = backSlots.map((slot) => slot.querySelector('.tool-card__body'));

      let frontAngle = 4;
      let backAngle = 5.2;
      const FRONT_REVEAL_END = 0.3;
      const FRONT_COLLAPSE_END = 0.35;
      const FLIP_END = 0.45;
      const BACK_REVEAL_END = 0.75;
      const BACK_COLLAPSE_END = 0.8;
      const OUTRO_END = 0.94;
      const RADIUS_FACTOR = 1.5;
      const TOP_Z = 100;
      const COVER_Z = TOP_Z + 20;

      let radius = 0;
      let frontRevealed = 0;
      let backRevealed = 0;
      let phase = '';
      let bounce = null;

      const clamp01 = (value) => Math.min(1, Math.max(0, value));
      const easeInCubic = (value) => value * value * value;

      const slotTarget = (index, count, angle, fan) => {
        const half = (Math.max(count - 1, 0) * angle) / 2;
        const theta = (index * angle - half) * fan;
        const radians = (theta * Math.PI) / 180;
        return {
          x: Math.sin(radians) * radius,
          y: (1 - Math.cos(radians)) * radius,
          rotation: theta,
        };
      };

      const placeSlots = (slots, count, angle, fan, { animate = false } = {}) => {
        slots.forEach((slot, index) => {
          if (index >= count) return;
          const target = slotTarget(index, count, angle, fan);
          if (animate) {
            gsap.to(slot, {
              ...target,
              scale: 1,
              duration: 0.5,
              ease: 'elastic.out(0.6, 0.3)',
              overwrite: 'auto',
            });
          } else {
            gsap.set(slot, { ...target, scale: 1 });
          }
        });
      };

      const revealTo = (slots, nextIndex, currentIndex, angle, { immediate = false } = {}) => {
        for (let index = slots.length - 1; index > nextIndex; index -= 1) {
          slots[index]?.classList.remove('is-visible');
        }

        if (nextIndex > currentIndex) {
          for (let index = currentIndex + 1; index <= nextIndex; index += 1) {
            const slot = slots[index];
            if (!slot) continue;
            if (!immediate) {
              gsap.set(slot, slotTarget(index, currentIndex + 1, angle, 1));
            }
            slot.classList.add('is-visible');
            if (!immediate) gsap.set(slot, { scale: 0.94 });
          }
        }

        for (let index = 0; index <= nextIndex; index += 1) {
          slots[index]?.classList.add('is-visible');
        }

        placeSlots(slots, nextIndex + 1, angle, 1, { animate: !immediate });
        return nextIndex;
      };

      const setOutro = (progress) => {
        const t = clamp01((progress - BACK_COLLAPSE_END) / (OUTRO_END - BACK_COLLAPSE_END));
        const eased = 1 - (1 - t) ** 2;
        gsap.set(outro, { autoAlpha: eased });
        gsap.set(glow, { autoAlpha: easeInCubic(t) });
        gsap.set(coverSlot, { scale: 1 + 0.04 * eased });
      };

      const cancelBounce = () => {
        if (!bounce) return;
        bounce.kill();
        bounce = null;
        gsap.set([...frontBodies, ...backBodies], { y: 0, scale: 1 });
      };

      const setSubtitle = (frontOpacity, backOpacity) => {
        gsap.set(frontSubtitle, { opacity: frontOpacity });
        gsap.set(backSubtitle, { opacity: backOpacity });
      };

      const reset = () => {
        cancelBounce();
        gsap.killTweensOf([...frontSlots, ...backSlots]);
        phase = '';
        frontRevealed = 0;
        backRevealed = 0;
        gsap.set(frontDeck, { autoAlpha: 1 });
        gsap.set(backDeck, { autoAlpha: 0 });
        gsap.set(flipper, { rotationY: 0 });
        setSubtitle(1, 0);
        setOutro(0);
        frontSlots.forEach((slot, index) => {
          slot.classList.toggle('is-visible', index === 0);
          gsap.set(slot, { zIndex: index + 1, scale: 1 });
        });
        backSlots.forEach((slot, index) => {
          slot.classList.toggle('is-visible', index === 0);
          gsap.set(slot, { zIndex: index + 1, scale: 1 });
        });
        frontDeck.classList.add('is-interactive');
        frontDeck.classList.add('is-ready');
        backDeck.classList.add('is-ready');
        backDeck.classList.remove('is-interactive');
        placeSlots(frontSlots, 1, frontAngle, 1);
        placeSlots(backSlots, 1, backAngle, 1);
      };

      const measure = () => {
        const width = Math.max(stage.clientWidth, 1);
        radius = width * RADIUS_FACTOR;

        const cardWidth = Math.max(coverSlot.offsetWidth, 1);
        const cardHeight = cardWidth * (417 / 295);
        const maxX = width / 2 - 10;
        const fitHalfAngle = () => {
          let low = 0;
          let high = Math.PI / 2;
          for (let step = 0; step < 18; step += 1) {
            const mid = (low + high) / 2;
            const extent =
              Math.sin(mid) * (radius + cardHeight / 2) +
              (cardWidth / 2) * Math.cos(mid);
            if (extent <= maxX) low = mid;
            else high = mid;
          }
          return (low * 180) / Math.PI;
        };
        const maxHalfAngle = fitHalfAngle();
        frontAngle = Math.min(4, (maxHalfAngle * 2) / Math.max(frontSlots.length - 1, 1));
        backAngle = Math.min(5.2, (maxHalfAngle * 2) / Math.max(backSlots.length - 1, 1));
      };

      const apply = (progress, { immediate = false } = {}) => {
        const p = clamp01(progress);
        cancelBounce();

        if (p < FRONT_REVEAL_END) {
          const entering = phase !== 'front-reveal';
          phase = 'front-reveal';
          gsap.set(frontDeck, { autoAlpha: 1 });
          gsap.set(backDeck, { autoAlpha: 0 });
          gsap.set(flipper, { rotationY: 0 });
          setSubtitle(1, 0);
          setOutro(0);
          frontDeck.classList.add('is-interactive');
          backDeck.classList.remove('is-interactive');
          const next = Math.min(
            Math.floor((p / FRONT_REVEAL_END) * frontSlots.length),
            frontSlots.length - 1,
          );
          if (next !== frontRevealed || entering || immediate) {
            frontRevealed = revealTo(frontSlots, next, frontRevealed, frontAngle, { immediate });
          }
          return;
        }

        if (p < FRONT_COLLAPSE_END) {
          const entering = phase !== 'front-collapse';
          phase = 'front-collapse';
          if (entering) gsap.killTweensOf(frontSlots);
          gsap.set(frontDeck, { autoAlpha: 1 });
          gsap.set(backDeck, { autoAlpha: 0 });
          gsap.set(flipper, { rotationY: 0 });
          setSubtitle(1, 0);
          setOutro(0);
          frontDeck.classList.add('is-interactive');
          backDeck.classList.remove('is-interactive');
          frontSlots.forEach((slot) => slot.classList.add('is-visible'));
          frontRevealed = frontSlots.length - 1;
          const collapse = (p - FRONT_REVEAL_END) / (FRONT_COLLAPSE_END - FRONT_REVEAL_END);
          placeSlots(frontSlots, frontSlots.length, frontAngle, 1 - collapse);
          return;
        }

        if (p < FLIP_END) {
          const entering = phase !== 'flip';
          phase = 'flip';
          if (entering) gsap.killTweensOf(frontSlots);
          gsap.set(frontDeck, { autoAlpha: 1 });
          gsap.set(backDeck, { autoAlpha: 0 });
          setOutro(0);
          frontDeck.classList.remove('is-interactive');
          backDeck.classList.remove('is-interactive');
          frontSlots.forEach((slot, index) => {
            slot.classList.toggle('is-visible', index === frontSlots.length - 1);
          });
          frontRevealed = frontSlots.length - 1;
          gsap.set(flipSlot, { zIndex: frontSlots.length + 20 });
          placeSlots(frontSlots, frontSlots.length, frontAngle, 0);
          const flip = (p - FRONT_COLLAPSE_END) / (FLIP_END - FRONT_COLLAPSE_END);
          gsap.set(flipper, { rotationY: 180 * flip });
          setSubtitle(Math.max(0, 1 - flip * 2), Math.max(0, (flip - 0.5) * 2));
          return;
        }

        if (p < BACK_REVEAL_END) {
          const entering = phase !== 'back-reveal';
          phase = 'back-reveal';
          gsap.set(frontDeck, { autoAlpha: 0 });
          gsap.set(backDeck, { autoAlpha: 1 });
          gsap.set(flipper, { rotationY: 180 });
          setSubtitle(0, 1);
          setOutro(0);
          frontDeck.classList.remove('is-interactive');
          backDeck.classList.add('is-interactive');
          const next = Math.min(
            Math.floor(((p - FLIP_END) / (BACK_REVEAL_END - FLIP_END)) * backSlots.length),
            backSlots.length - 1,
          );
          if (next !== backRevealed || entering || immediate) {
            backRevealed = revealTo(backSlots, next, backRevealed, backAngle, { immediate });
          }
          return;
        }

        if (p < BACK_COLLAPSE_END) {
          const entering = phase !== 'back-collapse';
          phase = 'back-collapse';
          if (entering) gsap.killTweensOf(backSlots);
          gsap.set(frontDeck, { autoAlpha: 0 });
          gsap.set(backDeck, { autoAlpha: 1 });
          gsap.set(flipper, { rotationY: 180 });
          setSubtitle(0, 1);
          setOutro(0);
          frontDeck.classList.remove('is-interactive');
          backDeck.classList.add('is-interactive');
          backSlots.forEach((slot) => slot.classList.add('is-visible'));
          backRevealed = backSlots.length - 1;
          gsap.set(coverSlot, { zIndex: COVER_Z });
          const collapse = (p - BACK_REVEAL_END) / (BACK_COLLAPSE_END - BACK_REVEAL_END);
          placeSlots(backSlots, backSlots.length, backAngle, 1 - collapse);
          return;
        }

        if (phase !== 'outro') {
          phase = 'outro';
          gsap.killTweensOf(backSlots);
        }
        gsap.set(frontDeck, { autoAlpha: 0 });
        gsap.set(backDeck, { autoAlpha: 1 });
        gsap.set(flipper, { rotationY: 180 });
        setSubtitle(0, 1);
        frontDeck.classList.remove('is-interactive');
        backDeck.classList.remove('is-interactive');
        backSlots.forEach((slot) => slot.classList.add('is-visible'));
        backRevealed = backSlots.length - 1;
        gsap.set(coverSlot, { zIndex: COVER_Z });
        placeSlots(backSlots, backSlots.length, backAngle, 0);
        setOutro(p);
      };

      let trigger;

      const settleZ = (slot, index) => {
        const canHover = window.matchMedia('(any-hover: hover) and (any-pointer: fine)').matches;
        const card = slot.querySelector('.tool-card');
        gsap.set(slot, {
          zIndex: canHover && card?.matches(':hover') ? TOP_Z : index + 1,
        });
      };

      const bounceFrom = (slots, bodies, index) => {
        cancelBounce();
        if (!slots[index]?.classList.contains('is-visible')) return;

        const timeline = gsap.timeline({
          onComplete: () => {
            if (bounce === timeline) {
              bounce = null;
              settleZ(slots[index], index);
            }
          },
        });

        slots.forEach((slot, i) => {
          if (!slot.classList.contains('is-visible')) return;
          const distance = Math.abs(i - index);
          const amplitude = Math.max(0.25, 1 - distance * 0.18);
          const body = bodies[i];
          if (!body) return;
          const cardTimeline = gsap.timeline();
          cardTimeline
            .to(body, {
              y: 6 * amplitude,
              scale: 1 - 0.03 * amplitude,
              duration: 0.08,
              ease: 'power2.in',
            })
            .to(body, {
              y: -24 * amplitude,
              scale: 1 + 0.07 * amplitude,
              duration: 0.18,
              ease: 'power3.out',
            })
            .to(body, {
              y: 0,
              scale: 1,
              duration: 0.42,
              ease: 'elastic.out(0.8, 0.35)',
            });
          timeline.add(cardTimeline, distance * 0.045);
        });

        gsap.set(slots[index], { zIndex: TOP_Z });
        bounce = timeline;
      };

      const listeners = [];
      const bindDeck = (slots, bodies) => {
        slots.forEach((slot, index) => {
          const card = slot.querySelector('.tool-card');
          if (!card) return;
          const onEnter = (event) => {
            if (event.pointerType === 'touch') return;
            gsap.set(slot, { zIndex: TOP_Z });
          };
          const onLeave = (event) => {
            if (event.pointerType === 'touch') return;
            settleZ(slot, index);
          };
          const onClick = () => bounceFrom(slots, bodies, index);
          card.addEventListener('pointerenter', onEnter);
          card.addEventListener('pointerleave', onLeave);
          card.addEventListener('click', onClick);
          listeners.push([card, onEnter, onLeave, onClick]);
        });
      };

      bindDeck(frontSlots, frontBodies);
      bindDeck(backSlots, backBodies);

      measure();
      reset();
      trigger = ScrollTrigger.create({
        trigger: section,
        start: 'top top',
        end: 'bottom bottom',
        invalidateOnRefresh: true,
        onUpdate: (self) => apply(self.progress),
        onRefresh: (self) => {
          measure();
          gsap.killTweensOf([...frontSlots, ...backSlots]);
          apply(self.progress, { immediate: true });
        },
        onLeaveBack: reset,
      });
      apply(trigger.progress, { immediate: true });

      return () => {
        listeners.forEach(([card, onEnter, onLeave, onClick]) => {
          card.removeEventListener('pointerenter', onEnter);
          card.removeEventListener('pointerleave', onLeave);
          card.removeEventListener('click', onClick);
        });
        cancelBounce();
        trigger?.kill();
        gsap.killTweensOf([...frontSlots, ...backSlots]);
        gsap.killTweensOf([...frontBodies, ...backBodies]);
        [...frontSlots, ...backSlots].forEach((slot) => {
          slot.classList.remove('is-visible');
          gsap.set(slot, { clearProps: 'transform,zIndex' });
        });
        gsap.set([...frontBodies, ...backBodies], { clearProps: 'transform' });
        gsap.set([frontDeck, backDeck], { clearProps: 'opacity,visibility' });
        gsap.set([frontSubtitle, backSubtitle], { clearProps: 'opacity,visibility' });
        gsap.set(flipper, { clearProps: 'transform' });
        gsap.set([header, outro, glow], { clearProps: 'opacity,visibility,transform' });
        frontDeck.classList.remove('is-interactive');
        frontDeck.classList.remove('is-ready');
        backDeck.classList.remove('is-interactive');
        backDeck.classList.remove('is-ready');
      };
    });

    return () => mm.revert();
  }, []);

  const tools = [
    {
      name: 'VS Code',
      tag: 'Editor',
      svg: vscodeSvg,
      brand: '#007ACC',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'Android Studio',
      tag: 'Android',
      svg: androidStudioSvg,
      brand: '#3DDC84',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'Git',
      tag: 'Version control',
      svg: gitSvg,
      brand: '#F05032',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'GitHub',
      tag: 'Repositories',
      svg: githubSvg,
      brand: '#2D333B',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'Notion',
      tag: 'Notes',
      url: '/tools/notion.png',
      brand: '#FFFFFF',
      ink: '#101012',
      icon: 'native',
      light: true,
    },
    {
      name: 'Obsidian',
      tag: 'Notes',
      svg: obsidianSvg,
      brand: '#6D28D9',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'Docker',
      tag: 'Containers',
      svg: dockerSvg,
      brand: '#2496ED',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'MATLAB',
      tag: 'Simulation',
      svg: matlabSvg,
      brand: '#D95319',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'Arduino',
      tag: 'Electronics',
      svg: arduinoSvg,
      brand: '#00979D',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'KiCad',
      tag: 'PCB design',
      svg: kicadSvg,
      brand: '#1F5FA8',
      ink: '#FFFFFF',
      icon: 'white',
    },
    {
      name: 'SolidWorks',
      tag: 'CAD',
      url: '/tools/solidworks.png',
      brand: '#F1EFEA',
      ink: '#1A1A1C',
      icon: 'native',
      light: true,
    },
  ];

  const frontTools = tools.slice(0, 6);
  const bridgeTool = tools[6];
  const backTools = tools.slice(7);

  const renderGlyph = (tool, className) => (
    <span className={`tool-glyph tool-glyph--${tool.icon} ${className}`} aria-hidden="true">
      {tool.svg ? (
        <span className="tool-icon" dangerouslySetInnerHTML={{ __html: tool.svg }} />
      ) : (
        <img src={tool.url} alt="" loading="eager" decoding="async" width="96" height="96" />
      )}
    </span>
  );

  const renderCardBody = (tool) => (
    <div
      className={`tool-card__body${tool.light ? ' tool-card__body--light' : ''}`}
      style={{
        '--tool-brand': tool.brand,
        '--tool-ink': tool.ink,
        '--tool-edge': tool.light ? 'rgba(0, 0, 0, 0.10)' : 'rgba(255, 255, 255, 0.16)',
        '--tool-shine': tool.light ? 'rgba(255, 255, 255, 0.72)' : 'rgba(255, 255, 255, 0.15)',
        '--tool-pill-bg': tool.light ? '#101012' : 'rgba(255, 255, 255, 0.94)',
        '--tool-pill-ink': tool.light ? '#FFFFFF' : '#0B0B0C',
      }}
    >
      <span className="tool-card__tag">{tool.tag}</span>
      {renderGlyph(tool, 'tool-card__icon')}
      <span className="tool-card__name">{tool.name}</span>
    </div>
  );

  return (
    <section
      ref={sectionRef}
      id="tools"
      aria-labelledby="tools-title"
      className="tools-section scroll-mt-24 border-t border-white/5 bg-black"
    >
      <div className="tools-pin">
        <div className="tools-stage">
          <div className="tools-glow" aria-hidden="true" />
          <div className="tools-header">
            <p className="tools-eyebrow">
              <span className="tools-eyebrow__icon" aria-hidden="true">
                <Terminal size={13} />
              </span>
              Toolkit
            </p>
            <h2 id="tools-title" className="tools-title">Favorite Tools</h2>
            <div className="tools-subtitle-wrap" aria-hidden="true">
              <p className="tools-subtitle tools-subtitle--front">Software &amp; Full-Stack</p>
              <p className="tools-subtitle tools-subtitle--back">Embedded &amp; Hardware</p>
              <p className="tools-subtitle tools-subtitle--static">Software &amp; hardware I reach for</p>
            </div>
            <p className="tools-sr">
              Toolkit: {tools.map((tool) => tool.name).join(', ')}.
            </p>
          </div>

          <div className="tools-wheel" aria-hidden="true">
            <div className="tools-deck tools-deck--front" data-deck="front">
              {frontTools.map((tool) => (
                <div key={tool.name} className="tools-slot" data-tool={tool.name}>
                  <div className="tool-card">
                    {renderCardBody(tool)}
                  </div>
                </div>
              ))}
              <div
                className="tools-slot tools-slot--flip"
                data-tool={bridgeTool.name}
                data-flip="true"
              >
                <div className="tool-card tool-card--flip">
                  <div className="tool-flip__inner">
                    <div className="tool-flip__face">
                      {renderCardBody(bridgeTool)}
                    </div>
                    <div className="tool-flip__face tool-flip__face--back">
                      {renderCardBody(backTools[0])}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="tools-deck tools-deck--back" data-deck="back">
              {backTools.map((tool) => (
                <div key={tool.name} className="tools-slot" data-tool={tool.name}>
                  <div className="tool-card">
                    {renderCardBody(tool)}
                  </div>
                </div>
              ))}
              <div className="tools-slot tools-slot--cover" data-cover="true">
                <div className="tool-card tool-card--cover">
                  <div
                    className="tool-card__body tool-cover"
                    style={{
                      '--tool-edge': 'rgba(255, 255, 255, 0.18)',
                      '--tool-shine': 'rgba(255, 255, 255, 0.2)',
                    }}
                  >
                    <span className="tool-cover__monogram">KF</span>
                    <span className="tool-cover__pill">Toolkit</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <ul className="tools-grid">
            {tools.map((tool) => (
              <li
                key={tool.name}
                className="tools-grid__item"
                style={{
                  '--tool-brand': tool.brand,
                  '--tool-edge': tool.light ? 'rgba(0, 0, 0, 0.10)' : 'rgba(255, 255, 255, 0.16)',
                }}
              >
                {renderGlyph(tool, 'tools-grid__icon')}
                <span className="tools-grid__label">
                  <span className="tools-grid__name">{tool.name}</span>
                  <span className="tools-grid__tag">{tool.tag}</span>
                </span>
              </li>
            ))}
          </ul>

          <div className="tools-outro" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              focusable="false"
            >
              <path d="M12 5v14" />
              <path d="m5 12 7 7 7-7" />
            </svg>
          </div>
        </div>
      </div>
    </section>
  );
};

const SkillBadge = ({ icon: Icon, name, meta }) => (
  <div className="group flex h-full min-h-[68px] items-center gap-3.5 rounded-xl border border-white/5 bg-[#0A0A0A] px-5 py-4 transition-all duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-zinc-900 cursor-default">
    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/5 bg-white/[0.03] transition-colors duration-300 group-hover:border-white/10">
      <Icon size={18} className="text-zinc-400 transition-colors duration-300 group-hover:text-white" />
    </span>
    <span className="flex min-w-0 flex-col">
      <span className="text-sm font-medium text-zinc-300 transition-colors duration-300 group-hover:text-white md:text-[15px]">{name}</span>
      {meta && (
        <span className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.16em] text-emerald-400/80">{meta}</span>
      )}
    </span>
  </div>
);

const Skills = () => (
  <section id="skills" className="scroll-mt-24 py-20 md:py-28 bg-black relative overflow-hidden">
    <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[600px] max-w-full h-[300px] bg-blue-900/10 rounded-full blur-[120px] pointer-events-none" />

    <div className="shell relative z-10 grid gap-10 lg:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] xl:gap-16">
      <ScrollReveal>
        <div>
          <SectionEyebrow tone="emerald">Capabilities</SectionEyebrow>
          <h2 className="mt-5 text-3xl font-bold tracking-tight md:text-4xl lg:text-[2.75rem] lg:leading-[1.05]">Tech Stack</h2>
          <p className="mt-5 max-w-md text-sm leading-relaxed text-zinc-400 md:text-[15px] lg:max-w-[16rem]">
            The modern toolbelt for building scalable applications and embedded systems.
          </p>
        </div>
      </ScrollReveal>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:gap-4 lg:grid-cols-3">
        {[
          { i: Code, n: "C / C++" }, { i: Cpu, n: "Embedded Systems" },
          { i: Layers, n: "PCB Design" },
          { i: Globe, n: "IoT / MQTT" }, { i: Terminal, n: "Python" },
          { i: BookOpen, n: "Django", meta: "Learning now" },
        ].map((s, index) => (
          <ScrollReveal key={s.n} delay={index * 50} className="h-full">
            <SkillBadge icon={s.i} name={s.n} meta={s.meta} />
          </ScrollReveal>
        ))}
      </div>
    </div>
  </section>
);

const Contact = () => {
  const [formState, setFormState] = useState('idle');
  const [result, setResult] = useState("");
  const sectionRef = useRef(null);

  useEffect(() => {
    const ctx = gsap.context(() => {
      gsap.fromTo(
        sectionRef.current?.querySelectorAll('.contact-reveal'),
        { opacity: 0, y: 20 },
        {
          opacity: 1,
          y: 0,
          stagger: 0.1,
          duration: 0.6,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: sectionRef.current,
            start: 'top 80%',
            once: true,
          },
        }
      );
    }, sectionRef);

    return () => ctx.revert();
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormState('loading');

    const formData = new FormData(e.target);

    formData.append("access_key", "eafbfada-19e5-4fb4-93aa-6f8a7859e8a8");

    try {
      const response = await fetch("https://api.web3forms.com/submit", {
        method: "POST",
        body: formData
      });

      const data = await response.json();

      if (data.success) {
        setFormState('success');
      } else {
        console.error("Error", data);
        setResult(data.message);
        setFormState('idle');
      }
    } catch (error) {
      console.error("Error", error);
      setResult("Something went wrong.");
      setFormState('idle');
    }
  };

  return (
    <section ref={sectionRef} id="contact" className="scroll-mt-24 py-20 md:py-28 border-t border-white/5 bg-black relative overflow-hidden">
      <div className="absolute top-0 right-[8%] h-[500px] w-[500px] bg-gradient-to-b from-white/5 to-transparent blur-[100px] rounded-full pointer-events-none" />

      <div className="shell relative z-10">
        <ScrollReveal>
          <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-16 xl:gap-20">
            <div className="contact-reveal text-center lg:sticky lg:top-28 lg:text-left">
              <SectionEyebrow tone="emerald" className="justify-center lg:justify-start">Contact</SectionEyebrow>
              <h2 className="mt-5 bg-gradient-to-b from-white to-zinc-600 bg-clip-text text-4xl font-bold tracking-tighter text-transparent md:text-6xl xl:text-7xl leading-[0.98]">
                Ready to ship?
              </h2>
              <p className="mx-auto mt-6 max-w-md text-base leading-relaxed text-zinc-400 md:text-lg lg:mx-0">
                Currently available for freelance work and open source collaborations.
              </p>

              <div className="mt-8 flex flex-col items-center gap-3 lg:items-start">
                <a
                  href="mailto:kaushikfunde401@gmail.com"
                  className="inline-flex items-center gap-2.5 text-sm font-medium text-zinc-300 transition-colors hover:text-white"
                >
                  <Mail size={16} className="text-blue-400" />
                  kaushikfunde401@gmail.com
                </a>
                <p className="inline-flex items-center gap-2.5 text-sm text-zinc-500">
                  <span className="relative flex h-2 w-2" aria-hidden="true">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-60" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-green-400" />
                  </span>
                  Usually replies within 24 hours
                </p>
              </div>

              <div className="mx-auto mt-8 hidden max-w-sm items-center gap-3 rounded-2xl border border-white/5 bg-zinc-900/30 p-4 text-left lg:flex">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/5 bg-white/[0.03]">
                  <Terminal size={18} className="text-zinc-400" />
                </span>
                <div>
                  <p className="text-sm font-medium text-zinc-300">Have a build in mind?</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">Share the scope, timeline, or the problem — I'll reply with next steps.</p>
                </div>
              </div>
            </div>

            <div className="contact-reveal">
              {formState === 'success' ? (
                <div className="animate-fade-in-up rounded-2xl border border-white/10 bg-zinc-900/50 p-8 text-center md:p-12" role="status" aria-live="polite">
                  <CheckCircle className="w-16 h-16 mx-auto mb-4 text-green-500" />
                  <h3 className="text-2xl font-bold text-white mb-2">Message Received.</h3>
                  <p className="text-zinc-400">I'll get back to you within 24 hours.</p>
                  <button onClick={() => setFormState('idle')} className="mt-6 inline-flex min-h-11 items-center justify-center px-4 text-sm text-zinc-400 underline hover:text-white">Send another</button>
                </div>
              ) : (
                <form className="space-y-4 rounded-2xl border border-white/5 bg-zinc-900/30 p-6 text-left backdrop-blur-sm transition-all hover:border-white/10 hover:bg-zinc-900/40 md:p-8 lg:p-10" onSubmit={handleSubmit}>
                  <div className="contact-reveal grid gap-4 md:grid-cols-2">
                    <div className="space-y-1.5">
                      <label htmlFor="name" className="ml-1 text-xs font-medium uppercase text-zinc-400">Name</label>
                      <input id="name" name="name" required type="text" autoComplete="name" className="w-full bg-black/50 border border-white/10 rounded-xl px-4 py-3 text-white focus:outline-none focus:border-white/30 transition-colors" placeholder="John Doe" />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="email" className="ml-1 text-xs font-medium uppercase text-zinc-400">Email</label>
                      <input id="email" name="email" required type="email" autoComplete="email" className="w-full bg-black/50 border border-white/10 rounded-xl px-4 py-3 text-white focus:outline-none focus:border-white/30 transition-colors" placeholder="john@example.com" />
                    </div>
                  </div>
                  <div className="contact-reveal space-y-1.5">
                    <label htmlFor="message" className="ml-1 text-xs font-medium uppercase text-zinc-400">Message</label>
                    <textarea id="message" name="message" required rows={5} className="w-full bg-black/50 border border-white/10 rounded-xl px-4 py-3 text-white focus:outline-none focus:border-white/30 transition-colors resize-y" placeholder="Tell me about your project..." />
                  </div>

                  <button className="contact-reveal w-full py-4 rounded-xl font-bold text-black bg-white hover:bg-zinc-200 transition-all active:scale-95 flex items-center justify-center gap-2" disabled={formState === 'loading'}>
                    {formState === 'loading' ? <Loader className="animate-spin" /> : <><Send size={18} /> Send Message</>}
                  </button>

                  {result && <p role="alert" className="text-red-500 text-sm text-center mt-2">{result}</p>}
                </form>
              )}
            </div>
          </div>
        </ScrollReveal>
      </div>
    </section>
  );
};

const Footer = () => {
  const footerRef = useRef(null);
  const [isWordmarkActive, setIsWordmarkActive] = useState(false);

  useEffect(() => {
    const ctx = gsap.context(() => {
      gsap.fromTo(
        footerRef.current?.querySelectorAll('.footer-reveal'),
        { opacity: 0, y: 20 },
        {
          opacity: 1,
          y: 0,
          stagger: 0.1,
          duration: 0.6,
          ease: 'power3.out',
          scrollTrigger: {
            trigger: footerRef.current,
            start: 'top 85%',
            once: true,
          },
        }
      );
    }, footerRef);

    return () => ctx.revert();
  }, []);

  useEffect(() => {
    const footer = footerRef.current;
    if (!footer) return undefined;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;

    let frame = 0;

    function cleanup() {
      window.removeEventListener('scroll', scheduleCheck);
      window.removeEventListener('resize', scheduleCheck);
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    }

    function checkBottom() {
      frame = 0;
      const rect = footer.getBoundingClientRect();
      if (rect.bottom <= window.innerHeight + 16) {
        setIsWordmarkActive(true);
        cleanup();
      }
    }

    function scheduleCheck() {
      if (!frame) frame = requestAnimationFrame(checkBottom);
    }

    window.addEventListener('scroll', scheduleCheck, { passive: true });
    window.addEventListener('resize', scheduleCheck, { passive: true });
    scheduleCheck();

    return cleanup;
  }, []);

  return (
    <footer ref={footerRef} className="pt-12 px-6 border-t border-white/10 bg-black">
      <div className="mx-auto w-full max-w-[calc(var(--shell-max)_-_3rem)]">
        <div className="footer-reveal flex flex-col md:flex-row items-start justify-between gap-10 mb-10">
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-3 p-3 rounded-lg bg-zinc-900/50 border border-white/5 w-fit hover:border-white/20 transition-colors">
              <div className="flex gap-1 items-end h-4">
                <span className="w-1 h-2 bg-green-500 animate-[music-bar_1s_ease-in-out_infinite]" />
                <span className="w-1 h-3 bg-green-500 animate-[music-bar_1.2s_ease-in-out_infinite_0.1s]" />
                <span className="w-1 h-1 bg-green-500 animate-[music-bar_0.8s_ease-in-out_infinite_0.2s]" />
              </div>
              <div className="text-xs">
                <p className="text-zinc-400 font-medium uppercase tracking-wider text-[10px]">Now Listening</p>
                <p className="text-zinc-300 font-medium">Happy Nation - 1992</p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <BookOpen size={14} />
              <span>Learning: Python & Django</span>
            </div>
          </div>

          <div className="flex gap-6">
            <a
              href="https://x.com/KaushikFunde"
              target="_blank"
              rel="me noopener noreferrer"
              className="inline-flex items-center justify-center p-3 -m-3 text-zinc-400 transition-all hover:scale-110 hover:text-blue-400"
              aria-label="Kaushik Funde on X"
            >
              <Twitter size={20} />
            </a>

            <a
              href="https://www.linkedin.com/in/kaushik-funde-239925373/"
              target="_blank"
              rel="me noopener noreferrer"
              className="inline-flex items-center justify-center p-3 -m-3 text-zinc-400 transition-all hover:scale-110 hover:text-blue-600"
              aria-label="Kaushik Funde on LinkedIn"
            >
              <Linkedin size={20} />
            </a>

            <a
              href="https://github.com/Kaushikfunde"
              target="_blank"
              rel="me noopener noreferrer"
              className="inline-flex items-center justify-center p-3 -m-3 text-zinc-400 hover:text-white transition-all hover:scale-110"
              aria-label="Kaushik Funde on GitHub"
            >
              <Github size={20} />
            </a>

            <a
              href="mailto:kaushikfunde401@gmail.com"
              className="inline-flex items-center justify-center p-3 -m-3 text-zinc-400 hover:text-white transition-all hover:scale-110"
              aria-label="Email"
            >
              <Mail size={20} />
            </a>
          </div>

        </div>

        <div className="footer-reveal flex flex-col md:flex-row items-center justify-between gap-4 pt-8 border-t border-white/5">
          <div className="flex items-center gap-2 text-zinc-400 text-xs font-medium">
            <div className="w-2 h-2 bg-green-500 rounded-full animate-pulse" />
            <span>All systems normal</span>
          </div>
          <p className="text-zinc-400 text-xs text-center md:text-right">© {new Date().getFullYear()} Kaushik Funde. All rights reserved. Unauthorized copying or reuse prohibited.</p>
        </div>
      </div>

      <div
        className={`footer-wordmark-wrap footer-reveal${isWordmarkActive ? ' is-glowing' : ''}`}
        aria-hidden="true"
      >
        <p className="footer-wordmark">
          <span className="footer-wordmark__text">
            Kaushik Funde
            <span className="footer-wordmark__lit" aria-hidden="true">
              Kaushik Funde
            </span>
          </span>
        </p>
      </div>
    </footer>
  );
};


export default function App() {
  useSmoothScroll();

  return (
    <div className="page-enter min-h-screen bg-black text-white font-sans selection:bg-white/20 overflow-x-clip w-full">
      <style>{`
          body { 
            font-family: 'Inter', sans-serif; 
            background-color: #000;
            overflow-x: clip; 
            width: 100%;
            -webkit-text-size-adjust: 100%;
          }
          
          html { scroll-behavior: auto; overflow-x: clip; scrollbar-gutter: stable; }
          
          .animate-fade-in-up {
            animation: fadeInUp 0.8s cubic-bezier(0.16, 1, 0.3, 1) forwards;
            opacity: 0;
            transform: translateY(20px);
          }
          
          .delay-100 { animation-delay: 0.1s; }
          .delay-200 { animation-delay: 0.2s; }
          .delay-300 { animation-delay: 0.3s; }
          
          @keyframes fadeInUp {
            from { opacity: 0; transform: translateY(20px); }
            to { opacity: 1; transform: translateY(0); }
          }

          @keyframes music-bar {
            0%, 100% { height: 4px; }
            50% { height: 12px; }
          }

          .page-enter {
            animation: pageFadeIn 0.8s ease-out both;
          }

          @keyframes pageFadeIn {
            from { opacity: 0; }
            to { opacity: 1; }
          }

          .modal-scroll {
            scrollbar-width: none;
            -ms-overflow-style: none;
          }

          .modal-scroll::-webkit-scrollbar {
            display: none;
          }

          .menu-inner {
            justify-content: center;
            min-height: calc(100dvh - 12rem);
          }

          @media (max-height: 700px) {
            .menu-inner {
              justify-content: flex-start;
              min-height: 0;
            }
          }

          .bg-grid {
            background-size: 40px 40px;
            background-image: linear-gradient(to right, rgba(255, 255, 255, 0.05) 1px, transparent 1px),
                              linear-gradient(to bottom, rgba(255, 255, 255, 0.05) 1px, transparent 1px);
            -webkit-mask-image: linear-gradient(to bottom, black 10%, transparent 100%);
            mask-image: linear-gradient(to bottom, black 10%, transparent 100%);
          }

          @media (prefers-reduced-motion: reduce) {
            html { scroll-behavior: auto; }
            *, *::before, *::after {
              animation-duration: 0.01ms !important;
              animation-iteration-count: 1 !important;
              transition-duration: 0.01ms !important;
            }
          }
        `}</style>

      <div className="fixed inset-0 bg-grid pointer-events-none z-0" />
      <ScrollProgress />

      <div className="relative z-10 w-full max-w-[100vw] overflow-x-clip">
        <Nav />
        <main>
          <Hero />
          <Manifesto />
          <About />
          <Projects />
          <Experience />
          <Education />
          <FavoriteTools />
          <Skills />
          <Contact />
        </main>
        <Footer />
      </div>
    </div>
  );
}