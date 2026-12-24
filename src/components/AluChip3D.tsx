import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'

/* ------------------------------------------------------------------ *
 * Projection
 *
 * The diorama is authored in "plan0" space: the rectified top-down
 * footprint of the reference frame. A body point (u, h, v) projects to
 * (u - A*h, v + B*h). planToWorld turns a rendered plan0 point back into
 * the world position that the orthographic camera reproduces there.
 * ------------------------------------------------------------------ */

const A = 1.0724
const B = 1.1532
const CAM_DIST = 32
const FIT_HALF = 10.02
const CAM_TARGET = new THREE.Vector3(0.087, 0, -0.383)
const CAM_DIR = new THREE.Vector3(0.575, 0.5362, 0.6183).normalize()
const CAM_UP = new THREE.Vector3(-0.362, 0.8443, -0.3955).normalize()
// Nudge the whole diorama a little right of centre by framing the camera
// slightly to its left along the screen-right axis (up x view direction). The
// projection is orthographic, so this is a pure horizontal shift.
const CAM_SHIFT = 0.9
const CAM_RIGHT = new THREE.Vector3().crossVectors(CAM_UP, CAM_DIR).normalize()
const LOOK_TARGET = new THREE.Vector3()
  .copy(CAM_TARGET)
  .addScaledVector(CAM_RIGHT, -CAM_SHIFT)
const CAM_POSITION = new THREE.Vector3()
  .copy(LOOK_TARGET)
  .addScaledVector(CAM_DIR, CAM_DIST)

// Appearing zoom-out: the model settles from 1.18x to its final framing over
// 0.66 s with an ease-out curve (quick departure, soft landing). Keeping the
// start scale modest and the motion front-loaded makes the 3D feel present as
// soon as it appears instead of drifting in slowly.
const INTRO_SCALE = 1.18
const INTRO_DURATION = 0.66
const introScaleAt = (t: number) => {
  if (t <= 0) return INTRO_SCALE
  if (t >= INTRO_DURATION) return 1
  const p = 1 - t / INTRO_DURATION
  return 1 + (INTRO_SCALE - 1) * p * p * p
}

const TAU = Math.PI * 2
const PXU = 56

const planToWorld = (U: number, h: number, V: number): [number, number, number] => [
  U + A * h - 6,
  h,
  7 - (V - B * h),
]

const seeded = (n: number) => {
  const value = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return value - Math.floor(value)
}

const smooth01 = (value: number) => {
  const x = value <= 0 ? 0 : value >= 1 ? 1 : value
  return x * x * (3 - 2 * x)
}

const rgba = (r: number, g: number, b: number, a: number) => `rgba(${r},${g},${b},${a})`

/* ------------------------------------------------------------------ *
 * Canvas helpers
 * ------------------------------------------------------------------ */

// Textures are painted into CPU-backed 2D canvases (willReadFrequently). GPU-backed
// 2D canvases queue their draw ops to the GPU raster thread, which piled ~1 s of
// work onto the first frames and visibly froze the hero on load.
const makeCanvas = (w: number, h: number) => {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  return canvas
}

const makeTexture = (canvas: HTMLCanvasElement, flipY: boolean) => {
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.flipY = flipY
  texture.anisotropy = 8
  texture.needsUpdate = true
  return texture
}

// Texture painters are queued while the scene graph is assembled and drained
// in short tasks after the canvas mounts, so the 2D raster cost overlaps GPU
// shader linking instead of blocking mount in one long task.
const paintQueue: (() => void)[] = []
let paintActive = false
let paintWaiters: (() => void)[] = []
let paintChannel: MessageChannel | null = null

const nextPaintTask = (fn: () => void) => {
  if (typeof MessageChannel !== 'undefined') {
    if (!paintChannel) paintChannel = new MessageChannel()
    paintChannel.port1.onmessage = fn
    paintChannel.port2.postMessage(null)
  } else {
    window.setTimeout(fn, 0)
  }
}

const drainPaintQueue = () => {
  const start = performance.now()
  while (paintQueue.length > 0) {
    const job = paintQueue.shift()
    if (job) {
      try {
        job()
      } catch {
        // Keep draining so one failed painter cannot leave the canvas blank.
      }
    }
    if (performance.now() - start > 30) break
  }
  if (paintQueue.length > 0) {
    nextPaintTask(drainPaintQueue)
  } else {
    paintActive = false
    const waiters = paintWaiters
    paintWaiters = []
    waiters.forEach((resolve) => resolve())
  }
}

const queuePaint = (job: () => void) => {
  paintQueue.push(job)
  if (!paintActive) {
    paintActive = true
    nextPaintTask(drainPaintQueue)
  }
}

const paintFinished = () =>
  paintActive || paintQueue.length > 0
    ? new Promise<void>((resolve) => paintWaiters.push(resolve))
    : Promise.resolve()

// Every material map in the scene, so the GPU uploads can be warmed before the
// render loop (and the appearing zoom animation) starts.
const collectMaps = (scene: THREE.Object3D) => {
  const maps = new Set<THREE.Texture>()
  scene.traverse((object) => {
    const material = (object as THREE.Mesh).material as
      | THREE.Material
      | THREE.Material[]
      | undefined
    if (!material) return
    const list = Array.isArray(material) ? material : [material]
    for (const item of list) {
      const map = (item as THREE.MeshBasicMaterial).map
      if (map && !maps.has(map)) maps.add(map)
    }
  })
  return [...maps]
}

const roundRectPath = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) => {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
}

const clampPx = (value: number, max = 2048) =>
  Math.max(8, Math.min(max, Math.round(value)))

/* ------------------------------------------------------------------ *
 * Surface palettes
 * ------------------------------------------------------------------ */

type SurfaceKey =
  | 'slab'
  | 'blue'
  | 'blueCap'
  | 'red'
  | 'green'
  | 'olive'
  | 'orange'
  | 'pillar'
  | 'cream'
  | 'tray'
  | 'stem'
  | 'lime'
  | 'amber'

type Surface = {
  top: string
  dot: string
  side: string
  sideDark: string
  sideLight: string
  lip: string
  rib: string
  ribPitch: number
  dots: boolean
  dotSize?: number
  dotAlpha?: number
  grid: boolean
  hatch: boolean
  sheen: boolean
  tile?: number
  tileSeam?: string
  tileSeamAlpha?: number
  tileHi?: string
  tileHiAlpha?: number
  tileChecker?: number
  tileCheckerColor?: string
  tileLine?: number
}

const SURFACES: Record<SurfaceKey, Surface> = {
  slab: {
    top: '#283348',
    dot: '#3c4b64',
    side: '#222d3f',
    sideDark: '#172131',
    sideLight: '#405067',
    lip: '#5d7896',
    rib: '#111827',
    ribPitch: 0.62,
    dots: true,
    dotSize: 0.024,
    dotAlpha: 0.42,
    grid: true,
    hatch: true,
    sheen: false,
  },
  blue: {
    top: '#3e85f1',
    dot: '#1e55bd',
    side: '#336dcd',
    sideDark: '#2f67c0',
    sideLight: '#437fd0',
    lip: '#4886d9',
    rib: '#2a5cb0',
    ribPitch: 0.18,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.42,
    tileSeam: '#1c52ba',
    tileSeamAlpha: 0.15,
    tileHi: '#5b9bf5',
    tileHiAlpha: 0.08,
    tileChecker: 0.01,
    tileLine: 0.03,
  },
  blueCap: {
    top: '#4a8ef5',
    dot: '#2360cb',
    side: '#3a74d0',
    sideDark: '#2f67c2',
    sideLight: '#437fd0',
    lip: '#4886d9',
    rib: '#2a5cb0',
    ribPitch: 0.18,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.36,
    tileSeam: '#1c52ba',
    tileSeamAlpha: 0.15,
    tileHi: '#5b9bf5',
    tileHiAlpha: 0.08,
    tileChecker: 0.01,
    tileLine: 0.03,
  },
  red: {
    top: '#f74c47',
    dot: '#b7252d',
    side: '#cb3e3e',
    sideDark: '#bf3b37',
    sideLight: '#d4494a',
    lip: '#f79a4e',
    rib: '#a83336',
    ribPitch: 0.2,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.22,
    tileSeam: '#b21f28',
    tileSeamAlpha: 0.12,
    tileHi: '#ffb0b2',
    tileHiAlpha: 0.06,
    tileChecker: 0.015,
    tileLine: 0.024,
  },
  green: {
    top: '#27c877',
    dot: '#0f8f58',
    side: '#2e706d',
    sideDark: '#215858',
    sideLight: '#3d8f88',
    lip: '#86efd9',
    rib: '#184645',
    ribPitch: 0.36,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.42,
    tileSeam: '#0e8f56',
    tileSeamAlpha: 0.14,
    tileHi: '#8cf3bb',
    tileHiAlpha: 0.07,
    tileChecker: 0.02,
    tileLine: 0.028,
  },
  olive: {
    top: '#678824',
    dot: '#40571a',
    side: '#4a5c2e',
    sideDark: '#36461f',
    sideLight: '#667a3c',
    lip: '#b4da51',
    rib: '#3d5417',
    ribPitch: 0.2,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.42,
    tileSeam: '#3d5417',
    tileSeamAlpha: 0.5,
    tileHi: '#8d9822',
    tileHiAlpha: 0.3,
    tileChecker: 0.16,
    tileCheckerColor: '#8d9822',
    tileLine: 0.032,
  },
  orange: {
    top: '#e1840c',
    dot: '#a55a07',
    side: '#b05c08',
    sideDark: '#8c4804',
    sideLight: '#e58a1c',
    lip: '#ffc266',
    rib: '#7a3d03',
    ribPitch: 0.42,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.42,
    tileSeam: '#cd7a0d',
    tileSeamAlpha: 0.3,
    tileHi: '#dd7a08',
    tileHiAlpha: 0.12,
    tileChecker: 0.01,
    tileLine: 0.03,
  },
  pillar: {
    top: '#b0cad6',
    dot: '#86a4b4',
    side: '#a4bdca',
    sideDark: '#8eabbf',
    sideLight: '#c3d8e2',
    lip: '#d9edf5',
    rib: '#7e9cb0',
    ribPitch: 0.34,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
  },
  cream: {
    top: '#cec8b7',
    dot: '#bdb6a2',
    side: '#c2bcab',
    sideDark: '#b0aea1',
    sideLight: '#d6d0c0',
    lip: '#e8e2d2',
    rib: '#a39d8c',
    ribPitch: 0.32,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
  },
  tray: {
    top: '#cec8b7',
    dot: '#bdb6a2',
    side: '#c2bcab',
    sideDark: '#b0aea1',
    sideLight: '#d6d0c0',
    lip: '#e8e2d2',
    rib: '#a39d8c',
    ribPitch: 0.32,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
  },
  stem: {
    top: '#cdd2d6',
    dot: '#b4bcc2',
    side: '#c3c1b6',
    sideDark: '#b3b1a6',
    sideLight: '#d8d6cc',
    lip: '#f1f3f4',
    rib: '#a09e94',
    ribPitch: 0.26,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
  },
  lime: {
    top: '#88d019',
    dot: '#6fae15',
    side: '#6d9027',
    sideDark: '#5c7d1f',
    sideLight: '#9acb40',
    lip: '#d8ff70',
    rib: '#4c6c16',
    ribPitch: 0.24,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.2,
    tileSeam: '#6fae15',
    tileSeamAlpha: 0.55,
    tileHi: '#b6ef55',
    tileHiAlpha: 0.4,
    tileChecker: 0.04,
    tileLine: 0.02,
  },
  amber: {
    top: '#bc580b',
    dot: '#8f3f06',
    side: '#5e4e42',
    sideDark: '#4f4038',
    sideLight: '#8c6a3a',
    lip: '#ffb42e',
    rib: '#3f332c',
    ribPitch: 0.26,
    dots: false,
    grid: false,
    hatch: false,
    sheen: false,
    tile: 0.2,
    tileSeam: '#8f3f06',
    tileSeamAlpha: 0.5,
    tileHi: '#ff9a2a',
    tileHiAlpha: 0.4,
    tileChecker: 0.05,
    tileLine: 0.02,
  },
}

/* ------------------------------------------------------------------ *
 * Top face painter
 * ------------------------------------------------------------------ */

const paintTop = (
  ctx: CanvasRenderingContext2D,
  surface: Surface,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  seed: number
) => {
  const w = u1 - u0
  const h = v1 - v0

  ctx.fillStyle = surface.top
  ctx.fillRect(u0, v0, w, h)

  if (surface.grid) {
    const pitch = 1
    ctx.lineWidth = 0.016
    ctx.strokeStyle = surface.dot
    ctx.globalAlpha = 0.15
    for (let u = Math.ceil(u0 / pitch) * pitch; u <= u1; u += pitch) {
      ctx.beginPath()
      ctx.moveTo(u, v0)
      ctx.lineTo(u, v1)
      ctx.stroke()
    }
    for (let v = Math.ceil(v0 / pitch) * pitch; v <= v1; v += pitch) {
      ctx.beginPath()
      ctx.moveTo(u0, v)
      ctx.lineTo(u1, v)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  if (surface.hatch) {
    const pitch = 1.55
    ctx.lineWidth = 0.024
    ctx.strokeStyle = '#8aa1bf'
    ctx.globalAlpha = 0.06
    const start = Math.floor((u0 + v0) / pitch) * pitch
    const end = Math.ceil((u1 + v1) / pitch) * pitch
    for (let c = start; c <= end; c += pitch) {
      ctx.beginPath()
      ctx.moveTo(u0, c - u0)
      ctx.lineTo(u1, c - u1)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  if (surface.tile) {
    const pitch = surface.tile
    const line = surface.tileLine ?? 0.03
    const gu0 = Math.floor(u0 / pitch) * pitch
    const gu1 = Math.ceil(u1 / pitch) * pitch
    const gv0 = Math.floor(v0 / pitch) * pitch
    const gv1 = Math.ceil(v1 / pitch) * pitch
    const checker = surface.tileChecker ?? 0
    if (checker > 0) {
      ctx.fillStyle = surface.tileCheckerColor ?? '#ffffff'
      ctx.globalAlpha = checker
      let iu = 0
      for (let u = gu0; u < gu1 - 1e-6; u += pitch, iu += 1) {
        let iv = 0
        for (let v = gv0; v < gv1 - 1e-6; v += pitch, iv += 1) {
          if ((iu + iv) % 2 === 1) ctx.fillRect(u, v, pitch, pitch)
        }
      }
      ctx.globalAlpha = 1
    }
    // Offset highlight edges give the tiles a raised bevel.
    ctx.strokeStyle = surface.tileHi ?? surface.lip
    ctx.globalAlpha = surface.tileHiAlpha ?? 0.36
    ctx.lineWidth = Math.max(0.014, line * 0.62)
    for (let u = Math.ceil((u0 - line * 0.4) / pitch) * pitch; u <= u1; u += pitch) {
      if (u + line * 0.6 > u0) {
        ctx.beginPath()
        ctx.moveTo(u + line * 0.62, v0)
        ctx.lineTo(u + line * 0.62, v1)
        ctx.stroke()
      }
    }
    for (let v = Math.ceil((v0 - line * 0.4) / pitch) * pitch; v <= v1; v += pitch) {
      if (v + line * 0.6 > v0) {
        ctx.beginPath()
        ctx.moveTo(u0, v + line * 0.62)
        ctx.lineTo(u1, v + line * 0.62)
        ctx.stroke()
      }
    }
    // Seams.
    ctx.strokeStyle = surface.tileSeam ?? surface.dot
    ctx.globalAlpha = surface.tileSeamAlpha ?? 0.58
    ctx.lineWidth = line
    for (let u = Math.ceil(u0 / pitch) * pitch; u < u1 - 1e-6; u += pitch) {
      ctx.beginPath()
      ctx.moveTo(u, v0)
      ctx.lineTo(u, v1)
      ctx.stroke()
    }
    for (let v = Math.ceil(v0 / pitch) * pitch; v < v1 - 1e-6; v += pitch) {
      ctx.beginPath()
      ctx.moveTo(u0, v)
      ctx.lineTo(u1, v)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  if (surface.dots) {
    const pitch = 0.42
    const dot = surface.dotSize ?? 0.024
    ctx.fillStyle = surface.dot
    ctx.globalAlpha = surface.dotAlpha ?? 0.72
    for (let u = Math.ceil(u0 / pitch) * pitch; u <= u1; u += pitch) {
      for (let v = Math.ceil(v0 / pitch) * pitch; v <= v1; v += pitch) {
        ctx.beginPath()
        ctx.arc(u, v, dot, 0, TAU)
        ctx.fill()
      }
    }
    ctx.globalAlpha = 1
  }

  if (surface.sheen) {
    const pitch = 3.15
    const start = Math.floor((u0 + v0) / pitch) * pitch
    const end = Math.ceil((u1 + v1) / pitch) * pitch
    for (let c = start; c <= end; c += pitch) {
      ctx.strokeStyle = '#ffffff'
      ctx.globalAlpha = 0.05
      ctx.lineWidth = 0.34
      ctx.beginPath()
      ctx.moveTo(u0, c - u0)
      ctx.lineTo(u1, c - u1)
      ctx.stroke()
      ctx.strokeStyle = '#ffffff'
      ctx.globalAlpha = 0.032
      ctx.lineWidth = 0.12
      ctx.beginPath()
      ctx.moveTo(u0, c + 0.3 - u0)
      ctx.lineTo(u1, c + 0.3 - u1)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  // Top lip: bright on the upper/left edges, shaded on the lower/right.
  const inset = 0.022
  const lip = 0.032
  ctx.lineWidth = lip
  ctx.strokeStyle = surface.lip
  ctx.globalAlpha = 0.16
  ctx.beginPath()
  ctx.moveTo(u0 + inset, v0 + inset)
  ctx.lineTo(u1 - inset, v0 + inset)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(u0 + inset, v0 + inset)
  ctx.lineTo(u0 + inset, v1 - inset)
  ctx.stroke()
  ctx.strokeStyle = surface.sideDark
  ctx.globalAlpha = 0.22
  ctx.beginPath()
  ctx.moveTo(u0 + inset, v1 - inset)
  ctx.lineTo(u1 - inset, v1 - inset)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(u1 - inset, v0 + inset)
  ctx.lineTo(u1 - inset, v1 - inset)
  ctx.stroke()
  ctx.globalAlpha = 1
}

const makeTopTexture = (
  surface: Surface,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  seed: number
) => {
  const w = Math.max(0.05, u1 - u0)
  const h = Math.max(0.05, v1 - v0)
  const cw = clampPx(w * PXU)
  const ch = clampPx(h * PXU)
  const canvas = makeCanvas(cw, ch)
  const texture = makeTexture(canvas, false)
  queuePaint(() => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.setTransform(cw / w, 0, 0, ch / h, -u0 * (cw / w), -v0 * (ch / h))
    paintTop(ctx, surface, u0, u1, v0, v1, seed)
    texture.needsUpdate = true
  })
  return texture
}

/* ------------------------------------------------------------------ *
 * Side face painter
 * ------------------------------------------------------------------ */

const makeSideTexture = (
  surface: Surface,
  origin: number,
  width: number,
  thickness: number,
  seed: number,
  side: 'front' | 'right'
) => {
  const w = Math.max(0.04, width)
  const t = Math.max(0.04, thickness)
  const cw = clampPx(w * PXU, 1024)
  const ch = clampPx(t * PXU, 1024)
  const canvas = makeCanvas(cw, ch)
  const texture = makeTexture(canvas, true)
  queuePaint(() => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.setTransform(cw / w, 0, 0, ch / t, -origin * (cw / w), 0)

    const base = side === 'right' ? surface.sideDark : surface.side
    ctx.fillStyle = base
    ctx.fillRect(origin, 0, w, t)

    // Broad, faint tonal variation shared along the whole face.
    for (let i = 0; i < 5; i += 1) {
      const x = origin + seeded(seed + i * 2.7 + (side === 'right' ? 4 : 0)) * w
      const bw = 0.4 + seeded(seed + i * 4.2 + 1) * 1.5
      ctx.globalAlpha = 0.02 + seeded(seed + i * 5.1) * 0.025
      ctx.fillStyle = i % 2 === 0 ? surface.sideLight : surface.sideDark
      ctx.fillRect(x - bw / 2, 0, bw, t)
    }
    ctx.globalAlpha = 1

    // Subtle ribs. They are anchored to global plan coordinates so pieces of the
    // same material that abut remain visually continuous.
    const pitch = surface.ribPitch
    const start = Math.ceil(origin / pitch) * pitch
    for (let x = start; x <= origin + w; x += pitch) {
      ctx.fillStyle = surface.rib
      ctx.globalAlpha = 0.35
      ctx.fillRect(x, 0, 0.03, t)
      ctx.fillStyle = surface.sideLight
      ctx.globalAlpha = 0.55
      ctx.fillRect(x + 0.03, 0, 0.024, t)
    }
    ctx.globalAlpha = 1

    // Tiled walls carry a horizontal seam as well as the vertical ribs.
    if (surface.tile) {
      ctx.fillStyle = surface.sideDark
      ctx.globalAlpha = 0.25
      ctx.fillRect(origin, t * 0.46, w, 0.026)
      ctx.fillStyle = surface.sideLight
      ctx.globalAlpha = 0.16
      ctx.fillRect(origin, t * 0.46 + 0.026, w, 0.016)
      ctx.globalAlpha = 1
    }

    // Thin top lip.
    ctx.fillStyle = surface.lip
    ctx.globalAlpha = 0.92
    ctx.fillRect(origin, 0, w, 0.028)
    ctx.globalAlpha = 1

    // Vertical lighting: gentle highlight at the top edge, shaded base.
    const shade = ctx.createLinearGradient(0, 0, 0, t)
    shade.addColorStop(0, 'rgba(255,255,255,0.1)')
    shade.addColorStop(0.18, 'rgba(255,255,255,0.02)')
    shade.addColorStop(0.55, 'rgba(0,0,0,0)')
    shade.addColorStop(0.82, 'rgba(0,0,0,0.05)')
    shade.addColorStop(1, 'rgba(0,0,0,0.16)')
    ctx.fillStyle = shade
    ctx.fillRect(origin, 0, w, t)

    // A faint seam at the face edges.
    ctx.fillStyle = '#000000'
    ctx.globalAlpha = 0.1
    ctx.fillRect(origin, 0, 0.018, t)
    ctx.fillRect(origin + w - 0.018, 0, 0.018, t)
    ctx.globalAlpha = 1
    texture.needsUpdate = true
  })
  return texture
}

/* ------------------------------------------------------------------ *
 * Transparent decal canvases
 * ------------------------------------------------------------------ */

const makeDecalTexture = (
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  paint: (ctx: CanvasRenderingContext2D) => void,
  ppu = 64
) => {
  const w = Math.max(0.05, u1 - u0)
  const h = Math.max(0.05, v1 - v0)
  const cw = clampPx(w * ppu)
  const ch = clampPx(h * ppu)
  const canvas = makeCanvas(cw, ch)
  const texture = makeTexture(canvas, false)
  texture.generateMipmaps = true
  texture.minFilter = THREE.LinearMipmapLinearFilter
  texture.magFilter = THREE.LinearFilter
  texture.anisotropy = 8
  queuePaint(() => {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.setTransform(cw / w, 0, 0, ch / h, -u0 * (cw / w), -v0 * (ch / h))
    paint(ctx)
    texture.needsUpdate = true
  })
  return texture
}

const drawSheenBand = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color = 'rgba(255,255,255,0.11)'
) => {
  ctx.save()
  ctx.beginPath()
  ctx.rect(x, y, w, h)
  ctx.clip()
  ctx.strokeStyle = color
  ctx.lineWidth = Math.min(w, h) * 0.18
  ctx.beginPath()
  ctx.moveTo(x - h * 0.5, y + h * 0.8)
  ctx.lineTo(x + w * 0.45, y - h * 0.2)
  ctx.stroke()
  ctx.restore()
}

const drawDashes = (
  ctx: CanvasRenderingContext2D,
  points: [number, number][],
  color: string,
  width: number,
  dash: [number, number]
) => {
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = width * 1.15
  ctx.lineCap = 'round'
  ctx.setLineDash(dash)
  ctx.beginPath()
  points.forEach(([x, y], index) => {
    if (index === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  })
  ctx.stroke()
  ctx.restore()
}

const drawCornerTicks = (
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
  length = 0.16,
  width = 0.026
) => {
  ctx.save()
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'square'
  const corners: [number, number, number, number][] = [
    [x0, y0, 1, 1],
    [x1, y0, -1, 1],
    [x0, y1, 1, -1],
    [x1, y1, -1, -1],
  ]
  corners.forEach(([x, y, sx, sy]) => {
    ctx.beginPath()
    ctx.moveTo(x, y + sy * length)
    ctx.lineTo(x, y)
    ctx.lineTo(x + sx * length, y)
    ctx.stroke()
  })
  ctx.restore()
}

// A row of short slanted hairlines along one side of a glass pane. They
// alternate between the frame colour and the neon cell colour, like the
// bond-pad comb in the reference.
const drawCombTicks = (
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  edge: 'top' | 'bottom' | 'left' | 'right',
  step: number,
  length: number,
  slant: number,
  colorA: string,
  colorB: string
) => {
  ctx.save()
  ctx.lineWidth = 0.026
  ctx.lineCap = 'butt'
  let index = 0
  if (edge === 'top' || edge === 'bottom') {
    const dir = edge === 'top' ? -1 : 1
    const y = edge === 'top' ? y0 : y1
    for (let x = x0 + step * 0.5; x < x1; x += step) {
      ctx.strokeStyle = index % 2 === 0 ? colorA : colorB
      ctx.beginPath()
      ctx.moveTo(x, y)
      ctx.lineTo(x + slant, y + dir * length)
      ctx.stroke()
      index += 1
    }
  } else {
    const dir = edge === 'left' ? -1 : 1
    const x = edge === 'left' ? x0 : x1
    for (let y = y0 + step * 0.5; y < y1; y += step) {
      ctx.strokeStyle = index % 2 === 0 ? colorA : colorB
      ctx.beginPath()
      ctx.moveTo(x, y)
      ctx.lineTo(x + dir * length, y + slant)
      ctx.stroke()
      index += 1
    }
  }
  ctx.restore()
}

const drawGoldSlash = (ctx: CanvasRenderingContext2D, u: number, v: number, flip = 1) => {
  ctx.save()
  ctx.strokeStyle = '#ffc21e'
  ctx.lineWidth = 0.034
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(u - 0.085, v + 0.055 * flip)
  ctx.lineTo(u + 0.02, v - 0.045 * flip)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(u - 0.035, v + 0.09 * flip)
  ctx.lineTo(u + 0.065, v - 0.01 * flip)
  ctx.stroke()
  ctx.restore()
}

/* ------------------------------------------------------------------ *
 * Sprite textures
 * ------------------------------------------------------------------ */

const makeGridTexture = (): THREE.CanvasTexture => {
  const size = 512
  const cells = 16
  const step = size / cells
  const canvas = makeCanvas(size, size)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.clearRect(0, 0, size, size)
  ctx.fillStyle = 'rgba(255,255,255,0.9)'
  for (let i = 0; i < cells; i += 1) {
    const p = Math.round(i * step)
    ctx.fillRect(p, 0, 1.6, size)
    ctx.fillRect(0, p, size, 1.6)
  }
  ctx.globalCompositeOperation = 'destination-in'
  const fade = ctx.createRadialGradient(size / 2, size / 2, size * 0.12, size / 2, size / 2, size * 0.5)
  fade.addColorStop(0, 'rgba(0,0,0,1)')
  fade.addColorStop(0.42, 'rgba(0,0,0,0.72)')
  fade.addColorStop(0.75, 'rgba(0,0,0,0.2)')
  fade.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = fade
  ctx.fillRect(0, 0, size, size)
  ctx.globalCompositeOperation = 'source-over'
  const texture = makeTexture(canvas, true)
  texture.wrapS = THREE.ClampToEdgeWrapping
  texture.wrapT = THREE.ClampToEdgeWrapping
  return texture
}

const makePlusTexture = (): THREE.CanvasTexture => {
  const canvas = makeCanvas(256, 256)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.clearRect(0, 0, 256, 256)

  // Warm outer halo around the pod
  const halo = ctx.createRadialGradient(128, 128, 24, 128, 128, 126)
  halo.addColorStop(0, 'rgba(255,190,70,0.42)')
  halo.addColorStop(0.5, 'rgba(255,166,46,0.2)')
  halo.addColorStop(1, 'rgba(255,150,30,0)')
  ctx.fillStyle = halo
  ctx.fillRect(0, 0, 256, 256)

  // Tilted orange pod: deep red-orange interior fading to a bright yellow rim
  ctx.save()
  ctx.translate(128, 128)
  ctx.rotate(-0.66)
  const body = ctx.createRadialGradient(0, -6, 6, 0, 0, 92)
  body.addColorStop(0, '#cc4414')
  body.addColorStop(0.5, '#e05518')
  body.addColorStop(0.8, '#f27a20')
  body.addColorStop(0.94, '#ffb232')
  body.addColorStop(1, '#ffd45c')
  ctx.fillStyle = body
  ctx.beginPath()
  ctx.ellipse(0, 0, 92, 62, 0, 0, TAU)
  ctx.fill()
  // inner shadow toward the lower-left of the pod
  const shade = ctx.createLinearGradient(-60, 40, 40, -40)
  shade.addColorStop(0, 'rgba(150,36,8,0.38)')
  shade.addColorStop(0.5, 'rgba(150,36,8,0)')
  shade.addColorStop(1, 'rgba(255,224,130,0.26)')
  ctx.fillStyle = shade
  ctx.beginPath()
  ctx.ellipse(0, 0, 89, 59, 0, 0, TAU)
  ctx.fill()
  // bright yellow rim
  ctx.strokeStyle = 'rgba(255,214,92,0.92)'
  ctx.lineWidth = 8
  ctx.beginPath()
  ctx.ellipse(0, 0, 86, 56, 0, 0, TAU)
  ctx.stroke()
  ctx.restore()

  // White four-point sparkle core, aligned with the pod tilt
  ctx.save()
  ctx.translate(128, 128)
  ctx.rotate(-0.66)
  ctx.shadowColor = 'rgba(255,236,190,0.95)'
  ctx.shadowBlur = 5
  ctx.fillStyle = '#fff9ec'
  ctx.beginPath()
  ctx.moveTo(0, -38)
  ctx.quadraticCurveTo(6, -8, 34, 0)
  ctx.quadraticCurveTo(6, 8, 0, 38)
  ctx.quadraticCurveTo(-6, 8, -34, 0)
  ctx.quadraticCurveTo(-6, -8, 0, -38)
  ctx.closePath()
  ctx.fill()
  ctx.restore()

  return makeTexture(canvas, true)
}

const makeMinusTexture = (): THREE.CanvasTexture => {
  const canvas = makeCanvas(256, 256)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.clearRect(0, 0, 256, 256)

  // Cool cyan outer halo around the pod
  const halo = ctx.createRadialGradient(128, 128, 18, 128, 128, 114)
  halo.addColorStop(0, 'rgba(96,194,238,0.42)')
  halo.addColorStop(0.42, 'rgba(80,176,234,0.24)')
  halo.addColorStop(0.74, 'rgba(70,160,232,0.09)')
  halo.addColorStop(1, 'rgba(64,156,240,0)')
  ctx.fillStyle = halo
  ctx.fillRect(0, 0, 256, 256)

  // Tilted blue pod: deeper blue body with a narrow cyan rim
  ctx.save()
  ctx.translate(128, 128)
  ctx.rotate(-0.72)
  ctx.scale(96, 60)
  const body = ctx.createRadialGradient(0, 0, 0.02, 0, 0, 1)
  body.addColorStop(0.00, '#7ab9df')
  body.addColorStop(0.24, '#5ba6d4')
  body.addColorStop(0.44, '#2a90cc')
  body.addColorStop(0.62, '#0e85c5')
  body.addColorStop(0.76, '#037ec1')
  body.addColorStop(0.88, '#0b87c8')
  body.addColorStop(0.95, '#259fd8')
  body.addColorStop(1.00, '#52bde9')
  ctx.fillStyle = body
  ctx.beginPath()
  ctx.arc(0, 0, 1, 0, TAU)
  ctx.fill()
  // thin bright rim
  ctx.strokeStyle = 'rgba(126,214,248,0.68)'
  ctx.lineWidth = 0.045
  ctx.beginPath()
  ctx.arc(0, 0, 0.955, 0, TAU)
  ctx.stroke()
  ctx.restore()

  // Soft light-blue rounded-rectangle core, aligned with the pod tilt
  ctx.save()
  ctx.translate(128, 128)
  ctx.rotate(-0.60)
  ctx.shadowColor = 'rgba(205,235,250,0.75)'
  ctx.shadowBlur = 5
  ctx.fillStyle = 'rgba(224,241,251,0.92)'
  roundRectPath(ctx, -19, -14, 38, 28, 8)
  ctx.fill()
  ctx.restore()

  return makeTexture(canvas, true)
}

const makePulseTexture = (topColor: string, bottomColor: string): THREE.CanvasTexture => {
  const canvas = makeCanvas(256, 128)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.clearRect(0, 0, 256, 128)

  // One tilted rounded slash, two-tone along its length
  ctx.save()
  ctx.translate(128, 64)
  ctx.rotate(-0.66)
  const glow = ctx.createRadialGradient(0, 0, 8, 0, 0, 110)
  glow.addColorStop(0, 'rgba(255,196,60,0.34)')
  glow.addColorStop(0.6, 'rgba(255,170,40,0.12)')
  glow.addColorStop(1, 'rgba(255,160,30,0)')
  ctx.fillStyle = glow
  ctx.fillRect(-128, -64, 256, 128)

  ctx.shadowColor = 'rgba(255,180,40,0.9)'
  ctx.shadowBlur = 8
  const grad = ctx.createLinearGradient(-74, 0, 74, 0)
  grad.addColorStop(0, bottomColor)
  grad.addColorStop(0.45, topColor)
  grad.addColorStop(1, topColor)
  ctx.fillStyle = grad
  roundRectPath(ctx, -74, -13, 148, 26, 13)
  ctx.fill()
  ctx.shadowBlur = 0
  ctx.shadowColor = 'transparent'
  const sheen = ctx.createLinearGradient(0, -13, 0, 13)
  sheen.addColorStop(0, 'rgba(255,255,255,0.5)')
  sheen.addColorStop(0.45, 'rgba(255,255,255,0.05)')
  sheen.addColorStop(1, 'rgba(150,66,0,0.22)')
  ctx.fillStyle = sheen
  roundRectPath(ctx, -74, -13, 148, 26, 13)
  ctx.fill()
  ctx.restore()

  return makeTexture(canvas, true)
}

type TextureBank = {
  grid: THREE.CanvasTexture
  plus: THREE.CanvasTexture
  minus: THREE.CanvasTexture
  pulseYO: THREE.CanvasTexture
  pulseOY: THREE.CanvasTexture
  pulseYY: THREE.CanvasTexture
}

const buildTextureBank = (): TextureBank => ({
  grid: makeGridTexture(),
  plus: makePlusTexture(),
  minus: makeMinusTexture(),
  pulseYO: makePulseTexture('#f7c93c', '#f29424'),
  pulseOY: makePulseTexture('#f29424', '#f7c93c'),
  pulseYY: makePulseTexture('#f5d54a', '#cfd84c'),
})

const BankContext = createContext<TextureBank | null>(null)

const useBank = () => {
  const bank = useContext(BankContext)
  if (!bank) throw new Error('Texture bank is missing')
  return bank
}

/* ------------------------------------------------------------------ *
 * Measured diorama geometry
 *
 * Every rect below is the rendered top footprint in plan0 space.
 * ------------------------------------------------------------------ */

type BoxSpec = {
  name: string
  u0: number
  u1: number
  v0: number
  v1: number
  h: number
  t: number
  surface: SurfaceKey
}

const BOXES: BoxSpec[] = [
  { name: 'slab', u0: 0, u1: 12, v0: 0, v1: 14, h: 0, t: 0.635, surface: 'slab' },

  // Blue metal rails and caps.
  { name: 'railA', u0: -0.42, u1: 10.86, v0: 1.145, v1: 1.86, h: 0.2, t: 0.18, surface: 'blue' },
  { name: 'railB', u0: -0.42, u1: 10.86, v0: 13.4, v1: 14.12, h: 0.2, t: 0.18, surface: 'blue' },
  { name: 'llbar', u0: 0.64, u1: 2.77, v0: 3.43, v1: 4.17, h: 0.6, t: 0.19, surface: 'blue' },
  { name: 'midRailV', u0: 4.87, u1: 5.6, v0: 1.87, v1: 7.97, h: 0.62, t: 0.17, surface: 'blue' },
  { name: 'leftRailV', u0: 2.22, u1: 2.96, v0: 7.3, v1: 12.2, h: 0.62, t: 0.16, surface: 'blue' },
  { name: 'leftBranchH', u0: 2.98, u1: 4.36, v0: 9.73, v1: 10.46, h: 0.62, t: 0.19, surface: 'blue' },
  { name: 'rightRailV', u0: 7.52, u1: 8.2, v0: 7.3, v1: 12.2, h: 0.62, t: 0.2, surface: 'blue' },
  { name: 'rightBranchH', u0: 8.2, u1: 10.16, v0: 9.73, v1: 10.44, h: 0.62, t: 0.19, surface: 'blue' },
  { name: 'bottomBranchV', u0: 4.87, u1: 5.6, v0: 11.24, v1: 13.56, h: 0.62, t: 0.165, surface: 'blue' },
  { name: 'cap1', u0: 0.64, u1: 1.38, v0: 5.68, v1: 6.42, h: 0.62, t: 0.18, surface: 'blueCap' },
  { name: 'capr', u0: 9.12, u1: 9.85, v0: 5.68, v1: 6.42, h: 0.62, t: 0.18, surface: 'blueCap' },
  { name: 'capR4Left', u0: 1.92, u1: 2.56, v0: 3.02, v1: 3.62, h: 0.62, t: 0.2, surface: 'blueCap' },
  { name: 'capLLRight', u0: 2.45, u1: 2.97, v0: 3.6, v1: 4.1, h: 0.62, t: 0.2, surface: 'blueCap' },
  { name: 'stemLLRight', u0: 2.62, u1: 3.07, v0: 3.09, v1: 3.53, h: 0.42, t: 0.16, surface: 'stem' },
  { name: 'stem1', u0: 1.4, u1: 1.66, v0: 5.58, v1: 5.82, h: 0.42, t: 0.2, surface: 'stem' },
  { name: 'stemr', u0: 9.82, u1: 10.08, v0: 5.58, v1: 5.82, h: 0.42, t: 0.2, surface: 'stem' },
  { name: 'capMidRight', u0: 8.14, u1: 8.58, v0: 6.82, v1: 7.38, h: 0.64, t: 0.2, surface: 'blueCap' },
  { name: 'capTrayLeft', u0: 2.9, u1: 3.2, v0: 11.24, v1: 11.55, h: 0.62, t: 0.2, surface: 'blueCap' },
  { name: 'capTrayRight', u0: 8.16, u1: 8.44, v0: 11.24, v1: 11.55, h: 0.62, t: 0.2, surface: 'blueCap' },

  // Red diffusion bars and vertical active columns.
  { name: 'r4left', u0: 2.58, u1: 3.3, v0: 2.94, v1: 3.45, h: 0.22, t: 0.24, surface: 'red' },
  { name: 'r4bar', u0: 3.3, u1: 7.08, v0: 3.14, v1: 3.46, h: 0.22, t: 0.24, surface: 'red' },
  { name: 'r2', u0: 1.17, u1: 4.34, v0: 5.17, v1: 5.86, h: 0.22, t: 0.22, surface: 'red' },
  { name: 'r3', u0: 7.16, u1: 10.33, v0: 5.17, v1: 5.86, h: 0.22, t: 0.22, surface: 'red' },
  { name: 'r1', u0: 3.99, u1: 7.5, v0: 9.18, v1: 9.88, h: 0.56, t: 0.21, surface: 'red' },
  { name: 'colLlower', u0: 3.94, u1: 4.3, v0: 9.88, v1: 12.5, h: 0.56, t: 0.22, surface: 'red' },
  { name: 'colRlower', u0: 7.13, u1: 7.47, v0: 9.88, v1: 12.5, h: 0.56, t: 0.22, surface: 'red' },
  { name: 'colLupper', u0: 3.94, u1: 4.3, v0: 5.86, v1: 8.3, h: 0.56, t: 0.22, surface: 'red' },
  { name: 'colRupper', u0: 7.13, u1: 7.47, v0: 5.86, v1: 8.3, h: 0.56, t: 0.22, surface: 'red' },

  // Olive plateau and orange active floor.
  { name: 'plateau', u0: 1.39, u1: 10.61, v0: 9.04, v1: 13.17, h: 0.35, t: 0.35, surface: 'olive' },
  { name: 'floor', u0: 3.14, u1: 9.05, v0: 10.16, v1: 11.85, h: 0.43, t: 0.08, surface: 'orange' },

  // Green standard-cell clusters.
  { name: 'llUpper', u0: 4.95, u1: 7.07, v0: 1.9, v1: 2.74, h: 0.27, t: 0.27, surface: 'green' },
  { name: 'llLower', u0: 4.95, u1: 7.07, v0: 3.5, v1: 4.18, h: 0.27, t: 0.27, surface: 'green' },
  { name: 'midLeft', u0: 2.84, u1: 4.87, v0: 5.95, v1: 7.67, h: 0.27, t: 0.27, surface: 'green' },
  { name: 'midMiddle', u0: 5.8, u1: 7.14, v0: 5.95, v1: 7.67, h: 0.27, t: 0.27, surface: 'green' },
  { name: 'midRight', u0: 7.44, u1: 9.19, v0: 5.95, v1: 7.67, h: 0.27, t: 0.27, surface: 'green' },

  // Pale routing pillars (and blue cap cubes) over the cells.
  { name: 'pillLLfront', u0: 5.7, u1: 6.14, v0: 3.7, v1: 4.02, h: 0.42, t: 0.28, surface: 'pillar' },
  { name: 'pillLLback', u0: 5.8, u1: 6.0, v0: 1.94, v1: 2.6, h: 0.42, t: 0.13, surface: 'pillar' },
  { name: 'pillMidLeft', u0: 2.86, u1: 3.42, v0: 6.68, v1: 6.95, h: 0.42, t: 0.35, surface: 'pillar' },
  { name: 'pillMidMiddle', u0: 5.79, u1: 6.0, v0: 6.67, v1: 6.92, h: 0.42, t: 0.14, surface: 'pillar' },
  { name: 'pillMidRight', u0: 8.45, u1: 8.63, v0: 6.67, v1: 6.92, h: 0.42, t: 0.15, surface: 'pillar' },

  // Cream supports under the rail ends over the tray and plateau.
  { name: 'pillTrayCenter', u0: 4.9, u1: 5.8, v0: 11.27, v1: 11.9, h: 0.6, t: 0.36, surface: 'cream' },
  { name: 'pillTrayLeft', u0: 2.9, u1: 3.2, v0: 11.24, v1: 11.55, h: 0.6, t: 0.38, surface: 'cream' },
  { name: 'pillTrayRight', u0: 8.16, u1: 8.44, v0: 11.24, v1: 11.55, h: 0.6, t: 0.38, surface: 'cream' },
  { name: 'pillBranchEndL', u0: 4.38, u1: 4.5, v0: 9.38, v1: 9.58, h: 0.6, t: 0.12, surface: 'cream' },
  { name: 'pillBranchEndR', u0: 9.84, u1: 10.0, v0: 9.38, v1: 9.55, h: 0.6, t: 0.1, surface: 'cream' },

  // Lime landing pad on the plateau.
  { name: 'limePad', u0: 5.71, u1: 6.24, v0: 12.62, v1: 13.16, h: 0.5, t: 0.18, surface: 'lime' },

  // Amber probe cube on the slab.
  { name: 'amberCube', u0: 2.1, u1: 2.79, v0: 0.3, v1: 1.0, h: 0.5, t: 0.19, surface: 'amber' },
]

const PBox = ({ spec, index }: { spec: BoxSpec; index: number }) => {
  const bank = useBank()

  const mesh = useMemo(() => {
    const surface = SURFACES[spec.surface]
    const w = spec.u1 - spec.u0
    const d = spec.v1 - spec.v0
    const top = makeTopTexture(surface, spec.u0, spec.u1, spec.v0, spec.v1, 11.3 + index * 7.9)
    const front = makeSideTexture(surface, spec.u0, w, spec.t, 23.1 + index * 5.3, 'front')
    const right = makeSideTexture(surface, spec.v0, d, spec.t, 41.7 + index * 3.7, 'right')

    const topMat = new THREE.MeshBasicMaterial({ map: top, toneMapped: false })
    const frontMat = new THREE.MeshBasicMaterial({ map: front, toneMapped: false })
    const rightMat = new THREE.MeshBasicMaterial({ map: right, toneMapped: false })
    const geometry = new THREE.BoxGeometry(w, spec.t, d)
    // Hidden far/bottom faces reuse the visible materials: the camera is fixed
    // to the near isometric side, so tinted orbit-only cap materials only added
    // extra material instances to compile on first load.
    const piece = new THREE.Mesh(geometry, [
      rightMat,
      frontMat,
      topMat,
      topMat,
      frontMat,
      rightMat,
    ])
    const [x, y, z] = planToWorld(
      (spec.u0 + spec.u1) / 2,
      spec.h,
      (spec.v0 + spec.v1) / 2
    )
    piece.position.set(x, y - spec.t / 2, z)
    piece.userData.disposables = [geometry, topMat, frontMat, rightMat, top, front, right]
    return piece
  }, [bank, spec, index])

  useEffect(
    () => () => {
      const disposables = mesh.userData.disposables as (THREE.BufferGeometry | THREE.Material | THREE.Texture)[]
      disposables.forEach((item) => item.dispose())
    },
    [mesh]
  )

  return <primitive object={mesh} />
}

/* ------------------------------------------------------------------ *
 * Horizontal plan decals
 * ------------------------------------------------------------------ */

type PlanPlaneProps = {
  u0: number
  u1: number
  v0: number
  v1: number
  h: number
  paint: (ctx: CanvasRenderingContext2D) => void
  ppu?: number
  renderOrder?: number
  depthTest?: boolean
  opacity?: number
}

const PlanPlane = ({
  u0,
  u1,
  v0,
  v1,
  h,
  paint,
  ppu = 64,
  renderOrder = 30,
  depthTest = false,
  opacity = 1,
}: PlanPlaneProps) => {
  const mesh = useMemo(() => {
    const texture = makeDecalTexture(u0, u1, v0, v1, paint, ppu)
    const material = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      opacity,
      depthTest,
      depthWrite: false,
      toneMapped: false,
      // Single pass keeps the transparent DoubleSide mesh on one shader program
      // (two-pass sorting compiles an extra BackSide variant for no visible gain
      // on these upward-facing decal planes).
      side: THREE.DoubleSide,
      forceSinglePass: true,
    })
    const geometry = new THREE.PlaneGeometry(u1 - u0, v1 - v0)
    const plane = new THREE.Mesh(geometry, material)
    const [x, y, z] = planToWorld((u0 + u1) / 2, h, (v0 + v1) / 2)
    plane.position.set(x, y, z)
    plane.rotation.x = -Math.PI / 2
    plane.renderOrder = renderOrder
    plane.userData.disposables = [geometry, material, texture]
    return plane
  }, [u0, u1, v0, v1, h, paint, ppu, renderOrder, depthTest, opacity])

  useEffect(
    () => () => {
      const disposables = mesh.userData.disposables as (THREE.BufferGeometry | THREE.Material | THREE.Texture)[]
      disposables.forEach((item) => item.dispose())
    },
    [mesh]
  )

  return <primitive object={mesh} />
}

/* ------------------------------------------------------------------ *
 * Glass plates, tray wireframe and reticle decals
 * ------------------------------------------------------------------ */

const paintLLBranch = (ctx: CanvasRenderingContext2D) => {
  const P = (pts: [number, number][], c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }

  // Slab base (opaque so this decal hides the legacy blocks underneath).
  ctx.fillStyle = '#283448'
  ctx.fillRect(0.6, 2.54, 4.3, 1.76)
  ctx.save()
  ctx.strokeStyle = 'rgba(255,255,255,0.026)'
  ctx.lineWidth = 0.03
  ctx.beginPath()
  for (let i = 0; i < 9; i++) {
    const x = 0.86 + i * 0.56
    ctx.moveTo(x, 2.54)
    ctx.lineTo(x - 0.6, 4.3)
  }
  ctx.stroke()
  ctx.restore()

  // ---- Upper-left red block (U 2.58–3.29, V 2.58–3.56) ----
  ctx.beginPath()
  ctx.moveTo(2.63, 2.855)
  ctx.lineTo(3.29, 2.855)
  ctx.lineTo(3.29, 3.555)
  ctx.lineTo(2.59, 3.555)
  ctx.lineTo(2.59, 2.94)
  ctx.quadraticCurveTo(2.59, 2.88, 2.63, 2.855)
  ctx.closePath()
  let g = ctx.createLinearGradient(2.58, 0, 3.29, 0)
  g.addColorStop(0, '#f64a4c')
  g.addColorStop(0.45, '#f24849')
  g.addColorStop(1, '#ec484a')
  ctx.fillStyle = g
  ctx.fill()
  P([[2.80, 2.58], [3.48, 2.58], [3.48, 2.86], [2.63, 2.86]], '#cb3f40')
  P([[2.80, 2.58], [3.47, 2.58], [3.47, 2.675], [2.745, 2.675]], '#5a3d4a')
  P([[2.745, 2.675], [3.47, 2.675], [3.47, 2.715], [2.71, 2.715]], 'rgba(160,70,76,0.6)')
  P([[2.66, 2.82], [3.47, 2.82], [3.47, 2.86], [2.63, 2.86]], '#d85354')
  ctx.fillStyle = 'rgba(180,50,54,0.42)'
  ctx.fillRect(3.255, 2.86, 0.035, 0.69)
  g = ctx.createLinearGradient(0, 3.555, 0, 3.61)
  g.addColorStop(0, 'rgba(12,22,40,0.65)')
  g.addColorStop(1, 'rgba(12,22,40,0)')
  ctx.fillStyle = g
  ctx.fillRect(2.62, 3.555, 0.70, 0.055)

  // ---- Long red bar (U 3.08–4.90, V 2.775–3.55) ----
  g = ctx.createLinearGradient(0, 2.775, 0, 2.86)
  g.addColorStop(0, 'rgba(150,70,82,0)')
  g.addColorStop(0.35, 'rgba(146,72,82,0.42)')
  g.addColorStop(0.75, 'rgba(190,82,88,0.72)')
  g.addColorStop(1, 'rgba(203,66,68,1)')
  ctx.fillStyle = g
  ctx.fillRect(3.40, 2.775, 1.47, 0.085)
  g = ctx.createLinearGradient(0, 2.86, 0, 3.075)
  g.addColorStop(0, '#cb4344')
  g.addColorStop(0.35, '#c93c3d')
  g.addColorStop(1, '#ca3d3e')
  ctx.fillStyle = g
  ctx.fillRect(3.28, 2.86, 1.60, 0.215)
  ctx.fillStyle = 'rgba(228,104,104,0.32)'
  ;[3.52, 3.90, 4.28, 4.62].forEach((x) => ctx.fillRect(x, 2.87, 0.022, 0.20))
  ctx.fillStyle = 'rgba(160,45,48,0.3)'
  ;[3.71, 4.09, 4.46, 4.80].forEach((x) => ctx.fillRect(x, 2.87, 0.02, 0.20))
  ctx.fillStyle = '#e35758'
  ctx.fillRect(3.10, 3.065, 1.795, 0.035)
  g = ctx.createLinearGradient(3.08, 0, 4.90, 0)
  g.addColorStop(0, '#f34849')
  g.addColorStop(0.55, '#f44748')
  g.addColorStop(0.82, '#f54849')
  g.addColorStop(1, '#fb4949')
  ctx.fillStyle = g
  ctx.fillRect(3.08, 3.10, 1.825, 0.335)
  g = ctx.createLinearGradient(0, 3.10, 0, 3.435)
  g.addColorStop(0, 'rgba(255,110,100,0.14)')
  g.addColorStop(0.5, 'rgba(255,110,100,0)')
  g.addColorStop(1, 'rgba(140,30,36,0.16)')
  ctx.fillStyle = g
  ctx.fillRect(3.08, 3.10, 1.825, 0.335)
  ctx.fillStyle = 'rgba(165,38,42,0.36)'
  ;[3.52, 3.88, 4.26, 4.50].forEach((x) => ctx.fillRect(x, 3.11, 0.022, 0.32))
  ctx.fillStyle = 'rgba(255,124,116,0.3)'
  ;[3.70, 4.08, 4.44, 4.68, 4.80].forEach((x) => ctx.fillRect(x, 3.11, 0.02, 0.32))
  ctx.fillStyle = '#d35255'
  ctx.fillRect(3.28, 3.435, 1.62, 0.03)
  ctx.fillRect(3.08, 3.435, 0.20, 0.03)
  g = ctx.createLinearGradient(0, 3.462, 0, 3.55)
  g.addColorStop(0, 'rgba(96,62,78,0.92)')
  g.addColorStop(0.5, 'rgba(96,62,78,0.72)')
  g.addColorStop(1, 'rgba(96,62,78,0)')
  ctx.fillStyle = g
  ctx.fillRect(3.30, 3.462, 1.60, 0.09)

  // ---- Grey cube between the bars (U 2.66–3.09, V 3.085–3.50) ----
  g = ctx.createLinearGradient(0, 3.49, 0, 3.56)
  g.addColorStop(0, 'rgba(30,24,44,0.7)')
  g.addColorStop(1, 'rgba(30,24,44,0)')
  ctx.fillStyle = g
  ctx.fillRect(2.62, 3.49, 0.52, 0.07)
  g = ctx.createLinearGradient(2.66, 0, 3.09, 0)
  g.addColorStop(0, '#8ea9d2')
  g.addColorStop(0.55, '#9db5d6')
  g.addColorStop(0.82, '#adb6c6')
  g.addColorStop(1, '#b7b7c1')
  ctx.fillStyle = g
  ctx.fillRect(2.66, 3.20, 0.43, 0.30)
  ctx.fillStyle = 'rgba(112,142,182,0.75)'
  ctx.fillRect(2.975, 3.20, 0.03, 0.30)
  g = ctx.createLinearGradient(0, 3.38, 0, 3.50)
  g.addColorStop(0, 'rgba(196,110,122,0)')
  g.addColorStop(1, 'rgba(196,110,122,0.78)')
  ctx.fillStyle = g
  ctx.fillRect(2.66, 3.38, 0.43, 0.12)
  ctx.fillStyle = '#d16a70'
  ctx.fillRect(2.66, 3.485, 0.43, 0.02)
  g = ctx.createLinearGradient(0, 3.085, 0, 3.20)
  g.addColorStop(0, '#c8969e')
  g.addColorStop(0.14, '#c3c4cc')
  g.addColorStop(0.65, '#c8c9d1')
  g.addColorStop(1, '#c2c4cf')
  ctx.fillStyle = g
  ctx.fillRect(2.66, 3.085, 0.43, 0.115)
  ctx.fillStyle = '#a9aab6'
  ctx.fillRect(3.01, 3.10, 0.08, 0.10)
  ctx.fillStyle = 'rgba(225,227,235,0.7)'
  ctx.fillRect(2.70, 3.11, 0.28, 0.022)
  ctx.fillStyle = '#c87077'
  ctx.fillRect(2.66, 3.09, 0.022, 0.11)
  ctx.fillStyle = '#bf6870'
  ctx.fillRect(3.075, 3.10, 0.018, 0.30)

  // ---- Rounded blue bar llbar (U 0.64–2.97, V 3.20–4.16) ----
  g = ctx.createLinearGradient(0, 4.155, 0, 4.24)
  g.addColorStop(0, 'rgba(10,22,40,0.72)')
  g.addColorStop(1, 'rgba(10,22,40,0)')
  ctx.fillStyle = g
  ctx.fillRect(0.68, 4.155, 2.3, 0.085)
  // top face
  ctx.beginPath()
  ctx.moveTo(0.79, 3.2)
  ctx.lineTo(2.755, 3.2)
  ctx.lineTo(2.755, 3.445)
  ctx.lineTo(0.64, 3.445)
  ctx.lineTo(0.64, 3.36)
  ctx.quadraticCurveTo(0.66, 3.24, 0.79, 3.2)
  ctx.closePath()
  g = ctx.createLinearGradient(0, 3.2, 0, 3.445)
  g.addColorStop(0, '#3e6fae')
  g.addColorStop(0.35, '#3970bc')
  g.addColorStop(0.7, '#3873ce')
  g.addColorStop(1, '#4381d9')
  ctx.fillStyle = g
  ctx.fill()
  ctx.save()
  ctx.beginPath()
  ctx.rect(0.64, 3.2, 2.115, 0.245)
  ctx.clip()
  ctx.strokeStyle = 'rgba(20,52,104,0.4)'
  ctx.lineWidth = 0.016
  for (let i = 0; i < 14; i++) {
    const x = 0.72 + i * 0.17
    ctx.beginPath()
    ctx.moveTo(x + 0.1, 3.2)
    ctx.lineTo(x, 3.445)
    ctx.stroke()
  }
  ctx.strokeStyle = 'rgba(120,168,240,0.22)'
  ctx.beginPath()
  ctx.moveTo(0.64, 3.32)
  ctx.lineTo(2.755, 3.32)
  ctx.stroke()
  ctx.restore()
  // right end face
  ctx.beginPath()
  ctx.moveTo(2.755, 3.215)
  ctx.lineTo(2.94, 3.215)
  ctx.quadraticCurveTo(2.97, 3.215, 2.97, 3.25)
  ctx.lineTo(2.97, 3.99)
  ctx.quadraticCurveTo(2.97, 4.09, 2.86, 4.10)
  ctx.lineTo(2.755, 4.16)
  ctx.closePath()
  g = ctx.createLinearGradient(0, 3.215, 0, 4.10)
  g.addColorStop(0, '#4c86da')
  g.addColorStop(0.18, '#3f79cf')
  g.addColorStop(0.42, '#3972c9')
  g.addColorStop(0.82, '#356ec5')
  g.addColorStop(1, '#3169bd')
  ctx.fillStyle = g
  ctx.fill()
  ctx.save()
  ctx.beginPath()
  ctx.rect(2.755, 3.215, 0.215, 0.945)
  ctx.clip()
  ctx.strokeStyle = 'rgba(20,56,116,0.38)'
  ctx.lineWidth = 0.016
  ctx.beginPath()
  ctx.moveTo(2.86, 3.215)
  ctx.lineTo(2.86, 4.16)
  ;[3.57, 3.66, 3.9, 3.99].forEach((y) => {
    ctx.moveTo(2.755, y)
    ctx.lineTo(2.97, y)
  })
  ctx.stroke()
  ctx.strokeStyle = 'rgba(120,170,240,0.25)'
  ctx.beginPath()
  ;[3.53, 3.86, 4.03].forEach((y) => {
    ctx.moveTo(2.755, y)
    ctx.lineTo(2.97, y)
  })
  ctx.stroke()
  ctx.restore()
  // front face
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(0.64, 3.445)
  ctx.lineTo(2.755, 3.445)
  ctx.lineTo(2.755, 4.16)
  ctx.lineTo(0.70, 4.16)
  ctx.quadraticCurveTo(0.64, 4.16, 0.64, 4.1)
  ctx.closePath()
  ctx.clip()
  g = ctx.createLinearGradient(0, 3.445, 0, 4.16)
  g.addColorStop(0, '#3e85f0')
  g.addColorStop(0.42, '#3e84ef')
  g.addColorStop(0.72, '#3d81ea')
  g.addColorStop(1, '#4388ec')
  ctx.fillStyle = g
  ctx.fillRect(0.64, 3.445, 2.115, 0.715)
  const eg = ctx.createLinearGradient(1.9, 0, 2.55, 0)
  eg.addColorStop(0, 'rgba(86,156,252,0)')
  eg.addColorStop(0.6, 'rgba(86,156,252,0.2)')
  eg.addColorStop(1, 'rgba(86,156,252,0.32)')
  ctx.fillStyle = eg
  ctx.fillRect(1.9, 3.445, 0.65, 0.715)
  ctx.strokeStyle = 'rgba(22,78,168,0.28)'
  ctx.lineWidth = 0.016
  ctx.beginPath()
  for (let i = 0; i < 11; i++) {
    const x = 0.86 + i * 0.17
    ctx.moveTo(x, 3.46)
    ctx.lineTo(x, 4.16)
  }
  ctx.moveTo(0.64, 3.92)
  ctx.lineTo(2.755, 3.92)
  ctx.moveTo(0.64, 4.06)
  ctx.lineTo(2.755, 4.06)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(120,190,255,0.2)'
  ctx.lineWidth = 0.012
  ctx.beginPath()
  for (let i = 0; i < 11; i++) {
    const x = 0.878 + i * 0.17
    ctx.moveTo(x, 3.46)
    ctx.lineTo(x, 4.16)
  }
  ctx.stroke()
  g = ctx.createLinearGradient(2.46, 0, 2.755, 0)
  g.addColorStop(0, 'rgba(84,152,255,0)')
  g.addColorStop(0.38, 'rgba(84,152,255,0.75)')
  g.addColorStop(1, 'rgba(82,150,255,0.98)')
  ctx.fillStyle = g
  ctx.fillRect(2.46, 3.445, 0.295, 0.385)
  ctx.fillStyle = '#5196fd'
  ctx.fillRect(2.56, 3.445, 0.195, 0.38)
  g = ctx.createLinearGradient(0, 4.08, 0, 4.16)
  g.addColorStop(0, 'rgba(20,60,130,0)')
  g.addColorStop(1, 'rgba(20,60,130,0.22)')
  ctx.fillStyle = g
  ctx.fillRect(0.64, 4.08, 2.115, 0.08)
  ctx.restore()
}

const paintLLGlass = (ctx: CanvasRenderingContext2D) => {
  const gx0 = 4.948
  const gx1 = 7.062
  const gy0 = 1.745
  const gy1 = 4.185
  const R = (x: number, y: number, w: number, h: number, c: string | CanvasGradient) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  const P = (pts: [number, number][], c: string | CanvasGradient) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const VG = (y0: number, y1: number, stops: [number, string][]) => {
    const g = ctx.createLinearGradient(0, y0, 0, y1)
    stops.forEach(([y, c]) => g.addColorStop(Math.max(0, Math.min(1, (y - y0) / (y1 - y0))), c))
    return g
  }
  const HG = (x0: number, x1: number, stops: [number, string][]) => {
    const g = ctx.createLinearGradient(x0, 0, x1, 0)
    stops.forEach(([x, c]) => g.addColorStop(Math.max(0, Math.min(1, (x - x0) / (x1 - x0))), c))
    return g
  }
  const DG = (x0: number, y0: number, x1: number, y1: number, stops: [number, string][]) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1)
    stops.forEach(([t, c]) => g.addColorStop(Math.max(0, Math.min(1, t)), c))
    return g
  }
  const blob = (u: number, v: number, rx: number, ry: number, rot: number, c: string | CanvasGradient) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.ellipse(u, v, rx, ry, rot, 0, TAU)
    ctx.fill()
  }
  const slash = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    w: number,
    c: string | CanvasGradient,
    halo?: string,
    hw?: number
  ) => {
    ctx.save()
    ctx.lineCap = 'round'
    if (halo) {
      ctx.strokeStyle = halo
      ctx.lineWidth = hw ?? w * 1.9
      ctx.beginPath()
      ctx.moveTo(x0, y0)
      ctx.lineTo(x1, y1)
      ctx.stroke()
    }
    ctx.strokeStyle = c
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
    ctx.restore()
  }

  // ============ top face strip V1.48-1.715 (above the frame; code V renders +0.02) ============
  R(4.86, 1.46, 7.42 - 4.86, 0.26, '#3e85f1')
  R(4.86, 1.46, 0.03, 0.26, '#3c7bdd')
  R(4.89, 1.46, 0.165, 0.26, '#3a80e8')
  R(5.055, 1.46, 0.035, 0.26, '#3c7cde')
  R(5.09, 1.46, 7.32 - 5.09, 0.26, '#3e91f3')
  R(7.32, 1.46, 0.10, 0.26, '#3c7cde')

  // green soft "/" ovals on the top face
  const topOvals: [number, number, string][] = [
    [5.146, 1.512, '#4ad39a'],
    [5.366, 1.506, '#46c8a4'],
    [5.542, 1.500, '#46c79f'],
    [5.728, 1.498, '#47ca9a'],
    [5.913, 1.498, '#45c5a2'],
    [6.111, 1.498, '#44c3a4'],
    [6.255, 1.500, '#45c3a2'],
    [6.440, 1.500, '#46c7a0'],
    [6.669, 1.500, '#46ca98'],
    [6.811, 1.500, '#45c3a6'],
    [6.998, 1.500, '#45c5a0'],
    [7.152, 1.500, '#44bdac'],
    [7.185, 1.504, '#45c4a0'],
  ]
  topOvals.forEach(([u, v, c]) => {
    blob(u, v, 0.145, 0.050, -0.6, 'rgba(66,196,142,0.16)')
    blob(u, v, 0.102, 0.036, -0.6, 'rgba(68,202,138,0.36)')
    blob(u, v, 0.080, 0.028, -0.6, c)
    blob(u - 0.014, v - 0.005, 0.026, 0.009, -0.6, 'rgba(126,234,178,0.34)')
  })

  // faint blue lift at the right edge of the top face
  blob(7.305, 1.515, 0.085, 0.034, -0.6, 'rgba(80,160,240,0.5)')

  // ============ outside right: blue top band U7.087+ V1.70-1.93 ============
  R(7.087, 1.70, 7.42 - 7.087, 0.24,
    VG(1.50, 1.94, [
      [1.50, '#3e85f1'],
      [1.72, '#3e85f1'],
      [1.80, '#3e85f1'],
      [1.82, '#4286ee'],
      [1.84, '#4685df'],
      [1.86, '#477bbd'],
      [1.88, '#3a5c88'],
      [1.90, '#2d3f5a'],
      [1.92, '#293549'],
      [1.94, '#293549'],
    ]))

  // ============ glass body (clipped to outer rounded rect) ============
  ctx.save()
  roundRectPath(ctx, gx0 - 0.025, gy0 - 0.07, gx1 - gx0 + 0.05, gy1 - gy0 + 0.095, 0.055)
  ctx.clip()

  // green base
  R(4.86, 1.675, 7.42 - 4.86, 4.34 - 1.675, '#27c877')

  // frame top band raw V1.70-1.772 (code V renders +0.02)
  R(gx0 - 0.025, gy0 - 0.07, gx1 - gx0 + 0.05, 1.752 - (gy0 - 0.07),
    VG(gy0 - 0.07, 1.752, [
      [gy0 - 0.07, '#5294dc'], [1.690, '#6e9bce'], [1.704, '#7e9fc7'], [1.716, '#86a0c3'],
      [1.728, '#839fc6'], [1.738, '#759fd0'], [1.746, '#6199dc'], [1.750, '#5197e6'], [1.752, '#4a98ea'],
    ]))

  // inner blue band under the frame (raw V1.772-1.86)
  R(4.923, 1.752, 7.087 - 4.923, 1.84 - 1.752,
    VG(1.752, 1.84, [
      [1.752, '#4a95e5'], [1.762, '#3d92f2'], [1.79, '#3d94f3'], [1.82, '#3e97f3'], [1.836, '#4099f2'], [1.84, '#449be7'],
    ]))

  // ============ right-zone top transition (raw ref V) ============
  ctx.save()
  ctx.translate(0, -0.02)
  // blue -> teal -> pale pillar shoulder across U5.82-6.245
  R(5.82, 1.86, 6.245 - 5.82, 2.04 - 1.86,
    VG(1.86, 2.04, [
      [1.86, '#449be7'], [1.87, '#449fdb'], [1.88, '#43a5cc'], [1.89, '#40abbb'], [1.90, '#40b0ac'], [1.91, '#43b4a0'],
      [1.92, '#4eb89b'], [1.93, '#60b9a4'], [1.94, '#79b9b3'], [1.95, '#8bbfc5'], [1.96, '#93c1d1'], [1.98, '#a7c7d5'],
      [2.00, '#aec9d6'], [2.02, '#adc8d6'], [2.04, '#adc8d6'],
    ]))
  // blue -> green reaches green earlier across U6.245-7.087
  R(6.245, 1.86, 7.087 - 6.245, 2.00 - 1.86,
    VG(1.86, 2.00, [
      [1.86, '#449be7'], [1.87, '#479fe2'], [1.88, '#45a4cb'], [1.89, '#40aab6'], [1.90, '#39aea0'], [1.91, '#31af8c'],
      [1.92, '#2db07f'], [1.93, '#2cb67a'], [1.94, '#2bbb77'], [1.95, '#29bf76'], [1.96, '#28c376'], [1.98, '#27c778'], [2.00, '#27c877'],
    ]))
  // cyan/blue strip U6.06-6.245 running down the pillar side
  R(6.06, 1.86, 6.245 - 6.06, 2.16 - 1.86,
    VG(1.86, 2.16, [
      [1.86, '#449be7'], [1.88, '#43a5d4'], [1.90, '#40b3ba'], [1.92, '#4bbcc0'], [1.94, '#60c1d0'], [1.96, '#5cbfde'],
      [1.98, '#45aede'], [2.00, '#2395d4'], [2.02, '#0e89cb'], [2.04, '#0b88c9'], [2.06, '#1590cc'], [2.08, '#2899d1'],
      [2.10, '#2d9ed6'], [2.12, '#3ba4d9'], [2.14, '#369ed4'], [2.16, '#30a1d9'],
    ]))
  ctx.restore()

  // left blue field (V1.86-2.66)
  R(4.923, 1.86, 5.64 - 4.923, 2.66 - 1.86, '#3f98f4')
  R(4.923, 1.86, 0.10, 2.66 - 1.86, HG(4.923, 5.023, [[4.923, 'rgba(56,132,228,0.55)'], [5.023, 'rgba(56,132,228,0)']]))
  R(5.02, 1.86, 0.58, 0.80, '#3e94f2')
  R(5.58, 1.86, 0.06, 0.80, 'rgba(60,140,238,0.55)')

  // dark-blue strip U5.63-5.79 (V1.90-2.66) + pale right edge
  R(5.63, 1.90, 5.79 - 5.63, 2.66 - 1.90,
    VG(1.90, 2.66, [[1.90, '#3c8fd9'], [1.94, '#317eca'], [2.00, '#3b7fd0'], [2.20, '#3881d2'], [2.50, '#3b7fd0'], [2.66, '#307dca']]))
  R(5.63, 1.90, 0.025, 0.76, 'rgba(56,130,212,0.85)')
  R(5.79, 1.94, 0.042, 2.68 - 1.94, VG(1.94, 2.68, [[1.94, '#7fb1de'], [2.50, '#79acdb'], [2.68, '#6fb0cf']]))

  // ================= mid band V2.62-3.60 =================
  // left column U4.923-5.68
  R(4.923, 2.62, 5.68 - 4.923, 3.60 - 2.62, VG(2.62, 3.60, [
    [2.62, '#4695fb'], [2.67, '#4a9ef7'], [2.70, '#44a8e8'], [2.72, '#3bc0bc'], [2.74, '#36cda2'],
    [2.76, '#35caa4'], [2.785, '#36a8cd'], [2.82, '#359dca'], [3.02, '#359dca'], [3.05, '#35a3c8'],
    [3.075, '#34c4aa'], [3.09, '#35cba6'], [3.105, '#3fb9bc'], [3.13, '#45a2df'], [3.16, '#4b93f0'],
    [3.18, '#4b8ff2'], [3.26, '#4b8ff2'], [3.285, '#6a8fce'], [3.30, '#b2718a'], [3.32, '#d46367'],
    [3.42, '#d86064'], [3.44, '#c96a6c'], [3.465, '#938473'], [3.49, '#7f9074'], [3.515, '#2db673'],
    [3.535, '#27c877'], [3.60, '#27c877'],
  ]))
  // darker right end of the blue-grey field
  R(5.62, 2.82, 0.06, 0.20, 'rgba(46,148,184,0.85)')
  // bright red block on the left rose edge + highlights
  R(4.98, 3.32, 5.06 - 4.98, 3.42 - 3.32, '#f44f4a')
  R(5.02, 3.18, 0.04, 0.09, HG(5.02, 5.06, [[5.02, '#5785e9'], [5.06, '#5c84e6']]))

  // right region U5.68-7.087
  R(5.68, 2.62, 7.087 - 5.68, 3.16 - 2.62, VG(2.62, 3.16, [
    [2.62, '#27c877'], [2.64, '#27c877'], [2.66, '#27c678'], [2.70, '#2cd084'], [2.74, '#33d296'],
    [2.78, '#31ca8e'], [2.80, '#32c192'], [2.83, '#44b2ae'], [2.85, '#6ba39c'], [2.87, '#6f9aa0'],
    [2.89, '#4aa2c2'], [3.02, '#3aa2d2'], [3.04, '#4fa8a8'], [3.06, '#57a583'], [3.08, '#42c592'],
    [3.10, '#42c592'], [3.12, '#74a789'], [3.135, '#8c9c84'], [3.152, '#cf6467'], [3.16, '#da5f63'],
  ]))
  R(5.68, 3.16, 6.62 - 5.68, 3.62 - 3.16, VG(3.16, 3.60, [
    [3.16, '#da5f63'], [3.42, '#da5f63'], [3.445, '#d16468'], [3.465, '#c26f73'], [3.48, '#9c8575'], [3.495, '#7a9074'],
    [3.51, '#54a274'], [3.52, '#33b675'], [3.535, '#28c377'], [3.55, '#27c778'], [3.57, '#27c877'], [3.60, '#27c877'],
  ]))
  R(6.62, 3.16, 7.087 - 6.62, 0.35, '#da5f63')
  // muted blue strip U5.64-5.84 left of the brown band
  R(5.64, 2.70, 0.20, 3.145 - 2.70, VG(2.70, 3.145, [
    [2.70, '#37b3b0'], [2.74, '#33c4a4'], [2.78, '#31b4ab'], [2.80, '#2ca6b4'], [2.83, '#2a95b8'],
    [2.90, '#2d92b4'], [3.02, '#2e90b3'], [3.05, '#2e9baf'], [3.08, '#36c4a2'], [3.10, '#49b8b0'],
    [3.12, '#7ba09a'], [3.135, '#c47279'], [3.145, '#da5f63'],
  ]))
  R(5.80, 2.82, 0.09, 3.06 - 2.82, HG(5.80, 5.89, [[5.80, 'rgba(46,145,179,1)'], [5.89, 'rgba(46,145,179,0)']]))
  // brown seam patches (only two columns) and blue traces between them
  R(6.22, 2.885, 0.18, 0.16, VG(2.885, 3.045, [[2.885, 'rgba(124,120,107,0)'], [2.90, 'rgba(124,120,107,0.94)'], [3.02, 'rgba(124,120,107,0.94)'], [3.045, 'rgba(124,120,107,0)']]))
  R(6.74, 2.875, 7.087 - 6.74, 0.175, VG(2.875, 3.05, [[2.875, 'rgba(124,120,107,0.9)'], [2.887, 'rgba(124,120,107,0.94)'], [3.02, 'rgba(124,120,107,0.94)'], [3.05, 'rgba(124,120,107,0.35)']]))
  R(5.84, 2.855, 0.36, 0.20, HG(5.84, 6.20, [
    [5.84, 'rgba(90,152,174,0)'], [5.88, 'rgba(106,144,157,0.7)'], [5.92, 'rgba(98,168,196,0.8)'],
    [5.96, 'rgba(105,194,234,0.9)'], [6.00, 'rgba(60,169,223,0.9)'], [6.04, 'rgba(76,168,215,0.9)'],
    [6.08, 'rgba(29,145,205,0.95)'], [6.12, 'rgba(10,137,202,0.95)'], [6.16, 'rgba(94,186,231,0.85)'],
    [6.20, 'rgba(90,170,210,0)'],
  ]))
  R(6.42, 2.855, 0.30, 0.20, HG(6.42, 6.72, [
    [6.42, 'rgba(90,170,210,0)'], [6.44, 'rgba(112,186,219,0.85)'], [6.48, 'rgba(57,167,222,0.9)'],
    [6.52, 'rgba(26,153,215,0.92)'], [6.56, 'rgba(13,138,203,0.95)'], [6.60, 'rgba(85,185,235,0.9)'],
    [6.64, 'rgba(76,179,230,0.9)'], [6.68, 'rgba(98,187,231,0.85)'], [6.72, 'rgba(90,170,210,0)'],
  ]))
  // subtle red modulations: darker seam + brighter inner strip
  slash(6.772, 3.30, 6.762, 3.448, 0.06, 'rgba(196,104,110,0.9)', 'rgba(198,102,110,0.28)', 0.10)
  R(6.835, 3.20, 0.12, 0.27, HG(6.835, 6.955, [[6.835, 'rgba(228,86,96,0)'], [6.86, 'rgba(232,85,94,0.75)'], [6.93, 'rgba(230,86,95,0.75)'], [6.955, 'rgba(228,86,96,0)']]))
  // green wedge climbing up to the right (top edge V3.44-3.55)
  P([[6.62, 3.487], [6.665, 3.489], [6.71, 3.487], [6.74, 3.48], [6.762, 3.458], [6.79, 3.446], [6.83, 3.452], [6.90, 3.448], [7.00, 3.45], [7.025, 3.46], [7.045, 3.485], [7.062, 3.52], [7.075, 3.56], [7.087, 3.57], [7.087, 3.64], [6.62, 3.64]],
    VG(3.44, 3.60, [[3.44, '#6c947a'], [3.455, '#43b277'], [3.47, '#33bc76'], [3.485, '#29c175'], [3.50, '#24bb72'], [3.525, '#25bd74'], [3.545, '#27c778'], [3.57, '#27c877'], [3.60, '#27c877']]))
  slash(6.762, 3.456, 6.80, 3.447, 0.05, 'rgba(118,146,118,0.85)', 'rgba(120,150,120,0.25)', 0.09)
  slash(6.80, 3.447, 7.02, 3.452, 0.045, 'rgba(112,148,118,0.8)', 'rgba(120,150,120,0.25)', 0.08)
  slash(6.62, 3.486, 6.75, 3.477, 0.05, 'rgba(118,138,114,0.85)', 'rgba(130,140,115,0.25)', 0.085)
  // cyan/blue sliver under the pillar edge
  blob(6.69, 3.585, 0.055, 0.04, 0.2, 'rgba(64,198,205,0.85)')
  blob(6.69, 3.615, 0.065, 0.035, 0.0, 'rgba(80,186,230,0.9)')
  blob(6.655, 3.622, 0.03, 0.022, 0.2, 'rgba(90,190,238,0.85)')
  // right-edge mauve -> teal-grey column U7.02-7.087
  R(7.02, 3.16, 0.028, 0.46, VG(3.16, 3.62, [[3.16, '#b38392'], [3.40, '#b38592'], [3.43, '#79a398'], [3.46, '#64b19b'], [3.60, '#64b29b'], [3.62, '#62b59a']]))
  R(7.048, 3.16, 0.039, 0.46, VG(3.16, 3.62, [[3.16, '#a892a4'], [3.40, '#9f96a8'], [3.46, '#869aa5'], [3.50, '#7798a2'], [3.54, '#7898a3'], [3.58, '#7a97a5'], [3.62, '#7d9ca8']]))

  // slanted wedge: rose climbs up to the right (diagonal edge (5.78,3.15)->(5.48,3.46))
  P([[5.82, 3.13], [5.82, 3.62], [5.44, 3.62], [5.44, 3.54], [5.48, 3.46], [5.62, 3.30], [5.74, 3.17]],
    VG(3.13, 3.60, [
      [3.13, '#cb6d70'], [3.16, '#da5f63'], [3.42, '#da5f63'], [3.44, '#d56468'], [3.46, '#c26f6f'],
      [3.48, '#948374'], [3.50, '#579c73'], [3.52, '#2eaa6f'], [3.54, '#24b06f'], [3.57, '#27c877'], [3.60, '#27c877'],
    ]))
  slash(5.78, 3.15, 5.48, 3.46, 0.058, '#be6e76', 'rgba(170,110,130,0.32)', 0.105)
  slash(5.765, 3.16, 5.495, 3.445, 0.024, '#c26f6f')
  blob(5.46, 3.38, 0.088, 0.045, 0.62, '#8a9cc0')
  blob(5.455, 3.378, 0.056, 0.026, 0.62, '#92a0c0')

  // ================= back pillar (overlaps band top; raw ref V) =================
  ctx.save()
  ctx.translate(0, -0.02)
  P([[5.82, 1.942], [6.155, 1.942], [6.155, 2.27], [6.10, 2.34], [5.90, 2.56], [5.84, 2.64], [5.82, 2.68]],
    VG(1.942, 2.68, [
      [1.942, '#76bab2'], [1.952, '#86bcb7'], [1.962, '#9dc3cb'], [1.974, '#aac6d2'], [1.986, '#aec8d4'], [2.00, '#b0cad6'],
      [2.22, '#b0cad6'], [2.30, '#aec7d4'], [2.40, '#a4beca'], [2.68, '#a4beca'],
    ]))
  // blue right flank of the pillar
  P([[5.955, 1.942], [6.155, 1.942], [6.155, 2.25], [6.10, 2.33], [5.985, 2.435], [5.945, 2.43], [5.925, 2.28], [5.93, 2.12], [5.955, 2.02]],
    DG(5.94, 1.95, 6.12, 2.32, [
      [0, '#5cc3e2'], [0.18, '#4fb6e5'], [0.42, '#2c9ad6'], [0.62, '#2294d2'], [0.8, '#5cb8e1'], [0.92, '#86bdd3'], [1, '#9dbdca'],
    ]))
  // top ridge feather: bright cyan diagonal from the pillar edge up to the right shoulder
  slash(5.935, 2.075, 6.125, 1.955, 0.06, DG(5.93, 2.08, 6.14, 1.95, [[0, '#6cc0ea'], [0.35, '#74c6ee'], [0.7, '#5fc4e8'], [1, '#5fc8df']]), 'rgba(110,190,235,0.35)', 0.10)
  slash(6.04, 1.995, 6.115, 1.952, 0.034, 'rgba(120,204,244,0.85)')
  // dark blue vertical slots inside the flank
  slash(5.995, 2.075, 6.025, 2.165, 0.045, DG(5.99, 2.07, 6.03, 2.17, [[0, '#138fcc'], [0.35, '#0686c8'], [0.7, '#0988ca'], [1, 'rgba(40,150,212,0.8)']]), 'rgba(30,130,205,0.4)', 0.08)
  slash(6.115, 1.965, 6.118, 2.06, 0.04, DG(6.11, 1.96, 6.12, 2.07, [[0, '#128fce'], [0.3, '#0787c9'], [0.75, '#0987c8'], [1, 'rgba(40,150,212,0.8)']]), 'rgba(30,130,205,0.4)', 0.075)
  slash(6.095, 2.12, 6.128, 2.16, 0.032, 'rgba(42,156,212,0.9)')
  // bright pale-blue ridge between the slots
  slash(6.045, 2.05, 6.115, 2.095, 0.038, 'rgba(176,216,238,0.92)', 'rgba(150,205,235,0.4)', 0.07)
  // bright ridge below the second slot
  slash(6.05, 2.205, 6.13, 2.158, 0.036, 'rgba(116,200,242,0.9)', 'rgba(100,185,235,0.35)', 0.07)
  // pale left column blends down into the flank curve
  slash(6.02, 1.98, 5.90, 2.20, 0.10, 'rgba(150,196,216,0.35)')
  // crease from (6.02,1.98) to (5.84,2.32)
  slash(6.02, 1.98, 5.84, 2.32, 0.022, '#9ec8db')
  slash(6.025, 1.975, 5.845, 2.315, 0.010, '#8cacbf')
  // sloped right silhouette edge
  ctx.save()
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(126,170,185,0.6)'
  ctx.lineWidth = 0.026
  ctx.beginPath()
  ctx.moveTo(6.15, 2.25)
  ctx.lineTo(6.10, 2.34)
  ctx.lineTo(5.90, 2.56)
  ctx.lineTo(5.84, 2.64)
  ctx.lineTo(5.82, 2.685)
  ctx.stroke()
  ctx.restore()
  // shaded left edge against the blue strip
  R(5.80, 1.98, 0.04, 2.68 - 1.98, HG(5.80, 5.84, [[5.80, '#79acdb'], [5.84, 'rgba(121,172,219,0)']]))
  ctx.restore()

  // light cyan column U6.175-6.245 right of the pillar (raw ref V)
  ctx.save()
  ctx.translate(0, -0.02)
  R(6.175, 1.935, 0.07, 0.215, VG(1.935, 2.15, [
    [1.935, 'rgba(90,200,214,0.0)'], [1.955, 'rgba(92,200,214,0.9)'], [1.975, '#58c4d6'], [1.995, '#5bcad9'], [2.02, '#55c6d6'],
    [2.04, '#4cc6cc'], [2.06, '#47c7bb'], [2.08, '#53c6a2'], [2.10, '#74c87e'], [2.12, '#acc952'], [2.135, 'rgba(92,198,110,0)'],
  ]))
  ctx.restore()

  // ================= small diamonds =================
  blob(5.86, 2.82, 0.07, 0.045, 0.65, '#b98be9')
  blob(5.86, 2.82, 0.045, 0.028, 0.65, '#c687e9')
  blob(6.02, 2.66, 0.055, 0.04, 0.65, '#a890e2')
  blob(6.02, 2.66, 0.034, 0.023, 0.65, '#bc88de')

  // ================= upper gold marker (V1.895-2.20) =================
  blob(6.302, 1.932, 0.046, 0.03, 0.62, 'rgba(52,112,86,0.4)')
  slash(6.245, 1.862, 6.43, 2.038, 0.058,
    DG(6.23, 1.85, 6.44, 2.05, [[0, '#b8bf4a'], [0.2, '#d2c924'], [0.5, '#d8cd1c'], [0.8, '#d4c920'], [1, '#c2c23a']]),
    'rgba(150,195,70,0.28)', 0.095)
  slash(6.25, 1.87, 6.42, 2.035, 0.016, 'rgba(240,235,110,0.55)')
  blob(6.252, 2.165, 0.055, 0.042, 0.62, '#d6cb25')
  blob(6.248, 2.163, 0.036, 0.028, 0.62, '#e6cb1c')
  blob(6.259, 2.165, 0.024, 0.019, 0.62, '#f2cd15')
  blob(6.268, 2.152, 0.012, 0.009, 0.62, '#f7d216')

  // ================= lower gold bar + slashes (raw ref V) =================
  ctx.save()
  ctx.translate(0, -0.02)

  // ---- blue tongue / mauve front patch U6.40-6.68 V3.05-3.28 ----
  // brown seam tail above the tongue
  blob(6.445, 3.024, 0.06, 0.022, 0.05, 'rgba(122,120,108,0.92)')
  blob(6.492, 3.04, 0.042, 0.018, 0.3, 'rgba(108,134,128,0.8)')
  P([[6.40, 3.05], [6.68, 3.05], [6.68, 3.15], [6.645, 3.17], [6.60, 3.192], [6.56, 3.212], [6.52, 3.222], [6.46, 3.226], [6.40, 3.232]],
    VG(3.05, 3.235, [
      [3.05, '#48a8d6'], [3.075, '#2e9bd6'], [3.10, '#0e89ca'], [3.13, '#128dcc'], [3.16, '#37a4dc'], [3.19, '#6bb1e0'], [3.21, '#93a3c8'], [3.225, '#a28da8'], [3.235, '#b07a8e'],
    ]))
  // deep blue core + bright rims
  slash(6.505, 3.065, 6.532, 3.128, 0.06, '#0888c9', 'rgba(30,140,210,0.45)', 0.095)
  blob(6.552, 3.122, 0.036, 0.022, 0.25, 'rgba(96,178,232,0.9)')
  blob(6.586, 3.128, 0.032, 0.024, 0.25, 'rgba(74,164,226,0.88)')
  blob(6.452, 3.10, 0.026, 0.042, 0.25, 'rgba(94,196,228,0.9)')
  blob(6.47, 3.09, 0.022, 0.032, 0.35, 'rgba(64,172,226,0.8)')
  // mauve front band + rose gradient below it
  slash(6.405, 3.228, 6.56, 3.224, 0.06, DG(6.40, 3.22, 6.58, 3.23, [[0, '#9792b6'], [0.35, '#9f8dab'], [0.7, '#a5859f'], [1, '#b47a8f']]), 'rgba(165,120,155,0.35)', 0.10)
  slash(6.555, 3.224, 6.668, 3.148, 0.06, DG(6.55, 3.23, 6.67, 3.14, [[0, '#b07d92'], [0.35, '#b87688'], [0.7, '#cd6776'], [1, 'rgba(214,97,104,0.85)']]), 'rgba(190,105,125,0.35)', 0.10)
  slash(6.41, 3.256, 6.55, 3.252, 0.038, 'rgba(188,112,135,0.88)')
  slash(6.55, 3.252, 6.655, 3.185, 0.038, 'rgba(203,104,119,0.88)')
  // rose-mauve shoulder right of the magenta slash (U6.16-6.24, V3.13-3.16)
  blob(6.17, 3.147, 0.046, 0.028, 0.3, 'rgba(198,122,152,0.9)')
  blob(6.215, 3.142, 0.05, 0.026, 0.35, 'rgba(174,126,120,0.9)')

  // ---- lower gold bar "\" with orange tips + halo ----
  slash(6.243, 3.14, 6.392, 3.357, 0.058,
    DG(6.24, 3.13, 6.42, 3.40, [[0, '#e89a3c'], [0.12, '#efb32c'], [0.35, '#f7c21c'], [0.6, '#f6bf1e'], [0.82, '#eba233'], [1, '#e07a50']]),
    'rgba(245,170,50,0.34)', 0.11)
  slash(6.25, 3.155, 6.385, 3.35, 0.016, 'rgba(255,238,130,0.7)')
  blob(6.25, 3.466, 0.036, 0.026, 0.45, '#e3c52a')
  blob(6.254, 3.464, 0.021, 0.014, 0.45, '#f2cd16')
  blob(6.278, 3.456, 0.02, 0.014, 0.5, '#ea9f3a')
  // ---- magenta slash + companion + second magenta slash ----
  slash(5.872, 3.16, 5.905, 3.198, 0.06, DG(5.87, 3.155, 5.91, 3.20, [[0, '#d379d4'], [0.5, '#da83e6'], [1, '#e177e4']]), 'rgba(225,110,235,0.34)', 0.105)
  slash(5.898, 3.192, 5.953, 3.255, 0.06, DG(5.89, 3.19, 5.955, 3.26, [[0, '#e177e4'], [0.5, '#e375e2'], [1, '#df76d8']]), 'rgba(225,110,235,0.36)', 0.105)
  slash(5.91, 3.205, 5.948, 3.25, 0.022, 'rgba(246,170,246,0.85)')
  slash(5.88, 3.165, 5.90, 3.192, 0.016, 'rgba(240,180,250,0.7)')
  blob(5.876, 3.146, 0.03, 0.026, 0.2, 'rgba(160,130,235,0.7)')
  slash(6.108, 3.168, 6.142, 3.098, 0.052, DG(6.10, 3.17, 6.15, 3.09, [[0, '#df658c'], [0.35, '#e270b6'], [0.65, '#e473dc'], [1, '#c98ce6']]), 'rgba(165,115,235,0.55)', 0.11)
  blob(6.035, 3.112, 0.033, 0.038, 0.3, 'rgba(96,190,242,0.9)')
  blob(6.10, 3.108, 0.026, 0.028, 0.2, 'rgba(168,150,241,0.85)')
  ctx.restore()

  // ================= lower zone: green base, dashes, blue band, slab, pillar (raw ref V) =================
  ctx.save()
  ctx.translate(0, -0.02)

  const strokePoly = (pts: [number, number][], w: number, c: string) => {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = c
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.stroke()
    ctx.restore()
  }

  // ---- green base left of the slab diagonal ----
  R(4.86, 3.56, 5.50 - 4.86, 4.085 - 3.56, '#27c877')
  R(4.923, 3.55, 5.115 - 4.923, 4.085 - 3.55, '#24c962')
  R(5.075, 3.55, 0.05, 4.085 - 3.55, HG(5.075, 5.125, [[5.075, 'rgba(36,201,98,0.9)'], [5.125, 'rgba(36,201,98,0)']]))
  R(4.95, 3.56, 0.13, 0.34, 'rgba(48,214,116,0.22)')
  // bright green highlight column bottom-left (U5.00-5.06, V4.05-4.11)
  R(4.995, 4.05, 0.06, 4.11 - 4.05, VG(4.05, 4.11, [[4.05, 'rgba(58,214,120,0)'], [4.065, '#2fd06c'], [4.085, '#3bd776'], [4.10, '#3ed474'], [4.11, '#46c886']]))

  // green dash column at U~5.142 on a 0.19 lattice
  const colDashes: [number, number, string][] = [
    [5.142, 1.885, '#4fd0a2'],
    [5.140, 2.075, '#4bd29d'],
    [5.142, 2.265, '#4bd0a0'],
    [5.138, 2.455, '#4bcf9f'],
    [5.142, 2.645, '#4ad2a0'],
    [5.140, 2.835, '#4ed29d'],
    [5.142, 3.025, '#4ed49a'],
    [5.140, 3.215, '#4ccfa4'],
    [5.142, 3.405, '#7ab678'],
    [5.140, 3.595, '#52d38e'],
    [5.142, 3.785, '#50d28c'],
    [5.140, 3.975, '#46cd96'],
  ]
  colDashes.forEach(([u, v, c]) => {
    blob(u, v, 0.046, 0.072, -0.42, 'rgba(84,224,150,0.2)')
    blob(u, v, 0.032, 0.056, -0.42, 'rgba(78,216,158,0.82)')
    blob(u, v, 0.022, 0.042, -0.42, c)
  })

  // dash row V~3.995 on the green base left of the slab
  const baseDashesL: [number, string][] = [[5.10, '#44cd93'], [5.28, '#44cd8c'], [5.46, '#44cd90']]
  baseDashesL.forEach(([u, c]) => {
    blob(u, 3.995, 0.066, 0.036, 0, 'rgba(54,204,134,0.35)')
    blob(u, 3.995, 0.048, 0.026, 0, c)
  })

  // ---- blue band along the bottom-left (left of the slab diagonal) ----
  P([[5.02, 4.16], [5.035, 4.155], [5.06, 4.105], [5.10, 4.085], [5.50, 4.085], [5.50, 4.16]],
    VG(4.085, 4.16, [
      [4.085, '#4aa6c0'], [4.096, '#3d84cd'], [4.11, '#3c7dd1'], [4.13, '#4682d3'], [4.145, '#5286cc'], [4.16, '#628dc7'],
    ]))

  // ---- blue field below the slab top edge inside the clip (raw V4.15-4.24) ----
  R(5.00, 4.155, 5.81 - 5.00, 4.24 - 4.155, VG(4.155, 4.24, [
    [4.155, '#5e8bc9'], [4.16, '#638dc7'], [4.17, '#7795c2'], [4.18, '#8099be'], [4.19, '#8099be'], [4.20, '#7896c1'],
    [4.21, '#698dc5'], [4.22, '#5886cb'], [4.23, '#467dcf'], [4.24, '#4179d0'],
  ]))
  // brighter top blobs U5.15-5.24 + subtle lighter streaks
  R(5.145, 4.163, 0.09, 0.032, 'rgba(134,158,190,0.75)')
  R(5.085, 4.235, 0.04, 0.10, 'rgba(86,140,226,0.35)')
  R(5.33, 4.235, 0.045, 0.11, 'rgba(82,138,224,0.32)')

  // ---- slate-teal left strip U4.923-5.00 (V3.98-4.24) ----
  R(4.923, 3.98, 0.08, 4.24 - 3.98, HG(4.93, 5.02, [[4.93, '#709496'], [4.945, '#7da2a4'], [4.955, '#78ada0'], [4.97, '#5db48f'], [4.985, '#44bd7b'], [4.995, '#2fc76a'], [5.00, '#2bc668'], [5.02, '#27c765']]))
  R(4.923, 4.14, 0.085, 4.24 - 4.14, VG(4.14, 4.24, [
    [4.14, 'rgba(112,150,168,0.35)'], [4.17, 'rgba(120,158,180,0.72)'], [4.19, 'rgba(126,158,190,0.86)'], [4.21, 'rgba(112,146,188,0.5)'],
    [4.22, 'rgba(84,126,190,0.72)'], [4.23, 'rgba(64,118,200,0.82)'], [4.24, 'rgba(56,110,204,0.9)'],
  ]))

  // ---- soft teal feather along the slab/pillar top edge (U5.80-6.20) ----
  R(5.80, 3.658, 0.40, 0.062, VG(3.658, 3.72, [
    [3.658, 'rgba(60,192,140,0)'], [3.666, 'rgba(64,194,146,0.72)'], [3.68, 'rgba(98,188,164,0.92)'], [3.70, 'rgba(146,190,200,0.95)'], [3.72, 'rgba(172,200,212,0.95)'],
  ]))
  R(5.80, 3.66, 0.05, 0.06, 'rgba(70,170,136,0.5)')
  R(6.10, 3.66, 0.10, 0.06, VG(3.66, 3.72, [[3.66, 'rgba(60,192,140,0)'], [3.68, 'rgba(92,182,156,0.75)'], [3.70, 'rgba(100,176,170,0.75)'], [3.72, 'rgba(120,170,170,0)']]))

  // ---- diagonal pale slab ----
  P([[5.80, 3.70], [6.16, 3.70], [6.16, 4.155], [5.345, 4.155]],
    VG(3.70, 4.155, [
      [3.70, '#9dbfc8'], [3.72, '#aec9d4'], [3.735, '#b0cad6'], [3.90, '#b0cad6'], [3.92, '#a8cbcf'], [3.94, '#9fcdc8'],
      [3.96, '#a0cccf'], [3.98, '#a2ccde'], [3.99, '#a1cde1'], [4.00, '#a6cde0'], [4.01, '#b1ccda'], [4.02, '#bcccd4'],
      [4.03, '#c1cbd1'], [4.04, '#c1cad1'], [4.05, '#bcc7d1'], [4.06, '#b1c1d2'], [4.07, '#a2bad4'], [4.08, '#8caed6'],
      [4.09, '#74a0d9'], [4.10, '#6195da'], [4.11, '#558edb'], [4.12, '#4f8adb'], [4.13, '#4f89d7'], [4.14, '#578cd3'], [4.155, '#5e90d0'],
    ]))
  // bright blue bottom of the slab band near the left diagonal
  P([[5.345, 4.155], [5.42, 4.085], [5.52, 4.085], [5.52, 4.155]], VG(4.085, 4.155, [[4.085, '#3f86c8'], [4.10, '#4284d4'], [4.12, '#4782d8'], [4.14, '#5286d2'], [4.155, '#5c8ccd']]))

  // slab dashes along V~3.99
  blob(5.68, 4.0, 0.056, 0.03, 0, 'rgba(120,208,190,0.5)')
  blob(5.68, 3.998, 0.04, 0.022, 0, 'rgba(150,214,196,0.85)')
  blob(5.86, 4.0, 0.056, 0.03, 0, 'rgba(112,204,190,0.55)')
  blob(5.86, 3.998, 0.04, 0.022, 0, 'rgba(124,206,196,0.9)')
  blob(6.035, 3.975, 0.052, 0.038, -0.15, 'rgba(116,208,178,0.65)')
  blob(6.038, 3.97, 0.036, 0.028, -0.15, 'rgba(104,212,152,0.92)')
  blob(6.04, 3.962, 0.02, 0.016, -0.15, 'rgba(96,220,146,0.88)')

  // ---- foot-region background right of the pillar (transition band V4.04-4.24) ----
  R(6.02, 4.04, 7.087 - 6.02, 0.035, VG(4.04, 4.075, [[4.04, 'rgba(36,201,98,0.4)'], [4.055, '#24c962'], [4.075, '#23c460']]))
  R(6.02, 4.075, 7.087 - 6.02, 0.065, VG(4.075, 4.14, [[4.075, '#23b85d'], [4.10, '#24bd62'], [4.125, '#29c367'], [4.14, '#31c46c']]))
  R(6.02, 4.14, 7.087 - 6.02, 0.065, VG(4.14, 4.205, [
    [4.14, '#31c46c'], [4.152, '#3ec174'], [4.16, '#57b789'], [4.17, '#6baf99'], [4.18, '#7aa9a3'], [4.19, '#7aa3a2'], [4.20, '#74969b'], [4.205, '#6d8d93'],
  ]))
  R(6.02, 4.205, 7.087 - 6.02, 0.045, VG(4.205, 4.25, [
    [4.205, '#6d8d93'], [4.215, '#5f8385'], [4.225, '#4f7273'], [4.235, '#3f5b60'], [4.245, '#334a54'], [4.25, '#2c404f'],
  ]))

  // ---- front pillar face (right of crease, bounded by the foot cut diagonal) ----
  const cutPts: [number, number][] = [[6.155, 3.982], [6.14, 4.02], [6.095, 4.095], [6.027, 4.14], [5.99, 4.20], [5.945, 4.27], [5.885, 4.32], [5.86, 4.38], [5.85, 4.44]]
  P([[6.16, 3.70], [6.155, 3.70], [6.155, 3.982], [6.14, 4.02], [6.095, 4.095], [6.027, 4.14], [5.99, 4.20], [5.945, 4.27], [5.885, 4.32], [5.86, 4.38], [5.85, 4.44], [5.81, 4.44], [5.81, 4.07], [5.815, 4.07], [5.835, 4.045], [5.855, 4.02], [5.87, 4.015], [5.91, 4.00], [5.93, 3.895], [5.955, 3.875], [5.98, 3.855], [6.03, 3.83], [6.055, 3.80], [6.08, 3.77], [6.105, 3.75], [6.13, 3.73]],
    VG(3.70, 4.24, [
      [3.70, '#8fb5bd'], [3.72, '#a2bfc9'], [3.74, '#a4beca'], [3.90, '#a4beca'], [3.98, '#a6bfc5'], [4.00, '#a9bfc4'], [4.02, '#b1bcc3'],
      [4.04, '#b5bdc3'], [4.10, '#b6bec3'], [4.13, '#b5bdc3'], [4.14, '#b1bac1'], [4.16, '#a5b1bd'], [4.18, '#9ca9ba'], [4.20, '#97a5b6'], [4.24, '#8792a0'],
    ]))
  // pillar left-edge highlight stripe
  R(5.813, 4.07, 0.032, 4.24 - 4.07, VG(4.07, 4.24, [
    [4.07, 'rgba(157,177,200,0)'], [4.085, '#9db1c8'], [4.14, '#9db1c7'], [4.16, '#9dadbf'], [4.18, '#95a4ba'], [4.20, '#8fa5c0'], [4.22, '#98adc5'], [4.24, '#99aec7'],
  ]))
  // soft pale-to-green blend along the pillar right edge (V3.70-4.02)
  R(6.13, 3.70, 0.07, 0.33, HG(6.13, 6.20, [[6.13, 'rgba(160,190,195,0)'], [6.155, 'rgba(112,184,170,0.95)'], [6.175, 'rgba(66,188,140,0.8)'], [6.20, 'rgba(39,200,119,0)']]))
  // cut-edge blending shadow (V4.0-4.24)
  strokePoly(cutPts.slice(0, 8), 0.07, 'rgba(84,150,130,0.42)')
  strokePoly(cutPts.slice(5, 8), 0.06, 'rgba(92,108,124,0.6)')
  strokePoly(cutPts.slice(5, 8), 0.028, 'rgba(64,80,96,0.62)')

  // ---- crease between slab and pillar ----
  const creasePts: [number, number][] = [[6.15, 3.70], [6.134, 3.718], [6.10, 3.756], [6.06, 3.80], [6.02, 3.844], [5.98, 3.888], [5.94, 3.932], [5.90, 3.976], [5.86, 4.02], [5.835, 4.048], [5.815, 4.07]]
  strokePoly(creasePts, 0.06, 'rgba(140,170,188,0.5)')
  strokePoly(creasePts, 0.026, '#88a7ba')
  strokePoly([[5.83, 3.81], [5.95, 3.885], [5.90, 3.99]], 0.03, 'rgba(206,224,234,0.35)')

  // ---- green base dashes at V~3.995 right of the pillar ----
  const baseDashesR: [number, string][] = [[6.205, '#4fd0a0'], [6.385, '#48ce94'], [6.565, '#46cd9a'], [6.745, '#4acb9c'], [6.925, '#48cc96'], [7.075, '#43c890']]
  baseDashesR.forEach(([u, c]) => {
    blob(u, 3.992, 0.07, 0.032, 0, 'rgba(60,200,132,0.35)')
    blob(u, 3.992, 0.05, 0.022, 0, 'rgba(66,204,140,0.6)')
    blob(u, 3.992, 0.03, 0.014, 0, c)
  })

  ctx.restore()
  ctx.restore() // glass-body clip

  // ============ right-of-frame side panel U7.087-7.42 (raw ref V) ============
  ctx.save()
  ctx.translate(0, -0.02)
  // navy base of the side panel
  R(7.087, 1.845, 7.42 - 7.087, 4.34 - 1.845, '#293549')
  // top transition: blue top face -> grey-blue -> teal
  R(7.087, 1.845, 7.35 - 7.087, 0.09,
    VG(1.845, 1.935, [
      [1.845, '#4289ed'], [1.86, '#448fe0'], [1.875, '#4692cf'], [1.885, '#448bc5'],
      [1.895, '#3f82a0'], [1.905, '#356f7c'], [1.915, '#306d6d'], [1.935, '#306d6d'],
    ]))
  R(7.35, 1.845, 7.42 - 7.35, 0.105,
    VG(1.845, 1.95, [
      [1.845, '#4286ec'], [1.86, '#4685de'], [1.875, '#4b82c6'], [1.888, '#4375a8'], [1.90, '#3a5f88'],
      [1.915, '#2d435c'], [1.93, '#293549'], [1.95, '#293549'],
    ]))
  // teal field V1.925-2.84 (to the left of the navy right edge)
  R(7.087, 1.925, 7.345 - 7.087, 2.84 - 1.925,
    VG(1.925, 2.84, [
      [1.925, '#306d6d'], [2.72, '#306d6d'], [2.745, '#306d6d'], [2.765, '#397c70'], [2.785, '#4f8578'],
      [2.805, '#767f79'], [2.822, '#9a6d6d'], [2.84, '#ae5c62'],
    ]))
  R(7.087, 1.925, 0.034, 2.84 - 1.925, '#3a7375')
  R(7.087, 1.925, 0.014, 2.84 - 1.925, 'rgba(70,132,136,0.7)')
  // right side of the teal field darkens into navy before the lower panel
  R(7.30, 1.925, 0.045, 2.84 - 1.925,
    HG(7.30, 7.345, [[7.30, 'rgba(50,100,110,0)'], [7.32, 'rgba(52,90,108,0.55)'], [7.345, 'rgba(44,62,82,0.85)']]))
  // red rose block; right edge tapers inward with V
  P([[7.15, 2.842], [7.385, 2.842], [7.405, 2.90], [7.405, 3.13], [7.392, 3.185], [7.352, 3.24],
    [7.31, 3.29], [7.265, 3.335], [7.22, 3.38], [7.185, 3.415], [7.145, 3.432], [7.13, 3.432], [7.13, 2.842]],
    VG(2.842, 3.432, [
      [2.842, '#a95d63'], [2.875, '#b45058'], [2.98, '#b55158'], [3.05, '#ac4e55'], [3.12, '#aa5158'],
      [3.18, '#b2575e'], [3.24, '#ac5259'], [3.30, '#aa5057'], [3.36, '#b2575f'], [3.40, '#b25f68'], [3.432, '#ad6d75'],
    ]))
  // left edge columns between the green frame and the rose block (raw ref V2.84-3.18)
  R(7.087, 2.84, 0.030, 0.34, VG(2.84, 3.18, [
    [2.84, '#3cc997'], [2.99, '#39cd97'], [3.07, '#3cca95'], [3.09, '#3ccb97'], [3.11, '#5cc2a0'],
    [3.13, '#8fa58e'], [3.15, '#bd8a82'], [3.18, '#d0636b'],
  ]))
  R(7.115, 2.84, 0.017, 0.33, VG(2.84, 3.17, [
    [2.84, '#4bbb90'], [2.87, '#56b189'], [2.96, '#50b78b'], [3.05, '#4fb78c'], [3.08, '#58b88e'],
    [3.11, '#7aa288'], [3.14, '#ab7e77'], [3.17, '#d36269'],
  ]))
  R(7.130, 2.84, 0.016, 0.33, VG(2.84, 3.17, [
    [2.84, '#7b8f7e'], [2.90, '#838271'], [3.02, '#848170'], [3.08, '#929181'], [3.11, '#a3857c'],
    [3.14, '#bf6f71'], [3.17, '#ce676f'],
  ]))
  R(7.144, 2.86, 0.024, 0.30, HG(7.144, 7.168, [[7.144, 'rgba(138,130,116,0.9)'], [7.154, 'rgba(138,124,116,0.5)'], [7.168, 'rgba(138,120,112,0)']]))
  // bright rose strip on the left frame edge
  R(7.095, 3.12, 0.060, 0.31,
    VG(3.12, 3.43, [[3.12, 'rgba(206,100,108,0.2)'], [3.18, '#d5676f'], [3.29, '#d26870'], [3.39, '#d3666e'], [3.43, 'rgba(184,110,118,0.7)']]))
  R(7.152, 3.16, 0.036, 0.27,
    HG(7.152, 7.188, [[7.152, 'rgba(205,99,107,0.8)'], [7.17, 'rgba(196,94,102,0.45)'], [7.188, 'rgba(190,90,100,0)']]))
  // soft rose/mauve patches on the right side of the red block
  blob(7.326, 2.905, 0.026, 0.050, -0.32, 'rgba(171,124,146,0.86)')
  blob(7.322, 3.072, 0.030, 0.050, -0.32, 'rgba(160,126,148,0.82)')
  blob(7.334, 3.205, 0.032, 0.052, -0.34, 'rgba(166,122,140,0.78)')
  blob(7.374, 3.195, 0.020, 0.050, -0.30, 'rgba(110,80,96,0.65)')
  // blue-grey notch of the dash column cutting into the red tip
  blob(7.298, 3.262, 0.024, 0.036, -0.4, '#8a7d8f')
  blob(7.322, 3.262, 0.024, 0.040, -0.4, '#69819b')
  blob(7.344, 3.264, 0.022, 0.042, -0.4, '#4a6b86')
  // teal field V3.42-4.04
  R(7.087, 3.42, 7.345 - 7.087, 4.04 - 3.42, '#306d6d')
  R(7.087, 3.42, 0.03, 4.04 - 3.42, '#3d7578')
  R(7.16, 3.46, 0.12, 0.56, 'rgba(53,116,113,0.5)')
  // blue-grey column to the left of the navy strip (segmented light/dark along V)
  R(7.292, 3.42, 0.012, 0.615, VG(3.42, 4.035, [
    [3.42, '#37687a'], [3.44, '#386e7b'], [3.48, '#2e6268'], [3.52, '#32706f'], [3.56, '#348071'], [3.60, '#347a73'],
    [3.64, '#30686c'], [3.68, '#32706c'], [3.72, '#347a77'], [3.76, '#347371'], [3.80, '#306668'], [3.84, '#32706d'],
    [3.88, '#35766f'], [3.92, '#34746f'], [3.96, '#337068'], [4.00, '#3c6f84'], [4.02, '#324f5f'], [4.035, '#2e4856'],
  ]))
  R(7.304, 3.40, 0.016, 0.635, VG(3.40, 4.035, [
    [3.40, '#3f6c88'], [3.44, '#3f6a86'], [3.48, '#264458'], [3.52, '#345e70'], [3.56, '#3f6f8b'], [3.60, '#3e6c8b'],
    [3.64, '#254459'], [3.68, '#2c5363'], [3.72, '#3e7589'], [3.76, '#3c6b83'], [3.80, '#29465d'], [3.84, '#2d5263'],
    [3.88, '#3e7589'], [3.92, '#3c6d83'], [3.96, '#2e516b'], [4.00, '#447493'], [4.02, '#2a485e'], [4.035, '#273a4e'],
  ]))
  R(7.320, 3.40, 0.018, 0.635, VG(3.40, 4.035, [
    [3.40, '#446a82'], [3.44, '#385c76'], [3.48, '#23364c'], [3.52, '#33556e'], [3.56, '#467694'], [3.60, '#365a75'],
    [3.64, '#23384e'], [3.68, '#2e4f6a'], [3.72, '#467796'], [3.76, '#3a607b'], [3.80, '#263a50'], [3.84, '#345671'],
    [3.88, '#487999'], [3.92, '#395f7b'], [3.96, '#2a435c'], [4.00, '#2f4a63'], [4.02, '#26394d'], [4.035, '#263246'],
  ]))
  R(7.332, 3.42, 0.024, 0.615, VG(3.42, 4.035, [
    [3.42, '#2e3f55'], [3.44, '#2d3e53'], [3.48, '#27354a'], [3.52, '#2c3b4f'], [3.56, '#37556f'], [3.60, '#2e445a'],
    [3.64, '#273549'], [3.68, '#355570'], [3.72, '#385a74'], [3.76, '#2e445a'], [3.80, '#293a4f'], [3.84, '#36536d'],
    [3.88, '#385973'], [3.92, '#2e455c'], [3.96, '#2a3a50'], [4.00, '#27354a'], [4.02, '#283549'], [4.035, '#273346'],
  ]))
  R(7.352, 3.42, 0.018, 0.615, VG(3.42, 4.035, [
    [3.42, '#283448'], [3.48, '#273347'], [3.52, '#293549'], [3.56, '#2a384d'], [3.60, '#283448'], [3.64, '#273347'],
    [3.68, '#28364a'], [3.72, '#29364b'], [3.76, '#283448'], [3.80, '#283448'], [3.84, '#2a394e'], [3.88, '#283448'],
    [3.92, '#283448'], [3.96, '#283448'], [4.00, '#273346'], [4.035, '#283448'],
  ]))
  // blue-grey blob pushing left onto the green base at V~4.0
  blob(7.262, 3.996, 0.042, 0.030, -0.35, '#5394b2')
  blob(7.26, 3.994, 0.026, 0.020, -0.35, '#68a8be')
  // bottom green glow tapering to the right
  R(7.087, 3.955, 0.16, 0.055, VG(3.955, 4.01, [[3.955, '#6fbfa2'], [3.98, '#59bd8f'], [4.01, '#4cc28c']]))
  R(7.10, 3.955, 0.145, 0.075, VG(3.955, 4.03, [[3.955, 'rgba(89,189,143,0.9)'], [3.99, '#4cc28c'], [4.02, '#469e82'], [4.03, '#3a9176']]))
  R(7.20, 4.00, 7.33 - 7.20, 0.035, VG(4.00, 4.035, [[4.00, 'rgba(62,132,120,0.55)'], [4.02, 'rgba(58,108,118,0.7)'], [4.035, '#2f4b58']]))
  // green strip running down along the left edge of the panel
  R(7.087, 4.02, 7.14 - 7.087, 0.15, VG(4.02, 4.17, [[4.02, '#3a876f'], [4.06, '#3a8572'], [4.10, '#40aa6f'], [4.13, '#43b374'], [4.16, '#2c464e'], [4.17, '#283448']]))
  R(7.14, 4.02, 7.30 - 7.14, 0.10, VG(4.02, 4.12, [[4.02, 'rgba(50,70,92,0.1)'], [4.04, '#32465c'], [4.10, '#2b3d4c'], [4.12, '#293549']]))
  R(7.087, 4.12, 7.42 - 7.087, 0.22, VG(4.12, 4.20, [[4.12, 'rgba(41,53,73,0)'], [4.16, 'rgba(40,52,72,1)'], [4.20, '#293549'], [4.34, '#293549']]))

  // right-of-frame dash columns (raw ref V; centered on ref grid)
  const greenDashes: [number, number, string][] = [
    [7.255, 1.848, '#48cd99'],
    [7.255, 2.025, '#44c67c'],
    [7.255, 2.214, '#43bc7b'],
    [7.255, 2.402, '#44c27b'],
    [7.255, 2.585, '#41ae78'],
    [7.255, 2.772, '#43b379'],
    [7.255, 2.952, '#62b077'],
    [7.260, 3.130, '#5cbe78'],
    [7.260, 3.356, '#45b87a'],
    [7.255, 3.532, '#45c47c'],
    [7.255, 3.721, '#42b479'],
    [7.255, 3.912, '#45c47c'],
  ]
  greenDashes.forEach(([u, v, c]) => {
    blob(u, v, 0.036, 0.068, -0.42, 'rgba(70,200,130,0.14)')
    blob(u, v, 0.028, 0.050, -0.42, 'rgba(70,205,130,0.44)')
    blob(u, v, 0.022, 0.040, -0.42, c)
  })
  const cyanDashes: [number, number, string][] = [
    [7.334, 1.945, '#5289a9'],
    [7.328, 2.105, '#5b93b5'],
    [7.328, 2.280, '#558cab'],
    [7.328, 2.435, '#5389a8'],
    [7.328, 2.590, '#558dad'],
    [7.328, 2.770, '#568eae'],
    [7.328, 2.935, '#a9869a'],
    [7.328, 3.075, '#a88196'],
    [7.328, 3.242, '#8b8ea8'],
    [7.328, 3.410, '#5a92b4'],
    [7.328, 3.580, '#5b94b6'],
    [7.328, 3.730, '#5083a1'],
    [7.328, 3.885, '#5184a3'],
    [7.328, 4.005, '#4a7b9a'],
  ]
  cyanDashes.forEach(([u, v, c]) => {
    blob(u, v, 0.036, 0.062, -0.42, 'rgba(90,140,180,0.20)')
    blob(u, v, 0.026, 0.046, -0.42, c)
  })
  ctx.restore()

  // ============ below-frame band V4.22-4.42 (after glass clip; raw ref V) ============
  ctx.save()
  ctx.translate(0, -0.02)
  // blue field below the pane (U5.00-5.81): grey-blue top -> deep blue bottom
  R(5.00, 4.22, 5.81 - 5.00, 0.20, VG(4.22, 4.42, [
    [4.22, '#5886cb'], [4.23, '#467dcf'], [4.24, '#4179d0'], [4.25, '#3a74d0'], [4.26, '#3872d0'], [4.28, '#3e79d5'],
    [4.30, '#4481d8'], [4.32, '#4c8adf'], [4.34, '#4c8fe8'], [4.36, '#468bef'], [4.38, '#4489ee'], [4.42, '#4387ee'],
  ]))
  // horizontal variation: brighter streaks U5.10 and U5.34, dark shadow stripe U5.61-5.67, light streak U5.69-5.75
  R(5.085, 4.235, 0.04, 0.10, VG(4.235, 4.335, [[4.235, 'rgba(88,142,228,0.4)'], [4.26, 'rgba(82,138,226,0.35)'], [4.335, 'rgba(98,152,238,0.18)']]))
  R(5.33, 4.235, 0.045, 0.11, VG(4.235, 4.345, [[4.235, 'rgba(88,142,228,0.4)'], [4.26, 'rgba(82,138,226,0.35)'], [4.345, 'rgba(98,152,238,0.18)']]))
  R(5.60, 4.27, 0.075, 0.13, VG(4.27, 4.40, [[4.27, 'rgba(56,112,196,0)'], [4.30, 'rgba(56,112,196,0.82)'], [4.38, 'rgba(54,111,198,0.86)'], [4.40, 'rgba(56,112,196,0)']]))
  R(5.615, 4.295, 0.05, 0.09, 'rgba(54,112,200,0.5)')
  R(5.685, 4.34, 0.07, 0.06, VG(4.34, 4.40, [[4.34, 'rgba(86,144,228,0.45)'], [4.36, 'rgba(80,138,224,0.6)'], [4.40, 'rgba(84,142,226,0)']]))
  R(5.745, 4.32, 0.05, 0.06, 'rgba(84,145,232,0.35)')
  // left-of-frame strip columns continued (U4.923-5.00)
  R(4.923, 4.23, 0.077, 0.19, VG(4.23, 4.42, [[4.23, '#3f70c8'], [4.24, '#356fcc'], [4.26, '#336dcd'], [4.28, '#3771cf'], [4.30, '#417dd5'], [4.32, '#4a88de'], [4.34, '#498be6'], [4.36, '#4389ee'], [4.42, '#448aef']]))
  R(4.923, 4.23, 0.077, 0.19, HG(4.923, 5.00, [[4.923, 'rgba(50,80,160,0.32)'], [4.955, 'rgba(70,130,215,0.12)'], [5.00, 'rgba(90,160,240,0)']]))
  // dark slate base right of the pillar foot (U5.86-7.087)
  R(5.86, 4.225, 7.087 - 5.86, 0.06, VG(4.225, 4.285, [[4.225, '#465f66'], [4.24, '#334a54'], [4.26, '#293549'], [4.285, '#293549']]))
  R(5.86, 4.285, 7.087 - 5.86, 0.16, '#293549')
  // pale pillar foot continuing below the pane
  P([[5.81, 4.22], [5.985, 4.22], [5.945, 4.27], [5.885, 4.32], [5.86, 4.38], [5.85, 4.44], [5.81, 4.44]],
    VG(4.22, 4.44, [
      [4.22, '#97a4b5'], [4.24, '#a3adb9'], [4.26, '#a7afb8'], [4.28, '#adb3bc'], [4.30, '#adb3bc'], [4.32, '#a4aeb9'], [4.34, '#929dab'], [4.36, '#7e8b9d'],
      [4.38, '#687789'], [4.40, '#4d5b6e'], [4.42, '#34425a'], [4.44, '#293549'],
    ]))
  // left-edge highlight stripe + blue blend
  R(5.813, 4.22, 0.032, 0.20, VG(4.22, 4.42, [[4.22, '#99aec7'], [4.26, '#9bafc8'], [4.30, '#a0b1c7'], [4.34, '#a2b2c7'], [4.36, '#9daec5'], [4.38, '#879cb7'], [4.42, '#566882']]))
  R(5.798, 4.22, 0.024, 0.20, HG(5.798, 5.822, [[5.798, 'rgba(70,120,205,0.75)'], [5.822, 'rgba(70,120,205,0)']]))
  // foot cut shadow toward the navy base
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = 'rgba(92,106,124,0.6)'
  ctx.lineWidth = 0.06
  ctx.beginPath()
  ctx.moveTo(5.985, 4.22)
  ctx.lineTo(5.945, 4.27)
  ctx.lineTo(5.885, 4.32)
  ctx.lineTo(5.86, 4.38)
  ctx.lineTo(5.85, 4.44)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(41,53,73,0.88)'
  ctx.lineWidth = 0.024
  ctx.beginPath()
  ctx.moveTo(5.99, 4.22)
  ctx.lineTo(5.95, 4.27)
  ctx.lineTo(5.89, 4.32)
  ctx.lineTo(5.864, 4.38)
  ctx.lineTo(5.854, 4.44)
  ctx.stroke()
  ctx.restore()
  ctx.restore()

  // ============ translucent frame stroke (auto-tints over the cells; top side is the gradient band) ============
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = 'rgba(150,165,178,0.82)'
  ctx.lineWidth = 0.05
  ctx.beginPath()
  ctx.moveTo(gx1, gy0 + 0.018)
  ctx.lineTo(gx1, gy1 - 0.05)
  ctx.quadraticCurveTo(gx1, gy1, gx1 - 0.05, gy1)
  ctx.lineTo(gx0 + 0.05, gy1)
  ctx.quadraticCurveTo(gx0, gy1, gx0, gy1 - 0.05)
  ctx.lineTo(gx0, gy0 + 0.018)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(208,226,240,0.42)'
  ctx.lineWidth = 0.013
  ctx.beginPath()
  ctx.moveTo(gx1 - 0.022, gy0 + 0.035)
  ctx.lineTo(gx1 - 0.022, gy1 - 0.056)
  ctx.quadraticCurveTo(gx1 - 0.022, gy1 - 0.022, gx1 - 0.056, gy1 - 0.022)
  ctx.lineTo(gx0 + 0.056, gy1 - 0.022)
  ctx.quadraticCurveTo(gx0 + 0.022, gy1 - 0.022, gx0 + 0.022, gy1 - 0.056)
  ctx.lineTo(gx0 + 0.022, gy0 + 0.035)
  ctx.stroke()
  ctx.restore()

  // green cell tints showing through the left/right frame runs
  ctx.save()
  ctx.lineCap = 'butt'
  ctx.strokeStyle = VG(2.72, 3.14, [
    [2.72, 'rgba(56,190,160,0)'], [2.76, 'rgba(52,200,152,0.55)'], [2.80, 'rgba(42,200,152,0.55)'],
    [2.88, 'rgba(40,200,150,0.48)'], [2.94, 'rgba(34,212,142,0.85)'], [3.06, 'rgba(36,214,140,0.85)'],
    [3.12, 'rgba(60,196,164,0)'],
  ])
  ctx.lineWidth = 0.05
  ctx.beginPath()
  ctx.moveTo(gx1, 2.72)
  ctx.lineTo(gx1, 3.14)
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(gx0, 2.74)
  ctx.lineTo(gx0, 3.12)
  ctx.stroke()
  ctx.restore()

  // green cell tint bleeding onto the panel edge
  R(7.087, 2.74, 0.042, 3.13 - 2.74, VG(2.74, 3.13, [
    [2.74, 'rgba(56,200,152,0)'], [2.78, 'rgba(46,202,152,0.55)'], [2.86, 'rgba(40,200,150,0.6)'],
    [2.96, 'rgba(34,212,142,0.85)'], [3.06, 'rgba(36,214,140,0.85)'], [3.13, 'rgba(56,196,160,0)'],
  ]))

  // ============ corner dashes on the top face ============
  slash(4.9545, 1.7255, 5.0675, 1.6125, 0.046, '#4ecb93', 'rgba(70,200,150,0.3)', 0.085)
  blob(5.145, 1.688, 0.042, 0.056, -0.5, 'rgba(86,210,150,0.35)')
  blob(5.145, 1.688, 0.026, 0.038, -0.5, '#55c98c')
  slash(7.0585, 1.7375, 7.1835, 1.6085, 0.046, '#4ecb93', 'rgba(70,200,150,0.3)', 0.085)
  blob(7.257, 1.647, 0.07, 0.045, 0.62, 'rgba(70,200,150,0.28)')
  blob(7.257, 1.647, 0.045, 0.027, 0.62, '#4ecb93')

  // ============ left-of-frame strip U4.86-4.923 ============
  // blue sliver above the navy wall
  R(4.86, 1.70, 0.063, 0.22, '#3e85f1')
  // navy column U4.86-4.877
  R(4.86, 1.92, 0.017, 4.20 - 1.92, '#283448')
  // blue-grey glow U4.877-4.923 V1.92-2.85
  R(4.877, 1.92, 0.046, 2.85 - 1.92, HG(4.877, 4.923, [[4.877, '#4881d2'], [4.90, '#4b8ce7'], [4.91, '#5890e0'], [4.923, '#6896d6']]))
  // mauve -> blue turn V2.85-3.24
  R(4.877, 2.85, 0.046, 3.24 - 2.85, VG(2.85, 3.24, [
    [2.85, '#4b8ce7'], [2.93, '#6783ca'], [3.02, '#7e78ab'], [3.14, '#7879b0'], [3.24, '#5b8ce1'],
  ]))
  R(4.877, 3.24, 0.046, 0.06, '#a07078')
  // red block V3.30-3.50
  R(4.877, 3.30, 0.046, 0.20, HG(4.877, 4.923, [[4.877, '#e64a4c'], [4.923, '#f3494a']]))
  R(4.877, 3.50, 0.046, 0.04, '#6a5862')
  // teal shadow V3.54-4.17
  R(4.877, 3.54, 0.046, 4.17 - 3.54, HG(4.877, 4.923, [[4.877, '#314352'], [4.892, '#314352'], [4.908, '#4a6b6e'], [4.923, '#5c7c80']]))
  // dark sill and navy step down to the blue below-frame field
  R(4.86, 4.17, 0.063, 0.045, VG(4.17, 4.215, [[4.17, '#374d58'], [4.19, '#344b56'], [4.205, '#30445d'], [4.215, '#38557e']]))
  R(4.86, 4.215, 0.063, 0.045, VG(4.215, 4.26, [[4.215, '#2e404f'], [4.23, '#334a5e'], [4.245, '#3a5c84'], [4.26, '#4370a8']]))
  R(4.86, 4.26, 0.063, 0.032, VG(4.26, 4.292, [[4.26, '#38557e'], [4.275, '#4574b1'], [4.292, '#4e89d6']]))
  // navy wall + blue column continue to the bottom of the frame
  R(4.86, 4.292, 0.017, 0.16, '#283448')
  R(4.877, 4.292, 0.046, 0.16, VG(4.292, 4.452, [[4.292, '#4e89d6'], [4.31, '#4a86e0'], [4.34, '#4489ec'], [4.452, '#4388ee']]))
}

const paintMidLeftGlass = (ctx: CanvasRenderingContext2D) => {
  ctx.save()
  ctx.translate(0, -0.014)
  const R = (x: number, y: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  const P = (pts: [number, number][], c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const blob = (cx: number, cy: number, len: number, thick: number, rot: number, style: 'blue' | 'cyan' | 'soft') => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    const ell = (rx: number, ry: number, c: string) => {
      ctx.fillStyle = c
      ctx.beginPath()
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
      ctx.fill()
    }
    const hx = len / 2
    const hy = thick / 2
    if (style === 'soft') {
      ell(hx + 0.03, hy + 0.03, 'rgba(84,196,220,0.35)')
      ell(hx, hy, 'rgba(90,204,226,0.88)')
      ell(hx * 0.62, hy * 0.55, 'rgba(120,216,234,0.85)')
    } else {
      ell(hx + 0.035, hy + 0.035, style === 'blue' ? 'rgba(64,166,224,0.42)' : 'rgba(74,190,216,0.40)')
      ell(hx, hy, style === 'blue' ? '#369fda' : '#4dc0dc')
      ell(hx * 0.80, hy * 0.74, style === 'blue' ? '#0c87c8' : '#108ccc')
      ell(hx * 0.52, hy * 0.34, style === 'blue' ? '#a7d4ec' : '#add7ee')
    }
    ctx.restore()
  }
  const slash = (x0: number, y0: number, x1: number, y1: number, lw: number, c0: string, c1: string) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1)
    g.addColorStop(0, c0)
    g.addColorStop(1, c1)
    ctx.strokeStyle = g
    ctx.lineWidth = lw
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
  }

  /* ---- Left strip U 2.66–2.83 ---- */
  R(2.66, 5.90, 0.165, 1.13, '#283447')
  R(2.78, 6.0, 0.032, 1.0, '#334a56')
  let g = ctx.createLinearGradient(0, 7.04, 0, 7.96)
  g.addColorStop(0, '#3f79d0')
  g.addColorStop(0.12, '#447fd9')
  g.addColorStop(0.26, '#4f94fb')
  g.addColorStop(0.60, '#4f94fb')
  g.addColorStop(0.71, '#3e85f0')
  g.addColorStop(1, '#3d82eb')
  ctx.fillStyle = g
  ctx.fillRect(2.66, 7.04, 0.20, 0.92)
  R(2.785, 7.06, 0.05, 0.21, '#4981d6')
  R(2.785, 7.27, 0.05, 0.30, '#5d9bf8')
  R(2.785, 7.57, 0.05, 0.13, '#4083e8')
  R(2.79, 7.70, 0.035, 0.26, '#5f92db')

  /* ---- Top band above the glass pane (V 5.42–5.90, U 2.83–4.98) ---- */
  const poly = (pts: [number, number][], style: string | CanvasGradient) => {
    ctx.fillStyle = style
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const colG = (x0: number, x1: number, stops: [number, string][]) => {
    const yA = stops[0][0]
    const yB = stops[stops.length - 1][0]
    const cg = ctx.createLinearGradient(0, yA, 0, yB)
    for (const [yy, cc] of stops) cg.addColorStop(Math.max(0, Math.min(1, (yy - yA) / (yB - yA))), cc)
    ctx.fillStyle = cg
    ctx.fillRect(x0, yA, x1 - x0, yB - yA)
  }
  const bandT = (x0: number, x1: number, y0: number, y1: number, c0: string, c1: string, c2?: string) => {
    const b = ctx.createLinearGradient(0, y0, 0, y1)
    b.addColorStop(0, c0)
    if (c2) {
      b.addColorStop(0.42, c1)
      b.addColorStop(1, c2)
    } else {
      b.addColorStop(1, c1)
    }
    ctx.fillStyle = b
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
  }
  // 1) Solid red slab field (V 5.42–5.615)
  R(2.83, 5.42, 0.085, 0.195, '#f34849')
  R(2.915, 5.42, 0.04, 0.195, '#dc4649')
  R(2.955, 5.42, 1.345, 0.195, '#f44849')
  // right half: pink seam, dark-red slab, seam gradient, slate panel, blue ramp, blue wall
  R(4.300, 5.42, 0.026, 0.195, '#e55657')
  R(4.326, 5.42, 0.050, 0.195, '#c94849')
  R(4.376, 5.42, 0.118, 0.195, '#bc3839')
  g = ctx.createLinearGradient(4.494, 0, 4.625, 0)
  g.addColorStop(0.000, '#bc3839')
  g.addColorStop(0.080, '#bc393a')
  g.addColorStop(0.160, '#bd3c3d')
  g.addColorStop(0.270, '#bf4142')
  g.addColorStop(0.390, '#bf4b4d')
  g.addColorStop(0.500, '#aa5055')
  g.addColorStop(0.620, '#7b4853')
  g.addColorStop(0.730, '#4a3f4e')
  g.addColorStop(0.850, '#323a4d')
  g.addColorStop(1.000, '#2c3549')
  ctx.fillStyle = g
  ctx.fillRect(4.494, 5.42, 0.131, 0.195)
  // faint warm-top / cool-bottom tint on the seam columns
  g = ctx.createLinearGradient(0, 5.42, 0, 5.615)
  g.addColorStop(0.00, 'rgba(150,46,50,0.24)')
  g.addColorStop(0.45, 'rgba(90,44,60,0)')
  g.addColorStop(1.00, 'rgba(64,66,104,0.30)')
  ctx.fillStyle = g
  ctx.fillRect(4.552, 5.42, 0.073, 0.195)
  // slate panel + blue ramp
  g = ctx.createLinearGradient(4.625, 0, 4.90, 0)
  g.addColorStop(0.000, '#2c374b')
  g.addColorStop(0.055, '#293549')
  g.addColorStop(0.250, '#293448')
  g.addColorStop(0.490, '#283347')
  g.addColorStop(0.680, '#283347')
  g.addColorStop(0.727, '#2a384c')
  g.addColorStop(0.745, '#2b394e')
  g.addColorStop(0.782, '#314868')
  g.addColorStop(0.800, '#354f73')
  g.addColorStop(0.854, '#436da4')
  g.addColorStop(0.909, '#4b84d0')
  g.addColorStop(0.945, '#4887e3')
  g.addColorStop(0.964, '#4788e5')
  g.addColorStop(1.000, '#4489ee')
  ctx.fillStyle = g
  ctx.fillRect(4.625, 5.42, 0.275, 0.195)
  // bottom lift in the panel
  g = ctx.createLinearGradient(0, 5.42, 0, 5.615)
  g.addColorStop(0.00, 'rgba(34,46,72,0)')
  g.addColorStop(0.55, 'rgba(40,54,80,0)')
  g.addColorStop(1.00, 'rgba(48,68,98,0.42)')
  ctx.fillStyle = g
  ctx.fillRect(4.64, 5.42, 0.175, 0.195)
  // blue wall panel (U 4.90–4.98)
  g = ctx.createLinearGradient(0, 5.42, 0, 5.615)
  g.addColorStop(0.00, '#3e85f1')
  g.addColorStop(0.55, '#3f86f0')
  g.addColorStop(1.00, '#4189f2')
  ctx.fillStyle = g
  ctx.fillRect(4.90, 5.42, 0.08, 0.195)

  // 2) Woven red / lavender / green transition (V 5.605–5.787)
  // 2b) left red columns before the weave starts
  g = ctx.createLinearGradient(0, 5.605, 0, 5.787)
  g.addColorStop(0.00, '#f34849')
  g.addColorStop(0.22, '#f24849')
  g.addColorStop(0.36, '#ea4749')
  g.addColorStop(0.475, '#dd4549')
  g.addColorStop(0.60, '#e24649')
  g.addColorStop(0.76, '#ef4749')
  g.addColorStop(1.00, '#f24849')
  ctx.fillStyle = g
  ctx.fillRect(2.875, 5.605, 0.018, 0.182)
  colG(2.892, 2.928, [[5.605, '#ee4849'], [5.625, '#e34649'], [5.650, '#e14649'], [5.672, '#d44448'], [5.684, '#cb4448'], [5.698, '#d04649'], [5.712, '#d44549'], [5.730, '#de4649'], [5.750, '#e44649'], [5.770, '#db4549'], [5.787, '#e24649']])
  R(2.928, 5.605, 0.025, 0.182, '#f44849')
  colG(2.953, 2.973, [[5.605, '#f44849'], [5.660, '#f24849'], [5.685, '#e24649'], [5.700, '#e64649'], [5.720, '#ec4749'], [5.745, '#f34849'], [5.787, '#f34849']])

  // 2e) left lattice columns (exact tone ramps into the weave)
  colG(2.973, 2.985, [[5.608, '#f44849'], [5.618, '#f44849'], [5.628, '#f44849'], [5.638, '#f44849'], [5.648, '#ef4e50'], [5.658, '#e4565c'], [5.668, '#d85b63'], [5.678, '#cd646f'], [5.688, '#c76b77'], [5.698, '#c56f7c'], [5.708, '#c57380'], [5.718, '#c97682'], [5.728, '#ca7781'], [5.738, '#cb7781'], [5.748, '#d06f74'], [5.758, '#d96564'], [5.768, '#e35b58'], [5.778, '#ee5050'], [5.788, '#f04d4f']])
  colG(2.985, 2.997, [[5.608, '#f44849'], [5.618, '#f44848'], [5.628, '#f44848'], [5.638, '#eb5256'], [5.648, '#e25d64'], [5.658, '#d76974'], [5.668, '#c87584'], [5.678, '#bd7e90'], [5.688, '#b88192'], [5.698, '#b58596'], [5.708, '#b48998'], [5.718, '#b38a94'], [5.728, '#b38a92'], [5.738, '#b78686'], [5.748, '#be7e78'], [5.758, '#c57569'], [5.768, '#cc6e60'], [5.778, '#d86258'], [5.788, '#e15955']])
  colG(2.997, 3.009, [[5.608, '#f44849'], [5.618, '#f3494a'], [5.628, '#e8565b'], [5.638, '#dd636c'], [5.648, '#d0717e'], [5.658, '#c18092'], [5.668, '#b38ea5'], [5.678, '#aa92a6'], [5.688, '#a694a7'], [5.698, '#a494a2'], [5.708, '#a0979f'], [5.718, '#9b9d9f'], [5.728, '#9d9b8f'], [5.738, '#a29580'], [5.748, '#a69176'], [5.758, '#a88d6f'], [5.768, '#af8667'], [5.778, '#b77e63'], [5.788, '#bf7661']])
  colG(3.009, 3.021, [[5.608, '#f24a4b'], [5.618, '#eb5357'], [5.628, '#df6069'], [5.638, '#cc7685'], [5.648, '#bb889d'], [5.658, '#b093ab'], [5.668, '#a699b0'], [5.678, '#9a9fb4'], [5.688, '#979ba5'], [5.698, '#96999a'], [5.708, '#909f95'], [5.718, '#89a98f'], [5.728, '#83af86'], [5.738, '#86ac7e'], [5.748, '#88a977'], [5.758, '#8ca472'], [5.768, '#8ea270'], [5.778, '#959b6d'], [5.788, '#a98a6a']])
  colG(3.021, 3.033, [[5.608, '#f04d4f'], [5.618, '#e8565c'], [5.628, '#d86873'], [5.638, '#c47f90'], [5.648, '#b293ab'], [5.658, '#a79eb8'], [5.668, '#9fa1b9'], [5.678, '#9c9aa8'], [5.688, '#949796'], [5.698, '#87a08a'], [5.708, '#80ab85'], [5.718, '#79b480'], [5.728, '#72bb80'], [5.738, '#69c47f'], [5.748, '#71bc79'], [5.758, '#78b576'], [5.768, '#7eb073'], [5.778, '#8da271'], [5.788, '#9f936f']])
  colG(3.033, 3.045, [[5.608, '#ed5053'], [5.618, '#e6595f'], [5.628, '#d76a75'], [5.638, '#c57f90'], [5.648, '#b492a8'], [5.658, '#a99cb5'], [5.668, '#a797ad'], [5.678, '#a3919c'], [5.688, '#97938a'], [5.698, '#84a37e'], [5.708, '#72b67a'], [5.718, '#6ebb7c'], [5.728, '#68c17c'], [5.738, '#69c27b'], [5.748, '#66c57b'], [5.758, '#75b877'], [5.768, '#87a773'], [5.778, '#979970'], [5.788, '#b0826c']])
  colG(3.045, 3.057, [[5.608, '#eb5357'], [5.618, '#e25d64'], [5.628, '#d56c77'], [5.638, '#c58090'], [5.648, '#b88ba0'], [5.658, '#b28ea5'], [5.668, '#b1889d'], [5.678, '#b07d89'], [5.688, '#a38178'], [5.698, '#8b9876'], [5.708, '#77ad78'], [5.718, '#6dba79'], [5.728, '#72b778'], [5.738, '#73b877'], [5.748, '#7ab276'], [5.758, '#85a874'], [5.768, '#9a9570'], [5.778, '#b47d6b'], [5.788, '#ce6666']])
  colG(3.057, 3.069, [[5.608, '#e85459'], [5.618, '#db6169'], [5.628, '#cf707c'], [5.638, '#c37e8f'], [5.648, '#b8899d'], [5.658, '#b78195'], [5.668, '#bb7282'], [5.678, '#bb6672'], [5.688, '#a57872'], [5.698, '#8c9273'], [5.708, '#7ca575'], [5.718, '#7aad75'], [5.728, '#83a874'], [5.738, '#8aa273'], [5.748, '#939b71'], [5.758, '#a18e6e'], [5.768, '#b87969'], [5.778, '#cf6364'], [5.788, '#d16064']])
  colG(3.069, 3.081, [[5.608, '#e15459'], [5.618, '#d56069'], [5.628, '#c86d7a'], [5.638, '#bc7b8d'], [5.648, '#bf7788'], [5.658, '#c26a79'], [5.668, '#bf636d'], [5.678, '#ae6d6d'], [5.688, '#9b7c6e'], [5.698, '#859673'], [5.708, '#77a975'], [5.718, '#78ae75'], [5.728, '#86a573'], [5.738, '#9f906e'], [5.748, '#a7876d'], [5.758, '#b67969'], [5.768, '#c56966'], [5.778, '#ca6164'], [5.788, '#cd5d63']])
  colG(3.081, 3.093, [[5.608, '#d9545a'], [5.618, '#cd5c66'], [5.628, '#c36673'], [5.638, '#ca6471'], [5.648, '#ce5d69'], [5.658, '#c65c66'], [5.668, '#b76267'], [5.678, '#a76e68'], [5.688, '#95836d'], [5.698, '#7d9f73'], [5.708, '#66bb79'], [5.718, '#6bbc79'], [5.728, '#7bb076'], [5.738, '#939971'], [5.748, '#ae806b'], [5.758, '#b77168'], [5.768, '#bc6866'], [5.778, '#c36164'], [5.788, '#cb5d63']])
  // 2f) maze weave (slashes, green blobs, muted glass, steel panel, blue wall): ref-sampled column field (U 3.093–4.98, V 5.605–5.787)
  colG(3.093, 3.113, [[5.605, '#d64d53'], [5.613, '#d45158'], [5.621, '#d85259'], [5.629, '#dd5158'], [5.637, '#df5056'], [5.645, '#d75259'], [5.653, '#cd555b'], [5.661, '#c25a5e'], [5.669, '#b86061'], [5.677, '#ae6865'], [5.685, '#a07869'], [5.693, '#8d8e6e'], [5.701, '#7aa674'], [5.709, '#68bc79'], [5.717, '#5ccb7c'], [5.725, '#5fca7c'], [5.733, '#72b878'], [5.741, '#8f9a71'], [5.749, '#a2846d'], [5.758, '#ae6f68'], [5.768, '#ba6466'], [5.778, '#c65f64'], [5.787, '#cb5d63']])
  colG(3.113, 3.133, [[5.605, '#eb4749'], [5.613, '#ef484a'], [5.621, '#ec4a4c'], [5.629, '#e94b4e'], [5.637, '#e44c50'], [5.645, '#de4e54'], [5.653, '#d85157'], [5.661, '#cf575b'], [5.669, '#c26262'], [5.677, '#b36f68'], [5.685, '#a57c6c'], [5.693, '#96886e'], [5.701, '#879871'], [5.709, '#79a875'], [5.717, '#7caa75'], [5.725, '#8aa173'], [5.733, '#9b9470'], [5.741, '#aa866d'], [5.749, '#b77669'], [5.758, '#c56766'], [5.768, '#cc6064'], [5.778, '#d05d63'], [5.787, '#d35c63']])
  colG(3.133, 3.153, [[5.605, '#f34849'], [5.613, '#f34849'], [5.621, '#f1494b'], [5.629, '#ef4c4e'], [5.637, '#e94f52'], [5.645, '#e0555a'], [5.653, '#d55d63'], [5.661, '#cb656c'], [5.669, '#c06e72'], [5.677, '#b17a78'], [5.685, '#a1877c'], [5.693, '#998e7b'], [5.701, '#a18773'], [5.709, '#ab806d'], [5.717, '#b8796a'], [5.725, '#be7468'], [5.733, '#c66d67'], [5.741, '#cf6565'], [5.749, '#d26264'], [5.758, '#d65e64'], [5.768, '#d95b63'], [5.778, '#d95b63'], [5.787, '#d95b63']])
  colG(3.153, 3.173, [[5.605, '#f24a4b'], [5.613, '#f04c4d'], [5.621, '#ed5052'], [5.629, '#e6575c'], [5.637, '#de5f67'], [5.645, '#d56873'], [5.653, '#c87380'], [5.661, '#bb7d8a'], [5.669, '#b08690'], [5.677, '#b08087'], [5.685, '#b5767b'], [5.693, '#bc6c6e'], [5.701, '#be696a'], [5.709, '#c36667'], [5.717, '#ca6165'], [5.725, '#d15f64'], [5.733, '#d65e63'], [5.741, '#d95c63'], [5.749, '#da5b63'], [5.758, '#d95c63'], [5.768, '#d95c63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.173, 3.193, [[5.605, '#ef4e50'], [5.613, '#e95559'], [5.621, '#e25e65'], [5.629, '#d76974'], [5.637, '#cc7584'], [5.645, '#c08093'], [5.653, '#b8859a'], [5.661, '#b48499'], [5.669, '#b37f92'], [5.677, '#b57786'], [5.685, '#b86d7a'], [5.693, '#bb6570'], [5.701, '#c15f68'], [5.709, '#c65c64'], [5.717, '#cd5c63'], [5.725, '#d05e64'], [5.733, '#d06265'], [5.741, '#d16365'], [5.749, '#d46064'], [5.758, '#d65f64'], [5.768, '#d65f64'], [5.778, '#d85d63'], [5.787, '#d95c62']])
  colG(3.193, 3.213, [[5.605, '#f04d50'], [5.613, '#e8575c'], [5.621, '#dc646d'], [5.629, '#cf7381'], [5.637, '#bf8699'], [5.645, '#b193aa'], [5.653, '#af91a9'], [5.661, '#b2869a'], [5.669, '#b47b8e'], [5.677, '#b57181'], [5.685, '#b96976'], [5.693, '#c0636e'], [5.701, '#c66068'], [5.709, '#c16868'], [5.717, '#bd7068'], [5.725, '#b9796a'], [5.733, '#b0816c'], [5.741, '#ae836c'], [5.749, '#b0816b'], [5.758, '#c27167'], [5.768, '#d56063'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.213, 3.233, [[5.605, '#f24a4c'], [5.613, '#ef4e51'], [5.621, '#e6585f'], [5.629, '#d96873'], [5.637, '#ce7482'], [5.645, '#c67b8b'], [5.653, '#c17f91'], [5.661, '#be7c8d'], [5.669, '#c17180'], [5.677, '#c46773'], [5.685, '#c0686d'], [5.693, '#b76f6b'], [5.701, '#ad7a6b'], [5.709, '#a0886d'], [5.717, '#909871'], [5.725, '#82a774'], [5.733, '#83a874'], [5.741, '#909e71'], [5.749, '#9f916e'], [5.758, '#b47e6a'], [5.768, '#c76c66'], [5.778, '#d46163'], [5.787, '#d95c62']])
  colG(3.233, 3.253, [[5.605, '#f04d50'], [5.613, '#ea5054'], [5.621, '#e55459'], [5.629, '#e2585f'], [5.637, '#e15c64'], [5.645, '#da5f68'], [5.653, '#d55f69'], [5.661, '#ce5f69'], [5.669, '#c56268'], [5.677, '#bb6466'], [5.685, '#b06c65'], [5.693, '#9d806b'], [5.701, '#879770'], [5.709, '#72ac75'], [5.717, '#6cb878'], [5.725, '#6fb978'], [5.733, '#7bb076'], [5.741, '#8f9f72'], [5.749, '#a28e6e'], [5.758, '#b97969'], [5.768, '#c56a66'], [5.778, '#cd6264'], [5.787, '#d15e63']])
  colG(3.253, 3.273, [[5.605, '#dd4a4d'], [5.613, '#d64b4f'], [5.621, '#da4d52'], [5.629, '#dc4f54'], [5.637, '#dd5056'], [5.645, '#da5158'], [5.653, '#d3515a'], [5.661, '#c9545b'], [5.669, '#bc5c5f'], [5.677, '#ab6965'], [5.685, '#997a6a'], [5.693, '#89906f'], [5.701, '#7aa674'], [5.709, '#71b477'], [5.717, '#6fb878'], [5.725, '#74b577'], [5.733, '#80ac75'], [5.741, '#8e9d71'], [5.749, '#9c8e6e'], [5.758, '#ac7c6a'], [5.768, '#bb6c66'], [5.778, '#c56164'], [5.787, '#ca5d63']])
  colG(3.273, 3.293, [[5.605, '#e0484b'], [5.613, '#df484c'], [5.621, '#e0494c'], [5.629, '#e1494d'], [5.637, '#e14a4f'], [5.645, '#d94e54'], [5.653, '#ce515a'], [5.661, '#c1555f'], [5.669, '#ba5864'], [5.677, '#b46267'], [5.685, '#a9766c'], [5.693, '#958d70'], [5.701, '#7ea474'], [5.709, '#6bb978'], [5.717, '#61c47a'], [5.725, '#70b877'], [5.733, '#7eaa74'], [5.741, '#8e9970'], [5.749, '#9d896d'], [5.758, '#ac7869'], [5.768, '#bb6a66'], [5.778, '#c66164'], [5.787, '#cd5d63']])
  colG(3.293, 3.313, [[5.605, '#ed4849'], [5.613, '#ed484a'], [5.621, '#ec4a4c'], [5.629, '#e84d51'], [5.637, '#e35056'], [5.645, '#da5861'], [5.653, '#ca6774'], [5.661, '#bf7180'], [5.669, '#bb7483'], [5.677, '#b3747a'], [5.685, '#a87671'], [5.693, '#97816d'], [5.701, '#8d9270'], [5.709, '#869d72'], [5.717, '#81a673'], [5.725, '#87a473'], [5.733, '#939c71'], [5.741, '#a5896c'], [5.749, '#b57969'], [5.758, '#c56865'], [5.768, '#d15c63'], [5.778, '#d35c63'], [5.787, '#d45c63']])
  colG(3.313, 3.333, [[5.605, '#f14a4b'], [5.613, '#ef4c4f'], [5.621, '#ed4f53'], [5.629, '#e15b63'], [5.637, '#d36b77'], [5.645, '#c37c8d'], [5.653, '#b88598'], [5.661, '#b08b9e'], [5.669, '#a98d9c'], [5.677, '#a7888e'], [5.685, '#a58481'], [5.693, '#a28477'], [5.701, '#a38470'], [5.709, '#a9826c'], [5.717, '#ae826b'], [5.725, '#b77b6a'], [5.733, '#c37067'], [5.741, '#d16364'], [5.749, '#da5b62'], [5.758, '#d95b63'], [5.768, '#d95b63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.333, 3.353, [[5.605, '#ef4e51'], [5.613, '#e7565c'], [5.621, '#dd626b'], [5.629, '#d36e7b'], [5.637, '#c77b8b'], [5.645, '#bc8699'], [5.653, '#b58a9e'], [5.661, '#b2899a'], [5.669, '#b18593'], [5.677, '#b27d88'], [5.685, '#b4747a'], [5.693, '#b66f70'], [5.701, '#ba6c6a'], [5.709, '#c06968'], [5.717, '#cb6365'], [5.725, '#d95b63'], [5.733, '#da5b63'], [5.741, '#da5b63'], [5.749, '#da5b63'], [5.758, '#da5b63'], [5.768, '#da5b63'], [5.778, '#da5b63'], [5.787, '#da5b62']])
  colG(3.353, 3.373, [[5.605, '#eb5357'], [5.613, '#e35c63'], [5.621, '#d86873'], [5.629, '#ce7382'], [5.637, '#c47d8e'], [5.645, '#bb8599'], [5.653, '#b48aa0'], [5.661, '#b3869b'], [5.669, '#b57d8e'], [5.677, '#b87280'], [5.685, '#bc6772'], [5.693, '#be5f68'], [5.701, '#be5963'], [5.709, '#c85962'], [5.717, '#d25a63'], [5.725, '#d85b63'], [5.733, '#d75e64'], [5.741, '#d75d64'], [5.749, '#da5b63'], [5.758, '#da5b63'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.373, 3.393, [[5.605, '#eb5256'], [5.613, '#e35c63'], [5.621, '#d86872'], [5.629, '#cd7483'], [5.637, '#c57c8d'], [5.645, '#c37b8c'], [5.653, '#c1798a'], [5.661, '#c27281'], [5.669, '#c46976'], [5.677, '#c65f6a'], [5.685, '#c95963'], [5.693, '#cc5963'], [5.701, '#d25a63'], [5.709, '#d25f64'], [5.717, '#c26f68'], [5.725, '#b57c6a'], [5.733, '#b37e6b'], [5.741, '#bb7769'], [5.749, '#c46f67'], [5.758, '#d26264'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.393, 3.413, [[5.605, '#f24b4d'], [5.613, '#ee4f52'], [5.621, '#e5585e'], [5.629, '#de5f67'], [5.637, '#d8646e'], [5.645, '#d8626c'], [5.653, '#da5d66'], [5.661, '#db555d'], [5.669, '#d6565e'], [5.677, '#d3575f'], [5.685, '#d25861'], [5.693, '#c16565'], [5.701, '#b17368'], [5.709, '#a3816c'], [5.717, '#9c8c6e'], [5.725, '#979470'], [5.733, '#949971'], [5.741, '#9f906f'], [5.749, '#af826b'], [5.758, '#c07368'], [5.768, '#cf6564'], [5.778, '#d85c62'], [5.787, '#da5b62']])
  colG(3.413, 3.433, [[5.605, '#ec494c'], [5.613, '#ea4a4d'], [5.621, '#ea4a4d'], [5.629, '#eb4a4c'], [5.637, '#e94b4e'], [5.645, '#e54d52'], [5.653, '#df5056'], [5.661, '#da5259'], [5.669, '#ce575e'], [5.677, '#bf5f62'], [5.685, '#b06a66'], [5.693, '#a2796b'], [5.701, '#96896e'], [5.709, '#8a9871'], [5.717, '#82a273'], [5.725, '#87a273'], [5.733, '#8f9d72'], [5.741, '#9d926f'], [5.749, '#af816b'], [5.758, '#c76a66'], [5.768, '#ce6163'], [5.778, '#cf5e63'], [5.787, '#d25c63']])
  colG(3.433, 3.453, [[5.605, '#d84649'], [5.613, '#d54549'], [5.621, '#da464a'], [5.629, '#e0484b'], [5.637, '#e44a4e'], [5.645, '#e04e53'], [5.653, '#d2545b'], [5.661, '#c35b62'], [5.669, '#b76267'], [5.677, '#ae6d6c'], [5.685, '#a27b70'], [5.693, '#968a72'], [5.701, '#8c9874'], [5.709, '#84a276'], [5.717, '#7eac77'], [5.725, '#7ead76'], [5.733, '#82aa74'], [5.741, '#939a71'], [5.749, '#a2896d'], [5.758, '#b07669'], [5.768, '#ba6666'], [5.778, '#c35e63'], [5.787, '#c95d63']])
  colG(3.453, 3.473, [[5.605, '#dd4549'], [5.613, '#de4548'], [5.621, '#e04649'], [5.629, '#dd4e54'], [5.637, '#d7565e'], [5.645, '#cd5c67'], [5.653, '#c56370'], [5.661, '#c06876'], [5.669, '#bb6d79'], [5.677, '#b1787a'], [5.685, '#a4847a'], [5.693, '#96937b'], [5.701, '#86a179'], [5.709, '#78ac77'], [5.717, '#74b076'], [5.725, '#7bab74'], [5.733, '#85a273'], [5.741, '#909770'], [5.749, '#9d8a6d'], [5.758, '#b07669'], [5.768, '#bf6765'], [5.778, '#c66164'], [5.787, '#ca5e63']])
  colG(3.473, 3.493, [[5.605, '#ed494c'], [5.613, '#e94e52'], [5.621, '#e4555b'], [5.629, '#db616b'], [5.637, '#cc7382'], [5.645, '#bf8295'], [5.653, '#b88599'], [5.661, '#b48597'], [5.669, '#b38393'], [5.677, '#b17e88'], [5.685, '#a97c7b'], [5.693, '#988877'], [5.701, '#8a9575'], [5.709, '#84a075'], [5.717, '#82a674'], [5.725, '#87a673'], [5.733, '#9d906f'], [5.741, '#b17d6a'], [5.749, '#c16d67'], [5.758, '#c86665'], [5.768, '#d06064'], [5.778, '#d45d63'], [5.787, '#d45c63']])
  colG(3.493, 3.513, [[5.605, '#ef4d50'], [5.613, '#eb5256'], [5.621, '#e35c63'], [5.629, '#d76a75'], [5.637, '#c87a8a'], [5.645, '#b98ba0'], [5.653, '#ab9ab3'], [5.661, '#a79ab3'], [5.669, '#a891a3'], [5.677, '#a68993'], [5.685, '#a38683'], [5.693, '#9d8b78'], [5.701, '#959673'], [5.709, '#9e8e70'], [5.717, '#ad806c'], [5.725, '#bf7168'], [5.733, '#c86a67'], [5.741, '#cf6565'], [5.749, '#d55f64'], [5.758, '#d85c63'], [5.768, '#d95c63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.513, 3.533, [[5.605, '#ef4f52'], [5.613, '#e8565b'], [5.621, '#e15f66'], [5.629, '#d86872'], [5.637, '#ce7380'], [5.645, '#c37e8e'], [5.653, '#bb8598'], [5.661, '#ba8295'], [5.669, '#bb7c8d'], [5.677, '#bc7382'], [5.685, '#b77177'], [5.693, '#b56f70'], [5.701, '#b9696a'], [5.709, '#c26466'], [5.717, '#cb6265'], [5.725, '#d25e64'], [5.733, '#d75c63'], [5.741, '#d75c63'], [5.749, '#d85c63'], [5.758, '#d95b63'], [5.768, '#da5b63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.533, 3.553, [[5.605, '#ef4f52'], [5.613, '#e95559'], [5.621, '#e15e65'], [5.629, '#d96770'], [5.637, '#d36d79'], [5.645, '#d16d79'], [5.653, '#d06b77'], [5.661, '#cf6672'], [5.669, '#ca636e'], [5.677, '#c45f6a'], [5.685, '#bd5a66'], [5.693, '#bc5a65'], [5.701, '#c25a64'], [5.709, '#ca5962'], [5.717, '#ce5d63'], [5.725, '#d15f64'], [5.733, '#d45f64'], [5.741, '#d56064'], [5.749, '#d46064'], [5.758, '#d56064'], [5.768, '#d65f63'], [5.778, '#d95c62'], [5.787, '#da5b62']])
  colG(3.553, 3.573, [[5.605, '#ee4f52'], [5.613, '#ea5458'], [5.621, '#e8565b'], [5.629, '#e6575c'], [5.637, '#e3585e'], [5.645, '#e05960'], [5.653, '#dc5860'], [5.661, '#d85760'], [5.669, '#d45862'], [5.677, '#d05862'], [5.685, '#cd5861'], [5.693, '#c95b62'], [5.701, '#c66164'], [5.709, '#c56765'], [5.717, '#c17067'], [5.725, '#bc7569'], [5.733, '#bb7769'], [5.741, '#bc7669'], [5.749, '#c17268'], [5.758, '#ca6966'], [5.768, '#cf6565'], [5.778, '#d46063'], [5.787, '#d85d63']])
  colG(3.573, 3.593, [[5.605, '#f3494a'], [5.613, '#f14b4d'], [5.621, '#ef4d4f'], [5.629, '#ee4e51'], [5.637, '#ec4e52'], [5.645, '#e94f53'], [5.653, '#e35157'], [5.661, '#de5259'], [5.669, '#d7565d'], [5.677, '#cd5d62'], [5.685, '#c36264'], [5.693, '#b96966'], [5.701, '#ae7569'], [5.709, '#a4816c'], [5.717, '#9a8e6f'], [5.725, '#909c71'], [5.733, '#86a773'], [5.741, '#8ba272'], [5.749, '#a38c6d'], [5.758, '#bc7769'], [5.768, '#cd6765'], [5.778, '#d56063'], [5.787, '#d85d63']])
  colG(3.593, 3.613, [[5.605, '#f44849'], [5.613, '#f44849'], [5.621, '#f3484a'], [5.629, '#f04a4c'], [5.637, '#ec4c50'], [5.645, '#e84f53'], [5.653, '#dd575e'], [5.661, '#d26066'], [5.669, '#c8676d'], [5.677, '#b87274'], [5.685, '#a87e79'], [5.693, '#988879'], [5.701, '#899775'], [5.709, '#7aa975'], [5.717, '#6fba78'], [5.725, '#73b777'], [5.733, '#83aa74'], [5.741, '#999670'], [5.749, '#b0806b'], [5.758, '#c36f67'], [5.768, '#d16364'], [5.778, '#d65e63'], [5.787, '#d95c62']])
  colG(3.613, 3.633, [[5.605, '#f3494a'], [5.613, '#f2494b'], [5.621, '#f14a4d'], [5.629, '#ea5155'], [5.637, '#e25a61'], [5.645, '#d8636d'], [5.653, '#ca707b'], [5.661, '#ba7d88'], [5.669, '#ab8993'], [5.677, '#a19092'], [5.685, '#9a9389'], [5.693, '#8f9e81'], [5.701, '#81ab7d'], [5.709, '#75b47b'], [5.717, '#6bbe7a'], [5.725, '#67c37a'], [5.733, '#7ab276'], [5.741, '#909e72'], [5.749, '#a7896d'], [5.758, '#c17268'], [5.768, '#d75d63'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.633, 3.653, [[5.605, '#f14c4e'], [5.613, '#eb5256'], [5.621, '#e4595f'], [5.629, '#dc636c'], [5.637, '#cf717f'], [5.645, '#c08193'], [5.653, '#b48da4'], [5.661, '#b08ea2'], [5.669, '#ac8e9b'], [5.677, '#a69092'], [5.685, '#999587'], [5.693, '#8b9c7e'], [5.701, '#7ca577'], [5.709, '#75ae77'], [5.717, '#72b478'], [5.725, '#72b577'], [5.733, '#7fac75'], [5.741, '#8ea072'], [5.749, '#a28e6e'], [5.758, '#bb7769'], [5.768, '#ce6665'], [5.778, '#d75e63'], [5.787, '#da5b62']])
  colG(3.653, 3.673, [[5.605, '#ed4f52'], [5.613, '#e5595f'], [5.621, '#da6671'], [5.629, '#cc7686'], [5.637, '#be869a'], [5.645, '#b68ea4'], [5.653, '#b092a9'], [5.661, '#ae8ea1'], [5.669, '#aa8b97'], [5.677, '#a2888c'], [5.685, '#979083'], [5.693, '#8b9a7d'], [5.701, '#7fa579'], [5.709, '#7baa76'], [5.717, '#7dab75'], [5.725, '#87a573'], [5.733, '#999670'], [5.741, '#ae836c'], [5.749, '#bf7368'], [5.758, '#cd6766'], [5.768, '#d46164'], [5.778, '#d95c63'], [5.787, '#da5b63']])
  colG(3.673, 3.693, [[5.605, '#f24b4c'], [5.613, '#ec5155'], [5.621, '#e06068'], [5.629, '#d2707d'], [5.637, '#c48091'], [5.645, '#ba8a9f'], [5.653, '#b390a6'], [5.661, '#b28999'], [5.669, '#b0858c'], [5.677, '#aa8580'], [5.685, '#a18978'], [5.693, '#9a8d74'], [5.701, '#988f71'], [5.709, '#998f6e'], [5.717, '#a6856c'], [5.725, '#b57869'], [5.733, '#c76a67'], [5.741, '#ce6666'], [5.749, '#d36164'], [5.758, '#d95c63'], [5.768, '#d95c63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.693, 3.713, [[5.605, '#f14c4f'], [5.613, '#ee4f53'], [5.621, '#ea5459'], [5.629, '#e35b62'], [5.637, '#d86772'], [5.645, '#d26b77'], [5.653, '#cf6c78'], [5.661, '#ce6975'], [5.669, '#ca6672'], [5.677, '#c3666b'], [5.685, '#bb6865'], [5.693, '#b66b65'], [5.701, '#b76a65'], [5.709, '#be6464'], [5.717, '#c66264'], [5.725, '#ce6064'], [5.733, '#d55d63'], [5.741, '#d85c63'], [5.749, '#d95c63'], [5.758, '#da5b63'], [5.768, '#da5b63'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.713, 3.733, [[5.605, '#f14c4e'], [5.613, '#ed5054'], [5.621, '#ea5257'], [5.629, '#e85459'], [5.637, '#e6555a'], [5.645, '#e4565b'], [5.653, '#e0565d'], [5.661, '#db555c'], [5.669, '#d5555c'], [5.677, '#cb565e'], [5.685, '#c05660'], [5.693, '#bf5861'], [5.701, '#c65a62'], [5.709, '#cd5b63'], [5.717, '#d35b63'], [5.725, '#d45d64'], [5.733, '#d65d64'], [5.741, '#d55f64'], [5.749, '#d36164'], [5.758, '#d26264'], [5.768, '#d65f63'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.733, 3.753, [[5.605, '#f24a4c'], [5.613, '#f14b4d'], [5.621, '#f14b4d'], [5.629, '#ef4c4f'], [5.637, '#ed4e51'], [5.645, '#ea4f53'], [5.653, '#e45258'], [5.661, '#de555c'], [5.669, '#d7575f'], [5.677, '#d15962'], [5.685, '#ce5b64'], [5.693, '#cf5c66'], [5.701, '#cc5e65'], [5.709, '#cc6065'], [5.717, '#cd6265'], [5.725, '#c36c67'], [5.733, '#bc7469'], [5.741, '#b97869'], [5.749, '#bd7568'], [5.758, '#c17267'], [5.768, '#c66d66'], [5.778, '#d16364'], [5.787, '#d75e63']])
  colG(3.753, 3.773, [[5.605, '#f3494a'], [5.613, '#f3494a'], [5.621, '#f2494b'], [5.629, '#ef4c4e'], [5.637, '#ec4f53'], [5.645, '#e75358'], [5.653, '#db5d65'], [5.661, '#d2646f'], [5.669, '#cd6673'], [5.677, '#c7646e'], [5.685, '#bf6168'], [5.693, '#ba6367'], [5.701, '#b26e68'], [5.709, '#a77d6b'], [5.717, '#9a8e6e'], [5.725, '#8f9c71'], [5.733, '#909c71'], [5.741, '#939a70'], [5.749, '#9e926e'], [5.758, '#b37e6a'], [5.768, '#c76c66'], [5.778, '#d16364'], [5.787, '#d65e63']])
  colG(3.773, 3.793, [[5.605, '#f3494a'], [5.613, '#f24b4c'], [5.621, '#ef4d4f'], [5.629, '#e95458'], [5.637, '#dd6069'], [5.645, '#ce6f7d'], [5.653, '#c07e8f'], [5.661, '#b78395'], [5.669, '#b18191'], [5.677, '#ab7e89'], [5.685, '#a3807e'], [5.693, '#978876'], [5.701, '#879671'], [5.709, '#7ea474'], [5.717, '#76b176'], [5.725, '#71ba78'], [5.733, '#7bb076'], [5.741, '#8ea072'], [5.749, '#a18f6e'], [5.758, '#b67c6a'], [5.768, '#c96b66'], [5.778, '#d56063'], [5.787, '#d95c62']])
  colG(3.793, 3.813, [[5.605, '#f24a4d'], [5.613, '#ed5054'], [5.621, '#e5585f'], [5.629, '#dc636c'], [5.637, '#d0717e'], [5.645, '#c37d8e'], [5.653, '#b7889b'], [5.661, '#b08c9e'], [5.669, '#ab8e9d'], [5.677, '#a88d97'], [5.685, '#9e908a'], [5.693, '#909981'], [5.701, '#7fa97d'], [5.709, '#6eba7c'], [5.717, '#5ccc7d'], [5.725, '#5cce7c'], [5.733, '#6ebd79'], [5.741, '#86a774'], [5.749, '#9f916e'], [5.758, '#bc7668'], [5.768, '#cc6865'], [5.778, '#d36163'], [5.787, '#d75e63']])
  colG(3.813, 3.833, [[5.605, '#f24a4c'], [5.613, '#eb5358'], [5.621, '#df6068'], [5.629, '#d46d79'], [5.637, '#c97a8a'], [5.645, '#be8599'], [5.653, '#b58ea4'], [5.661, '#b08da0'], [5.669, '#ad8a96'], [5.677, '#a8878b'], [5.685, '#a18680'], [5.693, '#958a77'], [5.701, '#829973'], [5.709, '#73aa74'], [5.717, '#69ba78'], [5.725, '#64c47a'], [5.733, '#66c47b'], [5.741, '#7fae76'], [5.749, '#9b9470'], [5.758, '#b77b6a'], [5.768, '#c96a66'], [5.778, '#d46063'], [5.787, '#d75d63']])
  colG(3.833, 3.853, [[5.605, '#ec5255'], [5.613, '#e55a61'], [5.621, '#da6771'], [5.629, '#ce7481'], [5.637, '#c57e8f'], [5.645, '#c08092'], [5.653, '#bb8192'], [5.661, '#b78090'], [5.669, '#b67b85'], [5.677, '#b17777'], [5.685, '#a7796c'], [5.693, '#98886e'], [5.701, '#889b71'], [5.709, '#79ae76'], [5.717, '#7bae76'], [5.725, '#87a574'], [5.733, '#959971'], [5.741, '#a58b6e'], [5.749, '#b37f6b'], [5.758, '#c66e67'], [5.768, '#d06465'], [5.778, '#d75e63'], [5.787, '#da5b63']])
  colG(3.853, 3.873, [[5.605, '#f14c4f'], [5.613, '#e8565b'], [5.621, '#e05f67'], [5.629, '#d96771'], [5.637, '#d26f7b'], [5.645, '#d06f7b'], [5.653, '#d16871'], [5.661, '#d06267'], [5.669, '#ca6465'], [5.677, '#bf6d67'], [5.685, '#b3796a'], [5.693, '#a7826c'], [5.701, '#a0866d'], [5.709, '#9d886e'], [5.717, '#a1876d'], [5.725, '#ab826c'], [5.733, '#b8796a'], [5.741, '#c56e67'], [5.749, '#cd6766'], [5.758, '#d65f64'], [5.768, '#da5b63'], [5.778, '#da5b63'], [5.787, '#da5b63']])
  colG(3.873, 3.893, [[5.605, '#f24a4c'], [5.613, '#f24b4d'], [5.621, '#f14c4e'], [5.629, '#ec5054'], [5.637, '#ea5155'], [5.645, '#e85256'], [5.653, '#e3545a'], [5.661, '#df555c'], [5.669, '#d75a5e'], [5.677, '#c86162'], [5.685, '#bc6665'], [5.693, '#b46a67'], [5.701, '#b56b67'], [5.709, '#b96a67'], [5.717, '#c06766'], [5.725, '#c86565'], [5.733, '#d06164'], [5.741, '#d95b63'], [5.749, '#da5b63'], [5.758, '#da5b63'], [5.768, '#da5b63'], [5.778, '#da5b63'], [5.787, '#da5b62']])
  colG(3.893, 3.913, [[5.605, '#f4494a'], [5.613, '#f3494a'], [5.621, '#f3494a'], [5.629, '#f24a4b'], [5.637, '#ef4b4e'], [5.645, '#eb4e52'], [5.653, '#e35257'], [5.661, '#da555c'], [5.669, '#d1575f'], [5.677, '#ca5963'], [5.685, '#c65c66'], [5.693, '#c46068'], [5.701, '#c66067'], [5.709, '#cb5f66'], [5.717, '#d15d64'], [5.725, '#d55c63'], [5.733, '#d65d63'], [5.741, '#d65e64'], [5.749, '#d55f64'], [5.758, '#d55f64'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(3.913, 3.933, [[5.605, '#f44849'], [5.613, '#f44849'], [5.621, '#f3494a'], [5.629, '#ef4c4f'], [5.637, '#e95156'], [5.645, '#e4565b'], [5.653, '#de5b63'], [5.661, '#d5616b'], [5.669, '#ce6570'], [5.677, '#c96672'], [5.685, '#c76571'], [5.693, '#c8626e'], [5.701, '#ca6069'], [5.709, '#c96167'], [5.717, '#ca6265'], [5.725, '#c96565'], [5.733, '#c16f67'], [5.741, '#bc7569'], [5.749, '#bb7769'], [5.758, '#c56d66'], [5.768, '#cf6564'], [5.778, '#d65e63'], [5.787, '#da5b62']])
  colG(3.933, 3.953, [[5.605, '#f2494a'], [5.613, '#ec4c4f'], [5.621, '#e75156'], [5.629, '#e35960'], [5.637, '#d86872'], [5.645, '#ce7280'], [5.653, '#c67989'], [5.661, '#c0798a'], [5.669, '#bc7687'], [5.677, '#ba7182'], [5.685, '#b76d79'], [5.693, '#b56a71'], [5.701, '#b5696b'], [5.709, '#ab796c'], [5.717, '#9d8c6e'], [5.725, '#929b71'], [5.733, '#99956f'], [5.741, '#a58a6d'], [5.749, '#b17f6b'], [5.758, '#c17067'], [5.768, '#cb6565'], [5.778, '#d16063'], [5.787, '#d45d63']])
  colG(3.953, 3.973, [[5.605, '#de4a4e'], [5.613, '#d85055'], [5.621, '#d15a63'], [5.629, '#c96874'], [5.637, '#be7a8a'], [5.645, '#b18ca2'], [5.653, '#a49bb6'], [5.661, '#a493ab'], [5.669, '#a4899d'], [5.677, '#a37f8d'], [5.685, '#9d7f7f'], [5.693, '#8e9178'], [5.701, '#82a678'], [5.709, '#7bb078'], [5.717, '#7caf77'], [5.725, '#81ab75'], [5.733, '#8ba272'], [5.741, '#99946f'], [5.749, '#a5876c'], [5.758, '#b47769'], [5.768, '#c06a66'], [5.778, '#ca5e63'], [5.787, '#cc5d63']])
  colG(3.973, 3.993, [[5.605, '#d94c51'], [5.613, '#d35158'], [5.621, '#cc5a62'], [5.629, '#c56470'], [5.637, '#bc7585'], [5.645, '#b48195'], [5.653, '#ac8aa1'], [5.661, '#a78ea5'], [5.669, '#ac899e'], [5.677, '#af858c'], [5.685, '#a68d80'], [5.693, '#8e9e7c'], [5.701, '#77b07a'], [5.709, '#64c27b'], [5.717, '#65c27a'], [5.725, '#70b878'], [5.733, '#7dab75'], [5.741, '#8e9a71'], [5.749, '#9c8a6d'], [5.758, '#ab786a'], [5.768, '#b76d67'], [5.778, '#bf6565'], [5.787, '#c46064']])
  colG(3.993, 4.013, [[5.605, '#e24c50'], [5.613, '#dd5459'], [5.621, '#d75d65'], [5.629, '#d26771'], [5.637, '#cc727f'], [5.645, '#c97583'], [5.653, '#c87483'], [5.661, '#cb717e'], [5.669, '#c3727a'], [5.677, '#b67676'], [5.685, '#a47c72'], [5.693, '#8e9073'], [5.701, '#7ba575'], [5.709, '#6fb377'], [5.717, '#6bbb78'], [5.725, '#70b978'], [5.733, '#7cae75'], [5.741, '#8f9b71'], [5.749, '#a0896d'], [5.758, '#b07769'], [5.768, '#c06866'], [5.778, '#cd6063'], [5.787, '#d45c62']])
  colG(4.013, 4.033, [[5.605, '#eb5053'], [5.613, '#e85559'], [5.621, '#e5595f'], [5.629, '#e15d64'], [5.637, '#de6068'], [5.645, '#da626a'], [5.653, '#d5636a'], [5.661, '#d06369'], [5.669, '#c66767'], [5.677, '#b67369'], [5.685, '#a2836c'], [5.693, '#8c9670'], [5.701, '#77ab75'], [5.709, '#6abb78'], [5.717, '#6cbd78'], [5.725, '#7cb075'], [5.733, '#8f9f72'], [5.741, '#a58b6d'], [5.749, '#ba7869'], [5.758, '#cc6765'], [5.768, '#d85d62'], [5.778, '#d95c62'], [5.787, '#da5b62']])
  colG(4.033, 4.053, [[5.605, '#f14c4d'], [5.613, '#ef4e51'], [5.621, '#ec5154'], [5.629, '#eb5255'], [5.637, '#ea5256'], [5.645, '#e65357'], [5.653, '#df575a'], [5.661, '#d75c5d'], [5.669, '#cf6260'], [5.677, '#c26a64'], [5.685, '#b17668'], [5.693, '#9c896d'], [5.701, '#8d9770'], [5.709, '#84a172'], [5.717, '#7ea974'], [5.725, '#919d71'], [5.733, '#b2806b'], [5.741, '#ce6665'], [5.749, '#d75e63'], [5.758, '#d85d63'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.053, 4.073, [[5.605, '#f44849'], [5.613, '#f44849'], [5.621, '#f2494b'], [5.629, '#f04b4d'], [5.637, '#ed4d50'], [5.645, '#ea4e52'], [5.653, '#e35459'], [5.661, '#d75c62'], [5.669, '#cb6568'], [5.677, '#bd6d6d'], [5.685, '#b1726e'], [5.693, '#a6746c'], [5.701, '#a57268'], [5.709, '#af7167'], [5.717, '#c06866'], [5.725, '#d05f64'], [5.733, '#d55e63'], [5.741, '#d85c63'], [5.749, '#da5b63'], [5.758, '#da5b62'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.073, 4.093, [[5.605, '#f44849'], [5.613, '#f3494a'], [5.621, '#f2494b'], [5.629, '#ef4c4f'], [5.637, '#e7555a'], [5.645, '#de5d64'], [5.653, '#d4656f'], [5.661, '#c66e7b'], [5.669, '#bb7683'], [5.677, '#b07a87'], [5.685, '#b5747e'], [5.693, '#bc6c75'], [5.701, '#c6636d'], [5.709, '#cb5e67'], [5.717, '#d15c63'], [5.725, '#d65b63'], [5.733, '#d55e64'], [5.741, '#d46064'], [5.749, '#d56063'], [5.758, '#d85c62'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.093, 4.113, [[5.605, '#f44849'], [5.613, '#ee4e50'], [5.621, '#e85559'], [5.629, '#e25c63'], [5.637, '#d56a75'], [5.645, '#c77a89'], [5.653, '#b9889b'], [5.661, '#b78699'], [5.669, '#b88194'], [5.677, '#bc7a8c'], [5.685, '#bf707f'], [5.693, '#c26572'], [5.701, '#c65e6a'], [5.709, '#c66167'], [5.717, '#c36767'], [5.725, '#c26d67'], [5.733, '#c27168'], [5.741, '#c17268'], [5.749, '#c27167'], [5.758, '#c76c66'], [5.768, '#d06464'], [5.778, '#d95c62'], [5.787, '#da5b62']])
  colG(4.113, 4.133, [[5.605, '#e94f52'], [5.613, '#e1575d'], [5.621, '#d6656f'], [5.629, '#ca7481'], [5.637, '#bf8092'], [5.645, '#b8889d'], [5.653, '#b48ca3'], [5.661, '#b28aa1'], [5.669, '#b18297'], [5.677, '#b17689'], [5.685, '#b36e7c'], [5.693, '#b27074'], [5.701, '#ae746e'], [5.709, '#a87b6b'], [5.717, '#a2866d'], [5.725, '#9e8d6e'], [5.733, '#9e906f'], [5.741, '#a48b6e'], [5.749, '#ac846c'], [5.758, '#b7796a'], [5.768, '#c76966'], [5.778, '#d25f63'], [5.787, '#d65c62']])
  colG(4.133, 4.153, [[5.605, '#d94b50'], [5.613, '#cf565d'], [5.621, '#c66470'], [5.629, '#bc7484'], [5.637, '#b0879d'], [5.645, '#a993ac'], [5.653, '#a88fa7'], [5.661, '#a7889f'], [5.669, '#ab7f90'], [5.677, '#ac7b82'], [5.685, '#a77b77'], [5.693, '#a08473'], [5.701, '#978e71'], [5.709, '#8e9971'], [5.717, '#84a473'], [5.725, '#7cae76'], [5.733, '#7ab177'], [5.741, '#89a373'], [5.749, '#9b906f'], [5.758, '#b37769'], [5.768, '#c36465'], [5.778, '#c75e63'], [5.787, '#c95d63']])
  colG(4.153, 4.173, [[5.605, '#d74a4e'], [5.613, '#cf4b50'], [5.621, '#cb545b'], [5.629, '#c76470'], [5.637, '#c17483'], [5.645, '#bd7a8b'], [5.653, '#bd798b'], [5.661, '#c07686'], [5.669, '#c0717b'], [5.677, '#b97372'], [5.685, '#ae7a6c'], [5.693, '#9b8a6d'], [5.701, '#839f72'], [5.709, '#72af76'], [5.717, '#6cb777'], [5.725, '#71b577'], [5.733, '#79ae75'], [5.741, '#85a373'], [5.749, '#929470'], [5.758, '#a4816b'], [5.768, '#b37168'], [5.778, '#c06565'], [5.787, '#c75f63']])
  colG(4.173, 4.193, [[5.605, '#e54d51'], [5.613, '#e15358'], [5.621, '#df585f'], [5.629, '#df5a60'], [5.637, '#df5a62'], [5.645, '#dd5c64'], [5.653, '#d95d64'], [5.661, '#d65b62'], [5.669, '#d25a5e'], [5.677, '#c26262'], [5.685, '#ac7067'], [5.693, '#94846c'], [5.701, '#839b71'], [5.709, '#76ad75'], [5.717, '#6bbc78'], [5.725, '#6cbc78'], [5.733, '#7ab075'], [5.741, '#88a172'], [5.749, '#9a8f6e'], [5.758, '#b07b6a'], [5.768, '#c46966'], [5.778, '#cd6264'], [5.787, '#d35d63']])
  colG(4.193, 4.213, [[5.605, '#ef4c4e'], [5.613, '#ef4c4f'], [5.621, '#ed4e51'], [5.629, '#ec4f53'], [5.637, '#ea4f53'], [5.645, '#e94f53'], [5.653, '#e45156'], [5.661, '#dc565b'], [5.669, '#cf5c5f'], [5.677, '#be6864'], [5.685, '#ac7a6a'], [5.693, '#978f6f'], [5.701, '#81a574'], [5.709, '#75b076'], [5.717, '#6fb777'], [5.725, '#79b076'], [5.733, '#8e9f72'], [5.741, '#a38d6e'], [5.749, '#b57b6a'], [5.758, '#c66c66'], [5.768, '#d55f63'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.213, 4.233, [[5.605, '#f3494b'], [5.613, '#f2494b'], [5.621, '#f2494b'], [5.629, '#f04a4c'], [5.637, '#ec4d51'], [5.645, '#e75156'], [5.653, '#e1565d'], [5.661, '#da5c65'], [5.669, '#d65f68'], [5.677, '#ce6469'], [5.685, '#b4736b'], [5.693, '#99866d'], [5.701, '#849a71'], [5.709, '#839f72'], [5.717, '#899f73'], [5.725, '#9c8f6f'], [5.733, '#b17e6b'], [5.741, '#c36e67'], [5.749, '#d36064'], [5.758, '#d75d63'], [5.768, '#d95c62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.233, 4.253, [[5.605, '#f44849'], [5.613, '#f24a4b'], [5.621, '#f04b4e'], [5.629, '#ed4e52'], [5.637, '#e35960'], [5.645, '#d76671'], [5.653, '#cb7180'], [5.661, '#c37482'], [5.669, '#bb7481'], [5.677, '#b1717b'], [5.685, '#b2686f'], [5.693, '#b46164'], [5.701, '#af6966'], [5.709, '#b26d67'], [5.717, '#bb6c67'], [5.725, '#c96565'], [5.733, '#d16164'], [5.741, '#d55e64'], [5.749, '#d95c63'], [5.758, '#da5b62'], [5.768, '#da5b62'], [5.778, '#da5b62'], [5.787, '#da5b62']])
  colG(4.253, 4.273, [[5.605, '#f3494b'], [5.613, '#ef4e50'], [5.621, '#e85559'], [5.629, '#e05d64'], [5.637, '#d46a75'], [5.645, '#c77786'], [5.653, '#b98395'], [5.661, '#b1899d'], [5.669, '#b0889b'], [5.677, '#b27e8e'], [5.685, '#b67380'], [5.693, '#bc6873'], [5.701, '#c4616a'], [5.709, '#cc5c64'], [5.717, '#d25c63'], [5.725, '#d65c63'], [5.733, '#d95c63'], [5.741, '#d95c63'], [5.749, '#d95c63'], [5.758, '#d95c63'], [5.768, '#d85d63'], [5.778, '#d85d62'], [5.787, '#d95c62']])
  colG(4.273, 4.293, [[5.605, '#f24a4c'], [5.613, '#eb5256'], [5.621, '#df6067'], [5.629, '#d46d77'], [5.637, '#c87b8a'], [5.645, '#be8598'], [5.653, '#b78a9e'], [5.661, '#b38a9f'], [5.669, '#b58396'], [5.677, '#b8798a'], [5.685, '#bc6d7c'], [5.693, '#bf6672'], [5.701, '#c3616a'], [5.709, '#c95e65'], [5.717, '#cd6166'], [5.725, '#d16265'], [5.733, '#d36165'], [5.741, '#cf6565'], [5.749, '#cc6766'], [5.758, '#cc6765'], [5.768, '#d26264'], [5.778, '#d65f64'], [5.787, '#d75e64']])
  colG(4.293, 4.313, [[5.605, '#e6585b'], [5.613, '#df6065'], [5.621, '#d56c75'], [5.629, '#ca7885'], [5.637, '#bf8495'], [5.645, '#b9899b'], [5.653, '#b58a9e'], [5.661, '#b2899d'], [5.669, '#b48091'], [5.677, '#b77481'], [5.685, '#b86a74'], [5.693, '#b76a6e'], [5.701, '#b3726e'], [5.709, '#b37970'], [5.717, '#b17f70'], [5.725, '#ab856f'], [5.733, '#aa876e'], [5.741, '#b0816d'], [5.749, '#be756c'], [5.758, '#c66f6b'], [5.768, '#cd696a'], [5.778, '#d26369'], [5.787, '#d66068']])
  colG(4.313, 4.333, [[5.605, '#db6064'], [5.613, '#d36a70'], [5.621, '#cb737c'], [5.629, '#c57a86'], [5.637, '#bd8392'], [5.645, '#ba8392'], [5.653, '#bb7c89'], [5.661, '#bc7580'], [5.669, '#bc7179'], [5.677, '#b9757a'], [5.685, '#b77a78'], [5.693, '#b28077'], [5.701, '#a18f77'], [5.709, '#8e9f78'], [5.717, '#79b27a'], [5.725, '#77b57a'], [5.733, '#84aa77'], [5.741, '#939c75'], [5.749, '#a58b73'], [5.758, '#bb7872'], [5.768, '#cc6b73'], [5.778, '#cd6a72'], [5.787, '#ce6971']])
  colG(4.333, 4.353, [[5.605, '#d35859'], [5.613, '#d45b5d'], [5.621, '#cd6265'], [5.629, '#c9656a'], [5.637, '#c7666c'], [5.645, '#c7676c'], [5.653, '#c66b71'], [5.661, '#c56c72'], [5.669, '#c36e72'], [5.677, '#b97673'], [5.685, '#aa8274'], [5.693, '#989176'], [5.701, '#88a077'], [5.709, '#7da977'], [5.717, '#74b178'], [5.725, '#73b378'], [5.733, '#79ad77'], [5.741, '#84a276'], [5.749, '#969073'], [5.758, '#a97e71'], [5.768, '#b77272'], [5.778, '#bf6c72'], [5.787, '#c16971']])
  colG(4.353, 4.373, [[5.605, '#c54546'], [5.613, '#c8494a'], [5.621, '#c94c4c'], [5.629, '#cb5051'], [5.637, '#ca5759'], [5.645, '#c95d61'], [5.653, '#c76065'], [5.661, '#c16367'], [5.669, '#bc6769'], [5.677, '#b16f6b'], [5.685, '#9f7f6f'], [5.693, '#8d8f72'], [5.701, '#7e9e74'], [5.709, '#73aa75'], [5.717, '#6bb376'], [5.725, '#6eb075'], [5.733, '#78a472'], [5.741, '#85946f'], [5.749, '#93816a'], [5.758, '#a36963'], [5.768, '#ae5e61'], [5.778, '#b25a61'], [5.787, '#b35961']])
  colG(4.373, 4.393, [[5.605, '#c13f40'], [5.613, '#c6494a'], [5.621, '#ca5152'], [5.629, '#cb5658'], [5.637, '#c8575a'], [5.645, '#c3565b'], [5.653, '#be585e'], [5.661, '#b56266'], [5.669, '#aa6b6c'], [5.677, '#9e7670'], [5.685, '#908471'], [5.693, '#809572'], [5.701, '#73a374'], [5.709, '#6fa974'], [5.717, '#6dab73'], [5.725, '#6dab71'], [5.733, '#779c6c'], [5.741, '#878366'], [5.749, '#966e60'], [5.758, '#a25e5c'], [5.768, '#a95659'], [5.778, '#ae5259'], [5.787, '#b2585f']])
  colG(4.393, 4.413, [[5.605, '#ce5354'], [5.613, '#cc5456'], [5.621, '#c95558'], [5.629, '#c6565a'], [5.637, '#be5e65'], [5.645, '#b5656f'], [5.653, '#ad6a77'], [5.661, '#a76c78'], [5.669, '#a16d77'], [5.677, '#957979'], [5.685, '#8a8577'], [5.693, '#809073'], [5.701, '#769c71'], [5.709, '#71a16f'], [5.717, '#7b9269'], [5.725, '#878064'], [5.733, '#92715f'], [5.741, '#9a675d'], [5.749, '#a05f5b'], [5.758, '#a9585b'], [5.768, '#b15b60'], [5.778, '#b75f66'], [5.787, '#b96168']])
  colG(4.413, 4.433, [[5.605, '#ca5052'], [5.613, '#c65356'], [5.621, '#be5b61'], [5.629, '#b56671'], [5.637, '#aa7786'], [5.645, '#a0879b'], [5.653, '#9a8a9f'], [5.661, '#96899b'], [5.669, '#96818d'], [5.677, '#96787d'], [5.685, '#966f6b'], [5.693, '#956f66'], [5.701, '#956d63'], [5.709, '#976860'], [5.717, '#99675e'], [5.725, '#9e625c'], [5.733, '#a55a59'], [5.741, '#ab5b5d'], [5.749, '#b15d61'], [5.758, '#b86067'], [5.768, '#b96168'], [5.778, '#ba6269'], [5.787, '#b85f67']])
  colG(4.433, 4.453, [[5.605, '#c24b4e'], [5.613, '#bc4d51'], [5.621, '#b6555d'], [5.629, '#ad636f'], [5.637, '#a37585'], [5.645, '#9c8397'], [5.653, '#978ea5'], [5.661, '#9295ae'], [5.669, '#968699'], [5.677, '#9a7583'], [5.685, '#9f6671'], [5.693, '#a35c65'], [5.701, '#a6555d'], [5.709, '#a8535a'], [5.717, '#ab565c'], [5.725, '#b05a60'], [5.733, '#b55e65'], [5.741, '#b76168'], [5.749, '#b76369'], [5.758, '#b7656b'], [5.768, '#b36166'], [5.778, '#ad575d'], [5.787, '#aa4e54']])
  colG(4.453, 4.473, [[5.605, '#bb4548'], [5.613, '#b64a4f'], [5.621, '#b1535b'], [5.629, '#ac5e68'], [5.637, '#a76a77'], [5.645, '#a37383'], [5.653, '#a07485'], [5.661, '#a07183'], [5.669, '#a16c7c'], [5.677, '#a26474'], [5.685, '#a65b68'], [5.693, '#aa5660'], [5.701, '#ad5a62'], [5.709, '#b25e64'], [5.717, '#b56268'], [5.725, '#b2696a'], [5.733, '#b06e6d'], [5.741, '#ae716e'], [5.749, '#a86d68'], [5.758, '#a26460'], [5.768, '#a15857'], [5.778, '#a65155'], [5.787, '#a84d54']])
  colG(4.473, 4.493, [[5.605, '#b94144'], [5.613, '#b6474c'], [5.621, '#b25158'], [5.629, '#af5760'], [5.637, '#ac5d68'], [5.645, '#a9616d'], [5.653, '#a95f6c'], [5.661, '#aa5965'], [5.669, '#ac535e'], [5.677, '#ae5861'], [5.685, '#af5e64'], [5.693, '#b06467'], [5.701, '#a8736d'], [5.709, '#a27f71'], [5.717, '#9d8874'], [5.725, '#958c72'], [5.733, '#8d8a6d'], [5.741, '#898266'], [5.749, '#8e7761'], [5.758, '#99655b'], [5.768, '#a35557'], [5.778, '#a74e55'], [5.787, '#a94b54']])
  colG(4.493, 4.513, [[5.605, '#b94043'], [5.613, '#b84448'], [5.621, '#b6484d'], [5.629, '#b54a4f'], [5.637, '#b44a50'], [5.645, '#b44a50'], [5.653, '#b54e55'], [5.661, '#b6555c'], [5.669, '#b85b62'], [5.677, '#b56367'], [5.685, '#ad6f6c'], [5.693, '#a38072'], [5.701, '#919477'], [5.709, '#79ac79'], [5.717, '#5ec87d'], [5.725, '#5ac578'], [5.733, '#69ae71'], [5.741, '#7a946a'], [5.749, '#8a7b62'], [5.758, '#9c615a'], [5.768, '#a25758'], [5.778, '#a55256'], [5.787, '#a74f55']])
  colG(4.513, 4.533, [[5.605, '#bf3d3f'], [5.613, '#be4143'], [5.621, '#bd4346'], [5.629, '#bd4548'], [5.637, '#bf4b4f'], [5.645, '#c15155'], [5.653, '#c1595d'], [5.661, '#bd6267'], [5.669, '#b86b6d'], [5.677, '#b07472'], [5.685, '#a17b70'], [5.693, '#90846c'], [5.701, '#799a6e'], [5.709, '#6cae74'], [5.717, '#61bd78'], [5.725, '#5cc479'], [5.733, '#62bc77'], [5.741, '#74a06f'], [5.749, '#858867'], [5.758, '#957162'], [5.768, '#a15e5c'], [5.778, '#a75258'], [5.787, '#a95159']])
  colG(4.533, 4.553, [[5.605, '#bd4a4c'], [5.613, '#bf4b4e'], [5.621, '#c34f51'], [5.629, '#c55456'], [5.637, '#c05c60'], [5.645, '#bc646b'], [5.653, '#ba6d74'], [5.661, '#b1747c'], [5.669, '#a77a80'], [5.677, '#978180'], [5.685, '#898b7e'], [5.693, '#7c987b'], [5.701, '#71a77b'], [5.709, '#69b479'], [5.717, '#65ba78'], [5.725, '#67b776'], [5.733, '#70aa73'], [5.741, '#7f9770'], [5.749, '#90836d'], [5.758, '#9f6e69'], [5.768, '#a46266'], [5.778, '#a95963'], [5.787, '#a85762']])
  colG(4.553, 4.573, [[5.605, '#b05459'], [5.613, '#ad565c'], [5.621, '#a95b63'], [5.629, '#a7626c'], [5.637, '#a36d7a'], [5.645, '#9a7888'], [5.653, '#8e7f91'], [5.661, '#868595'], [5.669, '#818993'], [5.677, '#798e90'], [5.685, '#6f948a'], [5.693, '#629a82'], [5.701, '#58a47c'], [5.709, '#53ad79'], [5.717, '#57b278'], [5.725, '#5db578'], [5.733, '#66ab76'], [5.741, '#719372'], [5.749, '#7d7f6f'], [5.758, '#8d6c6d'], [5.768, '#94616d'], [5.778, '#935e6b'], [5.787, '#8e5c69']])
  colG(4.573, 4.593, [[5.605, '#744f5d'], [5.613, '#775564'], [5.621, '#715e71'], [5.629, '#68677d'], [5.637, '#62738c'], [5.645, '#697e98'], [5.653, '#6c86a1'], [5.661, '#6c8ba5'], [5.669, '#62889a'], [5.677, '#57878e'], [5.685, '#4b8883'], [5.693, '#44897a'], [5.701, '#408c73'], [5.709, '#409070'], [5.717, '#458f6f'], [5.725, '#4a8a6e'], [5.733, '#4f816d'], [5.741, '#4f756a'], [5.749, '#4f6567'], [5.758, '#555465'], [5.768, '#595265'], [5.778, '#545165'], [5.787, '#494e64']])
  colG(4.593, 4.613, [[5.605, '#3c4459'], [5.613, '#3b4c63'], [5.621, '#415a73'], [5.629, '#4a6c87'], [5.637, '#5482a0'], [5.645, '#5988a6'], [5.653, '#5887a4'], [5.661, '#52839e'], [5.669, '#4a7a91'], [5.677, '#416f83'], [5.685, '#3a6d78'], [5.693, '#376e70'], [5.701, '#356e6c'], [5.709, '#356c69'], [5.717, '#346867'], [5.725, '#325e64'], [5.733, '#335262'], [5.741, '#324860'], [5.749, '#334960'], [5.758, '#334961'], [5.768, '#324961'], [5.778, '#324961'], [5.787, '#30475f']])
  colG(4.613, 4.633, [[5.605, '#2b384c'], [5.613, '#2c3b4f'], [5.621, '#364d63'], [5.629, '#3f5f79'], [5.637, '#49728e'], [5.645, '#4f7f9e'], [5.653, '#4e7f9e'], [5.661, '#467390'], [5.669, '#3e6881'], [5.677, '#375f75'], [5.685, '#31586b'], [5.693, '#2d5364'], [5.701, '#2c5163'], [5.709, '#2c4f62'], [5.717, '#2a4860'], [5.725, '#2a4760'], [5.733, '#2a4760'], [5.741, '#2a4861'], [5.749, '#2c4b62'], [5.758, '#2d4d62'], [5.768, '#2c4d61'], [5.778, '#2b4961'], [5.787, '#2b4861']])
  colG(4.633, 4.653, [[5.605, '#2c3b50'], [5.613, '#304359'], [5.621, '#354d64'], [5.629, '#364f66'], [5.637, '#38536c'], [5.645, '#39556f'], [5.653, '#37556f'], [5.661, '#34516b'], [5.669, '#304c65'], [5.677, '#2d4a62'], [5.685, '#2c4a62'], [5.693, '#2b4861'], [5.701, '#2a4861'], [5.709, '#2b4861'], [5.717, '#2b4861'], [5.725, '#2c4f62'], [5.733, '#2e5a65'], [5.741, '#306066'], [5.749, '#306066'], [5.758, '#2e5764'], [5.768, '#2d5263'], [5.778, '#2c4e63'], [5.787, '#2c4c63']])
  colG(4.653, 4.673, [[5.605, '#2d3c50'], [5.613, '#2e3e53'], [5.621, '#2f4055'], [5.629, '#2f4056'], [5.637, '#2e4056'], [5.645, '#2c3e54'], [5.653, '#2a3e55'], [5.661, '#2b4259'], [5.669, '#2b445c'], [5.677, '#2b465e'], [5.685, '#2b4760'], [5.693, '#2b4861'], [5.701, '#2c4d63'], [5.709, '#306167'], [5.717, '#34746a'], [5.725, '#37826d'], [5.733, '#36816d'], [5.741, '#357d6c'], [5.749, '#34776a'], [5.758, '#316868'], [5.768, '#2e5864'], [5.778, '#2b4c62'], [5.787, '#2c4b62']])
  colG(4.673, 4.693, [[5.605, '#2b384c'], [5.613, '#2a384c'], [5.621, '#2a374c'], [5.629, '#29374c'], [5.637, '#2a3a50'], [5.645, '#2b3d53'], [5.653, '#2b4158'], [5.661, '#2c455d'], [5.669, '#2c4760'], [5.677, '#2c4963'], [5.685, '#2e5466'], [5.693, '#33696a'], [5.701, '#38876f'], [5.709, '#3da174'], [5.717, '#3fa975'], [5.725, '#3faa75'], [5.733, '#3da173'], [5.741, '#3a9270'], [5.749, '#37826d'], [5.758, '#337069'], [5.768, '#2f6066'], [5.778, '#2d5363'], [5.787, '#2c4d62']])
  colG(4.693, 4.713, [[5.605, '#293549'], [5.613, '#2a364b'], [5.621, '#2a384d'], [5.629, '#2b3a4f'], [5.637, '#2f4158'], [5.645, '#334b64'], [5.653, '#35526c'], [5.661, '#365772'], [5.669, '#365b73'], [5.677, '#345b70'], [5.685, '#305d69'], [5.693, '#35746c'], [5.701, '#3a8e71'], [5.709, '#3ea475'], [5.717, '#41b578'], [5.725, '#44bf7a'], [5.733, '#42b678'], [5.741, '#3d9f73'], [5.749, '#388a6f'], [5.758, '#33736a'], [5.768, '#2f5d65'], [5.778, '#2c5063'], [5.787, '#2e5365']])
  colG(4.713, 4.733, [[5.605, '#2a374b'], [5.613, '#2c394e'], [5.621, '#2f3f55'], [5.629, '#32475e'], [5.637, '#38526b'], [5.645, '#3f627d'], [5.653, '#487390'], [5.661, '#4e819f'], [5.669, '#497e95'], [5.677, '#447d8b'], [5.685, '#408082'], [5.693, '#3d8879'], [5.701, '#3d9874'], [5.709, '#40aa75'], [5.717, '#42b577'], [5.725, '#42b678'], [5.733, '#40ae76'], [5.741, '#3c9972'], [5.749, '#37816d'], [5.758, '#326868'], [5.768, '#316269'], [5.778, '#32646c'], [5.787, '#33676f']])
  colG(4.733, 4.753, [[5.605, '#2d3a4f'], [5.613, '#2f3f54'], [5.621, '#354b62'], [5.629, '#3c5972'], [5.637, '#456b86'], [5.645, '#4a7693'], [5.653, '#4d7f9b'], [5.661, '#4e85a0'], [5.669, '#4c859c'], [5.677, '#478292'], [5.685, '#428486'], [5.693, '#408d7e'], [5.701, '#3f9d79'], [5.709, '#41b179'], [5.717, '#45c77b'], [5.725, '#46ca7b'], [5.733, '#42b878'], [5.741, '#3d9e73'], [5.749, '#398871'], [5.758, '#367670'], [5.768, '#346f70'], [5.778, '#346f70'], [5.787, '#337171']])
  colG(4.753, 4.773, [[5.605, '#2f3f54'], [5.613, '#33475d'], [5.621, '#3a556d'], [5.629, '#41637d'], [5.637, '#48728e'], [5.645, '#4d7d9b'], [5.653, '#4e819f'], [5.661, '#4c7f9b'], [5.669, '#477c92'], [5.677, '#407684'], [5.685, '#3a7478'], [5.693, '#35756e'], [5.701, '#37846e'], [5.709, '#3a9671'], [5.717, '#3ea773'], [5.725, '#3ea675'], [5.733, '#3e9f76'], [5.741, '#3b9075'], [5.749, '#388373'], [5.758, '#357972'], [5.768, '#337371'], [5.778, '#317470'], [5.787, '#30746f']])
  colG(4.773, 4.793, [[5.605, '#314458'], [5.613, '#364e64'], [5.621, '#3d5b74'], [5.629, '#426580'], [5.637, '#456d89'], [5.645, '#47728f'], [5.653, '#446e89'], [5.661, '#3f6881'], [5.669, '#396179'], [5.677, '#356172'], [5.685, '#33676c'], [5.693, '#326f69'], [5.701, '#33746a'], [5.709, '#34776c'], [5.717, '#35786f'], [5.725, '#367970'], [5.733, '#367971'], [5.741, '#357671'], [5.749, '#337471'], [5.758, '#317470'], [5.768, '#30746f'], [5.778, '#2f746f'], [5.787, '#2f756e']])
  colG(4.793, 4.813, [[5.605, '#2b384c'], [5.613, '#304257'], [5.621, '#354c63'], [5.629, '#38536c'], [5.637, '#3a5771'], [5.645, '#395771'], [5.653, '#36546d'], [5.661, '#325268'], [5.669, '#2f5164'], [5.677, '#2d5363'], [5.685, '#2e5665'], [5.693, '#2e5966'], [5.701, '#305e69'], [5.709, '#31646b'], [5.717, '#33696e'], [5.725, '#346d70'], [5.733, '#357171'], [5.741, '#347371'], [5.749, '#337471'], [5.758, '#317370'], [5.768, '#307270'], [5.778, '#30716f'], [5.787, '#30726f']])
  colG(4.813, 4.833, [[5.605, '#2c3a51'], [5.613, '#2d3c53'], [5.621, '#2d3b53'], [5.629, '#2e3f57'], [5.637, '#30435c'], [5.645, '#2f455e'], [5.653, '#2d445d'], [5.661, '#2d4762'], [5.669, '#2d4a64'], [5.677, '#2e4e67'], [5.685, '#30556c'], [5.693, '#315a6e'], [5.701, '#315d6e'], [5.709, '#32646d'], [5.717, '#346d70'], [5.725, '#357373'], [5.733, '#357975'], [5.741, '#357a75'], [5.749, '#337873'], [5.758, '#327572'], [5.768, '#317372'], [5.778, '#317272'], [5.787, '#317273']])
  colG(4.833, 4.853, [[5.605, '#334868'], [5.613, '#354e71'], [5.621, '#365175'], [5.629, '#354f73'], [5.637, '#344d6f'], [5.645, '#344f71'], [5.653, '#355478'], [5.661, '#375a7f'], [5.669, '#386084'], [5.677, '#396386'], [5.685, '#396784'], [5.693, '#3a7087'], [5.701, '#3b7887'], [5.709, '#3c8086'], [5.717, '#3c8a84'], [5.725, '#3d9382'], [5.733, '#3d9781'], [5.741, '#3b927e'], [5.749, '#398c7b'], [5.758, '#37837d'], [5.768, '#387c88'], [5.778, '#397c8f'], [5.787, '#397c8f']])
  colG(4.853, 4.873, [[5.605, '#4473b1'], [5.613, '#4778b6'], [5.621, '#4778b5'], [5.629, '#4676b1'], [5.637, '#4676af'], [5.645, '#477ab0'], [5.653, '#497fb5'], [5.661, '#4b85bb'], [5.669, '#4b88bb'], [5.677, '#4b8cb9'], [5.685, '#4a91b5'], [5.693, '#4796ac'], [5.701, '#47a1a5'], [5.709, '#47aba1'], [5.717, '#46b098'], [5.725, '#44b28f'], [5.733, '#43b389'], [5.741, '#42ab8f'], [5.749, '#42a399'], [5.758, '#429aa4'], [5.768, '#4292af'], [5.778, '#438eb8'], [5.787, '#458dbe']])
  colG(4.873, 4.893, [[5.605, '#4885db'], [5.613, '#4a87db'], [5.621, '#4e8edd'], [5.629, '#5496e0'], [5.637, '#5ba0e5'], [5.645, '#5ba2e3'], [5.653, '#5ba4e3'], [5.661, '#5ca8e6'], [5.669, '#58a6e1'], [5.677, '#52a3d9'], [5.685, '#4ea5ce'], [5.693, '#4cadbf'], [5.701, '#4ab8b0'], [5.709, '#49c3a3'], [5.717, '#49ca9b'], [5.725, '#48c69c'], [5.733, '#48bea1'], [5.741, '#47b5aa'], [5.749, '#47acb7'], [5.758, '#47a1c9'], [5.768, '#4699d6'], [5.778, '#4694da'], [5.787, '#4793df']])
  colG(4.893, 4.913, [[5.605, '#4589ed'], [5.613, '#478dee'], [5.621, '#4d94ee'], [5.629, '#539cf0'], [5.637, '#5aa7f3'], [5.645, '#60b0f6'], [5.653, '#64b5f6'], [5.661, '#60b3f1'], [5.669, '#5bafe9'], [5.677, '#54afdd'], [5.685, '#4eb3cd'], [5.693, '#4abbbb'], [5.701, '#49c3aa'], [5.709, '#48c8a1'], [5.717, '#48ca9e'], [5.725, '#48c6a3'], [5.733, '#47bfad'], [5.741, '#46b5ba'], [5.749, '#45acc7'], [5.758, '#44a2d7'], [5.768, '#4499e5'], [5.778, '#4394ed'], [5.787, '#4293ef']])
  colG(4.913, 4.933, [[5.605, '#438af1'], [5.613, '#468ef2'], [5.621, '#4993f3'], [5.629, '#4e99f3'], [5.637, '#54a1f4'], [5.645, '#58a7f5'], [5.653, '#59a9f5'], [5.661, '#57a9f4'], [5.669, '#54a7f2'], [5.677, '#4fa7e7'], [5.685, '#4aacd5'], [5.693, '#47b5c1'], [5.701, '#47c0ac'], [5.709, '#47cb9c'], [5.717, '#48d191'], [5.725, '#47c89f'], [5.733, '#46bdb0'], [5.741, '#44b2c1'], [5.749, '#42a7d2'], [5.758, '#409ce3'], [5.768, '#4096ed'], [5.778, '#3f93f0'], [5.787, '#3f92f2']])
  colG(4.933, 4.953, [[5.605, '#418af1'], [5.613, '#458ef2'], [5.621, '#4994f3'], [5.629, '#4c98f3'], [5.637, '#4f9cf4'], [5.645, '#52a0f4'], [5.653, '#509ff3'], [5.661, '#4b9cf0'], [5.669, '#479aec'], [5.677, '#449ce4'], [5.685, '#43a3d8'], [5.693, '#43adc7'], [5.701, '#44b6b7'], [5.709, '#44bab1'], [5.717, '#45bdae'], [5.725, '#45bab3'], [5.733, '#43b1c2'], [5.741, '#41a3d7'], [5.749, '#4099e6'], [5.758, '#3f95ec'], [5.768, '#3e92f1'], [5.778, '#3e91f3'], [5.787, '#3e91f3']])
  colG(4.953, 4.973, [[5.605, '#428af2'], [5.613, '#448df2'], [5.621, '#4690f2'], [5.629, '#4892f2'], [5.637, '#4792f2'], [5.645, '#4591f1'], [5.653, '#4290f0'], [5.661, '#4292ed'], [5.669, '#4195e8'], [5.677, '#409bdf'], [5.685, '#40a0d7'], [5.693, '#41a5ce'], [5.701, '#42a9c6'], [5.709, '#41a5c9'], [5.717, '#409ed2'], [5.725, '#3e96de'], [5.733, '#3e95e2'], [5.741, '#3e93e6'], [5.749, '#3e92ec'], [5.758, '#3e91f0'], [5.768, '#3e91f2'], [5.778, '#3e91f3'], [5.787, '#3e91f3']])
  colG(4.973, 4.980, [[5.605, '#4088f1'], [5.613, '#428bf1'], [5.621, '#428bf2'], [5.629, '#428bf2'], [5.637, '#408bf2'], [5.645, '#408cf1'], [5.653, '#408def'], [5.661, '#3f8fec'], [5.669, '#3f92e9'], [5.677, '#3e94e7'], [5.685, '#3f99e0'], [5.693, '#3f9adc'], [5.701, '#3f97dd'], [5.709, '#3e92e0'], [5.717, '#3d8fdf'], [5.725, '#3d8fdd'], [5.733, '#3d8edf'], [5.741, '#3d8fe5'], [5.749, '#3d90eb'], [5.758, '#3e91f0'], [5.768, '#3e91f2'], [5.778, '#3e91f2'], [5.787, '#3e91f3']])

  // 3) Rose checker weave (V 5.787–5.862)
  g = ctx.createLinearGradient(0, 5.787, 0, 5.862)
  g.addColorStop(0, '#d95b62')
  g.addColorStop(0.5, '#d95c63')
  g.addColorStop(1, '#d05d64')
  ctx.fillStyle = g
  ctx.fillRect(3.11, 5.787, 1.19, 0.075)
  ctx.fillStyle = 'rgba(198,98,104,0.5)'
  ;[3.12, 3.42, 3.62, 3.82, 4.02, 4.22].forEach((x) => ctx.fillRect(x, 5.789, 0.06, 0.022))
  ;[3.18, 3.38, 3.58, 3.78, 3.98, 4.18, 4.3].forEach((x) => ctx.fillRect(x, 5.812, 0.075, 0.026))
  ctx.fillStyle = 'rgba(207,114,118,0.45)'
  ;[3.3, 3.5, 3.7, 3.9, 4.1, 4.26].forEach((x) => ctx.fillRect(x, 5.838, 0.07, 0.022))
  colG(2.83, 2.88, [[5.787, '#f2494a'], [5.815, '#f2494a'], [5.862, '#cf5659']])
  colG(2.88, 2.91, [[5.787, '#f1494a'], [5.827, '#ef4d4a'], [5.845, '#b58a62'], [5.862, '#99966b']])
  colG(2.91, 2.95, [[5.787, '#e85750'], [5.82, '#9d9063'], [5.862, '#8c9c6d']])
  colG(2.95, 2.99, [[5.787, '#f14c4c'], [5.82, '#db6053'], [5.862, '#c46868']])
  colG(2.99, 3.03, [[5.787, '#c17660'], [5.82, '#ca7478'], [5.862, '#a199ae']])
  colG(3.03, 3.07, [[5.787, '#9f916f'], [5.82, '#d2656e'], [5.862, '#9f907c']])
  colG(3.07, 3.11, [[5.787, '#c76064'], [5.82, '#cf5e65'], [5.862, '#b47273']])
  colG(4.30, 4.34, [[5.787, '#d46268'], [5.82, '#d36269'], [5.862, '#85967f']])
  colG(4.34, 4.58, [[5.787, '#ad5960'], [5.82, '#ab565d'], [5.862, '#7a987f']])
  colG(4.58, 4.86, [[5.787, '#34495f'], [5.82, '#375e6d'], [5.862, '#337d79']])
  ctx.save()
  ctx.filter = 'blur(1.4px)'
  ctx.fillStyle = 'rgba(52,152,112,0.6)'
  ctx.beginPath()
  ctx.ellipse(4.73, 5.824, 0.05, 0.036, 0.15, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(4.635, 5.842, 0.032, 0.03, 0.2, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(60,164,132,0.45)'
  ctx.beginPath()
  ctx.ellipse(4.74, 5.79, 0.044, 0.02, 0.1, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(86,126,156,0.55)'
  ctx.beginPath()
  ctx.ellipse(4.74, 5.803, 0.036, 0.014, -0.2, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
  colG(4.86, 4.905, [[5.787, '#3c7d87'], [5.82, '#3d7e90'], [5.862, '#438c9c']])
  colG(4.905, 4.98, [[5.787, '#4b93dc'], [5.82, '#5095dc'], [5.862, '#5c9fd8']])
  // 4) Sub-band V 5.862–5.90
  bandT(2.83, 2.87, 5.862, 5.90, '#cc5659', '#8a6660', '#5f7973')
  bandT(2.87, 2.91, 5.862, 5.90, '#99966b', '#5fbf7d', '#5ca783')
  bandT(2.91, 2.95, 5.862, 5.90, '#8c9c6d', '#88806c', '#737d7b')
  bandT(2.95, 2.99, 5.862, 5.90, '#c46868', '#8f7375', '#73858c')
  bandT(2.99, 3.03, 5.862, 5.90, '#a199ae', '#81a2aa', '#73a7a6')
  bandT(3.03, 3.07, 5.862, 5.90, '#9f907c', '#6bae80', '#66a98e')
  bandT(3.07, 3.11, 5.862, 5.90, '#b47273', '#937879', '#6c8388')
  bandT(3.11, 3.92, 5.862, 5.90, '#c36a72', '#947579', '#70828a')
  bandT(3.92, 4.195, 5.862, 5.90, '#c25f66', '#b5606b', '#b47380')
  bandT(4.195, 4.26, 5.862, 5.90, '#c05f65', '#b66470', '#a97784')
  bandT(4.26, 4.34, 5.862, 5.90, '#7d9e84', '#4ac394', '#3ecd99')
  bandT(4.34, 4.58, 5.862, 5.90, '#6f9b7f', '#4cbd92', '#3bcc99')
  bandT(4.58, 4.68, 5.862, 5.90, '#56a286', '#3fc394', '#38cb98')
  bandT(4.68, 4.86, 5.862, 5.90, '#337f79', '#3b8680', '#52838a')
  bandT(4.86, 4.905, 5.862, 5.90, '#438c9c', '#478ea8', '#5a94b4')
  bandT(4.905, 4.98, 5.862, 5.90, '#5c9fd8', '#5e9cd6', '#6299d4')

  /* ---- Glass interior ---- */
  ctx.save()
  roundRectPath(ctx, 2.848, 5.943, 2.012, 1.72, 0.022)
  ctx.clip()
  R(2.848, 5.943, 2.012, 1.72, '#27c877')
  // Left column
  R(2.855, 5.935, 0.167, 1.715, '#26c965')
  R(2.855, 6.45, 0.167, 0.18, '#25c564')
  R(2.855, 6.635, 0.167, 0.04, '#21b55b')
  R(2.855, 6.675, 0.167, 0.855, '#26c965')
  // Bottom band (left green)
  R(2.855, 7.53, 1.10, 0.12, '#27c766')
  // Right zone (U 4.58–4.86)
  R(4.58, 5.943, 0.28, 1.72, '#27c877')
  R(4.58, 7.53, 0.28, 0.12, '#27c563')
  g = ctx.createLinearGradient(4.578, 0, 4.782, 0)
  g.addColorStop(0.000, '#30c492')
  g.addColorStop(0.100, '#31ca8f')
  g.addColorStop(0.220, '#32d094')
  g.addColorStop(0.380, '#33d397')
  g.addColorStop(0.480, '#31d18e')
  g.addColorStop(0.560, '#2ccf82')
  g.addColorStop(0.640, '#28cc7b')
  g.addColorStop(0.730, '#27c877')
  g.addColorStop(0.820, '#25be74')
  g.addColorStop(0.900, '#24b771')
  g.addColorStop(1.000, '#25bb73')
  ctx.fillStyle = g
  ctx.fillRect(4.578, 5.943, 0.204, 1.72)
  // Rose column (U 3.97–4.245 with muted lips)
  R(3.968, 5.943, 0.275, 1.72, '#da5f63')
  R(3.968, 5.943, 0.048, 1.03, '#c97373')
  R(3.968, 6.81, 0.11, 0.16, 'rgba(200,110,105,0.35)')
  R(3.968, 7.515, 0.275, 0.148, '#f4504b')
  R(4.213, 5.943, 0.034, 1.72, '#b67e7a')
  // Green edge strip U 4.245–4.307
  g = ctx.createLinearGradient(0, 5.935, 0, 7.65)
  g.addColorStop(0, '#42c896')
  g.addColorStop(0.5, '#46c594')
  g.addColorStop(1, '#48c08f')
  ctx.fillStyle = g
  ctx.fillRect(4.245, 5.935, 0.062, 1.715)
  R(4.245, 7.53, 0.062, 0.12, '#27c563')
  // Ribbed wall U 4.315–4.525 (warm grey-brown)
  g = ctx.createLinearGradient(4.315, 0, 4.525, 0)
  g.addColorStop(0.00, '#77897d')
  g.addColorStop(0.08, '#7c8377')
  g.addColorStop(0.16, '#7b786b')
  g.addColorStop(0.30, '#7a7567')
  g.addColorStop(0.62, '#787366')
  g.addColorStop(0.80, '#7a7669')
  g.addColorStop(0.90, '#7f7f71')
  g.addColorStop(1.00, '#7f8a7d')
  ctx.fillStyle = g
  ctx.fillRect(4.315, 5.943, 0.21, 1.72)
  g = ctx.createLinearGradient(0, 5.943, 0, 7.663)
  g.addColorStop(0.00, 'rgba(116,132,120,0.30)')
  g.addColorStop(0.12, 'rgba(120,116,104,0)')
  g.addColorStop(0.55, 'rgba(120,116,104,0)')
  g.addColorStop(0.78, 'rgba(124,130,118,0.18)')
  g.addColorStop(1.00, 'rgba(114,122,114,0.30)')
  ctx.fillStyle = g
  ctx.fillRect(4.315, 5.943, 0.21, 1.72)
  ctx.fillStyle = 'rgba(96,98,86,0.18)'
  for (let i = 0; i < 9; i += 1) {
    ctx.fillRect(4.33, 6.015 + i * 0.18, 0.18, 0.011)
  }
  R(4.315, 7.50, 0.21, 0.10, '#7f6d5a')
  R(4.315, 7.60, 0.21, 0.08, '#47bf91')
  // Teal transition slabs U 4.515–4.585
  g = ctx.createLinearGradient(4.515, 0, 4.585, 0)
  g.addColorStop(0.00, '#899285')
  g.addColorStop(0.20, '#6f9c92')
  g.addColorStop(0.45, '#55aca2')
  g.addColorStop(0.65, '#37b6a3')
  g.addColorStop(0.85, '#30c196')
  g.addColorStop(1.00, '#31c590')
  ctx.fillStyle = g
  ctx.fillRect(4.515, 5.943, 0.07, 1.72)
  // Subtle panel grid seams on the green field only (0.18 pitch).
  ctx.save()
  ctx.beginPath()
  ctx.rect(2.87, 5.955, 3.94 - 2.87, 1.68)
  ctx.rect(4.26, 5.955, 4.315 - 4.26, 1.68)
  ctx.rect(4.585, 5.955, 4.85 - 4.585, 1.68)
  ctx.clip()
  ctx.strokeStyle = 'rgba(10,112,76,0.22)'
  ctx.lineWidth = 0.016
  for (const x of [3.16, 3.34, 3.52, 3.70, 3.88, 4.60, 4.78]) {
    ctx.beginPath()
    ctx.moveTo(x, 5.955)
    ctx.lineTo(x, 7.635)
    ctx.stroke()
  }
  for (let i = 0; i < 9; i += 1) {
    const y = 5.93 + i * 0.18
    ctx.beginPath()
    ctx.moveTo(2.87, y)
    ctx.lineTo(4.85, y)
    ctx.stroke()
  }
  ctx.restore()

  // Blue wall below the pillar (V 7.04–7.70)
  g = ctx.createLinearGradient(0, 7.04, 0, 7.70)
  g.addColorStop(0, '#3f7ad4')
  g.addColorStop(0.28, '#3e7ad6')
  g.addColorStop(0.5, '#4280dc')
  g.addColorStop(0.72, '#4686e2')
  g.addColorStop(0.88, '#4788e2')
  g.addColorStop(1, '#4a86dc')
  ctx.fillStyle = g
  ctx.fillRect(2.82, 7.04, 0.345, 0.66)
  // left light flank U2.82–2.88
  g = ctx.createLinearGradient(0, 7.22, 0, 7.70)
  g.addColorStop(0, 'rgba(92,152,244,0)')
  g.addColorStop(0.12, 'rgba(96,156,248,0.9)')
  g.addColorStop(0.56, 'rgba(92,152,248,0.9)')
  g.addColorStop(0.76, 'rgba(120,160,216,0.85)')
  g.addColorStop(0.9, 'rgba(132,162,206,0.9)')
  g.addColorStop(1, 'rgba(122,155,190,0.92)')
  ctx.fillStyle = g
  ctx.fillRect(2.82, 7.22, 0.06, 0.48)
  // mid-left bright flank U2.87–2.97
  g = ctx.createLinearGradient(0, 7.26, 0, 7.70)
  g.addColorStop(0, 'rgba(92,152,248,0)')
  g.addColorStop(0.16, 'rgba(92,150,248,0.8)')
  g.addColorStop(0.5, 'rgba(92,150,246,0.62)')
  g.addColorStop(0.68, 'rgba(92,150,238,0.15)')
  g.addColorStop(1, 'rgba(92,150,238,0)')
  ctx.fillStyle = g
  ctx.fillRect(2.87, 7.26, 0.10, 0.44)
  // soft swirls in the wall
  ctx.save()
  ctx.filter = 'blur(3px)'
  ctx.fillStyle = 'rgba(48,104,196,0.5)'
  ctx.beginPath()
  ctx.ellipse(3.085, 7.31, 0.075, 0.035, 0.55, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(3.0, 7.585, 0.095, 0.06, 0.42, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(46,100,192,0.45)'
  ctx.beginPath()
  ctx.ellipse(3.095, 7.52, 0.042, 0.06, 0.15, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(86,156,238,0.5)'
  ctx.beginPath()
  ctx.ellipse(3.06, 7.335, 0.045, 0.03, -0.5, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
  // bright green-cyan features
  ctx.save()
  ctx.filter = 'blur(2px)'
  const gg = ctx.createLinearGradient(0, 7.375, 0, 7.52)
  gg.addColorStop(0, 'rgba(66,190,180,0)')
  gg.addColorStop(0.18, 'rgba(72,196,178,0.85)')
  gg.addColorStop(0.44, 'rgba(72,202,166,0.96)')
  gg.addColorStop(0.72, 'rgba(76,168,196,0.85)')
  gg.addColorStop(1, 'rgba(64,130,214,0)')
  ctx.fillStyle = gg
  ctx.beginPath()
  ctx.ellipse(3.012, 7.445, 0.048, 0.082, 0.08, 0, Math.PI * 2)
  ctx.fill()
  const cg2 = ctx.createLinearGradient(0, 7.355, 0, 7.575)
  cg2.addColorStop(0, 'rgba(64,182,162,0)')
  cg2.addColorStop(0.16, 'rgba(62,186,160,0.8)')
  cg2.addColorStop(0.42, 'rgba(66,198,146,0.92)')
  cg2.addColorStop(0.62, 'rgba(72,206,152,0.9)')
  cg2.addColorStop(0.82, 'rgba(78,168,190,0.8)')
  cg2.addColorStop(1, 'rgba(76,148,208,0)')
  ctx.fillStyle = cg2
  ctx.beginPath()
  ctx.ellipse(3.128, 7.465, 0.036, 0.108, 0.06, 0, Math.PI * 2)
  ctx.fill()
  const bg2 = ctx.createLinearGradient(0, 7.565, 0, 7.695)
  bg2.addColorStop(0, 'rgba(76,168,206,0)')
  bg2.addColorStop(0.3, 'rgba(84,180,196,0.85)')
  bg2.addColorStop(0.58, 'rgba(92,196,178,0.95)')
  bg2.addColorStop(0.82, 'rgba(96,170,200,0.8)')
  bg2.addColorStop(1, 'rgba(110,160,210,0)')
  ctx.fillStyle = bg2
  ctx.beginPath()
  ctx.ellipse(2.902, 7.628, 0.056, 0.065, 0.35, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = 'rgba(96,150,214,0.55)'
  ctx.beginPath()
  ctx.ellipse(3.132, 7.622, 0.028, 0.055, 0.1, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()
  // pale horizontal glass-edge band at V7.674–7.692
  g = ctx.createLinearGradient(2.82, 0, 3.165, 0)
  g.addColorStop(0, 'rgba(132,160,206,0.96)')
  g.addColorStop(0.28, 'rgba(146,166,204,0.98)')
  g.addColorStop(0.62, 'rgba(154,168,202,0.98)')
  g.addColorStop(0.86, 'rgba(128,168,192,0.98)')
  g.addColorStop(1, 'rgba(110,176,176,0.95)')
  ctx.fillStyle = g
  ctx.fillRect(2.82, 7.672, 0.345, 0.020)

  // Pillar (tilted pale prism: wide head, vertical-cut tail tapering down-right)
  const polyG = (pts: [number, number][], style: string | CanvasGradient) => {
    ctx.fillStyle = style
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  // Blue glass cap attached to the right shoulder
  const capG = ctx.createLinearGradient(0, 6.70, 0, 6.94)
  capG.addColorStop(0, '#9bd4ee')
  capG.addColorStop(0.3, '#6cc0ea')
  capG.addColorStop(0.65, '#3d9fdb')
  capG.addColorStop(1, '#2f8cc9')
  polyG([[3.46, 6.70], [3.58, 6.735], [3.60, 6.85], [3.58, 6.935], [3.47, 6.925]], capG)
  R(3.50, 6.73, 0.055, 0.06, 'rgba(184,226,244,0.85)')
  R(3.52, 6.86, 0.05, 0.05, 'rgba(150,205,236,0.6)')
  // Main body silhouette (left lip ends at V7.04; tail drops from U3.16)
  const body = new Path2D()
  body.moveTo(3.16, 6.665)
  body.lineTo(3.45, 6.665)
  body.quadraticCurveTo(3.50, 6.69, 3.505, 6.78)
  body.lineTo(3.505, 6.95)
  body.lineTo(3.465, 7.03)
  body.lineTo(3.20, 7.365)
  body.quadraticCurveTo(3.18, 7.375, 3.16, 7.35)
  body.lineTo(3.157, 7.045)
  body.lineTo(2.86, 7.04)
  body.quadraticCurveTo(2.845, 7.02, 2.865, 7.0)
  body.closePath()
  ctx.save()
  ctx.clip(body)
  // Base fill (lit top face)
  const faceL = ctx.createLinearGradient(0, 6.665, 0, 7.04)
  faceL.addColorStop(0, '#b4cdd8')
  faceL.addColorStop(0.5, '#b0cad6')
  faceL.addColorStop(1, '#adc7d4')
  polyG([[3.16, 6.665], [3.45, 6.665], [3.505, 6.78], [3.505, 6.95], [3.465, 7.03], [3.157, 7.04], [2.86, 7.04]], faceL)
  // Right shaded facet (right of the long diagonal crease)
  const faceR = ctx.createLinearGradient(3.14, 6.7, 3.5, 7.36)
  faceR.addColorStop(0, '#a4beca')
  faceR.addColorStop(0.6, '#a4beca')
  faceR.addColorStop(1, '#9bb8c6')
  polyG([[3.49, 6.665], [3.53, 6.78], [3.53, 7.03], [3.20, 7.375], [3.155, 7.35], [3.15, 7.06], [3.32, 6.87]], faceR)
  // Blue tint along the left edge of the lower tail
  const tailBlue = ctx.createLinearGradient(3.15, 0, 3.205, 0)
  tailBlue.addColorStop(0, 'rgba(56,134,222,0.62)')
  tailBlue.addColorStop(0.55, 'rgba(72,144,220,0.34)')
  tailBlue.addColorStop(1, 'rgba(72,144,220,0)')
  ctx.fillStyle = tailBlue
  ctx.fillRect(3.15, 7.04, 0.07, 0.34)
  // Bright rim along the upper-left edge
  const rimG = ctx.createLinearGradient(2.86, 7.04, 3.17, 6.665)
  rimG.addColorStop(0, 'rgba(202,211,216,0.9)')
  rimG.addColorStop(0.5, 'rgba(208,217,223,0.72)')
  rimG.addColorStop(1, 'rgba(200,212,220,0.4)')
  ctx.strokeStyle = rimG
  ctx.lineWidth = 0.055
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(2.872, 7.025)
  ctx.lineTo(3.165, 6.675)
  ctx.stroke()
  // Left grey lip (pale foot reflecting the floor)
  const lip = ctx.createLinearGradient(2.86, 0, 3.14, 0)
  lip.addColorStop(0, '#b9c4cb')
  lip.addColorStop(0.28, '#c3ccd2')
  lip.addColorStop(0.62, '#c4cdd3')
  lip.addColorStop(0.85, 'rgba(188,204,214,0.72)')
  lip.addColorStop(1, 'rgba(163,190,202,0)')
  polyG([[2.86, 7.04], [2.89, 6.965], [3.02, 6.93], [3.16, 6.93], [3.157, 7.045]], lip)
  // Teal/green reflections of the pane in the translucent left edge
  const refl = (cx: number, cy: number, rx: number, ry: number, rot: number, c: string) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  refl(3.035, 6.835, 0.045, 0.095, -0.62, 'rgba(96,214,164,0.78)')
  refl(3.025, 6.94, 0.048, 0.075, -0.62, 'rgba(110,200,182,0.65)')
  refl(3.015, 7.015, 0.055, 0.055, -0.5, 'rgba(84,208,158,0.85)')
  refl(3.07, 6.885, 0.035, 0.075, -0.6, 'rgba(126,188,206,0.6)')
  // Diagonal facet creases
  const crease = (x0: number, y0: number, x1: number, y1: number, a: number, lw: number) => {
    const cg = ctx.createLinearGradient(x0, y0, x1, y1)
    cg.addColorStop(0, 'rgba(104,134,158,' + a + ')')
    cg.addColorStop(0.85, 'rgba(104,134,158,' + (a * 0.85) + ')')
    cg.addColorStop(1, 'rgba(104,134,158,' + (a * 0.35) + ')')
    ctx.strokeStyle = cg
    ctx.lineWidth = lw
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
  }
  crease(3.31, 6.665, 3.03, 7.02, 0.5, 0.052)
  crease(3.31, 6.665, 3.03, 7.02, 0.72, 0.024)
  crease(3.48, 6.665, 3.165, 7.06, 0.5, 0.05)
  crease(3.48, 6.665, 3.165, 7.06, 0.78, 0.022)
  // Soft grey-blue shading along the left edge under the rim
  const edgeShade = ctx.createLinearGradient(2.9, 6.98, 3.06, 6.82)
  edgeShade.addColorStop(0, 'rgba(140,170,188,0.25)')
  edgeShade.addColorStop(1, 'rgba(140,170,188,0)')
  ctx.fillStyle = edgeShade
  ctx.fillRect(2.86, 6.665, 0.4, 0.4)
  ctx.restore()

  // (Carriers are dynamic sprites — no static pods are painted into the glass decal.)
  // Gold slashes
  slash(3.935, 6.375, 4.117, 6.558, 0.047, '#e8b632', '#e39b3f')
  slash(3.816, 6.533, 3.986, 6.698, 0.045, '#d4cb2b', '#f0b329')

  // Magenta accents and glows
  const mag = (cx: number, cy: number, rx: number, ry: number, rot: number, c: string) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    ctx.fillStyle = 'rgba(212,120,232,0.32)'
    ctx.beginPath()
    ctx.ellipse(0, 0, rx + 0.03, ry + 0.03, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  slash(4.097, 6.800, 4.240, 6.975, 0.036, '#e276da', '#aa92f5')
  slash(4.600, 6.950, 4.516, 6.920, 0.027, '#c985ec', '#a693f0')
  slash(4.682, 6.745, 4.737, 6.812, 0.028, '#a698f6', '#ce85e6')
  slash(4.242, 6.648, 4.222, 6.728, 0.026, '#c688e2', '#a48fd8')
  mag(4.065, 7.055, 0.038, 0.026, 0.5, '#a98bc2')
  mag(4.065, 7.19, 0.036, 0.024, 0.3, '#b07f9c')

  // Dashed green boundaries over the pillar and columns
  ctx.strokeStyle = 'rgba(110,232,165,0.78)'
  ctx.lineWidth = 0.03
  ctx.setLineDash([0.085, 0.06])
  ctx.beginPath()
  ctx.moveTo(3.022, 5.99)
  ctx.lineTo(3.022, 7.65)
  ctx.stroke()
  ctx.lineWidth = 0.034
  ctx.setLineDash([0.08, 0.07])
  ctx.beginPath()
  ctx.moveTo(3.17, 7.50)
  ctx.lineTo(4.86, 7.50)
  ctx.stroke()
  ctx.setLineDash([])

  // Top edge fade from the frame into the pane
  const shade = (x0: number, x1: number, c: string) => {
    const sg = ctx.createLinearGradient(0, 5.943, 0, 5.976)
    sg.addColorStop(0, c)
    sg.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = sg
    ctx.fillRect(x0, 5.943, x1 - x0, 0.033)
  }
  shade(2.848, 3.945, 'rgba(126,162,169,0.55)')
  shade(3.945, 4.245, 'rgba(150,150,175,0.62)')
  shade(4.245, 4.31, 'rgba(126,190,165,0.42)')
  shade(4.31, 4.50, 'rgba(120,160,150,0.42)')
  shade(4.50, 4.585, 'rgba(110,200,160,0.3)')
  shade(4.585, 4.86, 'rgba(126,162,166,0.5)')
  ctx.restore()

  /* ---- Frame ---- */
  const gx0 = 2.838
  const gy0 = 5.932
  const gx1 = 4.882
  const gy1 = 7.687
  ctx.save()
  ctx.strokeStyle = 'rgba(136,164,178,0.80)'
  ctx.lineWidth = 0.036
  roundRectPath(ctx, gx0, gy0, gx1 - gx0, gy1 - gy0, 0.018)
  ctx.stroke()
  ctx.restore()

  /* ---- Top edge / green channel final pass (V 5.892–5.995, U 2.83–4.98) ---- */
  const bandV = [5.892, 5.900, 5.908, 5.916, 5.924, 5.932, 5.940, 5.948, 5.956, 5.964, 5.972, 5.980, 5.988, 5.995]
  const bandCol = (x0: number, x1: number, cs: string[]) => {
    const b0 = bandV[0]
    const bh = bandV[bandV.length - 1] - b0
    const bg = ctx.createLinearGradient(0, b0, 0, b0 + bh)
    for (let i = 0; i < bandV.length; i++) bg.addColorStop((bandV[i] - b0) / bh, cs[i])
    ctx.fillStyle = bg
    ctx.fillRect(x0, b0, x1 - x0, bh)
  }
  bandCol(2.8300, 2.8429, ['#67585f', '#516066', '#577b7a', '#68988e', '#77aba0', '#80a8a7', '#88a5ad', '#8ea4b3', '#87a2ac', '#82a2a9', '#81a5a8', '#7da7a5', '#7ca8a5', '#7ca8a5'])
  bandCol(2.8425, 2.8579, ['#748a75', '#6aa385', '#6eb597', '#7aaea3', '#85a9ac', '#8da6b2', '#8da5b3', '#8ca5b2', '#89a7b0', '#7eaaa7', '#77ada1', '#73af9f', '#6fb09c', '#6cb09a'])
  bandCol(2.8575, 2.8729, ['#5dc284', '#63b78b', '#6cae95', '#79a7a1', '#85a5ac', '#91a4b6', '#92a4b6', '#89a7b0', '#7faba8', '#73af9e', '#62b591', '#56b988', '#51ba85', '#50ba84'])
  bandCol(2.8725, 2.8879, ['#5eb180', '#5ba883', '#64a28d', '#719e98', '#7d9ca3', '#85a0aa', '#88a4ae', '#86a8ac', '#77aea0', '#66b493', '#54ba86', '#43c07a', '#35c46f', '#32c56e'])
  bandCol(2.8875, 2.9029, ['#6a9d7c', '#6a9682', '#6b9289', '#6e9594', '#79989e', '#809ca5', '#7fa4a6', '#79aca1', '#6db398', '#5aba8a', '#49c07d', '#39c571', '#2fc76a', '#2ac867'])
  bandCol(2.9025, 2.9179, ['#768675', '#74877e', '#748988', '#788c93', '#7e96a0', '#85a1ab', '#83a9aa', '#77afa1', '#66b694', '#52be84', '#3dc574', '#32c76c', '#2ac867', '#27c965'])
  bandCol(2.9175, 2.9329, ['#7c7973', '#727979', '#718185', '#748b92', '#7a969e', '#809fa6', '#84a6aa', '#7eaca6', '#6bb398', '#57ba88', '#44c07a', '#33c56d', '#27c964', '#25c963'])
  bandCol(2.9325, 2.9479, ['#7e7373', '#737a7d', '#6a8287', '#6d8991', '#76939b', '#7c9ba2', '#7ca3a3', '#77aaa0', '#6eb199', '#5cb88b', '#49be7e', '#3ac372', '#2fc66a', '#28c865'])
  bandCol(2.9475, 2.9629, ['#757677', '#728085', '#728992', '#76909c', '#7b96a1', '#7e9da4', '#7ca6a4', '#74ac9e', '#67b394', '#58b989', '#47bf7c', '#3ac372', '#30c66a', '#2ac867'])
  bandCol(2.9625, 2.9779, ['#7b8991', '#718f9a', '#7595a0', '#7a9ba5', '#7ea0a9', '#80a5a9', '#7ea8a7', '#76aea0', '#68b496', '#57b989', '#47bf7c', '#38c471', '#2ec76c', '#2bc86b'])
  bandCol(2.9775, 2.9929, ['#7c9ba8', '#789da7', '#79a0aa', '#7da3ac', '#7fa6ac', '#7fa9aa', '#7baca6', '#74b0a0', '#6ab498', '#5ab98d', '#4dbf83', '#40c37c', '#39c57b', '#3cc587'])
  bandCol(2.9925, 3.0079, ['#72a6a6', '#73a7a6', '#77a8a7', '#7ca9aa', '#81a9ad', '#81aaac', '#7cada6', '#74b1a0', '#69b699', '#5dbb91', '#53c18c', '#4fc491', '#4fc59b', '#51c5a5'])
  bandCol(3.0075, 3.0229, ['#6eac9b', '#6baf9c', '#71ae9f', '#78aca4', '#7daba7', '#80aba9', '#81aeaa', '#78b2a4', '#6db79e', '#64be9b', '#5dc39b', '#55c89d', '#4dc99c', '#49c99d'])
  bandCol(3.0225, 3.0379, ['#6baf8e', '#6cad94', '#71ac9b', '#79aaa2', '#7ea7a7', '#80a7aa', '#7faba9', '#79b3a5', '#70bb9f', '#65c19b', '#59c398', '#4dc695', '#43c992', '#3cca8f'])
  bandCol(3.0375, 3.0529, ['#5fa884', '#62a38c', '#6a9e96', '#769ba1', '#849cac', '#85a2ad', '#81a8aa', '#79b0a5', '#6bb79d', '#5cbd94', '#4dc18e', '#44c48b', '#3cc688', '#35c784'])
  bandCol(3.0525, 3.0679, ['#59927e', '#518c83', '#5e8c8f', '#6d929b', '#7b97a5', '#849dac', '#85a4ae', '#79aca6', '#6ab39e', '#5ab995', '#4bbe8c', '#3dc284', '#35c580', '#31c77e'])
  bandCol(3.0675, 3.0829, ['#707f7f', '#658486', '#618990', '#6d909c', '#7a99a5', '#80a1aa', '#80a7ab', '#76ada6', '#68b49e', '#58ba94', '#4abe8c', '#3dc284', '#33c57e', '#2dc77a'])
  bandCol(3.0825, 3.0979, ['#7b7c81', '#728289', '#728a94', '#7b94a1', '#899eaf', '#88a3b0', '#82a8ad', '#77aea7', '#67b49d', '#54bb92', '#45c088', '#3bc382', '#32c57e', '#2cc67a'])
  bandCol(3.0975, 3.1129, ['#72797e', '#687f85', '#6b8890', '#76919d', '#8199a8', '#8ca0b2', '#8ca6b3', '#7dacaa', '#6cb2a0', '#59b895', '#47be8a', '#35c480', '#30c57d', '#2dc67b'])
  bandCol(3.1125, 3.1279, ['#737a7e', '#697f85', '#62868d', '#6c8e99', '#7897a3', '#809eaa', '#84a4ae', '#7faaab', '#6fb1a2', '#5cb797', '#4abd8c', '#3cc284', '#31c67e', '#2cc77a'])
  bandCol(3.1275, 3.1429, ['#7c7b81', '#738188', '#708891', '#73909b', '#7a99a6', '#7fa0aa', '#7ea6aa', '#78ada7', '#69b39e', '#56bb93', '#44c189', '#39c482', '#31c67d', '#2bc77a'])
  bandCol(3.1425, 3.1579, ['#7b7b81', '#748289', '#728992', '#76929b', '#7d9aa5', '#86a3af', '#84a8af', '#78ada7', '#68b49e', '#55bb93', '#42c187', '#30c77c', '#2bc378', '#28c076'])
  bandCol(3.1575, 3.1729, ['#797c81', '#6f8388', '#698a8f', '#6d9299', '#7799a2', '#7ea0a8', '#82a5ac', '#7dabaa', '#6cb2a1', '#59b895', '#47bb89', '#37ba7e', '#2ab674', '#24b46f'])
  bandCol(3.1725, 3.1879, ['#767d7f', '#6c8486', '#6e8b90', '#72939b', '#799aa4', '#7ca0a7', '#7ba6a8', '#75aca5', '#6ab19f', '#5bb695', '#49b789', '#3bb77f', '#31b678', '#2ab473'])
  bandCol(3.1875, 3.2029, ['#747e7f', '#738689', '#758d94', '#78949c', '#7c9ba4', '#82a2aa', '#7da8a9', '#73ada4', '#67b19c', '#57b693', '#47ba89', '#38bd7f', '#30bd79', '#2bbf77'])
  bandCol(3.2025, 3.2329, ['#7d7e83', '#76858b', '#738c95', '#77939d', '#7a99a2', '#7ba0a6', '#79a6a6', '#73aca4', '#6ab29f', '#5ab795', '#4abc8b', '#3bc183', '#30c57c', '#29c778'])
  bandCol(3.2325, 3.2629, ['#707a7e', '#688086', '#6e8890', '#75909a', '#7b97a2', '#7e9ea7', '#7da6a9', '#74ada4', '#67b39d', '#58b994', '#4abe8c', '#3bc383', '#32c57e', '#2dc77b'])
  bandCol(3.2625, 3.2929, ['#75797d', '#6f8086', '#6f8892', '#77929e', '#839bab', '#82a0ac', '#7da6aa', '#73aca4', '#66b39c', '#56b993', '#48be8b', '#3ec184', '#35c47f', '#2ec67b'])
  bandCol(3.2925, 3.3229, ['#6d787b', '#627e83', '#5e868d', '#6c8f9a', '#7898a4', '#7fa0aa', '#7fa7aa', '#76ada5', '#67b49d', '#58b994', '#4abe8b', '#3dc284', '#33c57e', '#2cc67a'])
  bandCol(3.3225, 3.3529, ['#727b7d', '#698285', '#6c8a91', '#76939d', '#829aa9', '#8ca1b2', '#89a6b1', '#7baca9', '#6ab39f', '#57b893', '#45bc87', '#34bf7d', '#2eba78', '#2bb774'])
  bandCol(3.3525, 3.3829, ['#7c7f82', '#748689', '#718d92', '#73959c', '#7a9da6', '#7ea2a9', '#7ea8aa', '#78aea6', '#69b49e', '#57bb93', '#45bb87', '#38ba7f', '#2fbb79', '#29bd76'])
  bandCol(3.3825, 3.4129, ['#7d7e83', '#73838a', '#6d8a92', '#70919b', '#7898a2', '#7e9fa8', '#81a5ab', '#7dacaa', '#6bb39f', '#58b994', '#46bf8a', '#37c381', '#2bc779', '#27c877'])
  bandCol(3.4125, 3.4429, ['#777b80', '#748189', '#748892', '#77909b', '#7b98a3', '#80a1aa', '#7ba8a8', '#72aea3', '#67b49d', '#58ba94', '#48bf8b', '#39c482', '#31c67d', '#2cc77a'])
  bandCol(3.4425, 3.4729, ['#7a7a7f', '#708187', '#728992', '#76919c', '#7998a3', '#7a9fa5', '#77a6a5', '#72aca3', '#68b39d', '#59b895', '#4abd8b', '#3cc184', '#32c57e', '#2cc77a'])
  bandCol(3.4725, 3.5029, ['#73797e', '#698086', '#6d8991', '#74919b', '#7a98a2', '#7da0a7', '#7da7aa', '#75ada6', '#67b39d', '#58b995', '#49be8c', '#3cc284', '#2fc57c', '#2bc679'])
  bandCol(3.5025, 3.5329, ['#6c797a', '#668184', '#678a8f', '#73939c', '#809aa8', '#87a0af', '#7fa6ab', '#73ada4', '#65b39c', '#56b792', '#46b888', '#3bb881', '#33b77a', '#2db877'])
  bandCol(3.5325, 3.5629, ['#777f81', '#6d8789', '#6b9094', '#7298a0', '#7d9ea8', '#81a3ab', '#7da8a9', '#75aea4', '#67b49d', '#57b792', '#48b889', '#3bb980', '#31bb7a', '#2abd76'])
  bandCol(3.5625, 3.5929, ['#737b7f', '#668185', '#6c8991', '#74919c', '#7d98a6', '#859fad', '#8aa5b2', '#7fabab', '#6cb2a0', '#59b895', '#46bf8a', '#38c381', '#30c57c', '#2dc67a'])
  bandCol(3.5925, 3.6229, ['#7d7c82', '#768289', '#738992', '#74909b', '#7a99a5', '#80a1ab', '#7fa8ab', '#75aea5', '#67b49d', '#55bc92', '#43c188', '#37c480', '#2ec77b', '#2bc779'])
  bandCol(3.6225, 3.6529, ['#797b80', '#6e8086', '#68878e', '#6f8f98', '#7697a1', '#7c9ea7', '#7ca5a8', '#78aca7', '#6db1a1', '#5ab895', '#49be8b', '#3ac382', '#2fc67c', '#28c878'])
  bandCol(3.6525, 3.6829, ['#777a80', '#728188', '#748991', '#77919a', '#7b99a3', '#7da1a7', '#7da7a9', '#74aea5', '#67b39d', '#58b994', '#47bf8b', '#38c381', '#2fc47c', '#29c578'])
  bandCol(3.6825, 3.7129, ['#6f7a7c', '#6f8387', '#718b91', '#75939c', '#7a9aa4', '#7ba0a6', '#78a7a6', '#71ada2', '#66b29c', '#59b794', '#4ab88a', '#3db781', '#32b379', '#2bb274'])
  bandCol(3.7125, 3.7429, ['#7a7f82', '#71868a', '#6f8f95', '#76959d', '#7b9ba4', '#7ea1a8', '#7ca7a8', '#75aea5', '#68b29d', '#58b593', '#49b889', '#3abb80', '#2fbe79', '#29c076'])
  bandCol(3.7425, 3.7729, ['#657779', '#5f7e82', '#67878f', '#728f9b', '#7d97a6', '#869eae', '#81a5ab', '#75aca5', '#66b39c', '#57b993', '#48be8a', '#3cc283', '#34c47f', '#2fc67c'])
  bandCol(3.7725, 3.8029, ['#7c7b80', '#718288', '#708a93', '#7794a1', '#7f9ca9', '#81a1ab', '#7ea8aa', '#74aea4', '#65b49c', '#54bb92', '#46bf8a', '#3bc283', '#32c57d', '#2bc779'])
  bandCol(3.8025, 3.8329, ['#72797e', '#677f84', '#65868e', '#6f8f99', '#7997a3', '#819eaa', '#85a4ae', '#80aaab', '#6eb1a0', '#5bb795', '#49bd8b', '#3bc283', '#30c67c', '#2cc77a'])
  bandCol(3.8325, 3.8629, ['#7c7b81', '#758189', '#738991', '#75919b', '#7c9aa5', '#84a2ae', '#7fa7ab', '#75ada5', '#67b49d', '#54ba92', '#3fc185', '#31c57d', '#2dc67a', '#2ac778'])
  bandCol(3.8625, 3.8929, ['#767b7f', '#6e8187', '#6d8790', '#6f8f9a', '#7696a1', '#7a9ea5', '#7aa5a6', '#76aba5', '#6cb29f', '#5bb896', '#4abe8c', '#3cc283', '#32c57d', '#2bc779'])
  bandCol(3.8925, 3.9229, ['#7b7b81', '#728189', '#738992', '#76919b', '#7a98a1', '#7c9fa6', '#7da7a9', '#74ada5', '#67b39d', '#58b994', '#47be8b', '#37c381', '#29c87a', '#28c878'])
  bandCol(3.9225, 3.9529, ['#71787d', '#717f87', '#738791', '#798f9b', '#7e97a4', '#809ea8', '#7ba5a6', '#74aba2', '#69b29c', '#5db694', '#51ba8c', '#46be84', '#42be7f', '#3dbe7b'])
  bandCol(3.9675, 3.9829, ['#ad767e', '#a57d87', '#a18692', '#9f91a0', '#9a98a7', '#939da9', '#8ca2a8', '#8ba2a2', '#8e9d9a', '#939791', '#929489', '#929282', '#928f7d', '#938d7a'])
  bandCol(3.9825, 3.9979, ['#c76e76', '#c0757f', '#b5808c', '#ac8a99', '#a393a5', '#9e99ac', '#9b9aa8', '#9c97a2', '#a09198', '#a78a8f', '#af8386', '#b37e7f', '#b27d7a', '#b47b76'])
  bandCol(3.9975, 4.0129, ['#c56c74', '#c3717c', '#bc7a87', '#b18595', '#a88e9f', '#a393a6', '#a493a6', '#a88f9f', '#ae8995', '#b4828b', '#bc7a82', '#c3737a', '#ca6d72', '#cb6b6f'])
  bandCol(4.0125, 4.0279, ['#c06b74', '#bd737f', '#b67e8c', '#ab8b9c', '#a592a4', '#a394a6', '#a592a4', '#ac8c9c', '#b68390', '#bf7983', '#c6737b', '#cc6d73', '#d2676c', '#d66368'])
  bandCol(4.0275, 4.0429, ['#c56871', '#c1717c', '#b87c8a', '#ae8898', '#a394a6', '#9b9cb0', '#a197a9', '#a98f9f', '#b48592', '#c07983', '#cc6d74', '#d2676c', '#d56469', '#d76267'])
  bandCol(4.0425, 4.0579, ['#c76871', '#c56e79', '#bd7986', '#b28493', '#a98e9f', '#a195a8', '#9e99ac', '#a493a5', '#b08896', '#bc7c87', '#c77179', '#d0696f', '#d56468', '#d76266'])
  bandCol(4.0575, 4.0729, ['#c26a74', '#bf727d', '#b97a88', '#b18594', '#a98d9e', '#a591a3', '#a592a4', '#a98e9f', '#b28693', '#bf7a84', '#c97077', '#d0696f', '#d56468', '#d86165'])
  bandCol(4.0725, 4.0879, ['#c06b74', '#bc737e', '#b77c89', '#b08595', '#a78fa0', '#a196a8', '#a593a4', '#ac8c9b', '#b6838f', '#c27780', '#cf6a70', '#d56469', '#d76266', '#d96064'])
  bandCol(4.0875, 4.1029, ['#c36b74', '#c0717c', '#ba7b87', '#b28493', '#ab8c9c', '#a493a4', '#a197a8', '#a890a0', '#b38592', '#bf7983', '#ca6f76', '#d3656b', '#da5f63', '#da5f63'])
  bandCol(4.1025, 4.1179, ['#c56a73', '#c1717c', '#ba7b88', '#b18594', '#ab8c9c', '#a88fa0', '#a790a0', '#aa8e9d', '#b18795', '#bc7c87', '#c6727a', '#ce6a71', '#d46569', '#d86165'])
  bandCol(4.1175, 4.1329, ['#c56972', '#be727e', '#b77c89', '#b08594', '#a98d9e', '#a692a2', '#a88f9f', '#ad8b99', '#b48491', '#bc7c85', '#c47379', '#cb6b6f', '#cf686a', '#d26566'])
  bandCol(4.1325, 4.1479, ['#c26b74', '#bc737f', '#b47d8a', '#ae8594', '#aa8b9b', '#a790a0', '#a592a3', '#ab8d9b', '#b28590', '#b97d85', '#bf7579', '#c56e6d', '#c96965', '#ca6865'])
  bandCol(4.1475, 4.1629, ['#bf6b74', '#b9747f', '#b27e8b', '#ac8796', '#a88d9c', '#a78f9f', '#a88f9e', '#a98d9b', '#ad8893', '#b48087', '#ba797b', '#bd7472', '#bf716c', '#be7068'])
  bandCol(4.1625, 4.1779, ['#c16870', '#bb727c', '#b47d89', '#ad8695', '#a78fa0', '#a592a3', '#a7909f', '#a98c99', '#ad8791', '#b38187', '#b87b7d', '#bc7675', '#c4706f', '#cb6b6b'])
  bandCol(4.1775, 4.1929, ['#c26870', '#be717b', '#b77b88', '#b08594', '#aa8c9d', '#a591a2', '#a393a5', '#a98d9b', '#b08691', '#b58087', '#bf777c', '#ca6e72', '#d4666b', '#d86369'])
  bandCol(4.1925, 4.2079, ['#c06b74', '#bd737e', '#b57e8c', '#ad8898', '#a78fa0', '#a591a2', '#a790a0', '#ac8c9b', '#b58491', '#bf7b86', '#c9727b', '#d06b73', '#d6656d', '#dd6067'])
  bandCol(4.2075, 4.2229, ['#c66870', '#c1717c', '#b87d8a', '#aa8b9a', '#9f97a8', '#9d99aa', '#a394a3', '#ab8d9a', '#b68490', '#bf7b85', '#c6747d', '#cc6d75', '#d06970', '#d4666c'])
  bandCol(4.2225, 4.2379, ['#cb666b', '#c17177', '#b08188', '#a28f97', '#9899a1', '#959ea7', '#989ca8', '#9e959d', '#a58e92', '#ae8588', '#b57d7f', '#bc7678', '#c07273', '#c37070'])
  bandCol(4.2375, 4.2529, ['#968e81', '#988e86', '#969189', '#889e94', '#7ea79d', '#7da99f', '#80a79e', '#86a29b', '#8b9d94', '#8f988c', '#959184', '#9b8d7f', '#a1887b', '#a88477'])
  bandCol(4.2525, 4.2629, ['#69af90', '#6bae91', '#68b295', '#63b698', '#5fb99a', '#5fb99b', '#63b79a', '#68b397', '#6caf93', '#6eac8f', '#71aa8b', '#75a688', '#7ba284', '#7ea083'])
  bandCol(4.2625, 4.2729, ['#4fc195', '#50c197', '#51c198', '#4ec399', '#47c79a', '#46c89a', '#4cc498', '#51c095', '#55bd93', '#55bd93', '#50c092', '#56bc8f', '#5cb78d', '#5fb68c'])
  bandCol(4.2725, 4.2829, ['#43c997', '#41cb98', '#41cb99', '#3ecd9a', '#3ecd9a', '#3bcf9a', '#38d199', '#40cb97', '#44c896', '#43c995', '#42c995', '#3fcb96', '#43c995', '#48c593'])
  bandCol(4.2825, 4.2929, ['#43c996', '#3bce98', '#39d099', '#3acf99', '#3acf99', '#38d099', '#38d099', '#37d198', '#3bce97', '#3ecc96', '#3ecc97', '#3bce97', '#3bce97', '#3dcc96'])
  bandCol(4.2925, 4.3029, ['#40cb97', '#3bce98', '#3acf99', '#3ace99', '#3bcd99', '#3dcc99', '#3dcc99', '#3ccc99', '#3ccc97', '#3fca96', '#41c895', '#44c594', '#44c593', '#42c794'])
  bandCol(4.3025, 4.3129, ['#3ecc97', '#3ace98', '#39cf99', '#3dcb9a', '#42c79a', '#43c69a', '#45c69a', '#45c59a', '#45c598', '#4ac093', '#50ba8f', '#53b88e', '#53b88e', '#52b98e'])
  bandCol(4.3125, 4.3379, ['#3bcd98', '#3bcd99', '#3fca9a', '#43c69b', '#49c29c', '#4fbd9e', '#56b8a0', '#59b59b', '#5db096', '#64aa90', '#6aa489', '#729d83', '#749c82', '#719e83'])
  bandCol(4.3375, 4.3629, ['#40c695', '#3fc898', '#41c89b', '#46c49c', '#4dbe9c', '#55b79b', '#5daf99', '#64a695', '#6c9d90', '#729589', '#768f82', '#7b8b7d', '#7f8779', '#818577'])
  bandCol(4.3625, 4.3879, ['#3acd97', '#3acd99', '#41c799', '#48c19a', '#4fba9a', '#57b198', '#5fa896', '#66a090', '#6b978a', '#718e82', '#758679', '#787d70', '#7a786a', '#7a786a'])
  bandCol(4.3875, 4.4129, ['#3ec996', '#3fc998', '#42c79a', '#48c29c', '#4fbb9c', '#57b39a', '#5ea995', '#659f90', '#6c9589', '#708c81', '#728479', '#737e73', '#747a6e', '#76776a'])
  bandCol(4.4125, 4.4379, ['#3acc96', '#39cd98', '#3dc99a', '#46c29a', '#4fb99a', '#57b199', '#5fa896', '#659e90', '#6a9588', '#6d8c80', '#718377', '#747c6f', '#75776a', '#767668'])
  bandCol(4.4375, 4.4629, ['#37d099', '#3bcc99', '#41c79a', '#48c29c', '#51bb9e', '#58b39c', '#5fa997', '#659e90', '#6a9487', '#6e8a7e', '#718377', '#737e71', '#747a6d', '#75776a'])
  bandCol(4.4625, 4.4879, ['#39cd96', '#35d199', '#3acd99', '#44c59a', '#4dbc9a', '#57b39a', '#5fa997', '#679f92', '#6b9589', '#6e8c80', '#718478', '#737d71', '#75786c', '#767569'])
  bandCol(4.4875, 4.5129, ['#38cf99', '#3bcc99', '#40c899', '#47c29b', '#4fbb9d', '#58b39c', '#5fa998', '#669e91', '#6b9387', '#6f887c', '#727d71', '#737a6e', '#75786b', '#767769'])
  bandCol(4.5125, 4.5379, ['#40c896', '#3dcb99', '#3eca9a', '#46c49c', '#4ebc9d', '#58b39c', '#60ab9b', '#68a298', '#6d978e', '#708d83', '#72857a', '#768477', '#7a8476', '#7e8678'])
  bandCol(4.5375, 4.5629, ['#3acd98', '#3ccc9a', '#41c79a', '#48c29a', '#4fbb9a', '#58b49a', '#60aa97', '#67a192', '#6c9c8d', '#729788', '#769482', '#6e9985', '#669f8a', '#5fa490'])
  bandCol(4.5625, 4.5879, ['#39c998', '#3cca99', '#40c89b', '#46c49c', '#4ebd9c', '#55b69c', '#5cb09b', '#5fad9a', '#5dad98', '#58af94', '#52b192', '#4ab691', '#40bb91', '#38bf92'])
  bandCol(4.5875, 4.6129, ['#34d098', '#39cd99', '#3ec89a', '#43c39b', '#45c29b', '#46c19b', '#46c09a', '#45c198', '#41c296', '#3dc495', '#39c693', '#36c891', '#33ca8f', '#31ca8d'])
  bandCol(4.6125, 4.6379, ['#37cb97', '#37cb98', '#37cd99', '#38cd99', '#39cc99', '#39cd99', '#38ce98', '#37ce98', '#35d097', '#33d196', '#33d196', '#33d196', '#33d196', '#33d196'])
  bandCol(4.6375, 4.6629, ['#35c594', '#38c595', '#39c596', '#3cc598', '#3fc599', '#41c69b', '#42c89c', '#44c89d', '#44ca9d', '#41cc9c', '#3bcf99', '#34d195', '#33d194', '#32d193'])
  bandCol(4.6625, 4.6879, ['#399883', '#419d89', '#4ba191', '#5ca69c', '#65aaa2', '#6bada6', '#69b2a7', '#61b8a3', '#58be9f', '#4fc29a', '#46c694', '#3ec990', '#36cc8c', '#31ce89'])
  bandCol(4.6875, 4.7129, ['#3b7977', '#467f80', '#58878d', '#69909a', '#7698a4', '#819eac', '#83a4ae', '#75aca7', '#67b39f', '#58ba96', '#49c08e', '#3cc586', '#34c882', '#30ca7f'])
  bandCol(4.7125, 4.7379, ['#447b7e', '#508287', '#608992', '#70929f', '#7d9aa8', '#81a1ac', '#7ca7a9', '#73ada4', '#64b49b', '#52bb90', '#44c088', '#37c481', '#30c67d', '#2cc77a'])
  bandCol(4.7375, 4.7629, ['#427c7c', '#4b8183', '#5b898f', '#6b929a', '#7999a5', '#85a0ad', '#89a6b1', '#7eabab', '#6cb1a0', '#59b894', '#47be8a', '#38c381', '#2ebf79', '#2bbb76'])
  bandCol(4.7625, 4.7879, ['#457f7e', '#518486', '#5e8b90', '#6c929b', '#7a9aa5', '#7fa0aa', '#7da7a9', '#76ada5', '#69b49d', '#55bb92', '#42be86', '#35bd7d', '#2ebc78', '#2abb75'])
  bandCol(4.7875, 4.8129, ['#4a8082', '#548589', '#608b92', '#6c929b', '#779aa3', '#7da1a9', '#7fa7ab', '#7aada8', '#68b39e', '#56b993', '#44bf88', '#35c47f', '#29c778', '#28c777'])
  bandCol(4.8125, 4.8379, ['#498087', '#53858f', '#618c99', '#6d92a0', '#7897a5', '#7a9ea7', '#78a5a6', '#72aba3', '#67b19e', '#59b796', '#49bc8e', '#3cc088', '#33c383', '#2dc57f'])
  bandCol(4.8375, 4.8629, ['#528cad', '#5d90b0', '#6894b2', '#7199b5', '#799eb6', '#7ba3b3', '#7ba7af', '#77acaa', '#69b0a5', '#5ab49f', '#4ab899', '#42b79d', '#3cb6a2', '#39b5a5'])
  bandCol(4.8625, 4.8879, ['#5596d7', '#5f98d3', '#6a9acd', '#759dc9', '#7f9fc5', '#82a1c0', '#7da4bb', '#76a6b9', '#6da6bc', '#64a5c2', '#5aa4c9', '#51a4cc', '#4ba3cf', '#48a3d2'])
  bandCol(4.8875, 4.9129, ['#5195e2', '#5c97da', '#6a9ad2', '#759ccc', '#7c9ec7', '#809fc5', '#809fc5', '#7a9fca', '#6e9ed1', '#629dd8', '#579cde', '#4f9be4', '#479aea', '#4399ee'])
  bandCol(4.9125, 4.9379, ['#468fe1', '#5493d6', '#6397cc', '#739bc3', '#809ec0', '#88a1be', '#82a0c3', '#789fcb', '#6c9dd4', '#609cdd', '#549be5', '#4c9aea', '#4699ed', '#4398f0'])
  bandCol(4.9375, 4.9629, ['#4b92da', '#5594d4', '#6397ce', '#719bca', '#7a9ec6', '#7f9fc5', '#7fa0c6', '#779fcc', '#6b9ed5', '#5e9cdd', '#539ae5', '#4999eb', '#4297f0', '#3e97f2'])
  bandCol(4.9625, 4.9879, ['#4c92e1', '#5895d8', '#6698d0', '#749bc9', '#819fc3', '#8da2bd', '#89a2c0', '#7ca0c9', '#6e9ed3', '#5d9cde', '#4f9ae8', '#4799ee', '#4399f0', '#4198f2'])

  /* ---- Below the pane: wall / column / rail continuations ---- */
  // Left blue wall continuation
  R(2.66, 7.692, 0.22, 0.37, '#3e85f1')
  R(2.88, 7.692, 0.08, 0.37, '#4388ec')
  R(2.96, 7.692, 0.075, 0.37, '#3d75c8')
  R(3.035, 7.692, 0.045, 0.37, '#4077c8')
  R(3.08, 7.692, 0.05, 0.37, '#376ec3')
  R(3.13, 7.692, 0.04, 0.37, '#4774aa')
  const wallShade = ctx.createLinearGradient(0, 7.688, 0, 7.734)
  wallShade.addColorStop(0, 'rgba(154,168,196,0.78)')
  wallShade.addColorStop(0.28, 'rgba(136,158,208,0.6)')
  wallShade.addColorStop(0.55, 'rgba(130,158,216,0.34)')
  wallShade.addColorStop(0.8, 'rgba(96,144,228,0.08)')
  wallShade.addColorStop(1, 'rgba(62,133,241,0)')
  ctx.fillStyle = wallShade
  ctx.fillRect(2.78, 7.688, 0.40, 0.054)
  // Green + wall zones fade to dark background under the frame
  const underG = ctx.createLinearGradient(0, 7.692, 0, 7.748)
  underG.addColorStop(0, '#8aa9a2')
  underG.addColorStop(0.26, '#5a8580')
  underG.addColorStop(0.52, '#3d5c60')
  underG.addColorStop(0.76, '#2c3f4c')
  underG.addColorStop(0.92, '#283547')
  underG.addColorStop(1, '#283447')
  ctx.fillStyle = underG
  ctx.fillRect(3.16, 7.692, 0.72, 0.062)
  const underW = ctx.createLinearGradient(0, 7.692, 0, 7.748)
  underW.addColorStop(0, '#84a3a0')
  underW.addColorStop(0.26, '#58807c')
  underW.addColorStop(0.52, '#3c5860')
  underW.addColorStop(0.76, '#2c3d4c')
  underW.addColorStop(0.92, '#283547')
  underW.addColorStop(1, '#283447')
  ctx.fillStyle = underW
  ctx.fillRect(4.58, 7.692, 0.25, 0.062)
  // Rose column continuation (bright bar under the pane)
  R(3.88, 7.692, 0.05, 0.37, '#283448')
  g = ctx.createLinearGradient(3.90, 0, 3.975, 0)
  g.addColorStop(0, 'rgba(40,52,72,0)')
  g.addColorStop(0.35, 'rgba(120,74,86,0.75)')
  g.addColorStop(0.7, 'rgba(210,85,90,0.98)')
  g.addColorStop(1, '#f04a4b')
  ctx.fillStyle = g
  ctx.fillRect(3.898, 7.692, 0.078, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#e5666c')
  g.addColorStop(0.2, '#f24a4b')
  g.addColorStop(0.5, '#f44849')
  g.addColorStop(1, '#f04648')
  ctx.fillStyle = g
  ctx.fillRect(3.975, 7.692, 0.135, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#f85c5e')
  g.addColorStop(0.2, '#fb4b4b')
  g.addColorStop(0.5, '#fb4849')
  g.addColorStop(1, '#f94949')
  ctx.fillStyle = g
  ctx.fillRect(4.11, 7.692, 0.115, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#f5686b')
  g.addColorStop(0.18, '#fa5152')
  g.addColorStop(0.5, '#f84d4e')
  g.addColorStop(1, '#f75050')
  ctx.fillStyle = g
  ctx.fillRect(4.225, 7.692, 0.035, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#d87f85')
  g.addColorStop(0.08, '#de7478')
  g.addColorStop(0.13, '#ec5c5f')
  g.addColorStop(0.185, '#f25557')
  g.addColorStop(0.24, '#e55a5b')
  g.addColorStop(0.5, '#e35b5b')
  g.addColorStop(1, '#e45c5c')
  ctx.fillStyle = g
  ctx.fillRect(4.26, 7.692, 0.042, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#b88890')
  g.addColorStop(0.08, '#c67a7e')
  g.addColorStop(0.13, '#cf575a')
  g.addColorStop(0.185, '#cf4a4c')
  g.addColorStop(0.24, '#c94444')
  g.addColorStop(0.4, '#c84040')
  g.addColorStop(1, '#c83e3e')
  ctx.fillStyle = g
  ctx.fillRect(4.302, 7.692, 0.03, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#a86770')
  g.addColorStop(0.08, '#bd5258')
  g.addColorStop(0.13, '#c94447')
  g.addColorStop(0.185, '#c74042')
  g.addColorStop(0.24, '#c43c3d')
  g.addColorStop(1, '#c43c3c')
  ctx.fillStyle = g
  ctx.fillRect(4.332, 7.692, 0.112, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#b56269')
  g.addColorStop(0.08, '#c85a60')
  g.addColorStop(0.13, '#d15051')
  g.addColorStop(0.185, '#d04d4d')
  g.addColorStop(0.24, '#d05050')
  g.addColorStop(0.34, '#d05353')
  g.addColorStop(0.5, '#cf4d4d')
  g.addColorStop(1, '#cf4c4c')
  ctx.fillStyle = g
  ctx.fillRect(4.444, 7.692, 0.05, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#b5969e')
  g.addColorStop(0.08, '#c9868d')
  g.addColorStop(0.13, '#d2747a')
  g.addColorStop(0.185, '#d06567')
  g.addColorStop(0.24, '#d05c5e')
  g.addColorStop(0.3, '#c95154')
  g.addColorStop(0.4, '#c04345')
  g.addColorStop(0.5, '#bf3d3f')
  g.addColorStop(1, '#be3c3e')
  ctx.fillStyle = g
  ctx.fillRect(4.494, 7.692, 0.03, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#93a4a8')
  g.addColorStop(0.08, '#98a0a2')
  g.addColorStop(0.13, '#a98488')
  g.addColorStop(0.185, '#a86065')
  g.addColorStop(0.24, '#a94f54')
  g.addColorStop(0.3, '#ae4d52')
  g.addColorStop(0.5, '#a74c51')
  g.addColorStop(1, '#a24c51')
  ctx.fillStyle = g
  ctx.fillRect(4.524, 7.692, 0.032, 0.37)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#8aadb2')
  g.addColorStop(0.08, '#95a1a2')
  g.addColorStop(0.13, '#a98488')
  g.addColorStop(0.185, '#a86065')
  g.addColorStop(0.24, '#a44a50')
  g.addColorStop(0.3, '#a04a50')
  g.addColorStop(0.45, '#a04b51')
  g.addColorStop(1, '#a54c51')
  ctx.fillStyle = g
  ctx.fillRect(4.556, 7.692, 0.02, 0.37)
  R(4.576, 7.692, 0.016, 0.37, '#5c3f4c')
  R(4.592, 7.692, 0.028, 0.37, '#333548')
  R(4.62, 7.692, 0.22, 0.37, '#283448')
  // Frame-bottom blend over the bars: pale grey-blue lip fading into each zone
  const lipGap = ctx.createLinearGradient(0, 7.684, 0, 7.74)
  lipGap.addColorStop(0, 'rgba(139,153,164,0.96)')
  lipGap.addColorStop(0.35, 'rgba(130,146,158,0.86)')
  lipGap.addColorStop(0.65, 'rgba(96,112,124,0.45)')
  lipGap.addColorStop(0.85, 'rgba(70,82,96,0.12)')
  lipGap.addColorStop(1, 'rgba(70,82,96,0)')
  ctx.fillStyle = lipGap
  ctx.fillRect(3.88, 7.684, 0.05, 0.056)
  const roseShade = ctx.createLinearGradient(0, 7.682, 0, 7.744)
  roseShade.addColorStop(0, 'rgba(142,162,180,0.9)')
  roseShade.addColorStop(0.16, 'rgba(144,172,192,0.68)')
  roseShade.addColorStop(0.3, 'rgba(148,176,196,0.54)')
  roseShade.addColorStop(0.46, 'rgba(150,176,194,0.4)')
  roseShade.addColorStop(0.62, 'rgba(152,176,192,0.24)')
  roseShade.addColorStop(0.78, 'rgba(152,170,188,0.1)')
  roseShade.addColorStop(0.92, 'rgba(152,170,188,0.02)')
  roseShade.addColorStop(1, 'rgba(152,170,188,0)')
  ctx.fillStyle = roseShade
  ctx.fillRect(3.925, 7.682, 0.385, 0.062)
  const muteShade = ctx.createLinearGradient(0, 7.682, 0, 7.744)
  muteShade.addColorStop(0, 'rgba(145,155,166,0.96)')
  muteShade.addColorStop(0.16, 'rgba(154,160,172,0.84)')
  muteShade.addColorStop(0.3, 'rgba(156,160,174,0.66)')
  muteShade.addColorStop(0.46, 'rgba(154,166,182,0.44)')
  muteShade.addColorStop(0.62, 'rgba(152,164,182,0.24)')
  muteShade.addColorStop(0.78, 'rgba(150,158,176,0.1)')
  muteShade.addColorStop(0.92, 'rgba(150,158,176,0.02)')
  muteShade.addColorStop(1, 'rgba(150,158,176,0)')
  ctx.fillStyle = muteShade
  ctx.fillRect(4.31, 7.682, 0.264, 0.062)
  const tealShade = ctx.createLinearGradient(0, 7.684, 0, 7.75)
  tealShade.addColorStop(0, 'rgba(124,172,168,0.94)')
  tealShade.addColorStop(0.2, 'rgba(120,168,162,0.9)')
  tealShade.addColorStop(0.38, 'rgba(112,156,150,0.8)')
  tealShade.addColorStop(0.56, 'rgba(100,140,136,0.64)')
  tealShade.addColorStop(0.72, 'rgba(84,120,118,0.42)')
  tealShade.addColorStop(0.86, 'rgba(68,98,98,0.18)')
  tealShade.addColorStop(1, 'rgba(56,80,84,0)')
  ctx.fillStyle = tealShade
  ctx.fillRect(4.574, 7.684, 0.266, 0.066)
  // Rail continuation
  R(4.83, 7.692, 0.04, 0.37, '#2e4150')
  // bright rail (U4.87–5.605)
  g = ctx.createLinearGradient(0, 7.692, 0, 8.06)
  g.addColorStop(0, '#3e85f1')
  g.addColorStop(0.66, '#3e85f1')
  g.addColorStop(0.76, '#4385e6')
  g.addColorStop(0.84, '#4989e0')
  g.addColorStop(0.88, '#4a7fc2')
  g.addColorStop(0.92, '#3e6296')
  g.addColorStop(0.95, '#2c405f')
  g.addColorStop(1, '#283448')
  ctx.fillStyle = g
  ctx.fillRect(4.87, 7.692, 0.735, 0.37)
  R(5.56, 7.692, 0.045, 0.37, '#498be7')
  // return blue column (U5.605–5.82) fading toward the diagonal gap
  g = ctx.createLinearGradient(0, 7.692, 0, 8.02)
  g.addColorStop(0, '#4a86d6')
  g.addColorStop(0.14, '#4a87d7')
  g.addColorStop(0.28, '#356dc6')
  g.addColorStop(0.5, '#2f67c0')
  g.addColorStop(0.78, '#3b6093')
  g.addColorStop(1, '#2c3c56')
  ctx.fillStyle = g
  ctx.fillRect(5.605, 7.692, 0.23, 0.37)
  g = ctx.createLinearGradient(5.605, 0, 5.72, 0)
  g.addColorStop(0, 'rgba(92,146,216,0.92)')
  g.addColorStop(0.35, 'rgba(72,124,200,0.55)')
  g.addColorStop(1, 'rgba(60,110,190,0)')
  ctx.fillStyle = g
  ctx.fillRect(5.605, 7.692, 0.115, 0.25)
  // dark diagonal gap (soft edge), slate-navy
  ctx.save()
  ctx.filter = 'blur(2.2px)'
  ctx.fillStyle = '#283448'
  ctx.beginPath()
  ctx.moveTo(5.82, 7.69)
  ctx.lineTo(5.82, 7.75)
  ctx.lineTo(5.735, 7.835)
  ctx.lineTo(5.665, 7.903)
  ctx.lineTo(5.617, 7.956)
  ctx.lineTo(5.59, 8.0)
  ctx.lineTo(5.59, 8.075)
  ctx.lineTo(5.95, 8.075)
  ctx.lineTo(5.95, 7.69)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
  // bottom glass-edge strip across the bright rail (V 7.955–8.062)
  g = ctx.createLinearGradient(0, 7.955, 0, 8.062)
  g.addColorStop(0, 'rgba(72,132,214,0)')
  g.addColorStop(0.32, 'rgba(74,134,214,0.4)')
  g.addColorStop(0.5, '#4a86d6')
  g.addColorStop(0.56, '#4a80c4')
  g.addColorStop(0.66, '#4474b4')
  g.addColorStop(0.76, '#37557e')
  g.addColorStop(0.86, '#2c3e5a')
  g.addColorStop(1, '#283448')
  ctx.fillStyle = g
  ctx.fillRect(4.87, 7.955, 0.728, 0.107)
  // glass bottom lip / frame reflection across the rail (V 7.676–7.714)
  g = ctx.createLinearGradient(4.84, 0, 5.86, 0)
  g.addColorStop(0, 'rgba(122,155,190,0.96)')
  g.addColorStop(0.3, 'rgba(122,156,204,0.98)')
  g.addColorStop(0.55, 'rgba(120,156,206,0.98)')
  g.addColorStop(0.8, 'rgba(118,151,198,0.96)')
  g.addColorStop(1, 'rgba(108,144,150,0.9)')
  ctx.fillStyle = g
  ctx.fillRect(4.84, 7.676, 1.02, 0.036)
  g = ctx.createLinearGradient(0, 7.71, 0, 7.742)
  g.addColorStop(0, 'rgba(110,150,208,0.85)')
  g.addColorStop(0.4, 'rgba(92,140,220,0.45)')
  g.addColorStop(1, 'rgba(70,134,236,0)')
  ctx.fillStyle = g
  ctx.fillRect(4.86, 7.71, 0.98, 0.034)

  /* ---- Glass-covered blue rail column U 4.87–5.80 ---- */
  // Above-glass blue top with teal comb ticks
  R(4.975, 5.68, 0.645, 0.225, '#3e90f1')
  R(4.975, 5.68, 0.645, 0.05, '#4896f2')
  R(4.975, 5.855, 0.645, 0.05, '#3a86e6')
  R(5.60, 5.68, 0.20, 0.225, '#31787f')
  R(5.60, 5.68, 0.20, 0.045, '#3d9a8e')
  ctx.save()
  ctx.strokeStyle = 'rgba(70,198,160,0.85)'
  ctx.lineWidth = 0.045
  ctx.lineCap = 'round'
  for (let i = 0; i < 5; i++) {
    const x = 4.995 + i * 0.118
    ctx.beginPath()
    ctx.moveTo(x, 5.75)
    ctx.lineTo(x + 0.05, 5.70)
    ctx.stroke()
  }
  ctx.restore()
  // Glass top frame fading across the rail top
  const rTop = ctx.createLinearGradient(0, 5.885, 0, 5.995)
  rTop.addColorStop(0, 'rgba(62,145,240,0)')
  rTop.addColorStop(0.14, 'rgba(90,150,216,0.78)')
  rTop.addColorStop(0.28, 'rgba(119,157,199,0.95)')
  rTop.addColorStop(0.43, 'rgba(135,161,192,0.98)')
  rTop.addColorStop(0.54, 'rgba(127,160,199,0.95)')
  rTop.addColorStop(0.65, 'rgba(106,157,213,0.86)')
  rTop.addColorStop(0.76, 'rgba(82,154,230,0.74)')
  rTop.addColorStop(0.86, 'rgba(72,153,237,0.5)')
  rTop.addColorStop(1, 'rgba(62,152,243,0)')
  ctx.fillStyle = rTop
  ctx.fillRect(4.98, 5.885, 0.82, 0.11)
  // Interior over the rail (U 4.87–5.78)
  ctx.save()
  ctx.beginPath()
  ctx.rect(4.87, 5.955, 0.91, 1.69)
  ctx.clip()
  const railG = ctx.createLinearGradient(0, 5.955, 0, 7.645)
  railG.addColorStop(0, '#4b9aef')
  railG.addColorStop(0.025, '#3f97f2')
  railG.addColorStop(0.08, '#3d98f4')
  railG.addColorStop(0.5, '#3d98f4')
  railG.addColorStop(0.76, '#3d97f4')
  railG.addColorStop(0.9, '#3e92f3')
  railG.addColorStop(1, '#3e8ff1')
  ctx.fillStyle = railG
  ctx.fillRect(4.87, 5.955, 0.72, 1.69)
  // subtle tile grid on the blue column
  ctx.strokeStyle = 'rgba(28,112,220,0.28)'
  ctx.lineWidth = 0.016
  ctx.beginPath()
  ;[6.02, 6.20, 6.38, 6.56, 6.74, 6.92, 7.10, 7.28, 7.46].forEach((y) => {
    ctx.moveTo(4.88, y)
    ctx.lineTo(5.60, y)
  })
  ;[5.12, 5.36].forEach((x) => {
    ctx.moveTo(x, 5.955)
    ctx.lineTo(x, 7.645)
  })
  ctx.stroke()
  // lighter left gloss strip
  const railGloss = ctx.createLinearGradient(4.9, 0, 5.34, 0)
  railGloss.addColorStop(0, 'rgba(96,178,248,0.5)')
  railGloss.addColorStop(0.5, 'rgba(84,164,246,0.26)')
  railGloss.addColorStop(1, 'rgba(70,150,242,0)')
  ctx.fillStyle = railGloss
  ctx.fillRect(4.9, 5.985, 0.44, 0.5)
  // right shaded return U5.60–5.78 (darker blue with tile ticks near the top)
  const retG = ctx.createLinearGradient(0, 5.955, 0, 7.645)
  retG.addColorStop(0, '#307dca')
  retG.addColorStop(0.38, '#307dca')
  retG.addColorStop(0.5, '#3b7ed0')
  retG.addColorStop(0.82, '#3b7ed0')
  retG.addColorStop(0.94, '#3376c9')
  retG.addColorStop(1, '#2f72c4')
  ctx.fillStyle = retG
  ctx.fillRect(5.60, 5.955, 0.18, 1.69)
  ctx.fillStyle = 'rgba(72,146,220,0.8)'
  for (let i = 0; i < 6; i++) {
    ctx.fillRect(5.62, 6.08 + i * 0.115, 0.14, 0.045)
  }
  ctx.fillStyle = 'rgba(30,110,200,0.55)'
  for (let i = 0; i < 6; i++) {
    ctx.fillRect(5.62, 6.03 + i * 0.115, 0.14, 0.04)
  }
  // Gold slashes over the blue rail (ref: two diagonal bars near U5.3–5.5, V6.4–6.7)
  slash(5.262, 6.734, 5.388, 6.611, 0.048, '#ccc049', '#dcc43a')
  slash(5.381, 6.403, 5.513, 6.522, 0.05, '#cfc247', '#d0c146')
  // green boundary leading into the next pane
  R(5.78, 5.955, 0.025, 1.69, '#28c27d')
  ctx.restore()
  // bottom frame + shadow across the rail, fading into the continuing rail
  const rBot = ctx.createLinearGradient(0, 7.650, 0, 7.742)
  rBot.addColorStop(0, 'rgba(128,156,194,0.96)')
  rBot.addColorStop(0.3, 'rgba(130,158,196,0.96)')
  rBot.addColorStop(0.48, 'rgba(98,146,214,0.9)')
  rBot.addColorStop(0.7, 'rgba(70,134,236,0.9)')
  rBot.addColorStop(0.86, 'rgba(66,136,242,0.9)')
  rBot.addColorStop(1, 'rgba(62,133,241,1)')
  ctx.fillStyle = rBot
  ctx.fillRect(4.85, 7.650, 0.93, 0.094)
  // right frame edge continuing over the rail
  const rEdge = ctx.createLinearGradient(4.842, 0, 4.906, 0)
  rEdge.addColorStop(0, 'rgba(90,150,210,0)')
  rEdge.addColorStop(0.25, 'rgba(80,150,212,0.50)')
  rEdge.addColorStop(0.42, 'rgba(70,148,220,0.55)')
  rEdge.addColorStop(0.62, 'rgba(66,143,228,0.30)')
  rEdge.addColorStop(1, 'rgba(62,140,235,0)')
  ctx.fillStyle = rEdge
  ctx.fillRect(4.842, 5.90, 0.064, 1.86)
  ctx.restore()
}

const paintMidRightGlass = (ctx: CanvasRenderingContext2D) => {
  const R = (x: number, y: number, w: number, h: number, c: string | CanvasGradient) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  const VG = (y0: number, y1: number, stops: [number, string][]) => {
    const g = ctx.createLinearGradient(0, y0, 0, y1)
    for (const [t, c] of stops) g.addColorStop(Math.max(0, Math.min(1, (t - y0) / (y1 - y0))), c)
    return g
  }
  const HG = (x0: number, x1: number, stops: [number, string][]) => {
    const g = ctx.createLinearGradient(x0, 0, x1, 0)
    for (const [t, c] of stops) g.addColorStop(Math.max(0, Math.min(1, (t - x0) / (x1 - x0))), c)
    return g
  }
  const oval = (u: number, v: number, rx: number, ry: number, rot: number, c: string) => {
    ctx.save()
    ctx.translate(u, v)
    ctx.rotate(rot)
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  const P = (pts: [number, number][], c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const blob = (cx: number, cy: number, len: number, thick: number, rot: number, style: 'blue' | 'cyan' | 'soft', softColor = 'rgba(90,204,226,0.88)') => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    const ell = (rx: number, ry: number, c: string) => {
      ctx.fillStyle = c
      ctx.beginPath()
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
      ctx.fill()
    }
    const hx = len / 2
    const hy = thick / 2
    if (style === 'soft') {
      ell(hx + 0.03, hy + 0.03, 'rgba(84,196,220,0.32)')
      ell(hx, hy, softColor)
      ell(hx * 0.6, hy * 0.52, 'rgba(130,220,235,0.75)')
    } else {
      const blue = style === 'blue'
      // broad soft halo
      ell(hx * 0.94 + 0.078, hy * 0.88 + 0.060, blue ? 'rgba(96,190,236,0.36)' : 'rgba(104,196,238,0.36)')
      ell(hx * 0.90 + 0.042, hy * 0.84 + 0.032, blue ? 'rgba(104,198,240,0.56)' : 'rgba(112,204,242,0.58)')
      // outer light rim
      ell(hx * 0.90, hy * 0.86, blue ? '#2e9ee2' : '#4cc4e8')
      // soft light ray along local Y crossing the lens and bleeding into the halo
      ctx.save()
      ctx.scale(hx * 0.42 + 0.012, hy * 1.10)
      const rg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
      rg.addColorStop(0, blue ? 'rgba(96,186,242,0.36)' : 'rgba(116,210,247,0.36)')
      rg.addColorStop(0.55, blue ? 'rgba(96,186,242,0.16)' : 'rgba(110,200,244,0.16)')
      rg.addColorStop(1, 'rgba(96,186,242,0)')
      ctx.fillStyle = rg
      ctx.beginPath()
      ctx.arc(0, 0, 1, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      // dark body
      ctx.save()
      ctx.translate(hx * 0.01, hy * 0.03)
      ell(hx * 0.81, hy * 0.76, blue ? '#0783c8' : '#0e88cb')
      ctx.restore()
      // lighter inner glass toward the lower side
      ctx.save()
      ctx.translate(-hx * 0.16, hy * 0.44)
      ctx.scale(hx * 0.66, hy * 0.44)
      const ig = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
      ig.addColorStop(0, 'rgba(112,198,240,0.62)')
      ig.addColorStop(0.45, 'rgba(88,174,232,0.42)')
      ig.addColorStop(0.8, 'rgba(60,146,220,0.15)')
      ig.addColorStop(1, 'rgba(30,120,200,0)')
      ctx.fillStyle = ig
      ctx.beginPath()
      ctx.arc(0, 0, 1, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      // core glow
      ctx.save()
      ctx.translate(-hx * 0.02, -hy * 0.01)
      ctx.scale(hx * 0.37, hy * 0.56)
      const gg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
      gg.addColorStop(0, 'rgba(236,249,255,0.98)')
      gg.addColorStop(0.40, 'rgba(170,220,247,0.62)')
      gg.addColorStop(0.72, 'rgba(110,188,238,0.26)')
      gg.addColorStop(1, 'rgba(100,175,230,0)')
      ctx.fillStyle = gg
      ctx.beginPath()
      ctx.arc(0, 0, 1, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
      // bright specular bar across the lens (elongated along local Y)
      ctx.save()
      ctx.translate(-hx * 0.01, -hy * 0.05)
      ctx.scale(hx * 0.18, hy * 0.68)
      const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
      cg.addColorStop(0, '#ffffff')
      cg.addColorStop(0.44, '#f6fcff')
      cg.addColorStop(0.66, '#d6edfa')
      cg.addColorStop(0.86, 'rgba(148,206,242,0.55)')
      cg.addColorStop(1, 'rgba(110,185,235,0)')
      ctx.fillStyle = cg
      ctx.beginPath()
      ctx.arc(0, 0, 1, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }
    ctx.restore()
  }
  const slash = (x0: number, y0: number, x1: number, y1: number, lw: number, c0: string, c1: string) => {
    const g = ctx.createLinearGradient(x0, y0, x1, y1)
    g.addColorStop(0, c0)
    g.addColorStop(1, c1)
    ctx.strokeStyle = g
    ctx.lineWidth = lw
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
  }
  const mag = (cx: number, cy: number, rx: number, ry: number, rot: number, c: string) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    ctx.fillStyle = 'rgba(212,120,232,0.32)'
    ctx.beginPath()
    ctx.ellipse(0, 0, rx + 0.03, ry + 0.03, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  const spot = (cx: number, cy: number, rx: number, ry: number, rot: number, c: string, c0: string) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    ctx.scale(rx, ry)
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
    g.addColorStop(0, c)
    g.addColorStop(0.36, c)
    g.addColorStop(1, c0)
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(0, 0, 1, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  /* ---- Above-glass bands (raw ref V5.54-5.90) ---- */
  ctx.save()
  ctx.translate(0, -0.02)

  // left rail edge, dark gap above the boards, rose strip base
  R(5.78, 5.54, 0.032, 0.38, '#377dcb')
  R(5.808, 5.54, 1.327, 0.38, '#293549')
  R(7.135, 5.54, 1.985, 0.38, '#f44849')

  // ---- left gap: blue-grey rim reflection slashes + green comb ticks ----
  const gapSlash = (cx: number, cy: number, strong: boolean) => {
    oval(cx, cy, 0.048, 0.023, -0.50, strong ? 'rgba(82,142,182,0.95)' : 'rgba(74,124,160,0.92)')
    oval(cx + 0.005, cy - 0.004, 0.030, 0.012, -0.50, strong ? 'rgba(112,174,210,0.98)' : 'rgba(100,160,194,0.95)')
  }
  const gapCenters = [5.833, 5.998, 6.138, 6.312, 6.462, 6.606, 6.782, 6.925, 7.066]
  gapCenters.forEach((cx, i) => gapSlash(cx, 5.655, i === 0))
  // soft blue/green glow at the very left edge (rail reflection bleeding in)
  R(5.808, 5.60, 0.06, 0.12, VG(5.60, 5.72, [
    [5.60, 'rgba(62,104,152,0)'], [5.625, 'rgba(64,110,158,0.55)'], [5.655, 'rgba(74,138,176,0.5)'], [5.70, 'rgba(66,164,150,0.35)'], [5.72, 'rgba(66,160,140,0)'],
  ]))
  // teal base under the comb + lighter rim row
  R(5.808, 5.668, 1.327, 0.224, VG(5.668, 5.892, [
    [5.668, 'rgba(45,80,97,0.25)'], [5.676, 'rgba(45,82,100,0.85)'], [5.684, '#2e5465'], [5.692, '#2f5b68'], [5.700, '#31626b'],
    [5.708, '#32676d'], [5.716, '#346c70'], [5.724, '#337071'], [5.734, '#327271'], [5.746, '#327470'], [5.764, '#317470'],
    [5.868, '#30716f'], [5.882, '#387676'], [5.892, '#457c80'],
  ]))
  // bright green comb ticks along the top of the left pane
  const gapTicks = [5.822, 5.975, 6.152, 6.335, 6.523, 6.708, 6.895, 7.082]
  gapTicks.forEach((cx, i) => {
    oval(cx - 0.002, 5.724, 0.052, 0.032, -0.46, 'rgba(58,146,116,0.62)')
    oval(cx, 5.721, 0.038, 0.019, -0.46, 'rgba(66,182,122,0.93)')
    oval(cx + 0.004, 5.719, 0.024, 0.012, -0.46, i === 0 ? 'rgba(84,212,152,0.96)' : 'rgba(78,204,130,0.96)')
  })

  // ---- rose strip right of the column: slanted mauve slashes + green ticks ----
  R(7.135, 5.54, 1.985, 0.36, VG(5.54, 5.90, [
    [5.54, '#f44849'], [5.60, '#f44849'], [5.615, '#ee4c4f'], [5.64, '#e9575e'], [5.68, '#de5a62'], [5.72, '#d95e64'],
    [5.765, '#da5b62'], [5.835, '#da5b62'], [5.848, '#d06068'], [5.862, '#bc6b73'], [5.878, '#a1737a'], [5.893, '#8a757c'], [5.90, '#85767c'],
  ]))
  const mauveCenters = [7.243, 7.396, 7.548, 7.701, 7.854, 8.007, 8.159, 8.312, 8.465, 8.617, 8.770, 8.923, 9.075]
  mauveCenters.forEach((cx) => {
    oval(cx - 0.004, 5.655, 0.050, 0.023, -0.45, 'rgba(168,130,152,0.9)')
    oval(cx + 0.003, 5.650, 0.031, 0.012, -0.45, 'rgba(184,140,164,0.95)')
  })
  for (let k = 0; k < 11; k += 1) {
    const cx = 7.265 + 0.182 * k
    oval(cx - 0.014, 5.746, 0.044, 0.015, -0.42, 'rgba(160,142,112,0.85)')
    oval(cx - 0.002, 5.718, 0.047, 0.022, -0.45, 'rgba(122,178,118,0.92)')
    oval(cx + 0.002, 5.716, 0.035, 0.017, -0.45, 'rgba(102,196,122,0.95)')
    oval(cx + 0.008, 5.713, 0.022, 0.011, -0.45, 'rgba(94,206,126,0.95)')
  }
  // grey-mauve left rim of the rose column (blend from the teal gap)
  R(7.135, 5.54, 0.042, 0.365, VG(5.54, 5.905, [
    [5.54, '#d24c4f'], [5.57, '#9a4f57'], [5.60, '#925566'], [5.64, '#966a7a'], [5.66, '#906872'], [5.68, '#8b7f74'],
    [5.70, '#859378'], [5.72, '#818f78'], [5.74, '#867c76'], [5.76, '#897174'], [5.78, '#947075'], [5.82, '#8f7175'], [5.86, '#947175'], [5.88, '#9f757b'], [5.905, '#a5828c'],
  ]))
  // darker rose band behind the column top (V5.842-5.90)
  R(7.177, 5.842, 0.245, 0.06, VG(5.842, 5.902, [
    [5.842, 'rgba(203,94,101,0)'], [5.858, 'rgba(203,94,101,0.92)'], [5.88, '#ca6068'], [5.892, '#c46772'], [5.902, '#bf7782'],
  ]))
  // halo bridge + grey band over the right pane (raw V5.855-5.90)
  R(7.425, 5.855, 0.445, 0.047, VG(5.855, 5.902, [
    [5.855, 'rgba(126,160,133,0)'], [5.866, 'rgba(124,158,132,0.72)'], [5.878, '#5db690'], [5.885, '#49c394'], [5.90, '#3bcd99'], [5.902, '#3bcd99'],
  ]))
  R(7.868, 5.855, 1.252, 0.047, VG(5.855, 5.902, [
    [5.855, 'rgba(160,112,120,0)'], [5.87, 'rgba(156,110,118,0.55)'], [5.878, 'rgba(128,104,112,0.86)'], [5.884, 'rgba(94,104,110,0.95)'],
    [5.89, 'rgba(84,112,118,0.98)'], [5.896, 'rgba(86,120,126,1)'], [5.902, 'rgb(92,126,134)'],
  ]))

  // ---- right blue strip beyond the pane corner (slanted boundary, raw V5.54-5.92) ----
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(9.215, 5.54)
  ctx.lineTo(9.50, 5.54)
  ctx.lineTo(9.50, 5.925)
  ctx.lineTo(9.075, 5.925)
  ctx.lineTo(9.09, 5.895)
  ctx.lineTo(9.10, 5.86)
  ctx.lineTo(9.125, 5.80)
  ctx.lineTo(9.14, 5.74)
  ctx.lineTo(9.16, 5.68)
  ctx.lineTo(9.18, 5.64)
  ctx.lineTo(9.20, 5.60)
  ctx.closePath()
  ctx.clip()
  R(9.06, 5.54, 0.44, 0.39, VG(5.54, 5.925, [
    [5.54, '#4370cd'], [5.60, '#4471ce'], [5.63, '#4776d2'], [5.66, '#4a82d8'], [5.69, '#4d8cdc'], [5.72, '#4e93e2'],
    [5.75, '#4d93ee'], [5.78, '#4b90f1'], [5.84, '#4b8ff2'], [5.88, '#4a8fe9'], [5.90, '#428ee0'], [5.925, '#3e8ee6'],
  ]))
  // light-blue rim reflections on the slanted top of the strip
  oval(9.277, 5.648, 0.042, 0.018, -0.45, 'rgba(112,176,238,0.75)')
  oval(9.425, 5.648, 0.040, 0.017, -0.45, 'rgba(106,168,236,0.7)')
  oval(9.30, 5.675, 0.035, 0.014, -0.45, 'rgba(96,156,228,0.6)')
  const stripTick = (cx: number, cy: number, rx: number, c: string) => {
    oval(cx, cy, rx + 0.008, 0.019, -0.45, 'rgba(74,168,196,0.5)')
    oval(cx, cy, rx, 0.012, -0.45, c)
  }
  stripTick(9.277, 5.712, 0.028, '#49b9ab')
  stripTick(9.385, 5.752, 0.026, '#4ac2a0')
  stripTick(9.375, 5.800, 0.028, '#4ac5a3')
  stripTick(9.268, 5.843, 0.028, '#4dc89a')
  stripTick(9.215, 5.888, 0.026, '#4ac39e')
  ctx.restore()
  // mauve/teal seam blending rose into the blue strip
  oval(9.186, 5.625, 0.030, 0.024, 0.15, 'rgba(120,112,176,0.55)')
  oval(9.112, 5.760, 0.022, 0.030, -0.3, 'rgba(120,164,140,0.5)')
  oval(9.085, 5.845, 0.020, 0.026, -0.3, 'rgba(112,144,192,0.5)')

  ctx.restore()

  /* ---- Glass interior ---- */
  ctx.save()
  ctx.beginPath()
  ctx.rect(5.825, 5.875, 3.245, 1.78)
  ctx.clip()
  R(5.825, 5.875, 3.245, 1.78, '#27c676')
  // raw-ref top rows: pane rims, rose column top, halo transition
  ctx.save()
  ctx.translate(0, -0.02)
  // left pane rim (pale blue-grey fading into green field)
  R(5.825, 5.885, 1.312, 0.13, VG(5.885, 6.015, [
    [5.885, '#497a80'], [5.895, '#54818b'], [5.905, '#6b8b9a'], [5.915, '#7a93a5'], [5.925, '#7e9caa'], [5.935, '#7ea6ac'],
    [5.945, '#70afa6'], [5.955, '#5bb79c'], [5.965, '#43c18e'], [5.975, '#31c785'], [5.985, '#26cc7c'], [5.995, '#21ce78'], [6.005, '#23ca77'], [6.015, '#27c676'],
  ]))
  // right pane rim (grey-mauve top fading to the same pale rim)
  R(7.868, 5.885, 1.202, 0.13, VG(5.885, 6.015, [
    [5.885, '#5a7276'], [5.895, '#4e767f'], [5.905, '#678394'], [5.915, '#7a8fa5'], [5.925, '#879cae'], [5.935, '#82a6af'],
    [5.945, '#70afa8'], [5.955, '#5bb89b'], [5.965, '#45c090'], [5.975, '#31c884'], [5.985, '#25ca7b'], [5.995, '#22cc78'], [6.005, '#23c977'], [6.015, '#27c676'],
  ]))
  // halo top (U7.425-7.868): green dome fading to teal and wall grey
  R(7.425, 5.885, 0.443, 0.095, VG(5.885, 5.98, [
    [5.885, '#47c593'], [5.90, '#3bcd98'], [5.91, '#43c699'], [5.92, '#58b09a'], [5.93, '#6d9085'], [5.94, '#6f8b80'],
    [5.95, '#748277'], [5.96, '#777d70'], [5.97, '#7a7567'], [5.98, '#7a7567'],
  ]))
  // left green column of the halo stays bright further down (U7.44-7.49)
  R(7.443, 5.885, 0.045, 0.095, VG(5.885, 5.98, [
    [5.885, '#47c493'], [5.90, '#3ace99'], [5.92, '#3fc99a'], [5.94, '#42c99a'], [5.96, '#45c697'], [5.98, '#43c893'],
  ]))
  // blending shoulder into the wall top (U7.48-7.54)
  R(7.48, 5.92, 0.06, 0.06, HG(7.48, 7.54, [
    [7.48, 'rgba(60,196,152,0)'], [7.50, 'rgba(86,176,148,0.55)'], [7.52, 'rgba(116,146,124,0.6)'], [7.54, 'rgba(118,120,105,0)'],
  ]))
  // right green columns of the halo (U7.73-7.868) brighten toward the field
  R(7.73, 5.885, 0.06, 0.095, VG(5.885, 5.98, [
    [5.885, 'rgba(64,198,148,0)'], [5.90, 'rgba(58,204,152,0.3)'], [5.92, 'rgba(62,202,154,0.55)'], [5.94, 'rgba(70,200,150,0.82)'],
    [5.96, '#46bf93'], [5.98, '#36c990'],
  ]))
  R(7.79, 5.885, 0.08, 0.095, VG(5.885, 5.98, [
    [5.885, '#46c595'], [5.90, '#3bcd98'], [5.92, '#3dca9b'], [5.94, '#3ecb98'], [5.96, '#38cd96'], [5.98, '#33d192'],
  ]))
  // soft edge where the right columns meet the pale rim (U7.835-7.87)
  R(7.835, 5.885, 0.035, 0.095, HG(7.835, 7.87, [
    [7.835, 'rgba(84,160,160,0)'], [7.85, 'rgba(96,150,152,0.45)'], [7.87, 'rgba(108,134,140,0.85)'],
  ]))
  // green halo bleeding over the left end of the right rim (U7.79-7.90)
  R(7.79, 5.885, 0.10, 0.05, HG(7.79, 7.89, [
    [7.79, 'rgba(48,206,140,0.95)'], [7.83, 'rgba(62,186,148,0.8)'], [7.86, 'rgba(86,158,158,0.62)'], [7.89, 'rgba(120,150,165,0)'],
  ]))
  R(7.79, 5.935, 0.115, 0.085, HG(7.79, 7.905, [
    [7.79, 'rgba(44,204,136,0.95)'], [7.83, 'rgba(58,182,146,0.75)'], [7.86, 'rgba(80,160,158,0.5)'], [7.905, 'rgba(120,150,165,0)'],
  ]))
  // rose column top: grey -> muted mauve -> rose
  R(7.135, 5.885, 0.305, 0.13, VG(5.885, 6.015, [
    [5.885, '#c4636a'], [5.892, '#c36a73'], [5.90, '#bd7580'], [5.91, '#b4818f'], [5.92, '#ab8a9b'], [5.93, '#a790a1'], [5.94, '#a890a0'],
    [5.95, '#af8a98'], [5.96, '#b9808b'], [5.97, '#c4757d'], [5.98, '#cd6b72'], [5.99, '#d56469'], [6.00, '#d96064'], [6.015, '#d96064'],
  ]))
  // left strip of the rose column (blends into the halo)
  R(7.135, 5.885, 0.045, 0.125, VG(5.885, 6.01, [
    [5.885, '#9f848c'], [5.90, '#a1818b'], [5.92, '#98939f'], [5.94, '#8aa2a9'], [5.96, '#80a497'], [5.98, '#86987e'], [6.00, '#8d9178'], [6.01, '#8f9178'],
  ]))
  // right end of rose column blending into halo (U7.398-7.443)
  R(7.398, 5.885, 0.045, 0.125, VG(5.885, 6.01, [
    [5.885, '#b16f78'], [5.90, '#9d8c92'], [5.92, '#7da79f'], [5.94, '#6dae9e'], [5.96, '#58bd95'], [5.98, '#41c78f'], [6.00, '#3bc995'], [6.01, '#3bcb96'],
  ]))
  ctx.restore()
  R(6.16, 5.99, 0.79, 1.54, '#27c677')
  R(7.76, 5.99, 1.31, 1.54, '#27c676')
  // Subtle panel grid seams (0.18 pitch).
  ctx.strokeStyle = 'rgba(12,118,82,0.20)'
  ctx.lineWidth = 0.017
  for (let i = 0; i < 17; i += 1) {
    const x = 6.16 + i * 0.18
    ctx.beginPath()
    ctx.moveTo(x, 5.955)
    ctx.lineTo(x, 7.62)
    ctx.stroke()
  }
  for (let i = 0; i < 10; i += 1) {
    const y = 6.47 + i * 0.18
    ctx.beginPath()
    ctx.moveTo(5.85, y)
    ctx.lineTo(9.05, y)
    ctx.stroke()
  }

  // Rose column (U7.10-7.44; mauve shoulder + green/olive rim at top, muted band V6.2-6.3, mauve spot ~V7.0, right rim strip, weave crossing bottom)
  R(7.12, 5.915, 0.298, 1.71, '#dd5d63')
  // top: grey-mauve shoulder -> rose
  R(7.12, 5.915, 0.288, 0.225, VG(5.915, 6.14, [
    [5.915, '#a890a0'], [5.928, '#a592a3'], [5.938, '#b08393'], [5.948, '#c3747e'], [5.958, '#cd6b72'], [5.968, '#d5676c'],
    [5.98, '#d96064'], [6.00, '#dd5e63'], [6.03, '#e05b62'], [6.08, '#e05961'], [6.12, '#e05962'], [6.14, 'rgba(224,89,98,0)'],
  ]))
  // left rim: green sliver -> olive -> warm grey blending into the rose (V5.945-6.19)
  R(7.095, 5.945, 0.10, 0.245, HG(7.095, 7.195, [
    [7.095, '#22c579'], [7.108, '#2ec477'], [7.125, '#44b978'], [7.142, '#859577'], [7.16, '#bd7572'], [7.18, '#d3656a'], [7.195, 'rgba(212,98,104,0)'],
  ]))
  R(7.095, 5.93, 0.10, 0.048, VG(5.93, 5.978, [
    [5.93, 'rgba(150,152,163,0)'], [5.938, 'rgba(152,150,160,0.92)'], [5.956, 'rgba(150,150,158,0.72)'], [5.978, 'rgba(140,160,140,0)'],
  ]))
  // muted mid band (sampled V6.20-6.32): rose dims across the column
  R(7.12, 6.185, 0.288, 0.155, VG(6.185, 6.34, [
    [6.185, 'rgba(196,106,112,0)'], [6.20, 'rgba(198,105,111,0.94)'], [6.22, '#c56c72'], [6.25, '#c46a70'], [6.28, '#c76c72'],
    [6.30, 'rgba(210,100,106,0.6)'], [6.325, 'rgba(221,94,99,0.15)'], [6.34, 'rgba(221,94,99,0)'],
  ]))
  // grey-olive left edge shifting into the rose (U7.085-7.15, V6.21-6.34)
  R(7.085, 6.21, 0.068, 0.128, HG(7.085, 7.153, [
    [7.085, '#27c676'], [7.10, '#7d9877'], [7.12, '#b37a76'], [7.138, '#c97173'], [7.153, 'rgba(203,105,110,0)'],
  ]))
  // muted thin band + mauve spot on the lower column
  R(7.12, 6.935, 0.288, 0.05, VG(6.935, 6.985, [
    [6.935, 'rgba(196,108,105,0)'], [6.95, 'rgba(196,108,105,0.85)'], [6.972, 'rgba(201,104,102,0.8)'], [6.985, 'rgba(203,104,100,0)'],
  ]))
  // left edge blend of rose into the green field (sampled V6.43-6.62): olive -> warm grey -> rose
  R(7.03, 6.405, 0.14, 0.20, HG(7.03, 7.17, [
    [7.03, 'rgba(84,152,116,0)'], [7.052, 'rgba(94,154,110,0.50)'], [7.072, 'rgba(120,148,112,0.58)'],
    [7.092, 'rgba(162,138,108,0.78)'], [7.108, 'rgba(182,136,104,0.80)'], [7.124, 'rgba(204,108,110,0.46)'],
    [7.142, 'rgba(208,102,106,0.22)'], [7.17, 'rgba(210,98,102,0)'],
  ]))
  // lower left edge: green -> grey-mauve -> rose strip from below the gold tail to the weave band (sampled V6.675-7.00)
  R(7.04, 6.655, 0.11, 0.33, HG(7.04, 7.15, [
    [7.04, 'rgba(90,150,112,0)'], [7.06, 'rgba(92,152,110,0.42)'], [7.078, 'rgba(118,142,120,0.66)'],
    [7.096, 'rgba(170,130,124,0.84)'], [7.112, 'rgba(198,108,113,0.58)'], [7.130, 'rgba(210,100,104,0.22)'], [7.15, 'rgba(212,96,102,0)'],
  ]))
  spot(7.235, 7.060, 0.052, 0.085, 0, '#9c8ba6', 'rgba(156,139,166,0)')
  // bottom crossing (code V7.39-7.625 -> sampled 7.41-7.645): weave rows over the rose, grey-mauve band, muted rose, bright red block
  R(7.12, 7.385, 0.288, 0.04, VG(7.385, 7.425, [
    [7.385, 'rgba(200,108,103,0)'], [7.398, 'rgba(196,112,103,0.72)'], [7.412, 'rgba(196,114,104,0.55)'], [7.425, 'rgba(200,108,102,0)'],
  ]))
  R(7.10, 7.405, 0.308, 0.022, HG(7.10, 7.408, [
    [7.10, '#b07f73'], [7.12, '#c66f6d'], [7.14, '#b47e6d'], [7.16, '#a0916f'], [7.20, '#9e936f'], [7.24, '#b1836b'], [7.26, '#cd6a66'],
    [7.28, '#da5f63'], [7.30, '#d86264'], [7.32, '#c07a6b'], [7.36, '#a88c71'], [7.39, '#a48e73'], [7.406, '#969680'],
  ]))
  R(7.10, 7.428, 0.308, 0.022, HG(7.10, 7.408, [
    [7.10, '#a7857b'], [7.12, '#a78b75'], [7.14, '#8aa575'], [7.16, '#6ebe79'], [7.18, '#73bb7b'], [7.20, '#74b97b'], [7.22, '#87aa7b'],
    [7.24, '#af8673'], [7.26, '#d06868'], [7.28, '#da6264'], [7.30, '#cf6c68'], [7.32, '#a58c72'], [7.34, '#6dc17d'], [7.36, '#6ebf7d'], [7.38, '#77b67d'], [7.406, '#70ba80'],
  ]))
  R(7.10, 7.449, 0.308, 0.024, HG(7.10, 7.408, [
    [7.10, '#97937b'], [7.12, '#949c74'], [7.14, '#7daf77'], [7.16, '#6fbe83'], [7.18, '#66ca8b'], [7.20, '#79bb8a'], [7.22, '#93a48b'],
    [7.24, '#be7b7a'], [7.26, '#ca6a65'], [7.28, '#be7463'], [7.30, '#a29270'], [7.32, '#79bb8a'], [7.34, '#6acb94'], [7.36, '#5dd28d'], [7.38, '#6bc48d'], [7.406, '#8a9d82'],
  ]))
  R(7.10, 7.472, 0.308, 0.024, HG(7.10, 7.408, [
    [7.10, '#a9856e'], [7.12, '#b68269'], [7.14, '#a19479'], [7.16, '#96a7a0'], [7.18, '#97a590'], [7.20, '#96a696'], [7.22, '#b78888'],
    [7.24, '#cf6b67'], [7.26, '#d06559'], [7.28, '#cb6d66'], [7.30, '#b5846c'], [7.32, '#8bbb86'], [7.34, '#7ac48e'], [7.36, '#70c98f'], [7.38, '#72c68c'], [7.406, '#8fa887'],
  ]))
  R(7.10, 7.494, 0.308, 0.024, HG(7.10, 7.408, [
    [7.10, '#a78363'], [7.12, '#d26b5e'], [7.14, '#d2706e'], [7.16, '#cb797e'], [7.18, '#d17375'], [7.20, '#ce7474'], [7.22, '#de6666'],
    [7.24, '#e9564e'], [7.26, '#e15a51'], [7.28, '#dc635b'], [7.30, '#d2716b'], [7.32, '#cd7b7b'], [7.34, '#cc7d80'], [7.36, '#e2646a'], [7.38, '#e85e61'], [7.406, '#ea5c5d'],
  ]))
  // bright red block (sampled V7.54-7.62)
  R(7.10, 7.515, 0.308, 0.115, '#f44f4a')
  R(7.10, 7.515, 0.308, 0.03, HG(7.10, 7.408, [
    [7.10, 'rgba(244,79,74,0)'], [7.115, '#e15f5a'], [7.135, '#ea5854'], [7.16, '#f2524e'], [7.19, '#f4504b'], [7.22, '#f2514d'], [7.26, '#ef534e'],
    [7.30, '#ec5a58'], [7.34, '#f0585b'], [7.38, '#f25154'], [7.406, '#e35c59'],
  ]))
  R(7.10, 7.595, 0.308, 0.032, VG(7.595, 7.627, [
    [7.595, 'rgba(225,96,96,0)'], [7.612, 'rgba(228,92,92,0.75)'], [7.627, 'rgba(225,96,96,0.96)'],
  ]))
  // right rim strip (U7.412-7.436): row-varying rim blending rose into the halo
  R(7.418, 5.92, 0.026, 1.70, VG(5.92, 7.62, [
    [5.92, '#84a29c'], [5.96, '#8c9a8a'], [6.00, '#988e7b'], [6.04, '#998d7a'], [6.08, '#9e8877'], [6.12, '#9a8a7b'],
    [6.14, '#809ba0'], [6.16, '#70b6d6'],
    [6.18, '#6fc3e6'], [6.22, '#138ecd'], [6.26, '#168dcb'], [6.30, '#95cce7'], [6.34, '#69b7de'], [6.38, '#4ab2e4'], [6.42, '#78a8ba'],
    [6.46, '#8d938e'], [6.50, '#978e7e'], [6.54, '#998d7d'], [6.58, '#988d7f'],
    [6.62, '#ac8cb5'], [6.66, '#b98bf4'], [6.70, '#85b8ee'], [6.74, '#4dacdf'], [6.78, '#1a93d1'], [6.82, '#1c94d2'],
    [6.835, '#5ab4e8'], [6.86, '#84bffa'], [6.895, '#9aa4fa'], [6.915, '#a694f4'], [6.94, '#ac8ed8'], [6.962, '#a78dac'],
    [6.985, '#989089'], [7.00, '#93917d'], [7.04, '#94907d'], [7.07, '#9a8c7c'], [7.115, '#a0877a'], [7.14, '#8c9391'],
    [7.175, '#7d9da7'], [7.21, '#84a3bb'], [7.255, '#84a6c0'], [7.30, '#78abbf'], [7.36, '#8499a7'], [7.40, '#958d89'],
    [7.42, '#6db384'], [7.46, '#8c9981'], [7.465, '#c47764'], [7.49, '#d17460'], [7.52, '#d07260'], [7.56, '#cb7461'], [7.59, '#c77666'], [7.62, '#b68076'],
  ]))

  // Halo + wall column + brown cap block
  R(7.44, 5.935, 0.41, 0.52, '#41c999')
  R(7.44, 5.935, 0.41, 0.03, '#47c594')
  // left green column: stronger green down to 6.10, then cyan-blue fade into the field
  R(7.44, 5.965, 0.055, 0.30, VG(5.965, 6.18, [
    [5.965, '#48c39a'], [5.98, '#46c396'], [6.00, '#49c191'], [6.06, '#46c492'], [6.10, '#46c494'],
    [6.115, 'rgba(66,192,164,0.88)'], [6.13, 'rgba(79,196,194,0.88)'], [6.145, 'rgba(92,194,218,0.86)'],
    [6.16, 'rgba(92,190,230,0.85)'], [6.175, 'rgba(70,170,225,0.55)'], [6.19, 'rgba(60,160,220,0)'],
  ]))
  R(7.70, 5.96, 0.06, 0.49, '#31b99a')
  R(7.76, 5.96, 0.09, 0.10, '#32cf91')
  R(7.76, 6.06, 0.07, 0.39, '#33cb9b')
  R(7.83, 5.935, 0.03, 0.14, '#33cc92')
  R(7.495, 5.96, 0.215, 0.49, HG(7.495, 7.71, [
    [7.495, '#7c8577'], [7.52, '#7e8575'], [7.56, '#7d7d6e'], [7.60, '#797364'], [7.64, '#7d7a6b'], [7.67, '#807f71'], [7.695, '#7c8277'], [7.71, '#778a7d'],
  ]))
  R(7.495, 5.985, 0.215, 0.035, '#767769')
  R(7.50, 6.03, 0.20, 0.035, '#7a7567')
  R(7.50, 6.085, 0.20, 0.035, '#7b7b6d')
  R(7.50, 6.14, 0.20, 0.05, '#7c7869')
  R(7.50, 6.21, 0.20, 0.05, '#757e74')
  R(7.50, 6.28, 0.20, 0.05, '#7b7869')
  R(7.50, 6.35, 0.20, 0.06, '#747d75')
  R(7.50, 6.42, 0.20, 0.03, '#5c9c8e')
  // cyan fade sweeping along the bottom of the halo (diagonal wash)
  R(7.682, 5.98, 0.052, 0.10, VG(5.98, 6.08, [
    [5.98, 'rgba(122,151,138,0)'], [5.99, 'rgba(122,151,138,0.75)'], [6.00, '#7a978a'], [6.02, '#629c97'],
    [6.04, '#69a199'], [6.06, '#65a29d'], [6.08, '#66a19a'],
  ]))
  R(7.682, 6.08, 0.072, 0.15, VG(6.08, 6.23, [
    [6.08, '#65a39e'], [6.10, '#5ea8b0'], [6.12, '#5cb0c2'], [6.14, '#62beda'], [6.16, '#5cbde8'], [6.18, '#48b2e2'],
    [6.20, 'rgba(58,160,225,0.75)'], [6.22, 'rgba(55,155,225,0.25)'], [6.23, 'rgba(55,155,225,0)'],
  ]))
  R(7.76, 6.08, 0.07, 0.16, VG(6.08, 6.24, [
    [6.08, 'rgba(50,203,154,0)'], [6.10, 'rgba(50,201,157,0.7)'], [6.12, '#38cb9f'], [6.14, '#36c9aa'],
    [6.16, '#40c8ba'], [6.18, '#4fcbc8'], [6.20, '#5ccdda'], [6.22, '#5acfdc'], [6.24, 'rgba(70,180,225,0.75)'],
  ]))
  ctx.strokeStyle = 'rgba(96,82,62,0.45)'
  ctx.lineWidth = 0.028
  ctx.beginPath()
  ctx.moveTo(7.50, 6.235)
  ctx.lineTo(7.70, 6.135)
  ctx.moveTo(7.50, 6.30)
  ctx.lineTo(7.70, 6.20)
  ctx.stroke()
  // Wall column ends around V6.60; below it lies a green wedge + cyan/blue weave bed
  R(7.44, 6.45, 0.08, 0.14, HG(7.44, 7.52, [
    [7.44, '#58ba94'], [7.458, '#44c69f'], [7.48, '#48bc9c'], [7.502, '#4ab590'], [7.52, 'rgba(92,166,150,0)'],
  ]))
  R(7.50, 6.45, 0.215, 0.155, HG(7.50, 7.715, [
    [7.50, '#6a938f'], [7.53, '#6c8b93'], [7.56, '#6d858a'], [7.60, '#73827f'], [7.64, '#788079'], [7.675, '#7c8880'], [7.70, '#7d9488'], [7.715, 'rgba(120,150,135,0)'],
  ]))
  R(7.50, 6.43, 0.205, 0.08, VG(6.43, 6.51, [
    [6.43, 'rgba(100,170,205,0.25)'], [6.452, 'rgba(102,176,216,0.92)'], [6.468, 'rgba(100,156,180,0.78)'], [6.486, 'rgba(98,146,160,0.55)'], [6.51, 'rgba(100,140,150,0)'],
  ]))
  // grey-teal fade over the right end of that blue wash (keeps the wall's warm concrete tone)
  R(7.615, 6.43, 0.10, 0.08, HG(7.615, 7.715, [
    [7.615, 'rgba(108,146,142,0)'], [7.648, 'rgba(108,148,146,0.42)'], [7.682, 'rgba(112,146,140,0.58)'], [7.715, 'rgba(116,148,142,0.46)'],
  ]))
  R(7.69, 6.46, 0.125, 0.14, HG(7.69, 7.815, [
    [7.69, 'rgba(122,150,140,0.5)'], [7.706, '#57b4a8'], [7.726, '#42b99f'], [7.746, '#38c392'], [7.766, '#32cb99'], [7.79, '#33ceac'], [7.815, '#31c99c'],
  ]))
  R(7.434, 6.59, 0.081, 1.09, VG(6.59, 7.68, [
    [6.59, '#46c792'], [6.84, '#46c792'], [6.86, '#58c0ee'], [6.885, '#48c1ee'], [6.91, '#3fbde0'], [6.935, '#42c6c0'],
    [6.955, '#3ecba6'], [6.975, '#39cc97'], [7.00, '#3bca8b'], [7.10, '#45c592'], [7.45, '#3fd095'], [7.68, '#3ccf97'],
  ]))
  R(7.515, 6.59, 0.265, 1.09, VG(6.59, 7.68, [
    [6.59, '#3aa9b6'], [6.75, '#39a6c2'], [6.92, '#3ba3cc'], [7.12, '#3aa3cb'], [7.32, '#36a3c8'], [7.52, '#35a2c5'], [7.68, '#39a7bc'],
  ]))

  // Bottom strip (code V7.40-7.625 -> sampled 7.42-7.645): bright green weave band, mint dashes, dark green block, blue block
  const weaveLift: Stops = [
    [7.40, 'rgba(52,208,124,0)'], [7.43, 'rgba(52,208,124,0.72)'], [7.46, 'rgba(54,212,128,0.88)'],
    [7.49, 'rgba(56,214,132,0.92)'], [7.51, 'rgba(48,205,124,0.55)'], [7.515, 'rgba(48,205,124,0)'],
  ]
  R(5.825, 7.40, 1.275, 0.115, VG(7.40, 7.515, weaveLift))
  R(8.43, 7.40, 0.635, 0.115, VG(7.40, 7.515, weaveLift))
  // dark saturated green block (sampled ~7.535-7.635)
  R(5.825, 7.515, 1.275, 0.10, '#24c962')
  R(8.46, 7.515, 0.61, 0.10, '#24c962')
  // mint woven dashes across the band (centres ~5.80+0.16k, sampled V7.45 and 7.49)
  for (let k = 0; k < 21; k += 1) {
    const uc = 5.80 + k * 0.16
    if (uc > 9.03) break
    if (uc < 7.08 || uc > 7.45) oval(uc, 7.43, 0.040, 0.011, 0, 'rgba(90,230,145,0.42)')
    const ub = uc + 0.08
    if (ub < 7.08 || ub > 7.45) oval(ub, 7.47, 0.048, 0.014, 0, 'rgba(170,250,205,0.30)')
  }
  // green gap strip between halo/wall and PBox (code V7.32-7.645 -> sampled 7.34-7.665)
  R(7.762, 7.32, 0.08, 0.325, HG(7.762, 7.842, [
    [7.762, '#35b7bc'], [7.78, '#34c8b0'], [7.796, '#35cf9f'], [7.812, '#37cba2'], [7.828, '#37cca5'], [7.842, '#3ab6c4'],
  ]))
  // gap between rose column and blue block (sampled V7.535-7.64)
  R(7.435, 7.515, 0.41, 0.085, HG(7.435, 7.845, [
    [7.435, '#40d095'], [7.47, '#3fd095'], [7.49, '#44b9a0'], [7.52, '#3ca9b8'], [7.55, '#379fca'], [7.68, '#369fca'],
    [7.70, '#3d9dbe'], [7.74, '#33afc0'], [7.77, '#32b9b0'], [7.80, '#38caa5'], [7.83, '#38cba2'], [7.845, '#35c2b0'],
  ]))
  // teal/cyan wave band across the PBox foot (code V7.428-7.518 -> sampled 7.448-7.538)
  R(7.83, 7.428, 0.645, 0.09, HG(7.83, 8.475, [
    [7.83, '#3ec8a4'], [7.85, '#3cc6a8'], [7.87, '#46cbaa'], [7.888, '#48c8a8'], [7.908, '#48c4b0'], [7.928, '#4ebad0'],
    [7.948, '#52b5dc'], [7.968, '#59b3e8'], [7.988, '#66b4fa'], [8.005, '#60adfc'], [8.025, '#5aabf8'],
    [8.045, '#55c3c2'], [8.065, '#50cda6'], [8.085, '#4fcea2'], [8.105, '#50cfa3'], [8.125, '#53c9b5'], [8.145, '#60b6e6'],
    [8.165, '#63b1f6'], [8.185, '#61aaf8'], [8.205, '#58a7ec'], [8.225, '#4fb6c2'], [8.245, '#4cc5a7'], [8.265, '#4ccb9b'],
    [8.285, '#4dcc9c'], [8.305, '#4bbda4'], [8.325, '#4696c6'], [8.345, '#3f86cd'], [8.365, '#3a7fce'], [8.385, '#3a8bc4'],
    [8.405, '#40a6b3'], [8.425, '#49c09f'], [8.445, '#51cba8'], [8.46, '#52cfa5'], [8.47, '#4bd095'], [8.475, '#3fc289'],
  ]))
  R(7.83, 7.428, 0.40, 0.014, HG(7.83, 8.23, [
    [7.83, 'rgba(76,150,250,0.06)'], [7.90, 'rgba(76,150,250,0.05)'], [7.96, 'rgba(76,150,250,0.02)'], [8.00, 'rgba(76,150,250,0)'],
  ]))
  R(7.83, 7.494, 0.612, 0.024, HG(7.83, 8.442, [
    [7.83, 'rgba(74,150,252,0)'], [7.852, 'rgba(74,150,252,0.36)'], [7.868, 'rgba(74,150,252,0.72)'], [7.90, 'rgba(74,150,252,0.86)'],
    [7.93, 'rgba(74,150,252,0.70)'], [7.96, 'rgba(80,158,252,0.34)'], [7.99, 'rgba(84,164,252,0.10)'], [8.01, 'rgba(84,164,252,0)'],
  ]))
  // lower half of the wave band turns back to blue/cyan between the green streak and the blue slab
  R(7.985, 7.470, 0.465, 0.054, HG(7.985, 8.45, [
    [7.985, 'rgba(100,170,252,0)'], [8.00, 'rgba(100,170,252,0.30)'], [8.025, 'rgba(96,172,244,0.72)'], [8.05, 'rgba(98,180,225,0.80)'],
    [8.08, 'rgba(90,184,223,0.80)'], [8.11, 'rgba(97,187,232,0.78)'], [8.14, 'rgba(108,185,250,0.76)'], [8.17, 'rgba(100,168,252,0.70)'],
    [8.20, 'rgba(79,169,216,0.72)'], [8.23, 'rgba(80,152,224,0.50)'], [8.28, 'rgba(86,150,230,0.52)'],
    [8.32, 'rgba(55,110,220,0.30)'], [8.38, 'rgba(45,105,215,0.25)'], [8.41, 'rgba(52,120,212,0.34)'],
    [8.44, 'rgba(72,138,226,0.46)'], [8.45, 'rgba(72,138,226,0.46)'],
  ]))
  // second green/teal lobe of the wave band (sampled U8.04-8.16, V7.43-7.50)
  spot(7.920, 7.440, 0.050, 0.044, 0, '#4bd49a', 'rgba(75,212,154,0)')
  spot(8.097, 7.436, 0.074, 0.050, 0, '#4fd49a', 'rgba(79,212,154,0)')
  spot(8.102, 7.426, 0.048, 0.026, 0, '#46cdaa', 'rgba(70,205,170,0)')
  spot(8.118, 7.426, 0.034, 0.024, 0, '#4bc7b8', 'rgba(75,199,184,0)')
  spot(8.136, 7.434, 0.036, 0.036, 0, '#4ec4d0', 'rgba(78,196,208,0)')
  // blue transition strip closing the gap above the PBox lower band (sampled V7.51-7.54)
  R(7.842, 7.494, 0.378, 0.024, HG(7.842, 8.22, [
    [7.842, '#4194f0'], [7.86, '#4096f8'], [7.88, '#4294fa'], [7.92, '#4c98fd'], [7.96, '#5faaff'],
    [8.00, '#5ba6fd'], [8.04, '#5fa6fb'], [8.08, '#5ba8fb'], [8.12, '#5babfb'], [8.16, '#57a1fd'], [8.20, '#539eea'], [8.22, '#5098e6'],
  ]))
  R(8.20, 7.494, 0.275, 0.024, HG(8.20, 8.475, [
    [8.20, '#509eea'], [8.22, '#52a3de'], [8.24, '#57aad6'], [8.28, '#58a4dc'], [8.32, '#4285d6'], [8.36, '#3378cc'],
    [8.40, '#4697c8'], [8.43, '#4faac6'], [8.45, '#4eb4b7'], [8.46, '#45b9a8'], [8.47, '#3ec08d'], [8.475, '#39c288'],
  ]))
  // blue PBox lower band (sampled V7.535-7.645), brighter at left-centre, darker at the right
  R(7.842, 7.518, 0.378, 0.108, HG(7.842, 8.22, [
    [7.842, '#4194ec'], [7.86, '#3f94ef'], [7.88, '#4294f1'], [7.90, '#4996f8'], [7.92, '#4d97fb'], [7.95, '#509afd'],
    [7.97, '#519afe'], [8.00, '#5399fe'], [8.02, '#5499fe'], [8.04, '#559afd'], [8.06, '#569cfd'], [8.09, '#5497fc'],
    [8.12, '#5198fe'], [8.15, '#4e94fd'], [8.17, '#4e95fe'], [8.20, '#5193e4'], [8.22, '#5090e2'],
  ]))
  R(8.20, 7.518, 0.235, 0.108, HG(8.20, 8.435, [
    [8.20, '#5193e6'], [8.23, '#4a8cdc'], [8.26, '#3f7bd0'], [8.28, '#3876cb'], [8.30, '#3373c6'], [8.33, '#2f73c2'],
    [8.37, '#3074c3'], [8.40, '#3981c6'], [8.42, '#408ac9'], [8.435, '#4891cf'],
  ]))
  R(8.43, 7.518, 0.045, 0.108, HG(8.43, 8.475, [
    [8.43, '#4390cc'], [8.44, '#4196b9'], [8.45, '#399f9d'], [8.46, '#31aa82'], [8.47, '#2bb373'], [8.475, '#2bba70'],
  ]))
  // lower rows of the blue PBox band dim toward the weave crossing (sampled V7.57-7.64)
  R(7.86, 7.555, 0.36, 0.078, VG(7.555, 7.633, [
    [7.555, 'rgba(30,110,200,0)'], [7.59, 'rgba(30,110,200,0.12)'], [7.633, 'rgba(30,110,200,0.30)'],
  ]))
  // teal-blue blend along the left PBox edge (U7.84-7.865)
  R(7.842, 7.515, 0.022, 0.11, HG(7.842, 7.864, [[7.842, 'rgba(60,186,176,0.75)'], [7.856, 'rgba(62,176,200,0.5)'], [7.864, 'rgba(62,170,220,0)']]))

  // Left pillar (pale tilted slab)
  const pillL = (): void => {
    ctx.beginPath()
    ctx.moveTo(5.82, 6.675)
    ctx.lineTo(6.16, 6.675)
    ctx.lineTo(6.16, 7.00)
    ctx.lineTo(5.82, 7.285)
    ctx.closePath()
  }
  ctx.save()
  pillL()
  ctx.clip()
  ctx.fillStyle = '#a4beca'
  ctx.fillRect(5.82, 6.67, 0.35, 0.63)
  P([[5.82, 6.675], [6.16, 6.675], [6.16, 6.76], [5.82, 6.76]], '#b8cfda')
  P([[5.82, 7.08], [6.12, 6.76], [6.16, 6.82], [6.16, 7.00], [5.82, 7.285]], '#9eb9c7')
  ctx.strokeStyle = '#8fb0bf'
  ctx.lineWidth = 0.03
  ctx.beginPath()
  ctx.moveTo(6.12, 6.72)
  ctx.lineTo(5.82, 7.03)
  ctx.stroke()
  ctx.restore()
  ctx.strokeStyle = 'rgba(120,150,170,0.4)'
  ctx.lineWidth = 0.014
  pillL()
  ctx.stroke()

  // Blue PBox wall U 7.842–8.442 (code V7.05–7.43 -> sampled 7.07–7.45)
  ctx.save()
  ctx.beginPath()
  ctx.rect(7.842, 7.05, 0.60, 0.38)
  ctx.clip()
  R(7.842, 7.05, 0.60, 0.38, '#3e83dc')
  // slightly lighter hand-over band where the pillar's blue overlay meets the wall (sampled V7.09-7.115)
  R(8.06, 7.05, 0.385, 0.058, '#4286dc')
  R(7.95, 7.11, 0.15, 0.14, '#4086dd')
  R(8.14, 7.14, 0.06, 0.045, '#4d94e2')
  R(8.28, 7.11, 0.14, 0.14, '#3c80d3')
  R(8.08, 7.23, 0.045, 0.035, '#488fe0')
  R(8.23, 7.23, 0.06, 0.035, '#478ede')
  R(8.38, 7.22, 0.075, 0.05, '#489ae1')
  R(8.45, 7.11, 0.03, 0.15, '#6cbdec')
  R(7.82, 7.22, 0.05, 0.05, '#48afe2')
  R(7.86, 7.22, 0.045, 0.055, '#52b2eb')
  // bright blue middle band (sampled V7.29-7.43); lower edge turns cyan-teal behind the wave band
  R(7.84, 7.27, 0.64, 0.17, VG(7.27, 7.44, [
    [7.27, '#4a99f8'], [7.35, '#489af9'], [7.405, '#4799fb'], [7.428, '#4798fc'], [7.44, '#4798fc'],
  ]))
  R(7.89, 7.27, 0.065, 0.12, VG(7.27, 7.39, [
    [7.27, '#4397f7'], [7.36, '#4098fa'], [7.39, '#4098fa'],
  ]))
  R(7.955, 7.285, 0.13, 0.12, VG(7.285, 7.405, [
    [7.285, '#58a3fc'], [7.36, '#55a3fd'], [7.405, '#509ffc'],
  ]))
  R(8.08, 7.27, 0.17, 0.17, '#4b9bfd')
  R(8.225, 7.27, 0.055, 0.17, '#4b94e5')
  R(8.27, 7.27, 0.17, 0.11, '#3d81d4')
  R(8.318, 7.29, 0.024, 0.08, '#4c91dc')
  R(8.385, 7.27, 0.055, 0.10, '#3c7fd1')
  R(8.43, 7.275, 0.04, 0.11, '#4990d9')
  R(8.46, 7.27, 0.022, 0.13, '#70afd4')
  R(8.28, 7.38, 0.17, 0.06, '#4084d6')
  P([[7.86, 7.30], [7.98, 7.07], [8.10, 7.07], [7.86, 7.435]], 'rgba(122,178,250,0.12)')
  ctx.restore()
  // narrow teal-blue edge where the bright middle band meets the left pillar (sampled U7.84-7.88, V7.36-7.43)
  R(7.842, 7.33, 0.063, 0.102, HG(7.842, 7.905, [
    [7.842, 'rgba(30,188,168,0.33)'], [7.86, 'rgba(28,184,174,0.30)'], [7.87, 'rgba(22,156,214,0.27)'],
    [7.88, 'rgba(25,146,226,0.18)'], [7.895, 'rgba(30,132,232,0.08)'], [7.905, 'rgba(30,132,232,0)'],
  ]))
  // upper caps of the teal/green wave lobes (over the blue band's clipped lower edge)
  spot(7.900, 7.423, 0.050, 0.021, 0, '#43c4b2', 'rgba(67,196,178,0)')
  spot(7.945, 7.425, 0.048, 0.020, 0, '#4ab6d2', 'rgba(74,182,210,0)')
  spot(8.068, 7.427, 0.044, 0.020, 0, '#4ec1c2', 'rgba(78,193,194,0)')
  spot(8.102, 7.428, 0.052, 0.022, 0, '#4bd0a0', 'rgba(75,208,160,0)')
  spot(8.138, 7.428, 0.034, 0.020, 0, '#50b9cf', 'rgba(80,185,207,0)')
  // right-hand green/teal wave lobes (sampled U8.23-8.31)
  spot(8.272, 7.445, 0.056, 0.024, 0, '#49b5aa', 'rgba(73,181,170,0)')
  spot(8.280, 7.454, 0.058, 0.031, 0, '#4ed18e', 'rgba(78,209,142,0)')
  spot(8.337, 7.448, 0.038, 0.024, 0, '#3e96c2', 'rgba(62,150,194,0)')

  // Right grey pillar (tilted pale slab: vertical right edge, bowed diagonal fold, bottom-right lobe dissolving into the lower pod halo)
  const pillR = (): void => {
    ctx.beginPath()
    ctx.moveTo(8.535, 6.655)
    ctx.lineTo(8.815, 6.655)
    ctx.lineTo(8.815, 6.985)
    ctx.lineTo(8.76, 7.02)
    ctx.lineTo(8.70, 7.05)
    ctx.lineTo(8.615, 7.07)
    ctx.lineTo(8.565, 7.10)
    ctx.lineTo(8.535, 7.125)
    ctx.lineTo(8.47, 7.125)
    ctx.lineTo(8.425, 7.075)
    ctx.lineTo(8.08, 7.055)
    ctx.closePath()
  }
  const foldR = (): void => {
    ctx.beginPath()
    ctx.moveTo(8.755, 6.67)
    ctx.lineTo(8.722, 6.722)
    ctx.lineTo(8.676, 6.79)
    ctx.lineTo(8.63, 6.855)
    ctx.lineTo(8.575, 6.92)
    ctx.lineTo(8.51, 6.99)
    ctx.lineTo(8.475, 7.04)
    ctx.lineTo(8.468, 7.10)
    ctx.lineTo(8.474, 7.13)
  }
  // soft teal rim glow above the pillar top
  R(8.56, 6.605, 0.27, 0.07, VG(6.605, 6.675, [
    [6.605, 'rgba(95,180,165,0)'], [6.63, 'rgba(95,180,165,0.42)'], [6.648, 'rgba(116,184,184,0.58)'], [6.664, 'rgba(150,192,198,0.38)'], [6.675, 'rgba(176,202,214,0)'],
  ]))
  ctx.save()
  pillR()
  ctx.clip()
  ctx.fillStyle = '#b0cad6'
  ctx.fillRect(8.02, 6.64, 0.81, 0.50)
  // right of the fold is the slightly darker facet
  ctx.beginPath()
  ctx.moveTo(8.755, 6.65)
  ctx.lineTo(8.825, 6.65)
  ctx.lineTo(8.825, 6.995)
  ctx.lineTo(8.76, 7.03)
  ctx.lineTo(8.70, 7.06)
  ctx.lineTo(8.615, 7.08)
  ctx.lineTo(8.565, 7.11)
  ctx.lineTo(8.535, 7.135)
  ctx.lineTo(8.50, 7.135)
  ctx.lineTo(8.474, 7.13)
  ctx.lineTo(8.468, 7.10)
  ctx.lineTo(8.475, 7.04)
  ctx.lineTo(8.51, 6.99)
  ctx.lineTo(8.575, 6.92)
  ctx.lineTo(8.63, 6.855)
  ctx.lineTo(8.676, 6.79)
  ctx.lineTo(8.722, 6.722)
  ctx.closePath()
  ctx.fillStyle = '#a4beca'
  ctx.fill()
  // blue field showing through the translucent foot
  const slabBlue = VG(6.975, 7.09, [
    [6.975, 'rgba(62,140,232,0)'], [7.02, 'rgba(62,140,232,0.07)'], [7.04, 'rgba(62,140,232,0.55)'], [7.06, 'rgba(62,140,232,0.78)'],
    [7.075, 'rgba(62,140,232,0.93)'], [7.09, 'rgba(62,140,232,1)'], [7.14, 'rgba(62,140,232,1)'],
  ])
  ctx.fillStyle = slabBlue
  ctx.fillRect(8.02, 6.64, 0.81, 0.50)
  // curved diagonal fold line
  ctx.strokeStyle = '#8fadbe'
  ctx.lineWidth = 0.03
  ctx.lineCap = 'round'
  foldR()
  ctx.stroke()
  ctx.restore()
  // soft right-edge fade into the green field
  R(8.772, 6.66, 0.058, 0.33, HG(8.772, 8.83, [
    [8.772, 'rgba(126,170,186,0)'], [8.795, 'rgba(126,170,186,0.42)'], [8.815, 'rgba(118,176,182,0.45)'], [8.83, 'rgba(96,186,160,0.18)'],
  ]))
  R(8.772, 6.99, 0.06, 0.11, HG(8.772, 8.832, [
    [8.772, 'rgba(100,160,200,0)'], [8.80, 'rgba(96,168,196,0.4)'], [8.832, 'rgba(70,182,160,0.2)'],
  ]))
  // lower lobe of the pillar foot wrapping down around the lower pod halo (sampled V7.08-7.35)
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(8.425, 7.06)
  ctx.lineTo(8.61, 7.06)
  ctx.lineTo(8.60, 7.13)
  ctx.lineTo(8.585, 7.20)
  ctx.lineTo(8.575, 7.27)
  ctx.lineTo(8.55, 7.315)
  ctx.lineTo(8.515, 7.335)
  ctx.lineTo(8.475, 7.325)
  ctx.lineTo(8.44, 7.265)
  ctx.lineTo(8.425, 7.19)
  ctx.closePath()
  ctx.clip()
  R(8.42, 7.06, 0.20, 0.28, HG(8.42, 8.60, [
    [8.42, '#458ad8'], [8.45, '#559fe0'], [8.48, '#6fb9ea'], [8.52, '#6fbde9'], [8.56, '#54a9df'], [8.60, '#3990d6'],
  ]))
  R(8.42, 7.06, 0.20, 0.28, VG(7.06, 7.34, [
    [7.06, 'rgba(150,190,215,0.55)'], [7.10, 'rgba(110,170,225,0.25)'], [7.16, 'rgba(80,150,225,0)'],
    [7.25, 'rgba(80,160,235,0)'], [7.30, 'rgba(70,178,214,0.55)'], [7.34, 'rgba(44,196,154,0.9)'],
  ]))
  spot(8.492, 7.12, 0.05, 0.075, -0.15, 'rgba(140,212,248,0.95)', 'rgba(88,168,232,0)')
  spot(8.49, 7.22, 0.05, 0.075, -0.25, 'rgba(124,206,246,0.95)', 'rgba(84,160,230,0)')
  spot(8.49, 7.285, 0.04, 0.04, 0, 'rgba(120,204,242,0.85)', 'rgba(86,160,230,0)')
  ctx.restore()

  // pale-blue haze where the pillar foot dissolves into the lower pod halo
  spot(8.49, 7.105, 0.075, 0.06, -0.3, 'rgba(122,200,238,0.9)', 'rgba(104,170,230,0)')
  spot(8.515, 7.045, 0.065, 0.045, -0.2, 'rgba(128,202,238,0.82)', 'rgba(110,180,230,0)')
  spot(8.55, 7.065, 0.055, 0.05, 0, 'rgba(120,196,240,0.7)', 'rgba(100,160,230,0)')
  // blue-cyan wash at the pillar foot's lower right, just above the weave band (sampled V7.35-7.40)
  spot(8.455, 7.362, 0.052, 0.034, -0.1, 'rgba(98,180,208,0.52)', 'rgba(98,180,208,0)')

  // (Carriers are dynamic sprites - the midR pods are no longer baked into this decal.)
  // Soft cyan puffs
  blob(6.64, 6.18, 0.15, 0.13, 0.1, 'soft', 'rgba(40,184,158,0.74)')
  blob(6.90, 6.655, 0.090, 0.072, -0.25, 'soft', 'rgba(86,198,230,0.60)')
  // pale cyan spill on the pillar foot left of the upper-right pod (sampled U8.10-8.22 V6.88-7.02)
  spot(8.152, 6.958, 0.072, 0.052, -0.35, 'rgba(116,188,206,0.58)', 'rgba(116,188,206,0)')
  spot(8.126, 7.004, 0.052, 0.038, -0.4, 'rgba(140,190,200,0.34)', 'rgba(140,190,200,0)')
  spot(8.184, 6.902, 0.046, 0.036, -0.3, 'rgba(92,190,226,0.36)', 'rgba(92,190,226,0)')
  // targeted static washes (pulse-free residuals; code V = sampled V - 0.02)
  spot(7.65, 6.455, 0.060, 0.030, 0, 'rgba(108,150,148,0.40)', 'rgba(108,150,148,0)')
  spot(7.545, 6.462, 0.040, 0.022, 0, 'rgba(108,150,148,0.22)', 'rgba(108,150,148,0)')
  spot(8.555, 7.085, 0.052, 0.048, -0.2, 'rgba(150,208,240,0.42)', 'rgba(150,208,240,0)')
  spot(8.245, 6.845, 0.055, 0.036, -0.3, 'rgba(122,206,242,0.40)', 'rgba(122,206,242,0)')
  spot(8.238, 6.655, 0.055, 0.034, -0.2, 'rgba(104,196,226,0.44)', 'rgba(104,196,226,0)')
  spot(7.958, 6.264, 0.050, 0.032, -0.4, 'rgba(130,200,238,0.34)', 'rgba(130,200,238,0)')
  spot(7.040, 7.090, 0.048, 0.032, 0, 'rgba(110,190,232,0.34)', 'rgba(110,190,232,0)')
  spot(7.750, 6.998, 0.045, 0.030, 0, 'rgba(56,190,156,0.44)', 'rgba(56,190,156,0)')
  spot(7.545, 6.992, 0.046, 0.028, 0, 'rgba(118,142,140,0.46)', 'rgba(118,142,140,0)')
  spot(7.650, 6.898, 0.050, 0.030, 0, 'rgba(116,150,168,0.34)', 'rgba(116,150,168,0)')
  spot(7.542, 7.087, 0.050, 0.030, 0, 'rgba(96,186,228,0.44)', 'rgba(96,186,228,0)')
  spot(6.745, 6.648, 0.042, 0.028, -0.3, 'rgba(94,180,226,0.30)', 'rgba(94,180,226,0)')
  spot(7.452, 7.145, 0.040, 0.028, 0, 'rgba(60,186,168,0.42)', 'rgba(60,186,168,0)')
  spot(7.450, 6.902, 0.042, 0.026, 0, 'rgba(102,172,248,0.46)', 'rgba(102,172,248,0)')
  spot(7.150, 7.255, 0.045, 0.028, 0, 'rgba(190,116,132,0.30)', 'rgba(190,116,132,0)')
  spot(7.350, 6.155, 0.050, 0.026, 0, 'rgba(208,96,112,0.30)', 'rgba(208,96,112,0)')
  spot(8.345, 6.782, 0.050, 0.038, -0.25, 'rgba(128,198,236,0.34)', 'rgba(128,198,236,0)')
  spot(7.845, 6.305, 0.045, 0.026, 0, 'rgba(58,190,196,0.40)', 'rgba(58,190,196,0)')
  spot(7.950, 7.205, 0.048, 0.030, 0, 'rgba(44,126,210,0.34)', 'rgba(44,126,210,0)')
  spot(7.050, 6.355, 0.042, 0.026, 0, 'rgba(32,162,88,0.34)', 'rgba(32,162,88,0)')
  spot(7.050, 6.655, 0.040, 0.026, 0, 'rgba(152,180,84,0.30)', 'rgba(152,180,84,0)')

  // grey-blue / cyan bloom washing over the rose column top-right of the lower-left blue pod
  spot(7.190, 6.995, 0.072, 0.056, -0.06, 'rgba(120,148,188,0.44)', 'rgba(120,148,188,0)')
  spot(7.184, 7.075, 0.058, 0.050, -0.2, 'rgba(110,166,214,0.46)', 'rgba(110,166,214,0)')
  spot(7.224, 7.085, 0.036, 0.058, -0.15, 'rgba(182,118,150,0.50)', 'rgba(182,118,150,0)')
  spot(7.166, 7.080, 0.036, 0.048, -0.1, 'rgba(120,206,248,0.72)', 'rgba(120,206,248,0)')
  spot(7.076, 7.030, 0.048, 0.028, 0, 'rgba(98,196,242,0.46)', 'rgba(98,196,242,0)')
  spot(7.088, 6.998, 0.032, 0.018, 0, 'rgba(150,128,146,0.60)', 'rgba(150,128,146,0)')
  spot(7.476, 7.176, 0.030, 0.046, 0, 'rgba(108,204,244,0.58)', 'rgba(108,204,244,0)')
  spot(7.503, 7.040, 0.032, 0.045, 0.2, 'rgba(98,120,104,0.82)', 'rgba(98,120,104,0)')
  // lower pod: brighten upper-left cyan flank and lower-right rim, ease the over-bright lower highlight
  spot(7.540, 7.118, 0.068, 0.034, -0.80, 'rgba(112,206,240,0.60)', 'rgba(84,166,230,0)')
  spot(7.564, 7.148, 0.030, 0.022, -0.80, 'rgba(188,222,244,0.52)', 'rgba(120,190,236,0)')
  spot(7.546, 7.162, 0.022, 0.022, -0.80, 'rgba(190,224,244,0.48)', 'rgba(120,190,236,0)')
  spot(7.562, 7.212, 0.058, 0.026, -0.80, 'rgba(48,138,212,0.36)', 'rgba(48,138,212,0)')
  spot(7.624, 7.258, 0.032, 0.022, -0.80, 'rgba(108,208,250,0.42)', 'rgba(84,170,235,0)')
  spot(7.452, 7.268, 0.024, 0.026, -0.80, 'rgba(104,196,240,0.40)', 'rgba(88,166,230,0)')
  // lower pod: pale cyan upper-right shoulder + brighter bottom/right rim (sampled U7.56-7.64, V7.07-7.34)
  spot(7.607, 7.060, 0.046, 0.023, -0.80, 'rgba(142,212,244,0.46)', 'rgba(90,170,230,0)')
  spot(7.570, 7.084, 0.034, 0.020, -0.80, 'rgba(132,208,240,0.44)', 'rgba(90,170,230,0)')
  spot(7.594, 7.184, 0.028, 0.030, -0.80, 'rgba(202,228,244,0.50)', 'rgba(120,190,236,0)')
  spot(7.590, 7.288, 0.030, 0.022, -0.80, 'rgba(78,190,248,0.42)', 'rgba(70,165,235,0)')
  spot(7.618, 7.288, 0.024, 0.018, -0.80, 'rgba(86,200,250,0.40)', 'rgba(70,165,235,0)')
  spot(7.458, 7.292, 0.024, 0.028, 0, 'rgba(104,202,248,0.50)', 'rgba(84,170,235,0)')
  // periwinkle/lavender + pink bridge where the halo meets the rose top-right rim (sampled U7.39-7.44, V6.90-7.01)
  spot(7.376, 6.840, 0.038, 0.030, 0, 'rgba(78,194,255,0.62)', 'rgba(108,150,245,0)')
  spot(7.395, 6.858, 0.036, 0.034, 0, 'rgba(118,214,252,0.58)', 'rgba(108,170,246,0)')
  spot(7.410, 6.924, 0.030, 0.034, 0, 'rgba(212,134,252,0.95)', 'rgba(212,134,252,0)')
  spot(7.414, 6.940, 0.026, 0.028, 0, 'rgba(214,118,238,0.84)', 'rgba(214,118,238,0)')
  spot(7.420, 6.930, 0.024, 0.030, 0, 'rgba(216,112,196,0.50)', 'rgba(216,112,196,0)')
  spot(7.400, 6.944, 0.028, 0.038, 0, 'rgba(244,102,184,0.90)', 'rgba(244,102,184,0)')
  spot(7.425, 6.870, 0.032, 0.036, 0, 'rgba(120,160,250,0.50)', 'rgba(120,160,250,0)')
  // lower rose column: soft grey-mauve dimming rising from the weave band (sampled U7.36-7.40, V7.27-7.37)
  spot(7.386, 7.310, 0.030, 0.052, 0.05, 'rgba(164,132,156,0.62)', 'rgba(164,132,156,0)')
  // green strip lower-right: cyan-teal wash + lift along the blue flank (sampled U7.44-7.48, V7.18-7.40)
  spot(7.452, 7.350, 0.028, 0.040, 0.12, 'rgba(66,190,210,0.42)', 'rgba(66,190,210,0)')
  spot(7.456, 7.235, 0.024, 0.085, 0.10, 'rgba(96,196,242,0.30)', 'rgba(96,196,242,0)')

  // Blue bridge + dark smoke smudges around the lower pods (sampled ~7.60,7.01 / 7.51,7.05 / 7.66,6.99)
  spot(7.598, 6.994, 0.088, 0.064, -0.1, 'rgba(70,166,214,0.46)', 'rgba(70,160,200,0)')
  spot(7.596, 6.998, 0.048, 0.038, -0.1, 'rgba(50,178,238,0.95)', 'rgba(62,160,212,0)')
  spot(7.500, 6.990, 0.026, 0.020, 0.15, 'rgba(102,112,96,0.80)', 'rgba(92,130,140,0)')
  spot(7.514, 7.002, 0.032, 0.032, 0.55, 'rgba(114,112,96,0.92)', 'rgba(88,134,130,0)')
  spot(7.534, 7.032, 0.048, 0.040, 0.35, 'rgba(122,108,88,0.96)', 'rgba(92,124,130,0)')
  spot(7.560, 7.056, 0.036, 0.030, 0.3, 'rgba(104,118,110,0.78)', 'rgba(86,136,150,0)')
  spot(7.514, 7.094, 0.030, 0.026, 0.2, 'rgba(112,134,136,0.46)', 'rgba(100,140,150,0)')
  spot(7.504, 7.082, 0.026, 0.028, 0.2, 'rgba(106,136,138,0.52)', 'rgba(100,140,150,0)')
  spot(7.664, 6.968, 0.095, 0.075, 0.5, 'rgba(62,144,164,0.34)', 'rgba(62,144,164,0)')
  spot(7.663, 6.968, 0.058, 0.046, 0.55, 'rgba(132,112,82,0.80)', 'rgba(96,136,134,0)')
  spot(7.640, 6.946, 0.036, 0.028, 0.5, 'rgba(96,136,146,0.78)', 'rgba(88,150,170,0)')
  spot(7.678, 6.996, 0.040, 0.030, 0.5, 'rgba(96,134,156,0.78)', 'rgba(78,156,190,0)')
  // bluish-grey / taupe smudge sweeping diagonally above the wall foot (sampled V6.93-7.00, U7.56-7.68)
  spot(7.578, 6.886, 0.022, 0.022, 0.2, 'rgba(126,114,94,0.66)', 'rgba(108,136,140,0)')
  spot(7.635, 6.930, 0.044, 0.030, 0.3, 'rgba(108,136,140,0.64)', 'rgba(108,136,140,0)')
  spot(7.632, 6.932, 0.042, 0.028, 0.4, 'rgba(116,122,108,0.62)', 'rgba(116,122,108,0)')
  spot(7.672, 6.972, 0.028, 0.034, 0.2, 'rgba(126,120,98,0.72)', 'rgba(100,130,140,0)')
  spot(7.666, 7.022, 0.036, 0.028, 0.2, 'rgba(128,114,96,0.66)', 'rgba(100,136,150,0)')

  // Pale cyan halo washing from the blue PBox foot / right pod across the pillar's lower-left corner (sampled V6.63-6.76)
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(8.375, 6.615)
  ctx.lineTo(8.405, 6.610)
  ctx.lineTo(8.50, 6.612)
  ctx.lineTo(8.585, 6.622)
  ctx.lineTo(8.628, 6.645)
  ctx.lineTo(8.615, 6.68)
  ctx.lineTo(8.568, 6.708)
  ctx.lineTo(8.478, 6.74)
  ctx.lineTo(8.375, 6.756)
  ctx.closePath()
  ctx.clip()
  R(8.36, 6.60, 0.275, 0.165, HG(8.36, 8.635, [
    [8.36, 'rgba(80,180,236,0)'], [8.378, 'rgba(80,180,236,0.34)'], [8.39, 'rgba(82,184,236,0.72)'], [8.40, '#5bbfe8'], [8.41, '#68c3e8'], [8.42, '#78c6e6'],
    [8.44, '#88c5d8'], [8.46, '#9ec6c6'], [8.48, '#b8c8a6'], [8.50, '#d0ca82'], [8.52, '#dccb70'], [8.54, '#d6ca74'], [8.56, '#c6c886'],
    [8.58, '#b4c8b6'], [8.60, '#b0c9cc'], [8.62, '#b0cad6'], [8.635, '#b0cad6'],
  ]))
  ctx.restore()
  oval(8.69, 6.644, 0.080, 0.013, 0, 'rgba(146,188,194,0.58)')
  oval(8.752, 6.648, 0.030, 0.011, 0.05, 'rgba(128,180,172,0.5)')

  // Gold slashes (soft glow layers + core + faint highlight; path-based so bars can follow the pane/pillar edge)
  const strokePath = (pts: [number, number][], w: number, style: string | CanvasGradient) => {
    ctx.strokeStyle = style
    ctx.lineWidth = w
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.stroke()
  }
  const pathGrad = (pts: [number, number][], stops: [number, string][]) => {
    const g = ctx.createLinearGradient(pts[0][0], pts[0][1], pts[pts.length - 1][0], pts[pts.length - 1][1])
    for (const [o, c] of stops) g.addColorStop(o, c)
    return g
  }
  const goldStroke = (pts: [number, number][], lw: number, stops: [number, string][], gl = 1, hlA = 0.10) => {
    strokePath(pts, 0.094 * gl, 'rgba(238,182,44,0.20)')
    strokePath(pts, 0.056 * gl, 'rgba(246,196,34,0.48)')
    strokePath(pts, lw, pathGrad(pts, stops))
    if (hlA > 0) strokePath(pts, lw * 0.20, pathGrad(pts, [[0, `rgba(255,238,110,${hlA})`], [1, `rgba(252,218,88,${hlA * 0.7})`]]))
  }
  // left gold bar 1 (rose column): dims/olives in the middle, warms again toward the tail
  goldStroke([[7.108, 6.355], [7.288, 6.548]], 0.055, [
    [0, '#f9c622'], [0.32, '#fac21e'], [0.52, '#eeb424'], [0.70, '#cca83c'], [0.86, '#eda924'], [1, 'rgba(226,124,54,0.52)'],
  ])
  // left gold bar 2: gentle arc running down onto the rose column (shifted right, tapered before lower rose)
  goldStroke([[7.010, 6.530], [7.040, 6.556], [7.068, 6.584], [7.100, 6.614], [7.124, 6.640], [7.138, 6.666], [7.140, 6.684], [7.128, 6.694]], 0.054, [
    [0, '#f8c61a'], [0.45, '#f9c218'], [0.74, '#f3b61e'], [0.92, '#ea9c28'], [1, 'rgba(218,112,58,0.20)'],
  ], 0.90)
  // PBox-right upper gold bar: follows the pane's right edge (U = 8.54 + 0.88*(V-6.36)) and fades before the green gap
  goldStroke([[8.542, 6.356], [8.556, 6.376], [8.574, 6.398], [8.590, 6.418], [8.608, 6.438], [8.626, 6.459], [8.644, 6.480], [8.662, 6.500], [8.678, 6.518], [8.690, 6.536]], 0.051, [
    [0, 'rgba(242,200,22,0.80)'], [0.14, '#f7cb14'], [0.74, '#f5cc15'], [0.94, '#efca1a'], [1, 'rgba(232,200,36,0.55)'],
  ], 1.05)
  // PBox-right lower gold: soft layered halo/tip running up-left through the green + core fading into the pillar foot
  const lowHalo: [number, number][] = [[8.404, 6.532], [8.438, 6.560], [8.474, 6.584], [8.508, 6.612], [8.540, 6.642], [8.552, 6.668]]
  strokePath(lowHalo, 0.112, pathGrad(lowHalo, [[0, 'rgba(234,192,66,0.24)'], [0.6, 'rgba(236,196,62,0.26)'], [1, 'rgba(236,196,62,0.14)']]))
  strokePath(lowHalo, 0.086, pathGrad(lowHalo, [[0, 'rgba(236,196,62,0.30)'], [0.6, 'rgba(238,200,58,0.32)'], [1, 'rgba(238,200,58,0.18)']]))
  strokePath(lowHalo, 0.060, pathGrad(lowHalo, [[0, 'rgba(240,200,58,0.36)'], [0.6, 'rgba(240,202,54,0.34)'], [1, 'rgba(240,202,54,0.18)']]))
  const lowMid: [number, number][] = [[8.515, 6.640], [8.530, 6.656], [8.542, 6.672], [8.548, 6.690]]
  strokePath(lowMid, 0.064, 'rgba(244,194,40,0.30)')
  strokePath(lowMid, 0.044, 'rgba(246,194,36,0.42)')
  const lowCore: [number, number][] = [[8.500, 6.600], [8.513, 6.626], [8.529, 6.650], [8.542, 6.672], [8.548, 6.692], [8.543, 6.708]]
  strokePath(lowCore, 0.040, pathGrad(lowCore, [[0, '#f2c81e'], [0.55, '#eec826'], [1, 'rgba(234,196,54,0.55)']]))

  // Magenta accents
  slash(7.262, 6.80, 7.418, 6.955, 0.115, 'rgba(230,116,224,0.36)', 'rgba(150,142,246,0.26)')
  slash(7.330, 6.832, 7.404, 6.935, 0.062, 'rgba(146,152,248,0.88)', 'rgba(124,178,247,0.76)')
  slash(7.272, 6.800, 7.346, 6.918, 0.062, '#f78ae8', '#d087ee')
  slash(7.352, 6.912, 7.398, 6.958, 0.040, 'rgba(200,132,214,0.78)', 'rgba(198,124,164,0.56)')
  slash(7.386, 6.952, 7.414, 6.988, 0.034, 'rgba(204,116,144,0.5)', 'rgba(164,126,128,0.12)')
  slash(7.276, 6.802, 7.316, 6.858, 0.026, 'rgba(255,158,240,0.75)', 'rgba(240,130,230,0.22)')
  // short upper-right magenta slash near the pod
  slash(7.374, 6.692, 7.442, 6.620, 0.082, 'rgba(226,114,216,0.46)', 'rgba(142,150,246,0.44)')
  slash(7.402, 6.668, 7.486, 6.648, 0.070, 'rgba(170,170,246,0.70)', 'rgba(88,190,246,0.72)')
  slash(7.378, 6.684, 7.436, 6.618, 0.050, '#ec84d6', '#86aef6')
  mag(7.886, 6.766, 0.052, 0.036, 0.7, '#d585e8')
  mag(7.746, 6.928, 0.048, 0.028, 0.62, '#cf82e2')

  // Top shade fading into the pane
  const shade = (x0: number, x1: number) => {
    const sg = ctx.createLinearGradient(0, 5.935, 0, 6.0)
    sg.addColorStop(0, 'rgba(130,165,115,0.28)')
    sg.addColorStop(1, 'rgba(130,165,115,0)')
    ctx.fillStyle = sg
    ctx.fillRect(x0, 5.935, x1 - x0, 0.065)
  }
  shade(5.825, 7.15)
  shade(7.76, 9.07)
  R(7.15, 5.95, 0.26, 0.055, 'rgba(170,110,120,0.28)')
  ctx.restore()

  /* ---- Left blue rail along outside of pane ---- */
  const lg = ctx.createLinearGradient(0, 5.90, 0, 7.68)
  lg.addColorStop(0, '#4891cd')
  lg.addColorStop(0.25, '#3d8ccc')
  lg.addColorStop(0.5, '#5d99d9')
  lg.addColorStop(0.72, '#4f93e2')
  lg.addColorStop(1, '#4a8fe0')
  ctx.fillStyle = lg
  ctx.fillRect(5.78, 5.90, 0.045, 1.78)

  /* ---- Right edge: blue border weave -> lower green/grey-teal strip + dark weave (raw ref V) ---- */
  type Stops = [number, string][]
  const parseC = (c: string): [number, number, number] => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)]
  const cssC = (c: [number, number, number]): string => `rgb(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])})`
  const evalStops = (stops: Stops, x: number): [number, number, number] => {
    if (x <= stops[0][0]) return parseC(stops[0][1])
    for (let i = 1; i < stops.length; i += 1) {
      if (x <= stops[i][0]) {
        const a = parseC(stops[i - 1][1])
        const b = parseC(stops[i][1])
        const t = (x - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0])
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
      }
    }
    return parseC(stops[stops.length - 1][1])
  }
  // paints a vertical blend between two horizontal gradient stop lists (raw ref V in, canvas V = raw - 0.02)
  const hBlend = (x0: number, x1: number, y0r: number, y1r: number, top: Stops, bot: Stops, steps: number) => {
    const xs = Array.from(new Set([...top.map((s) => s[0]), ...bot.map((s) => s[0])])).sort((a, b) => a - b)
    for (let i = 0; i < steps; i += 1) {
      const t = (i + 0.5) / steps
      const stops: Stops = xs.map((x) => {
        const a = evalStops(top, x)
        const b = evalStops(bot, x)
        return [x, cssC([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t])]
      })
      ctx.fillStyle = HG(x0, x1, stops)
      ctx.fillRect(x0, y0r - 0.02 + ((y1r - y0r) * i) / steps, x1 - x0, (y1r - y0r) / steps + 0.002)
    }
  }

  // 1) upper blue border (raw V5.875-6.41): green -> blue -> lavender strip -> blue -> indigo
  const upHG: Stops = [
    [9.06, '#27c777'], [9.07, '#2bc086'], [9.08, '#34b796'], [9.09, '#3cacb6'], [9.10, '#43a4cc'], [9.11, '#449ee0'],
    [9.12, '#4099ec'], [9.13, '#4798ec'], [9.14, '#529be3'], [9.15, '#609cda'], [9.16, '#6f9ed1'], [9.17, '#7b9fc9'],
    [9.18, '#809fc5'], [9.19, '#789dcb'], [9.20, '#729bd2'], [9.21, '#5f97dd'], [9.22, '#4d93e8'], [9.23, '#4491ee'],
    [9.24, '#3f90f0'], [9.25, '#3d8fef'], [9.26, '#3c8eea'], [9.27, '#3c8de7'], [9.28, '#3c8de5'], [9.29, '#3c8de6'],
    [9.30, '#3d8eed'], [9.32, '#3d90f3'], [9.34, '#3e91f1'], [9.36, '#3e90f1'], [9.39, '#3e8ef2'], [9.42, '#3e8bf2'],
    [9.45, '#3e88f1'], [9.48, '#3e85f1'], [9.50, '#438af4'],
  ]
  R(9.06, 5.855, 0.44, 0.538, HG(9.06, 9.50, upHG))
  // pale glass-edge wash at the top of the border (raw V5.885-6.01)
  const rimRows: [number, Stops][] = [
    [5.885, [[9.06, '#7d7d8a'], [9.09, '#648bbb'], [9.12, '#5395e5'], [9.15, '#4b90e2'], [9.18, '#4f98de'], [9.21, '#54b6b4'], [9.24, '#4498e2'], [9.27, '#3f8eeb']]],
    [5.905, [[9.06, '#6f8c9b'], [9.09, '#6998c5'], [9.12, '#6a9ad2'], [9.15, '#5f95cf'], [9.18, '#65a3c2'], [9.21, '#56bba6'], [9.24, '#4398de'], [9.27, '#3f8eea']]],
    [5.920, [[9.06, '#789aab'], [9.09, '#7e9fc2'], [9.12, '#7c9fc7'], [9.15, '#789cc4'], [9.18, '#7ea9b7'], [9.21, '#5bacba'], [9.24, '#4192eb'], [9.27, '#3f8eea']]],
    [5.935, [[9.06, '#7da5ac'], [9.09, '#80a4ba'], [9.12, '#80a0c4'], [9.15, '#87a1be'], [9.18, '#82a6bb'], [9.21, '#599fd3'], [9.24, '#3e90ef'], [9.27, '#3d8ee8']]],
    [5.950, [[9.06, '#6fb0a2'], [9.09, '#6fabaf'], [9.12, '#75a0cb'], [9.15, '#79a0ca'], [9.18, '#86a4bc'], [9.21, '#5598e0'], [9.24, '#3e90ee'], [9.27, '#3d8ee9']]],
    [5.965, [[9.06, '#54ba93'], [9.09, '#5aafac'], [9.12, '#61a0d3'], [9.15, '#6b9ed4'], [9.18, '#8ca2bd'], [9.21, '#5997e0'], [9.24, '#3e8fec'], [9.27, '#3d8fec']]],
    [5.980, [[9.06, '#38c383'], [9.09, '#4ab0af'], [9.12, '#519ddf'], [9.15, '#629cdc'], [9.18, '#83a0c4'], [9.21, '#5c97de'], [9.24, '#3e90ef'], [9.27, '#3d8fec']]],
    [5.995, [[9.06, '#2ec482'], [9.09, '#42aeb5'], [9.12, '#4a9aea'], [9.15, '#639dda'], [9.18, '#7f9fc7'], [9.21, '#5696e2'], [9.24, '#3e91f3'], [9.27, '#3d8fec']]],
    [6.010, [[9.06, '#27c777'], [9.09, '#3db0b5'], [9.12, '#469ce4'], [9.15, '#609cda'], [9.18, '#809fc5'], [9.21, '#5b96de'], [9.24, '#3f90f0'], [9.27, '#3c8de7']]],
  ]
  for (let i = 0; i < rimRows.length - 1; i += 1) {
    hBlend(9.06, 9.27, rimRows[i][0], rimRows[i + 1][0], rimRows[i][1], rimRows[i + 1][1], 3)
  }
  // upper border weave: green-cyan blobs at U9.378 + pale-blue slashes at U9.447
  ctx.save()
  ctx.beginPath()
  ctx.rect(9.30, 5.855, 0.21, 0.55)
  ctx.clip()
  R(9.30, 5.855, 0.21, 0.075, VG(5.855, 5.93, [
    [5.855, 'rgba(20,42,116,0.34)'], [5.885, 'rgba(20,42,116,0.24)'], [5.93, 'rgba(20,42,116,0)'],
  ]))
  for (let k = 0; k < 3; k += 1) {
    const cy = 5.972 + k * 0.192 - 0.02
    oval(9.378, cy, 0.052, 0.080, -0.35, 'rgba(64,158,212,0.50)')
    oval(9.378, cy, 0.036, 0.062, -0.35, 'rgba(68,186,166,0.88)')
    oval(9.378, cy - 0.004, 0.021, 0.040, -0.35, 'rgba(74,208,146,0.95)')
  }
  for (let k = 0; k < 4; k += 1) {
    const cy = 5.945 + k * 0.166 - 0.02
    oval(9.447, cy, 0.040, 0.060, -0.32, 'rgba(88,166,246,0.55)')
    oval(9.447, cy - 0.002, 0.027, 0.042, -0.32, 'rgba(96,180,247,0.78)')
    oval(9.447, cy - 0.003, 0.015, 0.027, -0.32, 'rgba(108,194,249,0.85)')
  }
  ctx.restore()

  // 2) lower-right green edge + grey-teal strip + dark teal band (raw V6.41-7.78)
  const loHG: Stops = [
    [9.06, '#27c777'], [9.115, '#27c777'], [9.13, '#2cc47a'], [9.14, '#40be86'], [9.15, '#56b891'], [9.16, '#6eb09b'],
    [9.17, '#7ea9a7'], [9.18, '#8ca0ae'], [9.19, '#809aa6'], [9.20, '#70919c'], [9.21, '#618992'], [9.22, '#527f86'],
    [9.23, '#43777a'], [9.235, '#387173'], [9.243, '#306d6d'], [9.255, '#306d6d'], [9.33, '#306d6d'], [9.365, '#337370'],
    [9.395, '#34726e'], [9.42, '#335e6b'], [9.445, '#2d465c'], [9.465, '#2a3b50'], [9.48, '#293449'], [9.50, '#293449'],
  ]
  // zone junction: upper blue border -> lower green/teal strip (raw V6.41-6.475)
  hBlend(9.06, 9.50, 6.41, 6.475, upHG, loHG, 5)
  // lower edge strip body (raw V6.475-7.68)
  R(9.06, 6.455, 0.44, 1.205, HG(9.06, 9.50, loHG))
  // lower weave dashes: green dashes at U9.376 (pitch 0.18) + pale-blue slashes at U9.447 (pitch 0.161)
  ctx.save()
  ctx.beginPath()
  ctx.rect(9.29, 6.455, 0.23, 1.22)
  ctx.clip()
  for (let k = 0; k < 6; k += 1) {
    const cy = 6.600 + k * 0.161 - 0.02
    oval(9.447, cy, 0.052, 0.025, -0.60, 'rgba(50,88,122,0.38)')
    oval(9.447, cy, 0.048, 0.020, -0.60, 'rgba(82,128,162,0.92)')
    oval(9.450, cy - 0.002, 0.032, 0.013, -0.60, 'rgba(114,162,192,0.98)')
  }
  for (let k = 0; k < 6; k += 1) {
    const cy = 6.55 + k * 0.18 - 0.02
    oval(9.378, cy, 0.076, 0.034, -0.90, 'rgba(56,140,116,0.55)')
    oval(9.380, cy, 0.066, 0.024, -0.90, 'rgba(64,180,122,0.94)')
    oval(9.385, cy - 0.002, 0.044, 0.0105, -0.90, 'rgba(74,202,127,0.96)')
  }
  ctx.restore()
  // bottom-right corner: diagonal mint sweep + navy corner wedge + fade band (raw V7.43-7.778)
  P([[9.20, 7.755], [9.20, 7.685], [9.232, 7.680], [9.262, 7.648], [9.288, 7.615], [9.31, 7.580], [9.34, 7.540], [9.38, 7.505],
    [9.43, 7.470], [9.475, 7.435], [9.50, 7.410], [9.50, 7.755]], '#293449')
  oval(9.245, 7.601, 0.064, 0.026, -0.78, 'rgba(66,160,118,0.86)')
  oval(9.240, 7.610, 0.046, 0.013, -0.78, 'rgba(82,184,130,0.95)')
  oval(9.280, 7.554, 0.042, 0.015, -0.78, 'rgba(60,144,110,0.62)')
  R(8.96, 7.610, 0.245, 0.148, VG(7.610, 7.758, [
    [7.610, 'rgba(60,190,110,0)'], [7.620, 'rgba(62,192,116,0.6)'], [7.630, '#4bbc81'], [7.640, '#5eb68f'],
    [7.650, '#6faf9c'], [7.660, '#79a8a2'], [7.672, '#779f9f'], [7.684, '#6e9694'], [7.696, '#5e8b84'],
    [7.708, '#4a736e'], [7.720, '#39575c'], [7.732, '#2f4550'], [7.744, '#2a394a'], [7.758, '#283448'],
  ]))

  /* ---- Shadow band under the pane ---- */
  R(5.80, 7.685, 0.05, 0.065, '#476a77')
  R(5.85, 7.685, 1.22, 0.065, '#436366')
  R(7.07, 7.685, 0.04, 0.065, '#a26d78')
  R(7.11, 7.685, 0.34, 0.065, '#e15f64')
  R(7.45, 7.685, 0.08, 0.065, '#8e7e97')
  R(7.53, 7.685, 0.33, 0.065, '#598ee3')
  R(7.86, 7.685, 0.18, 0.065, '#508de4')
  R(8.04, 7.685, 0.19, 0.065, '#528de0')
  R(8.23, 7.685, 0.10, 0.065, '#5083ca')
  R(8.33, 7.685, 0.11, 0.065, '#4879bf')
  R(8.44, 7.685, 0.03, 0.065, '#4d7a9c')
  R(8.47, 7.685, 0.70, 0.065, '#426265')
  R(9.17, 7.685, 0.04, 0.065, '#3b495b')
  R(9.21, 7.685, 0.21, 0.065, '#293449')

  /* ---- Frame: left glass edge highlight (no bars across the glass) ---- */
  R(5.795, 5.955, 0.026, 1.705, VG(5.955, 7.66, [
    [5.955, '#3fa2b6'], [5.999, '#36a79f'], [6.56, '#35a79f'], [6.62, '#5da8ba'], [6.68, '#84b3d8'],
    [6.98, '#86b3d8'], [7.32, '#7faad2'], [7.36, '#3bada2'], [7.44, '#3bada2'], [7.52, '#3aa898'],
    [7.58, '#36a38f'], [7.62, '#37a391'], [7.64, '#5ea9a6'], [7.66, '#72a4b0'],
  ]))

  /* ---- Bottom glass-edge band over the lower slab (raw V7.63-7.83) ---- */
  const botGreen: Stops = [
    [7.610, 'rgba(60,192,116,0)'], [7.620, '#40c078'], [7.630, 'rgba(80,186,130,0.85)'], [7.640, '#60b48f'],
    [7.650, '#70ae9b'], [7.660, '#7da6a4'], [7.670, '#7ba3a1'], [7.680, '#6e9295'], [7.690, '#5a7f81'],
    [7.700, '#476a6c'], [7.710, '#384f59'], [7.720, '#2f4350'], [7.734, '#283448'], [7.800, '#283448'],
  ]
  // green field zones (left pane and right pane)
  R(5.825, 7.610, 1.265, 0.192, VG(7.610, 7.802, botGreen))
  R(8.47, 7.610, 0.59, 0.192, VG(7.610, 7.802, botGreen))
  // rose column zone (band sits higher, rose resumes below)
  R(7.09, 7.610, 0.34, 0.325, VG(7.610, 7.935, [
    [7.610, 'rgba(225,100,100,0)'], [7.620, '#e06164'], [7.630, '#cf737c'], [7.640, '#be7d87'],
    [7.650, '#b18b97'], [7.658, '#a694a4'], [7.664, '#9e99ac'], [7.670, '#a495a5'],
    [7.676, '#ac8f9d'], [7.682, '#b88893'], [7.688, '#be838d'], [7.692, '#ce797f'],
    [7.697, '#dd6e73'], [7.702, '#e56468'], [7.712, '#ec5e61'], [7.720, '#f55254'],
    [7.730, '#f94f51'], [7.740, '#fb4f50'], [7.760, '#fc4c4d'], [7.780, '#ff4a4b'],
    [7.800, '#ff4a4a'], [7.820, '#ff4949'], [7.840, '#ff4949'], [7.860, '#ff4a4a'],
    [7.880, '#ff4b4b'], [7.900, '#ff4c4c'], [7.915, '#ff4d4d'], [7.935, '#fb4f4f'],
  ]))
  // rose-to-blue seam (U7.43-7.53)
  R(7.43, 7.590, 0.10, 0.345, VG(7.590, 7.935, [
    [7.590, 'rgba(54,175,182,0)'], [7.596, '#37aeb4'], [7.600, '#3bc99e'], [7.608, '#3dcc98'], [7.620, '#46c999'], [7.632, '#4ac6a0'], [7.645, '#5cbc9f'],
    [7.655, '#6fb2a0'], [7.665, '#80a9a1'], [7.675, '#98919b'], [7.685, '#b0858d'], [7.696, '#cf6d74'],
    [7.708, '#d9656b'], [7.720, '#ea5a5d'], [7.735, '#f15556'], [7.750, '#f35455'], [7.780, '#f45152'],
    [7.810, '#f35051'], [7.850, '#f35051'], [7.900, '#f24f51'], [7.935, '#f24e50'],
  ]))
  // horizontal rose -> mauve -> blue blend across the seam where the rose column meets the blue slab
  R(7.435, 7.690, 0.118, 0.245, HG(7.435, 7.553, [
    [7.435, 'rgba(244,84,84,0)'], [7.440, 'rgba(242,86,86,0.90)'], [7.445, '#ef5959'], [7.450, '#ed5858'], [7.455, '#e85859'],
    [7.460, '#e15a5c'], [7.470, '#da575a'], [7.475, '#d4575c'], [7.480, '#cc5760'], [7.485, '#c45564'], [7.490, '#bb5668'],
    [7.495, '#b05a72'], [7.500, '#a55f7d'], [7.505, '#986a89'], [7.510, '#926d92'], [7.515, '#84719a'], [7.520, '#7380b4'],
    [7.525, '#6684cc'], [7.530, '#5f86d0'], [7.535, '#5887dc'], [7.545, '#5288e7'], [7.550, 'rgba(80,136,232,0)'],
  ]))
  // blue-block seam (U7.53-7.80): green-cyan top fading into blue slab bottom
  R(7.53, 7.590, 0.27, 0.345, VG(7.590, 7.935, [
    [7.590, 'rgba(54,175,182,0)'], [7.596, '#37aeb4'], [7.600, '#3dc39e'], [7.606, '#3acc9e'], [7.618, '#3bcc9f'], [7.630, '#45c8a0'], [7.642, '#5abfa2'],
    [7.654, '#6fb2ae'], [7.666, '#76a2b8'], [7.678, '#7898c6'], [7.690, '#6a8cd6'],
    [7.702, '#5c90e2'], [7.714, '#548ee9'], [7.726, '#4e8aee'], [7.746, '#4a86f0'],
    [7.766, '#4a86f0'], [7.790, '#4b86ef'], [7.798, '#5480e2'], [7.812, '#587fdd'], [7.830, '#5681e2'],
    [7.846, '#5083e8'], [7.862, '#4a86f0'], [7.881, '#4a86f0'], [7.935, '#4a86f0'],
  ]))
  // soft lavender highlight spots over the blue block (centred ~U7.70)
  const softPatch = (cx: number, cy: number, rx: number, ry: number, stops: [number, string][]) => {
    ctx.save()
    ctx.translate(cx, cy)
    ctx.scale(rx, ry)
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
    for (const [t, c] of stops) g.addColorStop(t, c)
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(0, 0, 1, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  softPatch(7.697, 7.715, 0.048, 0.042, [
    [0, 'rgba(122,154,214,0.80)'], [0.42, 'rgba(112,148,218,0.58)'], [0.72, 'rgba(102,144,224,0.24)'], [1, 'rgba(96,142,228,0)'],
  ])
  softPatch(7.700, 7.772, 0.052, 0.060, [
    [0, 'rgba(110,146,218,0.62)'], [0.45, 'rgba(106,144,220,0.44)'], [0.75, 'rgba(98,142,226,0.18)'], [1, 'rgba(94,140,230,0)'],
  ])
  softPatch(7.688, 7.888, 0.038, 0.068, [
    [0, 'rgba(96,122,212,0.66)'], [0.5, 'rgba(94,122,214,0.50)'], [0.8, 'rgba(86,128,224,0.20)'], [1, 'rgba(80,132,236,0)'],
  ])
  // deeper blue trough toward the right side of the block
  R(7.755, 7.760, 0.085, 0.180, HG(7.755, 7.840, [
    [7.755, 'rgba(62,133,241,0)'], [7.775, 'rgba(62,133,241,0.88)'], [7.790, '#3e85f1'], [7.840, '#3e85f1'],
  ]))
  // blue field (U7.80-8.20) and darker blue sub-block (U8.20-8.47)
  R(7.80, 7.610, 0.40, 0.325, VG(7.610, 7.935, [
    [7.610, 'rgba(72,154,246,0)'], [7.617, 'rgba(74,150,238,0.6)'], [7.622, '#4f94e9'], [7.632, '#5f98de'],
    [7.642, '#6a9ad5'], [7.652, '#779dca'], [7.662, '#7d9ec8'], [7.672, '#799dcd'], [7.682, '#7399cf'],
    [7.692, '#628fda'], [7.702, '#568fe2'], [7.712, '#4b89eb'], [7.722, '#4387ee'], [7.742, '#3e85f1'],
    [7.762, '#3d83ec'], [7.782, '#3c7fe5'], [7.802, '#3c7ee3'], [7.830, '#3c7fe5'], [7.842, '#3e84ee'],
    [7.856, '#3e85f1'], [7.935, '#3e85f1'],
  ]))
  R(8.20, 7.630, 0.10, 0.305, VG(7.630, 7.935, [
    [7.630, 'rgba(98,139,189,0)'], [7.640, '#628bbd'], [7.650, '#7493bd'], [7.660, '#8099ba'],
    [7.670, '#7e97bc'], [7.680, '#7593be'], [7.690, '#658cc4'], [7.700, '#5384c8'], [7.710, '#4f88cf'],
    [7.720, '#4e8ad6'], [7.730, '#3d7dd2'], [7.740, '#4282d6'], [7.760, '#4080d4'], [7.780, '#3e7ed2'],
    [7.800, '#3e7ed2'], [7.935, '#3e7ed2'],
  ]))
  R(8.30, 7.630, 0.17, 0.305, VG(7.630, 7.935, [
    [7.630, 'rgba(98,139,189,0)'], [7.640, '#628bbd'], [7.650, '#7493bd'], [7.660, '#8099ba'],
    [7.670, '#7e97bc'], [7.680, '#7593be'], [7.690, '#658cc4'], [7.700, '#5384c8'], [7.710, '#4f88cf'],
    [7.720, '#4e8ad6'], [7.730, '#4480d0'], [7.740, '#3c76c9'], [7.760, '#316ac1'], [7.780, '#2f67bf'],
    [7.800, '#2f67bf'], [7.935, '#2f67bf'],
  ]))
  // green wave tongues over the blue channel (code V7.41-7.49 -> sampled 7.43-7.51)
  spot(7.548, 7.452, 0.058, 0.021, 0.08, '#3acb96', 'rgba(58,203,150,0)')
  spot(7.760, 7.436, 0.095, 0.022, 0, '#34c99e', 'rgba(52,201,158,0)')
  spot(7.700, 7.448, 0.045, 0.021, 0.05, '#3cc59e', 'rgba(60,197,158,0)')
  spot(7.735, 7.470, 0.055, 0.016, 0.10, '#37c7a2', 'rgba(55,199,162,0)')
  // right green lobe sweeping down from the top-right to the bright green band
  spot(7.812, 7.520, 0.040, 0.085, 0.02, '#35cda2', 'rgba(53,205,162,0)')
  spot(7.805, 7.607, 0.048, 0.040, 0, '#36d09e', 'rgba(54,208,158,0)')
  spot(7.806, 7.641, 0.050, 0.026, 0, '#48c2a6', 'rgba(72,194,166,0)')
  // right corner: lavender wash where the bright middle band meets the wave + weave (ref colour samples at U8.40..8.60, sampled V = code V + 0.02)
  const rxA = (hx: string, al: number) => `rgba(${parseInt(hx.slice(1, 3), 16)},${parseInt(hx.slice(3, 5), 16)},${parseInt(hx.slice(5, 7), 16)},${al})`
  const bandR = (y0: number, y1: number, cols: string[], a: number) => {
    const st: [number, string][] = [[8.385, rxA(cols[0], 0)]]
    cols.forEach((c, i) => st.push([8.40 + i * 0.02, a >= 1 ? c : rxA(c, a)]))
    st.push([8.615, rxA(cols[cols.length - 1], 0)])
    R(8.385, y0, 0.23, y1 - y0, HG(8.385, 8.615, st))
  }
  const waveR: [number, string[]][] = [
    [7.30, ['#4791dc', '#4998de', '#59a7e1', '#6eb8e4', '#7bc4e6', '#77c5ea', '#6dc5ea', '#5dc3de', '#5ac7db', '#53c9d0', '#44c7bf']],
    [7.32, ['#4189d7', '#4894db', '#5ba5df', '#6fb5df', '#79bcde', '#6fbcd9', '#5bbfd0', '#49c5c2', '#3fc7b9', '#36c6ab', '#32c6a2']],
    [7.34, ['#3d83d3', '#4891da', '#5ba3de', '#71b1da', '#6fb4ce', '#59b8bf', '#41c0b0', '#32c6a4', '#2dc59d', '#2bc693', '#2bc68b']],
    [7.36, ['#3c7fd1', '#478bd8', '#5ea0da', '#6babcd', '#5ab1b5', '#3fbc9e', '#2dc692', '#2ac68d', '#29c787', '#28c780', '#28c77c']],
    [7.38, ['#3d80d2', '#498bd7', '#5a9cd4', '#58a6b8', '#40b594', '#2bc382', '#28c780', '#28c77d', '#27c87b', '#27c879', '#27c877']],
    [7.40, ['#3d7fd2', '#478ad4', '#4f98c7', '#3fa59d', '#2bba7c', '#27c778', '#28c879', '#27c878', '#27c877', '#27c877', '#27c877']],
    [7.42, ['#3c80d1', '#438ccf', '#449dbd', '#33ae8e', '#29c479', '#29c978', '#29c978', '#28c977', '#27c877', '#27c877', '#29c977']],
    [7.44, ['#3c87ca', '#43a0bd', '#44b0b0', '#3ac18b', '#33cd7c', '#2dcc79', '#2bcb79', '#28c977', '#27c877', '#2ac978', '#30ce7a']],
    [7.46, ['#3e9bb8', '#47bea3', '#47c799', '#46d08c', '#3fd580', '#33d07c', '#2bcb78', '#28c877', '#2ac979', '#37d081', '#3dd483']],
    [7.48, ['#41aaad', '#4bbfa8', '#51caa9', '#51cfa2', '#42d289', '#31ce79', '#28c973', '#2ac878', '#3acd8b', '#46d491', '#48d590']],
    [7.50, ['#45a3bd', '#4fb1c1', '#54b9c0', '#4ec2ab', '#38c583', '#28c76d', '#26c86c', '#32ca7f', '#48cea0', '#4cd1a0', '#4ad399']],
    [7.52, ['#438fce', '#499acc', '#4da7c3', '#3fb49b', '#2abe6f', '#24c765', '#27c96a', '#2fca75', '#3dcc8e', '#40cd92', '#38cc82']],
    [7.54, ['#397fc9', '#418bc9', '#419db6', '#33ad8b', '#28ba6c', '#25c764', '#26c966', '#29ca6a', '#2cca6e', '#2cca70', '#27c967']],
    [7.56, ['#3377c4', '#3c86c5', '#3d98b2', '#31a688', '#28bb6a', '#25c863', '#24c963', '#25c964', '#25c964', '#25c963', '#24c962']],
    [7.58, ['#3376c5', '#3e83cb', '#3f94b7', '#31a787', '#27c06b', '#24c762', '#24c962', '#24c962', '#24c962', '#24c962', '#24c962']],
    [7.60, ['#387bc9', '#4689d4', '#4496be', '#31ac86', '#26bd67', '#24c562', '#25c962', '#24c962', '#24c962', '#24c962', '#24c962']],
    [7.62, ['#4586d0', '#4a8fd3', '#3f97af', '#2fa57a', '#27b965', '#28c664', '#29c766', '#28c865', '#27c865', '#2ac767', '#26c864']],
    [7.64, ['#5c92d0', '#4f8ec7', '#4c98b1', '#41a886', '#33bd6e', '#3ac172', '#3ac173', '#39c272', '#3bc174', '#3cc175', '#3bc174']],
  ]
  for (const [sv, cols] of waveR) bandR(sv - 0.03, sv - 0.01, cols, 1)
  bandR(7.26, 7.27, waveR[0][1], 0.45)
  bandR(7.63, 7.64, waveR[waveR.length - 1][1], 0.45)
  // right green weave block + blob tail, resampled from the reference (U8.42..8.86 step .02 then .04 to 9.24; sampled V = code V + 0.02)
  const waveBCols = [8.42, 8.44, 8.46, 8.48, 8.5, 8.52, 8.54, 8.56, 8.58, 8.6, 8.62, 8.64, 8.66, 8.68, 8.7, 8.72, 8.74, 8.76, 8.78, 8.8, 8.82, 8.84, 8.86, 8.9, 8.94, 8.98, 9.02, 9.06, 9.1, 9.14, 9.18, 9.22, 9.24]
  const waveBRows: [number, string[]][] = [
    [7.00, ['#b6cdd7', '#b5ccd8', '#a8c1cf', '#8fabbd', '#7c9fb3', '#99b5c4', '#aac1cb', '#a8bfc9', '#a3bccb', '#97bcce', '#8cbbd1', '#81bbd6', '#7cbbda', '#81c1dd', '#79bfe0', '#76b9d8', '#7ebdda', '#85c0df', '#84bad6', '#64b5b5', '#3faf8b', '#27ac71', '#24b870', '#22a56b', '#22ab6e', '#23af6e', '#23ab6d', '#25b370', '#20ba6f', '#21a76c', '#9ea9c2', '#3b7b76', '#2c706a']],
    [7.02, ['#b9cfd7', '#acc5d1', '#97b2c0', '#85a4b3', '#98b6c2', '#a9c0cb', '#a6bdca', '#a0becb', '#91bbd0', '#83bcd6', '#82bed9', '#83c8e7', '#80c9eb', '#80ccef', '#89d6f8', '#7ec6e6', '#7fbfdc', '#88bfe1', '#84b3d9', '#5baaaf', '#2ea57a', '#20b26b', '#26c675', '#26c074', '#26be74', '#24b870', '#24bb73', '#25b872', '#1ec471', '#34bc7d', '#91a5b7', '#387173', '#2e6c6c']],
    [7.04, ['#9abdd5', '#84adce', '#78a1bf', '#97b3be', '#b0c2c7', '#a9bec7', '#9ebcc9', '#90bbce', '#84bfd8', '#87c9e4', '#88d1f0', '#79cef4', '#6fcaf2', '#61c1ec', '#74d2fb', '#90e1ff', '#8accf2', '#7ab5df', '#62afc8', '#3ba996', '#20b071', '#27c977', '#28cb78', '#27c877', '#28cc78', '#23ac6e', '#28ca78', '#29c777', '#22c773', '#30c67e', '#a6a7c5', '#356f72', '#2c6b6a']],
    [7.06, ['#66a0d9', '#5897d7', '#74a7d1', '#a9bec9', '#b0bfc3', '#9dbbca', '#8fb9cd', '#85c0d8', '#88d1f1', '#80d3f6', '#60c1ee', '#41afe4', '#37a9dd', '#27a1da', '#32a8df', '#70cdfc', '#92d6ff', '#6cbde2', '#3ebcb8', '#22b98c', '#24be78', '#26c475', '#27c877', '#27c877', '#28cd79', '#23b771', '#27c877', '#28c978', '#20cb73', '#2dc67d', '#91a4b7', '#3e7578', '#30716e']],
    [7.08, ['#4a95e2', '#569ade', '#88b2d3', '#abbfc7', '#9dbdcb', '#8cbacf', '#85c0db', '#86d5f7', '#5cc4f3', '#38abe0', '#1290ce', '#0e8dcc', '#0286c8', '#0086c8', '#1193d2', '#47ade9', '#6dc5f2', '#52c8cd', '#2bc5a4', '#21ad83', '#22a96e', '#25bf73', '#27ca77', '#27c877', '#27cb79', '#22ad6e', '#26c274', '#28c878', '#20ca73', '#37c582', '#96a1ba', '#3a7575', '#317570']],
    [7.10, ['#4995e0', '#5e9dd7', '#8ab1d0', '#98bccd', '#8ebbcf', '#84bfda', '#8bd8f9', '#4fbff2', '#1897d5', '#1390ce', '#0185c6', '#0185c7', '#0185c7', '#007cc1', '#0b8ece', '#48afea', '#6bc9ef', '#46cbc2', '#29c7a1', '#25b982', '#25b06f', '#27c576', '#27c978', '#27c777', '#27cb79', '#24b56f', '#28cc79', '#28c877', '#1fca72', '#36c681', '#8fa5b4', '#487e80', '#347874']],
    [7.12, ['#3f89d8', '#5999db', '#84afd1', '#8eb9cf', '#86bed5', '#8cd4f3', '#5dc5f6', '#1b99d6', '#4cabda', '#4cacd8', '#2599d1', '#0d8dcb', '#0186c8', '#0083c5', '#0f8dcf', '#4eb4ec', '#69ceea', '#3dcab9', '#2ccb9f', '#26ba7e', '#24b471', '#27c775', '#28cb77', '#27ca78', '#27ce79', '#24b670', '#26c475', '#29cb79', '#1fcb73', '#2fc87d', '#91a6b5', '#3f7c7d', '#2f706f']],
    [7.14, ['#3c83d7', '#619bd7', '#80b1d3', '#84b9d3', '#8bcde8', '#75cff8', '#28a1dd', '#39a4d7', '#acd8ed', '#daeef8', '#79c1e4', '#269ad2', '#0d8dc9', '#007ec2', '#2398d9', '#64c3f5', '#58cdd8', '#32c8b1', '#27c291', '#23ad72', '#22ab6c', '#24bc73', '#28ca77', '#26c777', '#27c977', '#22a86c', '#25be73', '#28ca78', '#20ca74', '#36c280', '#90a3b6', '#447a7e', '#2b6e6a']],
    [7.16, ['#3f85d8', '#5c9bdb', '#75b0d7', '#84c3e0', '#88d3f5', '#53bbeb', '#1b96d2', '#34a2d4', '#94cee9', '#f7fcfe', '#f2fafd', '#8dcbe7', '#2f9dd1', '#0c8aca', '#3da9e7', '#72d0f5', '#43c1c0', '#27bb98', '#22b47a', '#20a469', '#22a86b', '#23af6f', '#24b26e', '#23b26f', '#25bd73', '#21a26a', '#23b270', '#25bc73', '#1cb069', '#30bc7a', '#96a9bb', '#41787a', '#2c726b']],
    [7.18, ['#4185d5', '#559dde', '#70b3db', '#86c9e9', '#79d0f7', '#2ea3db', '#0085c8', '#1893cd', '#45a9d7', '#92cee8', '#f9feff', '#dff2f9', '#3ca1d0', '#1791d3', '#76cbff', '#5cc6d5', '#29b59c', '#26bd88', '#24b773', '#22a769', '#22a168', '#23ac6c', '#25b26e', '#23ac6e', '#26c174', '#22a36a', '#23b06e', '#27bf74', '#1fb56d', '#33bf7e', '#95a6ba', '#3c7677', '#2a6f68']],
    [7.20, ['#3b82d6', '#509ede', '#76b9de', '#85d3f3', '#57bdec', '#0d8fcf', '#0085c7', '#0084c7', '#1292cc', '#44abd8', '#87c8e5', '#69b8dc', '#108bcc', '#65befd', '#75daed', '#31bfa9', '#29c395', '#28c883', '#25bb71', '#24b16e', '#25b770', '#25c376', '#26c878', '#27c275', '#28cd79', '#23b06f', '#26c174', '#27c275', '#22c974', '#30c67d', '#9da4be', '#3e7477', '#306e6d']],
    [7.22, ['#408ad8', '#49a2e6', '#62b5e9', '#82d1f8', '#59beed', '#1495d2', '#0081c6', '#0084c6', '#0085c7', '#1590c9', '#2195cd', '#0d89cb', '#53b3f6', '#7dd7f6', '#3dc9ba', '#2dc5a1', '#29c78b', '#27ce79', '#27c876', '#25bf74', '#25bc72', '#26c175', '#27cc78', '#27c977', '#27ce79', '#25c174', '#26c476', '#28c878', '#21ca74', '#27c977', '#99a9bc', '#41777a', '#2f6d6d']],
    [7.24, ['#3a87d9', '#48a1e5', '#6ebaeb', '#7fcef4', '#49b4e5', '#098ccc', '#0084c7', '#007ec4', '#0082c5', '#0587c8', '#1892d1', '#58b5f7', '#7fd9fb', '#42c9bf', '#30c6a9', '#29c58f', '#27c778', '#27ca76', '#26c678', '#24b671', '#25b16f', '#26bf74', '#27ca78', '#27c777', '#27cc79', '#22ac6e', '#27c375', '#28c978', '#21c973', '#35c681', '#99a5bc', '#347071', '#2a6a68']],
    [7.26, ['#4293e0', '#4ea7e7', '#6bbcea', '#84d5f8', '#62c7f3', '#1d9ad5', '#098dcd', '#1493d3', '#1b96d6', '#39a7e1', '#65c2f5', '#79d6f3', '#3dc8b9', '#2bc5a2', '#28c58f', '#25c776', '#26c973', '#27cb77', '#26c777', '#24b370', '#25b16f', '#26c476', '#27ca78', '#27c977', '#27cc79', '#23ad6e', '#27c977', '#28c878', '#20ca73', '#2fc77e', '#98a7bd', '#3b7376', '#2c6b6a']],
    [7.28, ['#4598e2', '#50a5e4', '#6ebbe6', '#7bc9ee', '#81d9ff', '#67c9fa', '#4fb4e9', '#61bef5', '#64c3f1', '#67cbeb', '#62d2de', '#34c6af', '#2ac49b', '#28c58a', '#26c777', '#26c872', '#27c877', '#27cb78', '#28cc78', '#24b871', '#25b571', '#26c075', '#27c777', '#27c877', '#27cc79', '#23b270', '#28c776', '#28c877', '#20ca73', '#30c67e', '#95a3ba', '#387174', '#2c6a6b']],
    [7.30, ['#3f8fdc', '#4ca1df', '#67b3e4', '#87c9dd', '#7bc5e8', '#89d4ff', '#6ccae9', '#6dcced', '#6ed6e6', '#44c8c2', '#2dc5af', '#27c598', '#28c78d', '#27c979', '#26c873', '#27c877', '#27c777', '#27ca77', '#26c676', '#23a76d', '#20a069', '#26bf75', '#27cb77', '#27c777', '#27cf79', '#22a96d', '#25bf75', '#28c877', '#25c975', '#28c579', '#9fa2c0', '#3f747a', '#266966']],
    [7.32, ['#3c8ad9', '#51a0de', '#67b6dc', '#84c3e3', '#7eb5e1', '#67b7dd', '#4bc6c2', '#35c8b7', '#2cc4ab', '#2ec1af', '#2ac692', '#28c784', '#28c87a', '#26c974', '#27c876', '#27c878', '#27c878', '#27c877', '#26cb7b', '#24c274', '#22ae6f', '#26ca77', '#27c978', '#27c778', '#27ca78', '#24b672', '#27cf79', '#29c87a', '#22c974', '#2fc37f', '#9cacc0', '#43767c', '#2d6d6c']],
    [7.34, ['#3888d9', '#48a1e2', '#79b4e2', '#83b1d7', '#67aecb', '#3fbbb8', '#2ac7a6', '#28c2a4', '#29c598', '#2ac78c', '#29c87c', '#28c877', '#27c878', '#27c878', '#27c878', '#27c878', '#27c878', '#27c778', '#27d37b', '#25bd73', '#23a46e', '#26c176', '#27c978', '#27c778', '#28d27b', '#24b171', '#26c076', '#29c87a', '#24c976', '#1fcb75', '#98a5bb', '#3a7475', '#226762']],
    [7.36, ['#337ad0', '#60a5e4', '#83aedf', '#6ba7c5', '#3fb89f', '#24c98f', '#27c68d', '#28c786', '#27c77f', '#27c876', '#27c876', '#27c877', '#27c977', '#27c977', '#27c977', '#27c877', '#27c877', '#27ca78', '#27c976', '#25b071', '#22ac70', '#26c175', '#27cb77', '#27c778', '#27cc78', '#24ae70', '#27c376', '#2ac978', '#23ca74', '#32c37f', '#8da4b4', '#40767b', '#326e6d']],
    [7.38, ['#377dd9', '#5b9be4', '#6ea5ca', '#44b18e', '#1ec677', '#25c87c', '#27c77a', '#27c877', '#27c876', '#27c875', '#27c877', '#28c877', '#28c977', '#27c977', '#27c977', '#27c977', '#27c877', '#27ca77', '#26c876', '#24c575', '#24b772', '#27c275', '#28cc77', '#27c777', '#27ce78', '#24c173', '#26c276', '#29c977', '#25c875', '#1acb70', '#a3acc6', '#41777a', '#296b68']],
    [7.40, ['#4082d5', '#5892d9', '#4595a1', '#21b569', '#23c970', '#27c877', '#27c876', '#27c876', '#27c877', '#27c877', '#27c877', '#25c777', '#25c777', '#26c977', '#26c777', '#27c877', '#27c977', '#27c977', '#28cd78', '#25bd73', '#23a66b', '#23bf73', '#25c877', '#27c677', '#29ce7a', '#24b36f', '#25c375', '#27c679', '#24c876', '#32c77f', '#8da7b4', '#3a7074', '#2d6c6c']],
    [7.42, ['#3e74e7', '#4c8ddb', '#279583', '#1fc26e', '#27c977', '#28c677', '#28c978', '#27c878', '#26c778', '#24c776', '#26c777', '#29c977', '#1ec376', '#23c877', '#29c877', '#26c876', '#28c878', '#26c978', '#26c879', '#23af6e', '#24b570', '#24c978', '#26c878', '#25c676', '#27cf7b', '#22a56b', '#24c977', '#2eca7b', '#27c777', '#16c872', '#beadd7', '#366b73', '#306d6e']],
    [7.44, ['#4288d5', '#4f9ddd', '#36b690', '#27ce74', '#29cb77', '#2bcb7a', '#29c977', '#26c677', '#20c173', '#2acb76', '#2ece78', '#34d476', '#2ccf79', '#30cd7a', '#38d37c', '#24c774', '#21c570', '#24ca77', '#27cb7b', '#2cc174', '#2bca75', '#30ce7a', '#36d27a', '#25c773', '#1dcc71', '#33c977', '#30cf7c', '#30cf75', '#1cc56c', '#12cd6c', '#96a2ba', '#479882', '#327c6d']],
    [7.46, ['#46ce8c', '#43ca8a', '#48d679', '#45e078', '#37d47c', '#2bcc7b', '#26c674', '#1ac56a', '#30cf7e', '#39d578', '#42d97e', '#43d982', '#49e07a', '#48dc80', '#29ca77', '#25c57b', '#20c76c', '#23cf63', '#37d277', '#44d17a', '#45da82', '#46db82', '#39d875', '#2cc683', '#1fc56d', '#4ddf7f', '#4ae07d', '#33d07a', '#2dc68b', '#43d77b', '#a992cc', '#41d771', '#3da47b']],
    [7.48, ['#46cf8a', '#55d4a4', '#60d8ae', '#50e08d', '#36d57b', '#28c877', '#19c36b', '#2fcd80', '#4ad989', '#4bda8b', '#55db96', '#57dc9e', '#4ade82', '#33d076', '#1cc763', '#35c894', '#54ccc5', '#45d888', '#4be776', '#4ddd8f', '#52e186', '#43da79', '#2ace6a', '#49cab3', '#4ed69e', '#43df7b', '#41dc73', '#4dceae', '#4accaf', '#34de72', '#99a1bd', '#56b98b', '#4a8ca1']],
    [7.50, ['#52b4c0', '#60bcda', '#60c2cb', '#43c491', '#24c767', '#1dc75d', '#2ec87f', '#58cac8', '#58d3b0', '#5ad4b3', '#53d2af', '#3dd483', '#2ecd74', '#22c867', '#21c863', '#39cb8b', '#6ecee9', '#6ad2d3', '#4ee09a', '#2dae73', '#29b161', '#31c96c', '#31cc7d', '#5bcbc9', '#4fd7a8', '#17a650', '#44cb8e', '#6acfe0', '#42d295', '#2fcd71', '#94a3ac', '#67b8da', '#5397aa']],
    [7.52, ['#478cd9', '#58a2dd', '#4bb0ae', '#21bc5e', '#1eca5c', '#1ec958', '#23c85f', '#47cba3', '#4dcbae', '#3bcc8a', '#2cc87c', '#25c869', '#22c961', '#1fc85c', '#32c97d', '#3bca8a', '#3fcd90', '#4ad0a5', '#36ce80', '#20ae5b', '#139845', '#24bc61', '#3ace8b', '#48caa2', '#2dd371', '#13a247', '#35c47e', '#48cda0', '#27cb6a', '#26c565', '#a0a7bf', '#65a1b6', '#3b776f']],
    [7.54, ['#3c7cd3', '#4a99cc', '#34aa8e', '#25b563', '#25c963', '#25c964', '#1bca53', '#22ca5d', '#29c86a', '#1fc958', '#22c95f', '#23c95f', '#23c95f', '#26c965', '#29ca6b', '#2bca6c', '#25c968', '#27c668', '#26d066', '#24c962', '#1fb356', '#1dce56', '#26cb63', '#28c868', '#23ce61', '#1fbc5a', '#24c963', '#22ca5b', '#1acb57', '#2ac566', '#99b3c2', '#427474', '#2d594a']],
    [7.56, ['#3479c8', '#4296c0', '#339586', '#26b465', '#24cb60', '#23ca65', '#24c960', '#22c95d', '#23c960', '#22c95f', '#24c961', '#24c962', '#22c95e', '#24c965', '#21c95c', '#1fc958', '#25c863', '#23cb63', '#25d163', '#20b75c', '#1c874a', '#22c05f', '#20ca5c', '#21c75d', '#25d265', '#20a857', '#21c060', '#23c95f', '#20c95e', '#26ca60', '#9fa5bd', '#34635d', '#1e4c37']],
    [7.58, ['#3471d3', '#4885cf', '#309984', '#25c763', '#23ca62', '#24ca63', '#24c962', '#24c963', '#24c961', '#25c963', '#25c963', '#26c963', '#25c962', '#24c961', '#24c964', '#24c961', '#24c760', '#25c862', '#26cb63', '#23b05a', '#22ba5e', '#24ca65', '#25cb63', '#24c662', '#25d165', '#1fac59', '#23c760', '#28c965', '#1fca5e', '#27c865', '#91a9b6', '#3e5965', '#346d55']],
    [7.60, ['#4b82e6', '#5c8fed', '#35ac8c', '#29be64', '#28c664', '#26ca62', '#26c862', '#24ca62', '#24ca62', '#27ca62', '#24c961', '#29c865', '#28c965', '#25c963', '#2ac966', '#25c963', '#26c763', '#25cd63', '#23ca61', '#24c262', '#1ead57', '#27be62', '#26cd64', '#29c664', '#28cd67', '#25c05f', '#20c05e', '#27ca64', '#24c960', '#19ce5a', '#a0a9c4', '#3b5561', '#3ecc71']],
    [7.62, ['#4b8cf4', '#3f91c6', '#219461', '#11b34b', '#25c863', '#21ca60', '#1fca5e', '#1dca5e', '#1fc960', '#1dca5c', '#1bcb5d', '#1ccb5c', '#17cc59', '#1bca5c', '#22ca5f', '#21ca62', '#1cca5e', '#2aca68', '#19d05b', '#21b95a', '#1ca454', '#0fbf4e', '#25ca65', '#1cca5b', '#1bd55e', '#19a453', '#1dc85d', '#21ca5f', '#18cb58', '#22d061', '#9595b6', '#4db07c', '#3fd274']],
    [7.64, ['#3581d6', '#3c86d5', '#319c82', '#00c644', '#19cb5c', '#20c662', '#16cb5b', '#27c468', '#29c569', '#21c764', '#21c564', '#22c563', '#0fcd56', '#1ec561', '#16cb5a', '#0ccd54', '#1fc662', '#1ccc5f', '#25c364', '#1fad5a', '#2ab266', '#1cca60', '#26c666', '#12c857', '#0dd558', '#1aa755', '#28ca68', '#29c367', '#1fc560', '#19cd5c', '#aa97c8', '#54e18d', '#357259']],
    [7.66, ['#7a9dc1', '#6b9cc0', '#759db1', '#54b887', '#4eb385', '#63ae94', '#4bb683', '#54b589', '#56b58b', '#55b689', '#59b58f', '#64b195', '#57b48b', '#5cb28f', '#61ae93', '#47b47f', '#5caf90', '#50b886', '#4ebd85', '#53ad85', '#52b187', '#5db78f', '#59b28c', '#54b088', '#5ab992', '#5ead8e', '#50b786', '#55b68b', '#5db293', '#4fb881', '#9c9ebe', '#48a978', '#20122d']],
    [7.68, ['#90a1bb', '#95a9b5', '#859fb3', '#aaafc7', '#8eb6b4', '#a09dc0', '#9bacc1', '#84a8ac', '#94a3b9', '#88aab1', '#87aeb0', '#88aab0', '#8cacb4', '#89aeb1', '#a6a5ca', '#92aebb', '#97a8bb', '#a9a4cb', '#82a3a9', '#999fbc', '#86a4ac', '#8aa8b2', '#89aeb1', '#91b1ba', '#a9adcf', '#959eb9', '#85a3ac', '#8ba6b1', '#8aaeb3', '#86a9ad', '#acbdd3', '#35575a', '#191131']],
    [7.70, ['#6b8bb7', '#81a1c3', '#799bb8', '#779ba4', '#83c5ab', '#6d9896', '#8da7b5', '#84c4ae', '#7d97a2', '#86a6ac', '#7aa8a1', '#78969d', '#789a9e', '#74b09f', '#739698', '#82aeaa', '#6eb198', '#899eaf', '#8ab8b3', '#7cafa6', '#909fb3', '#74a39c', '#7f9da3', '#769f9d', '#6d9191', '#73aa9c', '#8fbeb6', '#879dab', '#7997a0', '#73a999', '#8db0b6', '#464d65', '#232e42']],
    [7.72, ['#497bc3', '#5995cc', '#527a92', '#375150', '#49776c', '#2d5152', '#436365', '#44896e', '#2a4b4d', '#4e7673', '#457869', '#3f5e63', '#4e7673', '#437069', '#39545a', '#496f6e', '#356f5d', '#304852', '#4b8273', '#276f50', '#3e5e61', '#488270', '#3e6665', '#4a7a72', '#3c585d', '#346f5d', '#427968', '#436d69', '#406466', '#457b6b', '#475f6c', '#364055', '#293347']],
    [7.74, ['#3672c9', '#3e71a8', '#385c85', '#30495a', '#23313d', '#293349', '#282a45', '#233146', '#1a223a', '#232b42', '#213742', '#1e273e', '#2b414e', '#243545', '#2a3748', '#2e3e4f', '#283a49', '#201e3d', '#2b324b', '#1a2f3c', '#100b2a', '#2a3948', '#132335', '#283d49', '#314250', '#283749', '#1d253b', '#1e223a', '#1c2a3d', '#263f48', '#2e354b', '#283348', '#283449']],
    [7.76, ['#4586e8', '#518cd5', '#325086', '#28354d', '#273449', '#283047', '#29364a', '#273047', '#273046', '#282f46', '#262e45', '#262b45', '#273147', '#263145', '#272f45', '#293347', '#273347', '#283147', '#2b334b', '#2d394b', '#242641', '#242b43', '#282f46', '#283248', '#272f46', '#252742', '#263245', '#283046', '#272a44', '#222a42', '#283046', '#273347', '#293447']],
    [7.78, ['#4b8ae0', '#5e9be5', '#3d597d', '#262f3d', '#262d3a', '#293449', '#2a3347', '#2a3648', '#293448', '#2a3649', '#2a3549', '#293348', '#2a3449', '#293348', '#2a3449', '#2a3449', '#293347', '#2a3448', '#293448', '#2a374a', '#253448', '#262e41', '#2b3749', '#29334a', '#2a3449', '#293648', '#273145', '#29364a', '#2a344a', '#2b354b', '#29374c', '#2c374b', '#2a364a']],
  ]
  const bandB = (y0: number, y1: number, colsB: string[], a: number) => {
    const st: [number, string][] = [[8.405, rxA(colsB[0], 0)]]
    colsB.forEach((c, i) => st.push([waveBCols[i], a >= 1 ? rxA(c, 1) : rxA(c, a)]))
    st.push([9.27, rxA(colsB[colsB.length - 1], 0)])
    R(8.405, y0, 0.865, y1 - y0, HG(8.405, 9.27, st))
  }
  // left-bottom blue block + lavender weave rows, resampled from the reference (U8.10..8.42 step .04; sampled V = code V + 0.02)
  const bandCCols = [8.10, 8.12, 8.14, 8.16, 8.18, 8.20, 8.22, 8.24, 8.26, 8.28, 8.30, 8.32, 8.34, 8.36, 8.38, 8.40, 8.42]
  const bandCRows: [number, string[]][] = [
    [7.28, ['#4b93e3', '#4890e2', '#4991e3', '#4991e3', '#4990e2', '#4a91e3', '#4b93e3', '#4b92e0', '#4286d6', '#3a7dd0', '#3a7dd0', '#3a7dd0', '#3a7dd0', '#3c80d2', '#4086d6', '#4793dd', '#4b9de2']],
    [7.30, ['#4f99e9', '#529ae5', '#4f99ea', '#539ae6', '#4f99e6', '#4f99ea', '#4e9ae9', '#4e96e1', '#3d81d2', '#3879cf', '#387bcf', '#397ccf', '#387cd1', '#387fd2', '#4e91dd', '#4891dc', '#4a98de']],
    [7.32, ['#4d9bf4', '#4f9bf1', '#4d9af6', '#4e9bf2', '#4d9bf2', '#4f9bf1', '#539be9', '#4990dc', '#3879d0', '#3678cd', '#387bce', '#377acf', '#377dd1', '#4e94de', '#4d91dc', '#428ad7', '#4894db']],
    [7.34, ['#4c9bfc', '#4b9afc', '#4a9afd', '#4b9bff', '#4b9bfa', '#4f9df4', '#519de9', '#458fdc', '#3c80d2', '#387ace', '#3879cf', '#377dd0', '#4c91de', '#5095de', '#3d7dd0', '#3e83d3', '#4891da']],
    [7.36, ['#4b9bfe', '#4b9bfe', '#4b9bff', '#4b9bff', '#4a9bff', '#4f9df8', '#539fec', '#4890de', '#3d7fd1', '#3678cf', '#377cd1', '#4991db', '#5095de', '#3f84d5', '#3677cc', '#3c7fd1', '#488cd8']],
    [7.38, ['#4b9bfe', '#4b9bff', '#4b9bff', '#4b9bff', '#499bff', '#4d9af9', '#529bea', '#488ddc', '#397dce', '#347bd0', '#468edb', '#5094df', '#4185d5', '#3a7cd0', '#377ace', '#3e80d2', '#498cd7']],
    [7.40, ['#4b9dfb', '#4b9bff', '#4b96ff', '#4b9bff', '#4999ff', '#4f9bf6', '#58a1e8', '#4c92de', '#377cd2', '#458ada', '#5093e1', '#4283d8', '#3a7bd0', '#397cd0', '#377ace', '#3d7fd2', '#478ad3']],
    [7.42, ['#4ba5ec', '#4ba2f0', '#4a9afd', '#49a1ef', '#499bfe', '#4999fd', '#529ded', '#4989e7', '#4583df', '#5095dd', '#4284d6', '#397fcd', '#3a80ca', '#397ece', '#3678d0', '#3d80d1', '#438ccf']],
    [7.44, ['#4bb8c8', '#4ab5c6', '#48bdb4', '#45a1ec', '#4b99ff', '#4f99fb', '#4c9be1', '#4a99cb', '#4e9ace', '#45a4b7', '#3c98b1', '#3d92b8', '#3d8bc3', '#3a7fcf', '#366fd4', '#3c88ca', '#43a0bd']],
    [7.46, ['#4ccda2', '#4acf97', '#4ebcc1', '#56adf3', '#5da5ff', '#5e9fff', '#51accb', '#4add7c', '#46c88f', '#45d283', '#44d67d', '#45aeaa', '#3f8cc9', '#3978d3', '#326dd2', '#3e9cb8', '#47bea3']],
    [7.48, ['#53ccb1', '#57d6a2', '#60bce4', '#6dbafd', '#67abff', '#57a4f1', '#4ec1ad', '#49cb8f', '#4dda8b', '#54dd98', '#54e38c', '#52bab8', '#4486d6', '#3874d3', '#307bc1', '#41aaad', '#4abfa7']],
    [7.50, ['#5fbce3', '#65c1e3', '#6ec7f4', '#66b2ff', '#569bff', '#4da5dd', '#4faec2', '#54adc2', '#59bbc0', '#69cad8', '#60b8d5', '#5298d8', '#3e7dd1', '#3271c9', '#307ac3', '#45a2be', '#4fb1c1']],
    [7.52, ['#5caafa', '#5ea7ff', '#5ca7ff', '#5096ff', '#4c99fa', '#4e95f3', '#559ae7', '#59a2de', '#4d93d6', '#5394df', '#518bdb', '#407ace', '#3370c6', '#2b6cc2', '#377cce', '#438fce', '#499acc']],
    [7.54, ['#529bfe', '#4f93ff', '#4e92ff', '#4e95ff', '#4b91ff', '#5093f8', '#5592ee', '#4f8cdc', '#4078d0', '#3b72cc', '#3a71ca', '#3471c5', '#2e70c0', '#2b70bf', '#2e6fc3', '#397fc9', '#408bc8']],
    [7.56, ['#4d94fd', '#4b92fd', '#4c92fe', '#4f95ff', '#4b92fd', '#5094f5', '#5799e8', '#4881d6', '#3d73cc', '#3970c9', '#336fc5', '#2f71c2', '#2e73c1', '#2d71c1', '#296cbe', '#3378c4', '#3b86c4']],
    [7.58, ['#4890fa', '#488ffa', '#488ffa', '#4991fc', '#478eff', '#4a92f5', '#589ae9', '#4c88d9', '#3e75cc', '#346ec6', '#3071c2', '#2e74c2', '#3074c2', '#2f73c1', '#2a6ebe', '#3377c6', '#3d83ca']],
    [7.60, ['#448ff6', '#428ff6', '#448ef7', '#438ef6', '#438df9', '#4991f4', '#5394e5', '#4a84d6', '#3975ca', '#3370c3', '#2c71c1', '#2e72c2', '#3074c2', '#2d73c1', '#286dbc', '#387bca', '#4689d3']],
    [7.62, ['#4391f2', '#3d90f5', '#3b8ff9', '#398ef7', '#338efa', '#4193f4', '#579dea', '#4a8bda', '#3274c8', '#2a6ec0', '#2f71c1', '#246ec4', '#2f74c2', '#236bc1', '#1e68c1', '#4586d0', '#498fd1']],
    [7.64, ['#5094e7', '#4893ea', '#3e93f2', '#4794ec', '#3990f2', '#3d90f8', '#5794e4', '#3d85d9', '#3074c7', '#3070c2', '#2c70c2', '#3674c5', '#3774c0', '#3674c3', '#3f7fd0', '#5a91d0', '#508fc7']],
    [7.66, ['#6b9ad5', '#659ad5', '#6a9ad4', '#6c9bd1', '#709cce', '#6e9bd8', '#7f9ecc', '#6890c1', '#5987bd', '#6d8ebc', '#5886bf', '#6087bd', '#5f88bd', '#678dc3', '#7a9dce', '#6e95c3', '#6e99be']],
    [7.68, ['#7f9ec6', '#879ebf', '#8ba0be', '#85a0c2', '#8ca1be', '#8ba0be', '#8da2be', '#9ea6b2', '#849bb7', '#9fa9b8', '#94a2b7', '#8198b8', '#92a2b6', '#8aa2c2', '#8fa1b8', '#7997bc', '#7d9bbb']],
    [7.70, ['#7199cf', '#839dc3', '#7e9fc6', '#7b9dc7', '#769bc9', '#7b9cc9', '#7c9fca', '#83a1c4', '#7593b9', '#6a8db9', '#879ab6', '#7e9dc2', '#8ba9c5', '#829ab8', '#7191bb', '#6c8dbc', '#6d90bc']],
    [7.72, ['#4f8ee6', '#538fe2', '#5692e1', '#528fe2', '#548fe1', '#5b92df', '#629ae0', '#6298d5', '#5081c3', '#3168bb', '#4d7fc4', '#659edc', '#3974c4', '#4b79bd', '#4273be', '#4c7abf', '#5382c0']],
    [7.74, ['#4086f0', '#3883f3', '#3d87f0', '#3583f5', '#3c82f1', '#468eef', '#4f92e9', '#4a86d5', '#326ac1', '#316cc7', '#5697e3', '#3975ca', '#205dc0', '#2661bf', '#2862be', '#356ec3', '#427ac3']],
    [7.76, ['#3e85f1', '#3d85f2', '#3d85f2', '#3a83f3', '#3984f5', '#468def', '#4d8ee4', '#4480d2', '#3670c7', '#5696e1', '#3e78cb', '#2d65c0', '#2c65bf', '#2a63bf', '#255cb9', '#366fc5', '#447ecd']],
    [7.78, ['#3e84ee', '#3e87f6', '#4088f7', '#3d84f2', '#3e86f8', '#488fef', '#5090e1', '#4684d4', '#5797e1', '#407bcd', '#2e66bd', '#2e66bf', '#3268bf', '#2e67bf', '#265db9', '#3c76cb', '#4781d1']],
  ]
  const bandC = (y0: number, y1: number, colsC: string[], a: number) => {
    const st: [number, string][] = [[8.085, rxA(colsC[0], 0)]]
    colsC.forEach((c, i) => st.push([bandCCols[i], a >= 1 ? rxA(c, 1) : rxA(c, a)]))
    st.push([8.45, rxA(colsC[colsC.length - 1], 0)])
    R(8.085, y0, 0.365, y1 - y0, HG(8.085, 8.45, st))
  }
  for (const [sv, colsC] of bandCRows) bandC(sv - 0.03, sv - 0.01, colsC, 1)
  for (const [sv, colsB] of waveBRows) bandB(sv - 0.03, sv - 0.01, colsB, 1)
  bandB(6.95, 6.97, waveBRows[0][1], 0.45)
  // >>> CEN-OVERLAY
  // central mid-right glass, resampled from the reference (U6.40..8.10 step .02; sampled V5.86..7.78 step .02; pulse holdout U7.14..7.52 V6.33..6.83)
const cenCols = [6.40, 6.42, 6.44, 6.46, 6.48, 6.50, 6.52, 6.54, 6.56, 6.58, 6.60, 6.62, 6.64, 6.66, 6.68, 6.70, 6.72, 6.74, 6.76, 6.78, 6.80, 6.82, 6.84, 6.86, 6.88, 6.90, 6.92, 6.94, 6.96, 6.98, 7.00, 7.02, 7.04, 7.06, 7.08, 7.10, 7.12, 7.14, 7.16, 7.18, 7.20, 7.22, 7.24, 7.26, 7.28, 7.30, 7.32, 7.34, 7.36, 7.38, 7.40, 7.42, 7.44, 7.46, 7.48, 7.50, 7.52, 7.54, 7.56, 7.58, 7.60, 7.62, 7.64, 7.66, 7.68, 7.70, 7.72, 7.74, 7.76, 7.78, 7.80, 7.82, 7.84, 7.86, 7.88, 7.90, 7.92, 7.94, 7.96, 7.98, 8.00, 8.02, 8.04, 8.06, 8.08, 8.10]
const cenRows: [number, string[]][] = [
    [5.86, ['#327371', '#367674', '#357673', '#317270', '#30716f', '#30716f', '#30716f', '#31716f', '#317170', '#30716f', '#31716f', '#317270', '#30716f', '#317270', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#317170', '#317170', '#30716f', '#317270', '#317170', '#31716f', '#317270', '#30716f', '#30716f', '#30716f', '#30716f', '#31716f', '#31716f', '#30736f', '#2f756e', '#317470', '#387371', '#587475', '#907276', '#bd6a71', '#c16269', '#c55e64', '#cb5d63', '#c45e64', '#c65e64', '#cb5d63', '#c75e64', '#c85e64', '#cb5d63', '#c75e65', '#c65f64', '#c36566', '#a07d71', '#8c8f7a', '#85957d', '#73a183', '#7b9f84', '#819e84', '#7ea084', '#829d82', '#819e83', '#7da084', '#7e9f83', '#819d83', '#78a486', '#819e83', '#829d84', '#79a386', '#839c83', '#7da085', '#7d9f84', '#7f9e84', '#829b83', '#8e9180', '#a37a77', '#b56d73', '#bf6b73', '#b76a71', '#ba6c73', '#bd6c73', '#b56b71', '#b16c72', '#b46c73', '#b66c72', '#b76c72', '#bd6c73', '#b46b71']],
    [5.88, ['#3c7978', '#3d7979', '#3b7777', '#347372', '#387575', '#367474', '#347372', '#377474', '#347372', '#347372', '#387575', '#397575', '#387575', '#397676', '#397575', '#357373', '#397576', '#357373', '#357373', '#377474', '#347372', '#367474', '#387576', '#397576', '#387575', '#3a7676', '#377574', '#377574', '#397675', '#347372', '#377474', '#377474', '#347572', '#377874', '#3b7877', '#447979', '#63787a', '#9b757b', '#ba6f76', '#bf6970', '#c4636b', '#cb5f66', '#c2636a', '#c56168', '#ca6168', '#c2636a', '#c5636b', '#c7636a', '#c3646b', '#c4666c', '#bc6e6e', '#918e7d', '#5db48d', '#4bc191', '#42c794', '#45c795', '#4dc293', '#49c493', '#50bf91', '#4fc192', '#4cc292', '#4fc092', '#4cc293', '#4bc293', '#48c594', '#4bc494', '#42ca96', '#49c494', '#4bc393', '#49c394', '#52bd91', '#5ab790', '#6d9f86', '#7e7f7b', '#877579', '#91747a', '#837276', '#8b7479', '#91747a', '#867378', '#91757a', '#98757b', '#94757a', '#8d757a', '#8f757b', '#867378']],
    [5.90, ['#407b7a', '#3e7c7b', '#3c7776', '#427a7d', '#3b7a7a', '#4a7e82', '#2b736f', '#3f7b77', '#3b797a', '#206f65', '#427d7c', '#357975', '#337572', '#457b80', '#3a7978', '#3c7779', '#477e81', '#377777', '#367474', '#3e7d7c', '#267069', '#367774', '#357776', '#317372', '#3f7b79', '#3c7978', '#447b7f', '#397b77', '#497e83', '#367977', '#32736e', '#477d81', '#1c7065', '#377c75', '#40817e', '#1a7d73', '#507e7f', '#9f7e84', '#bf7883', '#be727b', '#c66971', '#d66068', '#c7626d', '#d66167', '#db5c63', '#c56469', '#d46268', '#cb636b', '#c5636e', '#d26673', '#cc656e', '#a87b79', '#4dbe9b', '#13e49e', '#2ed297', '#16e19d', '#0be799', '#2cd398', '#15df9b', '#27d89b', '#23d899', '#20da9b', '#32d099', '#1cda97', '#29d49b', '#21dd99', '#11e199', '#22db9c', '#1ade99', '#16dc9c', '#28d99c', '#31d49a', '#4aa786', '#4f8479', '#4e797b', '#738084', '#2a746d', '#337777', '#637e7b', '#087066', '#5a7d7e', '#747978', '#417876', '#687c7e', '#547d7d', '#5a787b']],
    [5.92, ['#738b9e', '#7f97ac', '#699099', '#7890a3', '#6e929c', '#7993a4', '#808fa8', '#7495a0', '#9298b8', '#6d8d9b', '#7d99a7', '#8194a9', '#6a8d99', '#7a94a5', '#6e8f9e', '#718f9e', '#7693a2', '#7a92a4', '#7890a1', '#869aae', '#7991a3', '#758fa1', '#8098a9', '#6b909b', '#7790a3', '#6b929c', '#7390a0', '#72909e', '#6f929e', '#8893af', '#6d8f9a', '#8f99b5', '#7991a3', '#6b9699', '#919eb4', '#628f98', '#6791a1', '#9593a4', '#ae8a9c', '#aa8c9f', '#a88d9e', '#a292a5', '#a191a1', '#9f98aa', '#a78fa0', '#a491a0', '#aa8fa0', '#aa899b', '#a88e9a', '#b98196', '#af8a9f', '#85a1a0', '#3ad0a4', '#2bd99a', '#47c199', '#59b3a1', '#3bc99a', '#43c598', '#46c39e', '#3cca9a', '#49bf9b', '#42c59e', '#46c7a0', '#46be97', '#47c8a7', '#49c59f', '#40c59a', '#48c5a4', '#42c39c', '#3cc79e', '#37d79e', '#2bdb99', '#47b797', '#5d979b', '#748d9b', '#8797ac', '#7a90a5', '#7292a2', '#9c9db9', '#658e9b', '#6794a6', '#879aaa', '#538c96', '#7b94a6', '#6d919b', '#708aa4']],
    [5.94, ['#a59cc2', '#95a7bb', '#9ba4be', '#80a3ac', '#97a7b9', '#84a4ad', '#93a3b7', '#8ca6b3', '#8da5b4', '#a29dc1', '#8da7b5', '#aca4c8', '#9ca0bf', '#91a8b7', '#94a4b8', '#8aa3b1', '#8ea6b4', '#8ba4b3', '#8ea0b5', '#8ba4b2', '#9ea3c0', '#8e9fb5', '#a1a8c4', '#aaa4c8', '#8fa4b3', '#9fa8bf', '#85a3ae', '#91a4b6', '#89a6b1', '#8ba1b2', '#95a0b8', '#80a5ad', '#a6a1c5', '#8ea3b5', '#a5a9c4', '#af9ac9', '#7fa8b2', '#80afc1', '#93a2af', '#979eb2', '#9b9db1', '#9a9eb1', '#989eb1', '#95a2b7', '#8da6bd', '#91a4b8', '#7fb6ce', '#8ea6bb', '#8ca8bb', '#92a3b7', '#9c9aad', '#85a1a6', '#58b893', '#24de9a', '#34d19e', '#61afaa', '#6ba5a7', '#61b3a1', '#69b4b9', '#5eaea0', '#5fada2', '#5faca4', '#5cae9e', '#5eab9c', '#5faea1', '#5cb0a3', '#64a698', '#68a8a7', '#5bafa6', '#4cbe9b', '#31d799', '#39db9f', '#6ebfb2', '#88a1b5', '#94a3b8', '#8ca8b3', '#959eb9', '#8ba5b3', '#96a6bb', '#ac9cc6', '#8da6b5', '#bcabd5', '#9d9dbe', '#91a7b8', '#a3a5c4', '#8d9db5']],
    [5.96, ['#73b4a8', '#54b893', '#66b5a1', '#6db2a1', '#5fb79b', '#62b99e', '#5bb598', '#60b89b', '#53ba94', '#62b29d', '#54b895', '#53b697', '#6cb1a3', '#59b998', '#65b49e', '#67b4a0', '#62b79b', '#5bb59a', '#62b49b', '#54b894', '#5ab698', '#5fb59d', '#47ba8f', '#6ab3a4', '#60b49c', '#5ab89b', '#70afa6', '#62b39c', '#61b79f', '#5bb59a', '#61b59c', '#50bb93', '#5bb699', '#64bd9e', '#46c48e', '#64b3a3', '#5eb79c', '#60b699', '#929b9e', '#b5838f', '#b7828a', '#b6808d', '#b87c86', '#be7882', '#b4818e', '#c0747e', '#b6808c', '#b08692', '#ba7c85', '#b3899b', '#c27a94', '#a18684', '#55b78c', '#34d399', '#3bca97', '#5eb297', '#799791', '#737a70', '#728986', '#768a86', '#70857c', '#758d8f', '#718b83', '#738881', '#708988', '#6f8a82', '#7d8680', '#759793', '#4fb296', '#32c78e', '#29d794', '#24d996', '#56c5a8', '#6fb4a8', '#65b9a1', '#64b79c', '#5fb49c', '#5fb79c', '#4ebb91', '#64b09f', '#51b893', '#51b794', '#71aea7', '#55b894', '#6bb4a5', '#73b3a7']],
    [5.98, ['#2fc67f', '#1fc974', '#11cb6e', '#3ac286', '#1bcb73', '#2ec47f', '#35c481', '#2dc57e', '#2ec57d', '#2ec480', '#25c77b', '#1cca71', '#2ec47e', '#1ecb73', '#21c976', '#30c380', '#20cb73', '#31c37f', '#33c380', '#2bc57b', '#2cc47c', '#34c480', '#10cd6d', '#29c57b', '#2bc67c', '#06cf6a', '#36c281', '#25c977', '#26c679', '#38c283', '#2cc57d', '#32c880', '#2ec77d', '#2db178', '#19cf72', '#1ecf78', '#31be7c', '#7e9370', '#bc7980', '#d86163', '#d76065', '#cc6972', '#d96064', '#d56167', '#cf666d', '#e1585a', '#d95c5f', '#d36368', '#e45654', '#da6169', '#e15e73', '#a77973', '#50ba8e', '#26da9a', '#3ec494', '#779985', '#8a8a7e', '#757466', '#756a60', '#757c6f', '#78665a', '#76756a', '#777669', '#766d63', '#717a70', '#7b766a', '#83867c', '#68aa94', '#35c08a', '#32cc8e', '#2ed497', '#22d995', '#24d489', '#32c984', '#25cc79', '#30c57e', '#33c381', '#33c480', '#2bc47b', '#2ec47d', '#2ec57c', '#12cc6e', '#32c27f', '#1fcd75', '#12cb6f', '#30c381']],
    [6.00, ['#23ca76', '#29c97a', '#16cc6e', '#29c879', '#20ca73', '#19c96f', '#2ec77c', '#1ccb72', '#2ac877', '#27c878', '#21c875', '#2cc879', '#24c876', '#24c974', '#22c974', '#20c974', '#21ca74', '#23c975', '#25c877', '#22c974', '#28c878', '#2ac978', '#25c877', '#28c876', '#2ac87a', '#18cc6f', '#23c974', '#23ca77', '#17cd6f', '#2cc678', '#20cb74', '#24d175', '#29b572', '#1fa468', '#32bc79', '#1acd75', '#04d475', '#749677', '#cc6c7b', '#d0676a', '#df5a5c', '#db5e62', '#de5b5e', '#da5d62', '#db6265', '#db5e60', '#db5e61', '#de6269', '#e25a60', '#e9565e', '#ea5462', '#a07d75', '#52ba8e', '#3ec993', '#3dc592', '#68a688', '#888a7a', '#7c7f72', '#757467', '#787868', '#767667', '#787264', '#77776a', '#737062', '#757264', '#89806d', '#849d8a', '#33b99e', '#32c489', '#34cb89', '#36d099', '#33d69d', '#28d48a', '#26d17b', '#21cd74', '#21ca72', '#27c878', '#22c974', '#25c877', '#26c976', '#2ac779', '#24c876', '#25c875', '#2ac979', '#13cc6b', '#1ec973']],
    [6.02, ['#26ca77', '#2bc878', '#28c878', '#27c876', '#2ac878', '#26c876', '#27c877', '#27c878', '#25c875', '#29c875', '#26c876', '#26c876', '#28c876', '#26c878', '#29c978', '#27c978', '#26c876', '#27c876', '#26c876', '#26c876', '#26c876', '#26c876', '#27c877', '#27c877', '#2ac879', '#27c877', '#26c876', '#29c876', '#26c876', '#26c976', '#28cb78', '#25c274', '#24b170', '#25ba72', '#2ac776', '#29c978', '#00d975', '#45b27a', '#af7a76', '#d76265', '#dc5f63', '#db5e62', '#db5e62', '#da5f62', '#da5f62', '#db5e62', '#de5d62', '#e15c65', '#dc5d66', '#e75961', '#ff4057', '#c56368', '#55b48c', '#1ce4a0', '#41c694', '#73a186', '#828979', '#7d796a', '#777163', '#787466', '#787367', '#787264', '#787465', '#767367', '#827968', '#979082', '#3ea7a7', '#23b7a0', '#2ec08d', '#2fca8b', '#33d298', '#38d49e', '#2ed38f', '#2ad07e', '#29cb78', '#25c876', '#27c876', '#26c876', '#26c976', '#27c877', '#26c876', '#27c877', '#26c877', '#2ac878', '#27c877', '#25c977']],
    [6.04, ['#27ca77', '#27c877', '#27c877', '#27c877', '#27c878', '#27c878', '#27c979', '#27c975', '#26c976', '#26c876', '#27c875', '#27c878', '#27c872', '#27c873', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c677', '#27ce79', '#28cc78', '#26c174', '#26b470', '#2bbb74', '#18d077', '#16c977', '#709a7c', '#d8667d', '#d7646b', '#d95f63', '#da5f63', '#da5f63', '#d96063', '#d95f63', '#dc5e63', '#e05b63', '#e15a61', '#dd5d62', '#e05c64', '#ea525e', '#ad7170', '#36c695', '#1ae39e', '#47bf90', '#749e83', '#8b8477', '#7f796a', '#7a7365', '#797264', '#797264', '#787061', '#787465', '#7c7969', '#9a866c', '#619494', '#22a9ba', '#30b6a0', '#30c28a', '#31cd8a', '#34d399', '#35d49c', '#2ed38d', '#29d07c', '#27ca78', '#27c877', '#27c877', '#27c878', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977']],
    [6.06, ['#27cb77', '#27c877', '#27c877', '#27c878', '#27c877', '#27c877', '#27c973', '#26c976', '#27c777', '#27c77c', '#28c87f', '#28c781', '#28c77e', '#26c872', '#27c977', '#27c978', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c978', '#26c776', '#1fb06e', '#24ad6e', '#2dc776', '#2ac777', '#19c878', '#56a579', '#ba7677', '#dd5f69', '#da5e63', '#da5f63', '#d96063', '#d95f63', '#db5e63', '#de5b63', '#e25962', '#e05b62', '#df5a63', '#e35860', '#f14b5b', '#be6768', '#3cc692', '#22df9f', '#49c192', '#77a085', '#828d79', '#7d7769', '#787163', '#787063', '#787061', '#7a7265', '#7d7c6e', '#7f8d7e', '#9c866f', '#85a098', '#42afad', '#30b896', '#2fc18a', '#32cd8d', '#33d296', '#33d39a', '#30d390', '#2ad080', '#27ca79', '#27c777', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977']],
    [6.08, ['#27ca77', '#27c877', '#27c878', '#28c878', '#26c877', '#27ca71', '#28c878', '#28c680', '#2cc68f', '#2cc68b', '#28c592', '#2cc692', '#27c587', '#28c786', '#29c77a', '#28c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cc79', '#27ce76', '#25b370', '#27bc74', '#2ac676', '#15d477', '#24c377', '#64a07a', '#b77775', '#d56267', '#dd5c5d', '#da5f63', '#d95f63', '#da5e63', '#de5c63', '#e15a62', '#e25962', '#df5962', '#dd5a62', '#df5c62', '#e94f5e', '#bf6268', '#50b78e', '#1ce2a2', '#39c992', '#729f82', '#858474', '#7d776a', '#786f62', '#786f61', '#797263', '#7e7869', '#879082', '#7c7a6d', '#85806b', '#72a4a2', '#2caac3', '#28b3a1', '#33c285', '#2fcd8c', '#33d299', '#34d39a', '#31d28f', '#2bcf7f', '#28c976', '#27c777', '#27c877', '#27c877', '#27c877', '#27c878', '#27c878', '#27c876', '#27c876', '#27c876', '#27c875', '#27c974']],
    [6.10, ['#27c878', '#27c878', '#28c877', '#28c873', '#28c876', '#27c77b', '#29c490', '#28c396', '#1ec09d', '#22c297', '#2dc3a6', '#2fc5a7', '#2dc698', '#23c688', '#28c787', '#28c873', '#27c874', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c476', '#27cb78', '#27ce79', '#22b270', '#26b370', '#2cc175', '#26c877', '#24c379', '#64a179', '#ba7676', '#de606c', '#d96065', '#d95f63', '#da5f63', '#df5c63', '#e25a62', '#e05961', '#e05961', '#e25962', '#dd5a63', '#dd5d63', '#e35662', '#b86a6a', '#50ba8e', '#1ee19b', '#44c591', '#849381', '#8b8476', '#7b786b', '#767065', '#787161', '#7e7463', '#8a9181', '#7c8377', '#71776b', '#91866d', '#829d8c', '#2aa3b4', '#28b79e', '#30c38b', '#31cd8f', '#34d199', '#34d397', '#2ed38b', '#2acf7d', '#28ca79', '#27c978', '#27c877', '#27c877', '#27c878', '#28c879', '#27c876', '#28c876', '#27c976', '#28c976', '#27c77a', '#28c875']],
    [6.12, ['#27c97a', '#27c878', '#28ca6f', '#29c879', '#20c583', '#21c48f', '#24c39d', '#2ac4a4', '#31c3b3', '#30c7a9', '#41c9bc', '#36c5b8', '#30c4ac', '#2ec69d', '#29c68c', '#29c781', '#26c876', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cb79', '#26c676', '#20a168', '#22a16a', '#27c475', '#14d277', '#2bc177', '#62a47a', '#b37876', '#d1666b', '#db5f62', '#d95d63', '#dd5d63', '#e15a62', '#e05961', '#e05961', '#df5960', '#e05a62', '#d95e66', '#e45762', '#f44756', '#b96c6b', '#5bb28c', '#24dca0', '#3acaa1', '#74a193', '#828d82', '#747b75', '#757367', '#797769', '#898e7e', '#838676', '#727466', '#747162', '#838573', '#85a295', '#41b5be', '#2dbca0', '#2ec383', '#30ca98', '#34d19d', '#32d39a', '#2fd18c', '#2bce80', '#27ca7a', '#27c877', '#27c878', '#27c879', '#27c876', '#28c874', '#26c873', '#28c87a', '#2ac77e', '#28c683', '#28c589', '#29c68b']],
    [6.14, ['#26c978', '#28ca68', '#25c778', '#1ec291', '#19c28f', '#36c9b0', '#51cbc9', '#65cee4', '#90e0ff', '#68d0e5', '#64d1e1', '#5ecfd7', '#41c7c1', '#32c1b3', '#2bc696', '#27c781', '#26c879', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca78', '#26d77d', '#25be73', '#27b570', '#30c877', '#1dce76', '#0fcf78', '#6c9c79', '#c07075', '#d3676c', '#d95f64', '#de5b62', '#e15a62', '#e15861', '#e05861', '#df5961', '#e15961', '#e05a63', '#df5a62', '#f24f56', '#dd5762', '#a27a7a', '#54b39b', '#1fd4aa', '#34c5ae', '#5ba7a4', '#6c8d8f', '#6a8284', '#6f8082', '#829388', '#7f897c', '#757366', '#747063', '#747b6f', '#7f887c', '#60a2a4', '#25aece', '#16b4b9', '#2fc19e', '#2cc7a3', '#33cea9', '#34d1a0', '#2fd28f', '#2bcf81', '#28cb76', '#27c976', '#27c877', '#26c975', '#27c96b', '#25c87a', '#29c681', '#27c491', '#22c390', '#27c59b', '#2dc5a1', '#25c59b']],
    [6.16, ['#27cc6c', '#24c775', '#1ec199', '#24c49f', '#4fd0c6', '#71d2ea', '#68caf0', '#46b2e6', '#5abef5', '#73c9ff', '#58bfe8', '#67cfe4', '#4dcdc7', '#31c5ae', '#29c696', '#28c781', '#26c875', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27cb78', '#27ce79', '#21a76d', '#21a76b', '#29c175', '#18cf77', '#20c278', '#7c947b', '#aa7e76', '#d3666b', '#df5d63', '#e15a62', '#e4565e', '#e05861', '#e05861', '#e2565f', '#e1575f', '#e3565f', '#ec5255', '#d65d6a', '#ba677a', '#89838d', '#48b9ad', '#30ceb7', '#4bc4c2', '#65afb8', '#69939c', '#668a90', '#719ba0', '#779490', '#74786c', '#737569', '#6c7c79', '#658486', '#65959b', '#63a6b6', '#46b6c8', '#25b5b8', '#26bba1', '#37c7b4', '#36cdbf', '#35d0af', '#2ed28f', '#2bcf80', '#28ca7a', '#26c978', '#26c973', '#28c96e', '#28c885', '#23c58e', '#22c296', '#24c3a4', '#21c1a0', '#39c9b8', '#3ac4b9', '#30c4b1']],
    [6.18, ['#1fc76f', '#21c09c', '#34c6ae', '#60d3d4', '#7ed6fc', '#46b1ec', '#1c9ad7', '#038acc', '#018bcc', '#2aa5df', '#65c3fa', '#71cff3', '#3cc9bb', '#23c2a1', '#2dc598', '#28c77e', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27ca78', '#27c575', '#24b871', '#23ae70', '#31c176', '#0bd577', '#00da76', '#5da479', '#b77775', '#d6626b', '#e05c65', '#dd5c65', '#dd5b64', '#e25a63', '#d95d66', '#e1555e', '#e55960', '#df5c65', '#c46072', '#aa788e', '#b56589', '#8b96ae', '#4dced7', '#5fd5e0', '#65c9e0', '#76c3db', '#72a8bc', '#6998a1', '#6b9296', '#6c817f', '#707e7b', '#677d7b', '#5e868d', '#638f99', '#7ab3c4', '#65bfdb', '#68c7e9', '#65d1e5', '#3dc1bb', '#2fc4ae', '#3ecdbe', '#3acfbd', '#31cfa0', '#2cce84', '#28ca78', '#29c877', '#29c975', '#22c586', '#29c49e', '#2dc4a5', '#37c5b7', '#5ed0d9', '#60d2d9', '#62cde0', '#5ecee2', '#48cace']],
    [6.20, ['#1ac195', '#3bc8b7', '#5dcfd5', '#77d1f6', '#239fde', '#0087ca', '#007bc3', '#0083c7', '#0083c6', '#0083c3', '#34aae4', '#98ddff', '#58cdd8', '#28c2ab', '#29c499', '#28c87e', '#27c875', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27cc78', '#25c576', '#25ad6f', '#35be75', '#24ca77', '#0bcd78', '#6e9c7d', '#c77078', '#dc656f', '#d4646a', '#d4656d', '#d4656d', '#d3626a', '#d06b75', '#de6468', '#cf6b73', '#b77381', '#a17890', '#9893b1', '#99a5c4', '#8bd3f5', '#76d3f7', '#5cc5e9', '#62c7f4', '#70c6ee', '#80caeb', '#72adbe', '#618a94', '#608c99', '#607f80', '#5b8187', '#669dae', '#78bad5', '#81d4f7', '#6ac5f2', '#57bde8', '#84daff', '#7cdcf2', '#40cbc5', '#26c8af', '#33cdb2', '#31ce9b', '#2dce82', '#2acb74', '#29c77f', '#1cc280', '#25c49c', '#35c4b2', '#5ed3d3', '#7dd9f7', '#79d4f9', '#6bccf3', '#62c3f5', '#8fd7ff', '#7cd6ff']],
    [6.22, ['#32c9ae', '#63d2db', '#6bceef', '#1497da', '#0086c6', '#259dd2', '#0089ca', '#007bc4', '#007ec6', '#007bc0', '#1b98de', '#6dc5fb', '#4dc9c9', '#28c1a6', '#28c58d', '#25c873', '#26c873', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cc78', '#27ce7a', '#23b26f', '#29a369', '#29c876', '#00d977', '#10ca79', '#87927e', '#ce7785', '#c9696f', '#c46a71', '#c86a75', '#c76870', '#c0666c', '#d56c6e', '#ba6b76', '#ab6472', '#9d8095', '#89a1bf', '#90c2e4', '#81e2ff', '#3fb3e7', '#49b5ea', '#31a3dc', '#3caee8', '#56c2f8', '#71c9f3', '#76b2c9', '#5a9cb5', '#498b9c', '#588790', '#7bb7d0', '#7acbef', '#6ccfff', '#47b7ea', '#38ade3', '#3cace8', '#46b3e4', '#82d8ff', '#76daef', '#3bccc1', '#2bcaba', '#31cfa8', '#2cd376', '#29ca7f', '#16c17f', '#20c494', '#48ccc0', '#6fd3e9', '#7ad3fa', '#43b1e5', '#2da5dd', '#2ca3db', '#289fdf', '#68bdff', '#93d5ff']],
    [6.24, ['#63dad7', '#76d3f8', '#139bdb', '#0086c6', '#c0e6f4', '#81c9e5', '#1a9ed5', '#008dcd', '#0077c0', '#0072bd', '#3ea8ee', '#72ccf6', '#42c8c1', '#26c3a2', '#29c881', '#25c972', '#25c873', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27cb77', '#27c775', '#26b170', '#29c175', '#10ce76', '#20c377', '#4cab78', '#a77771', '#c96a74', '#b45c60', '#bd6167', '#bd6a72', '#ba6269', '#c76567', '#ba7077', '#a76675', '#987288', '#95afc8', '#72ccf4', '#3dbaef', '#109bd7', '#007dc1', '#038bcb', '#038bcb', '#0c91d2', '#39afe6', '#73c6eb', '#67b3d1', '#4792ab', '#518fa4', '#8ccae3', '#75daff', '#29a9e1', '#078ed1', '#038ccb', '#007ec1', '#008dcf', '#2ea1e3', '#56b9ed', '#6acdeb', '#49cdce', '#35cebb', '#30d2a0', '#2ccf88', '#15c27f', '#1cc493', '#61d7d2', '#6dccf7', '#53bbf1', '#1090d0', '#0085cb', '#078ccc', '#0189c8', '#0089c6', '#3ca9f0', '#82d2ff']],
    [6.26, ['#8bddff', '#32a6eb', '#0074be', '#bfe7f3', '#ddf0f9', '#c4e3f2', '#8bcee9', '#3daeda', '#0081c0', '#0081cc', '#6ac2fb', '#5fccda', '#2bc6a5', '#27c48f', '#26c977', '#25c974', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cb78', '#28cb79', '#29bb74', '#1cb66f', '#26bb74', '#639f77', '#b57477', '#d26475', '#c5777d', '#bd6a70', '#be6a70', '#c27379', '#c1656a', '#c56e71', '#ac6f7d', '#98778b', '#96aec6', '#71d2fd', '#21a5e1', '#0a93cf', '#0071be', '#0085c6', '#0080c2', '#0081c4', '#028dcc', '#40b0e6', '#67c3f1', '#57abcc', '#4d98b5', '#8acbe9', '#73deff', '#0087cc', '#1091ce', '#007fc3', '#0082c5', '#007abf', '#0070b9', '#1095d4', '#59b9f0', '#60cae6', '#44ceca', '#2fceb0', '#31d09a', '#1ecd84', '#1cc58f', '#63d7d4', '#77d0ff', '#1797d9', '#0689cc', '#0e8fcb', '#007fc4', '#0080c4', '#0289cb', '#0084c6', '#3fa9f2', '#96d6ff']],
    [6.28, ['#6cc6ff', '#0080c8', '#229dd2', '#73bfe3', '#c7e5f4', '#dbeef8', '#e9f8fd', '#88cbe3', '#0080bf', '#45adea', '#6acbed', '#43c8ba', '#2bc3a3', '#27c783', '#26c875', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#28ca77', '#28c677', '#25a96e', '#1bb26d', '#33b676', '#83937a', '#d56777', '#d46871', '#cd6e73', '#cc6b71', '#d06a70', '#cf737a', '#d66467', '#c5696e', '#a47689', '#99a9c2', '#77d7ff', '#0e9ad9', '#2d9fd4', '#8acce8', '#22a5d6', '#006fbc', '#0085c8', '#0072bb', '#0071b9', '#47bdf5', '#63c4ef', '#52a7c9', '#79c0df', '#81e3ff', '#0070bf', '#4aacd9', '#4faeda', '#1d9ad1', '#0089ca', '#0087c8', '#007bc0', '#0e91d2', '#59bcee', '#68cfeb', '#39cbc2', '#37ceae', '#30cda2', '#1ec699', '#54d0c7', '#74cefa', '#0890d5', '#5cb6df', '#51b5dd', '#0b93cd', '#1c98d1', '#0286c7', '#007bc0', '#007fba', '#46a9f7', '#7ecdff']],
    [6.30, ['#1d9ae0', '#0078c1', '#0391cc', '#209cd2', '#66b7e0', '#ebfaff', '#e2f5f9', '#4dacd3', '#38a1dc', '#60c0ee', '#5ecdd8', '#33c5b4', '#29c593', '#26c876', '#27c875', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#28c977', '#2bd27a', '#24b770', '#15c272', '#32bc77', '#9b877a', '#c76f72', '#d1676c', '#d46469', '#d56469', '#d66368', '#d2666b', '#c26f7a', '#a88297', '#8f9ebd', '#6fb4dd', '#47ace0', '#50addc', '#7ec1e3', '#a1d2ea', '#8fc9e6', '#4fa9d7', '#1c90cc', '#0f8bca', '#259bd7', '#4db5e6', '#5ebae3', '#67bee4', '#98ebff', '#007eca', '#3aa7d7', '#afdbed', '#bde1f2', '#58b6df', '#149bd2', '#0086c5', '#006eb7', '#1f9adb', '#78cafe', '#50ccd2', '#35ccb8', '#36d0b0', '#25c6a4', '#40cbb9', '#73d7ec', '#2ba4e2', '#1392d0', '#bde5f3', '#ffffff', '#89d1ea', '#0690ce', '#1599d4', '#007bbb', '#0082c5', '#5bb5fa', '#72cefd']],
    [6.32, ['#048dd5', '#0079c1', '#007ac2', '#0b93ce', '#2ea5d6', '#75c1e1', '#50aad1', '#39a2d9', '#50b2eb', '#6acded', '#3dc7c2', '#21c297', '#26c878', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#28cc79', '#2bca78', '#21a86d', '#11ae6c', '#43aa74', '#b2767b', '#c66f6e', '#d56865', '#d96661', '#d96164', '#d96064', '#cf666d', '#b47788', '#9d8fa9', '#83acd0', '#5ab2e2', '#3fa6da', '#59afdb', '#91cae7', '#add8ed', '#b1d9ee', '#93cbe7', '#4ea9d8', '#1e95d0', '#37a8e0', '#57bbe9', '#64bfe7', '#66c1eb', '#33abe7', '#048ecf', '#68bde1', '#b9e2f0', '#e1edf9', '#ceeaf6', '#6fc3e5', '#1094ca', '#0082c3', '#46b1ec', '#73cff0', '#3ccac1', '#35ccb3', '#2eccb1', '#2bcaad', '#5ad5d2', '#6ecdf5', '#39a4db', '#3ca6d5', '#57b4db', '#ffffff', '#ffffff', '#afe3f5', '#3fadd8', '#0084c0', '#2199d8', '#79c9ff', '#5fcfe9']],
    [6.34, ['#0083ce', '#0085c8', '#0080c6', '#0076bf', '#0089c6', '#0077b9', '#30a0da', '#4fb2eb', '#6ac9f1', '#48cac8', '#1fc299', '#25c77d', '#26c875', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c978', '#2bca77', '#2bad6f', '#00b866', '#25c478', '#8f7289', '#c87867', '#db7459', '#df7156', '#dd695b', '#d66366', '#c26e7a', '#a97f93', '#939bb8', '#73b6df', '#3ba5db', '#2898d1', '#3ea2d4', '#6bb8de', '#9acee9', '#acd7ed', '#a2d2eb', '#58afdb', '#31a2da', '#4cb6e8', '#61bfe8', '#65bee4', '#55b6e6', '#21a0dc', '#007ac2', '#169ad1', '#84cce8', '#c3e6f3', '#ffffff', '#b9e2f2', '#2c9ccd', '#1895d2', '#76c9ff', '#63cdde', '#2bc5ad', '#33cbb1', '#26caab', '#39cebc', '#7fddf6', '#4bb3e9', '#007fc4', '#2c9cd2', '#279ed2', '#40acd9', '#ffffff', '#ffffff', '#56b3d5', '#0082c6', '#5ebdf9', '#7ed9fa', '#23c3ad']],
    [6.36, ['#2da2e4', '#0085c6', '#0083c5', '#007abf', '#0077bf', '#37a7e5', '#5fc1ec', '#66cbe7', '#47cbc6', '#1ec298', '#25c782', '#25c878', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#25c978', '#2bd07a', '#29c174', '#00c06c', '#0fc083', '#83708a', '#d38856', '#e58c45', '#e58547', '#df7654', '#d17167', '#b87783', '#a08aa2', '#86acce', '#5eb7e5', '#2297d3', '#0e8aca', '#2194ce', '#3ca1d3', '#67b5dd', '#8dc8e6', '#68b6de', '#3aa4d9', '#46b3e5', '#5dc2e9', '#5cbadb', '#64bee7', '#40aadf', '#007dc5', '#0080c4', '#0073bf', '#0a97cf', '#8ed0ea', '#b0deee', '#67b7d9', '#0f8dca', '#5cbbfb', '#7dd7f8', '#2dbfac', '#2cc7a3', '#30ccac', '#29cab2', '#5dd3dd', '#6bcbf6', '#1f9cd8', '#108fcb', '#0184c8', '#239bd1', '#269fd2', '#87cde9', '#89cce2', '#2196cc', '#3caae9', '#8ee1ff', '#34c5b4', '#26c1a8']],
    [6.38, ['#6ac3ff', '#39b2ea', '#008dca', '#25a1e0', '#4ab3ee', '#6cc9f1', '#5ccdd7', '#46c9c3', '#21c29c', '#26c683', '#26c87b', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c677', '#26cb78', '#2dce7a', '#2ca96b', '#00ab6d', '#2dab7d', '#ab7e73', '#e4a53c', '#efaa2e', '#eb9a39', '#e2894a', '#cd8265', '#b18787', '#9994ac', '#7eafd4', '#55b1e1', '#2297d3', '#0888c9', '#0988c8', '#1f92cd', '#389fd3', '#46a6d7', '#38a2d8', '#46b2e3', '#5bc6e9', '#52c1db', '#5dbedd', '#62bee8', '#3ca8de', '#0088ca', '#007dc2', '#0084c7', '#007ac4', '#0c92ce', '#45a8d6', '#1790ca', '#48b3f0', '#88ddff', '#2cb8be', '#32c0a0', '#34c89e', '#2dcab2', '#2fcab9', '#6ed6e9', '#61c5ef', '#1898d5', '#0080c3', '#088bcb', '#007fc6', '#2299cf', '#2499cd', '#0080c3', '#279ee1', '#84d8fe', '#42cab9', '#2dc2ae', '#24c68d']],
    [6.40, ['#5bc3ed', '#98e0ff', '#6ec6ff', '#6ac5f6', '#6ecdee', '#4fcbc7', '#3ac7b6', '#29c3a4', '#25c582', '#27c97a', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27c877', '#27c877', '#26ca78', '#2abf75', '#22be74', '#1abc71', '#45be6a', '#b49f51', '#edc025', '#f4bc22', '#f0ac2c', '#e49e3f', '#cb9560', '#af9386', '#98a1ae', '#7cb4d7', '#53b1e3', '#259ad5', '#0988c9', '#0888c9', '#0c8aca', '#2397d1', '#31a0d8', '#4bb2e3', '#60c7e8', '#4dc8d9', '#4bc0d2', '#5dbcd8', '#5cb9e2', '#3da9de', '#0892d5', '#0187c8', '#0077bf', '#0078be', '#0079c0', '#1193d0', '#3caeea', '#92e1ff', '#31afcf', '#27b2c1', '#2fc09b', '#31cb97', '#2acbae', '#33ccbc', '#69d1e8', '#57bbed', '#1799d7', '#0084c6', '#0078bf', '#0084c4', '#0080c3', '#078ccc', '#3aa7ec', '#8eddff', '#44cabf', '#32c3b4', '#29c498', '#26c978']],
    [6.42, ['#4dd0d2', '#60cee0', '#6fd7ea', '#4dcbcd', '#40c8bb', '#28c6a2', '#29c3a0', '#27c87c', '#26cb79', '#27c877', '#27cb77', '#27c978', '#27cb78', '#27cb77', '#27ca77', '#27cb79', '#27c877', '#27cb78', '#27ca77', '#27cb77', '#27ca77', '#27ca77', '#27ca77', '#27cb77', '#27cb77', '#27ca78', '#27ca78', '#27c677', '#27ca78', '#27c977', '#29cd78', '#29d17a', '#24c172', '#1bb36a', '#59b560', '#ce8c5a', '#e2ac3a', '#f3be22', '#f4bc22', '#e7af35', '#cda658', '#b1a380', '#9aadac', '#81b9cf', '#62bbe5', '#40ace1', '#2399d4', '#2097d3', '#2a9ed8', '#3da7de', '#58b4e3', '#6cc1e1', '#57c2cf', '#44c2c8', '#4bbfc9', '#5dbdd4', '#60bbe3', '#47b0e3', '#038fd3', '#008dd1', '#007fc3', '#0082c7', '#27a5dd', '#4cb8ef', '#8fdbff', '#54a7c1', '#3cafc8', '#30b6b1', '#2fc38a', '#31c995', '#2dcbb7', '#3fcdc8', '#82dff9', '#7ed1ff', '#30a7e1', '#008ece', '#008ac8', '#0e93d5', '#30a5de', '#56b9f2', '#88daff', '#42cdbf', '#2dc9b0', '#29c796', '#27ca7e', '#26cc74']],
    [6.44, ['#2cc2ab', '#22caa7', '#30c6af', '#2bc8aa', '#26cb9d', '#27cb92', '#25c577', '#27cd77', '#26c775', '#26c174', '#27ce79', '#27c775', '#26c476', '#27d57b', '#26c575', '#27cc78', '#27d27a', '#26c776', '#26c775', '#27cd78', '#26c375', '#26c575', '#27cf79', '#26c375', '#27cf7a', '#27cf79', '#26c976', '#28d079', '#28d179', '#26c476', '#26ca76', '#26c678', '#21a96e', '#2baf69', '#38c478', '#968e68', '#d8924e', '#eaa236', '#f4ba22', '#eebe28', '#d2b54c', '#b7ae71', '#a3b49a', '#91bcc1', '#79bed8', '#62bbe4', '#50b3e4', '#51b0e2', '#61b9e8', '#6fb4df', '#7eb0d4', '#77a9bc', '#53b9b9', '#41c3bd', '#4bc1c1', '#5dbccf', '#62bbdf', '#5cbbe9', '#3fb5f3', '#3db2e9', '#52c5fa', '#53bff0', '#7bcef8', '#7ac4e5', '#729faa', '#65a7b2', '#43aeb9', '#29b6a0', '#2fc286', '#33c995', '#2acbac', '#26c7b6', '#55d3da', '#95e6ff', '#85d7ff', '#4cb7f2', '#4cb7ee', '#63c0f6', '#6eccf3', '#6dcfe9', '#36c8b3', '#23c4a0', '#28c593', '#28ce7e', '#26c873', '#27ce7a']],
    [6.46, ['#24aa93', '#28c19d', '#24a690', '#25ab87', '#26cb81', '#22a169', '#24bb70', '#26c174', '#24b470', '#24b771', '#26c374', '#23ab6f', '#23b271', '#25bf73', '#23a66a', '#25b871', '#25c173', '#24a66a', '#25bb72', '#24bd73', '#24b06f', '#24b972', '#26bb72', '#24a66c', '#25ba72', '#24b470', '#22a26b', '#25c273', '#27ac6b', '#1db071', '#24c176', '#2bb06e', '#18a96e', '#08d87b', '#30a96c', '#997374', '#cf835a', '#e28749', '#eb9c36', '#eeb72a', '#d8be40', '#c0b661', '#aeb381', '#9eb9a6', '#91bdc2', '#7fbbd0', '#77b7d9', '#7eb1d7', '#88acd0', '#919fbf', '#9392ab', '#7e9ba0', '#52b9a9', '#3ec5b0', '#47bdb4', '#5bb5c2', '#69b4d0', '#65b6d9', '#72c9f5', '#6bbde1', '#7ac8ee', '#77bfdf', '#69a3b5', '#5d90a2', '#719393', '#60a2aa', '#31a7b9', '#2fb49c', '#35c485', '#31ca99', '#33ceb3', '#2dcbb7', '#2ec6bb', '#59d0d6', '#91e5ff', '#76cdf8', '#6dc7e8', '#6bd1e1', '#4dc6c8', '#2cb4a8', '#1fc093', '#24b787', '#23a96d', '#25c071', '#23ab6e', '#23a36a']],
    [6.48, ['#25b182', '#28bf7f', '#25af79', '#22a66a', '#24bc73', '#229565', '#22a96d', '#25b871', '#229b67', '#24b671', '#25b470', '#23ac6f', '#25b670', '#25b671', '#24a66c', '#24b170', '#25b36f', '#219b68', '#24b370', '#24b06e', '#23a66b', '#24b771', '#25b46f', '#23ad6f', '#25b770', '#24b871', '#239a66', '#2abd71', '#1da670', '#209965', '#3db867', '#30af6b', '#30ca75', '#17ad6c', '#389d75', '#9d8375', '#ca7865', '#db7955', '#e38349', '#e29a43', '#d8b446', '#c8bf56', '#b8b96e', '#acb484', '#a2b59a', '#99b1ad', '#96a7b3', '#9b9bb1', '#a08da9', '#a6839c', '#ac7c8d', '#8c938e', '#51bc9d', '#3cc7a7', '#46b7a9', '#58a5aa', '#65a5b7', '#69a8c0', '#6aa9c2', '#6ca8bb', '#669fb3', '#5e8d97', '#598a94', '#62858a', '#879286', '#769d97', '#3ca7ac', '#41be97', '#34c58c', '#2fca97', '#36cead', '#38ccb8', '#34c7b8', '#29c3a9', '#40cabc', '#45bbbc', '#38baaf', '#36c2ae', '#2cada0', '#23b78e', '#25be80', '#24b171', '#24b46f', '#28c675', '#22a46a', '#23ab6e']],
    [6.50, ['#26c478', '#26c676', '#26c073', '#26c273', '#26d17a', '#26bf74', '#26c175', '#27d07b', '#24b571', '#26c875', '#26c274', '#25b873', '#26c576', '#26c174', '#26bc73', '#26cb77', '#26c776', '#26bd74', '#26ca76', '#26c276', '#26b874', '#28ca78', '#26bd72', '#26be72', '#28c576', '#25c471', '#2cbc70', '#26d17a', '#14c779', '#29b96c', '#4fce61', '#57cb63', '#27b268', '#16b869', '#48ab75', '#868d81', '#c4756a', '#d96c5e', '#de7555', '#df824f', '#d9974e', '#ceb151', '#c4bf59', '#bdb865', '#b7b070', '#b0a981', '#af9a8a', '#b2898c', '#b7798a', '#c06f80', '#c07178', '#988d81', '#5bb794', '#3dc8a4', '#45b9a4', '#579e9b', '#62949c', '#6696a3', '#608f9a', '#638f9b', '#5f8a93', '#67888e', '#688383', '#6e756c', '#808370', '#86a59e', '#60bfc2', '#46c09b', '#2fc380', '#2fc992', '#31cda5', '#3acdb5', '#39cbb8', '#29c9a4', '#2bc6a3', '#2bc0a8', '#27c39d', '#29c89a', '#27bb8b', '#28c97d', '#26c277', '#25bc73', '#26c675', '#26c275', '#26c275', '#26c676']],
    [6.52, ['#27ce76', '#27c877', '#27c777', '#27c977', '#27c778', '#27c876', '#27ca77', '#27ce79', '#27c977', '#27ca77', '#27cc78', '#27c576', '#27cc77', '#27c776', '#27c877', '#27cb78', '#27c877', '#27c877', '#27cc7a', '#27c979', '#28ca74', '#27ce75', '#28c877', '#28c87a', '#2aca7e', '#2ac67d', '#28c97b', '#19c985', '#15c878', '#6cca47', '#96ce36', '#4bd565', '#4ebe5d', '#0bd06c', '#32bd75', '#95877c', '#cb6d6d', '#d76863', '#dc695c', '#dd7357', '#dd8052', '#d89550', '#d2af4d', '#d3bf47', '#cfb84e', '#c9a95b', '#c99268', '#ca7674', '#ce6874', '#d3646f', '#c56e71', '#968e7e', '#56ba92', '#3dc99e', '#48b69a', '#5d978d', '#668989', '#68878a', '#638384', '#668587', '#6c7d7a', '#717a73', '#747466', '#737667', '#867660', '#7b9b93', '#6dc1d3', '#46bfac', '#2cc388', '#2dcd84', '#33d09d', '#36d0ae', '#34cea6', '#2ccd9a', '#2ac890', '#2ac692', '#28c786', '#27c980', '#27c977', '#27ca78', '#27cb78', '#27c876', '#27ca77', '#27c877', '#27c877', '#27c878']],
    [6.54, ['#27ca77', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c878', '#27c973', '#25c96e', '#26c975', '#2ac980', '#27c587', '#26c68a', '#2ac792', '#28c691', '#25c790', '#1cc889', '#39c772', '#fdcc07', '#ffd000', '#9ac932', '#33ad56', '#3bb359', '#5eab72', '#bc7784', '#ca6f6c', '#d66466', '#db6460', '#dc685c', '#dc7258', '#dd7f52', '#dd934b', '#e2ad3b', '#e7b832', '#e0a046', '#db7b5d', '#d9636b', '#d9606a', '#d7616a', '#c76d6f', '#9c8a7c', '#5eb58f', '#3ccb98', '#48b791', '#619380', '#6e7f76', '#6f7d77', '#757462', '#72796e', '#757566', '#73796d', '#717362', '#75735f', '#838478', '#9ea495', '#5cb1b3', '#39b99b', '#32c27e', '#30cd88', '#33d492', '#36d3a0', '#30d299', '#2dcf8c', '#2acb82', '#27c876', '#26c872', '#27c976', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c978']],
    [6.56, ['#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c875', '#27c76e', '#26c886', '#24c58a', '#24c39b', '#1cc099', '#26c6a0', '#31c7b0', '#2cc5a4', '#2ec595', '#3dc689', '#83c759', '#b5ca33', '#ffce06', '#ffcf00', '#9bb82a', '#0ec853', '#46c963', '#bc8271', '#cb7267', '#d76564', '#da6062', '#db6360', '#dc685d', '#dd7157', '#e07e4f', '#e48e44', '#e8973e', '#e3804e', '#dd6264', '#dd6068', '#db5f68', '#da5f69', '#c96a6e', '#988d7d', '#59b98f', '#3ec995', '#4ab58b', '#62927a', '#707c6e', '#72796f', '#76725d', '#73776b', '#6d7e7a', '#6a7d78', '#6a7e79', '#76837b', '#8d8e7d', '#739f9a', '#25aabc', '#23b2a7', '#31c183', '#2ecc8a', '#35d1a2', '#36d1a6', '#32d0a0', '#2ccc8e', '#2ac980', '#27c876', '#27c873', '#27c975', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977']],
    [6.58, ['#27ca77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c777', '#27c877', '#27c777', '#27c777', '#27c877', '#27c778', '#27c977', '#27c876', '#29ca75', '#29c878', '#25c48b', '#27c597', '#20c29b', '#35c3b3', '#3ccab8', '#45cac2', '#4ccac9', '#38c7b7', '#30c5a3', '#3cc48e', '#66c66e', '#88ca48', '#a4ca33', '#fecc0f', '#ffcc00', '#abd122', '#4fc85a', '#b09563', '#d17761', '#d96861', '#da6261', '#da6062', '#db6360', '#dc675d', '#de7057', '#e07751', '#e07355', '#dc6262', '#dd6066', '#de6067', '#dc5f69', '#d9606a', '#c66d6f', '#95907e', '#5bb78f', '#40c794', '#4bb289', '#62907b', '#6d7f78', '#6b817f', '#657f7e', '#668a8f', '#5f8891', '#638e98', '#688c8e', '#6e8e8f', '#7e928b', '#759894', '#3eacb1', '#27b3b3', '#2dc39f', '#31c8ac', '#2acbb8', '#34cdb3', '#35cda9', '#2eca9d', '#2ac88b', '#28c880', '#27c878', '#27c975', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977']],
    [6.60, ['#27cc77', '#27c977', '#27ca77', '#27ca77', '#27c778', '#27cc78', '#27ca77', '#27cb79', '#27cb77', '#27cc77', '#27cd79', '#27cc78', '#28cb79', '#27ca79', '#27c975', '#29cd75', '#29c581', '#1ec588', '#28c49e', '#34c6ae', '#53d0cc', '#71d3eb', '#83ddf6', '#65cae7', '#7cd4f8', '#5dd1df', '#32c7ba', '#34c5a4', '#3cc78a', '#66c962', '#92cd41', '#abcc34', '#f7ce0f', '#ffd300', '#debc22', '#be9365', '#d98158', '#dc705a', '#dc665e', '#db6261', '#da6062', '#db6260', '#dc655e', '#dc675d', '#da6062', '#da5f63', '#dd6065', '#de6068', '#dc6069', '#da6069', '#c96b6e', '#998d80', '#66b295', '#4bc099', '#4ab592', '#5b998e', '#658b8f', '#64929e', '#5c8893', '#5e8d98', '#6093a2', '#639baf', '#6b9eac', '#738e8d', '#75908d', '#68a3a8', '#41adbe', '#21b7ba', '#22c099', '#44c6b9', '#32c8c1', '#1ec6b2', '#32cab4', '#36cbae', '#2dc899', '#29c788', '#29c97e', '#27c978', '#27cc79', '#27cd79', '#27c978', '#27cb78', '#27cb78', '#27ca78', '#27ca78', '#27cc79']],
    [6.62, ['#26bf74', '#27c575', '#26d37c', '#26c375', '#26c576', '#26cc77', '#26c075', '#26c074', '#27cd78', '#26b872', '#26ca77', '#26cb77', '#27c177', '#29d077', '#2acf72', '#27c384', '#13bf83', '#22c299', '#52ccc9', '#69d5e2', '#77d2fb', '#50b8eb', '#53bbec', '#47b2e8', '#67c2f7', '#82d6ff', '#52cbda', '#2ec5bc', '#31c69b', '#43c372', '#6cbf4e', '#90c53e', '#aaca34', '#e2cc14', '#ffda00', '#f7ae28', '#e49145', '#e17b50', '#df6f57', '#dc665e', '#db6360', '#da6062', '#db6062', '#da5f63', '#da5e63', '#db5f64', '#dd6065', '#de6068', '#dc6069', '#d96069', '#ce6973', '#a58a93', '#71aea6', '#4fbfa8', '#4fb2a6', '#5ca0a5', '#659fb0', '#68acc6', '#7abbd6', '#75b1c9', '#7cb9d2', '#74b6d0', '#65a3b7', '#6696a3', '#6b9aa4', '#57a9bc', '#1caabf', '#44c5d5', '#51cacc', '#74cde7', '#82dafb', '#3bcace', '#28c8b4', '#33cbaf', '#31c5a1', '#2ac78e', '#27ca7f', '#26bf71', '#26c876', '#26ca78', '#26be73', '#28d17a', '#27cb78', '#26c275', '#29d27c', '#26ca77']],
    [6.64, ['#239d65', '#25ac6d', '#25b871', '#219c69', '#25b770', '#24b771', '#23b06f', '#24b670', '#25b871', '#23a46c', '#24b070', '#24b570', '#219764', '#27b768', '#24af7e', '#0ca176', '#27bf99', '#65d3d9', '#74d1f6', '#52bef4', '#0d94d2', '#0c92d2', '#0e94d2', '#0e94d0', '#2ea4e2', '#6ac7f6', '#5cc2d4', '#25b2a7', '#18ba9e', '#27b379', '#39ab5d', '#5fbc50', '#89c841', '#a4c433', '#dace17', '#ffe100', '#f0ac2c', '#e88f3f', '#e27b4e', '#df7057', '#dc665e', '#da6061', '#da5e63', '#da5e63', '#da5e63', '#db5f64', '#dd6066', '#de6068', '#dc6069', '#db6171', '#d26e94', '#ac8cb5', '#7aabc1', '#5cb7c0', '#5bb3bf', '#66aec5', '#6ab8d9', '#63bae2', '#84dfff', '#72cbf5', '#6ac4ec', '#82daff', '#6bb5d6', '#5599b6', '#54a3c1', '#4cb3d1', '#6dd0f0', '#6acbeb', '#6dcbf3', '#53baed', '#8fdbff', '#9ae9ff', '#49d3d0', '#1ebca1', '#2bbda1', '#29c28d', '#25ad73', '#25ad6e', '#25c477', '#24ad6d', '#21ad6e', '#25c375', '#22a36a', '#24ab6c', '#26c274', '#239e67']],
    [6.66, ['#25ab6d', '#25b370', '#25b872', '#219e67', '#25b571', '#25b470', '#22a26a', '#25bb73', '#25b46f', '#25b46f', '#24ba72', '#27bc73', '#23a763', '#27bb81', '#0fb47d', '#27a893', '#73d4de', '#6ec7fe', '#0f95d8', '#028dcf', '#007abf', '#0080c5', '#0187c8', '#0085c7', '#1e9bd9', '#7dd2fe', '#56bccb', '#24b09d', '#1fbd9a', '#11a57a', '#21af6c', '#3ac76a', '#5cc857', '#83c941', '#adce36', '#dbd51b', '#f1bd22', '#f1ad2a', '#e8903f', '#e17950', '#dd695b', '#da5f62', '#da5e63', '#da5e63', '#da5e63', '#db5f64', '#dd6066', '#de6067', '#dc616e', '#de6692', '#d972c0', '#b98ade', '#88a5de', '#6cb7da', '#68bbda', '#62bbe2', '#50b3e3', '#3eaadf', '#29a9e1', '#31a8df', '#36a8de', '#59bff1', '#61bde6', '#54abce', '#80c5e3', '#83d3f6', '#62c2f3', '#38aae4', '#32aade', '#199add', '#219ddd', '#85d7ff', '#95e2ff', '#44bdc6', '#20bda7', '#27c094', '#239e6e', '#24bb73', '#25ba72', '#25af6f', '#25ba73', '#25bf75', '#22a86c', '#25bd73', '#25b772', '#239c66']],
    [6.68, ['#26c176', '#27cd7a', '#27cc76', '#26c275', '#28d079', '#27c978', '#26c175', '#28d079', '#26c275', '#26c276', '#28c979', '#27c272', '#2bc67e', '#1ec38c', '#20c799', '#70d7de', '#63c5fe', '#088fd1', '#0090ce', '#007bc4', '#0e93cd', '#007dc4', '#007cc4', '#0084c6', '#1799d7', '#6fc8fb', '#57c9d1', '#2fc5a9', '#2fce96', '#1fc078', '#17cb7f', '#21cd79', '#34c268', '#4bbb58', '#85bd46', '#dfbf37', '#ebb62c', '#f2b824', '#eda233', '#e27d4d', '#db6360', '#da5f63', '#da5f63', '#da5f63', '#da5e63', '#db5f64', '#dd6065', '#de606a', '#de6482', '#da6fb1', '#ce7cda', '#b88cf2', '#93a6f2', '#72beed', '#57b8e6', '#42abdf', '#259ad5', '#1690cf', '#0081c3', '#098dcd', '#23a1dc', '#47b7ee', '#56b8e8', '#84d5f8', '#63c4f0', '#47b1e6', '#0b8ece', '#1390d0', '#0083c3', '#008aca', '#058bd1', '#3aabe4', '#74caf8', '#65c5d7', '#3cc0b4', '#25ce8c', '#24c474', '#29c678', '#28c776', '#26c175', '#26c675', '#26c675', '#26c475', '#26c977', '#27cb78', '#27c376']],
    [6.70, ['#27ca78', '#27ca77', '#27c877', '#27c777', '#27cb77', '#27cb77', '#27c977', '#27cc78', '#27ca78', '#27c979', '#28cd77', '#29c774', '#23c685', '#1bc191', '#5fd5ce', '#72cdff', '#007ecb', '#67bee1', '#f6ffff', '#49b8e0', '#007fc7', '#0093cf', '#007bc2', '#006bb6', '#38a9e8', '#6ccbf0', '#44c9c0', '#27c6a0', '#2bc887', '#2aca74', '#21ca7b', '#18c57c', '#20b171', '#2fa765', '#58b15b', '#b9bd46', '#e1ab38', '#eca732', '#e8913f', '#dd6a5b', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#db6064', '#dd6066', '#de616f', '#da6787', '#ce74b0', '#ba86da', '#a09cee', '#7fb8f4', '#56b2e8', '#42a9de', '#2e9cd4', '#1f93ce', '#0b89c9', '#007cc2', '#0084c8', '#0492d4', '#3db5f1', '#99e4ff', '#4ebaee', '#1598d7', '#1d98d0', '#0081c4', '#0789c9', '#0687c8', '#0076bc', '#068ccb', '#42b2e9', '#6ccdef', '#5ac2ce', '#36bdae', '#38be93', '#24cb74', '#24ca75', '#2bcb78', '#26c878', '#27c977', '#27c877', '#27c877', '#27c977', '#27c878', '#27c977']],
    [6.72, ['#27cb77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c978', '#27c976', '#27c870', '#26c77a', '#19c18c', '#3cc8b5', '#7dd6f3', '#37ace4', '#0086c9', '#44acd8', '#ffffff', '#ffffff', '#6dc7e9', '#008dce', '#0081bf', '#0081c9', '#51b8f0', '#65cfe1', '#38c8b5', '#26c59a', '#26c973', '#2ac974', '#2acb76', '#25c879', '#15b274', '#06bb6e', '#33c06d', '#91af61', '#d49a4b', '#e48c47', '#de6d59', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#db5f64', '#dd6066', '#dc626d', '#d16a84', '#ba7aa6', '#a193ce', '#83b4ec', '#58b2e8', '#48aadf', '#5eb2de', '#63b3dd', '#43a4d6', '#2595cf', '#0082c3', '#007dc5', '#008ed4', '#79d5ff', '#65c6f6', '#1697d6', '#299fd4', '#2e9fd3', '#259ed4', '#0b90cc', '#0087c8', '#0384c5', '#008acd', '#3fbce7', '#85cffe', '#8aa5ee', '#4db0b9', '#2cc186', '#37c183', '#28c975', '#20cb73', '#28c977', '#26c877', '#27c877', '#27c877', '#27c877', '#27c877', '#25c96d']],
    [6.74, ['#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c878', '#27c878', '#27c871', '#27c674', '#24c28e', '#27c39f', '#5bcdd3', '#6acaf7', '#108ece', '#2c9bcf', '#40a9d8', '#78c4e7', '#ffffff', '#ffffff', '#90daee', '#0078bb', '#269ede', '#78cfff', '#54ced1', '#20c29c', '#26c683', '#26c875', '#27c877', '#2acb78', '#32d77b', '#1fba73', '#00c175', '#26b47a', '#9b9374', '#d1815e', '#da6d5f', '#d96063', '#da5f63', '#d95f63', '#da5f63', '#da5f63', '#da5f63', '#da5f63', '#db6064', '#dc6167', '#d5646f', '#c17085', '#a487ab', '#8da7d1', '#67b3e4', '#44a9de', '#51acdb', '#90c9e7', '#bddff0', '#86c4e4', '#4aa8d8', '#0390cd', '#0087cf', '#3fb7ee', '#7cd2fc', '#269fdd', '#31a4d6', '#d4eff9', '#cce9f8', '#4eb0dc', '#28a0d7', '#1691cc', '#0079bf', '#199ad6', '#66c6fa', '#8abdf7', '#8e9df6', '#a090e7', '#5da9a6', '#20c575', '#32c27f', '#27c878', '#22ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c875', '#24c965']],
    [6.76, ['#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c878', '#28c877', '#28ca73', '#27c685', '#20c294', '#36c7b0', '#82dbfa', '#48b2ee', '#0b8cca', '#0388c8', '#36a4d5', '#42abd9', '#83c9e7', '#ffffff', '#81cadf', '#1491d0', '#66c2ff', '#72d8e7', '#1ac199', '#26c690', '#26c77b', '#26c877', '#25c577', '#26cb78', '#2dca77', '#28a266', '#0bae6d', '#36aa7d', '#ad7c84', '#ca716b', '#d26467', '#d36364', '#d66163', '#d56263', '#d46263', '#d86063', '#d66164', '#d86167', '#d96168', '#d7646c', '#c96d7a', '#ac7e95', '#9796b6', '#79b1da', '#4eacdf', '#36a0d7', '#5cb0db', '#9ecfe9', '#bedff0', '#c3e2f2', '#84c7e8', '#42b1de', '#1c9fde', '#70cefa', '#5bc2f2', '#058dcc', '#0d94cf', '#b8e4f3', '#ffffff', '#e1f4fb', '#78c3e6', '#3ca5d6', '#0084c5', '#1aa5d9', '#83d5ff', '#9aa3ff', '#9b97ef', '#c387ef', '#c97ee8', '#6ba3ab', '#2fc081', '#46bd8e', '#2bc779', '#26c876', '#27c877', '#27c877', '#27c87a', '#26c871', '#21c961']],
    [6.78, ['#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c974', '#28c877', '#26c38b', '#1fc19c', '#65d6d8', '#79d1fb', '#1f9bd7', '#0084c6', '#088acb', '#0084c8', '#2fa2d7', '#4cb0da', '#0c92c8', '#078bca', '#4db1f2', '#83dcf7', '#21c29e', '#28c598', '#29c783', '#26c877', '#27c876', '#27c877', '#25c977', '#2bc779', '#26c372', '#00c56f', '#1dc178', '#b17881', '#c66d6e', '#c96a67', '#ca6864', '#ce6564', '#cc6764', '#c76965', '#d06565', '#d06978', '#d46a88', '#d4697c', '#cb6f7b', '#b77b8f', '#a088a4', '#85a9ce', '#60b4e3', '#33a1da', '#2495cf', '#4da8d7', '#7abee1', '#9fd0e9', '#b1daef', '#94d0ee', '#2ea5dc', '#30ade8', '#87ddff', '#2a9fda', '#0083c6', '#098ecb', '#249dd4', '#a9def1', '#ffffff', '#f2ffff', '#1c95cb', '#007bc6', '#79d7ff', '#78c4ef', '#7ca3e2', '#c785fc', '#d581f0', '#cd83e7', '#d77af1', '#889abd', '#35be81', '#27c777', '#26c876', '#27c877', '#27c877', '#28c87a', '#25c86c', '#20c864']],
    [6.80, ['#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c876', '#28c974', '#2ac87c', '#22c290', '#1cc096', '#59ced4', '#61c1f0', '#1e9dd8', '#0083c5', '#007bc1', '#0289ca', '#007ebf', '#1690c9', '#0588ca', '#49aff3', '#8addfe', '#37c7b3', '#2ac4a4', '#28c788', '#26c878', '#27c876', '#27c877', '#27c777', '#27ca77', '#2dd07b', '#28ba73', '#06b06a', '#44ad74', '#cc6880', '#c1716f', '#c26e68', '#ca6865', '#ce6664', '#c76a65', '#cb6865', '#d36779', '#d56fa1', '#da74c2', '#d875b6', '#c47d9e', '#ab839f', '#8b9dc2', '#6fb8e4', '#48b0e4', '#1d95d2', '#178fcc', '#2a97d0', '#4ba7d7', '#73bbe0', '#7fc4e6', '#54b4e3', '#0075c6', '#7bd6ff', '#5bbeef', '#098ecf', '#0684c6', '#0788c9', '#008cca', '#2fa4d6', '#bae7f5', '#8ed0e7', '#006fb8', '#6ec5ff', '#6ae0e7', '#57bad4', '#72a7d6', '#949ed3', '#de7eef', '#e978f8', '#dd79f5', '#7c9fb6', '#28c679', '#23c974', '#27c877', '#27c877', '#27c878', '#27c879', '#26c96c', '#1dc76d']],
    [6.82, ['#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c875', '#27c875', '#2ac681', '#25c29d', '#2cc5ab', '#76d5ee', '#78cdff', '#2ba3e0', '#008ecc', '#007cc0', '#0078bf', '#0990cd', '#2299d9', '#5abaf6', '#85dbfd', '#37c7b1', '#28c4a3', '#29c68f', '#27c877', '#27c875', '#27c877', '#27c877', '#27c877', '#26ca78', '#2ac877', '#26b16e', '#11b76d', '#30c67a', '#a38383', '#c86e6f', '#cd6867', '#d56264', '#d36364', '#d06564', '#d76370', '#db6a97', '#df72c5', '#e376df', '#df7ae3', '#c581cd', '#9792c6', '#72b0df', '#62bced', '#3fabe1', '#1792d0', '#0887c9', '#138ccb', '#2897d0', '#3fa4d6', '#41a9dc', '#2ea5e0', '#4cbef7', '#91e0ff', '#5ec0f3', '#1393d2', '#0585c7', '#0686c9', '#0086c7', '#1090cc', '#1394cd', '#0074ba', '#5bb7f7', '#84d8f6', '#2ed8c3', '#13dab1', '#4ababb', '#7da2ba', '#a195cc', '#fd6dff', '#a28dd0', '#2ec180', '#1ecc72', '#27c877', '#27c877', '#27c877', '#27c878', '#26c977', '#26c96c', '#1bc679']],
    [6.84, ['#27ce78', '#27c977', '#27c977', '#27c977', '#27c977', '#27c977', '#27c978', '#27ca76', '#26c977', '#2cc784', '#20c396', '#1abf9c', '#5bd2d5', '#98e8ff', '#71ccff', '#2ca4e5', '#1298d8', '#2ba3e1', '#58baf3', '#67c6f4', '#71d3ef', '#2dc5aa', '#24c59e', '#27c88c', '#27c978', '#27c974', '#27c977', '#28c977', '#27c877', '#27c977', '#29cd78', '#2bc677', '#23bc72', '#0bc573', '#21c075', '#a8827e', '#c96d6e', '#d76266', '#da5f63', '#d95f63', '#d96066', '#dc637b', '#df6a9e', '#e371c6', '#e475df', '#db7be6', '#bf87eb', '#969beb', '#7ab5f1', '#6cc3f3', '#47afe4', '#2097d4', '#108dcd', '#0b8acb', '#1c93cf', '#2a9dd6', '#30a5df', '#53bdf1', '#6ad1ff', '#78d2ff', '#47b2e4', '#0288ca', '#0086c8', '#0081c4', '#007bc1', '#0081c4', '#0083c4', '#5fc3f2', '#83ddff', '#48c4e2', '#41c2d7', '#12daa1', '#00e868', '#34c08d', '#9f90d2', '#8b96c2', '#30c083', '#17ce6e', '#27ca77', '#27c977', '#27c978', '#27c978', '#27c979', '#29ca77', '#25c968', '#1bc77b']],
    [6.86, ['#27cb77', '#27c977', '#27c877', '#27c977', '#27c977', '#27c877', '#27c977', '#27ca77', '#27c875', '#2cc785', '#26c495', '#23c39d', '#31c3b2', '#5cd1db', '#9ee9ff', '#83d3ff', '#64c4f6', '#7bd3fd', '#68cfe4', '#55ced4', '#29c4a7', '#22c597', '#26c789', '#26c876', '#27ca75', '#27c977', '#27c977', '#27c978', '#27c877', '#27c978', '#28ca78', '#29c675', '#29b871', '#14a86b', '#39b175', '#a4837c', '#c86d6f', '#d66266', '#da5f63', '#da5f63', '#da5f64', '#db6272', '#de678f', '#e16cab', '#e172c7', '#d77bde', '#bd88ea', '#a596f4', '#92abf8', '#81c2f9', '#62bdef', '#3ea8e0', '#269bd7', '#259cd6', '#30a3db', '#42b0e5', '#56bff2', '#5bc2f2', '#58bcec', '#7ed9ff', '#5fc9ff', '#078dce', '#0286ca', '#0a8fd2', '#0491cf', '#1ba1d8', '#66c9f2', '#89d8ff', '#3bc3fa', '#2bc4d3', '#39c7bd', '#41d1a2', '#0ae176', '#00e654', '#3dbc8f', '#31c081', '#17cd6c', '#26ca77', '#27ca78', '#27c977', '#27c978', '#27c977', '#27c878', '#26ca76', '#25c970', '#1dc383']],
    [6.88, ['#27cb77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c976', '#28c777', '#29c782', '#2dc696', '#31c6a3', '#2fc3ad', '#2ec1b2', '#54cecf', '#6dd3e9', '#53ccce', '#52cfcb', '#3bc7b2', '#2ec3aa', '#25c591', '#29c785', '#27c879', '#26c976', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27ca78', '#2bc475', '#1db26f', '#15ba71', '#32b877', '#86957e', '#ca6c71', '#d95d63', '#d95c62', '#d85d66', '#d3545b', '#d35251', '#d65666', '#db597c', '#e36399', '#dd70cc', '#c67eeb', '#b589f2', '#ad99ff', '#91b2fd', '#7dd5fc', '#71e1fc', '#42abe4', '#44b0e4', '#6bc9f3', '#73d2fb', '#5ed0ff', '#4abdf1', '#5ca4c0', '#6eb0d0', '#8be9ff', '#5eceff', '#44afe3', '#56c4f7', '#55c4f5', '#6bc6f4', '#92c1ff', '#79a6ff', '#51b0e4', '#23c9a8', '#24d78b', '#3ad3a2', '#3ace9b', '#15d674', '#13cd6b', '#23c975', '#25c977', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c779', '#26c975', '#26c86c', '#20c684']],
    [6.90, ['#27ca77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c875', '#27c875', '#28c780', '#29c68d', '#32c6a0', '#35c6ac', '#2ac2a3', '#21c29f', '#33c6b3', '#2cc1a9', '#29c4a4', '#2bc4a0', '#28c68c', '#28c87d', '#29c878', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c577', '#27cc78', '#2dd27b', '#29b871', '#11c071', '#32b074', '#948879', '#e35f72', '#d86267', '#da5e61', '#dc6165', '#d96067', '#d75f5c', '#d65d53', '#d95f61', '#e06379', '#d96c94', '#c57ac7', '#aa92ff', '#9e9efc', '#98a6fc', '#8ca6f8', '#8fd7ff', '#70e8fd', '#74cff6', '#6ed1fb', '#4dc5fc', '#3fbcf3', '#3dacdd', '#58a6c3', '#76959e', '#71b2cf', '#7ed6ff', '#6cbfe3', '#70ccee', '#a2c1ff', '#9aacff', '#aa91f8', '#a98dfb', '#819dd8', '#50b9a9', '#2ad491', '#24da95', '#30d592', '#2fd080', '#26ca78', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c879', '#26c86e', '#23c873']],
    [6.92, ['#27c977', '#27c877', '#27c877', '#27c777', '#27c877', '#27c877', '#27c878', '#27c877', '#27c873', '#27c871', '#28c684', '#2ac592', '#31c69c', '#29c499', '#27c59b', '#2cc5a0', '#2ac599', '#27c58b', '#28c782', '#26c875', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27cc78', '#2ac175', '#20a96c', '#1eae6f', '#3eab77', '#968b7b', '#c56e72', '#d96067', '#da6063', '#dd5e64', '#de5c65', '#dc5f66', '#dc5d5e', '#da5b53', '#dd5d59', '#d76374', '#c774a8', '#b184d5', '#9e99f1', '#9c9ff3', '#a497fd', '#aa9aff', '#7bbefd', '#26c8ec', '#3ec3ed', '#35c4ff', '#38c2ff', '#45a7cf', '#479dbc', '#5da4c1', '#729396', '#6ea4b8', '#65a4b9', '#5ea2b7', '#9795e7', '#9d9bff', '#b68bf8', '#e07aff', '#cc80ee', '#959bcd', '#6ab3bd', '#37cf9e', '#2dd68f', '#2ccf81', '#28ca78', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c874', '#26c973', '#28c878']],
    [6.94, ['#27cd77', '#27ca77', '#27c877', '#27ca77', '#27c977', '#27ca77', '#27ca77', '#27c978', '#27ca78', '#26c872', '#27ca73', '#29c783', '#29c988', '#29c889', '#29c889', '#29ca87', '#28c87e', '#27c978', '#27ca75', '#27ca76', '#27ca77', '#27c977', '#27ca77', '#27c977', '#27cb77', '#27ca77', '#27cb77', '#27ca77', '#27c978', '#27c877', '#28cd79', '#2bd17c', '#27ba73', '#00c66e', '#27bf78', '#8b8e7a', '#cc6d6e', '#d96065', '#d7605f', '#d26261', '#e35960', '#db5c61', '#d86168', '#e1595f', '#de5748', '#d55f52', '#d26279', '#c2749c', '#ad8ccb', '#a394ee', '#a894f4', '#c680ff', '#9997f8', '#3eb9db', '#37b9e8', '#3fb6e5', '#32c4ff', '#38c0ff', '#45a4c9', '#4b9cba', '#59a0ba', '#6b888b', '#68868c', '#558e98', '#68908f', '#9a8ec0', '#bf83f6', '#d47cf6', '#fd6eff', '#eb76fe', '#969cd2', '#3ecca4', '#2ed390', '#2ad083', '#28ca79', '#27c977', '#27c977', '#27c977', '#27ca78', '#27c878', '#27c977', '#27c977', '#27ca77', '#27c978', '#27ca76', '#29cc7c']],
    [6.96, ['#27cc77', '#26cb77', '#25c475', '#27c978', '#28ce78', '#26c575', '#28d47b', '#26c778', '#27ce78', '#29d27b', '#27cc74', '#27cb72', '#27c77b', '#28c77a', '#27c678', '#28ca79', '#26cb76', '#26c775', '#27cd78', '#27c977', '#28cb78', '#28ce79', '#26cb77', '#26c677', '#27ca77', '#26c677', '#26c677', '#27ce78', '#27c577', '#27cd78', '#28cd78', '#2bd47c', '#26b771', '#0fb46b', '#3cbd7f', '#998472', '#d1686c', '#d96067', '#c26e64', '#bb7160', '#d16267', '#b47765', '#c76a62', '#d56268', '#af7964', '#c86349', '#df5c56', '#cd778a', '#bf80a8', '#b782c2', '#c184fb', '#d574ef', '#7fa5c1', '#2cdb9e', '#35c7bd', '#4ca6d7', '#48addc', '#33c7ff', '#35c6ff', '#46a9d1', '#4ca3c4', '#569bb3', '#6d7765', '#7a7160', '#7f856f', '#889c84', '#9098c3', '#b988e3', '#ef70fc', '#e670fd', '#56bbb0', '#31d59a', '#2ed490', '#2ad080', '#27d077', '#27c874', '#27ca76', '#28ce78', '#27cb78', '#27ca78', '#27d07a', '#26c877', '#26c576', '#28cc77', '#29c676', '#1dce6f']],
    [6.98, ['#25be73', '#25c072', '#24b772', '#26bc73', '#25bf73', '#24ab6e', '#25c274', '#24b471', '#24ae6e', '#28c978', '#23b36f', '#24b76f', '#26c473', '#24bd71', '#25b96f', '#26bd72', '#24b971', '#24b370', '#26c074', '#23b571', '#25b66f', '#25c677', '#24b671', '#25ba71', '#25c476', '#23bd72', '#24b370', '#26c676', '#22af6f', '#24b870', '#26c676', '#28ae6f', '#209365', '#00ca71', '#33a56f', '#a67873', '#c76e76', '#bc7273', '#a67b72', '#bd6e76', '#b4747a', '#ac7772', '#cc6760', '#d3615f', '#a97b6d', '#c9645e', '#dd6660', '#d96f71', '#cd6d7f', '#c6719a', '#df6dbb', '#ce72b7', '#6aa797', '#2cdc88', '#31d286', '#49afa8', '#47a9d4', '#47add3', '#34c1ff', '#31c7ff', '#48a9d1', '#5598b2', '#5e8e9c', '#787058', '#888270', '#7ca594', '#27b5ac', '#5d99ca', '#ec6ff9', '#66afb3', '#2ad396', '#30d697', '#31d08e', '#2bd282', '#28c97b', '#25b073', '#26bf79', '#26c673', '#24ab6b', '#27c877', '#26c174', '#25ba72', '#27c376', '#2bc478', '#22b26e', '#00c654']],
    [7.00, ['#24b46e', '#23a96c', '#24a86e', '#25b971', '#22b170', '#24ac6d', '#25be71', '#24b670', '#219465', '#26c877', '#219c67', '#22a06b', '#25c173', '#219f67', '#25ac6e', '#25bd72', '#24ab6b', '#25b16e', '#25c073', '#229f68', '#23ac6d', '#24ba73', '#209764', '#25b16e', '#23b971', '#22a168', '#26b771', '#26be72', '#23ab6c', '#24b670', '#26bf77', '#249365', '#2dbe71', '#0ebb6a', '#12a76d', '#828b86', '#bb738a', '#a87689', '#a97885', '#b07485', '#a97b8b', '#ac7583', '#c66873', '#de5a5f', '#dc5d5d', '#d75d61', '#dd5e63', '#de625e', '#d95f5a', '#da6177', '#e85d87', '#ac7781', '#4dbb89', '#22dfa4', '#42bb80', '#737753', '#5a9095', '#44acd2', '#46acd3', '#37c1ff', '#2ccbff', '#43afdc', '#5a8e9d', '#67848a', '#779189', '#68a0a4', '#19a6bb', '#38b7a8', '#54b2a3', '#33ce91', '#2ed995', '#39d09c', '#32ce97', '#2fce91', '#2bb786', '#24ac7f', '#26bd85', '#25b07a', '#1f9863', '#22b771', '#22a56a', '#1f9d68', '#29b378', '#27a471', '#03b55d', '#00b44e']],
    [7.02, ['#27d37a', '#25b270', '#26bd74', '#26c776', '#25b370', '#26bf73', '#26c877', '#24b671', '#26c275', '#27cd7a', '#26bb72', '#26c074', '#27cf7a', '#24af6e', '#28ca77', '#26c174', '#26b570', '#26c676', '#26c074', '#26b771', '#26cc78', '#26c374', '#26b671', '#27cd79', '#26c074', '#26b46f', '#28cb76', '#25ba72', '#24b872', '#27c678', '#25bd74', '#28c76d', '#29bb75', '#16a873', '#36a48a', '#86889b', '#9e7890', '#9d7e9a', '#a3829a', '#a1879f', '#9e85a0', '#a68296', '#b57384', '#c86873', '#db5e62', '#dc5c61', '#de5f67', '#e36067', '#dc5d5d', '#e15b62', '#de5a69', '#a8786f', '#59b089', '#2bdb9e', '#34cc9b', '#678569', '#836048', '#638a8b', '#4ba8c5', '#48add9', '#25cfff', '#33befb', '#5a94a8', '#668489', '#6c989f', '#54a3b1', '#57b8bc', '#44c1a2', '#2dc77d', '#2dcf8e', '#38d2ac', '#2dcdac', '#2fcca8', '#2cc9a3', '#28ba96', '#25b88f', '#29c199', '#26bd88', '#25ba79', '#23ca6e', '#20c167', '#1fb468', '#28cb72', '#17c064', '#01b555', '#24ab72']],
    [7.04, ['#28d67b', '#27cb78', '#27cb78', '#27d079', '#27c676', '#27ce78', '#27c976', '#27c776', '#27cc78', '#28c776', '#27c876', '#28cb78', '#28cd78', '#27cb78', '#28cc79', '#27cd79', '#27c776', '#28ce79', '#27c676', '#28c976', '#27cb77', '#27c977', '#27c978', '#27cf7a', '#28ce7a', '#27ca77', '#27cf79', '#27c977', '#28c778', '#28cb7b', '#26c967', '#28ca7a', '#27b486', '#05b885', '#25cba9', '#8997ad', '#96b4d3', '#90bde1', '#919cbc', '#979ab8', '#949aba', '#988ca7', '#a87c92', '#bd6e7f', '#d26369', '#d95f62', '#dc6067', '#de636b', '#da6269', '#e45963', '#e95361', '#ad7573', '#58b58e', '#35d59c', '#37cc97', '#589e82', '#78735c', '#826848', '#608d94', '#39a9d8', '#40a9d6', '#4da0c0', '#5892a2', '#669ba7', '#78a5b7', '#72bac8', '#52bec1', '#39bbb8', '#32bfa1', '#26c599', '#2ac9b5', '#23c8b5', '#3bccc6', '#39cdbf', '#29c3ab', '#33bdb7', '#37bfb5', '#2fbca6', '#31be9e', '#32c097', '#2acb7c', '#30c286', '#2bcf83', '#26ce73', '#37af8e', '#73adac']],
    [7.06, ['#27ca77', '#27c977', '#27c877', '#27c977', '#27c977', '#27c977', '#27ca77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c978', '#26c978', '#28cb6d', '#22cb78', '#26c093', '#20ba99', '#3cc4b0', '#79d4ea', '#85d2f5', '#68c0f2', '#7ff8ff', '#80d1fd', '#7faad0', '#8ea1c1', '#9991ac', '#a77a8f', '#bd6f7b', '#d56164', '#dc5f5f', '#dd6066', '#dd616a', '#d8636d', '#da606a', '#e05765', '#a97573', '#52b88f', '#28dfa2', '#3dc192', '#648e74', '#78746e', '#678586', '#607067', '#5c9eb4', '#60b0d1', '#79c1e0', '#6caec8', '#76b8d2', '#70bcd9', '#71c0de', '#55c0da', '#39b6d2', '#25adc6', '#2dbec3', '#4fd3d5', '#64d7e3', '#66cbf0', '#78d7fa', '#57c6e0', '#4bb2e8', '#43b1da', '#39b0cc', '#3eadca', '#45a5cd', '#3fa7b5', '#46a3c9', '#49a0d2', '#46a7b8', '#469cca', '#6a9ede']],
    [7.08, ['#27ca77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27c777', '#27c877', '#27c87b', '#2ac871', '#24c57c', '#26c597', '#30c0ac', '#41c1ba', '#8ee2ff', '#55b6ec', '#42b0e6', '#0890d3', '#1b9cde', '#64ddff', '#77d5ff', '#88abd2', '#998da6', '#a57f95', '#be6d7b', '#d36268', '#db5e62', '#dd5f66', '#e06169', '#da6269', '#db5f68', '#f9485f', '#b96b6e', '#4eba90', '#32d69b', '#43c08f', '#639279', '#5d868e', '#5c8b9b', '#6e9eae', '#7cc0de', '#64bee9', '#76d9ff', '#7bd7ff', '#59b4e0', '#78c3e7', '#64c2e4', '#47b9ed', '#33b0e1', '#3ab6da', '#7bdaf8', '#6ccff0', '#77d1fa', '#53b7ef', '#76ccff', '#9ce5ff', '#6dc2ff', '#48a6ed', '#3da2e2', '#409be2', '#4496db', '#3f8fd5', '#3f8eda', '#488ce2', '#4b8cda', '#448de2', '#3c8be7']],
    [7.10, ['#27ca77', '#27c877', '#27c877', '#27c777', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c877', '#27c777', '#27c877', '#27c777', '#27c877', '#27c877', '#27c877', '#27c978', '#27c878', '#27c87a', '#29c870', '#23c577', '#20c391', '#32c6b1', '#58ccca', '#88dcff', '#3aabe6', '#0d8ecf', '#0087cb', '#0087c7', '#0062b2', '#0788cf', '#6df3ff', '#89dbff', '#9199b6', '#9c8199', '#bb6f7d', '#d76165', '#da5e63', '#dd6065', '#dd6169', '#d8636a', '#dc5d68', '#ef4b62', '#b56b71', '#48bf91', '#30de9f', '#42c38f', '#4b938d', '#5e93a1', '#77acbe', '#7bcbe8', '#60c5f4', '#24a6de', '#008ecd', '#33b1ec', '#3aafeb', '#51b4e3', '#5cc1ef', '#45bceb', '#4db9eb', '#84d8ff', '#63c6f1', '#36aae0', '#29a5db', '#1096d4', '#1599d6', '#75d2fc', '#90e0ff', '#57b4ef', '#3c9fe7', '#3a94e2', '#3a8cda', '#3684d7', '#3584d3', '#3e85d8', '#3f83dc', '#4084de', '#3b83dd']],
    [7.12, ['#27cc77', '#27ca77', '#27cc78', '#27ca77', '#27cb78', '#27cc77', '#27ca78', '#27ca78', '#27cb77', '#27c877', '#27cb77', '#27c977', '#27ca77', '#27ca78', '#27c978', '#27ce79', '#27ca77', '#27cb77', '#27ca77', '#27c777', '#27cb77', '#27c877', '#27cb78', '#28c978', '#28ca79', '#28cb7c', '#29cb6e', '#26c971', '#1cc38b', '#31c6aa', '#62d3d3', '#74d6f6', '#219dde', '#0084c8', '#269bd1', '#0085c7', '#007ec6', '#007cc0', '#006ebb', '#3db8f1', '#83c9f0', '#9b90aa', '#a57b8f', '#c76973', '#d86063', '#da5f63', '#db6065', '#df6069', '#da636b', '#d3656b', '#e65566', '#b16f73', '#45c391', '#26e09d', '#2cb69a', '#5aa2ac', '#79b6cb', '#7ecded', '#3cb2e8', '#0085cb', '#0085c8', '#0075bb', '#0086c9', '#22a2df', '#48b9f1', '#53c3f6', '#67c9f6', '#79d3fc', '#4ab2e8', '#1392d1', '#1b96d1', '#0083c7', '#0087ca', '#007ec2', '#30a7de', '#6ecbf6', '#54b3ee', '#379ce4', '#308edc', '#3285d5', '#3480d2', '#3880d5', '#3b81db', '#3d82dc', '#3e82dc', '#3e83dc']],
    [7.14, ['#26cc77', '#26c776', '#26c776', '#26c275', '#27cc78', '#26c877', '#27ca78', '#29ce79', '#26cc79', '#26c675', '#27c875', '#27c675', '#26c275', '#27c878', '#26c676', '#26c675', '#26cd79', '#26c477', '#27cf7a', '#28ce79', '#27ca78', '#26c775', '#27c876', '#27ca79', '#27c378', '#27cd72', '#26c96d', '#20c18d', '#25c3a5', '#5cd2cd', '#6ecef4', '#0992d8', '#0088c9', '#50b1db', '#3da7d7', '#1f9bd3', '#0085c8', '#006ebb', '#008acb', '#56cbf9', '#82bbdf', '#9784a0', '#a07c93', '#d36268', '#da5f61', '#da5f63', '#dc6166', '#de6169', '#da636a', '#d95f6b', '#ea5165', '#cc5e64', '#5eb085', '#16d9aa', '#3dc3bb', '#78c0d4', '#6cc6eb', '#24a3dd', '#0080c5', '#0591cc', '#0077c1', '#007fc4', '#0078be', '#0084c9', '#3db5f1', '#8adeff', '#65c6f4', '#1399d8', '#0d8ece', '#108ecb', '#0085c7', '#0d8dcc', '#0079c0', '#007ec5', '#3eb0e2', '#83d7fe', '#4eaeee', '#2a94e1', '#308dd9', '#3281d3', '#377fd5', '#3b81d8', '#3d81dc', '#3d82dc', '#3e82dc', '#3e82dc']],
    [7.16, ['#24b06e', '#24bc71', '#23b671', '#23a96c', '#24bc73', '#24ad6f', '#24aa6c', '#25c175', '#23a96c', '#24b56f', '#26bd74', '#24b972', '#24ae6d', '#25c476', '#23ad6e', '#23b06e', '#26c175', '#24a16b', '#24b16e', '#25c275', '#22a46a', '#24ba72', '#24c175', '#24af71', '#25b86f', '#27c56d', '#22b080', '#1ab093', '#45c9ba', '#8ce3fb', '#1a9ee0', '#068dcb', '#a1d6eb', '#b7e0ee', '#70bee1', '#3fa7d9', '#38a6d9', '#0082c2', '#0a93d3', '#64c9f5', '#8bb3d4', '#9a7b93', '#c16b79', '#db5e62', '#da5e62', '#d95f62', '#dc5f66', '#dc6168', '#da606a', '#dc616a', '#e75363', '#b76c69', '#39bfa2', '#17dac1', '#67ced6', '#72c9ed', '#1fa1de', '#0084c8', '#6cbde0', '#6bc1e4', '#189ad1', '#0076c0', '#0082c8', '#008fd4', '#69cbfc', '#75cffa', '#27a3da', '#1497d0', '#299bd3', '#55b0da', '#2a9dd2', '#0087c8', '#0789ca', '#0083c8', '#40b1e4', '#7fd2ff', '#46a5e9', '#3093e1', '#3184d7', '#377fd6', '#3a80d9', '#3d82db', '#3d82db', '#3d82dc', '#3e82dc', '#3d83dc']],
    [7.18, ['#25ab69', '#25c375', '#25ac6e', '#25b470', '#26c476', '#22a567', '#25b26f', '#25c374', '#229865', '#25b570', '#26bb72', '#229763', '#25bf73', '#25b872', '#25b06d', '#25b971', '#25c075', '#23a368', '#24bb72', '#24bc72', '#209a65', '#24b972', '#23b471', '#209b66', '#26c370', '#28b77c', '#19ad85', '#23ba9e', '#81dded', '#51bef4', '#006dbb', '#52bce3', '#ffffff', '#dfeef7', '#b6dff0', '#9dd6ef', '#339dcf', '#0a89c9', '#38b2e8', '#89d1f6', '#9d86a1', '#a7778c', '#cb676f', '#da5e63', '#da5d62', '#d95e62', '#dd5f66', '#e06168', '#da606a', '#dd5e69', '#d76267', '#a57b7f', '#3fb5aa', '#3cd0c7', '#82ddf7', '#3cace5', '#018aca', '#95cee8', '#f0f8fb', '#9bd4eb', '#65bce0', '#26a2d8', '#008cd2', '#1ea3e0', '#80d8ff', '#21a3df', '#0090ce', '#e6fefe', '#ffffff', '#6cbbe1', '#48acda', '#33a1d5', '#0081c4', '#0389cb', '#5fc6ef', '#71cafb', '#3299e3', '#318cdb', '#3781d9', '#3c7fd9', '#3c81db', '#3d83dc', '#3d82dc', '#3e83dc', '#3e83dc', '#3a7fdc']],
    [7.20, ['#29cf7b', '#27c776', '#26bd74', '#28c877', '#26c676', '#26be73', '#27cf79', '#27ce79', '#26bc73', '#27d179', '#27c977', '#26bb72', '#27cc79', '#26c175', '#26bb72', '#27c977', '#26c073', '#26c575', '#26c677', '#28ca7a', '#26c175', '#27cd78', '#27c878', '#26bf73', '#29cb77', '#25be86', '#1bb990', '#51cdc9', '#84d7ff', '#0091d2', '#006fbe', '#0084c8', '#79cee9', '#ffffff', '#ffffff', '#aedaeb', '#1d91cb', '#1d9cd9', '#6dd0fa', '#96a6c2', '#9088a6', '#b86f81', '#d56166', '#dc5f61', '#d95e62', '#d95f62', '#dd6065', '#e06168', '#d8636b', '#e25966', '#e3586a', '#928087', '#41b1a7', '#78e0eb', '#61c5f3', '#0084c9', '#2ea0d2', '#c0e4f4', '#d2e9f5', '#d8ebf5', '#aedbf0', '#68c2e7', '#0491d3', '#69ccf8', '#71cdf7', '#008acc', '#0066bc', '#a3e3f4', '#ffffff', '#ffffff', '#8acce9', '#4daedb', '#0085c5', '#26a2d8', '#8cddff', '#49abec', '#3495e1', '#368adb', '#3c82db', '#3d80db', '#3e85dc', '#3e85dc', '#3e82dc', '#3d85db', '#3c80dc', '#3375d8']],
    [7.22, ['#28cf78', '#28cc78', '#27c977', '#28cd79', '#27c977', '#27c977', '#28ca79', '#27c977', '#28ca78', '#27ca78', '#27cd78', '#28c978', '#27cc78', '#27cc78', '#27c977', '#27ce79', '#27c976', '#27c977', '#27c978', '#27c977', '#27c978', '#28cb79', '#27cc7a', '#27cb72', '#2acc7c', '#23c692', '#29c6a3', '#6ad3e6', '#5bc0f3', '#0695d1', '#0076bf', '#006fbe', '#007dc5', '#85d8ef', '#fdffff', '#53acd6', '#1996d2', '#51bef0', '#8dc0e2', '#8c95b4', '#ab778c', '#d26167', '#de5d5f', '#da5f64', '#d95f62', '#d95f62', '#dd6066', '#dd616b', '#da616a', '#e55b63', '#cf6270', '#74888f', '#6fbec6', '#73daf9', '#33ace3', '#007ec4', '#0c94d0', '#55b3de', '#a1d6ed', '#e0f2f9', '#cff1fa', '#209cd5', '#3db2e8', '#83d8ff', '#3bade1', '#0b8eca', '#0085c9', '#0080c7', '#86d3ec', '#ffffff', '#ffffff', '#1c92ca', '#0086c9', '#82d9fd', '#5fbaf1', '#369de6', '#378edf', '#3a80da', '#3d80da', '#3b7ed8', '#3c81db', '#3d81db', '#3d81db', '#3e82db', '#3274d7', '#478cdf']],
    [7.24, ['#27ca77', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c875', '#28ca74', '#29c983', '#1fc397', '#43cebc', '#7ad4f7', '#47b3e7', '#1093d1', '#008ac9', '#007ac2', '#006ebe', '#0079c1', '#1091ca', '#229bd5', '#3eb4ec', '#80cbf0', '#8d9fbd', '#a07b8e', '#cd656c', '#df5d5f', '#d95f63', '#da5f63', '#d95f62', '#d95f63', '#dc6067', '#de626b', '#d9616c', '#e85963', '#b36c84', '#8491a1', '#78c3d9', '#67ccf1', '#1397d4', '#007bc2', '#0081c6', '#008ccb', '#5bb7df', '#acdff1', '#3ca9da', '#139cdb', '#6ecefa', '#6ccaf7', '#2ba1db', '#0386c8', '#138ecb', '#0085c8', '#0082c8', '#7cd0ea', '#99d6eb', '#0288c8', '#60c4f3', '#6bc4f5', '#42a7ea', '#3290e1', '#3782da', '#3a7dda', '#387dda', '#3a7eda', '#387ad7', '#3a7eda', '#387cd8', '#3273d7', '#4082dc', '#59a5e8']],
    [7.26, ['#27cb77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#26c874', '#28c877', '#29c68e', '#1abd99', '#49cac3', '#7ad6f5', '#4eb7e6', '#1c9ad6', '#038dcd', '#0085c7', '#0072bc', '#0070ba', '#0693d3', '#50beed', '#79c8f0', '#8da3c1', '#9f7b90', '#c8656f', '#da5d61', '#db5d62', '#da5f63', '#db5e63', '#da5e62', '#da5e63', '#dd5f65', '#db626a', '#e06064', '#d46470', '#a97189', '#8594a7', '#74bedb', '#55c9f4', '#179ad6', '#007cc3', '#0079c1', '#007fc5', '#008ecb', '#0d8ec9', '#0d95d5', '#49baf2', '#7fd6ff', '#62c1f1', '#1997d5', '#098bc9', '#0986c7', '#0a89c9', '#038ecc', '#0070bb', '#0081c7', '#56baed', '#69ceed', '#4db3ea', '#3496e4', '#3586dc', '#3c7ed9', '#3f85db', '#3c83db', '#4186dd', '#4085dc', '#3d80db', '#3e82da', '#3e82db', '#579ee4', '#478fe0']],
    [7.28, ['#27cb77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c876', '#27c977', '#28c877', '#2bc58e', '#21c194', '#46cebb', '#62cce3', '#4bb6e4', '#2da2dc', '#1498d2', '#028fce', '#0e94d3', '#2fa1e0', '#6ccaf8', '#86c2e2', '#92a3c9', '#9e7f94', '#c56976', '#dd5c64', '#db6062', '#d86062', '#e15b63', '#d76064', '#db5e62', '#dd5e62', '#dd6166', '#e95a67', '#e65b62', '#ca6679', '#a7728c', '#869fb5', '#88d7f5', '#59bfee', '#209ed9', '#0c92d1', '#007cc3', '#007ac1', '#0073bb', '#008bce', '#48bbf0', '#58c1f4', '#77d1fb', '#51baeb', '#1595d4', '#0084c8', '#0888cc', '#0085c4', '#0083c4', '#0086ca', '#61c0f6', '#6bd4e8', '#56c2e5', '#4aa6ef', '#3e94e0', '#458cdd', '#4990e0', '#4a90de', '#4a90e2', '#4b92e2', '#4e94df', '#4a90e0', '#4c92e1', '#4f98e4', '#529be4', '#4e93e0']],
    [7.30, ['#27cb77', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c974', '#2ac87d', '#2ac697', '#26c0a5', '#43cac0', '#87dcfb', '#5fc1ed', '#44afe3', '#4fb7eb', '#4ab1e9', '#5fbdf3', '#75cef6', '#51d5d3', '#6caebd', '#8e89a4', '#ac7979', '#d36468', '#d96063', '#c36c66', '#d85f64', '#d66165', '#c36c66', '#d36363', '#d26563', '#b3766b', '#e45d63', '#d06b75', '#b37a8f', '#b2627d', '#8588a1', '#8bd0f3', '#78d2fc', '#38abdd', '#1d9bd6', '#1095d6', '#0890ce', '#31a9df', '#6dd0fb', '#5ac5f5', '#54c1f1', '#7bd2fd', '#6fccfa', '#26a2dd', '#098bd0', '#0d91d1', '#1799d4', '#249edc', '#80cdff', '#6fd2f1', '#4bd4cb', '#3bc0cc', '#4da6e1', '#559be4', '#4d97e3', '#549fe5', '#4e98e7', '#5199e8', '#4f99e8', '#4f99e6', '#4f99e9', '#4d95ea', '#4a99e5', '#4999e9', '#549ce3']],
    [7.32, ['#27cb7a', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c876', '#27c875', '#27c876', '#28c879', '#2cc691', '#26c29e', '#24c1a7', '#57cdd6', '#86dcff', '#5fcae6', '#79d2fa', '#74d2f3', '#68cee4', '#3acec5', '#2dbda5', '#8691a7', '#b57881', '#b57466', '#c96961', '#ae7867', '#a47b69', '#c86a65', '#b67367', '#bb7166', '#c96765', '#b96f65', '#c37571', '#d66a6d', '#c27280', '#a186a2', '#a27d9b', '#5faab6', '#4ed0da', '#67c8e9', '#78d2fc', '#4cb8e6', '#51baf0', '#5fc3f2', '#7ad2f9', '#58c0ef', '#3fb5e9', '#37b2e9', '#62c5f4', '#9be7ff', '#6fcdfa', '#3fafe5', '#53baeb', '#62c1f2', '#7dcfff', '#68cff1', '#3bcdc9', '#38ccbc', '#33bcc8', '#40a3e1', '#4a98ec', '#4694f2', '#4c98ee', '#4e9bf1', '#4c99f2', '#4e9cf1', '#4d9af3', '#4794f0', '#559ef2', '#59a0f1', '#4699f4', '#4c9bf3']],
    [7.34, ['#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c877', '#27c877', '#27c878', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c879', '#27c877', '#27c877', '#27c879', '#27c875', '#26c874', '#27c77d', '#25c687', '#2dc798', '#25c2a0', '#26c0ab', '#4ecccb', '#43cbbc', '#41cac1', '#49cbc2', '#2fb8b0', '#18b697', '#4ea693', '#a08384', '#cd6c73', '#cc6867', '#d96062', '#ca6764', '#c16a65', '#d66063', '#c56965', '#c16b65', '#cf6363', '#c96e6c', '#d5686e', '#da656b', '#d36571', '#b2778c', '#a57398', '#908fac', '#5aced2', '#48d4d9', '#6ed9f1', '#85deff', '#68c7ed', '#64c3ed', '#4bb7e6', '#36abe0', '#2fabe1', '#2ba4dd', '#35aadd', '#66c7f4', '#85d5ff', '#6ec8f3', '#79d3f9', '#64c9f4', '#4ebbf0', '#2eb6d4', '#33c5bc', '#32d2a2', '#38c0b3', '#3a96f6', '#3b94f9', '#3f95f7', '#4493fd', '#4a99f9', '#4a9aff', '#4b9afe', '#489afa', '#4e9cfa', '#5ba4f9', '#66adfa', '#4f9dfb', '#4b9aff']],
    [7.36, ['#27cc77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c878', '#27c878', '#27c876', '#27c876', '#29c789', '#28c68e', '#2dc496', '#2bc5a2', '#2ac2ab', '#2bc4a6', '#20c4a0', '#2cc1a0', '#22b290', '#0ec07e', '#49ab7d', '#a58078', '#c66e71', '#d76265', '#e05a60', '#dc5e63', '#d96163', '#e25963', '#db5f63', '#da5e63', '#e05960', '#d96165', '#e05f64', '#de6168', '#d6636d', '#d06470', '#b7708a', '#8886a1', '#5ab6c1', '#42cdc5', '#41c0b5', '#59b9c9', '#46b0d6', '#3daddb', '#34a6d9', '#33a6d9', '#36a7d9', '#2da2d7', '#2da4d6', '#33a6db', '#4ab8e6', '#4ab8e5', '#3cb4e5', '#30abe6', '#2ba5e0', '#30b6c4', '#30cda6', '#33d594', '#37c4b0', '#3aa1e3', '#3c97f5', '#4196f6', '#4597fb', '#4a9afe', '#4a9aff', '#489aff', '#4899fd', '#52a0fe', '#5ea7fd', '#5aa4fd', '#4597fe', '#499afe']],
    [7.38, ['#27c977', '#27c877', '#27c977', '#27c877', '#27c877', '#27c977', '#27c977', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c876', '#26c876', '#27c979', '#2ac77e', '#29c685', '#27c688', '#29c68c', '#2ac595', '#28c490', '#29c58c', '#2ece8b', '#28c978', '#0bbf72', '#3bb577', '#988876', '#cd6a6f', '#da6066', '#d95e63', '#da5f63', '#d95f63', '#d76063', '#db6063', '#db5e63', '#da5f62', '#da5e62', '#dc6064', '#e65e64', '#dc6167', '#d0666f', '#d36071', '#93828d', '#23ccbe', '#24dbc5', '#3fad9c', '#5293a9', '#40a6c7', '#34a8d2', '#35a3d1', '#35a2d1', '#38a2d2', '#38a4d5', '#30a3d4', '#31a5d8', '#37aadd', '#3da8d2', '#2aa8d6', '#2da7db', '#2fa7d1', '#31b9b6', '#32d594', '#34d694', '#37bbbb', '#3c9eeb', '#3e96f5', '#4094f5', '#4595f7', '#4a9afd', '#4b9aff', '#4c9bfe', '#4396fe', '#4698fe', '#57a3fc', '#5aa5ff', '#4f9dff', '#4a9aff']],
    [7.40, ['#27cb77', '#27c877', '#26c877', '#27c877', '#25c777', '#25c777', '#27c877', '#27c877', '#27c877', '#28c877', '#27c877', '#27c877', '#27c877', '#26c877', '#26c877', '#26c877', '#27c877', '#27c877', '#27c877', '#27c877', '#26c877', '#26c877', '#27c875', '#24c874', '#28c87a', '#28c77a', '#27c77e', '#27c77e', '#28c77f', '#27c680', '#26c973', '#2dd17b', '#1ea868', '#05ac69', '#42ac77', '#a3837e', '#c37173', '#d86366', '#df5a62', '#d85f62', '#e45761', '#e15861', '#df5962', '#df5963', '#da5e63', '#d66263', '#da6166', '#e16066', '#e25e65', '#e15a6c', '#d1626e', '#c06371', '#65a39b', '#22dcb5', '#34d5a6', '#46a6b1', '#38a3d0', '#37a8c8', '#369ec8', '#369ccd', '#37a0cf', '#379fd4', '#36a1d3', '#33a2d3', '#3fa4ce', '#47a3c3', '#35a4d5', '#2ea2d4', '#309fd1', '#31b5b8', '#32ce9c', '#33d496', '#38bfb6', '#3ba6de', '#3d95f7', '#4095f8', '#4695fd', '#4b98ff', '#4b9dff', '#4c9bff', '#499afe', '#51a1fd', '#6eb1fd', '#59a5ff', '#4e9bff', '#4b9aff']],
    [7.42, ['#25c976', '#23c576', '#26c877', '#24c777', '#29cb77', '#23c578', '#27c878', '#29c977', '#25c876', '#27c776', '#25c677', '#23c576', '#26c776', '#24c778', '#25c877', '#29c979', '#28c977', '#29c876', '#26c776', '#23c677', '#26c778', '#24c677', '#22c477', '#22c776', '#2acc78', '#2aca7a', '#26c874', '#26c776', '#25c777', '#22c776', '#2acb77', '#21c578', '#2ab271', '#09ca72', '#1dcc7a', '#8e917d', '#d5656d', '#e55562', '#db5b61', '#ce6464', '#e35262', '#db5863', '#d36164', '#e65361', '#da5e62', '#d95e61', '#e75663', '#e45e68', '#d7646c', '#ec4c63', '#e25466', '#a57e78', '#5fac93', '#2bdaa8', '#41c585', '#569e89', '#3fa2be', '#3793d9', '#3497d0', '#3698ca', '#34a0c8', '#359fcb', '#339ecf', '#34a2cf', '#3c9ccc', '#39a1cc', '#319dd9', '#2d97dc', '#2f98d6', '#2fadc5', '#31d29a', '#32dc89', '#38c0b5', '#3a9fe9', '#3d94f9', '#3f8dff', '#4692ff', '#4b97ff', '#4d91ff', '#4e9eff', '#4296ff', '#4e9eff', '#609fff', '#569dff', '#4d9cfc', '#4b9aff']],
    [7.44, ['#1ac472', '#2acb79', '#2ccd77', '#2fcd78', '#2fd177', '#35d17b', '#2dcc78', '#25c875', '#22c574', '#1dc76c', '#26ca74', '#24c579', '#2fce7a', '#2bcb79', '#2ecc79', '#30cc7b', '#24c872', '#21c674', '#20c570', '#26c973', '#30cf78', '#37d27b', '#2dca7b', '#39d57d', '#2fce77', '#23c771', '#27c878', '#22c772', '#20c673', '#30cf79', '#36d27c', '#33cd7b', '#2dc070', '#1cbe67', '#35b677', '#b77377', '#e4546a', '#ce6469', '#9e8b70', '#a2836c', '#a0876a', '#93966e', '#999268', '#cc6965', '#e05b61', '#f14b5f', '#d75d67', '#b17a6d', '#b3766c', '#b86f6d', '#aa826b', '#6ab67c', '#53be90', '#24de9c', '#3ebc94', '#5a9b8e', '#4cab98', '#33a2bd', '#3399cb', '#34b3ac', '#35a1be', '#359fc4', '#31a1ca', '#3597d2', '#3e96cd', '#35b1ac', '#30b3aa', '#31acb9', '#33bba0', '#32c5a4', '#34d794', '#34d693', '#36b0cc', '#3b97f1', '#42a8d5', '#45a5d4', '#47a6da', '#49b5c2', '#49a9dd', '#4494ff', '#3e93ff', '#3d8aff', '#50a0f5', '#52a4ee', '#4babd8', '#4aaece']],
    [7.46, ['#35d674', '#45e074', '#3dd879', '#47db7f', '#48da83', '#40d77d', '#2acb73', '#25c676', '#2ac786', '#34cd81', '#3edd6b', '#3cd877', '#4adc80', '#50e186', '#3ed57c', '#22c969', '#23c574', '#2cc885', '#32cb82', '#39d578', '#44da7e', '#50e385', '#4de479', '#3dd876', '#27ca6f', '#29c87c', '#27c87b', '#2ac584', '#3cd97d', '#44da7f', '#41d87b', '#4be07f', '#41c771', '#0ab560', '#3abb8f', '#b4767f', '#b97977', '#84a076', '#46d877', '#54cc76', '#5dc674', '#58cc7a', '#959977', '#d66067', '#e55260', '#d26162', '#8e9a70', '#3ed778', '#4fcc72', '#6db472', '#47df81', '#82a27f', '#5cb48d', '#3ec996', '#40c396', '#46b4a2', '#34cf7b', '#2fd66e', '#33c296', '#39ca81', '#3db29a', '#339cc2', '#3397ce', '#4692c8', '#3db59a', '#39c692', '#31cc86', '#33cf84', '#34d07f', '#33ce8c', '#33d593', '#30d891', '#36b7bf', '#43c2b2', '#48cf99', '#49ca99', '#47c8a1', '#48d587', '#4ed09a', '#4999ff', '#5f9fff', '#60a8ff', '#57d0a1', '#4fde80', '#49ca9d', '#47e06a']],
    [7.48, ['#5adcaf', '#56e783', '#50dd8f', '#59de9b', '#4de182', '#2ecf71', '#28c875', '#2cc882', '#3fcd98', '#5fd7ba', '#55dc98', '#3ddb75', '#40d97c', '#4de281', '#31d374', '#28c97c', '#3ecb9f', '#4ccdac', '#4cd49e', '#49da8a', '#41d87f', '#3bd871', '#4ddf86', '#4ed3a3', '#3fcd97', '#50cdbb', '#51ccbd', '#43db80', '#42d97a', '#45da7d', '#44da7d', '#41d678', '#50cd9b', '#50cbba', '#3acb97', '#9f8a83', '#87a178', '#4bc673', '#5ec67e', '#3be784', '#4fd889', '#75ba93', '#b2868a', '#cd6568', '#c0695f', '#9f8d65', '#6ac185', '#42e49d', '#2af48d', '#31ef96', '#89a484', '#ac7a78', '#58b48d', '#2fd99d', '#3ec796', '#37ce8a', '#41c9a3', '#3ad080', '#33c592', '#3bb3a0', '#41a09c', '#3699c6', '#489ac6', '#44adb0', '#3dc89b', '#3fd58a', '#39c890', '#34c790', '#32baa4', '#34c2a9', '#34d597', '#30d78c', '#42d0ab', '#4dd3a2', '#4cdc85', '#49d28d', '#45d08d', '#48ca97', '#62b8f4', '#6fbeff', '#6db7ff', '#67abff', '#57b9cb', '#45e862', '#4ecf9c', '#4bda85']],
    [7.50, ['#74d4ec', '#5cd4b6', '#57d4b2', '#2dca7a', '#2bce6c', '#27c96c', '#2ac874', '#44cca1', '#57d1b8', '#63d5c3', '#4fd2a7', '#34cf78', '#2aca6b', '#22cc5c', '#30c987', '#67d0dc', '#51ceb5', '#5bcec9', '#52d2a7', '#37d178', '#26ce66', '#28cd67', '#3fcf8c', '#5bd1c2', '#5dcec8', '#66cddb', '#41c89d', '#31d06d', '#35d176', '#2ecd70', '#41d785', '#53d4a5', '#5acdbe', '#4ac3c2', '#41b389', '#be6f6f', '#eb5156', '#8c9160', '#7fb8dd', '#93a096', '#64c8ae', '#90acb5', '#cd6e73', '#cd5f50', '#c56b55', '#b27f66', '#98a295', '#87b8cb', '#75bdb0', '#74b2a3', '#c96e7f', '#ad7770', '#59b38b', '#3cce96', '#2cd692', '#44ca9f', '#4dc2bb', '#44b9b5', '#38adb5', '#3298c9', '#3490c4', '#4fbdd5', '#4bbacd', '#46bdb4', '#4ec1bd', '#47baaa', '#3ab0a8', '#31aabe', '#34a7c1', '#35b5b9', '#33cc9e', '#33da90', '#44ceb1', '#4babdb', '#44a8cd', '#42b1b7', '#42b0be', '#64b7f5', '#6cb4ff', '#6fc1ff', '#67b9fa', '#56a9f3', '#63a2f9', '#6eb9d9', '#5cbae3', '#68bff1']],
    [7.52, ['#4ccea9', '#42cb99', '#2dca73', '#1dc65d', '#1ec759', '#27c868', '#34cb80', '#44ce95', '#4dcdac', '#41cd94', '#33cc7b', '#27c968', '#25c863', '#17c74f', '#3ccb8b', '#4ecda6', '#37cb85', '#40cb97', '#2ec976', '#20ca5b', '#21c863', '#2cca6f', '#37cb7f', '#41cc99', '#45cc9c', '#34ca79', '#21c862', '#1bc657', '#23ca62', '#2cc977', '#41cb97', '#4acc9f', '#48c29f', '#35b782', '#35b76f', '#8a9065', '#ef4d47', '#ee4f4e', '#c27d90', '#e16176', '#c4757b', '#d4717a', '#fa473c', '#df594c', '#e85551', '#d8655e', '#cd777e', '#d17790', '#d86679', '#df5c65', '#ff364d', '#df4e51', '#5aac88', '#24dd9e', '#40cb96', '#59ada1', '#54a8a6', '#3ea3c1', '#3699c9', '#3594ca', '#3496ca', '#41abcd', '#49aed8', '#3da9c9', '#48a8cc', '#4697c8', '#35a2c6', '#309ad1', '#32a1cb', '#33b5ba', '#31d09a', '#33db8e', '#3bc4ae', '#3e97ec', '#3c86ff', '#3d90ec', '#53a1fb', '#5da7ff', '#5faaff', '#60adff', '#55a2fe', '#4a98f6', '#65a2ff', '#5f98ff', '#4e9dfd', '#65adff']],
    [7.54, ['#27cc6c', '#26ca67', '#22c95e', '#24c961', '#1fc958', '#1dc956', '#2fca76', '#1ec855', '#25ca65', '#2bca70', '#26ca64', '#23c960', '#20c75c', '#25c964', '#21ca5f', '#27ca65', '#1dc958', '#20c95c', '#1fc958', '#21c95f', '#24c863', '#25c867', '#29ca69', '#2aca6a', '#2aca69', '#23c95e', '#23c960', '#21c85c', '#1bc750', '#2ac970', '#26cb65', '#26d060', '#2ac370', '#0bbc5e', '#38a859', '#af7b64', '#e66262', '#f64c45', '#f44d46', '#f44e49', '#fd433c', '#fe443d', '#fb4a46', '#f54e49', '#f44f4e', '#f64b4b', '#ef5856', '#f85355', '#f54f52', '#f84f51', '#ff4049', '#bb6760', '#2dcc97', '#28d995', '#4eb17b', '#5a9b8c', '#4b99b1', '#379ac6', '#3697ca', '#3697c9', '#3799c8', '#3695c5', '#389cc7', '#2d99ce', '#3898c8', '#4097c7', '#2e9ccf', '#319ece', '#31a1ce', '#32b3ba', '#32d09a', '#34dc91', '#38beb2', '#3c92ef', '#3d88fe', '#3f85f8', '#4b91fd', '#4b92fe', '#4f97ff', '#5199ff', '#4a92ff', '#4a91ff', '#62a4ff', '#5d9fff', '#498fff', '#4f98ff']],
    [7.56, ['#24cc62', '#23c960', '#24c961', '#24c964', '#25c965', '#20c959', '#22c95e', '#22c95f', '#1dc958', '#24c961', '#23c960', '#24c962', '#24c961', '#22c95e', '#24c965', '#23c95f', '#22c95d', '#23c961', '#24c961', '#24c961', '#23c960', '#23c960', '#22c95d', '#24c960', '#23c961', '#24c961', '#24c963', '#25c966', '#21c95d', '#20c85b', '#23ca62', '#21c956', '#21aa55', '#1baa55', '#40ac63', '#988667', '#f05759', '#f55352', '#f54e4a', '#f74e48', '#f34f49', '#f54e49', '#f5504a', '#f64d48', '#f54c48', '#f74c47', '#fd4d47', '#fa4f4e', '#f85051', '#f94e50', '#ff434d', '#d15859', '#40c292', '#21e4a5', '#44b989', '#54998e', '#3fa1b4', '#3a99c5', '#3795ca', '#3696c8', '#3693cd', '#3696c9', '#3294cb', '#2f96d1', '#5094b3', '#4d9abb', '#359ecc', '#2f99d5', '#309dcd', '#31b2b6', '#33cba1', '#34d299', '#38bdb0', '#3d9ce3', '#3c8df6', '#408bf6', '#478df9', '#4a90fc', '#4c91fd', '#4c93fe', '#4590fe', '#5197fe', '#66a2fe', '#66a1fc', '#4f95fd', '#4c92fe']],
    [7.58, ['#24cb62', '#24c962', '#24c962', '#25c963', '#25c963', '#25c964', '#24c962', '#25c964', '#24c962', '#24c962', '#24c962', '#24c962', '#24c963', '#25c963', '#23c962', '#25c963', '#25c962', '#24c963', '#24c962', '#24c962', '#24c963', '#24c961', '#23c961', '#24c961', '#24c962', '#24c962', '#24c962', '#25c964', '#25c963', '#25c962', '#26cd66', '#28c963', '#17ae55', '#01c75d', '#38b164', '#a38368', '#db615a', '#f34f4c', '#f54d48', '#f34f4b', '#f3504b', '#f34f4a', '#f2504b', '#f24f4c', '#f34f48', '#f35049', '#f7504d', '#f95050', '#f45353', '#f25253', '#ff404d', '#db4f53', '#58b187', '#1aeba7', '#42c685', '#549e8c', '#4699b0', '#3a9bc2', '#3697cb', '#369dc3', '#3699c7', '#3793cb', '#359fc1', '#3289d6', '#3a9ac6', '#419dc7', '#3295d8', '#2f9fcc', '#308fd8', '#31b6b6', '#33d298', '#35d497', '#36bcb4', '#3c98e7', '#3d8ef5', '#438ef5', '#488efa', '#4990fa', '#478efa', '#4a90fc', '#458ffa', '#5295fb', '#5898f8', '#5295f5', '#478dfc', '#498ffb']],
    [7.60, ['#22cb61', '#23c961', '#27c964', '#24ca60', '#25c963', '#26c963', '#23c961', '#2bc966', '#27c964', '#26c964', '#2ac866', '#25c962', '#27c864', '#24ca62', '#24c962', '#26c963', '#22ca60', '#27c965', '#25ca60', '#24c961', '#2ac966', '#26c964', '#28c964', '#28c965', '#26c963', '#25c962', '#25ca61', '#24c962', '#24ca63', '#22c661', '#28cb64', '#2bd168', '#2cc161', '#08b95a', '#3ab061', '#a37f64', '#e75d5d', '#f0534f', '#f34f4b', '#f64d47', '#f2514d', '#f54f4c', '#f54f48', '#f15351', '#f34f4b', '#f1524c', '#f85353', '#f95152', '#f55354', '#f85254', '#fc494f', '#c3635d', '#4cb98e', '#18e4a3', '#4ab87a', '#5e917e', '#44a5aa', '#36a5be', '#35a8ba', '#35abb8', '#35aaba', '#38aab8', '#34b0b5', '#36aabb', '#38a7bb', '#39b2b0', '#31a2ca', '#30a6c5', '#32b4b5', '#33c0ab', '#35d49c', '#35cf9c', '#39bab6', '#3c9ae5', '#3e8cfb', '#428ef8', '#488ef7', '#438ef3', '#458cf8', '#488df5', '#3f8bf4', '#458dfb', '#4a94eb', '#4293e5', '#458ff2', '#448ef7']],
    [7.62, ['#1fce60', '#1ecb5f', '#1ccb5e', '#24c962', '#1bcb5c', '#1fcb5d', '#1fca5f', '#17cb59', '#1fcb5f', '#18cb5a', '#1fcb5e', '#22cb62', '#20ca5f', '#27c866', '#19cc5c', '#26c865', '#19cd5b', '#1bcc5c', '#25c863', '#0dcf53', '#21cb5f', '#1acb5d', '#14cb58', '#24ca64', '#1fc95f', '#22ca60', '#1fca5e', '#20c95f', '#1ccb5c', '#1ec95d', '#1ccd5e', '#1fd05e', '#0c9b48', '#00a94d', '#49a762', '#a68166', '#d16761', '#fb4c46', '#f74d46', '#f64c46', '#ff423a', '#f1514b', '#ff4339', '#fb4741', '#f74c45', '#ff4439', '#f9514e', '#fc4d4b', '#f65252', '#ff484c', '#ff4048', '#c8625e', '#6ba680', '#30d69a', '#39c994', '#40c091', '#37d199', '#36c5a3', '#32c6a3', '#37c4a3', '#34c5a4', '#33c6a2', '#34c4a5', '#31cba0', '#39c1a7', '#39d094', '#31cf9d', '#37c0a9', '#34cb9f', '#37d09c', '#38da8f', '#35d692', '#38bab8', '#339ee4', '#4392ef', '#368dfc', '#3a8ef9', '#3c8ff5', '#2f8dfe', '#3e8ef2', '#388ff9', '#378ef3', '#3f96db', '#3e94e3', '#368ff6', '#3c90f6']],
    [7.64, ['#1fc962', '#17ca5c', '#1ec760', '#28c569', '#28c469', '#24c664', '#28c36a', '#1bc85d', '#12ca58', '#1fc465', '#07ce50', '#18c85d', '#1cc85f', '#19ca5a', '#25c666', '#24c665', '#2dc36c', '#1ec860', '#2cc36c', '#16c95c', '#12cd59', '#23c468', '#04cf4e', '#1ac95d', '#1dc763', '#18cb5e', '#24c666', '#29c367', '#27c566', '#21c463', '#26c967', '#16d05b', '#11b559', '#00cf56', '#0dcb59', '#9c8365', '#ef5452', '#ee524d', '#f04f49', '#e35956', '#f04e47', '#ef534c', '#e9524b', '#ff392d', '#e7544e', '#fa4134', '#ff3f32', '#ef5351', '#fb4846', '#f74c50', '#f34e53', '#b4776e', '#65af87', '#2dd690', '#2ed599', '#25d997', '#29dc91', '#2cdc93', '#2ad796', '#26df90', '#34d399', '#2dd497', '#2dd599', '#33d09b', '#26d794', '#2bd49b', '#28dd90', '#1fdc93', '#2dd29a', '#1fd996', '#2dd796', '#28e385', '#2bbbbc', '#3e9be3', '#4591ec', '#4191f0', '#3b91f1', '#4694eb', '#2690fd', '#3d91ef', '#3a91f5', '#238cfe', '#3e97e1', '#3593ea', '#3990f4', '#4293ed']],
    [7.66, ['#62b095', '#5ab490', '#4fb785', '#54b489', '#57b68c', '#55b689', '#5cb591', '#63b196', '#51b587', '#69ae9c', '#53b489', '#46b681', '#64ad97', '#44b67d', '#53b588', '#54b589', '#55b58a', '#5ab68c', '#5bb18f', '#65b499', '#54b488', '#6cac9d', '#56b68c', '#4cb380', '#65ad96', '#4cb784', '#54b388', '#5bb58d', '#56b689', '#58b28d', '#64b295', '#5ab38e', '#5ca88d', '#65a793', '#57b183', '#9d9296', '#c0757f', '#ca6d72', '#c0777d', '#c3757c', '#be7a82', '#c3767c', '#a98996', '#c2757a', '#b1838e', '#ad8691', '#d86568', '#b38290', '#ba7883', '#d76873', '#b97f8a', '#86a09a', '#4cc4a1', '#3fcb9c', '#46c9a7', '#3dcba1', '#3bcb9f', '#43cba0', '#27d39c', '#37cc9f', '#3fcc9d', '#38caa0', '#3dcd9f', '#4bc79f', '#3fc9a0', '#41cba0', '#50c3a3', '#32cf9b', '#46c7a0', '#39c8a1', '#19da91', '#3bc3a9', '#4fa8c7', '#6a9dd0', '#6198d9', '#659bd3', '#6a9cd1', '#6f9ccf', '#6a9ad3', '#6d9bd0', '#719bd0', '#5c97dc', '#6b9ccb', '#649cd0', '#6099d8', '#6599d5']],
    [7.68, ['#a2aec5', '#a89fca', '#8fadb8', '#8da4b3', '#87a4af', '#8babb3', '#84adab', '#90a7b4', '#89b0b1', '#88a7af', '#a8a9cd', '#82abab', '#b29fd2', '#a2a7c8', '#82a6aa', '#9da5c0', '#7ca1a3', '#93a9b8', '#86adb0', '#88a3b0', '#90b7b9', '#85a4ab', '#abaacf', '#8cb5b5', '#a99bc9', '#a2a9c7', '#87a7af', '#96a3bb', '#8ba4b1', '#89adb0', '#8ea9b4', '#8ea8b4', '#85a5ab', '#a6a5c8', '#ab9dba', '#83afc4', '#74bbd9', '#a096a7', '#89a9c0', '#9f9baa', '#999bae', '#97a1b4', '#a494a6', '#8ea8bc', '#a9909f', '#75b8d3', '#91a6ba', '#8aa7bc', '#66c2dc', '#a394a4', '#a798b6', '#7fadbb', '#6eb2a6', '#77aea9', '#7badb0', '#71afad', '#6fadac', '#91a9b1', '#72b1af', '#7dadb0', '#82afac', '#69b3ad', '#72acb3', '#76b0b0', '#6db1b1', '#6db0b3', '#83aead', '#67b1b3', '#79aeb1', '#a1a5ae', '#5bb4b2', '#8abb96', '#86a4bc', '#8ea0bf', '#96a4b5', '#819fc5', '#93a3b8', '#849fc3', '#8da2bb', '#8ba1bc', '#94a2b6', '#9aa5b4', '#94a5b4', '#9ba7b2', '#8ea4be', '#8fa1bb']],
    [7.70, ['#7cb9a6', '#8092a2', '#8dbfb6', '#7eada5', '#8495a7', '#83aeaa', '#7ea0a3', '#758f99', '#7ca8a3', '#6ba194', '#7b94a0', '#7ec8aa', '#6a9a90', '#9eadc2', '#7abea6', '#849fa8', '#91a5b8', '#73a99d', '#869ca9', '#709396', '#7ea8a4', '#709d99', '#78959e', '#7fc7a9', '#709396', '#93acb9', '#82bfa8', '#7f92a1', '#8aaab0', '#79a7a2', '#7c93a1', '#7b9a9e', '#73ad9d', '#76a4a1', '#8ba0a3', '#a59e9b', '#97a4b8', '#a692a3', '#a88a96', '#93a0b4', '#af8795', '#a490a1', '#b18794', '#ac8999', '#b3838e', '#b4818b', '#a593a3', '#c87a84', '#969aac', '#9c95a5', '#b68292', '#a493b1', '#a88b97', '#a6919e', '#a690a3', '#928f9b', '#7e9dc3', '#889cca', '#799bc9', '#8398ca', '#9997c2', '#7b9cc4', '#9198c7', '#849cc8', '#7b9bc1', '#8f96c0', '#7f9ec1', '#729fcb', '#6ea0d0', '#8b9cc6', '#749ad2', '#779ec3', '#91a5b8', '#709cd1', '#8da4b8', '#829ec4', '#789cca', '#809ec6', '#769ccd', '#7b9dc7', '#739bcd', '#7ca0c9', '#779fc1', '#7f99ba', '#87a3be', '#7fa0c5']],
    [7.72, ['#38695e', '#375259', '#48826f', '#2b6854', '#3c5b62', '#4a8672', '#406663', '#4b6b6e', '#4e7c77', '#3c605e', '#435f66', '#477a6f', '#27564a', '#495e6a', '#408a6a', '#1e4f43', '#4e7475', '#3c7d65', '#466569', '#4c7372', '#45756b', '#456569', '#3f6264', '#48796e', '#335954', '#446767', '#3e8468', '#2d5253', '#4c7971', '#42786b', '#466369', '#4f7473', '#45826d', '#2e6462', '#415b64', '#bc6d6c', '#e2706f', '#d86467', '#f63e39', '#d85c61', '#dc5b5f', '#df595a', '#d3636a', '#dc5c63', '#da5e62', '#e05559', '#d96167', '#f0575a', '#e65a5d', '#d7666c', '#f7474b', '#db6067', '#d26c74', '#d27378', '#bf7580', '#92738d', '#738abb', '#6393d9', '#588de3', '#5089e6', '#5e8ce2', '#508be5', '#528ae8', '#648bdf', '#6c8bd3', '#758fd7', '#6a96e2', '#5b9ae9', '#508de8', '#4f8ee3', '#518ee4', '#3e86ee', '#5991dd', '#3e8cf0', '#4588e8', '#5991de', '#498ee9', '#598fdf', '#5491e3', '#4f8fe4', '#508ee5', '#4f91e1', '#4d88d1', '#437ac4', '#528fdf', '#468de9']],
    [7.74, ['#213043', '#272e48', '#273548', '#172538', '#1d1b3a', '#233645', '#192a3b', '#2a3549', '#233f45', '#233244', '#2b3b4d', '#2a3d4d', '#293549', '#242240', '#2b3c49', '#121731', '#1d183c', '#263f48', '#171f34', '#2e3b4f', '#1e3a41', '#252f44', '#2d414f', '#263948', '#29364a', '#232c43', '#253b46', '#1b1938', '#202a40', '#223945', '#1f243f', '#2f424e', '#264146', '#162b41', '#2d384b', '#915259', '#e65556', '#f44949', '#fc3b39', '#ff3a39', '#f24849', '#ff3b35', '#f34647', '#f64644', '#fa403f', '#ef4c4e', '#f64a4b', '#f65253', '#fb4c4c', '#f74f53', '#fc494a', '#ff3d3e', '#ec5a5c', '#e85b57', '#d5483f', '#995b71', '#627fbf', '#538de5', '#4c87ef', '#4685f0', '#4986f0', '#4685f0', '#3a83f9', '#4485f1', '#4f88ec', '#538ef3', '#4c94f9', '#3d8afa', '#4388ef', '#3e86ef', '#3f86ef', '#3984f1', '#3d84f1', '#3c84f2', '#2d7efc', '#3e86f0', '#3683f5', '#3481f5', '#4087ef', '#3682f8', '#4187ef', '#4086ed', '#377cde', '#387bdf', '#3e88fc', '#3683f7']],
    [7.76, ['#262e44', '#262e47', '#2b384a', '#272f45', '#262c45', '#273148', '#232a42', '#262a45', '#273246', '#232941', '#263347', '#263246', '#262f46', '#273348', '#2b334a', '#2c364a', '#232643', '#273249', '#252d45', '#262743', '#2a3549', '#232841', '#263247', '#263446', '#252c46', '#2a384a', '#262f45', '#282e47', '#252f45', '#262d45', '#262a44', '#2a3147', '#252c42', '#1b2c42', '#3f3c4b', '#9e535c', '#e85d5c', '#f64b4c', '#f1474a', '#f64545', '#f4474a', '#f44647', '#f74545', '#f2494b', '#f54444', '#f74547', '#f84c4c', '#fe4e4f', '#f75153', '#fb4f50', '#fe5152', '#f94c4c', '#f35c5d', '#e36564', '#d64036', '#995e77', '#6184c8', '#4d8dee', '#4a87f1', '#4786f2', '#4987f2', '#4d86f1', '#4685f2', '#3b86f8', '#4d88ee', '#5d8eeb', '#5089f2', '#4686f3', '#3d85f5', '#3b84f1', '#3b84f4', '#3f85f3', '#3d85f1', '#3f85f1', '#3f85f1', '#3b82f1', '#3d85f1', '#3c84f1', '#3c84f1', '#3c85f0', '#3c85f8', '#3e88f5', '#397bdc', '#3a79d8', '#3e83ed', '#3e85f5']],
    [7.78, ['#273346', '#283448', '#283548', '#293748', '#293448', '#2a374a', '#263548', '#293348', '#2a3749', '#293348', '#283347', '#283548', '#273348', '#283448', '#283448', '#2b3749', '#2b3648', '#273448', '#283848', '#293448', '#2a3348', '#2b3548', '#273348', '#283348', '#273448', '#293348', '#2a3748', '#293548', '#293648', '#293648', '#293348', '#2e364b', '#253346', '#192e42', '#413b4d', '#8f5a61', '#dc5e5f', '#f34e4f', '#f24849', '#f24849', '#f24748', '#f14849', '#f34849', '#f14748', '#f24747', '#f54849', '#f94b4b', '#fb4d4e', '#fb4e4e', '#fb4d4d', '#fd4d4d', '#fc4749', '#ef595c', '#ec726c', '#db534a', '#8b6a86', '#5691d3', '#518be4', '#4988f4', '#4c84ec', '#4887f3', '#4988f1', '#4a84ed', '#4188f9', '#658ce1', '#6581d4', '#4d83ee', '#4787f3', '#4285ef', '#3d85f3', '#3e86f3', '#3d83ef', '#3e89f8', '#3e85f0', '#3e88f7', '#3e87f6', '#3f87f4', '#3f87f6', '#3e86f4', '#3e86f2', '#3e86f3', '#3d82ec', '#3b76d0', '#3b78d6', '#3d86f1', '#3e85ee']],
  ]
  {
    const cx0 = 6.37, cx1 = 8.14
    const hu0 = 7.14, hu1 = 7.52, hv0 = 6.33, hv1 = 6.83, cf = 0.035
    const cenAlpha = (u: number, v: number) => {
      const dx = Math.max(hu0 - u, 0, u - hu1)
      const dy = Math.max(hv0 - v, 0, v - hv1)
      const m = Math.max(dx, dy)
      const e = v <= 5.90 ? 0.34 + (v - 5.86) * 18 : 1
      return Math.min(1, m / cf) * e
    }
    for (const [sv, cols] of cenRows) {
      const st: [number, string][] = [[cx0, rxA(cols[0], 0)]]
      cenCols.forEach((u, i) => st.push([u, rxA(cols[i], cenAlpha(u, sv))]))
      st.push([cx1, rxA(cols[cols.length - 1], 0)])
      R(cx0, sv - 0.03, cx1 - cx0, 0.02, HG(cx0, cx1, st))
    }
  }
  // <<< CEN-OVERLAY
  // >>> CENR-OVERLAY
  // right-top mid-right glass, resampled from the reference (U8.12..9.30 step .02; sampled V5.86..7.28 step .02)
const cenRCols = [8.12, 8.14, 8.16, 8.18, 8.20, 8.22, 8.24, 8.26, 8.28, 8.30, 8.32, 8.34, 8.36, 8.38, 8.40, 8.42, 8.44, 8.46, 8.48, 8.50, 8.52, 8.54, 8.56, 8.58, 8.60, 8.62, 8.64, 8.66, 8.68, 8.70, 8.72, 8.74, 8.76, 8.78, 8.80, 8.82, 8.84, 8.86, 8.88, 8.90, 8.92, 8.94, 8.96, 8.98, 9.00, 9.02, 9.04, 9.06, 9.08, 9.10, 9.12, 9.14, 9.16, 9.18, 9.20, 9.22, 9.24, 9.26, 9.28, 9.30]
const cenRRows: [number, string[]][] = [
    [5.86, ['#bc6c73', '#bc6c72', '#b66b71', '#bc6d74', '#b96c73', '#bc6b71', '#bb6c72', '#b96b72', '#b46b71', '#b96c73', '#bc6c72', '#b66c72', '#c16d75', '#bb6c72', '#b96c72', '#c06d74', '#ba6b72', '#b76c72', '#b96c72', '#b96b72', '#b46c72', '#b86e74', '#bb6c72', '#bb6c72', '#c06d74', '#b86a71', '#bc6c72', '#bd6c73', '#b96a71', '#b56c72', '#b46c73', '#b76b71', '#b76b71', '#bc6c73', '#b76b71', '#ba6d73', '#bc6c72', '#b86b71', '#bc6e75', '#b66d74', '#b86c72', '#b66c72', '#b86b71', '#b56b70', '#b66c72', '#bb6b72', '#b66c72', '#b3727d', '#917e9e', '#638fce', '#4f93e9', '#4a91f0', '#4990f0', '#4990f0', '#4a96e9', '#4aacc9', '#4bc89e', '#4eb9af', '#4ea1d0', '#4a94eb']],
    [5.88, ['#8c757a', '#8e7479', '#827276', '#95757a', '#a0747a', '#927378', '#93757b', '#8f757a', '#8b7579', '#8f767a', '#90767b', '#89767a', '#92767c', '#8b7478', '#847377', '#94757b', '#8a7377', '#8c7579', '#92767b', '#8f767b', '#8e777b', '#98767c', '#977379', '#8b7378', '#92757a', '#867175', '#877377', '#93757a', '#887377', '#907479', '#97747a', '#937379', '#8a7478', '#91757a', '#887377', '#8a7579', '#91757a', '#857477', '#91767b', '#987479', '#8b7378', '#90757a', '#907479', '#8a7478', '#8c7579', '#91757a', '#88757a', '#877a87', '#7b83a2', '#5990ce', '#5194e6', '#4b91e9', '#4b90e6', '#4d95e3', '#4ea8cb', '#4bc6a0', '#48bcac', '#48a4cc', '#4693e3', '#458fee']],
    [5.90, ['#71828a', '#698088', '#27726c', '#517c78', '#7a7f83', '#2b7267', '#5d7e7f', '#5c7a7b', '#407773', '#6e8381', '#668182', '#5b8080', '#718085', '#4f7b79', '#23726f', '#687f80', '#33756e', '#3d7873', '#65807c', '#44807d', '#6b7e81', '#797d80', '#707d82', '#527977', '#6c7f86', '#4d7675', '#1e726a', '#728387', '#2c7266', '#447977', '#807b7f', '#2f7369', '#677d80', '#677c7e', '#577b7d', '#5c7e7d', '#668282', '#3a7b78', '#557c7a', '#617a7b', '#347470', '#5d7c79', '#557978', '#507977', '#657f7d', '#6e8487', '#627a79', '#666f6e', '#658aa8', '#4795d4', '#5f9ade', '#3e8ede', '#2e7de2', '#4d87e9', '#51db7b', '#4eda70', '#45b1b4', '#4295dd', '#418cf0', '#408eeb']],
    [5.92, ['#7995a0', '#7f95ad', '#818ca7', '#7394a1', '#989abc', '#678b99', '#7595a5', '#8294ad', '#609298', '#7c9aa5', '#7593a3', '#738f9f', '#8294a5', '#8093a7', '#748ea2', '#8a9bb3', '#8092a7', '#5e929d', '#899fae', '#66939f', '#6890a2', '#78949c', '#6d90a1', '#778ea0', '#7b95a3', '#8d90af', '#6e919b', '#909bb7', '#7d8fa4', '#5d919a', '#8b9db3', '#628c96', '#6f92a3', '#7992a1', '#67909a', '#7b95a3', '#8297a7', '#7d90a7', '#7a95a6', '#8797ac', '#678da0', '#7394a6', '#7393a1', '#608f9c', '#77979d', '#7194a1', '#738ea1', '#7493a2', '#8b9bbc', '#7c9dcd', '#88a4bf', '#8ea2b6', '#6692cb', '#8d9fc0', '#79bc95', '#49acb5', '#3f97e6', '#3e8df2', '#3d91f1', '#3f8eea']],
    [5.94, ['#7ca9a9', '#8aa5b2', '#92a0b7', '#8ea7b5', '#92a6b9', '#a69bc3', '#95aaba', '#aea1cb', '#96a2bc', '#91a9b7', '#92a3ba', '#87a2b2', '#91a8b8', '#8ea3b3', '#8ea2b6', '#8ca6b5', '#a6a1c3', '#8fa0b5', '#a6aac7', '#aa9ec6', '#89a4b2', '#9dabc0', '#84a1ae', '#93a5b9', '#8ca7b2', '#88a1b2', '#93a3b9', '#84a5ac', '#aca2c8', '#93a6b9', '#9fa6c2', '#a8a0c6', '#87a5b0', '#9aa6be', '#87a4b0', '#8da6b5', '#8ca7b5', '#8ca4b0', '#8fa4b4', '#96a5b9', '#9ea0be', '#98a6bc', '#a9a6c5', '#8fa1b4', '#93aabc', '#8fa5b5', '#879fad', '#8fa5b0', '#84a9af', '#989ec7', '#899fc5', '#9da5af', '#95a2b9', '#90a7b4', '#6da2ca', '#4895e8', '#3c8ffc', '#3b8fed', '#3d8bdf', '#3d8ee9']],
    [5.96, ['#5eb798', '#64b69f', '#5cb599', '#60b79c', '#55b993', '#61b39d', '#57bd95', '#5ab697', '#69b4a2', '#5dbd9b', '#66b49e', '#66b4a0', '#63b89c', '#5eb59b', '#60b69b', '#55b994', '#59b698', '#5db799', '#4cbc92', '#6bb5a3', '#60b79c', '#5fb79d', '#6eb3a4', '#5eb69c', '#63b79f', '#5ab598', '#61b59c', '#52bc93', '#58b497', '#60b89d', '#4bbb90', '#6ab2a2', '#62b79c', '#5db79b', '#69b2a1', '#61b89c', '#61b79c', '#60b69a', '#5cb79a', '#54b794', '#65b49d', '#56b997', '#5db79a', '#6bb1a1', '#5eb99c', '#6cb6a4', '#65b5a1', '#62b698', '#5aba8f', '#66ada8', '#699fd7', '#4a9ce7', '#83a0c0', '#b6aa9c', '#719dcb', '#368ffc', '#3d91f8', '#3d8cd8', '#3d89d7', '#3d8feb']],
    [5.98, ['#3ac382', '#31c381', '#33c37f', '#2fc57e', '#2ec47d', '#2cc47d', '#2dc77e', '#1ec873', '#2bbf7c', '#21c978', '#22cb76', '#30c680', '#2ac67a', '#31c37f', '#35c381', '#2dc57d', '#26c779', '#35c381', '#18c86f', '#24c779', '#2fc67f', '#0ece6b', '#32c47f', '#2ac97b', '#29c47b', '#37c282', '#32c67f', '#2fc37e', '#2ac779', '#34c480', '#1dca73', '#26c677', '#30c67f', '#13cd6e', '#33c882', '#2ec67b', '#2ac179', '#38c282', '#31c57e', '#28c67a', '#33c380', '#26c678', '#1ece74', '#34c780', '#18c872', '#25c579', '#35c682', '#26ca73', '#38bf88', '#4baaba', '#4e9be3', '#3597f7', '#5b9edd', '#99a3b4', '#87a0bc', '#4c94e5', '#3c92fc', '#3f93f5', '#3d8ce5', '#3d8feb']],
    [6.00, ['#2ac879', '#18ca6f', '#2dc77b', '#1ccb71', '#26c877', '#2ac778', '#24ca76', '#29c979', '#1fa86b', '#1da465', '#21cb73', '#22ca75', '#21c974', '#23c875', '#27c876', '#22cc75', '#26c877', '#28a96f', '#22b66f', '#23c975', '#2cc87c', '#17ca6f', '#22c974', '#29c878', '#17cb6d', '#2cc87a', '#22c975', '#22c875', '#2dc87b', '#25c875', '#2bc879', '#24c876', '#29c676', '#23d579', '#1bb168', '#24ac6d', '#1dc371', '#29c879', '#23c974', '#24c876', '#2dc77a', '#25ca77', '#24cc75', '#28ad6f', '#16a566', '#1ec773', '#29c979', '#1dcb70', '#30bd89', '#4aa4cd', '#4493fb', '#4698ee', '#6b9fd3', '#93a2b9', '#729dcb', '#2d8efa', '#3a92fd', '#3d8feb', '#3a87d7', '#3d8fec']],
    [6.02, ['#27c877', '#25c976', '#27c976', '#26c877', '#26c876', '#28c877', '#26c876', '#28c878', '#23a46b', '#24bd73', '#29cf7b', '#26c877', '#26c876', '#26c877', '#26c977', '#26cc77', '#25ba72', '#23b06f', '#25c275', '#28ce79', '#2ac978', '#28c877', '#26c876', '#29c878', '#26c876', '#26c876', '#27c877', '#25c876', '#27c977', '#26c976', '#26c876', '#27c777', '#26cb77', '#2acd7b', '#24b06e', '#23ad6d', '#25c778', '#26c977', '#25c876', '#26c876', '#26c976', '#28cb78', '#28c476', '#22a76c', '#22b271', '#27c678', '#25cc75', '#23cc70', '#35ba90', '#50a1cf', '#449ae5', '#4199f1', '#639dd8', '#98a3b5', '#809ec1', '#4494ec', '#3791fe', '#3d8de9', '#3b86dd', '#3d8fed']],
    [6.04, ['#27c877', '#27c977', '#27c877', '#27c877', '#27c777', '#27c977', '#27cc79', '#26ca76', '#23ae70', '#24b972', '#28cd79', '#27ca77', '#27c877', '#27c877', '#27c977', '#27ce78', '#26be74', '#24b672', '#25bc73', '#27c676', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c777', '#27c777', '#27cd78', '#25bf74', '#24bb73', '#28c976', '#28cb78', '#27c877', '#27c877', '#27c977', '#27ca78', '#26c876', '#24c474', '#24b271', '#27c578', '#28cc79', '#1bd25c', '#2bc17c', '#46a4cb', '#3c99f0', '#4699eb', '#6fa0cf', '#8aa2bd', '#749ccb', '#4994ea', '#4091f5', '#3d91f2', '#3b8ce9', '#3d8fec']],
    [6.06, ['#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27ce79', '#25bf74', '#23af6f', '#24ab6c', '#27c476', '#27ca77', '#27c877', '#27c877', '#27ca77', '#27cb7a', '#26b972', '#23aa6e', '#23b170', '#27c977', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c777', '#27ca78', '#26ca79', '#24b672', '#218e65', '#26c376', '#27c978', '#27c877', '#27c877', '#27c877', '#27cb78', '#27ce77', '#24b26f', '#23a86b', '#27c479', '#29ca7d', '#23cb6d', '#36b993', '#50a2ce', '#4299ee', '#429af2', '#6b9fd2', '#96a3b8', '#779cc7', '#4794ea', '#3691fc', '#3c8fed', '#3a82c6', '#3d8feb']],
    [6.08, ['#27c878', '#27c875', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#26bf74', '#24b270', '#26b872', '#27ce78', '#27ca77', '#27c877', '#27c877', '#27c777', '#27cd78', '#26bf73', '#23ac6f', '#26c274', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c778', '#26c875', '#24b771', '#24b872', '#28d27a', '#27ca77', '#27c877', '#27c877', '#27c777', '#27ca78', '#26c675', '#25b271', '#25bb73', '#29ca7a', '#26cb78', '#1ecd67', '#2bc180', '#4ba5c9', '#4197f4', '#4098f0', '#76a0ca', '#8ca1bd', '#719bcd', '#4e94e6', '#3e91f5', '#3b90f0', '#3d8ce3', '#3e90ef']],
    [6.10, ['#28c77c', '#28c876', '#27c871', '#27c877', '#27c877', '#27c677', '#27d279', '#26cb77', '#25b771', '#25b370', '#26c476', '#27c877', '#27c877', '#27c877', '#27c777', '#27d07a', '#27ca77', '#23aa6d', '#26be73', '#26c676', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cc77', '#27cc78', '#24b972', '#22ab6e', '#25c075', '#27cb79', '#27c877', '#27c877', '#27c877', '#27cc78', '#26c875', '#25bb72', '#25b872', '#25bd75', '#28ca79', '#23cb71', '#2fbf88', '#4da3ce', '#3896fb', '#2896ff', '#6d9fd0', '#96a2b7', '#739bcd', '#4794eb', '#3a91fa', '#3d8feb', '#3d8cd6', '#3d8feb']],
    [6.12, ['#29c786', '#29c883', '#28c87a', '#27c871', '#27c876', '#27c777', '#27cc77', '#26b873', '#23a36c', '#25b971', '#27c776', '#27c877', '#27c877', '#27c877', '#27c877', '#27d07a', '#25b671', '#219c67', '#24b871', '#26c876', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cb78', '#26c476', '#24b671', '#24ab6e', '#26bd74', '#27cb77', '#27c877', '#27c877', '#27c977', '#27cb77', '#26c274', '#24a96d', '#23a96e', '#28c676', '#27cb7a', '#25c877', '#31be8a', '#4ea6c6', '#469aeb', '#4099f1', '#77a0ca', '#93a2b8', '#719dcf', '#4c95e9', '#3d91f5', '#3c8fe8', '#3c8cdb', '#3d8eea']],
    [6.14, ['#2ac692', '#28c68f', '#29c78a', '#28c87c', '#27c875', '#27c877', '#27d079', '#26cb77', '#24bc72', '#24ba73', '#27c676', '#27c977', '#27c877', '#27c877', '#27c777', '#27ca76', '#27cd79', '#24b570', '#26c074', '#27cb78', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27cb79', '#26c776', '#24b971', '#24b370', '#26c475', '#27cc78', '#27c877', '#27c877', '#27c777', '#27cb78', '#27ce79', '#24b571', '#26ba72', '#28c577', '#26cb76', '#22cb71', '#2bc080', '#47aabb', '#4196f4', '#3095fc', '#70a0ce', '#a7a7a9', '#7b9ec4', '#4494ee', '#3d91f5', '#3e8feb', '#3d8ae1', '#3d8fec']],
    [6.16, ['#2fc59e', '#27c697', '#29c68b', '#28c77e', '#27c877', '#27c577', '#27ca78', '#2ad57c', '#24a66c', '#23b571', '#27ca76', '#27c977', '#27c877', '#27c877', '#27c877', '#27ce79', '#27c777', '#23a26a', '#25b572', '#27cb78', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c677', '#27cb78', '#29d07a', '#25b871', '#24ae6e', '#26bc72', '#28c977', '#27c877', '#27c877', '#27c777', '#27ca78', '#28d27b', '#24a669', '#24b170', '#27c275', '#26ca77', '#26ca74', '#30be8a', '#4fa4ce', '#4796f0', '#3697f8', '#619dd9', '#97a2b4', '#6f9bce', '#3f94f2', '#3d91fd', '#3d8fec', '#3d8adc', '#3d8fea']],
    [6.18, ['#38c7ae', '#2ac3a0', '#29c691', '#27c77c', '#27c873', '#27c777', '#27cc79', '#27c776', '#229e6a', '#26bf74', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27cb78', '#25c172', '#23aa6f', '#24c775', '#27cb78', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27cb77', '#26c475', '#23a66e', '#25b570', '#26c375', '#27c978', '#27c877', '#27c877', '#27c677', '#27cd79', '#27c776', '#23a86c', '#21a96b', '#26c278', '#25cb76', '#25c972', '#33bc90', '#48a8c3', '#469be3', '#3f98ef', '#6d9ed3', '#a7a6aa', '#779dc7', '#4392ee', '#3d90f4', '#3c8ce0', '#3c89e1', '#3d8fec']],
    [6.20, ['#42c7bc', '#34c6ad', '#2bc694', '#29c782', '#27c878', '#27c777', '#27cc78', '#27cc78', '#24bb71', '#26c676', '#27ca77', '#27c877', '#27c877', '#27c877', '#27ca77', '#27ca76', '#26c174', '#24b972', '#26b972', '#27cd78', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca77', '#28d37a', '#26c875', '#25b671', '#26c074', '#27c977', '#27c877', '#27c777', '#27c977', '#27c476', '#29d27a', '#25c073', '#24b672', '#2acb7b', '#28c77a', '#1ed05f', '#2fbf87', '#45a7c1', '#4299ee', '#3e98f4', '#649ed9', '#99a4b2', '#7f9ec1', '#4793ec', '#3b94fe', '#4094fa', '#3d8ceb', '#3d8fea']],
    [6.22, ['#4bc9c5', '#36c6b2', '#2cc699', '#29c782', '#27c877', '#27c877', '#27ca78', '#24c374', '#21a168', '#24a76d', '#27ca76', '#27c977', '#27c877', '#27c877', '#27c977', '#27ca77', '#26c476', '#24a76c', '#25b16f', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c777', '#27c577', '#27d27a', '#25b470', '#21a66b', '#27c476', '#27ca77', '#27c877', '#27c877', '#27c877', '#27cb78', '#27cf7a', '#24ad6c', '#20a067', '#26c578', '#25cb76', '#22ca6f', '#36ba92', '#4ba5cb', '#4a97f1', '#429af2', '#68a1d0', '#94a3bb', '#769cca', '#3c91f3', '#368ffb', '#3c8fec', '#3b85d3', '#3d8de8']],
    [6.24, ['#48c8c2', '#2fc6ad', '#29c597', '#28c77f', '#27c876', '#27c877', '#27ca78', '#26c976', '#24b16f', '#25be73', '#27d17b', '#27c977', '#27c877', '#27c777', '#27ca77', '#27ca78', '#26b972', '#24af6f', '#26c074', '#27d179', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27ca77', '#27d079', '#24af70', '#24b772', '#27c976', '#27ca78', '#27c877', '#27c877', '#27c877', '#27ca78', '#26c775', '#24b56f', '#24be74', '#29cd7d', '#28cb79', '#1ed060', '#30bf8a', '#4da3d0', '#459aec', '#419fd7', '#6aa1c9', '#8ea0ba', '#7d9dc2', '#4992e5', '#398adf', '#3a85c6', '#3c87db', '#3c8be1']],
    [6.26, ['#47c8c2', '#2fc5ac', '#28c691', '#28c77a', '#27c878', '#27c977', '#27cb79', '#26c876', '#23ab6d', '#24b672', '#27ca76', '#27c977', '#27c877', '#27c777', '#27c977', '#27d47a', '#25c274', '#24b471', '#25b872', '#27c576', '#27ca77', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#27c978', '#27cd78', '#24b972', '#24b671', '#27c876', '#27ca78', '#27c877', '#27c877', '#27c877', '#27cb78', '#26c576', '#24c075', '#23ab6b', '#27c578', '#25cc76', '#24c871', '#32bb90', '#4fa1d4', '#32a3d7', '#3a9fe0', '#6b9ed2', '#8fa0b9', '#7a9dc6', '#4593eb', '#358bdf', '#3b8be1', '#3c88d8', '#3c8ade']],
    [6.28, ['#41c8ba', '#2dc6a9', '#27c587', '#26c876', '#27c877', '#27c977', '#27cb78', '#25bf73', '#24ae6f', '#24ad70', '#26c476', '#27c977', '#27c877', '#27c877', '#27c777', '#27ca77', '#23b371', '#23aa6d', '#25b672', '#27cb77', '#27c877', '#28c877', '#28c877', '#28c877', '#28c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca78', '#26c877', '#24af70', '#219b67', '#26c375', '#27ca77', '#27c877', '#27c877', '#27c877', '#27ca78', '#26c777', '#25b571', '#23aa6b', '#28c579', '#28c979', '#1dcd65', '#30bc8d', '#549cdb', '#489aeb', '#479be8', '#729fcf', '#8aa2bd', '#779fcd', '#4894e6', '#3b8ff1', '#3c8deb', '#3b8ad2', '#3d8ee8']],
    [6.30, ['#38c6ae', '#2ac4a5', '#27c879', '#27c876', '#27c877', '#27c977', '#27c877', '#26c375', '#25b772', '#25b971', '#27cb76', '#27c977', '#27c877', '#27c677', '#27c877', '#28d379', '#26c776', '#25b26f', '#26be73', '#26c877', '#2aca76', '#29c877', '#26c879', '#21c879', '#2ac875', '#2bc876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27cb78', '#25be72', '#25b470', '#27ce77', '#27cb78', '#27c877', '#27c877', '#27c877', '#27cb78', '#26c476', '#25b26f', '#25ba72', '#28cb79', '#2aca7d', '#23cb6f', '#28c96f', '#4aa8be', '#3a98f5', '#3197fb', '#6a9fd3', '#9aa4b4', '#759dca', '#4a94ea', '#3e92f6', '#3d90f2', '#3d8be0', '#3e90ef']],
    [6.32, ['#2ec59e', '#28c787', '#26c877', '#27c876', '#27c877', '#27c877', '#28cf7a', '#26cd79', '#25af6e', '#25b471', '#26c476', '#27c977', '#27c877', '#27c877', '#27c576', '#27d079', '#26c475', '#23a36b', '#25bc72', '#2ec674', '#27c878', '#1ac87a', '#2cc874', '#1ac87c', '#15c87e', '#2ac875', '#2bc877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c877', '#28cb78', '#26cc77', '#24b570', '#22a86e', '#25bd73', '#27c977', '#27c877', '#27c877', '#27c677', '#27cf7a', '#26cb77', '#25b771', '#24af71', '#26bb75', '#25cb78', '#21cb70', '#31bd90', '#579dd7', '#4798ef', '#2a98fd', '#6b9ed4', '#8ea2ba', '#6d9cd0', '#4d95e9', '#3d91f9', '#3c8eea', '#3b8ad7', '#3d8fea']],
    [6.34, ['#2bc690', '#28c97e', '#27c877', '#27c877', '#27c877', '#27c777', '#27cc78', '#26bc73', '#22a86f', '#25bb73', '#26c876', '#27c977', '#27c877', '#27c877', '#27c977', '#28cf79', '#24b271', '#1f9967', '#2aba6f', '#24c779', '#0ec97f', '#06c97a', '#4ac960', '#40c967', '#19c87d', '#13c87f', '#2ac876', '#2bc877', '#27c877', '#27c977', '#27c877', '#27c877', '#27ca77', '#26c375', '#24b270', '#23ae6f', '#25c075', '#28cb77', '#27c977', '#27c877', '#27c877', '#27cb77', '#26be74', '#22aa6e', '#24b06e', '#28c677', '#28cb7d', '#25cb73', '#2ec381', '#47a7bd', '#4099f0', '#3a98f4', '#80a1c2', '#aaa6a5', '#739ccc', '#4694ec', '#3f91f1', '#3c8ee5', '#3c8bdf', '#3e8feb']],
    [6.36, ['#29c785', '#27c977', '#27c877', '#27c877', '#27c877', '#27c977', '#27cd78', '#26ca78', '#24ba72', '#25ba73', '#27c676', '#27c977', '#27c877', '#27c877', '#27c776', '#27cb78', '#28d27b', '#29b871', '#28c173', '#09ca81', '#05ca7b', '#7dca43', '#77ca49', '#4ac960', '#43c966', '#21c878', '#13c880', '#27c978', '#2bc976', '#28c877', '#27c877', '#27c777', '#27cb77', '#26ca78', '#25c273', '#24b370', '#26c175', '#28cb78', '#27c877', '#27c877', '#27c877', '#27cd79', '#27d27b', '#25be71', '#26b773', '#26c478', '#25cc70', '#24cb73', '#2ebe8a', '#4aa8bd', '#4c98ea', '#2596ff', '#5c9edc', '#9ea4b0', '#819ec4', '#4c94e5', '#3b91f9', '#3f90f5', '#3b8ce4', '#3e90eb']],
    [6.38, ['#28c87c', '#27c875', '#27c877', '#27c877', '#27c777', '#27c777', '#27cb79', '#25c977', '#22a66c', '#25ac6f', '#27ca78', '#27c877', '#27c877', '#27c877', '#27c777', '#27cd79', '#29c674', '#269c66', '#1db674', '#0aca7c', '#69cb4b', '#b6cc2f', '#b3cb30', '#83ca45', '#4bc961', '#42c968', '#26c876', '#11c881', '#27c878', '#2bc876', '#29c877', '#27c777', '#27cb78', '#27d27a', '#25b170', '#24ae6e', '#26c175', '#27c777', '#27c877', '#27c877', '#27c677', '#27ca77', '#27ce7a', '#229e68', '#24af70', '#26c278', '#28c878', '#24c971', '#2fbe8a', '#4da3cb', '#4b92fa', '#4498ec', '#6ca0ce', '#98a4b3', '#689bcf', '#288dff', '#3d92fc', '#3e8ee0', '#3b89dc', '#4090ea']],
    [6.40, ['#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27cb78', '#26c876', '#23a369', '#26c775', '#27cb76', '#27c877', '#27c777', '#27c777', '#27c777', '#28cc77', '#28c374', '#23b070', '#14ca7d', '#3ecc62', '#dfcb13', '#ffcc00', '#bfcb2d', '#aecb32', '#81ca46', '#4ac95e', '#42c967', '#29c875', '#0ec881', '#25c878', '#2dc772', '#29c676', '#27cb78', '#26c576', '#25b370', '#24b770', '#26c375', '#27c978', '#27c977', '#27c777', '#27c777', '#27cc78', '#26c576', '#23ab6c', '#24b270', '#26c376', '#24cc73', '#24c973', '#31bc89', '#47a4c8', '#439be2', '#4992f8', '#6a9cd7', '#a6a7a2', '#85a0bb', '#4695f2', '#4195ff', '#4493e2', '#3e8ce3', '#4492e6']],
    [6.42, ['#27c877', '#27cc78', '#27c878', '#27ca77', '#27c977', '#27c877', '#28d379', '#27cb78', '#23b270', '#26bc73', '#28c977', '#27cb78', '#27c877', '#27ca77', '#28cb78', '#2acc78', '#26c276', '#1fb773', '#3bb766', '#39cf65', '#75cc3e', '#ffcd00', '#ffce00', '#c5cb2d', '#b7cc31', '#87ca41', '#52c95b', '#41ca68', '#2aca75', '#0dc984', '#23c878', '#2bcb77', '#28cc77', '#28cf7a', '#26c574', '#24b771', '#26c274', '#27cb77', '#27ca77', '#27ca78', '#27c977', '#27c879', '#28d97e', '#27c674', '#25b471', '#29c77a', '#26c878', '#19d35c', '#33be94', '#46a4cf', '#44a4db', '#4ca2d4', '#7b9adf', '#92a5bc', '#83a5cd', '#4e96d2', '#4994dd', '#5da6ff', '#5198f2', '#4792d4']],
    [6.44, ['#26c676', '#28d17a', '#26c675', '#26c777', '#27c978', '#26c175', '#28cd79', '#24c276', '#21a26a', '#24b26f', '#26c776', '#28ca79', '#28cf7a', '#28c977', '#26c675', '#26ce78', '#25c075', '#239c68', '#36ba6c', '#43cb67', '#22cb6d', '#57d04a', '#ffd000', '#ffd100', '#d3cb27', '#b7cb30', '#8acb3f', '#58cd58', '#41c766', '#2cc872', '#11d083', '#21be76', '#2cd479', '#2bd57b', '#24ac6d', '#219867', '#26ce79', '#26c675', '#27c977', '#26cd77', '#26bf74', '#28cf78', '#28d17c', '#21a367', '#25af6a', '#28ce7c', '#28cb77', '#29d07b', '#37ba9d', '#3eaaaa', '#3bb1b6', '#39b1a9', '#5ea79f', '#a4a8c4', '#85a2d2', '#438baf', '#277c80', '#4993b8', '#4d91c3', '#3f86a7']],
    [6.46, ['#25c074', '#23ad6c', '#24b771', '#24c374', '#24b972', '#25af6e', '#25c875', '#23ac6d', '#219d68', '#25ba72', '#24b26d', '#25b370', '#27c777', '#27ae6d', '#20bc75', '#23c679', '#1fa06b', '#1da36d', '#2cc574', '#31ac68', '#41ba65', '#1dc669', '#45aa43', '#f0c605', '#ffcf00', '#cfcb28', '#b9cb30', '#9cc93a', '#61bc4f', '#46ca65', '#37ba69', '#0ca774', '#1dc077', '#2aba70', '#208a61', '#26ca79', '#25b36f', '#25b270', '#25c576', '#24b66f', '#24ad6f', '#25c575', '#23aa6e', '#23a36d', '#26c376', '#23a76d', '#23b76d', '#1ecc62', '#29a879', '#28b77a', '#1cc06d', '#26a976', '#64ad95', '#88aab8', '#7a95aa', '#47818e', '#297560', '#2b7664', '#2e7269', '#33797b']],
    [6.48, ['#25bd73', '#23a067', '#24af6f', '#25c275', '#219765', '#25bd73', '#25bd72', '#23ac6e', '#23ad6e', '#22ac6c', '#209d67', '#25b973', '#2cb56e', '#179f6c', '#12ba78', '#3db762', '#32a560', '#1cba75', '#1aaa6f', '#28a96b', '#33bc6f', '#3ebb64', '#19a361', '#38bc52', '#ddca10', '#ffce00', '#decc22', '#c0b625', '#9dc034', '#5fc051', '#3db35e', '#31b365', '#0bba7f', '#19ab70', '#26b871', '#24aa6d', '#22a16a', '#22a46b', '#24bb71', '#23a36b', '#24b26f', '#25b872', '#24ae71', '#23b971', '#23a76c', '#219868', '#22ab72', '#22b76b', '#1f9b60', '#28b273', '#0ab95a', '#21b670', '#68b59e', '#96a3b2', '#7191a4', '#33706e', '#266e67', '#2e6c68', '#2c6a61', '#327471']],
    [6.50, ['#26c375', '#26c074', '#26c777', '#26cc79', '#26bc74', '#26c775', '#28c274', '#25b470', '#25ba71', '#21ac6e', '#28c376', '#2fc773', '#1bc57c', '#04bf7f', '#52ca59', '#86c543', '#4cbc5a', '#2ab266', '#1dad6f', '#1cbe77', '#2cc575', '#30c775', '#45c365', '#23c66d', '#39c859', '#d7cd12', '#ffd300', '#e0c61d', '#b9c630', '#98ca3c', '#5cba51', '#4bc25c', '#3ec365', '#1dc57b', '#25c075', '#25aa6e', '#25bb73', '#26c174', '#27cc78', '#25bd74', '#26c073', '#26c376', '#25c276', '#24b570', '#24a76d', '#25be73', '#26c578', '#28cd7b', '#26b972', '#29c579', '#22c776', '#35c282', '#6cb4a4', '#81a2aa', '#778da3', '#447c7e', '#2c6b6a', '#2f6b6d', '#32706f', '#357472']],
    [6.52, ['#27c777', '#27c978', '#27c977', '#27cd79', '#27c977', '#27c877', '#28cf7a', '#27c977', '#24c175', '#25b36f', '#2ec575', '#20cb78', '#03c883', '#2ec963', '#aece2c', '#acd037', '#7ecc45', '#50bc57', '#34c06a', '#21c87a', '#1ec97b', '#2cc777', '#32c775', '#45c867', '#2ac96b', '#36c85e', '#c1cc1e', '#ffcf00', '#eecb17', '#cbd329', '#aec92f', '#83ca45', '#35cb70', '#26cb78', '#25bf72', '#25af6e', '#26ca76', '#28cf79', '#27cb77', '#27c877', '#27c978', '#27cc78', '#26cb78', '#25b671', '#25b771', '#26c475', '#28cb79', '#28ca78', '#29c878', '#2aca79', '#0cd069', '#16c872', '#69b8a2', '#9dacbf', '#6f909e', '#367073', '#2c6c6b', '#316f6f', '#377775', '#347372']],
    [6.54, ['#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c777', '#27cc79', '#27cd79', '#23a66c', '#27b769', '#24c875', '#16c982', '#30c875', '#89c748', '#ecca25', '#d9cf35', '#a9c83a', '#82b63a', '#52c35a', '#32c96d', '#24c975', '#1cc87b', '#29c877', '#2dc875', '#42c869', '#2bc96c', '#28c661', '#aecc24', '#ffcd00', '#fccc0c', '#becb22', '#4ec85c', '#21cb7a', '#25ca78', '#25b771', '#22a76a', '#24b872', '#27c978', '#27c977', '#27c877', '#27c977', '#28cd79', '#27cc78', '#24ac6f', '#23b16e', '#26c075', '#27c877', '#27c877', '#28c878', '#2dc67a', '#20cb74', '#21c876', '#66b19b', '#91a1b5', '#698998', '#3d7577', '#2a6c6a', '#347473', '#397978', '#316e6e']],
    [6.56, ['#27c877', '#27c977', '#27c877', '#27c877', '#27c877', '#27c777', '#28ce7a', '#26bf71', '#24ab65', '#27c074', '#24c789', '#29c68b', '#6cc56f', '#92c45d', '#acc658', '#c9c955', '#c3c246', '#a5ba3c', '#88c642', '#5cc958', '#3bca6a', '#2bc973', '#1cc87c', '#29c876', '#2bc876', '#41c86b', '#2fc86b', '#2ac967', '#a8cb2e', '#c0cb22', '#3ac95f', '#18c879', '#24ca79', '#26c375', '#24b26f', '#24b571', '#26c375', '#27cc78', '#27c877', '#27c877', '#27c677', '#27cb78', '#26c275', '#24b06e', '#24b26f', '#26c375', '#27cb78', '#27c877', '#28c877', '#2ac778', '#1bcb6e', '#23c477', '#7dafaf', '#adabcc', '#698e9a', '#387476', '#387676', '#3a7a77', '#316b6e', '#306d6d']],
    [6.58, ['#27c877', '#27c877', '#27c877', '#27c877', '#27c778', '#27c577', '#27cd73', '#2aca7d', '#29ba7f', '#26c090', '#1dc29c', '#45c28b', '#59c69c', '#75c994', '#83c682', '#98c981', '#b8c767', '#c2c64b', '#aec83f', '#8cca41', '#5cca57', '#3ec969', '#2dc972', '#1dc87b', '#2ac878', '#2dc875', '#38c76f', '#3ac869', '#59c958', '#3ec964', '#1bc87b', '#23c679', '#28cb78', '#29cf79', '#26c777', '#24b06f', '#25be74', '#27c977', '#27c977', '#27c877', '#27c477', '#27ca78', '#28d47b', '#24b972', '#25b571', '#26c575', '#27c978', '#27c877', '#27c878', '#2cc779', '#1fca73', '#0fcd6d', '#5bb99a', '#a2afc4', '#7393a1', '#427e7e', '#357572', '#306e6d', '#30686d', '#306e6d']],
    [6.60, ['#27c776', '#27ca78', '#27ca78', '#27cb7a', '#27ca7b', '#27cb6a', '#2cce7e', '#25c187', '#199f84', '#23af9c', '#1cc5ab', '#53cece', '#6bcbc6', '#76d3c9', '#7ecbb3', '#82cba9', '#92ca8e', '#b4c768', '#d4ca42', '#b3cb38', '#81ca48', '#5ac959', '#3cc969', '#2dc972', '#1dc87a', '#29c879', '#27c977', '#3bca6b', '#42ca6b', '#21ca77', '#2ac978', '#2bc979', '#26c777', '#30ce7e', '#1fac6a', '#26b171', '#26c374', '#26c876', '#27c977', '#27cf79', '#27ca77', '#28d07a', '#28d27b', '#22a76a', '#23a76b', '#26c677', '#27ca79', '#27c876', '#2aca78', '#2aca79', '#24cc77', '#27ca7b', '#6eb2a3', '#9aa3bb', '#688e9a', '#307472', '#306c6d', '#2e6d6c', '#2e6b6b', '#306e6d']],
    [6.62, ['#26c274', '#26cc78', '#27ca78', '#26ba78', '#29d26c', '#27c374', '#25c58e', '#18c894', '#25b09c', '#71d8e4', '#75d9e9', '#67cdf9', '#76d0fe', '#6ac6dc', '#6ccbde', '#76ccc9', '#7ccb9e', '#98c36f', '#cdc845', '#f6cd0d', '#bfca20', '#85cc40', '#5dca55', '#3ec76b', '#23c975', '#15c97d', '#28c57c', '#25c972', '#1bcc72', '#26c576', '#14cd6b', '#24c977', '#1dcd72', '#15d16f', '#28af74', '#26b773', '#2ccb7b', '#25c777', '#25b973', '#26d079', '#26bc74', '#26c274', '#2ad77c', '#22ab6f', '#25b973', '#26cf79', '#26c174', '#27c876', '#28ca79', '#29bf76', '#1cc06f', '#20ca74', '#60b49b', '#a3a7c4', '#8199ad', '#387676', '#2a6e69', '#2d746b', '#2e6b6b', '#2f706c']],
    [6.64, ['#25bc72', '#28c675', '#24aa71', '#25b564', '#21c16d', '#20af88', '#21b19b', '#3eccb6', '#9ae9ff', '#64cbf7', '#48b7ec', '#1b9ad6', '#3db6f4', '#51bdf2', '#57badc', '#74d5e0', '#77caaa', '#82ba74', '#aec052', '#f1ca19', '#ffce00', '#c4cd1c', '#8ec543', '#6bc360', '#3ac66f', '#32c072', '#30bb83', '#33c087', '#32be84', '#35b683', '#30bf82', '#1eb573', '#2eb580', '#29ce7e', '#30c480', '#3bc187', '#2abe77', '#23ad6e', '#24b371', '#25b772', '#23ad6e', '#25ab6f', '#25bb72', '#219967', '#24b971', '#25b671', '#23a268', '#25b771', '#26b571', '#23a86b', '#18b569', '#2cbf7b', '#60b29a', '#8da3b4', '#70949e', '#31736f', '#287068', '#2b786a', '#2e706b', '#2e706c']],
    [6.66, ['#26bc73', '#24b374', '#21a65d', '#21be6a', '#1fb78a', '#26b5a3', '#48c6bf', '#97e8ff', '#37aae8', '#0084c9', '#008ccb', '#0073bc', '#007ebe', '#1fa2e0', '#60c8ff', '#6bc9d9', '#68c1c2', '#77bba0', '#a6c174', '#e2c940', '#face1b', '#ffcc00', '#d4c41c', '#c1bd4c', '#a3c158', '#76b982', '#6db7ad', '#71bcae', '#75bbac', '#6db6ab', '#81bcbb', '#70bcad', '#7dacb5', '#85b2ba', '#54bc98', '#35cd85', '#29ba76', '#229f68', '#25b972', '#25b672', '#25ad70', '#25b773', '#26be74', '#25b771', '#25c174', '#26c174', '#22a46a', '#25b572', '#26b370', '#22a36c', '#20be70', '#2fc17d', '#60b599', '#99a6ba', '#7793a2', '#336e71', '#2b6a68', '#2f706b', '#306c6d', '#2f6f6d']],
    [6.68, ['#27c576', '#29cd74', '#25c16f', '#26c390', '#2cbfa8', '#49c7c4', '#8de2ff', '#0f96da', '#1792ce', '#1097ce', '#006dbd', '#0084c7', '#0071b9', '#0072ba', '#3eb3ed', '#6ccdfe', '#75c1d3', '#7ebdc4', '#a8c59c', '#d8cb60', '#eccb3c', '#f7cd19', '#ffca00', '#f0c729', '#e3ca6e', '#a6c4d0', '#acc1d5', '#a7c2d0', '#a0c2cc', '#a4c1ce', '#abc8d4', '#a9cbd3', '#9bbdc6', '#a7a2d0', '#7d9cb3', '#3cca8b', '#20d777', '#26bc74', '#26cc76', '#26c775', '#26bb74', '#27cc78', '#26cb78', '#25bc74', '#26bd73', '#28cf79', '#26c675', '#29d079', '#27c978', '#29c178', '#1dc971', '#26c77a', '#5fb799', '#91a6b6', '#7491a3', '#3f7679', '#2e6b6c', '#2f6c6c', '#306c6d', '#306d6d']],
    [6.70, ['#27c877', '#2ace73', '#27c58c', '#20c19d', '#47cbbe', '#8be3fb', '#0996da', '#007cc4', '#59b3dd', '#69bee2', '#0a98d0', '#0072c1', '#007ac1', '#007ec2', '#3eb2e3', '#6dc5f2', '#74c1f6', '#8ac4d1', '#b1c8b2', '#c6ca90', '#d9cb63', '#ebcc35', '#edcb1a', '#d8cb66', '#b4ced6', '#b2ccdb', '#b2c9d8', '#b7ccda', '#afc8d5', '#b8ccdc', '#b6cedb', '#abc7d2', '#93b3c1', '#7f9db5', '#81a1b5', '#41b28c', '#29c879', '#27ca76', '#27ca77', '#27ce78', '#27c778', '#27cd79', '#26c676', '#25b671', '#24a76c', '#26bb73', '#27cb78', '#28ca77', '#29c978', '#29c977', '#1dcc73', '#26c678', '#6bb5a0', '#8ea3b5', '#6f8d9d', '#3d7776', '#2d6b6b', '#2f6d6d', '#306c6d', '#306d6d']],
    [6.72, ['#27c87b', '#2acb83', '#16be8c', '#32c8a7', '#97edfe', '#2eace9', '#0075bf', '#8ccae7', '#bde0f1', '#7ec4e5', '#60bbe1', '#27a6d8', '#0063b4', '#0081c6', '#58c0f2', '#82cef3', '#7ec5e7', '#8bc6f6', '#b0c9c7', '#bbcab2', '#c4cb97', '#ddcc59', '#ddcc52', '#aecacd', '#afcada', '#b0cbd7', '#afc9d6', '#afc9d6', '#b0cbd5', '#b5ceda', '#b1cad6', '#97b3c4', '#7a9eb2', '#9fb8c8', '#87b5b7', '#35bb82', '#1eca74', '#28c977', '#27c877', '#27c877', '#27c977', '#27ca77', '#26c074', '#25b26f', '#24af6d', '#27cd79', '#27cb77', '#27c877', '#28c778', '#2cc77a', '#18cb6f', '#28c478', '#73b2a6', '#94a6ba', '#71919f', '#43777c', '#2d6c6b', '#2f6d6d', '#306d6d', '#306d6d']],
    [6.74, ['#29c784', '#17c282', '#11bd90', '#84e4ed', '#6bcbff', '#0081c6', '#5bb7dd', '#b5dbef', '#d2e9f4', '#b9ddf1', '#a3d7ee', '#5eb7dc', '#0086c6', '#1b9dd9', '#7ad0fb', '#88c9e6', '#84c6e1', '#9ec7de', '#a5caf3', '#b0cad4', '#c1cba3', '#ceca82', '#b2caca', '#adcada', '#afcad7', '#afcad6', '#aec8d5', '#b0cad8', '#b5cfd9', '#b0cbd5', '#97b1c3', '#7a9db0', '#98b6c3', '#adc1cf', '#8fafbf', '#4cb596', '#26c878', '#24ca76', '#27c877', '#27c877', '#27c677', '#27cf79', '#27ce79', '#24bc71', '#24b36f', '#26c275', '#28ca77', '#27c877', '#28c778', '#2ac878', '#1acc70', '#13d071', '#65b8a0', '#91aab8', '#6f909d', '#397474', '#296a69', '#2f6c6c', '#306d6d', '#306e6d']],
    [6.76, ['#2ac78d', '#16c091', '#44cbbf', '#8adbff', '#0f9adb', '#006ebb', '#059ed3', '#7ecee9', '#9ccee9', '#e8f5fb', '#c0e1f1', '#38a0d2', '#249cd6', '#62c3f1', '#8dd2f7', '#7dc6e7', '#95c7de', '#afc8d5', '#b2cad8', '#a5caf0', '#b6cac3', '#b4cacd', '#b0cad9', '#b0cad8', '#b0cad6', '#afc9d6', '#b2cbd7', '#b4ced8', '#afc8d5', '#98b3c4', '#7b9eb3', '#92b1bf', '#aec4d0', '#acb8cf', '#7bb3b2', '#41b689', '#26c476', '#25ca77', '#27c877', '#27c877', '#27c877', '#27ca78', '#25c676', '#23a56b', '#23b36f', '#26c175', '#28ca78', '#27c877', '#29c778', '#2cc878', '#19cb70', '#22c577', '#72afa6', '#97a2bb', '#658996', '#326f6f', '#2f6d6c', '#2f6c6c', '#306d6d', '#306d6d']],
    [6.78, ['#2dc698', '#23c29d', '#5cd0d3', '#6dccf6', '#008fd0', '#006aba', '#0063ba', '#0090d0', '#85d1ec', '#a6d6ec', '#5fb4db', '#329ed5', '#3cabe2', '#7ed2f8', '#7fc8e9', '#8ac6e0', '#a5c8d7', '#b2cad4', '#b0cad4', '#afcad6', '#aecadd', '#afcad7', '#b0cad6', '#b0cad6', '#afc8d6', '#b0cad6', '#b3cdd9', '#b0c9d5', '#99b5c6', '#80a0b5', '#92b0c1', '#a7c4cc', '#a5bfcb', '#a3bbc9', '#81b5b5', '#4cba92', '#24c577', '#24ca76', '#27c877', '#27c877', '#27c777', '#27ce79', '#26c776', '#25b571', '#25b471', '#26c375', '#27cb77', '#27c877', '#29c878', '#2bc879', '#1eca72', '#19cb71', '#60b49b', '#aaabc9', '#7a96a5', '#40767a', '#306d6e', '#2f6d6c', '#306b6d', '#306d6d']],
    [6.80, ['#30c5a0', '#2bc4a6', '#6bd2e8', '#5dbff2', '#0a95d4', '#0082c3', '#006cbc', '#0062b9', '#0091cd', '#31a2d2', '#2c9ad4', '#2ea4dd', '#70cbf9', '#7fcaf0', '#88c6e1', '#9fc9db', '#afcad6', '#b0cad6', '#b0cad6', '#b0cad4', '#b0cad6', '#b0cad6', '#b0cad6', '#afc8d6', '#aec9d6', '#b5ced9', '#b2cad6', '#9cb6c7', '#80a2b6', '#8dacbd', '#aac2ce', '#a2bec9', '#aac1cf', '#afbcd1', '#8ab4b9', '#49b491', '#2ac57c', '#26c876', '#27c877', '#27c877', '#27c477', '#27c677', '#29da7c', '#25b971', '#24b671', '#26c376', '#27c877', '#27c877', '#29c779', '#27c876', '#21ca73', '#27c67a', '#66b89e', '#9cabbe', '#6b8f9a', '#316e6f', '#2e6c6d', '#2f6c6c', '#306a6d', '#306d6d']],
    [6.82, ['#32c5a6', '#3bc7b7', '#6bd2e6', '#5bbfec', '#29a3dd', '#0091cf', '#007ec0', '#0066b7', '#0063b3', '#048ecb', '#3dade4', '#6fcdfb', '#7fccf2', '#83c5e2', '#9ac6dc', '#aacad8', '#b0cad6', '#b0c9d6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#afc9d5', '#aec9d6', '#b6cfda', '#b2ccd7', '#9eb8c8', '#82a3b7', '#89a8b9', '#aac4ce', '#a4beca', '#a1bec8', '#a4bfc9', '#adb8d1', '#82adb7', '#3cbc8b', '#25ca77', '#25ca75', '#27c877', '#27c877', '#27c777', '#27cb78', '#26cb77', '#24a169', '#24ab6d', '#27c776', '#27c977', '#27c877', '#28c776', '#2bc879', '#25c877', '#22c775', '#5db598', '#ada5cb', '#738fa1', '#2d6e6e', '#2b6c6a', '#32706e', '#2d666a', '#316f6e']],
    [6.84, ['#31c5a4', '#39c8b3', '#61cddf', '#5cc0ed', '#37a8e1', '#1a9bd9', '#008ed0', '#0089cc', '#109bdb', '#59c1f0', '#7fd1f8', '#82cdf3', '#84c4e3', '#99c7dc', '#a9c9d8', '#b1cad6', '#b0cad6', '#b0c9d6', '#b0cad6', '#b0cad6', '#b0cad6', '#afc9d6', '#aec9d7', '#b6cfda', '#b2cbd7', '#9eb8c7', '#84a3b7', '#86a6b8', '#abc4ce', '#a4beca', '#a3beca', '#a2bec9', '#a4c1c9', '#b5bfd6', '#84b5b7', '#3cc189', '#2bc67c', '#27c977', '#27c977', '#27c877', '#27c777', '#28cc78', '#29ce79', '#25be73', '#25c275', '#27cb79', '#28cb78', '#27c977', '#28c877', '#24c976', '#23c977', '#20c875', '#5dba99', '#8ca8b6', '#7b96a6', '#407679', '#326e6d', '#2e6b6c', '#2e6a6b', '#357472']],
    [6.86, ['#33c6a6', '#41cebc', '#5cd0db', '#58bfe6', '#52b9e9', '#48b8e5', '#4fbef3', '#50bdf1', '#7ad4ff', '#8cd3f6', '#83caec', '#82c6e2', '#9bc7db', '#aac9d8', '#b1cad6', '#b0cad6', '#b0cad6', '#b0c8d6', '#b0cad6', '#b0cad6', '#afc9d6', '#afc9d6', '#b4ced9', '#b1cbd6', '#9eb9c9', '#86a6b9', '#84a5b7', '#abc4cf', '#a4beca', '#a4beca', '#a3beca', '#a2bec8', '#a6bfcc', '#b2b9d5', '#85aab7', '#41b78d', '#2cc77b', '#27ca77', '#27c978', '#27c878', '#27c977', '#28ca78', '#26c976', '#24b16f', '#229e69', '#26c575', '#27cb78', '#27c877', '#28c877', '#2bc779', '#15cd6d', '#2bc47b', '#63b49c', '#9aa4be', '#708f9f', '#296b6b', '#236663', '#2e696a', '#3a7976', '#357472']],
    [6.88, ['#2fc5a2', '#2fc3ac', '#5cd0d4', '#62cbe2', '#5acadc', '#66cee8', '#71caee', '#7cc9f1', '#86cdee', '#84c6e5', '#83c5e1', '#9fc8db', '#accad7', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0c8d6', '#b0cad6', '#b0cad6', '#aec8d5', '#b5cfd9', '#b3cbd7', '#a2bcca', '#89a7ba', '#81a2b5', '#abc3ce', '#a5bfcb', '#a4beca', '#a4beca', '#a4beca', '#a2bec8', '#a1bfc8', '#abbfce', '#84b0b8', '#3bbb85', '#23cb78', '#25c975', '#27c777', '#27c877', '#27c877', '#27ca77', '#27cc78', '#23b16f', '#23ab6d', '#27cc77', '#27c977', '#27c877', '#28c877', '#27c977', '#27c878', '#32c481', '#5db69a', '#86a5af', '#7e95a8', '#3d7579', '#296767', '#367473', '#3a7b76', '#32706f']],
    [6.90, ['#2cc596', '#1ebd98', '#34c5b3', '#4bd1c3', '#45c3be', '#5fc1d4', '#78bfe5', '#80c2e6', '#86c5e2', '#8ac5de', '#a3c9da', '#aecad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0c7d6', '#afc9d5', '#aec8d4', '#b4ceda', '#b3cdd8', '#a5c0cc', '#8aa8bc', '#7fa1b3', '#a9c3cd', '#a5bfca', '#a4beca', '#a4beca', '#a4beca', '#a2beca', '#a2beca', '#a5c0cb', '#adbcd0', '#8faec0', '#44b98e', '#24c876', '#27c976', '#27c877', '#27c777', '#27c877', '#27ca78', '#26cc78', '#25b571', '#24b771', '#26ca76', '#27ca77', '#27c877', '#2ac878', '#2ac877', '#0fcf6a', '#23c779', '#64b89e', '#96a7bc', '#708e9e', '#2d6a6b', '#317270', '#3b7c78', '#32706f', '#306d6d']],
    [6.92, ['#2ac78c', '#2bc797', '#17c798', '#27bfa8', '#44b4b6', '#6bb5d5', '#88bfe6', '#92c6e2', '#9ac7db', '#a8c8d8', '#afcad7', '#b1cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#afc8d5', '#adc7d4', '#b5ced9', '#b4cdd8', '#a6c1cf', '#8caabc', '#7c9eb3', '#a7c1cc', '#a5bfcb', '#a4beca', '#a4becb', '#a4bec9', '#a3beca', '#a5bec9', '#a6bfc7', '#a4bdca', '#aabccc', '#82b2b5', '#34b485', '#1fc474', '#26c977', '#27c777', '#27c777', '#27c777', '#27cc78', '#26c676', '#24b170', '#24a56a', '#26be74', '#27ca77', '#28c877', '#28c778', '#2ac679', '#20ca73', '#28c67b', '#64b49d', '#8fa1b4', '#748a9f', '#457c7f', '#327573', '#337470', '#2f6a6c', '#306d6d']],
    [6.94, ['#29c784', '#19d374', '#1cc188', '#3db2ad', '#75b4cc', '#94bede', '#a0ccdd', '#a9c9d9', '#acc9d7', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#afcad5', '#afc6d6', '#b4ced9', '#b5cdd9', '#a6c1cf', '#8baabc', '#7b9cb2', '#a5c0ca', '#a6c0cb', '#a5beca', '#a5bec9', '#a7bec8', '#a5bec9', '#a6bec9', '#a3beca', '#a2bfcb', '#a1c0cc', '#9ebdc8', '#91b4b9', '#49b88c', '#20c973', '#25cb75', '#27c977', '#27c978', '#27c977', '#27cb79', '#26c275', '#25b871', '#25b472', '#27c776', '#28cb78', '#28ca78', '#29ca78', '#28c777', '#0fce6a', '#25c67a', '#7bb1ac', '#99a9be', '#7294a1', '#488080', '#347371', '#306b6d', '#30696d', '#306e6d']],
    [6.96, ['#29c67d', '#1ac273', '#45b38d', '#81b3c2', '#b0bed8', '#b3ced9', '#b1cad6', '#b1cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#afcad6', '#afcad5', '#b3cdd7', '#b4cfd9', '#a7c2d0', '#8fabbd', '#7a9db1', '#a4beca', '#a6c0cc', '#a6bec8', '#a6bec9', '#a4bec9', '#a4becb', '#9fbecf', '#93bed2', '#9bbdcf', '#92bdcf', '#9bc0d3', '#a5bad3', '#88b0bb', '#4bb38e', '#2bc57a', '#26cf79', '#27ce79', '#27c777', '#27ce78', '#27d27b', '#26ce79', '#25b870', '#25b071', '#26c675', '#28ce78', '#26c878', '#28ca78', '#2fcd7e', '#1ece73', '#0cd76a', '#5fb79a', '#99abbc', '#7394a2', '#417b7b', '#236b62', '#2e6e6c', '#2e706b', '#2f706c']],
    [6.98, ['#38b983', '#35a581', '#7bafb4', '#abbcd3', '#b5cbd8', '#b1cad5', '#aec7d6', '#b0cad6', '#afcad6', '#b0cad6', '#b0cad6', '#b0cad6', '#b0cad6', '#afc8d6', '#afcad6', '#adc7d4', '#b1c9d8', '#b3cbd8', '#aac3d2', '#93aec1', '#7c9eb3', '#9ebbc7', '#a7c1cc', '#a6beca', '#a6bec9', '#9ebecd', '#94bed0', '#83bcd7', '#85bcd6', '#79bbd7', '#87bdd6', '#88bdd6', '#89bdd5', '#99b8d5', '#79b1bb', '#46bd92', '#26bc74', '#25c073', '#24bf73', '#23aa6e', '#26c174', '#24c074', '#23b26f', '#229e6a', '#24bc72', '#25ba73', '#25bf74', '#24ba72', '#24b16e', '#2ac077', '#18b36b', '#20b072', '#7cb0ac', '#93a5b9', '#628d94', '#31796f', '#2f746c', '#2e6f6b', '#2c6f6a', '#2f736d']],
    [7.00, ['#58b098', '#6ea6a6', '#a9bbce', '#b3cbd7', '#afc9d6', '#b1cbd6', '#acc6d6', '#b1cad6', '#adc8d6', '#aec6d6', '#b1cad6', '#aec8d6', '#b3cad6', '#b0c8d6', '#afc8d6', '#b4cdd6', '#b4cdd9', '#aec6d5', '#95b1c1', '#799db3', '#9ab6c6', '#a9c0cb', '#a7bec8', '#a5bccb', '#99bbcf', '#89bcd3', '#7fbbd5', '#7cb9d5', '#87c0dc', '#78bcdc', '#75b2d1', '#7fbbd6', '#87c5df', '#8fbddc', '#6ebabd', '#42b08b', '#26a870', '#24b770', '#24b370', '#229c67', '#24b671', '#23af6f', '#209765', '#24ba72', '#22ae6e', '#23a66b', '#25bd74', '#25b370', '#26a66b', '#2dc27a', '#0da860', '#059d5a', '#5cb197', '#acadcc', '#7996a8', '#3c8077', '#2e6f6b', '#2e6e6c', '#2b6e6a', '#32746f']],
    [7.02, ['#7bb2b6', '#aabacc', '#b2cbda', '#c4d4d3', '#aec7d6', '#bed2d5', '#bed0d3', '#b1cad6', '#bfd3d5', '#b6cbd5', '#b1cbd6', '#b1cad6', '#b4cad6', '#b2cad5', '#b3cdd7', '#c0d3d6', '#b1cad4', '#9cb3c0', '#809eac', '#97b6c2', '#abc1cb', '#a6bdc9', '#a3c0cb', '#90bbd0', '#80bad4', '#7ebad5', '#82c8e8', '#7fc9ea', '#84cdef', '#91dcff', '#77c0e4', '#76b8d3', '#85c1dd', '#8fb4e2', '#63aab7', '#2ca07a', '#1dac66', '#26cc76', '#26bb72', '#26bc74', '#25ca77', '#26bd74', '#25c374', '#25c173', '#1f9566', '#25ba73', '#26c675', '#23b471', '#28c175', '#28c878', '#21ba70', '#2abb79', '#66b69e', '#8da6b3', '#6a8a9c', '#337071', '#316c6e', '#2f6c6c', '#30716d', '#347572']],
    [7.04, ['#89b3d0', '#a9c8da', '#9dc0da', '#a1c3d8', '#9bc2da', '#96c0d9', '#b6cdd4', '#98bfda', '#a5c5d9', '#b6d0d9', '#9cc1d9', '#a9c7d7', '#a3c5d8', '#9ec1d9', '#a1c6da', '#a0c1d5', '#85afce', '#719bbd', '#97b4c0', '#aec3ca', '#a7c0c9', '#9cbccd', '#8bbad0', '#7cb9d7', '#83c4e2', '#8bd4f3', '#76cdf5', '#6dccf4', '#56bae7', '#76d6ff', '#9befff', '#82cbf0', '#6eadd7', '#5eb0c8', '#3aa796', '#1cae6d', '#28ce7b', '#27ce77', '#27c576', '#27c877', '#27c977', '#27ca78', '#28d07a', '#23a96c', '#24b873', '#28d078', '#28ce78', '#26c676', '#2acd78', '#29c778', '#22c874', '#24c779', '#60b59d', '#b5abd0', '#7692a3', '#2c6c6a', '#2a6967', '#316f6e', '#377773', '#357573']],
    [7.06, ['#73a9dc', '#67a8e0', '#73aadd', '#74abdd', '#6da8de', '#66a6df', '#75aadd', '#519ae4', '#579de0', '#75afdd', '#61a3e1', '#70aadd', '#77addd', '#67a6e0', '#73a8d9', '#67a2db', '#5295da', '#6ca4d4', '#a7c1cd', '#abbfc8', '#98bbcf', '#89b6cf', '#7bb9d4', '#89d2f3', '#85d7fa', '#5ec4f2', '#35aae3', '#2da6dd', '#179ad5', '#1798d4', '#6dd1ff', '#9de4ff', '#6bbade', '#3cbdbd', '#20bd8e', '#27c57f', '#26c775', '#27c777', '#27c977', '#27c877', '#27c877', '#27cb79', '#26ce7a', '#23b971', '#24bc72', '#28c877', '#27ca77', '#28c877', '#28c978', '#27c977', '#23ca73', '#22c677', '#57b998', '#90a6b5', '#7893a3', '#3d7679', '#2f6e6c', '#347571', '#3a7e7a', '#32706f']],
    [7.08, ['#5294df', '#3c8be1', '#4c92de', '#5196e0', '#428cdf', '#5392de', '#5199e4', '#4d94e1', '#478edf', '#458cde', '#4790e0', '#4591e3', '#488ede', '#438bdd', '#5196df', '#4c95e3', '#4f99e0', '#83b2d4', '#afc0c8', '#9ac1d0', '#86b7d0', '#7cb7d4', '#92ddfc', '#65c9f8', '#39ade1', '#058ccd', '#1191cd', '#0083c8', '#028ac9', '#008bcc', '#39a7e4', '#70c5f1', '#53c9ca', '#2bcaa7', '#23a885', '#23a26c', '#26bf74', '#27c977', '#27c877', '#27c877', '#27c777', '#27cb78', '#26c776', '#23b16e', '#22a269', '#26c374', '#27c977', '#27c777', '#29c778', '#27c976', '#1dcb71', '#2ec47e', '#68b4a1', '#9aa2bc', '#6f8d9e', '#2f716d', '#2d6f6b', '#397c79', '#336f70', '#306d6d']],
    [7.10, ['#4186dd', '#4187dd', '#3d87de', '#3e82dc', '#3a7fda', '#5298e2', '#4f96e1', '#4089de', '#488add', '#3e83dc', '#3f85dc', '#4589dd', '#3176d9', '#4589df', '#5098e4', '#4994e1', '#599bd9', '#8bb0d1', '#9bbece', '#8ebace', '#7db5d1', '#a2e3fe', '#54c4f6', '#0e94d4', '#0990ce', '#007ec4', '#0285c8', '#0f89cb', '#007bc0', '#018cc9', '#43aee9', '#73caf7', '#48c9c1', '#28cba7', '#26bc84', '#23ab6d', '#27c675', '#27c877', '#27c977', '#27c677', '#27c877', '#27c878', '#26c777', '#24b871', '#24b270', '#28d27c', '#27ca77', '#27c877', '#28c677', '#2bc779', '#22c973', '#2bc57b', '#5fb69a', '#8ea7b4', '#8097a9', '#467e7f', '#337773', '#347371', '#306b6c', '#306d6d']],
    [7.12, ['#3e83dc', '#3f83dc', '#3a80db', '#3375d8', '#4f95e2', '#4f98e3', '#4186dd', '#3f84dc', '#3d82dc', '#4085dc', '#3f86dc', '#3a7cd8', '#3d81dd', '#4992e4', '#4f94dd', '#3b85d8', '#5398dd', '#84b1d1', '#90bacf', '#7db6cd', '#97d8f5', '#65cdfb', '#028fd0', '#43a8da', '#3da9d7', '#0e96cf', '#008ccc', '#0489cb', '#0588c8', '#018ac9', '#4ab1ea', '#74d0f2', '#3cc6b6', '#2dd1a3', '#26bc7e', '#24b071', '#27ca76', '#28cb77', '#27c577', '#27ca77', '#27c577', '#27ce79', '#28cf79', '#24b771', '#25b270', '#26c475', '#28cd78', '#27cb78', '#29ca78', '#28cb78', '#15cf6e', '#22c877', '#67b8a0', '#8fa7b3', '#73919f', '#3a7c78', '#30706f', '#2f6c6d', '#306a6d', '#306e6d']],
    [7.14, ['#3e83dc', '#3b80db', '#3678d7', '#4e93e1', '#539ae3', '#4288dd', '#3c81dc', '#3e83dc', '#3e84dc', '#3e83dd', '#387cd8', '#3e82dc', '#4d93e4', '#5097e2', '#2f74c9', '#357ed7', '#5f9cd7', '#84b4d4', '#7db5d0', '#8acde8', '#7ed6fe', '#1a9ad9', '#249cd4', '#bbe2f3', '#faffff', '#6fc0e6', '#0a96d0', '#008ecb', '#007abd', '#1291d1', '#64c1f8', '#59cdd8', '#32cab4', '#29c697', '#23af74', '#21a86a', '#24bd73', '#28cd79', '#2ad07a', '#26ca76', '#26ca76', '#27c876', '#25c576', '#22a66c', '#24b26e', '#25bf73', '#26c375', '#28ce79', '#29c678', '#2cc87b', '#1cd072', '#2bc07b', '#68b09c', '#8ea3b4', '#7794a4', '#457a7e', '#296b69', '#2e726b', '#2f6f6d', '#2e706c']],
    [7.16, ['#3e83dc', '#3678da', '#498fdf', '#529be3', '#4187dd', '#3d82dc', '#3e83dc', '#3e83dc', '#4085dc', '#3a7fda', '#3d82dd', '#4a92e4', '#5199e4', '#3b7ecd', '#397bd0', '#3d85da', '#5a9ddf', '#6eb0da', '#7dbfde', '#8bd6f8', '#4fbaec', '#0890cf', '#1897d0', '#98d4eb', '#ffffff', '#ffffff', '#85cceb', '#27a1d5', '#0083c2', '#279dde', '#78d5fd', '#44bfc1', '#29bb9c', '#25b67d', '#21a468', '#23af6d', '#22b06f', '#24a66a', '#25c073', '#22ab6e', '#25b26e', '#25c476', '#24b76f', '#23a56b', '#23ab6e', '#24b470', '#23ad6e', '#25c474', '#24ad6f', '#27ab6e', '#14c06b', '#22ba71', '#6cb0a0', '#97acbb', '#7594a2', '#41797b', '#2e736d', '#2c746b', '#2e6f6c', '#2e736c']],
    [7.18, ['#4084dc', '#448ae0', '#549be4', '#4387dd', '#3c83db', '#3e83dc', '#3e83dc', '#3f86dc', '#3a7ed9', '#3b81da', '#498ee3', '#5199e4', '#3b7fd0', '#387bd0', '#3779cc', '#4184d7', '#53a0e3', '#6cafd9', '#83c5e6', '#82d7fb', '#31a5dc', '#0081c5', '#088bcb', '#2ba2d4', '#8bceea', '#ffffff', '#ffffff', '#2fa1cd', '#007ec3', '#7bcbff', '#61c5da', '#26b19c', '#28bd8c', '#25bb76', '#21a86b', '#219d67', '#24ab6c', '#23a96b', '#25c676', '#22a56c', '#23a169', '#27cb77', '#23a66a', '#21a46b', '#23aa6c', '#23aa6d', '#25b972', '#26c575', '#26a86e', '#27b370', '#1cc270', '#21be73', '#6cb3a1', '#98aabc', '#6c8c9a', '#387776', '#2a6f69', '#2e6d6b', '#2e6d6a', '#2f706d']],
    [7.20, ['#468cdf', '#579fe6', '#438adc', '#3d82db', '#3e83dd', '#3e83dc', '#4187dd', '#3b7eda', '#397eda', '#478ee3', '#5199e5', '#3b7ed0', '#397ccf', '#387cce', '#3c7dce', '#387fd6', '#4c9ce1', '#74b6d5', '#8ed7f4', '#5dc0f1', '#068dcd', '#098ac8', '#0386c9', '#018ccb', '#38a7d9', '#a0d8f1', '#75c3df', '#0078b7', '#63bcff', '#83e0fa', '#2cbba9', '#2bc29a', '#28c786', '#25bb71', '#24ae6d', '#24b670', '#25c777', '#26c477', '#2ad27b', '#26c075', '#28ca77', '#28d67d', '#25ba72', '#24ad6f', '#25bf72', '#26be74', '#28d179', '#26c274', '#28c176', '#2dc67b', '#23ca77', '#20c574', '#6db4a1', '#a2a6c2', '#6d8d9b', '#3c7476', '#316e6e', '#2f6c6c', '#306d6d', '#306e6d']],
    [7.22, ['#4990e0', '#448adc', '#3b7fda', '#3c80da', '#3c80da', '#3c83da', '#397dd9', '#387bd9', '#478ce2', '#549ce7', '#3d83d1', '#3a7dd0', '#3b7dd1', '#397cce', '#397ace', '#448ad9', '#42a1e9', '#55abe3', '#8ad5fa', '#60c5f2', '#1596d3', '#0384c7', '#0b8bcb', '#0286c9', '#0d8fca', '#1a99cb', '#007bbd', '#4cadf9', '#8ddfff', '#38c8b8', '#2fc5a6', '#2ac78c', '#27d079', '#26c976', '#25c274', '#25bc72', '#26bf75', '#27cb77', '#27c877', '#27c977', '#27c678', '#27cc79', '#27d079', '#25c475', '#26c878', '#26c275', '#27ca77', '#27c877', '#29c779', '#2ac977', '#1dcb71', '#12c970', '#65b99e', '#9babbe', '#7492a1', '#3c7779', '#306e6d', '#2f6c6c', '#306d6d', '#306d6d']],
    [7.24, ['#4489de', '#3b7dd9', '#3a7fda', '#3a7eda', '#3a7ed9', '#3779d8', '#3578d8', '#468be0', '#539ce6', '#3e83d3', '#3a7dcf', '#3a7cd0', '#3a7dcf', '#3a7acd', '#3a7cd0', '#3c8bdb', '#439fe6', '#6db6e7', '#86d0f5', '#47b2e6', '#0084c6', '#0487c7', '#007ec4', '#007fc3', '#0083c4', '#0088c7', '#52b2fb', '#91e2ff', '#39c6b9', '#30c6ab', '#2bc592', '#28c674', '#27cb76', '#26c778', '#25b671', '#25b06e', '#26bd75', '#27c977', '#27c877', '#27c777', '#27c777', '#27c978', '#26c978', '#21a76b', '#229f69', '#27c476', '#27c977', '#27c877', '#29c879', '#2bc778', '#1ccb71', '#28c47c', '#67b39e', '#9ea5c0', '#6f8f9e', '#2b6e6d', '#2a6a68', '#306d6d', '#306d6d', '#306d6d']],
    [7.26, ['#4288de', '#3b81db', '#4085de', '#4084dc', '#4083dc', '#3f82dc', '#428adf', '#539ae3', '#3e83d2', '#397dce', '#397ccf', '#3a7dcf', '#397ecf', '#3778ce', '#3b7fd4', '#4699e3', '#48a6e7', '#63b6e6', '#8edbfe', '#6dd3ff', '#1091d0', '#0083c8', '#0b92d1', '#078fd2', '#2aa2db', '#61bef7', '#86ddfe', '#33c5b2', '#2cc4a5', '#2ac595', '#27c775', '#27c875', '#27ca77', '#26ca77', '#25b070', '#25b16f', '#26c775', '#27ca77', '#27c877', '#27c877', '#27c777', '#27ca78', '#28d379', '#24ad6e', '#25b972', '#27cc76', '#27c877', '#27c877', '#28c778', '#27c976', '#26c879', '#24c779', '#5ab797', '#9aa8be', '#8197ab', '#377474', '#2e6b6a', '#2f6d6d', '#306c6d', '#306d6d']],
    [7.28, ['#4890e2', '#4a92e0', '#4b94e1', '#4a90e0', '#4b91e2', '#4e97e5', '#549ee6', '#4287d4', '#3679cc', '#397bcf', '#3a7dcf', '#387bce', '#387acf', '#387cd2', '#4b93dd', '#4598e3', '#50a7e4', '#6db9e5', '#75c2e9', '#88e1ff', '#68d4ff', '#41ade3', '#5ebef7', '#60bff2', '#69c9ee', '#6ed4e7', '#2ec3ab', '#2ec3a0', '#29c592', '#27c779', '#26c875', '#27c677', '#27cb77', '#27d27a', '#25bd72', '#25b972', '#26c175', '#27c677', '#27c877', '#27c877', '#27c677', '#27c778', '#27d37a', '#25b671', '#25b271', '#28ca76', '#27c977', '#27c877', '#2ac778', '#2ac779', '#19cc6f', '#26c479', '#5eb599', '#94a3b8', '#7593a2', '#326f6f', '#2c6a6a', '#316d6d', '#306b6d', '#306d6d']],
  ]
  {
    const rx0 = 8.08, rx1 = 9.34
    for (const [sv, cols] of cenRRows) {
      const e = sv <= 5.90 ? 0.34 + (sv - 5.86) * 18 : 1
      const st: [number, string][] = [[rx0, rxA(cols[0], 0)]]
      cenRCols.forEach((u, i) => st.push([u, rxA(cols[i], e)]))
      st.push([rx1, rxA(cols[cols.length - 1], 0)])
      R(rx0, sv - 0.03, rx1 - rx0, 0.02, HG(rx0, rx1, st))
    }
  }
  // <<< CENR-OVERLAY
  // >>> EDGE-OVERLAY
  // edge strips around the central/right overlays, resampled from the reference (top U5.84..9.48/.04 V5.54..5.84; bottom U5.82..9.48/.02 V7.80..8.26; left U5.82..6.38/.04 V5.86..7.78; right U9.34..9.48/.02 V5.86..7.78)
const edgeTabs: { name: string; cols: number[]; x0: number; x1: number; vf: [number, number] | null; rows: [number, string[]][] }[] = [
  {
    name: 'top',
    cols: [5.84, 5.88, 5.92, 5.96, 6.00, 6.04, 6.08, 6.12, 6.16, 6.20, 6.24, 6.28, 6.32, 6.36, 6.40, 6.44, 6.48, 6.52, 6.56, 6.60, 6.64, 6.68, 6.72, 6.76, 6.80, 6.84, 6.88, 6.92, 6.96, 7.00, 7.04, 7.08, 7.12, 7.16, 7.20, 7.24, 7.28, 7.32, 7.36, 7.40, 7.44, 7.48, 7.52, 7.56, 7.60, 7.64, 7.68, 7.72, 7.76, 7.80, 7.84, 7.88, 7.92, 7.96, 8.00, 8.04, 8.08, 8.12, 8.16, 8.20, 8.24, 8.28, 8.32, 8.36, 8.40, 8.44, 8.48, 8.52, 8.56, 8.60, 8.64, 8.68, 8.72, 8.76, 8.80, 8.84, 8.88, 8.92, 8.96, 9.00, 9.04, 9.08, 9.12, 9.16, 9.20, 9.24, 9.28, 9.32, 9.36, 9.40, 9.44, 9.48],
    x0: 5.80, x1: 9.50, vf: [5.53, 5.58],
    rows: [
      [5.54, ['#2a384f', '#293448', '#293549', '#293448', '#293549', '#293449', '#293448', '#293448', '#283347', '#283448', '#293549', '#293549', '#293448', '#273246', '#293448', '#293549', '#293549', '#293549', '#293549', '#293449', '#293549', '#293549', '#293549', '#293549', '#293549', '#293549', '#293449', '#293549', '#293549', '#293549', '#283447', '#273247', '#453c4e', '#cf5557', '#f24a4b', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#eb4749', '#e84749', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f14849', '#e44649', '#f34849', '#f44849', '#f34849', '#e64749', '#ef4849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44748', '#f44849', '#e04649', '#f04849', '#f44849', '#f44849', '#ea4749', '#ec4749', '#f44849', '#f44849', '#ef4749', '#e24649', '#f44849', '#f44748', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#df525d', '#697ac1', '#4471ce', '#4571ce', '#4570cd', '#4f86d9', '#4676d0']],
      [5.56, ['#2b3950', '#293549', '#29364a', '#293448', '#293549', '#293549', '#293549', '#293549', '#293549', '#2a364a', '#293549', '#293549', '#293549', '#293549', '#2a3549', '#2a3549', '#293549', '#293549', '#293549', '#293549', '#293549', '#293549', '#293549', '#293549', '#2a354a', '#293549', '#293549', '#29364a', '#29354a', '#293549', '#29354a', '#2a364a', '#4f3f4f', '#d05659', '#f34a4b', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#ea4749', '#e14649', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f24849', '#da464a', '#f44849', '#f44849', '#f44849', '#e34649', '#ee4749', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f34849', '#db4649', '#ef4749', '#f44849', '#f44849', '#e54649', '#e64649', '#f44849', '#f44849', '#ef4749', '#dd4649', '#f34849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f3494a', '#ac678b', '#4b74cd', '#436fcd', '#436fcd', '#4573cf', '#4d81d6', '#436fcd']],
      [5.58, ['#2d3b53', '#283245', '#293549', '#29344a', '#283348', '#293447', '#2a3549', '#29354a', '#2b394d', '#2b374d', '#29364a', '#29374d', '#293348', '#2a3649', '#2a3549', '#29374b', '#29374a', '#283449', '#293548', '#2a3549', '#28374a', '#29364b', '#293649', '#293549', '#293549', '#293247', '#293749', '#29384c', '#2a374c', '#293449', '#2d3a4f', '#2e394e', '#002c42', '#db6666', '#f64849', '#f34a4c', '#f64545', '#f54747', '#f3484a', '#f3494b', '#f84748', '#e24648', '#db484b', '#f7494a', '#f64646', '#f54748', '#f4494b', '#f44748', '#f54747', '#f54748', '#f34b4c', '#f64646', '#f44748', '#f4484a', '#f44949', '#da4346', '#f74a4b', '#f3484a', '#fa4a4b', '#d24344', '#f54445', '#f5484a', '#f34a4c', '#f54748', '#f54749', '#f44849', '#f2494b', '#fc4748', '#c84447', '#f2494c', '#f4494a', '#f84848', '#e04547', '#dd454a', '#f74748', '#f4494b', '#ee4749', '#ce454b', '#fa4848', '#f64645', '#f4484a', '#f34a4b', '#f44649', '#f5464b', '#ff3512', '#788bc3', '#3a69cd', '#426dcc', '#3f68ca', '#548fde', '#4776d1', '#436fcd']],
      [5.60, ['#2f4159', '#263143', '#2a3648', '#2a3448', '#242a3d', '#2b364b', '#2a384e', '#283447', '#262c3f', '#262f43', '#29354a', '#262e41', '#273245', '#2f3b50', '#283346', '#293449', '#232a3a', '#293349', '#2b394d', '#262e41', '#283044', '#23283a', '#2a384b', '#273044', '#273043', '#2e3f54', '#293348', '#262f40', '#282f45', '#263247', '#313e52', '#22273b', '#1a3145', '#df5b5a', '#f94446', '#f8423f', '#fa3e3b', '#f34a4c', '#f54848', '#f74240', '#ff4140', '#ef4b4e', '#e04346', '#fe403e', '#fb3d3b', '#f64546', '#f54748', '#f74645', '#f4494a', '#f64645', '#f64546', '#f44545', '#f54546', '#f34b4b', '#f94040', '#de4243', '#fc403f', '#f34546', '#ff4342', '#e84143', '#e44d50', '#f64747', '#fa4040', '#fd3833', '#f14a4e', '#f4494a', '#f74342', '#ff403e', '#ea4142', '#f54949', '#f64243', '#ff3f3e', '#ee4a49', '#e34647', '#f94443', '#f93f3f', '#fc4948', '#d24547', '#fc3f3d', '#f64443', '#f84343', '#f84545', '#f2494a', '#ff382e', '#dd5a61', '#3379dd', '#4067c9', '#4472cd', '#3d64c6', '#568edd', '#4573cf', '#4471ce']],
      [5.62, ['#39546f', '#3d566d', '#2b374c', '#24293b', '#33465c', '#303e51', '#2c384d', '#1b192b', '#32455b', '#395167', '#242639', '#2a3348', '#2e3f52', '#41617a', '#263345', '#222337', '#33485f', '#314155', '#263044', '#283143', '#354a60', '#33455d', '#232a3c', '#2e3a4f', '#2e3d53', '#32485e', '#252e41', '#252d40', '#314155', '#2c384c', '#25293c', '#2c3a4f', '#305d78', '#f0625b', '#fb403e', '#ee4646', '#d66871', '#ef4d51', '#ff3b36', '#e45458', '#f24b4b', '#e34446', '#df3739', '#e7565a', '#d16e79', '#fc423e', '#f74340', '#ee4f51', '#de636b', '#f24849', '#ff3631', '#de6166', '#f24747', '#fa4241', '#f04846', '#b7606a', '#e75b62', '#f94140', '#fc4341', '#be5a64', '#de5a62', '#fd403d', '#f5413e', '#db5f64', '#f24948', '#fa403e', '#ef494b', '#e96064', '#b84449', '#ff3b36', '#eb4b4e', '#e9565b', '#dc4e53', '#ef3833', '#eb5454', '#e65256', '#fa4746', '#d83a3a', '#e75658', '#d66a72', '#fd3f3d', '#fb3d3b', '#de5a61', '#ff4532', '#7788bd', '#3564cc', '#5186d8', '#416bc9', '#4f86d8', '#4472cf', '#4f83d7', '#4979d2']],
      [5.64, ['#4e7d9c', '#5789a9', '#253045', '#2c3a4e', '#5e96b7', '#487187', '#242f43', '#314257', '#50829f', '#537fa1', '#212538', '#3c5b73', '#629bbd', '#39546d', '#252e44', '#34445f', '#6baed3', '#3c576f', '#1e2637', '#40637d', '#5586a6', '#37546c', '#23273e', '#4b728f', '#5587a7', '#31485e', '#1f2639', '#4f7695', '#5c93b3', '#2a384c', '#252b3e', '#497392', '#509abe', '#c5575c', '#fa3e3b', '#a6a1bb', '#c28597', '#f04b4c', '#fb3e39', '#b591a3', '#be8ca1', '#f83a37', '#c95b63', '#b496ab', '#b98ba1', '#fd4140', '#e85051', '#ab9eb7', '#ce7380', '#fd3c3d', '#d46c77', '#aba0b8', '#d56b74', '#fc3b38', '#ce6d7c', '#9898b6', '#db6a75', '#ff352f', '#cc8592', '#9197b1', '#dc5f68', '#ff3935', '#ca7987', '#95bbdc', '#fa403c', '#f64040', '#c57a88', '#b59cb5', '#d34f55', '#ff3731', '#af98ad', '#c78595', '#dd4143', '#ed474b', '#b98da1', '#ab9ab3', '#ff3a39', '#d54852', '#b78fa6', '#be889b', '#f8423f', '#e95156', '#aa9fb6', '#c67b85', '#387ad6', '#5084d8', '#6cb8ef', '#4b7ed2', '#518fdc', '#5188d9', '#5b99e1', '#497ad3']],
      [5.66, ['#5793b2', '#3d617e', '#26394d', '#3c5e7c', '#5b93ba', '#4a6f99', '#1a263c', '#5284a8', '#5691b3', '#334f69', '#23334e', '#477291', '#70b9e4', '#2b455e', '#23314b', '#558cab', '#61a3c7', '#35516e', '#1e2b49', '#5891b2', '#60a3c6', '#23314f', '#2b445b', '#598cb6', '#5991b5', '#29435b', '#293c58', '#5285a8', '#5b95c0', '#212f47', '#395775', '#5c9bbb', '#377298', '#d7606b', '#e3565d', '#8cbbe4', '#be7e90', '#e84547', '#bc7389', '#a998b3', '#bc88a3', '#f53944', '#ab8192', '#9eabc8', '#d05e6c', '#e64249', '#d2708d', '#84cef3', '#d06776', '#f04447', '#b98294', '#a09bbe', '#dc5d63', '#f2444c', '#aa98b1', '#9e9ab7', '#d65e69', '#e84546', '#b197b7', '#91aacc', '#e54954', '#da565d', '#b78aa2', '#9da2bf', '#ed424f', '#e35055', '#8eb5d4', '#c1849f', '#d7404d', '#dc5866', '#98b2d4', '#bd889d', '#e04345', '#c06578', '#a5a4c4', '#af8aa0', '#fd3e41', '#bb6d80', '#96b1cb', '#c26e83', '#f14644', '#c67490', '#a9aec9', '#729bd0', '#336ace', '#5b98e4', '#5fa4e9', '#5893ec', '#3c70ce', '#67b2ec', '#5b9ae2', '#4477d2']],
      [5.68, ['#458a8d', '#2f486a', '#253f58', '#416c8f', '#45798e', '#31526f', '#264156', '#345674', '#43718f', '#294f5d', '#2e5a64', '#3a6180', '#3d6586', '#2b4f62', '#294d5d', '#447d90', '#3a617e', '#27395d', '#203052', '#43748b', '#376079', '#283d5b', '#366f6e', '#375978', '#3e6e86', '#243b58', '#39637c', '#417987', '#3b747c', '#243858', '#2d4663', '#4b8f9f', '#2b5e68', '#bf7972', '#c56a81', '#9e7f82', '#b85e7b', '#c95e58', '#ae7385', '#b56e84', '#c65b59', '#b9485a', '#b46778', '#ba718a', '#bb6467', '#bb5259', '#af888a', '#c47a8e', '#ca545f', '#c2525e', '#a78185', '#aa6e84', '#ca4f5c', '#ce4b5a', '#998891', '#ae787d', '#c55f60', '#bf5969', '#c15c6f', '#a37893', '#b7645a', '#c85d6c', '#b87382', '#b2666a', '#c5455c', '#c4636c', '#a67e9a', '#ad767a', '#b15956', '#a6807f', '#a96c7f', '#ca5e70', '#b85057', '#a07984', '#a88a8f', '#d84a5f', '#ac6a5d', '#a5607c', '#91aca6', '#c65765', '#d34f5c', '#b57b7f', '#a77d88', '#4289dd', '#3f74d5', '#539ed7', '#4480d2', '#52a2db', '#3f75d6', '#4a89db', '#5290de', '#4378d3']],
      [5.70, ['#41a77a', '#34716c', '#24335a', '#3e8d77', '#3c9477', '#3faa72', '#2f506b', '#275157', '#398272', '#3b9a71', '#3c9177', '#2e4a66', '#3b8770', '#399871', '#3a966a', '#366273', '#2d4966', '#3a8b70', '#3c9770', '#377669', '#2a3d62', '#336b69', '#42ab7c', '#3fa373', '#33696c', '#2a4260', '#39836c', '#3c9472', '#3b9c71', '#2d4a69', '#2e5460', '#3fae79', '#33af77', '#a68075', '#e9385f', '#6fab71', '#7d886f', '#789f6e', '#ca4d62', '#b76268', '#76a170', '#71a476', '#a16963', '#dc445e', '#8b8b6f', '#7e9a75', '#63c07b', '#f04b5d', '#ae5261', '#8b8164', '#7da17b', '#987a68', '#e4365a', '#6ca26f', '#6caa71', '#69a977', '#d3525d', '#b55f6f', '#80976f', '#6aad76', '#a47a6b', '#c64558', '#ad776c', '#8a936f', '#7a936e', '#c66069', '#e53d59', '#71a377', '#6e9f70', '#949878', '#cf455c', '#ab6b64', '#848d6b', '#799d76', '#b75e63', '#de4b60', '#66af72', '#6d976b', '#7ea67b', '#d04a5d', '#bb5564', '#75ac73', '#66b07d', '#3e85cd', '#4370ea', '#4bb1b0', '#41aba5', '#47be97', '#4b8adf', '#3a77ce', '#4d8ada', '#4983da']],
      [5.72, ['#42b37b', '#3c9276', '#32586f', '#44c97b', '#48d97d', '#47cb7d', '#335f71', '#3a8a73', '#47d67d', '#4ef784', '#357770', '#325b6e', '#42b979', '#4deb83', '#47c97c', '#33656f', '#347270', '#45c87b', '#4ff685', '#3d9175', '#32586f', '#3faf77', '#46cf7e', '#4bdf80', '#346371', '#3b8e75', '#43c47a', '#49da7c', '#398673', '#325a6f', '#43aa78', '#51f381', '#2fd57f', '#ad6c72', '#da5462', '#64bf79', '#20f687', '#7dac74', '#e8445b', '#958f6d', '#6bb777', '#51d47f', '#ab5d63', '#e25060', '#54ca7c', '#3fdf80', '#82a372', '#fd445c', '#948d6e', '#45da7f', '#3be17f', '#bf6965', '#e0455f', '#4dd67f', '#42e181', '#47d07e', '#f1415a', '#a1896d', '#59c77a', '#03ff8b', '#d16165', '#d3525f', '#6ab678', '#68be78', '#5dc07a', '#e64a5d', '#a8886a', '#55cc7c', '#39de80', '#ad7e6a', '#e8455e', '#4fce7d', '#39e882', '#50ce7a', '#e2405b', '#c36966', '#5fc57d', '#10ff87', '#a9856b', '#e54860', '#76a876', '#64c372', '#34e699', '#5196dc', '#5198dd', '#4ad787', '#4bdf7f', '#4cbca2', '#5195e9', '#4babbe', '#5091df', '#528fe3']],
      [5.74, ['#3d9f7b', '#326a71', '#398875', '#3fbb79', '#4ad281', '#398a75', '#326c71', '#368474', '#43c07d', '#41c27b', '#326f71', '#336f71', '#3eb277', '#49d086', '#3ea878', '#326370', '#40b77a', '#43b17b', '#41b97b', '#347571', '#326872', '#41c07c', '#42bf7b', '#3a9c76', '#32646f', '#399176', '#44c37c', '#49db81', '#357973', '#306370', '#42bd7a', '#40b778', '#27a679', '#cd5d72', '#ad856b', '#82a373', '#56c37c', '#ce6566', '#e15662', '#979671', '#88a172', '#93936f', '#de5361', '#cc6866', '#70b279', '#6bb577', '#c36e66', '#fc415e', '#7fa874', '#50c97d', '#7aa975', '#e84e60', '#c96565', '#8c9972', '#81a573', '#9a876e', '#ed4b5f', '#99926f', '#79ab75', '#6cb077', '#d35f64', '#ef485f', '#6abb7a', '#7caa74', '#b07e6a', '#eb4c61', '#a4896c', '#7daa74', '#5ac37c', '#da5a61', '#da5a63', '#6cb777', '#60c07a', '#949472', '#e85061', '#b17f6a', '#949571', '#5cbb7a', '#d75f64', '#e84e60', '#6db97a', '#7dae68', '#40bcc5', '#4e90f3', '#4fabcd', '#4ac3ab', '#50c49c', '#4d93ea', '#4da7d3', '#4bb4c2', '#5397e8', '#5394eb']],
      [5.76, ['#368479', '#2e686d', '#327870', '#337571', '#3d9078', '#316d70', '#317070', '#317670', '#317c72', '#2f6b6f', '#2e6e6e', '#31746f', '#358373', '#388376', '#32726f', '#2f676f', '#317c6f', '#3c8a79', '#317671', '#30716f', '#30656e', '#347e72', '#357f72', '#2e6f6d', '#306d70', '#2f7170', '#347e72', '#327b71', '#317270', '#316c6f', '#328071', '#33746f', '#137a72', '#df5f70', '#bd7468', '#c26b68', '#ba7068', '#e05461', '#e65060', '#cd6466', '#be7168', '#da5362', '#cb5962', '#d26365', '#e05462', '#c46c67', '#df5961', '#e55663', '#c26c67', '#b96b67', '#d15d64', '#e15461', '#d45f63', '#c46a67', '#cc6665', '#cf5061', '#e45762', '#c96666', '#b97569', '#ce5962', '#d35e62', '#e74d5f', '#c66665', '#c76566', '#d85c62', '#e25462', '#d65963', '#d75a63', '#b16b69', '#e25462', '#d16065', '#be6f67', '#c26465', '#d55464', '#e94f5f', '#be7167', '#cd6665', '#af6867', '#e05a62', '#ea4961', '#ba7566', '#b07b69', '#459bee', '#4a8af8', '#4b96e6', '#478cf7', '#549ad1', '#4b7fff', '#4ac4a6', '#47b7b2', '#5aa1f2', '#4f91f2']],
      [5.78, ['#317773', '#2f6e6e', '#2f736e', '#346a73', '#337371', '#2f6e6e', '#30716f', '#2f6e6e', '#2e6f6e', '#2f6d6e', '#306e6f', '#2f756d', '#3b7977', '#2d726f', '#2f6e6e', '#2f6e6e', '#336d71', '#347372', '#306d6e', '#30716f', '#2f706f', '#2e696e', '#2e686e', '#306f6f', '#30716f', '#307570', '#2f686f', '#2f6b6e', '#30706f', '#2f6d6f', '#31736e', '#2f716e', '#247071', '#c86d77', '#dc5963', '#e45161', '#d85c62', '#da5962', '#dc5961', '#dd5662', '#de5a62', '#d25a61', '#bf5d62', '#d86163', '#e95260', '#df5a61', '#e15760', '#de5e62', '#db5861', '#de5162', '#db5761', '#db5762', '#da5b63', '#d95a61', '#e15962', '#a56265', '#de5862', '#dd5662', '#e15962', '#c35d63', '#d55c62', '#d85d62', '#e25161', '#e05361', '#db5a63', '#da5b63', '#d55e62', '#eb5161', '#b25d64', '#da5961', '#dd5861', '#d95e63', '#ca5862', '#c45c63', '#de5962', '#db5a62', '#e45460', '#b76064', '#db5b63', '#db5864', '#e65258', '#ba697d', '#3f9bf6', '#4b8ef4', '#4b8ff1', '#448dff', '#6283dd', '#4b89fb', '#4ac5a6', '#44baa9', '#63aef5', '#4f94f6']],
      [5.80, ['#317774', '#2f6f6e', '#317370', '#377776', '#31706f', '#30716f', '#30706f', '#306f6f', '#30746f', '#2f7a6f', '#306f6f', '#2d706f', '#377673', '#2e756e', '#30716f', '#2b6f6c', '#3a7a76', '#2e6f6e', '#30716f', '#30716f', '#30716f', '#30706f', '#30716f', '#30716f', '#30716f', '#30706f', '#30706f', '#30716f', '#30726f', '#30706f', '#30716f', '#31766d', '#0e726f', '#bc6f75', '#dd5963', '#dc5961', '#db5a62', '#db5b62', '#db5c62', '#d95962', '#da5c62', '#d45b61', '#c95a63', '#e55761', '#e3555f', '#df5a61', '#df575f', '#e65760', '#dc5860', '#d95a62', '#dd5660', '#db5861', '#dc5961', '#dd5961', '#da5a62', '#cb5d62', '#de5a61', '#da5861', '#e05961', '#c55c62', '#db5a61', '#db5b61', '#d95a61', '#da5b61', '#db5a62', '#db5a62', '#d95960', '#e15961', '#c25d64', '#d95b62', '#db5961', '#de5961', '#ca5b62', '#cf5c61', '#db5a61', '#db5a61', '#d85a62', '#c55c63', '#df5a62', '#d65d63', '#ed5052', '#a6718a', '#4c96eb', '#4a8ff3', '#4b91ee', '#4786ff', '#688cc4', '#4b80ff', '#49ca9c', '#46b8b3', '#60abf5', '#4f93f6']],
      [5.82, ['#317674', '#2f6f6e', '#357672', '#347371', '#30716f', '#30716f', '#30716f', '#30716f', '#30736f', '#30736f', '#2f716e', '#387976', '#317270', '#2e776d', '#30706f', '#337271', '#387875', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30716f', '#30736f', '#30736d', '#1f7171', '#cf7078', '#de5a62', '#db5a62', '#dc5b62', '#db5b61', '#dc5b61', '#dc5b61', '#e45560', '#dd555e', '#d05865', '#e85561', '#e5545f', '#ee4f5d', '#e7535e', '#e45862', '#e7515f', '#e74f5f', '#e4525d', '#de5961', '#d75a62', '#d95c63', '#de5b63', '#c25c62', '#dc5a60', '#d95960', '#e25a61', '#c75d64', '#ce5b62', '#dc5960', '#da5a60', '#dc5860', '#db5b63', '#d75b63', '#d75b62', '#e05a61', '#c75a61', '#dd5960', '#d85b62', '#dc5a61', '#d95c62', '#c85c63', '#dd5860', '#d95a61', '#e15a61', '#bd5e65', '#de5b62', '#d45c64', '#e75253', '#c16671', '#4598f2', '#4b8ff1', '#4b8ef3', '#4880ff', '#52ce8d', '#4b81ff', '#49cd92', '#4bbbb3', '#5ea6f5', '#4b8ef6']],
      [5.84, ['#307673', '#31726f', '#397877', '#30706f', '#30716f', '#30716f', '#2f716f', '#2f706f', '#2e736f', '#2e746d', '#307370', '#387a77', '#2f6d6e', '#2e766d', '#2c706d', '#3a7a77', '#2e706f', '#30706f', '#2f706f', '#2f706f', '#2f716e', '#2f716f', '#30716f', '#30716f', '#2f716f', '#2f706f', '#2f706e', '#30716f', '#30716f', '#306f6f', '#30726f', '#2a756b', '#217673', '#d46e77', '#d3575e', '#d25b60', '#d75961', '#cd5c61', '#cb5a62', '#db5a60', '#d15b5f', '#977a6f', '#b57472', '#b57670', '#aa7c76', '#ce656a', '#cf6369', '#b57672', '#b57370', '#ad7973', '#a48078', '#e05c69', '#df5e65', '#df5f66', '#c9646a', '#c1636a', '#df6269', '#df6269', '#e05f65', '#bb626a', '#db6269', '#d86269', '#e06169', '#dd636a', '#d76269', '#e06069', '#df6269', '#de6168', '#b5666b', '#e0626a', '#db6169', '#e35c65', '#ca646b', '#d1646b', '#e06065', '#e36067', '#dc636a', '#bf646b', '#db6369', '#db6570', '#f65552', '#af758d', '#4699ef', '#4990f4', '#4982ff', '#47bfb4', '#60cb7c', '#4a7bff', '#4ade7c', '#4f9aee', '#559bf4', '#498bf6']],
    ],
  },
  {
    name: 'left',
    cols: [5.82, 5.86, 5.90, 5.94, 5.98, 6.02, 6.06, 6.10, 6.14, 6.18, 6.22, 6.26, 6.30, 6.34, 6.38],
    x0: 5.78, x1: 6.42, vf: null,
    rows: [
      [5.86, ['#357d85', '#327471', '#367674', '#317270', '#30716f', '#30716f', '#30716f', '#31716f', '#317270', '#2f756e', '#317470', '#357673', '#30716f', '#30756f', '#31746f']],
      [5.88, ['#3b7f8d', '#256f66', '#307270', '#2e716e', '#307170', '#2e716f', '#246b69', '#266e68', '#327071', '#29746b', '#2d756e', '#2b716e', '#2b6f6c', '#266e68', '#397876']],
      [5.90, ['#508792', '#327a71', '#3f7d7c', '#3f7c7b', '#407a7c', '#477d81', '#397a76', '#2e7371', '#3f787a', '#3c7f7b', '#468181', '#467e81', '#477b81', '#27706a', '#518487']],
      [5.92, ['#7298a2', '#8594ab', '#8797af', '#758fa1', '#6c8f9b', '#6f929f', '#7b92a4', '#7e93aa', '#7f95a9', '#7398a1', '#7390a0', '#7893a4', '#7e93a9', '#71919f', '#7797a2']],
      [5.94, ['#7da4af', '#97a3bc', '#98a8ba', '#95a5b9', '#8fa4b6', '#90a6b5', '#92a7b7', '#95a2b9', '#9da5c0', '#98a7bc', '#8aa4b4', '#88a4b0', '#8ba6b1', '#9da5be', '#83a7ad']],
      [5.96, ['#66abad', '#58b792', '#55b997', '#6ab7a0', '#6ab6a2', '#63b69d', '#5bb79a', '#5bb697', '#5aba9a', '#62ba9c', '#67b69f', '#62b69c', '#60b99c', '#60b69c', '#5eb797']],
      [5.98, ['#46b09d', '#2dc477', '#28c779', '#2fc47e', '#28c57b', '#25c777', '#31c580', '#31c47e', '#22ca78', '#25bb75', '#2fc97d', '#2bc47a', '#33c781', '#2cb978', '#36c27f']],
      [6.00, ['#34af90', '#27c875', '#27c877', '#23c875', '#1cca72', '#1ec971', '#26c877', '#2cc879', '#23c373', '#1ba868', '#22cb75', '#22c974', '#22ce77', '#20ae6c', '#2ac478']],
      [6.02, ['#2eae8a', '#25cc74', '#26c876', '#26c876', '#27c877', '#27c878', '#26c876', '#26ca77', '#24c375', '#23b470', '#27cc78', '#26c876', '#26ca76', '#22af6d', '#27c677']],
      [6.04, ['#2faf8d', '#26c776', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca77', '#26c777', '#24b06f', '#27ca77', '#27c877', '#28d27a', '#24b370', '#26c375']],
      [6.06, ['#2daf86', '#26ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca77', '#26c374', '#23b071', '#27c977', '#27c677', '#27ce79', '#23a96d', '#27c476']],
      [6.08, ['#2eb38b', '#26ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c175', '#24b470', '#27cd77', '#27c777', '#27ce78', '#24b471', '#27c576']],
      [6.10, ['#2eae8b', '#27c974', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27d17a', '#24b26f', '#27c777', '#27c677', '#28d27b', '#23ad6d', '#26c576']],
      [6.12, ['#2eb08b', '#26cd73', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c275', '#24b571', '#27cb77', '#27c777', '#27cf78', '#21a168', '#27c576']],
      [6.14, ['#30b290', '#26c975', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26ca78', '#24be72', '#27c877', '#27c777', '#27cd79', '#25c074', '#27c677']],
      [6.16, ['#2fae8e', '#26cb72', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c475', '#24a66b', '#27ca77', '#27c877', '#27cf7a', '#24aa6b', '#27c677']],
      [6.18, ['#30ac91', '#26cc74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c776', '#24ba72', '#27c977', '#27c777', '#27cd78', '#24b16f', '#28c87b']],
      [6.20, ['#2fb18e', '#26c773', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c978', '#26c977', '#24b771', '#27ca77', '#27c777', '#27cf7a', '#23b66c', '#29c485']],
      [6.22, ['#2daf8a', '#26c772', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c275', '#24a56a', '#27cc78', '#27c877', '#27ca7c', '#1fae5c', '#2ec29d']],
      [6.24, ['#2db08a', '#27c876', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c575', '#24b771', '#27ca77', '#27c877', '#2ace7c', '#1daf5d', '#3bc5b1']],
      [6.26, ['#2fae8c', '#27ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c978', '#23ac6c', '#27cb77', '#27c777', '#2acf77', '#1ab175', '#4bc6c5']],
      [6.28, ['#2cb087', '#27ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca77', '#26c174', '#24b570', '#27c977', '#27c779', '#2acf73', '#15aa7a', '#57c5d9']],
      [6.30, ['#2eb48e', '#26ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c575', '#24b771', '#27c977', '#27c878', '#28cd6f', '#27be95', '#55bee1']],
      [6.32, ['#2dad88', '#26c875', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#29ce79', '#24ad6d', '#27c978', '#27c877', '#24cb75', '#2bb79b', '#50b8e3']],
      [6.34, ['#2fb08d', '#26cc74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c475', '#24bb73', '#27ca78', '#27c874', '#25c67f', '#3fbdb0', '#50b8e5']],
      [6.36, ['#30b18e', '#26ca74', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#24b972', '#27c978', '#26c974', '#24c684', '#39c1b1', '#5dc0ea']],
      [6.38, ['#2eaf8b', '#26c974', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c174', '#24a86d', '#27ca78', '#27c973', '#22c681', '#3cbcab', '#57c1e2']],
      [6.40, ['#2faf8d', '#26cc73', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#27c977', '#26c777', '#26b972', '#27ca78', '#26c973', '#25c687', '#3cbfb4', '#57c7da']],
      [6.42, ['#2eb08d', '#26c876', '#27c977', '#27ca77', '#27cc77', '#27c877', '#27c877', '#27cc77', '#27c777', '#25b06f', '#27cc78', '#27c974', '#28cc88', '#32b9ab', '#4dc6c8']],
      [6.44, ['#2dae8a', '#25c771', '#27ca78', '#27c776', '#27c978', '#27ce78', '#26c475', '#26c775', '#26c677', '#23a96c', '#27ca79', '#27d174', '#26c57e', '#2bb199', '#3cc3b2']],
      [6.46, ['#2eae8b', '#24b76e', '#26c374', '#24bb72', '#24ac6d', '#26c474', '#26bf74', '#24b771', '#25b771', '#24b670', '#24b06f', '#24b56f', '#25c375', '#22a684', '#2db999']],
      [6.48, ['#2eac8a', '#23ad6a', '#24b06f', '#24ba72', '#23ab6e', '#24ab6c', '#25b771', '#24ad6d', '#23af6e', '#24b36f', '#23b16e', '#239f69', '#25b870', '#25b57a', '#27b585']],
      [6.50, ['#2fb28b', '#25c370', '#25bb73', '#26c275', '#26c574', '#26c276', '#26c676', '#26c074', '#26bd73', '#24b872', '#26c778', '#25bf73', '#26c776', '#25ba6e', '#26bb79']],
      [6.52, ['#31b194', '#26cc75', '#27c977', '#27ca77', '#27c777', '#27c777', '#27ca77', '#27ca78', '#27cc77', '#24b571', '#27ca78', '#27c676', '#28d07b', '#25c171', '#26c376']],
      [6.54, ['#2eab8b', '#26cb73', '#27c877', '#27c877', '#27c977', '#27c877', '#27c877', '#27c977', '#26c576', '#24ab6c', '#27cb77', '#27c877', '#27cf78', '#22a36a', '#27c676']],
      [6.56, ['#2faf8d', '#27cb76', '#27c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c776', '#26c073', '#27c977', '#27c877', '#27ce79', '#24b56f', '#27c777']],
      [6.58, ['#2fb08c', '#26c972', '#29c878', '#28c877', '#27c877', '#27c877', '#26c876', '#28c977', '#29c978', '#24b370', '#27c977', '#27c677', '#27cd79', '#24b370', '#27c576']],
      [6.60, ['#2faf8c', '#22ca71', '#26c976', '#23ca75', '#26c976', '#27c876', '#27c977', '#27ca77', '#21c271', '#20a168', '#28d079', '#27c977', '#26ce79', '#22a76a', '#27c676']],
      [6.62, ['#35b194', '#1dcd71', '#1bc871', '#1ec973', '#1ecc73', '#26c877', '#24c576', '#17cc6e', '#19cc70', '#26bf76', '#26c776', '#26ca76', '#26c374', '#25b871', '#27c576']],
      [6.64, ['#47b2a2', '#3cc184', '#3cbe8b', '#38b986', '#26bc7b', '#31c082', '#3abd87', '#3bc089', '#43ba8e', '#2ad77f', '#219b66', '#25b973', '#24b571', '#26bc72', '#25bc73']],
      [6.66, ['#67afb6', '#7ebcb2', '#7fbbb7', '#7fb5b7', '#78b5b4', '#7fb9b7', '#78b5b2', '#80bdb6', '#7baeb4', '#3dca8a', '#22ab6d', '#25b572', '#25b271', '#25bf73', '#25bc73']],
      [6.68, ['#85b3cc', '#acc3d3', '#a7c3d0', '#a7c3d1', '#aac6d2', '#bbc7e1', '#b1bfd7', '#a4c4ce', '#8fa7c0', '#42bb8b', '#23c972', '#27cb78', '#27c976', '#25bc73', '#26be73']],
      [6.70, ['#9bbed7', '#b4cbd7', '#b1cad8', '#b0c8d6', '#acc9d4', '#b3cad7', '#b8cfdc', '#99bec7', '#9d9ac8', '#38be84', '#24c976', '#27c877', '#27cf79', '#24ab6c', '#26c375']],
      [6.72, ['#9bbfd9', '#b2cbd5', '#b0cad6', '#b0cad6', '#afc9d5', '#adc9d5', '#b9d2db', '#84a8b9', '#97afc3', '#42be8b', '#23c974', '#27c777', '#27ce79', '#23b370', '#27c476']],
      [6.74, ['#99bed9', '#b1cad5', '#afc9d5', '#afc9d5', '#aec8d5', '#b5ceda', '#9fbdcb', '#86a3b7', '#b0b8d3', '#3cbb87', '#24c974', '#27c877', '#27ce78', '#25b971', '#27c576']],
      [6.76, ['#9bbed8', '#b2cad5', '#afc9d5', '#afc9d5', '#afc9d6', '#b7d1db', '#84a7ba', '#9cb6c4', '#a4b5cb', '#41bb8a', '#24c975', '#27c777', '#27d179', '#229c66', '#27c676']],
      [6.78, ['#97bdd9', '#b4ccd6', '#b0cad6', '#afc9d6', '#b4ced9', '#a4c2ce', '#83a0b5', '#a7c3cc', '#b1b7d3', '#31c181', '#25c975', '#27c777', '#27cd79', '#24b771', '#27c777']],
      [6.80, ['#99bed9', '#b2cbd6', '#b0cad6', '#adc7d3', '#bcd4df', '#8eaebf', '#97b1c2', '#a3c1c9', '#b2b2d5', '#39ba86', '#26c876', '#27c777', '#27d079', '#22a86c', '#27c576']],
      [6.82, ['#98bcd9', '#b6cdd6', '#b0cbd7', '#b4ceda', '#a9c5d1', '#82a1b5', '#a8c0cb', '#a4c0ca', '#a7b9cc', '#2cbd7c', '#25c975', '#27c777', '#27ca77', '#25af6f', '#27c777']],
      [6.84, ['#97bcd9', '#b2cbd7', '#afcad7', '#bfd6e0', '#8dafc0', '#91abbe', '#a5c0cb', '#a4c0c9', '#b7b7d9', '#3bbe87', '#25ca76', '#27c877', '#27cf79', '#24b070', '#27c676']],
      [6.86, ['#97bdd9', '#b4ccd7', '#b2cbd8', '#adc8d4', '#84a3b6', '#a8c1cc', '#a4beca', '#a4c0c9', '#a9b6cf', '#37b982', '#24ca75', '#27c877', '#27cf79', '#23ac6f', '#26c375']],
      [6.88, ['#99bed9', '#b1cad5', '#b9d1dc', '#91b3c3', '#8fa8be', '#a6c0cb', '#a3beca', '#a5bfc9', '#a6b8d0', '#38be82', '#22c975', '#27c877', '#27cb77', '#25b571', '#26c576']],
      [6.90, ['#98bdd9', '#b4cdd7', '#b1ccd7', '#82a2b6', '#a4beca', '#a4beca', '#a3bec9', '#a4c0ca', '#acb8d0', '#42ba8b', '#24c975', '#27c877', '#27d079', '#25b871', '#27c475']],
      [6.92, ['#9ec1d8', '#bfd5df', '#97b8c6', '#8ca6bb', '#a5bfca', '#a4beca', '#a4beca', '#a5c0ca', '#aab4cf', '#36bf86', '#23c974', '#27c777', '#27cc79', '#22a96b', '#27c576']],
      [6.94, ['#9abfd9', '#b7cfd9', '#82a3b7', '#a4becb', '#a4beca', '#a4beca', '#a4beca', '#a5c0ca', '#aab8d0', '#3bc189', '#24ca75', '#27c977', '#28d27a', '#24b770', '#27c476']],
      [6.96, ['#9cbfd9', '#9fbec6', '#88a3b8', '#a6c0cc', '#a4beca', '#a4beca', '#a4beca', '#a4c0ca', '#acb7d1', '#3ebb89', '#24c976', '#26c576', '#28d179', '#23b26f', '#27c576']],
      [6.98, ['#95b9d5', '#8aaaba', '#9eb9c6', '#a4beca', '#a4beca', '#a4bdca', '#a4beca', '#a3bfc8', '#abb8d0', '#36b682', '#23bf72', '#25b471', '#25c174', '#209564', '#26c074']],
      [7.00, ['#86aece', '#8aa3b7', '#a7bfcd', '#a4bdca', '#a4beca', '#a4bdca', '#a3bdc9', '#a4c0ca', '#b5b2d8', '#2eab7a', '#24b670', '#23ac6e', '#23b772', '#22aa6c', '#24b470']],
      [7.02, ['#80a8c9', '#9db6c3', '#a5beca', '#a5beca', '#a4beca', '#a4beca', '#a2bfca', '#adc4cf', '#8fabc1', '#219e6b', '#27c877', '#26b973', '#25bf74', '#23a76c', '#25ba72']],
      [7.04, ['#7ea7ca', '#a9c1c9', '#a4beca', '#a4beca', '#a4beca', '#a4beca', '#a3c1c8', '#b2b9d5', '#63ada4', '#1ab66b', '#27ce78', '#27ca77', '#26c776', '#25b571', '#27c576']],
      [7.06, ['#85adcf', '#a8c1ca', '#a4beca', '#a4beca', '#a4beca', '#a3bec9', '#a9c4cc', '#96aec6', '#32bf83', '#22b06c', '#27cd78', '#27c977', '#27cf79', '#25b26f', '#26c576']],
      [7.08, ['#8eb3d0', '#a7beca', '#a4beca', '#a4beca', '#a3beca', '#a2bfc8', '#adbad1', '#67a8a6', '#1ace6e', '#24ab70', '#27c978', '#27c677', '#27cf7a', '#24ab6c', '#26c476']],
      [7.10, ['#8fb4d0', '#a5bfca', '#a5beca', '#a4beca', '#a2bec9', '#a8c4cc', '#a1afcb', '#3eb589', '#22c272', '#24bb72', '#27cc77', '#27c777', '#27ca77', '#25b972', '#27c576']],
      [7.12, ['#90b5cf', '#a6beca', '#a5beca', '#a4beca', '#a1bfc7', '#b0c0d4', '#79a8b2', '#1fcc73', '#29cd7a', '#24ac6d', '#27cf78', '#27c977', '#28d07a', '#24b66f', '#26c576']],
      [7.14, ['#93b7cf', '#a7bfca', '#a4beca', '#a4bec9', '#a8c4cd', '#a6aecf', '#41b68c', '#22cb74', '#25be74', '#25b471', '#26c274', '#26c875', '#28d57c', '#23a269', '#27c576']],
      [7.16, ['#8fb5d0', '#a7bec9', '#a4bdca', '#a1bfc8', '#b6c0d6', '#7c9eb3', '#19b86a', '#22af6e', '#23b270', '#25c373', '#22ab6e', '#24b370', '#25bb72', '#23b470', '#26bf74']],
      [7.18, ['#92b6cf', '#a7bec9', '#a2bcc9', '#a3c1c8', '#a7b3d0', '#43a58a', '#20bc6f', '#22a068', '#24b371', '#25c074', '#25b671', '#24ae6e', '#25c174', '#22a46b', '#25b670']],
      [7.20, ['#8eb3d0', '#aabfc9', '#a0bec8', '#b3c1d4', '#82acba', '#1dbd6d', '#27cd7a', '#27c074', '#26c776', '#26c776', '#26c876', '#26ba72', '#26cd79', '#24b16f', '#26bf74']],
      [7.22, ['#88b2d2', '#a6bfc9', '#a4c3c9', '#b8b3da', '#57ad9a', '#20ca73', '#28c877', '#28ca78', '#28d179', '#25bb73', '#27cb78', '#28c976', '#28d079', '#25b270', '#27c676']],
      [7.24, ['#89b2d2', '#a6c0c6', '#b4c3d6', '#8fa9c2', '#24c377', '#27ca77', '#27c977', '#27c977', '#26c075', '#22a568', '#27cb78', '#27c877', '#27ce79', '#24a76a', '#26c476']],
      [7.26, ['#8bb3d1', '#aac3cb', '#b5b4d9', '#55aa99', '#1bcf70', '#27c877', '#27c877', '#27c977', '#26c977', '#24b670', '#27ca77', '#27c777', '#27c977', '#25b972', '#27c676']],
      [7.28, ['#8db3d0', '#b3c5d1', '#8faac1', '#28bf78', '#26c876', '#27c877', '#27c877', '#27c977', '#27ca77', '#24aa6c', '#27ca77', '#27c877', '#27d079', '#24b26f', '#27c476']],
      [7.30, ['#90b4d0', '#b9bbd6', '#60a8a2', '#1fcd71', '#27c877', '#27c877', '#27c877', '#27c977', '#26c776', '#24b671', '#27c977', '#27c777', '#27cc78', '#24ae6e', '#27c576']],
      [7.32, ['#8fb3cf', '#a5abcd', '#30bc80', '#25c877', '#27c878', '#27c878', '#27c877', '#27c977', '#26c275', '#26bc74', '#27ca77', '#27c777', '#27cf79', '#26b972', '#27c476']],
      [7.34, ['#8ab0cb', '#72a9a9', '#19cd71', '#27c877', '#27c878', '#27c878', '#27c877', '#27c979', '#26c778', '#24ac6f', '#27ca79', '#27c877', '#27cc78', '#26b371', '#27c577']],
      [7.36, ['#76acbd', '#3bba85', '#25c976', '#27c877', '#27c877', '#27c877', '#27c877', '#27ca78', '#26c275', '#25b672', '#27ca77', '#27c777', '#27d079', '#24a86d', '#27c676']],
      [7.38, ['#57a8ab', '#1bd06c', '#29c877', '#27c877', '#27c877', '#27c877', '#27c877', '#27c977', '#26c876', '#24b872', '#27ca77', '#27c777', '#27cf79', '#25b971', '#27c476']],
      [7.40, ['#3faa96', '#23ca71', '#26c877', '#27c777', '#26c777', '#27c877', '#26c877', '#26c977', '#25c073', '#24ad6e', '#27cb78', '#27c777', '#26cf79', '#1f9a67', '#27c476']],
      [7.42, ['#32b090', '#23c972', '#21c677', '#24c677', '#28c876', '#26c876', '#27c877', '#24c877', '#23c475', '#25b570', '#26cb77', '#26c577', '#23cc78', '#26b56f', '#27c777']],
      [7.44, ['#30af8e', '#28cc75', '#2fce79', '#35d278', '#2ac975', '#20c573', '#2fcf79', '#2cce77', '#2fd577', '#1faa6a', '#27c876', '#2dcc77', '#37d97b', '#24af6e', '#27c576']],
      [7.46, ['#37b696', '#32d278', '#4dde82', '#4be375', '#2bca7f', '#25c778', '#3ed67b', '#43dc79', '#44d385', '#1ba869', '#30d079', '#40d879', '#4be285', '#26af6d', '#29c677']],
      [7.48, ['#41bea1', '#3ad479', '#40dc76', '#52d999', '#4acab3', '#27cb70', '#45dc7d', '#53de91', '#4dcfaa', '#17b466', '#3cda78', '#4fdb90', '#4edb94', '#1cba67', '#38cb89']],
      [7.50, ['#44baa1', '#2dcf6c', '#34d076', '#5dd1c4', '#5acbc5', '#26cc66', '#3cd47f', '#5ed7ba', '#3bcd90', '#159f51', '#50d3ac', '#56d2b0', '#45d999', '#10a44b', '#42cc93']],
      [7.52, ['#39b390', '#1ac956', '#30cc76', '#44cc9c', '#25c867', '#23c95d', '#38ca88', '#54d1b2', '#28c46d', '#17b74a', '#4acea9', '#40ca93', '#29ce6d', '#1faa56', '#3bcb88']],
      [7.54, ['#30b080', '#21c759', '#28ca68', '#29ca6b', '#22c85d', '#1cc856', '#2cc971', '#29cb6d', '#23c65f', '#1ab34e', '#28cc6a', '#20c75c', '#22d05e', '#23b75f', '#2dc570']],
      [7.56, ['#2aa870', '#22cb5d', '#20c85c', '#24c961', '#24c961', '#23c961', '#21c95b', '#21ca5d', '#22c261', '#1da753', '#25ca63', '#22c85f', '#23ce60', '#1fa855', '#25c663']],
      [7.58, ['#2da97a', '#22cd5e', '#25c962', '#23c961', '#24c963', '#25c963', '#23c961', '#25ca62', '#24c360', '#20b45b', '#25cf63', '#25c863', '#26d065', '#1fac57', '#24c661']],
      [7.60, ['#2faa7f', '#23cb60', '#26c965', '#25ca61', '#26c963', '#26c964', '#24ca62', '#24cb62', '#27ce65', '#22b15a', '#25c963', '#24c660', '#26d468', '#22ab57', '#23c460']],
      [7.62, ['#30ac7b', '#14ce53', '#1ecb5e', '#25c963', '#1cca5d', '#17cc59', '#19cb5b', '#1dcd5e', '#1ebd5c', '#1eab56', '#1ccf5d', '#17cb59', '#1ed15f', '#13994a', '#26c463']],
      [7.64, ['#43af88', '#18cb5c', '#12cb58', '#20c863', '#25c664', '#27c367', '#2ac36a', '#24c565', '#10d157', '#17b757', '#26c768', '#28c568', '#26ca69', '#1ab658', '#34c26e']],
      [7.66, ['#62ad99', '#5eb490', '#54b48b', '#59b18e', '#56b68b', '#57b78d', '#61b692', '#5eb190', '#4eb984', '#57ac8a', '#58b58e', '#5ab78d', '#61b793', '#5bab8f', '#5bb68c']],
      [7.68, ['#79a6aa', '#89afb0', '#8cabb3', '#a0a7c3', '#8ea9b6', '#83a6ab', '#81a8aa', '#82aeaa', '#92adba', '#aca7ce', '#8da7b4', '#80a5a8', '#82aaab', '#8babb3', '#7daaa5']],
      [7.70, ['#7298a8', '#749e99', '#739e9b', '#7ca5a4', '#7fb0a7', '#81a0a6', '#7d9aa1', '#78a6a1', '#7ba4a2', '#7c9fa3', '#78a9a1', '#83a7aa', '#7c979f', '#7ea8a5', '#709796']],
      [7.72, ['#4e7487', '#466e67', '#446a6b', '#3a5d5f', '#3e7666', '#47756e', '#49686d', '#4a716e', '#4a7870', '#335457', '#366f5c', '#4c7f74', '#4b6e6f', '#416966', '#496b6c']],
      [7.74, ['#34506b', '#233644', '#2e434f', '#283348', '#202e3f', '#212e43', '#202e41', '#1e2d3e', '#2b424c', '#253144', '#202c3f', '#222e43', '#223043', '#192c39', '#304550']],
      [7.76, ['#2f4563', '#23283e', '#253045', '#273146', '#293248', '#242d44', '#252c44', '#262e45', '#273348', '#252f42', '#283047', '#232a43', '#272d46', '#242c42', '#293648']],
      [7.78, ['#2a3851', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#263145', '#283347', '#283448', '#283448', '#273245', '#273346']],
    ],
  },
  {
    name: 'right',
    cols: [9.34, 9.36, 9.38, 9.40, 9.42, 9.44, 9.46, 9.48],
    x0: 9.29, x1: 9.50, vf: null,
    rows: [
      [5.86, ['#4899e2', '#48a6d1', '#499ae2', '#4b94ed', '#4d95f0', '#4c8ff0', '#4989ef', '#488af4']],
      [5.88, ['#4a96d9', '#4593ef', '#4a8bef', '#448be9', '#4690ed', '#4584e7', '#4686e7', '#488aee']],
      [5.90, ['#3d87d0', '#4087ec', '#448add', '#3c81d7', '#3d83e6', '#3e7bd8', '#488ae5', '#4b8ded']],
      [5.92, ['#3a85f6', '#3f91f4', '#43a8c2', '#3a99c6', '#3889f3', '#478add', '#4e95ed', '#4e94f3']],
      [5.94, ['#3c89ff', '#43a3da', '#4bd68b', '#42c69d', '#48a1ee', '#66baf8', '#55a1f5', '#4c95f7']],
      [5.96, ['#3e8df7', '#44b9b5', '#4ae475', '#3cacb5', '#4494f7', '#68bafd', '#56a3f6', '#4a92f6']],
      [5.98, ['#3f93ed', '#45beae', '#47dd80', '#40baa8', '#49a0eb', '#65b6fe', '#4d99f5', '#448df5']],
      [6.00, ['#3f94ec', '#46c7a1', '#47d884', '#45bfa9', '#4ea9e4', '#58a9f6', '#438df3', '#438af5']],
      [6.02, ['#4092f2', '#46c99d', '#46d389', '#43a9cd', '#4496f6', '#3b8cf2', '#4088f2', '#4289f4']],
      [6.04, ['#41a4d6', '#44c4a7', '#41acca', '#3d8af6', '#3c8bf5', '#3a87f0', '#4089f2', '#4189f3']],
      [6.06, ['#3f8ff5', '#3fa1d9', '#3d8ef9', '#3c8bf5', '#3988f2', '#3c89f4', '#448ef3', '#428af3']],
      [6.08, ['#3e8ff7', '#3e8ef8', '#3e8df8', '#3a8eee', '#3d90ed', '#4997f3', '#4c98f4', '#458ef2']],
      [6.10, ['#3d91f6', '#3d84ff', '#3e93eb', '#3d9dd6', '#49a3e9', '#5caff3', '#54a1f5', '#4791f3']],
      [6.12, ['#3d85ff', '#409dde', '#42a9c7', '#389dcc', '#46a3e1', '#6bbdfa', '#53a0f5', '#458ef2']],
      [6.14, ['#3e8afd', '#47c4a2', '#4ae76d', '#3fb2b0', '#4693fb', '#67b8fa', '#4d98f4', '#428af2']],
      [6.16, ['#3e8cf9', '#43b2bd', '#48e372', '#41c49b', '#58afec', '#5dadfb', '#458ff3', '#3f87f2']],
      [6.18, ['#3f94ec', '#45bead', '#4bdc83', '#3fb1b6', '#3e8cf3', '#4390f3', '#4089f2', '#3e85f1']],
      [6.20, ['#3f92f1', '#45bdae', '#4df162', '#46b9b7', '#3c8bf7', '#3b8af7', '#3e87f1', '#3f86f1']],
      [6.22, ['#3f95e3', '#45cd94', '#45bea3', '#4096e4', '#3a89e9', '#3883ee', '#428aee', '#4288eb']],
      [6.24, ['#3e94e4', '#41aab6', '#3d91d9', '#3a8aec', '#3782dc', '#4389db', '#4e96eb', '#4283dd']],
      [6.26, ['#3e94e6', '#3d8add', '#3d8dee', '#3a88ea', '#3981df', '#62b4f3', '#569feb', '#4588e2']],
      [6.28, ['#3e8ff8', '#3d8ef6', '#3e92f3', '#3b92e0', '#4898f3', '#63b5fe', '#529def', '#468dee']],
      [6.30, ['#3d8cfe', '#3f98eb', '#3fa3d5', '#399ecc', '#4ca7e6', '#64b7fc', '#4d99f3', '#438bf2']],
      [6.32, ['#3d89ff', '#42a6d1', '#4adb7f', '#45c3a4', '#52ade9', '#55a6f5', '#4690f3', '#3f87f1']],
      [6.34, ['#3c8bfd', '#45b9b4', '#48e373', '#3fb2b4', '#459aeb', '#4793f8', '#4089f2', '#3e85f1']],
      [6.36, ['#3d91ef', '#46c7a0', '#4de86d', '#41b9ac', '#398cee', '#3c87f3', '#3e87f1', '#4087f1']],
      [6.38, ['#408ef3', '#43b9b2', '#48e377', '#44c1a4', '#3e94e7', '#3882f4', '#448df1', '#458cf0']],
      [6.40, ['#4b99f8', '#46c69f', '#4bd39c', '#49abd5', '#3e8eee', '#4a9bfd', '#509aef', '#4b90ea']],
      [6.42, ['#4ba6c6', '#4bbba8', '#4fb0c6', '#4b91e7', '#488ed9', '#7cd6ff', '#5ba1e2', '#508ed6']],
      [6.44, ['#458fa7', '#4599a2', '#488db8', '#3c73a2', '#3e6891', '#6cb1dc', '#548cb8', '#4571a0']],
      [6.46, ['#3b7e82', '#3a827c', '#387581', '#2c5663', '#3c6f86', '#5a93b5', '#436b8b', '#314864']],
      [6.48, ['#367370', '#2f6c68', '#35766b', '#36806f', '#407c87', '#4e7f9f', '#354f67', '#29374c']],
      [6.50, ['#2f626c', '#398c77', '#3d9f74', '#388b6d', '#3d717e', '#365373', '#2a3b50', '#29364a']],
      [6.52, ['#2e676d', '#45c47e', '#4ce581', '#3a906e', '#2d4e68', '#273e55', '#2b3b50', '#2b3a4f']],
      [6.54, ['#2a5869', '#3ca376', '#4ff387', '#41aa7a', '#2c5363', '#213049', '#31475e', '#2e4055']],
      [6.56, ['#2f686c', '#42b27a', '#4fe884', '#398c6f', '#213652', '#395672', '#3b5872', '#33475e']],
      [6.58, ['#2d5d6b', '#3eab78', '#56ff8b', '#338060', '#38607c', '#63a5ca', '#456b86', '#354b63']],
      [6.60, ['#31716d', '#3eb77c', '#3f9d78', '#285b55', '#2e4f6a', '#63a6ca', '#4a7591', '#344a62']],
      [6.62, ['#32876f', '#378c76', '#347970', '#2a565e', '#2f516e', '#5d9bc1', '#426681', '#2c3e53']],
      [6.64, ['#30766e', '#327572', '#32706e', '#2a4c5e', '#3a5d7d', '#65aacd', '#344c64', '#283649']],
      [6.66, ['#306a6d', '#32706f', '#35726d', '#366a6f', '#34587a', '#2e4464', '#2b3c52', '#283449']],
      [6.68, ['#306c6d', '#377a72', '#38826f', '#3a9d72', '#336b6f', '#263853', '#2b3c52', '#2a384c']],
      [6.70, ['#2e626c', '#3b9677', '#4cdf83', '#3da276', '#2c5261', '#283b54', '#2f445b', '#2d3d53']],
      [6.72, ['#2d656c', '#41ae7a', '#4bdb81', '#39936f', '#2b4e5b', '#334b6e', '#3a5871', '#32465c']],
      [6.74, ['#2f6a6e', '#45c97e', '#4ded84', '#3c9b72', '#3a6a79', '#46748f', '#466d89', '#374f67']],
      [6.76, ['#284b67', '#3fa978', '#4ff884', '#399e67', '#3b6f7f', '#65aad2', '#48718d', '#354c64']],
      [6.78, ['#2f6a6b', '#45c07e', '#45bb7d', '#286056', '#2f4e68', '#5fa1c4', '#426580', '#304259']],
      [6.80, ['#398175', '#41a57d', '#3c8777', '#2a505f', '#457897', '#5d99bd', '#354e67', '#2b394e']],
      [6.82, ['#397e76', '#357c74', '#33666b', '#28455b', '#355677', '#3b5b7a', '#2d3e55', '#29364b']],
      [6.84, ['#327070', '#326c6e', '#34666f', '#315b6b', '#284461', '#273c58', '#2b3b51', '#2a374b']],
      [6.86, ['#2d676c', '#336a70', '#387c74', '#3c8674', '#2f5b63', '#263554', '#2e4057', '#2d3c52']],
      [6.88, ['#2d666c', '#388374', '#42b97d', '#3fa174', '#2b4d60', '#2f4466', '#39536c', '#304258']],
      [6.90, ['#2f686d', '#40b079', '#49d57f', '#3ca270', '#31636b', '#4c7c9f', '#48708c', '#354c64']],
      [6.92, ['#2b5b6a', '#3fa878', '#4add80', '#3da36e', '#387377', '#5895b9', '#48718d', '#374e66']],
      [6.94, ['#2e5f6c', '#43b87b', '#4de780', '#369364', '#3a6a7e', '#5c9ac0', '#41657f', '#31435a']],
      [6.96, ['#2e646c', '#47c97f', '#50ff84', '#337d66', '#447790', '#5287a9', '#354f67', '#2b394d']],
      [6.98, ['#347b70', '#45b87f', '#3c9377', '#295a5b', '#325771', '#395c78', '#2b3e53', '#273448']],
      [7.00, ['#3b8e79', '#377a74', '#367575', '#2b5263', '#28465f', '#294259', '#28384c', '#29364a']],
      [7.02, ['#337271', '#346f71', '#346d73', '#2f486b', '#2b4365', '#22384c', '#2b3e53', '#2d3e53']],
      [7.04, ['#306a6d', '#326c70', '#367473', '#325d68', '#252d59', '#263756', '#365169', '#32465d']],
      [7.06, ['#2f6b6d', '#346d71', '#3e9a77', '#40b271', '#2d5b62', '#568fb6', '#466d89', '#344a61']],
      [7.08, ['#2f626c', '#3b9677', '#4be180', '#3ba46f', '#346071', '#5993ba', '#4c7896', '#364d65']],
      [7.10, ['#2f676d', '#40ab7a', '#47d17c', '#3aa069', '#3b727c', '#598fbc', '#436783', '#31435a']],
      [7.12, ['#2f686e', '#45c17e', '#48da7e', '#3ba170', '#418085', '#548bac', '#39556e', '#2c3b50']],
      [7.14, ['#274a67', '#40b67a', '#4aea7e', '#3d9d73', '#3e7086', '#3a5f7e', '#2d4156', '#283548']],
      [7.16, ['#31796f', '#48c780', '#42b17b', '#2d6460', '#284460', '#2a425a', '#28394e', '#283549']],
      [7.18, ['#2d696a', '#3b9878', '#3c8a7a', '#2f566a', '#27435b', '#22364c', '#2c3f55', '#2c3d52']],
      [7.20, ['#2d686b', '#327271', '#346c71', '#2c4769', '#253856', '#263a4f', '#37536c', '#334a60']],
      [7.22, ['#2f6f6e', '#326f70', '#346573', '#2f5c65', '#305371', '#487b9c', '#456c87', '#354c63']],
      [7.24, ['#2e676c', '#316571', '#397d74', '#358563', '#356d70', '#6fbbe7', '#4c7996', '#364d65']],
      [7.26, ['#2d626c', '#3a8a75', '#47cf80', '#389966', '#283c61', '#5a96bb', '#466c88', '#33475e']],
      [7.28, ['#2f6b6e', '#3d9f77', '#49d87d', '#3eb26f', '#407e87', '#5d98c1', '#3c5a73', '#2e3d53']],
      [7.30, ['#2d646c', '#40a979', '#48d67d', '#3fae74', '#376a77', '#426687', '#31455c', '#2a374b']],
      [7.32, ['#2e626c', '#41af79', '#49e77d', '#3ea676', '#355b70', '#2e4361', '#2c3d53', '#2c394d']],
      [7.34, ['#2f6c6d', '#45cc7d', '#49d87f', '#388070', '#2e4f62', '#283953', '#2f4258', '#304157']],
      [7.36, ['#2e6b6d', '#3b9e76', '#3d9979', '#31636a', '#283f5a', '#2b435c', '#3b5871', '#33465d']],
      [7.38, ['#31716c', '#347472', '#387a75', '#2c5466', '#27465c', '#4d7e9d', '#466c87', '#374f67']],
      [7.40, ['#2e686d', '#326f72', '#366c75', '#27425d', '#375c7a', '#60a2c6', '#48718d', '#385068']],
      [7.42, ['#2f6c6e', '#2f6270', '#325b70', '#25494e', '#2d4669', '#5a9ac1', '#466d89', '#344960']],
      [7.44, ['#398c73', '#3c9479', '#46c17b', '#38ad63', '#397680', '#5f9cc4', '#3c5b74', '#2d3c51']],
      [7.46, ['#3fb376', '#47df7d', '#4ef07e', '#3dab6f', '#40828b', '#4b7597', '#304359', '#29354a']],
      [7.48, ['#45c47e', '#4ccd89', '#51c994', '#54abaa', '#3d6884', '#2b4660', '#2a384d', '#293549']],
      [7.50, ['#4ca690', '#5abbac', '#5aa5af', '#558dae', '#375572', '#2a3b54', '#29374c', '#293549']],
      [7.52, ['#507d94', '#4a798c', '#4b718e', '#37506c', '#2a384d', '#29364b', '#29364a', '#293549']],
      [7.54, ['#34465a', '#2a3049', '#2f3c52', '#2a3346', '#283247', '#293449', '#293449', '#293549']],
      [7.56, ['#282c3f', '#262f43', '#263246', '#293448', '#293349', '#293449', '#293449', '#293449']],
      [7.58, ['#282d45', '#293348', '#293549', '#293549', '#293549', '#293449', '#293449', '#293449']],
      [7.60, ['#293549', '#293449', '#293449', '#293549', '#293549', '#293549', '#293449', '#293449']],
      [7.62, ['#293549', '#293649', '#293449', '#293447', '#293549', '#293549', '#293549', '#293449']],
      [7.64, ['#293449', '#293449', '#293449', '#293448', '#293449', '#293549', '#293549', '#283448']],
      [7.66, ['#273246', '#263146', '#283349', '#273347', '#283347', '#2b344c', '#273347', '#283347']],
      [7.68, ['#263145', '#262f43', '#273346', '#243142', '#233040', '#273246', '#263144', '#263245']],
      [7.70, ['#273246', '#263347', '#263346', '#273245', '#283347', '#283347', '#273246', '#273246']],
      [7.72, ['#283448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293549', '#293449']],
      [7.74, ['#293549', '#293549', '#293449', '#293449', '#293449', '#293449', '#293549', '#293549']],
      [7.76, ['#293549', '#293549', '#293549', '#293449', '#293449', '#293446', '#293449', '#293449']],
      [7.78, ['#293449', '#293549', '#293549', '#293549', '#293448', '#293449', '#293449', '#293449']],
    ],
  },
]
  for (const tab of edgeTabs) {
    for (const [sv, cs] of tab.rows) {
      const a = tab.vf ? Math.max(0, Math.min(1, (sv - tab.vf[0]) / (tab.vf[1] - tab.vf[0]))) : 1
      if (a <= 0) continue
      const st: [number, string][] = [[tab.x0, rxA(cs[0], 0)]]
      tab.cols.forEach((u, i) => st.push([u, rxA(cs[i], a)]))
      st.push([tab.x1, rxA(cs[cs.length - 1], 0)])
      R(tab.x0, sv - 0.03, tab.x1 - tab.x0, 0.02, HG(tab.x0, tab.x1, st))
    }
  }
  // <<< EDGE-OVERLAY
  // >>> LOWBAND-OVERLAY
  // lower mid-right glass band, resampled from the reference (U5.82..9.48 step .02; sampled V7.80..8.26 step .02)
const lowBandCols = [5.82, 5.84, 5.86, 5.88, 5.90, 5.92, 5.94, 5.96, 5.98, 6.00, 6.02, 6.04, 6.06, 6.08, 6.10, 6.12, 6.14, 6.16, 6.18, 6.20, 6.22, 6.24, 6.26, 6.28, 6.30, 6.32, 6.34, 6.36, 6.38, 6.40, 6.42, 6.44, 6.46, 6.48, 6.50, 6.52, 6.54, 6.56, 6.58, 6.60, 6.62, 6.64, 6.66, 6.68, 6.70, 6.72, 6.74, 6.76, 6.78, 6.80, 6.82, 6.84, 6.86, 6.88, 6.90, 6.92, 6.94, 6.96, 6.98, 7.00, 7.02, 7.04, 7.06, 7.08, 7.10, 7.12, 7.14, 7.16, 7.18, 7.20, 7.22, 7.24, 7.26, 7.28, 7.30, 7.32, 7.34, 7.36, 7.38, 7.40, 7.42, 7.44, 7.46, 7.48, 7.50, 7.52, 7.54, 7.56, 7.58, 7.60, 7.62, 7.64, 7.66, 7.68, 7.70, 7.72, 7.74, 7.76, 7.78, 7.80, 7.82, 7.84, 7.86, 7.88, 7.90, 7.92, 7.94, 7.96, 7.98, 8.00, 8.02, 8.04, 8.06, 8.08, 8.10, 8.12, 8.14, 8.16, 8.18, 8.20, 8.22, 8.24, 8.26, 8.28, 8.30, 8.32, 8.34, 8.36, 8.38, 8.40, 8.42, 8.44, 8.46, 8.48, 8.50, 8.52, 8.54, 8.56, 8.58, 8.60, 8.62, 8.64, 8.66, 8.68, 8.70, 8.72, 8.74, 8.76, 8.78, 8.80, 8.82, 8.84, 8.86, 8.88, 8.90, 8.92, 8.94, 8.96, 8.98, 9.00, 9.02, 9.04, 9.06, 9.08, 9.10, 9.12, 9.14, 9.16, 9.18, 9.20, 9.22, 9.24, 9.26, 9.28, 9.30, 9.32, 9.34, 9.36, 9.38, 9.40, 9.42, 9.44, 9.46, 9.48]
const lowBandRows: [number, string[]][] = [
  [7.80, ['#263246', '#253043', '#283347', '#293448', '#2a3448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#263145', '#273144', '#273146', '#283447', '#283448', '#2a3448', '#293448', '#283448', '#283549', '#273246', '#262f42', '#273245', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#2a3448', '#293448', '#283448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#293448', '#2b3548', '#293447', '#152a40', '#423b4e', '#a8565c', '#e05959', '#f24d4e', '#f54748', '#f44849', '#f44849', '#f44849', '#f44849', '#f34849', '#f34749', '#f84849', '#fc4a4b', '#fc4a4b', '#fc4a4b', '#fc4949', '#fd494a', '#fc4747', '#f15357', '#e26264', '#e13220', '#9f4e5e', '#6482c3', '#4a8def', '#4c83ec', '#547ee0', '#4d83ec', '#5080e4', '#567ddc', '#498dfb', '#5a80dd', '#587bd8', '#4c86f0', '#5084eb', '#4883e7', '#4088f2', '#3c7fe2', '#3c7fe4', '#3d82ee', '#3b7bdd', '#3d80e5', '#3e87f2', '#3b78d9', '#3e86f1', '#3d81eb', '#3d7fe4', '#3f87f6', '#3c80e5', '#3a76ce', '#3c7fe5', '#3d83ed', '#3b7ddd', '#3d82ec', '#3d82ed', '#3b79da', '#3a80f2', '#4387ed', '#4f8fe0', '#5b9de7', '#4580d4', '#2b63bd', '#2e65be', '#2f68c1', '#2e66bf', '#2961bb', '#356cc4', '#3f7cd0', '#4c91ea', '#4b81c9', '#30486b', '#273548', '#293349', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283448', '#252e43', '#263144', '#293448', '#293447', '#293447', '#293449', '#293449', '#293648', '#283347', '#263145', '#283347', '#293448', '#293449', '#293548', '#293447', '#293447', '#293448', '#29364a', '#29364a', '#2a3649', '#293549', '#293447', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293449', '#293549', '#293549', '#293449', '#293449', '#293449']],
  [7.82, ['#273246', '#263246', '#283347', '#283448', '#2a3448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#2a3448', '#283448', '#283448', '#283448', '#283448', '#2a344a', '#283348', '#273144', '#263245', '#283447', '#283448', '#283448', '#293448', '#283448', '#283549', '#273347', '#253044', '#293346', '#283447', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#273448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#2a3448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#2a3448', '#2a3649', '#263247', '#132d43', '#464251', '#ae5b61', '#d7585a', '#ee4d4f', '#f34849', '#f34849', '#f34849', '#f34849', '#f24849', '#f44849', '#f64749', '#fb4949', '#fc4849', '#fc4849', '#fc4748', '#fb4848', '#fd4748', '#fb4746', '#ec5656', '#e86562', '#d24b45', '#8e617b', '#4f96e3', '#4e8aec', '#6772c4', '#5a7ad7', '#567ddc', '#5f7ad1', '#6482db', '#5782e2', '#5f73cc', '#5978d5', '#5782e3', '#647dcb', '#487cd6', '#3d7ada', '#3a76d1', '#3c7bdd', '#3c7de1', '#3a77d4', '#3a79d6', '#3c7ce2', '#3970c3', '#3c7bdb', '#3979d7', '#386cbc', '#3c7ddf', '#3b78d5', '#3c7cde', '#3c80e6', '#3b7cde', '#3a76d2', '#3b7bdd', '#3b7bda', '#3971c7', '#3a79dc', '#4386e7', '#5496e9', '#508edd', '#336bc3', '#2e64bd', '#2f66be', '#2d66bf', '#295ebb', '#336cc5', '#4581d3', '#4885d3', '#4d8ce0', '#5592d8', '#3a557a', '#273346', '#283245', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#293448', '#293448', '#293448', '#283347', '#263246', '#273347', '#293448', '#293448', '#293448', '#293448', '#29344a', '#29354b', '#283347', '#273145', '#283245', '#293446', '#293448', '#293449', '#293449', '#293449', '#293348', '#29364a', '#2a364a', '#2a364a', '#293448', '#293346', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449', '#293448', '#293449', '#293549', '#293549', '#293449', '#293449']],
  [7.84, ['#263145', '#263045', '#283347', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273246', '#242f42', '#263345', '#283447', '#283448', '#283448', '#283448', '#283448', '#283448', '#273146', '#202a3e', '#263245', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#2e3648', '#2a3347', '#002339', '#2e3747', '#99585f', '#d7595b', '#ee4c4e', '#f34849', '#f34849', '#f34849', '#f24849', '#f44849', '#f64749', '#fb4949', '#fc4848', '#fc4747', '#fc4747', '#fc4848', '#fb4747', '#fd4747', '#fa4747', '#f25557', '#e4605f', '#df4a3e', '#9e586d', '#4c97e7', '#4890f3', '#5d7ad2', '#577cda', '#5281e4', '#6183dc', '#5885e7', '#4f81e8', '#527ee1', '#5080e5', '#4b87f0', '#4c7ed9', '#4281e4', '#3d7fe3', '#3a76d4', '#3d7fe5', '#3d7ee2', '#3b79d8', '#3d80e7', '#3d80e8', '#3c7cdd', '#3d80e8', '#3d84ec', '#3b75cf', '#3d81ed', '#3d81e9', '#3d80e6', '#3c81ea', '#3b78d8', '#3c7ddc', '#3d82eb', '#3d7ee2', '#3c7ddc', '#3b82ed', '#4189f1', '#5697ec', '#4c88d5', '#3369c2', '#2e65bf', '#2d64bd', '#285fb9', '#326cc6', '#4883d5', '#4d89d6', '#3c76ca', '#3773cd', '#4474b2', '#2b3a4b', '#222c3d', '#273346', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#253145', '#253043', '#283447', '#29364a', '#293448', '#293448', '#293448', '#293449', '#273345', '#253144', '#263043', '#293448', '#293448', '#293448', '#293449', '#293549', '#293449', '#2a364a', '#2a364a', '#293549', '#283449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449', '#293449', '#293447', '#293549', '#293549', '#293448']],
  [7.86, ['#263245', '#273246', '#283448', '#283448', '#273448', '#283448', '#293448', '#293448', '#283448', '#273448', '#283448', '#283448', '#283448', '#293448', '#283447', '#283448', '#283448', '#273346', '#273244', '#263345', '#283448', '#273448', '#283448', '#283448', '#283448', '#283448', '#273246', '#253144', '#263247', '#283448', '#293448', '#293448', '#273448', '#283448', '#273448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#293448', '#293448', '#293448', '#273448', '#273448', '#283448', '#273448', '#293448', '#293448', '#293448', '#273448', '#273448', '#293448', '#293448', '#283448', '#283448', '#273448', '#273448', '#293448', '#2c3548', '#253045', '#06283e', '#24384b', '#9e5962', '#e1575a', '#f04a4d', '#f34848', '#f34749', '#f34849', '#f34749', '#f64749', '#fb4949', '#fc4847', '#fc4848', '#fc4747', '#fc4747', '#fc4747', '#fb4847', '#fe4444', '#fa4947', '#f25456', '#e3605e', '#d04e4b', '#9d4958', '#5e86cb', '#498bf1', '#4785f3', '#4985f0', '#478cf8', '#5087ee', '#4886f3', '#4786f1', '#5080e6', '#537fdf', '#4e83ec', '#4789f2', '#4188f7', '#3d87f8', '#3e83ee', '#3e88f8', '#3e84ee', '#3e83ee', '#3e87f5', '#3d83ed', '#3d83ed', '#3e86f3', '#3e84f4', '#3e86f0', '#3e87f6', '#3d85f3', '#3c80e8', '#3d85ed', '#3d81e9', '#3e85f1', '#3e86f3', '#3d82ed', '#3d83f0', '#3b84f5', '#4289f3', '#5596e7', '#447fd2', '#2c66c1', '#2c63bc', '#2a60b9', '#316ac5', '#4581d4', '#508ad9', '#3d77ca', '#2c62bc', '#3e7ad1', '#538ed8', '#365375', '#212b3b', '#273246', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293448', '#293448', '#293448', '#293448', '#293449', '#273347', '#273244', '#283345', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#273346', '#232e43', '#273346', '#293448', '#293448', '#293448', '#293448', '#293449', '#283549', '#2a364a', '#2a364a', '#2a364a', '#283549', '#293549', '#293448', '#283448', '#293448', '#293448', '#293448', '#293449', '#283449', '#293448', '#293447', '#293449', '#293549', '#293549']],
  [7.88, ['#263245', '#263245', '#273247', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283447', '#263245', '#263145', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#253144', '#273346', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#273448', '#293448', '#293448', '#283448', '#283448', '#283448', '#273448', '#2b3549', '#2e3649', '#112c42', '#3a3b4b', '#c26467', '#ed6160', '#f04c4d', '#f34849', '#f34749', '#f34849', '#f74749', '#fb4949', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4747', '#fc4747', '#fa494a', '#ef5557', '#e25d5c', '#d75049', '#94627f', '#5990d4', '#4e8ee9', '#4a87f1', '#4a89f5', '#4a89f4', '#4986f1', '#4786f2', '#4c83ed', '#547edd', '#5e77ce', '#5383e2', '#4789f4', '#4086f2', '#3e85f2', '#3e85f2', '#3e85f3', '#3e85f3', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f0', '#3e85f2', '#3e87f3', '#3d82ee', '#3770c7', '#3b76d1', '#3e85f3', '#3e85f3', '#3e85f2', '#3e85f2', '#3d84f2', '#3d83f3', '#448aef', '#5494e5', '#4d8ad7', '#336cc3', '#2a60bb', '#306ac3', '#427ed1', '#4a87d6', '#407ace', '#2d64be', '#2c65be', '#3975cf', '#487dc2', '#3a5677', '#283549', '#283346', '#293448', '#293549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#283347', '#273244', '#273246', '#283347', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#273244', '#283346', '#283448', '#293448', '#293448', '#293448', '#293448', '#293549', '#2a364a', '#2a364a', '#293549', '#293347', '#293549', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449', '#293448', '#293449', '#293549']],
  [7.90, ['#273245', '#263145', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273346', '#222e3f', '#263145', '#293448', '#293448', '#283448', '#283448', '#283448', '#283449', '#273346', '#252f44', '#273346', '#283448', '#283448', '#283448', '#293448', '#2a3448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#293448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#2a3448', '#293448', '#273448', '#293448', '#293448', '#2a3448', '#283448', '#283448', '#273448', '#2c3548', '#293347', '#1b2d41', '#1a3045', '#93575c', '#e0595a', '#f34748', '#f34848', '#f44749', '#f64749', '#fb4949', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fc4747', '#fe4443', '#fb4747', '#f45757', '#ea5f5d', '#cd4f50', '#a15363', '#6e79b4', '#4e8be9', '#4b8af4', '#4b89f3', '#4a86ef', '#4984ee', '#4986f1', '#4a85ee', '#547edd', '#587bd5', '#4e84ef', '#4789f4', '#4186f1', '#3d85ef', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85ef', '#3e87f4', '#3d88f5', '#3b77d2', '#3c80e9', '#3e86f3', '#3e85f1', '#3e85f1', '#3e85f1', '#3d83f2', '#3d84f0', '#458bf0', '#5293e7', '#4b88d7', '#2960b9', '#2b62be', '#417cd2', '#4a88d6', '#417cce', '#2e66c0', '#2b61bb', '#2f66c1', '#3d78cf', '#4478bc', '#354d6f', '#202431', '#273145', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#273244', '#273243', '#293447', '#293448', '#293448', '#293448', '#29344a', '#293549', '#283345', '#242f41', '#273145', '#283448', '#293449', '#293448', '#293448', '#293448', '#293549', '#293549', '#293549', '#293549', '#293448', '#293448', '#293449', '#293549', '#293549', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449', '#293449', '#293448']],
  [7.92, ['#273246', '#273245', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#273448', '#283448', '#283448', '#283448', '#293347', '#253144', '#273347', '#283449', '#293448', '#293448', '#283448', '#283448', '#283447', '#273346', '#253245', '#283347', '#2a3448', '#283448', '#283448', '#283448', '#2a3448', '#2a3448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#273448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#273448', '#293448', '#293448', '#293448', '#2a3448', '#2b3548', '#263246', '#142e44', '#303748', '#a66064', '#ee6060', '#f0494c', '#f44847', '#f54949', '#fb4849', '#fc4848', '#fc4848', '#fc4949', '#fb4747', '#fb4747', '#fc4747', '#fb4747', '#fc4747', '#fb4747', '#fd4647', '#fd4545', '#f15557', '#e9544e', '#d14c47', '#9b6078', '#5a88cf', '#508fec', '#4c8af3', '#4986f1', '#4a85ee', '#4a85ed', '#4985ef', '#4389f9', '#537edf', '#597dd9', '#5282e6', '#4886ef', '#4186f2', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85ef', '#3e86f3', '#3d86f1', '#3b78d4', '#3c7cde', '#3e87f3', '#3e85f1', '#3e85f0', '#3e85f0', '#3d84f1', '#3c83f2', '#468bef', '#5293e4', '#447fd0', '#2a62bd', '#3c76cd', '#4c89d8', '#4480d1', '#3168c1', '#2e66be', '#2d65bf', '#3268c4', '#3d78c9', '#4478b9', '#3b5b81', '#2b364c', '#283344', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#29344a', '#293448', '#293448', '#283347', '#263146', '#283345', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#283347', '#263145', '#273246', '#293448', '#293449', '#293449', '#293448', '#293448', '#293548', '#293549', '#2a3549', '#2a374b', '#293549', '#293448', '#293448', '#293549', '#293549', '#293449', '#293448', '#293448', '#293448', '#293448', '#293449', '#293649', '#293449', '#293448']],
  [7.94, ['#273245', '#273245', '#283346', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#273448', '#293448', '#293448', '#293448', '#273448', '#273448', '#283448', '#283448', '#273347', '#253044', '#263144', '#283447', '#283448', '#293448', '#293448', '#283448', '#283449', '#273246', '#243144', '#263043', '#283447', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#2a3448', '#2a3548', '#2d3548', '#262f44', '#313949', '#a05c61', '#f56160', '#f84d4d', '#f54848', '#fb4848', '#fc4848', '#fc4848', '#fc4848', '#fc4848', '#fd4848', '#fd4848', '#fd4848', '#fd4848', '#fe4848', '#fd4948', '#fe4646', '#fc4b4a', '#f16162', '#e36363', '#ca5353', '#96607c', '#6787c6', '#5390ea', '#4a87f0', '#4985f0', '#4985f0', '#4a85ee', '#4787f3', '#4786f3', '#6174c7', '#5e77d1', '#5182e6', '#4887f2', '#4286f2', '#3e85f0', '#3e85f3', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f2', '#3e85f1', '#3e85f2', '#3e86f3', '#3e89f7', '#3d83ee', '#3a74d1', '#3a74ce', '#3e83ec', '#3e87f3', '#3e85f2', '#3e85f1', '#3d85f3', '#3f84f0', '#488ff0', '#4f90e5', '#4884d6', '#4481d4', '#4c88d6', '#4580d2', '#316ac1', '#2e65bf', '#2e66c0', '#2c63bd', '#2f66c0', '#3d7bd0', '#4577bd', '#365375', '#242f3f', '#273043', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#2a3549', '#273145', '#263145', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283448', '#273144', '#273145', '#293448', '#293448', '#293449', '#293449', '#293349', '#283549', '#2a354b', '#2a3549', '#293549', '#293449', '#293449', '#293448', '#293448', '#293449', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449']],
  [7.96, ['#263245', '#273245', '#283347', '#283448', '#273448', '#283448', '#283448', '#273448', '#283448', '#273347', '#273448', '#283448', '#293448', '#293448', '#273448', '#283448', '#283448', '#273347', '#253044', '#273143', '#283448', '#283448', '#283448', '#293448', '#293448', '#283347', '#273246', '#252f42', '#273345', '#283448', '#283448', '#283448', '#293448', '#273448', '#273448', '#293448', '#293448', '#283448', '#273448', '#283448', '#273448', '#283448', '#293448', '#293448', '#283448', '#293448', '#293448', '#293448', '#293448', '#283448', '#273448', '#273448', '#283448', '#273448', '#293448', '#293448', '#283448', '#293448', '#293448', '#2a3448', '#2b3549', '#213044', '#162b3f', '#42404f', '#a8585d', '#e45658', '#f84647', '#ff4345', '#ff4949', '#ff4949', '#ff4748', '#ff4849', '#fd4849', '#fe4748', '#fe4748', '#fe4848', '#ff4748', '#fd4a4a', '#ff4948', '#ff4647', '#ff4141', '#f45557', '#ee564f', '#d74441', '#9d6480', '#6f8dc8', '#568ae6', '#4787f6', '#4c83ec', '#4b85ef', '#438af8', '#4a85f0', '#4389fc', '#4e81e8', '#577edc', '#4c85ef', '#4889f7', '#4384ee', '#3f83ed', '#3e86f5', '#3d84ed', '#3e86f2', '#3e89fa', '#3e84f0', '#3e87f6', '#3e87f5', '#3e84ef', '#3e84f0', '#3e89f5', '#3d81ec', '#3d82ed', '#3d7fe7', '#3d7ee3', '#3e8afb', '#3e85f3', '#3e85f4', '#3e88f7', '#3d84f2', '#3b83f4', '#4489ec', '#5394e8', '#4f8edd', '#508cda', '#437ed0', '#3169c1', '#2e65bf', '#2f67c0', '#2f67c0', '#2c64bd', '#2e68c4', '#3e7bd5', '#477bbe', '#39577f', '#29364e', '#283245', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#242e41', '#263245', '#293447', '#293649', '#293448', '#293448', '#293448', '#293448', '#283346', '#232f43', '#263145', '#293448', '#293448', '#283448', '#293449', '#283549', '#2a3549', '#2a3549', '#2a3549', '#293549', '#293549', '#283549', '#29344a', '#293448', '#293448', '#293448', '#293549', '#293549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449']],
  [7.98, ['#273246', '#273245', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283549', '#273346', '#253244', '#273346', '#293448', '#293448', '#283448', '#283448', '#293448', '#2a3449', '#273347', '#253244', '#273346', '#283348', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#2a3448', '#2e3549', '#293247', '#133045', '#493d4e', '#a35258', '#ed5e5f', '#f55051', '#ff4545', '#fc494a', '#fb4c4c', '#ff4646', '#fc4c4b', '#fd4c4b', '#fe4a4a', '#fa4c4c', '#fa4d4d', '#fd4a4a', '#fa4c4d', '#fd4b4c', '#ff4545', '#fd4849', '#f0595c', '#e35e5c', '#db4942', '#a77691', '#668bcf', '#4a8ded', '#4d86eb', '#597bd7', '#5a7cd6', '#4a84ed', '#6075ca', '#5380e1', '#4985ef', '#557edf', '#4f85ed', '#4c85eb', '#467fdf', '#3e7ee5', '#3c7ee5', '#3c7bda', '#3c7ee4', '#3d7ee6', '#3c78d8', '#3d80e9', '#3d7ee4', '#3b7dde', '#3d81e9', '#3d80e7', '#3c7de2', '#3c7ee3', '#3c7ee1', '#3b7ada', '#3d81eb', '#3b79da', '#3c79da', '#3d84ed', '#3b7ada', '#3b7be0', '#4389ea', '#4f90e5', '#5393df', '#4784d4', '#316ac3', '#2c64be', '#2f67c0', '#2f67c0', '#2f68c0', '#2c63bd', '#2f68c3', '#4182de', '#477dc2', '#36547a', '#2a384d', '#283245', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448', '#293449', '#283349', '#263246', '#273345', '#293548', '#293448', '#293449', '#293448', '#293448', '#293448', '#273347', '#273247', '#283346', '#293448', '#293448', '#293448', '#293448', '#293449', '#293549', '#2a3549', '#2a364a', '#2a364a', '#283549', '#293448', '#29364a', '#293448', '#293448', '#293448', '#293448', '#293549', '#293649', '#293448', '#293448', '#293448', '#293448', '#293448']],
  [8.00, ['#253044', '#253043', '#283346', '#283347', '#283448', '#273347', '#273347', '#283448', '#283347', '#293347', '#283448', '#273347', '#283549', '#28344a', '#283448', '#283449', '#283449', '#263145', '#243042', '#293649', '#283347', '#293347', '#283348', '#273347', '#283448', '#29344a', '#263144', '#253044', '#263245', '#273246', '#273348', '#283347', '#283347', '#283548', '#283347', '#283348', '#28354a', '#293347', '#283347', '#283347', '#283347', '#283347', '#283348', '#283347', '#283347', '#293448', '#273247', '#283449', '#293549', '#283347', '#283347', '#283347', '#283347', '#273347', '#283549', '#283347', '#283347', '#293447', '#283347', '#293448', '#2d364b', '#1f3246', '#152b40', '#53404e', '#a3555b', '#d7585a', '#fe5e5d', '#fa5857', '#ed5253', '#eb5a5a', '#f65050', '#f05758', '#ee5859', '#f55050', '#ef5656', '#f15656', '#f25656', '#ef5656', '#ee5959', '#f15353', '#ec5656', '#e36568', '#e96863', '#e45e58', '#9d7695', '#648bcd', '#5888df', '#547edf', '#5a7ad4', '#5e78d2', '#537de0', '#6275c9', '#5e77ce', '#4e81e6', '#6673c4', '#5d7edc', '#4d7ddd', '#4075cb', '#3c7cdf', '#3b7bdb', '#3b77d2', '#3c7ddd', '#3c7cdc', '#3b73cd', '#3c7ddd', '#3b76d3', '#3a6fc2', '#3b7edf', '#3b77d2', '#3b78d5', '#3c7fe1', '#3c7ee1', '#3a79d8', '#3d83eb', '#3c7ad8', '#3b72ca', '#3e81e9', '#386fc3', '#326bc0', '#4488e9', '#5596e9', '#4f8edd', '#3a75c9', '#2c64bc', '#2f67be', '#2f67bf', '#2f67c0', '#2f67c0', '#2c63bc', '#265db8', '#3a74d0', '#4479bb', '#334e71', '#263349', '#263044', '#283347', '#2a3549', '#283347', '#283347', '#2a354a', '#293447', '#2a3449', '#2a364b', '#283347', '#283347', '#283349', '#283347', '#283347', '#293449', '#273246', '#263145', '#252f44', '#283347', '#2b3649', '#28344a', '#283547', '#283447', '#283549', '#273347', '#253144', '#263144', '#283346', '#293448', '#283348', '#293447', '#293449', '#283448', '#293549', '#2a3649', '#2b374b', '#2b364a', '#293448', '#283347', '#283347', '#28364a', '#283347', '#2a344a', '#293549', '#283449', '#283347', '#293448', '#283448', '#283347', '#293448']],
  [8.02, ['#253043', '#273548', '#232f42', '#253144', '#263145', '#253145', '#263145', '#263245', '#253042', '#263145', '#263246', '#242f42', '#273146', '#273145', '#252f40', '#273246', '#273145', '#242f41', '#283247', '#273246', '#253043', '#263245', '#253146', '#252f42', '#273246', '#263144', '#242f41', '#242f42', '#243043', '#253145', '#273246', '#253044', '#253042', '#273246', '#263043', '#272f43', '#273246', '#232f43', '#263145', '#273246', '#273145', '#263045', '#253146', '#253144', '#263144', '#263145', '#252e44', '#253144', '#253244', '#243043', '#273146', '#273246', '#263145', '#253244', '#273246', '#263143', '#273244', '#273244', '#242f42', '#273246', '#2b3246', '#212d41', '#06263c', '#483a49', '#a7565a', '#bf5b5c', '#b8565d', '#ec6868', '#ec6262', '#df6566', '#e45e5d', '#e35e61', '#d96c6c', '#e75c5c', '#e45f61', '#e36262', '#e75b5b', '#e55f5f', '#e56061', '#e8595a', '#e35e5e', '#d96c6e', '#e66060', '#fb4b40', '#aa6e8e', '#698ace', '#5189e9', '#5482e2', '#5b7bd7', '#5080e6', '#5180e4', '#547ede', '#4e82e7', '#4687f5', '#5c7ad4', '#5288f3', '#4886ed', '#3f7cdb', '#3e83ef', '#3d7ee0', '#3d7ede', '#3d83ee', '#3d80e4', '#3c7fe4', '#3e85f0', '#3c80e3', '#3b7ee1', '#3e87f3', '#3d7ee0', '#3d7de0', '#3d86f4', '#3c7fe1', '#3c7ad9', '#3d80e7', '#3d80e4', '#3d80e6', '#3f89f7', '#3d7dde', '#357beb', '#418af6', '#5091ea', '#4683d4', '#3670c5', '#2e66bf', '#2e66be', '#2e66bf', '#2f67bf', '#2f67c2', '#2d65bd', '#2b63bd', '#4185e6', '#4e8cd7', '#37567b', '#28364d', '#242f42', '#273245', '#273245', '#263044', '#273245', '#273246', '#242e41', '#273246', '#263144', '#263144', '#273247', '#263145', '#273145', '#273246', '#273145', '#232f43', '#242e41', '#242d40', '#262e42', '#273247', '#253144', '#263144', '#273347', '#253145', '#252f43', '#242f41', '#253043', '#253144', '#263146', '#253044', '#273145', '#273245', '#253143', '#273246', '#2b374b', '#2e3b4e', '#273445', '#263145', '#263044', '#263144', '#263246', '#243041', '#273245', '#273245', '#253043', '#273245', '#263345', '#263145', '#273246', '#273246']],
  [8.04, ['#263145', '#242e42', '#1f2d3d', '#253041', '#253044', '#232c42', '#273145', '#253043', '#253044', '#253145', '#253145', '#252f42', '#263044', '#273043', '#222d3d', '#253044', '#253044', '#253043', '#253043', '#222f40', '#253043', '#253244', '#253144', '#242f41', '#273246', '#263144', '#232f41', '#212e3f', '#212e3e', '#263044', '#273145', '#253044', '#253044', '#253144', '#263043', '#262e41', '#283448', '#232c3f', '#242e41', '#253244', '#232c41', '#253044', '#253144', '#252f42', '#253244', '#263145', '#252f42', '#263144', '#263145', '#232e42', '#243145', '#243145', '#232d40', '#273245', '#273245', '#253143', '#273245', '#273244', '#212b40', '#283246', '#273044', '#1d2c3e', '#242f42', '#493b4a', '#674350', '#5b4653', '#88555e', '#bc5e61', '#ea5e5e', '#eb5656', '#eb5253', '#ec5052', '#e75759', '#ea5353', '#ea5454', '#e55a5b', '#ea5354', '#e85857', '#ea5557', '#eb5253', '#eb5456', '#e55b5e', '#f0474d', '#e9454d', '#9a7a9f', '#6394d4', '#4e8dec', '#4887f3', '#4c84ec', '#4787f4', '#4c84ec', '#4c84ed', '#4687f6', '#4c84eb', '#6971be', '#5283e6', '#478bf9', '#4185f1', '#3f87f6', '#3e84ef', '#3e84f1', '#3e85f3', '#3d84ed', '#3d84ef', '#3d84f3', '#3d84ef', '#3e86f1', '#3e88f7', '#3e85f0', '#3e87f4', '#3f89fb', '#3c77d2', '#3c7dde', '#3d83ef', '#3e84ed', '#3e86f1', '#3e84ef', '#3e85f0', '#3c86f2', '#488ef1', '#5c9de9', '#4b87d6', '#336bc3', '#2f67bf', '#2e66be', '#2e66be', '#2f67be', '#2f68bf', '#2d63bc', '#2c64c1', '#4083e5', '#4e8bd4', '#365374', '#222a3a', '#222e40', '#273244', '#273144', '#273144', '#273246', '#273145', '#233041', '#253144', '#253043', '#222d3f', '#263145', '#232e42', '#273243', '#273246', '#273144', '#263043', '#232e3f', '#252f42', '#242f44', '#273246', '#253044', '#222d3f', '#263145', '#222e42', '#263044', '#273144', '#263144', '#253042', '#283346', '#263144', '#263144', '#263145', '#212b3f', '#252f43', '#303d51', '#283446', '#263246', '#263045', '#263144', '#263145', '#273246', '#263141', '#263146', '#263145', '#222d41', '#263145', '#263145', '#263141', '#273246', '#273246']],
  [8.06, ['#263145', '#253044', '#263245', '#273346', '#273347', '#273145', '#2a3347', '#263347', '#263145', '#263347', '#273246', '#263345', '#283347', '#283347', '#273246', '#273347', '#273348', '#253244', '#212f41', '#263144', '#283345', '#273347', '#273246', '#273347', '#293349', '#273347', '#253043', '#232d40', '#253043', '#273246', '#283347', '#263245', '#273347', '#273347', '#263246', '#273347', '#283347', '#273346', '#273347', '#283448', '#263145', '#283347', '#283347', '#263344', '#273347', '#273347', '#273246', '#283347', '#283347', '#273346', '#283347', '#273347', '#273245', '#283447', '#283347', '#273347', '#283347', '#273247', '#283347', '#283347', '#2b3547', '#233044', '#0e293d', '#393645', '#0e2d43', '#0b3148', '#6d4b58', '#cd5a5c', '#e85657', '#f44849', '#f34649', '#f2484a', '#f1484a', '#f24648', '#f54446', '#f2484a', '#f34749', '#f24a4c', '#f24a4c', '#f34849', '#f14b4c', '#f14b4e', '#fb3f40', '#fc3b39', '#b16983', '#5f91d3', '#4c8ded', '#4a86f0', '#4a85ef', '#4a85ef', '#4a85f0', '#4b85f0', '#4786f3', '#557ede', '#587ad8', '#4987f2', '#4688f4', '#3f86f1', '#3d85f0', '#3d85f1', '#3e85f1', '#3d85f1', '#3e85f1', '#3d85f1', '#3d85f1', '#3e85f1', '#3d85f1', '#3d85f1', '#3e85f1', '#3e87f4', '#3d82ea', '#3c76d3', '#3d80e7', '#3e86f3', '#3d85f2', '#3e85f1', '#3d85f1', '#3f85f0', '#3b82f3', '#3f86f0', '#5799e7', '#4f8cd6', '#326bc3', '#2e66bf', '#2e66bf', '#2f67c0', '#2f67c0', '#2e67c1', '#2e65bd', '#2e68c5', '#3c7cda', '#487dc3', '#304460', '#1e2431', '#253042', '#283348', '#283347', '#273246', '#283347', '#283347', '#283347', '#283347', '#283347', '#283347', '#2a3448', '#283347', '#283347', '#283347', '#283347', '#273246', '#253043', '#283448', '#283347', '#283347', '#273245', '#273346', '#293448', '#273247', '#2a3548', '#283346', '#252f41', '#283346', '#283347', '#283245', '#283347', '#273448', '#283246', '#2e394d', '#2b374a', '#293448', '#283448', '#273448', '#273246', '#293447', '#283346', '#283347', '#273448', '#283448', '#283347', '#293448', '#283347', '#283347', '#283448', '#283347']],
  [8.08, ['#263245', '#263346', '#283348', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273347', '#273247', '#293349', '#283347', '#283448', '#283448', '#283448', '#283448', '#283347', '#283347', '#273246', '#273346', '#283548', '#2a3448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#2a3347', '#2d354a', '#233144', '#243145', '#223347', '#23364a', '#754d59', '#c6565b', '#f15153', '#f24a4c', '#f44748', '#f44748', '#f44849', '#f44748', '#f44748', '#f44748', '#f44648', '#f44648', '#f44749', '#f44748', '#f3484a', '#f4494a', '#f84645', '#ed4b4a', '#ac6e87', '#5793da', '#4b8bec', '#4a84ef', '#4a85ef', '#4a85ef', '#4a85ef', '#4986f0', '#4786f2', '#537ddf', '#5e7cd4', '#5285e9', '#4486f3', '#3e85f1', '#3d85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85ef', '#3e87f7', '#3d86f3', '#3c7ee2', '#3d7fe4', '#3d83ec', '#3e85f2', '#3e85f1', '#3e85f1', '#3d85f2', '#3c84f2', '#4287ef', '#5594e6', '#3f7cd0', '#2a61bb', '#2e66c0', '#2e66c0', '#2f67c0', '#2f67c0', '#2e67c0', '#2e66bd', '#2f67c2', '#3a76ce', '#4b87d2', '#3a597f', '#283348', '#273247', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#283346', '#29364d', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293447', '#273145', '#273246', '#293448', '#293448', '#293448', '#293448', '#293448', '#2a3449', '#2a364a', '#2b374a', '#2b3549', '#293549', '#293549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#29344b', '#293448', '#293448', '#293448', '#293449', '#293549']],
  [8.10, ['#263245', '#263145', '#283245', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#273346', '#253140', '#253144', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#2a354a', '#243144', '#273145', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#2a3448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#273448', '#273448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293447', '#273044', '#2a3145', '#0b2e44', '#0d2f45', '#6a4d59', '#c35f62', '#ea5252', '#f34949', '#f44849', '#f44849', '#f44849', '#f44849', '#f44749', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f34749', '#f44749', '#f74646', '#ed484a', '#a86d8b', '#5d94d7', '#528be7', '#4a86ee', '#4a85ef', '#4a85ef', '#4a85ef', '#4886f1', '#4c81e9', '#577ede', '#5f80d9', '#5484e8', '#3b85f3', '#3e85f0', '#3e85ef', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f3', '#3d81e9', '#3b74cd', '#3b76cf', '#3e86f0', '#3e85f2', '#3e85f1', '#3e85f1', '#3d85f2', '#3c83f2', '#4387ec', '#589bea', '#518edb', '#366fc6', '#2e65c0', '#2f67bf', '#2f67c0', '#2f67c0', '#2f67c0', '#2d64bc', '#2e65bc', '#3d7bd7', '#477ec7', '#365075', '#242b3c', '#273143', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#29364a', '#283347', '#273145', '#283246', '#293448', '#293448', '#293448', '#293448', '#293548', '#293549', '#242f43', '#273347', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#29354a', '#29354a', '#293549', '#293346', '#293449', '#293649', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549']],
  [8.12, ['#263145', '#263144', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283449', '#283347', '#213040', '#253145', '#293448', '#293448', '#293448', '#273448', '#283448', '#283448', '#273347', '#253042', '#273246', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#2a3448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#273448', '#273448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#273146', '#263145', '#2c3144', '#233245', '#002d45', '#514859', '#ce5b5f', '#f05051', '#f24a4a', '#f44849', '#f44849', '#f44849', '#f44849', '#f44749', '#f44849', '#f44849', '#f44849', '#f44849', '#f34749', '#f34749', '#f3494b', '#fc4342', '#f54542', '#b46b86', '#688ece', '#4c8deb', '#4a86ef', '#4a85ef', '#4b85ef', '#4b85ef', '#4885f1', '#4e84ed', '#5c82e3', '#5580dd', '#3b81eb', '#3e86f4', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f2', '#3e86f3', '#3f85f3', '#3b7ad9', '#3c7fe5', '#3e86f6', '#3e85f2', '#3e85f1', '#3e85f1', '#3d84f2', '#3e84f2', '#448df2', '#4f91e6', '#4785d5', '#3068c0', '#2d64be', '#2f67be', '#2f67c0', '#2f67c0', '#2e67c1', '#2d65bd', '#2e67c5', '#3d7bd6', '#4980c6', '#385881', '#242e44', '#273143', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283346', '#233044', '#273145', '#283347', '#293448', '#293448', '#293448', '#293447', '#293448', '#273145', '#222c41', '#273144', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#293549', '#293549', '#29354a', '#293549', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293448', '#293448']],
  [8.14, ['#273246', '#253145', '#273347', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283347', '#253144', '#273347', '#283448', '#293448', '#293448', '#293448', '#283448', '#283548', '#273246', '#253144', '#263246', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#2a3448', '#283448', '#273448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283448', '#283448', '#273347', '#273346', '#2b3345', '#253245', '#21334a', '#8b5a63', '#dd6868', '#e85354', '#f3494b', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f34849', '#f3484a', '#f4494a', '#ff403c', '#f04546', '#a56f92', '#5c91d7', '#4d8feb', '#4b86ee', '#4a85ef', '#4b85ef', '#4b85ed', '#4b86f0', '#4988f7', '#4982e6', '#3875d3', '#3b80e6', '#3e84ef', '#3e85f1', '#3d85f1', '#3d85f1', '#3e85f1', '#3e85f1', '#3d85f1', '#3d85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3d85f1', '#3e85f2', '#3e87f4', '#3d86f1', '#3b76d2', '#3b79d6', '#3e83ee', '#3e85f2', '#3e85f1', '#3d85f1', '#3d84f2', '#3d84f3', '#4588ee', '#5193e4', '#4c88d6', '#3069c3', '#2b62bd', '#2f67bf', '#2f67c0', '#2f67c1', '#2f67c0', '#2d64be', '#3168c2', '#3f7fd9', '#437bc3', '#395983', '#28354b', '#283345', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293347', '#273346', '#273345', '#283448', '#293448', '#293448', '#283447', '#293448', '#293448', '#283348', '#273245', '#283344', '#293448', '#293549', '#293448', '#293448', '#293448', '#293449', '#293549', '#2a364a', '#2a364a', '#293549', '#293448', '#293448', '#293448', '#293549', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#29344a', '#293549', '#293448']],
  [8.16, ['#263145', '#263245', '#273346', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#273345', '#252f42', '#263042', '#273448', '#273448', '#293448', '#293448', '#2a3448', '#283347', '#263145', '#253044', '#263144', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#273448', '#283448', '#283448', '#293448', '#2a3448', '#273448', '#283448', '#283448', '#293448', '#293448', '#283448', '#273448', '#283448', '#273448', '#283448', '#293448', '#293448', '#273448', '#273448', '#283448', '#293448', '#293448', '#283448', '#273347', '#263144', '#2a3144', '#263246', '#002842', '#4a4352', '#c95e61', '#f35152', '#f4494a', '#f44748', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f34849', '#f4484b', '#f24a4d', '#fd3e3e', '#ea494d', '#a86f8f', '#6d8aca', '#528de8', '#4a86ee', '#4a85ef', '#4a85ee', '#4b85ed', '#4d87f3', '#4a88f2', '#3872cc', '#3c7bda', '#3c82ea', '#3d85f0', '#3d85f1', '#3d85ef', '#3d85f0', '#3d85f0', '#3d85f1', '#3d85f1', '#3d85f1', '#3e85f1', '#3e85f0', '#3d85f1', '#3d85f1', '#3e85f2', '#3e86f3', '#3d81e7', '#3b78d6', '#3978d4', '#3e83ef', '#3d85f2', '#3e85f0', '#3d85f1', '#3d84f2', '#3e85f1', '#468def', '#4e8fe5', '#4b8ad7', '#3771c8', '#2f67be', '#2f67bd', '#2f67c0', '#2f67c0', '#2f68c0', '#2c62bc', '#2a63c0', '#3a78d1', '#457bc2', '#395984', '#263046', '#252a3c', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#253145', '#253145', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#253044', '#263044', '#293448', '#293448', '#293448', '#293549', '#293448', '#283549', '#2a374a', '#2a354a', '#2a364a', '#293549', '#293348', '#293448', '#293448', '#293448', '#293549', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449']],
  [8.18, ['#263245', '#273246', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#283447', '#273246', '#273044', '#263145', '#283448', '#283448', '#283448', '#283448', '#2a3448', '#283347', '#273246', '#242f42', '#263346', '#283449', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#273448', '#293448', '#293448', '#293448', '#273246', '#273044', '#273347', '#173045', '#133147', '#55495a', '#ca6468', '#f85253', '#f64346', '#f44749', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f34849', '#f2484a', '#f4454a', '#ff3d3a', '#ff3d38', '#b36787', '#6a8bcf', '#4c90eb', '#4b87f0', '#4a84ef', '#4c84ee', '#4c86ef', '#4c8af6', '#3f8afc', '#3d82ed', '#3c7ada', '#3c80e8', '#3e85f0', '#3e85ef', '#3e85ef', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f2', '#3e86f3', '#3d86f2', '#3d7ce0', '#3c7ad9', '#3e84ef', '#3e85f2', '#3e85f1', '#3e85f1', '#3c83f2', '#3c84f4', '#438cf2', '#5298eb', '#4a88d6', '#366fc6', '#2e63bd', '#2e67c0', '#2e67c0', '#2f67c0', '#2e66c0', '#2c63bc', '#2e6ac8', '#438cf1', '#4982cd', '#3a5a85', '#29374e', '#283244', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283548', '#233041', '#283346', '#293448', '#283448', '#283448', '#293448', '#293448', '#293548', '#283347', '#263044', '#263347', '#293448', '#293448', '#293448', '#293448', '#293448', '#293649', '#2a354a', '#2a364a', '#2a364a', '#293549', '#293448', '#29364a', '#293448', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449']],
  [8.20, ['#273246', '#263245', '#283347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273347', '#263145', '#273246', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#273346', '#263145', '#273346', '#283447', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#293448', '#283448', '#293448', '#273347', '#273246', '#273246', '#2e3549', '#4c3e4e', '#8d4d57', '#d2585b', '#ed5152', '#f3494a', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f14a4c', '#d95965', '#a1749c', '#6c87cd', '#518ae7', '#4b87ee', '#4a86ef', '#4a86f0', '#4787f2', '#4185f1', '#3f84f0', '#3d7ee3', '#3c7cdf', '#3d82eb', '#3e85f1', '#3e85f0', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3d82eb', '#3c7ee1', '#3c7ee3', '#3e83ed', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#4087f0', '#478ceb', '#4b8be0', '#437fd2', '#3770c6', '#3069c1', '#2f67c0', '#2f67c0', '#2f67c0', '#2f67c0', '#2f67c0', '#336bc2', '#3c74c3', '#3e6ca8', '#334e74', '#2a3850', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#273246', '#283347', '#293448', '#293448', '#293449', '#293448', '#293448', '#293448', '#283347', '#273246', '#273346', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#2a364a', '#2a364a', '#29364a', '#293549', '#293448', '#293448', '#293549', '#293448', '#293448', '#293448', '#293549', '#293449', '#293448', '#293448', '#293448', '#293448', '#293448']],
  [8.22, ['#263144', '#263244', '#283447', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#273346', '#263145', '#273246', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#273245', '#263144', '#273346', '#283447', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#273347', '#263145', '#273246', '#2d3548', '#4e3e4e', '#8b4c56', '#cb5458', '#eb4f50', '#f4494a', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f3494a', '#de555f', '#a37399', '#6a88d0', '#5389e6', '#4c87ee', '#4a86f0', '#4787f2', '#4185f1', '#3e85f1', '#3e84ee', '#3c7ee3', '#3c7ee3', '#3e84ef', '#3e85f1', '#3e85f0', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f0', '#3d81e8', '#3c7ee2', '#3d80e6', '#3e83ee', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3f86f0', '#468aeb', '#4c8ce1', '#427fd3', '#3670c6', '#3068c0', '#2f67bf', '#2f67bf', '#2f67c0', '#2f67c0', '#2f67c0', '#326ac2', '#3b72c1', '#3d69a5', '#314b70', '#2a3952', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#263145', '#273245', '#293447', '#293448', '#293448', '#293549', '#293448', '#283448', '#273347', '#263246', '#273246', '#283348', '#293448', '#293448', '#293448', '#293448', '#293549', '#2a364a', '#29364a', '#293549', '#2a3549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293448', '#293448']],
  [8.24, ['#273245', '#273246', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#273346', '#273246', '#273246', '#283447', '#283448', '#283448', '#283448', '#283448', '#283448', '#273347', '#263245', '#273246', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283347', '#263145', '#283346', '#2e3549', '#4d3d4e', '#8f4c56', '#cb5558', '#ea5152', '#f24a4b', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f44849', '#f14a4d', '#dd5761', '#a2759b', '#6a88d0', '#5389e6', '#4c87ee', '#4887f1', '#4186f1', '#3e85f1', '#3e85f1', '#3e83ed', '#3d7fe4', '#3d7ee3', '#3d82eb', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3d82eb', '#3d7fe5', '#3d7ee3', '#3e83ec', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3f85f1', '#468aec', '#4b8be1', '#427ed2', '#366fc6', '#3068c0', '#2f67bf', '#2f67c0', '#2f67c0', '#2f67c0', '#2f67c0', '#336cc3', '#3e76c6', '#4272b0', '#345076', '#2a3951', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#273245', '#273246', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#273347', '#263145', '#283347', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#2a364a', '#2a364a', '#2a3549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293449', '#293448', '#293448', '#293448', '#293449', '#293449', '#293448', '#293448', '#293448']],
  [8.26, ['#263145', '#263145', '#273347', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#283448', '#283448', '#283448', '#283448', '#273347', '#263245', '#263246', '#283448', '#283448', '#283448', '#283448', '#283448', '#283448', '#273347', '#263144', '#273246', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283448', '#283448', '#283448', '#283448', '#293448', '#293448', '#293448', '#283347', '#263144', '#273246', '#2d3448', '#4f3e4e', '#8c4d56', '#c75458', '#e85052', '#f24b4c', '#f3494a', '#f44849', '#f44849', '#f4494a', '#f44849', '#f3494a', '#f3494a', '#f3494a', '#f3494a', '#f3494a', '#f3494a', '#f3494a', '#ef4c4e', '#db5864', '#9e769e', '#688ad1', '#538be6', '#4988f0', '#4286f1', '#3e85f1', '#3e85f1', '#3e85f0', '#3e82ec', '#3c7ee3', '#3c7ada', '#3d81ea', '#3e85f0', '#3e85f0', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f0', '#3d82ea', '#3c7cde', '#3d7ee3', '#3e84ee', '#3e85f1', '#3e85f1', '#3e85f1', '#3e85f1', '#4086f0', '#488ceb', '#4e8ee1', '#4480d3', '#366fc6', '#3068c0', '#2f67c0', '#2f67c0', '#2f67c0', '#2f67c0', '#3068c1', '#336bc2', '#3d74c4', '#416fab', '#344e72', '#29384f', '#283448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#273245', '#273246', '#283347', '#293448', '#293448', '#293448', '#293448', '#293448', '#283347', '#273246', '#273246', '#283347', '#293448', '#293448', '#293448', '#293449', '#2a3549', '#2a3549', '#2a3549', '#293549', '#293448', '#293448', '#293448', '#293448', '#293448', '#293448', '#293549', '#293448', '#293448', '#293448', '#293449', '#293449', '#293449', '#293448']],
]
  for (const [sv, cs] of lowBandRows) {
    const a = Math.max(0, Math.min(1, (8.28 - sv) / 0.1))
    if (a <= 0) continue
    const st: [number, string][] = [[5.80, rxA(cs[0], 0)]]
    lowBandCols.forEach((u, i) => st.push([u, rxA(cs[i], a)]))
    st.push([9.50, rxA(cs[cs.length - 1], 0)])
    R(5.80, sv - 0.03, 3.70, 0.02, HG(5.80, 9.50, st))
  }
  // <<< LOWBAND-OVERLAY
}

const paintTray = (ctx: CanvasRenderingContext2D) => {
  const R = (x: number, y: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  const P = (pts: [number, number][], c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const inX0 = 2.87
  const inX1 = 9.08
  const inY0 = 10.16
  const inY1 = 11.84

  /* ---- Tray front wall band (V 9.38–9.93) ---- */
  // Left plateau field and right clean-blue field outside the front wall.
  R(2.55, 9.38, 0.39, 0.34, '#448bea')
  R(2.55, 9.72, 0.39, 0.065, '#458bd9')
  R(2.94, 9.72, 0.21, 0.04, '#4b8cdd')
  R(9.44, 9.76, 0.62, 0.17, '#448cea')
  R(9.44, 9.93, 0.62, 0.18, '#468bda')

  // Top faces above the front wall (V 9.38–9.49).
  R(2.94, 9.38, 0.21, 0.34, '#3872c0')
  R(3.16, 9.38, 0.79, 0.105, '#5d7b24')
  R(3.16, 9.38, 0.79, 0.025, '#668826')
  R(3.16, 9.485, 0.79, 0.022, '#618840')
  P([[3.955, 9.38], [4.085, 9.38], [4.085, 9.49], [3.955, 9.49]], '#ec5450')
  P([[3.985, 9.38], [4.085, 9.38], [4.085, 9.45], [3.985, 9.45]], '#f0504b')
  R(4.085, 9.38, 0.165, 0.105, '#c2c3cb')
  R(4.25, 9.38, 0.052, 0.105, '#aab0bd')
  R(4.302, 9.38, 0.128, 0.105, '#c4c6ce')
  R(4.43, 9.38, 0.062, 9.49 - 9.38, '#a8abb6')

  // Red block top/front face U 4.51–7.48 with tile seams.
  R(4.49, 9.38, 0.03, 0.40, '#dc5e60')
  R(4.52, 9.38, 2.95, 0.40, '#f64c47')
  for (let u = 4.70; u < 7.42; u += 0.36) {
    R(u, 9.42, 0.024, 0.27, 'rgba(150,48,42,0.32)')
  }
  R(4.52, 9.69, 2.95, 0.022, 'rgba(150,48,42,0.26)')
  R(7.47, 9.38, 0.025, 0.40, '#ce6c7e')
  R(7.495, 9.38, 0.025, 0.40, '#a878a2')

  // Right top faces.
  R(7.52, 9.38, 0.71, 0.34, '#438bec')
  R(7.52, 9.72, 0.71, 0.07, '#478be4')
  R(8.23, 9.38, 0.21, 0.34, '#3872c0')
  R(8.44, 9.38, 0.045, 0.105, '#53828a')
  R(8.485, 9.38, 1.575, 0.105, '#5f7d25')
  R(8.485, 9.38, 1.575, 0.025, '#658726')
  R(8.485, 9.485, 1.575, 0.022, '#618840')

  // Left front wall U 3.15–4.36 with diagonal ticks (V 9.52–9.72).
  R(3.15, 9.505, 1.21, 0.035, '#4d86bc')
  R(3.15, 9.54, 1.21, 0.18, '#3874ca')
  R(3.15, 9.54, 0.06, 0.18, '#3e7ac9')
  ctx.save()
  ctx.strokeStyle = 'rgba(92,160,238,0.62)'
  ctx.lineWidth = 0.04
  ctx.lineCap = 'round'
  ctx.beginPath()
  for (let x = 3.33; x < 4.30; x += 0.168) {
    ctx.moveTo(x + 0.07, 9.555)
    ctx.lineTo(x, 9.7)
  }
  ctx.stroke()
  ctx.restore()
  R(4.26, 9.72, 0.09, 0.045, '#3a71c8')

  // Grey pill on the front wall U 4.385–4.495 (V 9.38–9.82).
  ctx.fillStyle = '#abadb8'
  roundRectPath(ctx, 4.385, 9.385, 0.105, 0.435, 0.028)
  ctx.fill()
  ctx.fillStyle = '#c7c9d0'
  roundRectPath(ctx, 4.388, 9.385, 0.098, 0.115, 0.024)
  ctx.fill()
  R(4.452, 9.385, 0.038, 0.115, '#b0b1bc')
  R(4.385, 9.505, 0.04, 0.265, '#8ea8cc')
  R(4.428, 9.505, 0.062, 0.265, '#b8b9c2')
  R(4.488, 9.50, 0.014, 0.275, '#c48c92')
  P([[4.402, 9.77], [4.486, 9.77], [4.476, 9.80], [4.446, 9.822], [4.42, 9.815]], '#b5b7bf')
  R(4.445, 9.805, 0.04, 0.024, '#d96a66')

  // Right front wall U 8.44–10.06 (V 9.52–9.72) with diagonal ticks.
  R(8.44, 9.505, 1.62, 0.035, '#4d86bc')
  R(8.44, 9.54, 1.62, 0.18, '#3874ca')
  ctx.save()
  ctx.strokeStyle = 'rgba(92,160,238,0.62)'
  ctx.lineWidth = 0.04
  ctx.lineCap = 'round'
  ctx.beginPath()
  for (let x = 8.62; x < 10.02; x += 0.168) {
    ctx.moveTo(x + 0.07, 9.555)
    ctx.lineTo(x, 9.7)
  }
  ctx.stroke()
  ctx.restore()
  // Lip row under the front walls (V 9.72–9.79).
  R(2.94, 9.765, 0.83, 0.03, '#4d8ee1')
  R(3.77, 9.72, 0.45, 0.075, '#4f90e2')
  R(8.44, 9.72, 0.22, 0.075, '#4a8add')
  R(8.66, 9.72, 1.40, 0.075, '#4e8fe2')

  // Pixel-checker rows above the rim (V 9.79–9.93).
  const stripes = (x0: number, x1: number, y0: number, y1: number, pitch: number, w: number, c: string) => {
    ctx.fillStyle = c
    for (let x = x0; x + w <= x1 + 1e-6; x += pitch) ctx.fillRect(x, y0, w, y1 - y0)
  }
  // Row A (9.79–9.837)
  R(2.55, 9.79, 0.44, 0.047, '#4a8ce1')
  stripes(2.995, 4.39, 9.79, 9.837, 0.158, 0.075, 'rgba(150,185,200,0.55)')
  R(4.385, 9.79, 3.115, 0.047, '#f45647')
  R(4.39, 9.79, 0.05, 0.047, '#e8704f')
  stripes(4.44, 7.50, 9.79, 9.837, 0.158, 0.07, '#f79048')
  R(7.50, 9.79, 1.95, 0.047, '#4d8fe3')
  stripes(7.51, 9.44, 9.79, 9.837, 0.158, 0.08, '#7399c6')
  R(9.45, 9.79, 0.61, 0.047, '#448cea')
  // Row B (9.837–9.882)
  R(2.55, 9.837, 0.44, 0.045, '#4a8ce1')
  R(2.99, 9.837, 1.40, 0.045, '#5b92d6')
  stripes(2.995, 4.39, 9.837, 9.882, 0.162, 0.064, '#a6b795')
  R(4.39, 9.837, 3.11, 0.045, '#f06047')
  R(4.39, 9.837, 0.05, 0.045, '#dd7655')
  stripes(4.42, 7.50, 9.837, 9.882, 0.158, 0.06, '#f4954a')
  R(7.50, 9.837, 1.95, 0.045, '#5f93d2')
  stripes(7.51, 9.46, 9.837, 9.882, 0.16, 0.064, '#9daf99')
  R(9.46, 9.837, 0.60, 0.045, '#448cea')
  // Row C (9.882–9.93): gold checker
  R(2.55, 9.882, 0.44, 0.048, '#458bde')
  R(2.99, 9.882, 1.40, 0.048, '#6b97bd')
  stripes(3.00, 4.39, 9.882, 9.93, 0.185, 0.085, '#c9b25c')
  R(4.39, 9.882, 3.11, 0.048, '#c5883f')
  R(4.39, 9.882, 0.10, 0.048, '#e08f40')
  stripes(4.50, 7.14, 9.882, 9.93, 0.172, 0.092, '#e9a236')
  R(7.14, 9.882, 0.09, 0.048, '#e97342')
  R(7.23, 9.882, 0.085, 0.048, '#f29530')
  R(7.315, 9.882, 0.085, 0.048, '#f0703c')
  R(7.40, 9.882, 0.085, 0.048, '#f29431')
  R(7.50, 9.882, 1.94, 0.048, '#6e94b8')
  stripes(7.60, 9.44, 9.882, 9.93, 0.184, 0.07, '#c3ad60')
  R(9.44, 9.882, 0.62, 0.048, '#468cdf')

  /* ---- Band above the rim (V 9.93–10.11): muted rails, olive strip ---- */
  ctx.fillStyle = '#6195ce'
  ctx.fillRect(2.98, 9.93, 4.37 - 2.98, 0.18)
  ctx.fillRect(7.5, 9.93, 9.46 - 7.5, 0.18)
  ctx.strokeStyle = 'rgba(134,172,226,0.35)'
  ctx.lineWidth = 0.022
  for (let u = 3.4; u < 4.36; u += 0.42) {
    ctx.beginPath()
    ctx.moveTo(u, 9.93)
    ctx.lineTo(u, 10.11)
    ctx.stroke()
  }
  for (let u = 7.94; u < 9.1; u += 0.42) {
    ctx.beginPath()
    ctx.moveTo(u, 9.93)
    ctx.lineTo(u, 10.11)
    ctx.stroke()
  }
  ctx.fillStyle = 'rgba(121,145,179,0.6)'
  ctx.fillRect(8.03, 9.93, 0.06, 0.18)

  // Olive strip with light checker patches.
  ctx.fillStyle = '#8e9822'
  ctx.fillRect(4.56, 9.93, 7.14 - 4.56, 0.18)
  ctx.fillStyle = 'rgba(166,163,36,0.55)'
  for (let u = 4.68, i = 0; u < 7.1; u += 0.42, i += 1) {
    if (i % 2 === 0) ctx.fillRect(u, 9.93, 0.2, 0.17)
  }
  ctx.fillStyle = 'rgba(112,128,30,0.55)'
  for (let u = 4.68; u < 7.15; u += 0.42) ctx.fillRect(u, 9.93, 0.03, 0.18)
  ctx.fillStyle = 'rgba(61,84,23,0.45)'
  ctx.fillRect(4.56, 10.1, 7.14 - 4.56, 0.016)

  // colRlower top peeking above the rim.
  ctx.fillStyle = '#f76142'
  ctx.fillRect(7.14, 9.93, 0.35, 0.18)

  // Shoulder between the blue rail and the olive strip.
  const shoulder = ctx.createLinearGradient(4.37, 0, 4.56, 0)
  shoulder.addColorStop(0, '#c8583a')
  shoulder.addColorStop(0.55, '#d7703a')
  shoulder.addColorStop(1, '#b98a43')
  ctx.fillStyle = shoulder
  ctx.fillRect(4.37, 9.93, 0.19, 0.18)

  const polyG = (pts: [number, number][], fill: string | CanvasGradient) => {
    ctx.fillStyle = fill
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }
  const pod = (u: number, v: number, len: number, wid: number, rot: number, warm: boolean) => {
    ctx.save()
    ctx.translate(u, v)
    ctx.rotate(rot)
    ctx.scale(wid, len)
    const g = ctx.createRadialGradient(0, -0.05, 0.05, 0, 0, 1)
    if (warm) {
      g.addColorStop(0, 'rgba(243,197,62,0.76)')
      g.addColorStop(0.4, 'rgba(232,183,52,0.68)')
      g.addColorStop(0.72, 'rgba(222,168,46,0.42)')
      g.addColorStop(1, 'rgba(216,158,40,0)')
    } else {
      g.addColorStop(0, 'rgba(246,196,44,0.92)')
      g.addColorStop(0.42, 'rgba(234,180,40,0.86)')
      g.addColorStop(0.74, 'rgba(220,163,34,0.58)')
      g.addColorStop(1, 'rgba(210,152,30,0)')
    }
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(0, 0, 1, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  const goldBarV = (x0: number, x1: number, y0: number, y1: number) => {
    ctx.fillStyle = 'rgba(244,150,60,0.55)'
    ctx.fillRect(x0 - 0.012, y0, 0.012, y1 - y0)
    ctx.fillStyle = '#f8c641'
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
    const gg = ctx.createLinearGradient(x0, 0, x1, 0)
    gg.addColorStop(0, 'rgba(252,214,70,0.55)')
    gg.addColorStop(0.3, 'rgba(255,232,110,0.5)')
    gg.addColorStop(0.6, 'rgba(250,205,64,0.3)')
    gg.addColorStop(1, 'rgba(214,146,44,0.35)')
    ctx.fillStyle = gg
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
    ctx.fillStyle = '#e9aa3a'
    ctx.fillRect(x1, y0, 0.012, y1 - y0)
  }
  const waveRow = (v: number, uStart: number, uEnd: number, pitch: number) => {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.shadowColor = 'rgba(244,192,54,0.8)'
    ctx.shadowBlur = 2.6
    let idx = 0
    for (let cx = uStart; cx <= uEnd; cx += pitch, idx += 1) {
      ctx.strokeStyle = idx % 2 === 0 ? 'rgba(247,199,64,0.93)' : 'rgba(243,190,54,0.88)'
      ctx.lineWidth = 0.03
      ctx.beginPath()
      ctx.moveTo(cx - 0.056, v + 0.014)
      ctx.quadraticCurveTo(cx - 0.036, v - 0.022, cx - 0.006, v - 0.004)
      ctx.quadraticCurveTo(cx + 0.018, v + 0.014, cx + 0.058, v - 0.02)
      ctx.stroke()
    }
    ctx.restore()
  }

  /* ---- Outside the rim: left blue field, right blue column + olive field ---- */
  // Left blue field (U 2.55–2.846, V 9.93–12.18).
  const lf = ctx.createLinearGradient(0, 9.93, 0, 12.18)
  lf.addColorStop(0, '#468be0')
  lf.addColorStop(0.3, '#448ae2')
  lf.addColorStop(0.62, '#4a8be6')
  lf.addColorStop(0.84, '#478ae4')
  lf.addColorStop(1, '#4489e0')
  ctx.fillStyle = lf
  ctx.fillRect(2.55, 9.93, 0.3, 12.18 - 9.93)
  ctx.fillStyle = 'rgba(48,98,184,0.42)'
  ;[10.67, 10.845, 11.195, 11.372, 11.745].forEach((v) => ctx.fillRect(2.55, v, 0.3, 0.022))
  ctx.fillStyle = 'rgba(48,98,184,0.36)'
  ctx.fillRect(2.694, 9.93, 0.02, 12.18 - 9.93)

  // Right blue field (U 9.15–10.06, V 9.93–10.455): clean blue on the right, muted column beside rim.
  const cf = ctx.createLinearGradient(0, 9.93, 0, 10.455)
  cf.addColorStop(0, '#468bda')
  cf.addColorStop(0.45, '#468cdf')
  cf.addColorStop(1, '#488bd8')
  ctx.fillStyle = cf
  ctx.fillRect(9.15, 9.93, 10.06 - 9.15, 0.525)
  ctx.fillStyle = 'rgba(44,92,176,0.45)'
  ctx.fillRect(9.632, 9.93, 0.022, 0.525)
  ctx.fillRect(9.808, 9.93, 0.022, 0.525)
  ctx.fillStyle = 'rgba(46,94,178,0.35)'
  ctx.fillRect(9.15, 10.268, 10.06 - 9.15, 0.022)
  const rc = ctx.createLinearGradient(0, 9.93, 0, 10.455)
  rc.addColorStop(0, '#6295cf')
  rc.addColorStop(0.62, '#6194ca')
  rc.addColorStop(1, '#5f91c5')
  ctx.fillStyle = rc
  ctx.fillRect(9.15, 9.93, 9.46 - 9.15, 0.525)

  // Right olive field (U 9.1–10.06, V 10.455–12.18).
  ctx.fillStyle = '#678824'
  ctx.fillRect(9.1, 10.455, 10.06 - 9.1, 12.18 - 10.455)
  const lo = ctx.createLinearGradient(0, 10.455, 0, 11.9)
  lo.addColorStop(0, '#959e25')
  lo.addColorStop(0.5, '#929b25')
  lo.addColorStop(1, '#8c9624')
  ctx.fillStyle = lo
  ctx.fillRect(9.185, 10.455, 0.235, 11.9 - 10.455)
  const lt = ctx.createLinearGradient(9.42, 0, 9.48, 0)
  lt.addColorStop(0, '#869528')
  lt.addColorStop(0.45, '#7c9126')
  lt.addColorStop(1, '#678824')
  ctx.fillStyle = lt
  ctx.fillRect(9.42, 10.455, 0.06, 11.9 - 10.455)
  ctx.fillStyle = 'rgba(84,108,28,0.62)'
  ctx.fillRect(9.882, 10.455, 0.022, 12.18 - 10.455)
  ;[10.67, 10.845, 11.195, 11.372, 11.745].forEach((v) => {
    ctx.fillRect(9.1, v, 10.06 - 9.1, 0.022)
  })
  ctx.fillStyle = 'rgba(128,146,52,0.35)'
  ;[10.67, 10.845, 11.195, 11.372, 11.745].forEach((v) => {
    ctx.fillRect(9.18, v + 0.022, 10.06 - 9.18, 0.012)
  })

  // Below the bottom rim: clean olive patches in the gaps between structures (interior repaints above).
  ctx.fillStyle = '#678824'
  ctx.fillRect(3.13, 11.85, 3.9 - 3.13, 0.33)
  ctx.fillRect(4.56, 11.85, 4.87 - 4.56, 0.33)
  ctx.fillRect(5.8, 11.85, 7.09 - 5.8, 0.33)
  ctx.fillRect(8.44, 11.85, 9.56 - 8.44, 0.33)

  /* ---- Interior (clipped to the rounded rim) ---- */
  ctx.save()
  roundRectPath(ctx, 2.846, 10.130, 9.174 - 2.846, 11.855 - 10.130, 0.115)
  ctx.clip()

  // Orange floor with vertical gradient and tile seams.
  const fg = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  fg.addColorStop(0, '#e2860d')
  fg.addColorStop(0.05, '#e2860d')
  fg.addColorStop(0.11, '#e1840c')
  fg.addColorStop(0.86, '#e1840c')
  fg.addColorStop(0.93, '#e0850e')
  fg.addColorStop(0.965, '#de7e0a')
  fg.addColorStop(1, '#dc7908')
  ctx.fillStyle = fg
  ctx.fillRect(2.84, 10.12, 9.18 - 2.84, 11.88 - 10.12)

  // Horizontal tile seams across the three floor areas.
  const floorSpans: [number, number][] = [
    [3.158, 3.93],
    [4.66, 7.095],
    [8.452, 9.18],
  ]
  const hRows: [number, boolean][] = [
    [10.67, true],
    [10.845, true],
    [11.02, false],
    [11.195, true],
    [11.372, true],
    [11.545, false],
    [11.745, true],
  ]
  hRows.forEach(([v, strong]) => {
    floorSpans.forEach(([a, b]) => {
      ctx.fillStyle = `rgba(160,86,8,${strong ? 0.46 : 0.24})`
      ctx.fillRect(a, v, b - a, 0.02)
      if (strong) {
        ctx.fillStyle = 'rgba(246,168,64,0.26)'
        ctx.fillRect(a, v + 0.02, b - a, 0.012)
      }
    })
  })
  // Vertical tile seams: center floor, left floor, right floor.
  const vCenter: [number, boolean][] = [
    [4.76, true],
    [4.936, true],
    [5.112, false],
    [5.288, false],
    [5.464, false],
    [5.64, true],
    [5.816, true],
    [5.992, false],
    [6.168, true],
    [6.344, true],
    [6.52, false],
    [6.696, false],
    [6.872, false],
  ]
  vCenter.forEach(([u, strong]) => {
    ctx.fillStyle = `rgba(160,86,8,${strong ? 0.42 : 0.22})`
    ctx.fillRect(u, 10.44, 0.02, 11.88 - 10.44)
  })
  ;([
    [3.355, false],
    [3.53, true],
    [3.705, true],
    [3.88, true],
  ] as [number, boolean][]).forEach(([u, strong]) => {
    ctx.fillStyle = `rgba(160,86,8,${strong ? 0.42 : 0.22})`
    ctx.fillRect(u, 10.44, 0.02, 11.88 - 10.44)
  })
  ;([
    [8.65, false],
    [8.825, true],
    [8.995, true],
  ] as [number, boolean][]).forEach(([u, strong]) => {
    ctx.fillStyle = `rgba(160,86,8,${strong ? 0.42 : 0.22})`
    ctx.fillRect(u, 10.44, 0.02, 11.88 - 10.44)
  })

  // Bright blue inner strip along the left rim (U 2.84–2.996, full height).
  const lbs = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  lbs.addColorStop(0, '#5996db')
  lbs.addColorStop(0.12, '#588ad8')
  lbs.addColorStop(0.4, '#5492e2')
  lbs.addColorStop(0.45, '#5290e3')
  lbs.addColorStop(0.66, '#518fe4')
  lbs.addColorStop(0.82, '#4f8ee8')
  lbs.addColorStop(0.9, '#56a0f0')
  lbs.addColorStop(1, '#58a2f2')
  ctx.fillStyle = lbs
  ctx.fillRect(2.84, 10.14, 2.996 - 2.84, 1.75)
  ctx.fillStyle = '#4b80cc'
  ctx.fillRect(2.985, 10.44, 0.013, 1.42)
  ctx.fillStyle = 'rgba(78,122,188,0.55)'
  ctx.fillRect(2.998, 10.44, 0.012, 1.42)

  // Blue-grey strip (U 2.996–3.158) below the top rail band.
  const bgs = ctx.createLinearGradient(0, 10.44, 0, 11.88)
  bgs.addColorStop(0, '#5678a8')
  bgs.addColorStop(0.18, '#5679aa')
  bgs.addColorStop(0.38, '#587aa9')
  bgs.addColorStop(0.56, '#587cab')
  bgs.addColorStop(0.72, '#5580b6')
  bgs.addColorStop(0.88, '#4a79bd')
  bgs.addColorStop(1, '#3b6cbd')
  ctx.fillStyle = bgs
  ctx.fillRect(3.01, 10.44, 0.148, 1.42)
  // Slightly lighter reflection next to the left pad.
  ctx.fillStyle = 'rgba(150,195,225,0.30)'
  ctx.fillRect(3.112, 10.44, 0.046, 1.42)

  // Top inner rail band (blue-grey) from the left strip to colLlower.
  const tlb = ctx.createLinearGradient(0, 10.142, 0, 10.45)
  tlb.addColorStop(0, '#6393d3')
  tlb.addColorStop(0.45, '#6894d2')
  tlb.addColorStop(0.86, '#6592cd')
  tlb.addColorStop(1, '#5f8ac5')
  ctx.fillStyle = tlb
  ctx.fillRect(2.996, 10.142, 4.245 - 2.996, 0.3)
  ctx.fillStyle = 'rgba(84,116,166,0.32)'
  ctx.fillRect(3.62, 10.17, 0.022, 0.25)
  ctx.fillRect(4.02, 10.17, 0.022, 0.25)
  ctx.fillStyle = 'rgba(80,104,142,0.36)'
  ctx.fillRect(2.996, 10.425, 4.245 - 2.996, 0.024)

  // Gold pod column on the left strips (U 3.032).
  for (let k = 0; k < 8; k += 1) pod(3.032, 10.316 + 0.1843 * k, 0.1, 0.048, 0.62, true)

  // colLlower: red column with a gold-lit top lip and a warm bevel on the left.
  const cl = ctx.createLinearGradient(0, 10.44, 0, 11.88)
  cl.addColorStop(0, '#e7bc50')
  cl.addColorStop(0.03, '#eea43a')
  cl.addColorStop(0.06, '#f47b3e')
  cl.addColorStop(0.1, '#f9653d')
  cl.addColorStop(0.2, '#fb5b40')
  cl.addColorStop(0.55, '#fc5b40')
  cl.addColorStop(0.8, '#fc5742')
  cl.addColorStop(0.93, '#fc5145')
  cl.addColorStop(1, '#fc4c45')
  ctx.fillStyle = cl
  ctx.fillRect(3.932, 10.44, 4.245 - 3.932, 1.44)
  // Left bevel strip between the floor and the red column.
  const lbv = ctx.createLinearGradient(0, 10.44, 0, 11.88)
  lbv.addColorStop(0, '#f3a233')
  lbv.addColorStop(0.1, '#f5a334')
  lbv.addColorStop(0.24, '#ee8f2c')
  lbv.addColorStop(0.38, '#e58332')
  lbv.addColorStop(0.44, '#e17e25')
  lbv.addColorStop(0.56, '#e37a35')
  lbv.addColorStop(0.74, '#e37b35')
  lbv.addColorStop(0.86, '#de7520')
  lbv.addColorStop(0.95, '#e07033')
  lbv.addColorStop(1, '#e17437')
  ctx.fillStyle = lbv
  ctx.fillRect(3.905, 10.44, 0.027, 1.44)
  ctx.fillStyle = 'rgba(248,186,74,0.6)'
  ctx.fillRect(3.905, 10.44, 0.007, 0.62)
  ctx.fillStyle = 'rgba(170,70,40,0.32)'
  ctx.fillRect(3.932, 10.46, 0.008, 1.4)
  ctx.fillStyle = 'rgba(255,150,110,0.22)'
  ctx.fillRect(3.94, 10.47, 0.014, 1.38)
  ctx.fillStyle = 'rgba(186,54,50,0.26)'
  ctx.fillRect(4.228, 10.46, 0.017, 1.41)
  ctx.fillStyle = 'rgba(255,146,112,0.15)'
  ;[10.74, 11.14, 11.54].forEach((v) => ctx.fillRect(3.94, v, 4.228 - 3.94, 0.018))
  // Soft gold slash on the red column near bar 1.
  ctx.save()
  ctx.lineCap = 'round'
  ctx.shadowColor = 'rgba(248,168,56,0.6)'
  ctx.shadowBlur = 2
  ctx.strokeStyle = 'rgba(250,178,62,0.82)'
  ctx.lineWidth = 0.03
  ctx.beginPath()
  ctx.moveTo(4.19, 11.36)
  ctx.lineTo(4.24, 11.56)
  ctx.stroke()
  ctx.restore()

  // Brown ribbed wall between the two gold bars (U 4.322–4.505).
  const wg = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  wg.addColorStop(0, '#d67831')
  wg.addColorStop(0.172, '#de7d30')
  wg.addColorStop(0.176, '#e88a37')
  wg.addColorStop(0.205, '#f7bb3b')
  wg.addColorStop(0.245, '#f4b23a')
  wg.addColorStop(0.275, '#f2ae39')
  wg.addColorStop(0.31, '#e59436')
  wg.addColorStop(0.345, '#df782e')
  wg.addColorStop(0.5, '#e07b2e')
  wg.addColorStop(0.7, '#e37d33')
  wg.addColorStop(0.88, '#e07b2e')
  wg.addColorStop(1, '#df7a2e')
  ctx.fillStyle = wg
  ctx.fillRect(4.322, 10.14, 4.505 - 4.322, 1.74)
  for (let i = 0; i < 3; i += 1) {
    const rx = 4.332 + i * 0.06
    ctx.fillStyle = 'rgba(150,74,26,0.26)'
    ctx.fillRect(rx, 10.74, 0.014, 1.045)
    ctx.fillStyle = 'rgba(248,176,96,0.26)'
    ctx.fillRect(rx + 0.022, 10.74, 0.016, 1.045)
  }
  ctx.fillStyle = 'rgba(140,72,30,0.35)'
  ctx.fillRect(4.322, 10.14, 4.505 - 4.322, 0.035)
  ctx.fillStyle = 'rgba(250,214,78,0.88)'
  ctx.fillRect(4.322, 11.785, 4.505 - 4.322, 0.095)
  ctx.fillStyle = 'rgba(255,238,136,0.6)'
  ctx.fillRect(4.322, 11.785, 4.505 - 4.322, 0.028)

  // Right bevel strip of the wall (U 4.505–4.578).
  const rbv = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  rbv.addColorStop(0, '#e88a37')
  rbv.addColorStop(0.17, '#f19133')
  rbv.addColorStop(0.2, '#ef7d20')
  rbv.addColorStop(0.25, '#eaaf46')
  rbv.addColorStop(0.3, '#d09f58')
  rbv.addColorStop(0.38, '#cda053')
  rbv.addColorStop(0.405, '#e0a94c')
  rbv.addColorStop(0.44, '#efb044')
  rbv.addColorStop(0.47, '#e8a344')
  rbv.addColorStop(0.52, '#db8a46')
  rbv.addColorStop(0.63, '#d69f61')
  rbv.addColorStop(0.66, '#eeb842')
  rbv.addColorStop(0.73, '#d8934e')
  rbv.addColorStop(0.8, '#bfa055')
  rbv.addColorStop(0.94, '#c8a754')
  rbv.addColorStop(0.955, '#b1a06b')
  rbv.addColorStop(0.965, '#d5bc56')
  rbv.addColorStop(1, '#eddb4f')
  ctx.fillStyle = rbv
  ctx.fillRect(4.505, 10.14, 4.578 - 4.505, 1.74)

  // Gold slot bars flanking the brown wall.
  goldBarV(4.262, 4.312, 10.142, 11.88)
  // Bar 2: ramp, bright core, right edge.
  const b2r = ctx.createLinearGradient(4.578, 0, 4.61, 0)
  b2r.addColorStop(0, '#f6ba38')
  b2r.addColorStop(1, '#f3b42f')
  ctx.fillStyle = b2r
  ctx.fillRect(4.578, 10.142, 0.032, 1.738)
  const b2c = ctx.createLinearGradient(0, 10.142, 0, 11.88)
  b2c.addColorStop(0, '#fbc840')
  b2c.addColorStop(0.45, '#fbc840')
  b2c.addColorStop(0.62, '#fad042')
  b2c.addColorStop(1, '#fbd642')
  ctx.fillStyle = b2c
  ctx.fillRect(4.61, 10.142, 4.664 - 4.61, 1.738)
  const b2h = ctx.createLinearGradient(4.61, 0, 4.664, 0)
  b2h.addColorStop(0, 'rgba(255,228,104,0.35)')
  b2h.addColorStop(0.4, 'rgba(255,228,104,0.16)')
  b2h.addColorStop(0.75, 'rgba(240,196,70,0.10)')
  b2h.addColorStop(1, 'rgba(224,156,48,0.28)')
  ctx.fillStyle = b2h
  ctx.fillRect(4.61, 10.142, 4.664 - 4.61, 1.738)
  ctx.fillStyle = '#f4b12c'
  ctx.fillRect(4.664, 10.142, 0.015, 1.738)

  /* ---- Cream cube on the center floor ---- */
  const cA: [number, number] = [5.79, 10.865]
  const cB: [number, number] = [6.145, 10.875]
  const cC: [number, number] = [5.805, 11.25]
  const cD: [number, number] = [5.45, 11.23]
  const cE: [number, number] = [6.155, 11.19]
  const cF: [number, number] = [5.835, 11.53]
  // right face B–E–F–C
  const rfGrad = ctx.createLinearGradient(6.12, 10.9, 5.9, 11.52)
  rfGrad.addColorStop(0, '#c3bdac')
  rfGrad.addColorStop(0.2, '#c2bcab')
  rfGrad.addColorStop(0.64, '#c2bcab')
  rfGrad.addColorStop(0.8, '#b7af9d')
  rfGrad.addColorStop(0.92, '#b3a68b')
  rfGrad.addColorStop(1, '#aa9878')
  polyG([cB, cE, cF, cC], rfGrad)
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(cB[0], cB[1])
  ctx.lineTo(cE[0], cE[1])
  ctx.lineTo(cF[0], cF[1])
  ctx.lineTo(cC[0], cC[1])
  ctx.closePath()
  ctx.clip()
  const res = ctx.createLinearGradient(6.115, 0, 6.155, 0)
  res.addColorStop(0, 'rgba(168,160,138,0)')
  res.addColorStop(0.55, 'rgba(168,160,138,0.55)')
  res.addColorStop(1, 'rgba(160,150,126,0.7)')
  ctx.fillStyle = res
  ctx.fillRect(6.1, 10.86, 0.06, 0.6)
  const ulf = ctx.createLinearGradient(6.155, 10.875, 6.03, 11.02)
  ulf.addColorStop(0, 'rgba(176,172,158,0.8)')
  ulf.addColorStop(0.5, 'rgba(178,173,158,0.3)')
  ulf.addColorStop(1, 'rgba(180,175,158,0)')
  ctx.fillStyle = ulf
  ctx.fillRect(5.95, 10.86, 0.22, 0.25)
  ctx.restore()
  // top rhombus A–B–C–D
  const tpGrad = ctx.createLinearGradient(5.55, 10.88, 5.86, 11.26)
  tpGrad.addColorStop(0, '#d0cab8')
  tpGrad.addColorStop(0.45, '#cec8b7')
  tpGrad.addColorStop(1, '#c9c3b2')
  polyG([cA, cB, cC, cD], tpGrad)
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(cA[0], cA[1])
  ctx.lineTo(cB[0], cB[1])
  ctx.lineTo(cC[0], cC[1])
  ctx.lineTo(cD[0], cD[1])
  ctx.closePath()
  ctx.clip()
  ctx.lineCap = 'butt'
  ctx.strokeStyle = 'rgba(177,174,161,0.96)'
  ctx.lineWidth = 0.058
  ctx.beginPath()
  ctx.moveTo(6.15, 10.875)
  ctx.lineTo(5.805, 11.252)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(162,158,146,0.6)'
  ctx.lineWidth = 0.022
  ctx.beginPath()
  ctx.moveTo(6.15, 10.875)
  ctx.lineTo(5.805, 11.252)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(232,226,212,0.5)'
  ctx.lineWidth = 0.016
  ctx.beginPath()
  ctx.moveTo(5.78, 10.882)
  ctx.lineTo(5.46, 11.225)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(148,134,104,0.35)'
  ctx.lineWidth = 0.02
  ctx.beginPath()
  ctx.moveTo(5.46, 11.235)
  ctx.lineTo(5.81, 11.25)
  ctx.stroke()
  ctx.restore()

  /* ---- Blue tower (center-left, in front of the cube's lower corner) ---- */
  const tw0 = 4.875
  const tw1 = 5.78
  // back top band
  const btb = ctx.createLinearGradient(0, 11.265, 0, 11.47)
  btb.addColorStop(0, '#5d85c0')
  btb.addColorStop(0.25, '#5b83bd')
  btb.addColorStop(0.85, '#5a82bc')
  btb.addColorStop(1, '#5e86be')
  ctx.fillStyle = btb
  ctx.fillRect(tw0, 11.265, tw1 - tw0, 0.205)
  ctx.fillStyle = 'rgba(128,158,208,0.25)'
  ctx.fillRect(5.638, 11.28, 0.02, 0.17)
  ctx.fillRect(5.716, 11.28, 0.02, 0.17)
  ctx.fillStyle = '#597fb5'
  ctx.fillRect(5.7, 11.265, 0.08, 0.205)
  // lower-left rail blue below the diagonal
  const lrl = ctx.createLinearGradient(0, 11.45, 0, 11.72)
  lrl.addColorStop(0, '#6894d0')
  lrl.addColorStop(0.5, '#6492d0')
  lrl.addColorStop(1, '#6492d2')
  ctx.fillStyle = lrl
  ctx.fillRect(tw0, 11.45, 5.245 - tw0, 0.27)
  // corner blue-grey wedge at lower-left
  const cgw = ctx.createLinearGradient(4.875, 11.55, 5.075, 11.66)
  cgw.addColorStop(0, '#8d9bb4')
  cgw.addColorStop(0.5, '#7693bf')
  cgw.addColorStop(1, '#6591cf')
  polyG([[4.875, 11.56], [5.075, 11.61], [5.075, 11.66], [4.875, 11.66]], cgw)
  // front top band (U 5.245–5.58)
  const ftb = ctx.createLinearGradient(0, 11.46, 0, 11.72)
  ftb.addColorStop(0, '#6897d3')
  ftb.addColorStop(0.22, '#6a9adc')
  ftb.addColorStop(0.55, '#6c9ede')
  ftb.addColorStop(0.85, '#699bdb')
  ftb.addColorStop(1, '#6495d5')
  ctx.fillStyle = ftb
  ctx.fillRect(5.245, 11.46, 5.58 - 5.245, 0.26)
  ctx.fillStyle = 'rgba(124,170,236,0.4)'
  ctx.fillRect(5.285, 11.48, 0.04, 0.23)
  ctx.fillRect(5.4, 11.48, 0.035, 0.23)
  // right top band (U 5.58–5.78)
  const rtb = ctx.createLinearGradient(0, 11.46, 0, 11.72)
  rtb.addColorStop(0, '#557cb2')
  rtb.addColorStop(0.13, '#5b84b5')
  rtb.addColorStop(0.6, '#6189b4')
  rtb.addColorStop(0.9, '#6d90b2')
  rtb.addColorStop(1, '#7793a6')
  ctx.fillStyle = rtb
  ctx.fillRect(5.58, 11.46, tw1 - 5.58, 0.26)
  // top-left diagonal edge
  ctx.save()
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(52,78,132,0.35)'
  ctx.lineWidth = 0.02
  ctx.beginPath()
  ctx.moveTo(5.272, 11.292)
  ctx.lineTo(4.9, 11.592)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(150,180,226,0.62)'
  ctx.lineWidth = 0.022
  ctx.beginPath()
  ctx.moveTo(5.255, 11.272)
  ctx.lineTo(4.875, 11.578)
  ctx.stroke()
  ctx.restore()
  // front face (U 4.875–5.58)
  const ffg = ctx.createLinearGradient(4.875, 0, 5.58, 0)
  ffg.addColorStop(0, '#4c8bec')
  ffg.addColorStop(0.32, '#4b8bec')
  ffg.addColorStop(0.355, '#4e8eeb')
  ffg.addColorStop(0.4, '#5b90e2')
  ffg.addColorStop(0.445, '#4c8eec')
  ffg.addColorStop(0.72, '#4d91f2')
  ffg.addColorStop(0.78, '#5497fa')
  ffg.addColorStop(0.88, '#5296fb')
  ffg.addColorStop(0.97, '#4a8ff4')
  ffg.addColorStop(1, '#4384e6')
  ctx.fillStyle = ffg
  ctx.fillRect(4.875, 11.72, 5.58 - 4.875, 0.13)
  ctx.fillStyle = 'rgba(118,170,248,0.55)'
  ctx.fillRect(4.875, 11.71, 5.58 - 4.875, 0.018)
  ctx.fillStyle = 'rgba(46,86,170,0.4)'
  ctx.fillRect(4.875, 11.836, 5.58 - 4.875, 0.014)
  // dark right wall (U 5.58–5.78)
  const drw = ctx.createLinearGradient(5.58, 0, tw1, 0)
  drw.addColorStop(0, '#3c70bd')
  drw.addColorStop(0.35, '#3d70bc')
  drw.addColorStop(0.74, '#3f73c0')
  drw.addColorStop(1, '#4f7dc7')
  ctx.fillStyle = drw
  ctx.fillRect(5.58, 11.715, tw1 - 5.58, 0.135)
  ctx.fillStyle = '#4a78b8'
  ctx.fillRect(5.58, 11.705, tw1 - 5.58, 0.02)

  /* ---- Right side: colRlower, gold bars, taupe slot, right rail + wall ---- */
  // colRlower
  const cr = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  cr.addColorStop(0, '#fb5f43')
  cr.addColorStop(0.14, '#fc5c41')
  cr.addColorStop(0.42, '#fb5a42')
  cr.addColorStop(0.72, '#fb5745')
  cr.addColorStop(0.9, '#fb5148')
  cr.addColorStop(1, '#f94c4b')
  ctx.fillStyle = cr
  ctx.fillRect(7.122, 10.14, 7.425 - 7.122, 1.74)
  ctx.fillStyle = '#e56844'
  ctx.fillRect(7.122, 10.14, 0.022, 1.74)
  ctx.fillStyle = 'rgba(255,150,120,0.3)'
  ctx.fillRect(7.144, 10.16, 0.016, 1.71)
  ctx.fillStyle = 'rgba(192,62,62,0.34)'
  ctx.fillRect(7.406, 10.16, 0.019, 1.71)
  goldBarV(7.425, 7.503, 10.142, 11.88)

  // Taupe slot panel with warm reflections and gold bottom edge.
  const tg = ctx.createLinearGradient(0, 10.14, 0, 11.88)
  tg.addColorStop(0, '#a39d7b')
  tg.addColorStop(0.07, '#a1937d')
  tg.addColorStop(0.15, '#a8947a')
  tg.addColorStop(0.18, '#c79b5f')
  tg.addColorStop(0.245, '#cfa158')
  tg.addColorStop(0.29, '#b2946c')
  tg.addColorStop(0.33, '#9d9483')
  tg.addColorStop(0.38, '#c4a064')
  tg.addColorStop(0.43, '#a6997d')
  tg.addColorStop(0.5, '#9c9484')
  tg.addColorStop(0.585, '#a89577')
  tg.addColorStop(0.635, '#d0ac5d')
  tg.addColorStop(0.69, '#c9a662')
  tg.addColorStop(0.74, '#a4977f')
  tg.addColorStop(0.85, '#a39580')
  tg.addColorStop(0.9, '#b29e71')
  tg.addColorStop(0.96, '#ada785')
  tg.addColorStop(1, '#b8ad86')
  ctx.fillStyle = tg
  ctx.fillRect(7.503, 10.14, 7.777 - 7.503, 1.74)
  ctx.fillStyle = 'rgba(204,180,116,0.35)'
  ctx.fillRect(7.512, 10.18, 0.022, 1.64)
  ctx.fillRect(7.748, 10.18, 0.022, 1.64)
  // gold decorative diagonals near the top
  ctx.save()
  ctx.lineCap = 'round'
  ctx.shadowColor = 'rgba(244,196,60,0.7)'
  ctx.shadowBlur = 3
  ctx.strokeStyle = 'rgba(248,204,74,0.72)'
  ctx.lineWidth = 0.046
  ctx.beginPath()
  ctx.moveTo(7.542, 10.585)
  ctx.lineTo(7.735, 10.39)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(248,204,74,0.55)'
  ctx.lineWidth = 0.032
  ctx.beginPath()
  ctx.moveTo(7.63, 10.615)
  ctx.lineTo(7.76, 10.485)
  ctx.stroke()
  ctx.restore()
  goldBarV(7.777, 7.852, 10.142, 11.88)

  // rightRailV top: muted blue brightening into a saturated base.
  const rr = ctx.createLinearGradient(0, 10.142, 0, 11.88)
  rr.addColorStop(0, '#6894cf')
  rr.addColorStop(0.08, '#6593d0')
  rr.addColorStop(0.55, '#6492d0')
  rr.addColorStop(0.76, '#6393d4')
  rr.addColorStop(0.88, '#5d95e0')
  rr.addColorStop(0.955, '#5291ef')
  rr.addColorStop(0.985, '#4c8df4')
  rr.addColorStop(1, '#478bf4')
  ctx.fillStyle = rr
  ctx.fillRect(7.852, 10.142, 8.225 - 7.852, 1.74)
  ctx.fillStyle = 'rgba(134,170,232,0.26)'
  ctx.fillRect(7.988, 10.2, 0.02, 1.5)
  ctx.fillRect(8.112, 10.2, 0.02, 1.5)

  // rightRailV right wall.
  const rw = ctx.createLinearGradient(0, 10.142, 0, 11.88)
  rw.addColorStop(0, '#597aa8')
  rw.addColorStop(0.25, '#587ba9')
  rw.addColorStop(0.55, '#5c81b0')
  rw.addColorStop(0.75, '#6089ba')
  rw.addColorStop(0.89, '#5d8ac2')
  rw.addColorStop(0.97, '#4f7fc2')
  rw.addColorStop(1, '#4676bc')
  ctx.fillStyle = rw
  ctx.fillRect(8.225, 10.142, 8.452 - 8.225, 1.74)
  ctx.fillStyle = 'rgba(100,134,184,0.32)'
  ctx.fillRect(8.266, 10.2, 0.02, 1.5)
  ctx.fillRect(8.36, 10.2, 0.02, 1.5)
  ctx.fillStyle = 'rgba(38,62,110,0.32)'
  ctx.fillRect(8.31, 10.2, 0.024, 1.5)
  ctx.fillStyle = 'rgba(40,62,108,0.42)'
  ctx.fillRect(8.225, 10.142, 0.018, 1.74)

  /* ---- Full-width blue top band on the right (V 10.142–10.445) ---- */
  const rband = ctx.createLinearGradient(0, 10.142, 0, 10.445)
  rband.addColorStop(0, '#6c93c9')
  rband.addColorStop(0.35, '#6892ca')
  rband.addColorStop(0.82, '#6690c8')
  rband.addColorStop(1, '#628cc4')
  ctx.fillStyle = rband
  ctx.fillRect(8.225, 10.142, 9.14 - 8.225, 0.303)
  // Brighter blue over the right wall strip.
  ctx.fillStyle = 'rgba(46,120,240,0.16)'
  ctx.fillRect(8.225, 10.142, 8.452 - 8.225, 0.303)
  // Faint vertical panel seams.
  ctx.fillStyle = 'rgba(84,114,162,0.26)'
  ;[8.65, 8.825, 8.995].forEach((u) => ctx.fillRect(u, 10.17, 0.016, 0.26))
  ctx.fillStyle = 'rgba(128,156,200,0.22)'
  ctx.fillRect(8.452, 10.17, 0.016, 0.26)
  // Muted rim shadow at the far right.
  ctx.fillStyle = 'rgba(92,108,136,0.22)'
  ctx.fillRect(9.08, 10.16, 9.14 - 9.08, 0.28)
  // Dark lip where the band meets the floor.
  ctx.fillStyle = 'rgba(92,108,136,0.38)'
  ctx.fillRect(8.225, 10.436, 9.14 - 8.225, 0.022)

  /* ---- Folded cream pads on the floor ---- */
  // Both pads are authored in reference coordinates; the tray decal samples ~0.014 lower in the own capture.
  ctx.save()
  ctx.translate(0, -0.014)

  // pillTrayLeft: folded cream slab (U 3.154–3.527, V 10.83–11.58).
  // Floor shadow strip right of the slab.
  const lfsh = ctx.createLinearGradient(3.527, 0, 3.6, 0)
  lfsh.addColorStop(0, '#d38929')
  lfsh.addColorStop(0.42, '#d48825')
  lfsh.addColorStop(0.6, 'rgba(212,134,32,0.55)')
  lfsh.addColorStop(1, 'rgba(225,132,12,0)')
  ctx.fillStyle = lfsh
  ctx.fillRect(3.527, 10.845, 0.075, 0.39)
  ctx.fillStyle = 'rgba(208,132,30,0.5)'
  ctx.fillRect(3.527, 11.235, 0.028, 0.075)

  // Warm glow on the floor under the lower-right diagonal edge.
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(3.16, 11.55)
  ctx.lineTo(3.53, 11.18)
  ctx.lineTo(3.78, 11.43)
  ctx.lineTo(3.41, 11.8)
  ctx.closePath()
  ctx.clip()
  const lglow = ctx.createLinearGradient(3.3, 11.42, 3.44, 11.56)
  lglow.addColorStop(0, '#cf831b')
  lglow.addColorStop(0.06, '#d98919')
  lglow.addColorStop(0.14, '#e79322')
  lglow.addColorStop(0.24, '#f0a92d')
  lglow.addColorStop(0.35, '#f5ba37')
  lglow.addColorStop(0.5, '#f5b434')
  lglow.addColorStop(0.63, '#f3b032')
  lglow.addColorStop(0.77, '#eea029')
  lglow.addColorStop(0.91, '#e58d1b')
  lglow.addColorStop(1, 'rgba(226,134,14,0)')
  ctx.fillStyle = lglow
  ctx.fillRect(3.1, 11.15, 0.85, 0.85)
  ctx.restore()

  // Left bevel strip (blue-grey reflection, warm at the ends).
  const lps = ctx.createLinearGradient(0, 10.8, 0, 11.635)
  lps.addColorStop(0, '#a98654')
  lps.addColorStop(0.048, '#a78e6a')
  lps.addColorStop(0.06, '#a4957c')
  lps.addColorStop(0.074, '#a29c8c')
  lps.addColorStop(0.086, '#a3a59e')
  lps.addColorStop(0.105, '#abb6b9')
  lps.addColorStop(0.25, '#abb6b9')
  lps.addColorStop(0.268, '#99a7ae')
  lps.addColorStop(0.298, '#9aa8af')
  lps.addColorStop(0.315, '#abb6ba')
  lps.addColorStop(0.47, '#abb6ba')
  lps.addColorStop(0.5, '#a7b3b7')
  lps.addColorStop(0.6, '#a1adb2')
  lps.addColorStop(0.895, '#a1adb2')
  lps.addColorStop(0.91, '#95a0a1')
  lps.addColorStop(0.92, '#98988c')
  lps.addColorStop(0.932, '#9d9076')
  lps.addColorStop(0.946, '#a5895d')
  lps.addColorStop(0.982, '#af894d')
  lps.addColorStop(1, '#bd8e3c')
  ctx.fillStyle = lps
  ctx.fillRect(3.154, 10.8, 0.038, 0.835)
  // Soft blue outer edge blending into the dark wall on the left.
  const lpso = ctx.createLinearGradient(3.146, 0, 3.162, 0)
  lpso.addColorStop(0, 'rgba(136,160,186,0)')
  lpso.addColorStop(0.55, 'rgba(142,163,187,0.7)')
  lpso.addColorStop(1, 'rgba(142,163,187,0)')
  ctx.fillStyle = lpso
  ctx.fillRect(3.146, 10.9, 0.016, 0.64)

  // Clipped pad face (diagonal bottom edge along U + V = 14.713).
  const lFace = new Path2D()
  lFace.moveTo(3.178, 10.835)
  lFace.lineTo(3.527, 10.835)
  lFace.lineTo(3.527, 11.186)
  lFace.lineTo(3.178, 11.535)
  lFace.closePath()
  ctx.save()
  ctx.clip(lFace)

  // Rebound panel base (right / lower-right).
  const lpb = ctx.createLinearGradient(0, 10.84, 0, 11.48)
  lpb.addColorStop(0, '#c4bead')
  lpb.addColorStop(0.2, '#c3bdac')
  lpb.addColorStop(0.5, '#c2bcab')
  lpb.addColorStop(0.85, '#c1bbaa')
  lpb.addColorStop(1, '#bfb9a9')
  ctx.fillStyle = lpb
  ctx.fillRect(3.17, 10.83, 0.36, 0.72)

  // Darker left-lower base wall.
  const lplow = ctx.createLinearGradient(0, 11.16, 0, 11.54)
  lplow.addColorStop(0, '#bdb9aa')
  lplow.addColorStop(0.3, '#bcb9aa')
  lplow.addColorStop(0.68, '#b9b7a9')
  lplow.addColorStop(1, '#b6b5a8')
  ctx.fillStyle = lplow
  ctx.beginPath()
  ctx.moveTo(3.17, 11.1)
  ctx.lineTo(3.228, 11.1)
  ctx.lineTo(3.228, 11.55)
  ctx.lineTo(3.17, 11.55)
  ctx.closePath()
  ctx.fill()
  const lplowEdge = ctx.createLinearGradient(3.218, 0, 3.25, 0)
  lplowEdge.addColorStop(0, 'rgba(190,186,172,0)')
  lplowEdge.addColorStop(0.5, 'rgba(190,185,170,0.55)')
  lplowEdge.addColorStop(1, 'rgba(194,188,171,0)')
  ctx.fillStyle = lplowEdge
  ctx.fillRect(3.218, 11.15, 0.032, 0.4)

  // Fold lines:
  //   B': bright ribbon upper edge (dark crease above -> bright below): U = 3.26 - 0.89 * (V - 10.965)
  //   A': bright ribbon lower edge: U = 13.514 - 0.923 * V
  const lVb = (u: number) => 10.965 + (3.26 - u) / 0.89
  const lVa = (u: number) => (13.514 - u) / 0.923

  // Cream upper face above line B'.
  const lCream = ctx.createLinearGradient(0, 10.83, 0, 11.07)
  lCream.addColorStop(0, '#c6c2b2')
  lCream.addColorStop(0.16, '#c9c5b5')
  lCream.addColorStop(0.5, '#ccc7b6')
  lCream.addColorStop(0.82, '#cac6b5')
  lCream.addColorStop(1, '#c8c4b4')
  ctx.fillStyle = lCream
  ctx.beginPath()
  ctx.moveTo(3.17, 10.83)
  ctx.lineTo(3.384, 10.83)
  ctx.lineTo(3.34, 10.876)
  ctx.lineTo(3.26, 10.965)
  ctx.lineTo(3.2, 11.032)
  ctx.lineTo(3.178, 11.057)
  ctx.lineTo(3.17, 11.065)
  ctx.closePath()
  ctx.fill()

  // Bright ribbon between B' and A'.
  const lRib = ctx.createLinearGradient(0, 10.86, 0, 11.2)
  lRib.addColorStop(0, '#cbc5b5')
  lRib.addColorStop(0.28, '#cdc7b6')
  lRib.addColorStop(0.66, '#cdc7b6')
  lRib.addColorStop(0.86, '#cbc6b5')
  lRib.addColorStop(1, '#c4c0b0')
  ctx.fillStyle = lRib
  ctx.beginPath()
  ctx.moveTo(3.17, 11.066)
  ctx.lineTo(3.2, 11.032)
  ctx.lineTo(3.26, 10.965)
  ctx.lineTo(3.32, 10.898)
  ctx.lineTo(3.36, 10.853)
  ctx.lineTo(3.384, 10.83)
  ctx.lineTo(3.39, 10.82)
  ctx.lineTo(3.528, 10.82)
  ctx.lineTo(3.503, 10.852)
  ctx.lineTo(3.44, 10.915)
  ctx.lineTo(3.38, 10.98)
  ctx.lineTo(3.32, 11.045)
  ctx.lineTo(3.26, 11.11)
  ctx.lineTo(3.2, 11.175)
  ctx.lineTo(3.178, 11.198)
  ctx.lineTo(3.17, 11.207)
  ctx.closePath()
  ctx.fill()

  // Dark band right below the ribbon (along A', tapering at the left).
  const lDark = ctx.createLinearGradient(3.24, 0, 3.5, 0)
  lDark.addColorStop(0, '#b4b1a4')
  lDark.addColorStop(0.45, '#b4b1a4')
  lDark.addColorStop(0.72, '#b2afa2')
  lDark.addColorStop(1, '#b0ada0')
  ctx.fillStyle = lDark
  ctx.beginPath()
  ctx.moveTo(3.226, 11.148)
  ctx.lineTo(3.26, 11.11)
  ctx.lineTo(3.32, 11.045)
  ctx.lineTo(3.38, 10.98)
  ctx.lineTo(3.44, 10.915)
  ctx.lineTo(3.503, 10.852)
  ctx.lineTo(3.503, 10.907)
  ctx.lineTo(3.44, 10.97)
  ctx.lineTo(3.38, 11.036)
  ctx.lineTo(3.32, 11.102)
  ctx.lineTo(3.26, 11.166)
  ctx.lineTo(3.24, 11.188)
  ctx.closePath()
  ctx.fill()
  // Soft edge on the dark band.
  ctx.save()
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(168,166,152,0.35)'
  ctx.lineWidth = 0.022
  ctx.beginPath()
  ctx.moveTo(3.26, 11.166)
  ctx.lineTo(3.32, 11.102)
  ctx.lineTo(3.38, 11.036)
  ctx.lineTo(3.44, 10.97)
  ctx.stroke()
  ctx.restore()

  // Dark crease above line B' (tapering toward the upper right).
  const lCrease = ctx.createLinearGradient(3.178, 0, 3.34, 0)
  lCrease.addColorStop(0, '#b0b0a6')
  lCrease.addColorStop(0.35, '#b2b0a2')
  lCrease.addColorStop(0.68, '#b5b3a5')
  lCrease.addColorStop(0.86, '#bcb8a9')
  lCrease.addColorStop(1, 'rgba(190,186,172,0)')
  ctx.fillStyle = lCrease
  ctx.beginPath()
  ctx.moveTo(3.17, 11.066)
  ctx.lineTo(3.2, 11.032)
  ctx.lineTo(3.26, 10.965)
  ctx.lineTo(3.32, 10.898)
  ctx.lineTo(3.34, 10.876)
  ctx.lineTo(3.32, 10.868)
  ctx.lineTo(3.26, 10.925)
  ctx.lineTo(3.2, 10.985)
  ctx.lineTo(3.17, 11.018)
  ctx.closePath()
  ctx.fill()
  // Small dark fold shadow near the left edge (under the crease, left of B').
  const lFoldL = ctx.createLinearGradient(0, 10.985, 0, 11.045)
  lFoldL.addColorStop(0, 'rgba(150,152,142,0.42)')
  lFoldL.addColorStop(0.55, 'rgba(126,144,150,0.5)')
  lFoldL.addColorStop(1, 'rgba(108,136,158,0.55)')
  ctx.fillStyle = lFoldL
  ctx.beginPath()
  ctx.moveTo(3.256, 10.985)
  ctx.lineTo(3.178, 11.043)
  ctx.lineTo(3.178, 11.018)
  ctx.lineTo(3.2, 10.985)
  ctx.closePath()
  ctx.fill()

  // Gold-tinted top band across the face.
  const lpt = ctx.createLinearGradient(0, 10.826, 0, 10.886)
  lpt.addColorStop(0, '#d28e38')
  lpt.addColorStop(0.12, '#c69551')
  lpt.addColorStop(0.26, '#c39c64')
  lpt.addColorStop(0.42, '#bfa781')
  lpt.addColorStop(0.6, '#bcaf96')
  lpt.addColorStop(0.8, 'rgba(190,184,167,0.55)')
  lpt.addColorStop(1, 'rgba(192,186,170,0)')
  ctx.fillStyle = lpt
  ctx.fillRect(3.17, 10.826, 0.36, 0.064)

  // Right warm edge strip.
  const lpre = ctx.createLinearGradient(3.49, 0, 3.53, 0)
  lpre.addColorStop(0, 'rgba(189,178,152,0)')
  lpre.addColorStop(0.28, 'rgba(186,176,152,0.72)')
  lpre.addColorStop(0.55, '#bba987')
  lpre.addColorStop(0.78, '#c2a273')
  lpre.addColorStop(0.92, '#c79556')
  lpre.addColorStop(1, '#c8924c')
  ctx.fillStyle = lpre
  ctx.fillRect(3.49, 10.84, 0.04, 0.385)
  const lprTop = ctx.createLinearGradient(0, 10.842, 0, 10.92)
  lprTop.addColorStop(0, 'rgba(177,157,124,0.95)')
  lprTop.addColorStop(0.2, 'rgba(177,157,124,0.9)')
  lprTop.addColorStop(0.38, 'rgba(176,164,140,0.85)')
  lprTop.addColorStop(0.62, 'rgba(184,174,150,0.7)')
  lprTop.addColorStop(1, 'rgba(189,176,150,0)')
  ctx.fillStyle = lprTop
  ctx.fillRect(3.49, 10.842, 0.04, 0.082)

  // Warm border just inside the lower diagonal edge.
  const lbdr = ctx.createLinearGradient(3.43, 11.283, 3.46, 11.313)
  lbdr.addColorStop(0, '#d59540')
  lbdr.addColorStop(0.15, '#c8975a')
  lbdr.addColorStop(0.32, '#bd9c6d')
  lbdr.addColorStop(0.5, '#b7a180')
  lbdr.addColorStop(0.68, '#b4a892')
  lbdr.addColorStop(0.86, 'rgba(180,172,152,0.85)')
  lbdr.addColorStop(1, 'rgba(178,172,154,0)')
  ctx.fillStyle = lbdr
  ctx.beginPath()
  ctx.moveTo(3.16, 11.553)
  ctx.lineTo(3.545, 11.168)
  ctx.lineTo(3.545, 11.255)
  ctx.lineTo(3.16, 11.64)
  ctx.closePath()
  ctx.fill()
  ctx.restore()

  // pillTrayLeft field overlay: cream folded slab, blue wall, bevel & warm floor glow
  // (U 3.085-3.675, V 10.715-11.625 in reference rect coords; rect-sampled anchors from
  // the reference with the static carrier sprite removed by harmonic inpainting).
  {
    const rfUs = [3.085, 3.095, 3.105, 3.115, 3.125, 3.135, 3.145, 3.155, 3.165, 3.175, 3.185, 3.195, 3.205, 3.21, 3.22, 3.23, 3.24, 3.25, 3.26, 3.27, 3.28, 3.29, 3.3, 3.31, 3.32, 3.33, 3.34, 3.35, 3.36, 3.37, 3.38, 3.39, 3.4, 3.41, 3.42, 3.43, 3.44, 3.45, 3.46, 3.47, 3.48, 3.49, 3.5, 3.51, 3.52, 3.53, 3.54, 3.55, 3.56, 3.57, 3.58, 3.59, 3.605, 3.62, 3.635, 3.65, 3.665, 3.675]
    const rfRows: [number, string][] = [
      [10.715, '5b7ba3597aa5587ba75b7da75e7fa76986a4778a99878a85978668a98048bb7f2fcc801cd98212dd830fe0840cdf830cdf830ce0840ce1840ce0830cde830cde820cde820cdf830cdc820cd8800cd27d0cca790dc6760ed27c0dda800dde830ce0840cdf840ce0830ce1840ce1840ce1840cdf830cdf830ce0830ce0830cde820cd77e0dd17c0dcf7b0dd07c0dd67e0ddb810cde820cde830ce0840ce0840ce0840ce0840ce0830ce1840cdf830c'],
      [10.730, '587aa55779a6587aa65b7da76183aa6989aa748ca1828b8c94876da8824abe7e27d38116e1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840ce0840cde830cdb820cd57e0cce7b0dcc790dd07c0dd77f0ddd820ce0840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cda800cd37c0dce7a0ecc7a0ed57e0ddd820ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdc810c'],
      [10.745, '5779a65779a6597ca95c82ae6388b06a8cae728fa8808e95928a76aa854fc4832cd98314e1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde830cda810cd57e0dd17c0dd07b0dd37d0dd87f0ddd820ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0830cda800cd47d0dd07c0dd37d0dda810ddb810ddc820cdf830ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde820c'],
      [10.760, '5779a6597dab5c82b05f87b5638cb96b8fb3768fa4838d9098886cb18344c38027d07f15d9810edd820de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdd820cd67e0dd27c0dd07b0dd07b0dd47d0dd8800ddd820ce0840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cdc810cd47e0dd27d0dd27d0dd37d0dd67f0ddb810cde830ce0840ce1840ce1840ce1840ce1840ce1840ce0830cdc810c'],
      [10.775, '5c7faa5c81b05f86b4638bb8678eb76d8fb1778ea28989829d845faf803fc07b1ecf7c10d9800ddd820cdf830ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cd9800dd27c0dcf7b0dcd7a0dcf7b0ed27d0dd8800ddf830ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde820cd8800dd07c0ec8780ec8780ece7b0dd67f0ddc820cdf830ce1840ce1840ce1840ce1840ce1840ce1840cde820cda800c'],
      [10.790, '6486ac6388b2638bb7648cb7698eb56f8ba87a889488867d9a8461ad8043bf802bd08118dc820dde830ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cde830cda810dd47e0dce7b0ecd7a0fd07c0fd68010dd840fe0840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cd9800dd37d0dca790dca790ed37d0ed9810ede830de1840de1840ce1840ce1840ce0840ce1840ce0830cdd820cdb810d'],
      [10.800, '678aae668cb4658bb6658cb6678bb16d88a478879388867e998564ad8347c0822fce8320d98415de8410e1840ce1840ce1840de1840de1840de1840ce1840ce1840ce1840ce1840ddc830ed68010d17e12cf7d12d27f13d98313dd8512df8510e1850ee2850de1850de0850fe0840ee1840ce1840ce1840de0840ddf840dde830cd77f0dd27d0fd27e10d6800fdc820ee0840ee0840de0840de0840ce0840cde830de0840ce0830cdc810dd9800d'],
      [10.810, '6b8eaf668cb3648bb56388b16486ac6987a77788988688839a8666ae8449c08433ce8524d7861bda8618de8512e1850de1850ee08510de8512df850fe1840ce2850de08510df8511de8512d88315d28117d0821bd3841bd98517dc8616dd8615df8614e08611df8511de8513dd8614de8613e0850ee1850ee0850fdd8512dd8410d98210d38013d48014d88213dd8411df840fe0840edf840ddf840ddc820ddb810dde830cde820dd9800ed57e0e'],
      [10.820, '6f8eaa658bb36186b05f82ab6181a86986a6738ba38688859a8667ad864fbf8638ce8729d48824d78821da881ddd8818df8613db8719d9871cdb871bdf8614df8612dd8617da871ad7871ed5861dce8523cb8527d08725d68721da881cdb891edc891ddb891edb881cda871cd9881ed9881edc881bdf8715db8617d9861ad5861ed1841dd18118d48218d88418db8414de8411de830edd830eda810ed57f0ed8800dda810dd9800ed37d0fcf7b0f'],
      [10.830, '6b8cac6186af5b7eaa597ba75f80a86785a775889a86888699886cac8956bd8943c98b38d38c2dd38d2fd58e2fd78d2cd68c2bd38927d28b2dd48c2dd78c2ad88a25d78822d18a2bce8a30c98a35c38835c68834cd8a31d28c2fd48d2fd78c29d68e2dd58e2fd48e2fd38d2ed38c2dd38d2fd68d2dd68d2cd48a28d0892ccc8931ca8831cc862ad2841fd6841bd98517d98313d9820fd8800ed27d0fd07c0fd47e0dd57f0dd37e0ecd7b10c97910'],
      [10.840, '6486ac5c7ea95779a6587ba85c7faa6784a5768798868987988b73ab8c5fb98f54c69149cb9347cd9446ce9546cf9647ce9546cd9345ca9246cc9448cf9546d09342cc9040c68e41c2904bbd9051bd8f4ec48e45ca8f42cb9246cc9446cf9545cf9442ce9545cd9547cd9447cc9446cc9345ce9547ce9547cc9345c89147c38f49c28e47c58c41cb8931d38520d38218d27f13d37e10d07d10c77811cb7a0fd07c0ed17d0ece7c0fca7910c67710'],
      [10.850, '5e7fa85678a6577aa7587ca95d80ab6685a974899f848c90978f7ea89371b89666c09a64c59d63c79e63c99f64c9a065c9a064c89e63c79e64c69f67c79f66c79e63c49b61be9963b6986bb4986cb79665be965ec2995fc29b62c69e64c89f64c99f61c89e60c79e62c79e63c79e62c89f63c7a065c89f64c69d63c19a63bb9662b89462bd9052c48d42ca862dcb7e19cd7c12d27e10d07c0fcb790fc7770fd07c0ed17d0ecb7a10c9790fc8780f'],
      [10.860, '617c9d5778a6577aa75a7da95f81aa6687ad718eac81919e949691a69b85b4a181bca681c2a980c4aa80c6ab81c6ab81c6ab80c6aa7fc6aa7fc5ab82c3ab84c2aa83bea67eb8a380b0a083ab9e85af9d7fbaa27cbfa67dc0a880c0aa86c4ac84c6ab81c5aa7fc3a97ec2a980c4aa80c5ab81c5ab80c4aa81c2a77ebaa179b49c78b3986fb49464bd8e4cc48632c87f1fd27f12d9800ed57e0ed07c0ecd7a0ed37d0dd57e0ecf7c0fcc7a0ed27d0e'],
      [10.870, '667f9a5b7aa35779a65a7ca85f80aa6687ae6f8fb27f99b1929ea5a6a59bb4ac98bcb19ac2b59cc4b69bc7b698c7b596c6b597c6b597c5b597c4b496c3b498bfb298bbae95b4a992aca48fa6a191b1ab9abdb198c1b396c2b499c2b69ec3b9a1c6b89ec6b697c4b497c2b59ac4b79cc5b699c5b495c3b294baab91b3a58cb09f82af9a78b39568bc8e4cc48632cf831fda8312dd830ddb810dd77f0dd67e0dda800cdb810dd47e0dd57f0ddb820c'],
      [10.880, '637e9d5b7ba3587aa6587ba85d80ac6587b07191b4809cb797aab7adb2aebab7aac0baaac5c0afc6c1b0c8bfaac9bea7c8bda5c7bda8c5bda8c4bba6c1b9a3bdb5a0b7b19fafa999a7a496b1ac9dbbb7a6c3bdabc6bea9c7bfaac7bfacc7c2b2c9c3b1cac0aac8bea8c6beaac6c0aec6beaac6bca5bdb39db4ac99ada695aba08aae9c7cb89865c1904acc882cd78518dc8411de830edf830cde820cdc810ce0840ce0830cdb810ddd820cda810c'],
      [10.890, '5e7ca05a7aa4587aa7597cab5c7fae6488b37092b8849fba9dafbab7bdbabebeb4c5c2b3c7c3b4c9c4b4cbc6b6cbc4b1cbc3b0c8c1afc6c1b0c3bfafbebaa8b9b5a4b1ad9ea8a69ab1aea1bbb7a8c3beadc8c3b1ccc6b4cbc4b3cac4b4cbc5b5cdc7b6cec8b6cbc4b2cac4b2c8c3b1c8c3b2c0baaab6b1a1afaa9baaa595aaa28eb5a17ebf9d67c7934ad28a2bdb8515de8410e0840de0830ce0830ce0830ce1840ce1840ce0830cde820cd77f0c'],
      [10.900, '5c7ba25879a6587baa597dad5d82b26389b77094bb86a2bd9eb1bdb2bbbac4c3b8c7c4b6cac6b6cbc7b6ccc7b7cec8b7cbc6b4c8c4b2c5c1b1c0bdadbbb9a9b2b0a1aaa89bb0aea1bbb8aac4bfafc9c3b3cdc7b6cdc7b6cdc7b7cdc7b6cdc7b7cec8b7cec8b7cec8b7cbc5b4cac4b3c1bdadb8b5a7b1afa2aba89baaa596b4a88fbea882c29e68c9944ad28d30da871ce0840ee0840de1840ce1840ce1840ce1840ce1840ce1840cde820cd9800d'],
      [10.910, '5979a5587aa9577bab5a7faf5e84b4658cb97297be85a4c09cb0bdb0babbbfc1b9c9c6b7ccc7b7ccc7b7cec8b7cdc7b6cac6b5c7c3b2c1beaebcbaaab3b1a3aba99db0aea1bbb7a9c3bfb0c9c4b3cec8b7cec8b7cdc7b7cdc8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc5b4c3beaeb9b6a8b2b0a3adab9faaa89cb4ad9bbdb095bfa881c29f68c9954cd18d33d8881fdd8614e1840de1840ce1840ce1840ce1840ce1840ce1840ce1840cdd820e'],
      [10.920, '587aa8577aab577cae597fb15e85b6688eba7498be87a4bf9cb0beb0babbbfc1b9c8c6b8ccc7b7cdc8b7cdc7b6cbc6b5c7c4b3c2bfaebcbaaab4b2a4acaa9db0ada0bab7a9c3bfafc9c3b3cec8b7cec8b7cec8b7cec8b7cdc8b7cec8b7cec8b7cec8b7cdc7b6cbc5b4c4bfafbab7a9b3b0a3adab9faaa89db4b0a2bdb8a6bdb298bea883c29e69c9954bd18d31d88820dd8614e0840fe1840ce1840ce1840ce1840ce1840ce1840ce1840de1840f'],
      [10.930, '577aaa567bad577db05980b35e85b6678dba7698bc89a4bd9eb1bdb4bcbbc1c3b9c9c6b8cdc8b7ccc7b6cbc6b5c8c4b3c2bfafbdbaaab5b3a4acaa9eafada0b9b6a8c3beafc8c3b3cec8b7cec8b7cec8b7cec8b7cdc8b7cdc8b7cec8b7cec8b7cdc7b6cbc5b4c4bfb0bbb7a9b3b0a4aeaba0a9a89cb4b0a2beb9a8beb8a5bab29ebca886c29e68c9944bd18d32d9871dde8514e0840ee1840ce1840ce1840ce1840ce1840ce1840ce1840ee08410'],
      [10.940, '567bac567caf577eb25a81b45f86b7678db97698bb89a4bc9eb0bcb5bcbac4c4b8ccc7b7cbc6b6cac6b5c8c4b3c3c0afbdbbabb5b3a5adab9eaeac9fb9b5a7c2beafc8c3b3cdc7b7cec8b7cec8b7cec8b7cec8b7cdc8b7cec8b7cec8b7cdc7b6cbc5b4c5c0b0bcb8aab3b1a4aeaca0a9a79cb4b0a2beb9a9c0baa9bdb7a4bbb19abca785c19d67ca944bd28d31da881ee08511e2840de1840ce1840ce1840ce1840ce1840ce1840de1840fe08412'],
      [10.950, '577cad567cb1577eb25b82b46187b7698fb97598bc87a3bd9cafbcb0babac2c3b8cac6b6c9c5b5c9c5b4c3c0afbdbbabb6b4a5aeac9faeab9fb8b5a7c2beafc7c2b2cdc7b6cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6ccc6b5c6c0b0bcb8aab4b1a4afaca0a9a79cb3afa2beb8a8c2bcabc1bbaabfb7a4bdb096bea781c39c65cb9348d38d31da881ee08511e1840ce1840ce1840ce1840ce1840ce1840ce1840de28511e18414'],
      [10.960, '587dae597eb0597fb25b82b46187b76a8fb97698bc85a3be9aaebdaeb9bbbcbfb8c5c3b5c6c3b2c3c0b0bebbabb6b4a6aeac9fadab9eb7b4a6c1bdaec7c2b2cdc7b6cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc6b5c6c1b1bdb9aab4b1a4afaca0aaa89db2afa1bdb8a8c2bcabc2bcabc2bcabbfb8a6beb199c0a781c49d64cc9346d48c2eda881ddd8614e0840ee1840ce1840ce1840ce1840ce1840ce2840ee38512e48617'],
      [10.970, '5b7fad5c80ae5b80b15b82b45f87b7698fba7598bc87a3bd9aafbdacb8bababeb7c0c0b3bfbdaebebcacb7b5a6afad9facaa9eb7b3a6c1bdaec7c2b2ccc6b6cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc6b5c7c2b1bdb9abb4b2a5afada1aaa89db1aea1bcb7a8c2bcabc2bcabc2bcabc1bbaabfb9a9bdb29cbea884c39d67cb9448d48c2cd9871cdc8513df840fe1840de1840ce1840ce1840ce1840ce2850fe48614e68719'],
      [10.980, '5f81ab5c80ae5a80b25b83b55f87b7668dba7798bc88a4bc9baebbadb7b8babdb4bcbcafbcbaaab7b5a6afada0aba99db6b3a5c0bcadc6c1b2ccc6b5cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc6b5c7c2b2bebaabb4b2a5b0ada1aba89db1ada1bbb6a7c2bcabc2bcabc2bcabc2bcabc1bbaabeb7a5bbb19bbba887c19d68c99349d18c2fd8861bdd8512df840ee1840de1840ce1840ce1840ce1840de38510e58716e4871a'],
      [10.990, '6483a65b7fae597fb25b83b55f87b8698fba7798bc89a3bc9badbaabb5b6b6b9b0bcbaaab4b2a4b0aea0aba99cb5b2a5bfbcadc6c1b1cbc6b5cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc6b5c7c3b2bebbacb4b2a5b0ada1aba99db0ada0bbb6a7c2bcabc2bcabc2bcabc2bcabc2bcabc1baa9bfb7a3bcb097bca683bd9b67c89248d18b2ed8871dde8512e0840de1840de1840ce1840ce1840ce1840de38611e58717e4861b'],
      [11.000, '6583a65c80ae587fb25a82b56188b76b90b97899bb88a3bb99acb9a6b1b4b1b5aeb1b1a5acaa9eaaa89cb4b1a4bfbbacc5c1b1cbc5b5cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc6b5c8c3b3bfbbacb5b3a6b0aea2aba99eafaca0bab5a6c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaabfb8a4beb196bda782c19b65c98f41d28a2bda871cde8512e0840ee1840ce1840ce1840ce1840de2850ee48612e58618e5881d'],
      [11.010, '6282a85d81ae5980b25a82b56188b76b90b97999bb88a2bb95a9b8a2afb2a7adaaa7a9a1adaca0b3b1a4bebaacc5c0b1cbc5b5cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6ccc6b5c9c4b3bfbcadb6b4a6b0aea2aba99eaeac9fb9b5a6c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac1bba9c0b9a7beb39cbea986c29d68ca9246d58a26dc8719de8513e0840ee1840de1840ce1840ce1840de2850fe48613e58719e78c1e'],
      [11.020, '6282a95c80af5a81b25c83b46088b76a8fba7798bb849fb991a6b69ca9aea1a7a5a8aaa2b6b4a8bcb9acc5c0b1cac5b4cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7ccc6b5cac5b4c0bcadb6b4a7b0aea2acaa9eaeab9fb8b4a5c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac1baa9bfb8a6bcb4a0bbab8fc09e6ec9934ad38b2cdc8718de8511e0840ee0840de1840ce1840ce1840de2850fe58714e6891ae88e1e'],
      [11.030, '6583a65b80af5a80b25c83b46188b7688eba7395bb809db98ca2b396a3aaa2a8a5b3b3aac0bdafc3bfb1cac4b4cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7ccc6b5cbc5b4c1bdaeb7b5a7b1afa2acaa9eadaa9eb8b3a5c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbabc0baa9beb7a5bbb39fb9aa8fbd9d6ec6924ad18b2fd9871bde8511e0840ee1840ce1840ce1840ce1840de38510e58714e78a19e8901f'],
      [11.040, '6583a65c80ae587eb15b82b46087b6678db97094ba7d9ab78a9faf97a4a9abb0acbebbb0c6c1b3c9c4b4cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7ccc6b5cbc5b4c2bdaeb8b5a8b1afa3acaa9facaa9eb7b3a4c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbabc0baaabeb7a5bcb19bbca785bc9a68c59047d18a2bd8861bdd8512e0840de1840ce1840ce1840ce2840de48610e58714e78a1ae89020'],
      [11.050, '6382a85a7fb0587fb15880b35e85b6658bb97092b87d99b38ca0aea0abb0b4b7b2c0bfb4cac5b6cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7ccc6b5cbc5b4c3beaeb9b6a8b2afa3acab9faaa99db6b2a4c1bbaac2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbabc0baa9bfb8a6beb197bda782c19c65c89042d28826d98618de8510e0840de1840ce1840ce1840ce2850de48610e58715e78b1be79020'],
      [11.060, '5c80ae597fb0587fb25981b45b84b7638bb86f92b77d9ab393a6b3aab3b4b8bbb5c3c2b7cbc6b7ccc7b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc5b4c4bfafbab6a8b2b0a3adab9faaa89db5b1a3c0baaac2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaac0baa8c0b7a3bfb29abfa984c29e68c99348d38a29dc8513df850fe1850de1840ce1840ce1840ce2850de38610e58815e78c1ce89120'],
      [11.070, '5f81ab587eb2577fb35881b55c85b7638bb96e93b8819eb897aab8abb5b8bcbfb8c6c4b8cac6b7ccc7b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc5b4c4bfafbbb7a9b3b0a3aeaba0aaa89cb4b1a3bfbaa9c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1baa8c0b7a2beb298bdab8bc0a06ec8954ed18c30da871ae1850de1840ce1840ce1840ce1840ce2840de38610e58815e78c1be89120'],
      [11.080, '5f81ab587eb1567eb25880b45c85b5638bb87195bb83a0bb98acbaacb7babcc0b9c7c5b8ccc7b7ccc7b7cec8b7cec8b7cec8b7cec8b7cdc7b6cbc5b4c5c0b0bbb8a9b3b0a4aeaca0a9a79cb4b0a3bfb9a9c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bbaac0b7a3bdb299bdaa88bfa070c69551d08d34d9881edf8612e1840ce1840ce1840ce1840ce1840ce38610e58715e8891ae88e1e'],
      [11.090, '5c80ac577eb1557eb2567eb25a82b3658bb77396bb86a2bc9baebcaeb8bbbdc0b9c8c5b8ccc7b7cdc8b7cec8b7cec8b7cec8b7cdc7b6ccc6b5c6c0b0bcb8aab4b1a4afaca0a9a79cb3afa2beb9a9c2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaabeb8a7bdb29abea985c09f6dc7944ed08b30d9871ddf8511e1840ce1840ce1840ce1840ce1840de3850fe58714e78818e7891a'],
      [11.100, '5a7fae557db2557db1557db15a81b4648ab87496bb88a2bc9eb0bcb2babbc0c2b9c7c5b8ccc7b7cdc8b7cec8b7cec8b7cdc7b6ccc6b5c6c1b1bdb9aab4b1a4afaca0aaa89db2afa2bdb8a8c2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc0baaabeb7a6bdb19abda886c29e6ac9944bd38b2ddd8616e1850de1840ce1840ce1840ce1840ce1840de2850fe48713e68716e58718'],
      [11.110, '557db2547cb1547cb1577fb25b83b5628ab97396bc87a2bd9dafbdb4bcbbc2c3b9c9c6b8ccc7b7cdc8b7cec8b7cdc7b6ccc6b5c7c1b1bdb9abb4b1a5afada1aaa89db2aea1bcb7a8c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc0baa9beb6a2bdb198bea885c39e68cb944ad58c2dde8715e1840de1840ce1840ce1840ce1840ce1840de2850fe48611e58615e08418'],
      [11.120, '547cb1537bb0557db15880b35d85b6658cba6f95be85a2bf9cafbeb0babbc1c2b9cac7b8ccc7b7cdc8b7cdc7b6ccc6b5c8c2b2bebaabb5b2a5b0ada1aaa89db1aea1bcb7a7c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1baa9bfb6a2bfb095c0a782c39e68cb944ad48d2fda881ddf8510e1840ce1840ce1840ce1840ce1840ce2850fe48612e28515de8319'],
      [11.130, '537bb0547cb1567eb25981b45f86b7678dbb7497be84a3c19bafbeb0b9bbbfc1b9c9c6b8cdc8b7ccc7b6cbc6b5c8c3b2bfbaacb5b2a5b0ada1aba99db0ada0bbb6a7c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaabfb7a3bfb096c0a881c49e67ca9449d18d31d7881fdd8614e0840ee1840ce1840ce1840de1840de18611e28615df8518de851a'],
      [11.140, '547cb0557db1577fb35a81b45f86b7698eba7698bd88a4be9eb0bdb2bbbbc1c2b9cbc7b7cbc6b6cbc6b5c8c3b3bfbbacb6b3a6b0aea1aba99eafaca0bab5a6c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc0baa9beb8a5bdb199bea883c29e69c9944bd08c2fd7881fdd8614df8510e0850fe1840de08511e08612e08615e08618df861bdf861b'],
      [11.150, '557cb1567eb2587fb35b82b56087b7688dba7798bc8aa4bda0b1bcb7bdbac8c5b8cac6b6cac5b5c9c4b3c0bcadb7b3a6b1aea2aca99eafac9fb9b5a6c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaac0baa8beb7a4bbb19abba888c19e68c8944ad18d31d9881ddd8615de8716de8615df8614df8716df8718df8719de871bde871cdf871d'],
      [11.160, '5a7fae577eb2587fb35c83b56187b7698eba7699bc89a5bd9eb0bcb5bcbac4c3b7cac5b5c5c0b0c0bcadb7b4a7b1aea2acaa9eaeab9fb9b4a5c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1baa9bfb7a3bcb099bca783c09d66c99449d38d2fd98920db891ddc891ddc891cdd891cdd881bde881cde881dde881dde881edf881e'],
      [11.170, '5d80ab5a7faf587fb35c82b56288b76b90ba7799bc86a4be9bafbdafb9babebfb7c2c0b1bcb9aab7b5a7b1afa2acaa9eadaa9eb8b3a5c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabbfb9a6bdb198bda882c39d63cc9243d48d2ed78c2ad98c27da8b24db8b22db8a21dc8a20dd891fdd891fdd881fde881fdf891f'],
      [11.180, '6082aa5b80af5980b25b82b56188b76b90ba7799bc85a3be98aebdacb7bab6bab4b6b6acb2b1a5b1afa3acaa9facaa9eb7b3a4c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabbfbaaabcb49dc0a981c89c5ed09341d39037d58f33d78e2ed98d2ada8c28da8b25db8b24dc8a22dc8921dd8920de8920de891f'],
      [11.190, '5f81ab5a80b05980b35c83b55f87b8688fba7498bc86a3bd9aaebba9b5b7adb3aeaeafa6acaca1abaa9faba99eb6b2a4c1bbaac2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc0bbaabdb9a9bdb49dc4a77acb9c59cf974ad2933fd49138d69033d88e2fd98d2cd98c29da8b26db8a24dc8a23dc8921dd8920de891f'],
      [11.200, '5e81ac577eb25980b35b83b56088b7668eba7497bc87a3bc98abb9a1adb1a9ada7aaaba2a9a89daaa99db5b2a4bfbbaac1bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc0bbaabfb7a1c3ae8ac8a46fcc9e5dcf994ed29544d4933cd59136d78f32d88e2ed98d2bda8c28db8b26db8a24dc8a22dd8920dd891f'],
      [11.210, '5c80ae597fb1577eb25b82b45f87b7688eb97698bb87a2bb92a6b49ba8ada2a8a6a8a89eafaca0b4b1a3bfbaaac2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc1baa6c3b191c7a87acaa36acd9e5ccf9950d29646d4933ed59139d69034d78f30d88d2dd98c29da8b26db8a24dc8a22dc8920dc891f'],
      [11.220, '5d80ad5a7fb0587fb25981b45f87b76b8fb97898bb839eb78da2b297a5ab9ea6a4a9aba2b8b5a6bfb9a9c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bba7c4b497c6ad85c8a775cba165ce9d59d0994fd29646d39440d5923ad69035d78f31d88e2ed98c2ada8b27da8a24db8a22dc8920dc881e'],
      [11.230, '5d80ad5a7fb05980b25a82b45f87b76a8fba7596b9809bb58ba0b095a3aaa1a8a7b1b2a9bebbacc0bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bba9c4b59ac5af8ac7aa7ccaa56fcca062ce9c57d0994dd29646d39440d4923ad69036d78f32d78e2fd88c2bd98b27da8a24db8922db881fdb881e'],
      [11.240, '5e80ac597fb0597fb25b82b56087b7678db97294b97e9ab5899fb097a5aca9afacb8b8adbebaacc0bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac4b69dc5b18fc7ac82c9a774cba269cd9f5fcf9b54d0984cd29545d3933fd4923ad59036d68f32d78e2fd88c2bd98b27da8a24da8921db881fdb871d'],
      [11.250, '5e80ac587eb1587eb25a81b46188b7688eb97194b97d9bb68aa1b29cabb0afb5b0bab9adbfbbabc1bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc3b79fc5b292c6ad86c8a97acaa46ecca064cd9d5acf9a52d1974ad29544d3933ed49139d59035d68e31d78d2ed88c2ad98b27d98a24da8921da881eda871d'],
      [11.260, '5a7faf587eb1567db25a82b56088b8688fba7296ba7e9db88fa6b6a1afb4afb5b0bab9adc1bbabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc3b8a0c4b395c6ae89c7aa7ec9a673caa269cc9e5ece9b56cf994fd19648d29442d3923dd49138d58f34d68e31d78d2ed88c2ad98a26d98923da8820da871eda871c'],
      [11.270, '597eb0567db25880b45b84b7608aba6991bc7398bc81a0ba93a9b8a3b0b3b1b6afbab9adbfbbacc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc3b8a1c4b396c5af8cc6ab81c8a776caa36ccba063cd9d5bce9a52d0974cd19546d29340d3923bd49037d58f33d68e30d78d2dd88b29d88a25d98922d9881fda871dda861b'],
      [11.280, '577db1587fb45b83b65e87b9638dbd6994c0749abe82a1bd94a9b8a6b1b2b3b6afbab9adbfbbacc0bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2b8a2c3b498c4b08dc6ac83c7a879c9a46fcaa166cc9e5ecd9b56cf984fd09649d19443d2923ed39139d49035d58e32d68d2fd78c2cd88b28d88a24d98921d9871fd9861cda861a'],
      [11.290, '5980b25a82b65d86b8618bbb6591bf6a95c0719ac182a1bd94a9b7a5b1b2b3b6afbcb9adbfbbacc0bbabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2b9a3c3b499c4b08ec5ac84c6a87ac8a571c9a168cb9e60cc9c58ce9951cf974bd09545d29340d3913bd49037d48f34d58e30d68d2dd78c2ad78a27d88923d98820d9871ed9861bd9851a'],
      [11.300, '5b82b45d85b85f89ba638ebd6690be6a94c0749abf82a1bc95a9b7a6b0b2b4b6afbbb9adc0bbabc1bbabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2b9a4c2b49ac3b08fc4ac86c5a87cc7a573c8a26aca9f62cc9c5bcd9a54ce984dd09547d19442d2923ed39139d48f35d58e32d58d2fd68c2cd78b29d78a26d88922d88820d9871dd9861ad98519'],
      [11.310, '5d85b75f88ba628cbc628dbd658fbe6a93be7498bc83a0b998abb6a9b2b1b3b6afbbb9adbfbbabc1bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc1b9a5c1b49ac2af90c3ac86c4a87cc6a574c8a26bc99f63cb9c5ccc9a55ce984fcf9649d09444d1923fd2913bd39037d48e33d58d30d58c2dd68b2ad78a28d78924d88821d8871fd9861cd9851ad98518'],
      [11.320, '5f88b9628cbc628cbc628cbd638dbc678fbb7296ba84a0b998aab5abb3b1b6b7aebcbaacbfbbacc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc1b9a5c0b49bc0af90c2ab86c3a77cc5a474c7a16bc89f64ca9c5dcb9a56cd9850ce964acf9445d19340d2913cd39038d38f34d48e31d58d2ed68c2bd68b29d78a26d78923d88820d8871dd9861bd98519d98417'],
      [11.330, '628bbb628cbc628cbc618bbb618bba648cba7095bb819fba95a9b6a8b2b2b7b8aebdbaacc0bbacc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1b9a6bfb39bbeae91c0aa86c2a67cc4a474c6a16bc79e64c99c5dcb9a57cc9851ce964bcf9446d09341d1913dd29039d38f35d48e32d48d2fd58c2cd68b2ad68a27d78925d78822d8871fd8861cd9851ad98518d98417'],
      [11.340, '638cbb628cbb608abb5e87b95f87b7668dba6f95bd809fbc94a9b7a6b1b3b4b7afbebbacc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc0b9a7bcb29cbbac91bea986c0a57bc2a273c5a06bc79e64c89c5dca9956cc9851cd964bce9447cf9342d0913dd1903ad28f36d38e33d48d30d58c2dd58b2ad68a28d68926d78923d78820d8871ed8861bd98519d98417d98416'],
      [11.350, '648cb9628ab95d86b75a82b55f87b7668dba7296bb82a0bb95aab8a7b2b3b6b8afbdbaadc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabbfb9a8b8b19db4aa92baa685bea37ac1a171c39e69c69c62c89b5cc99956cb9750cc954bce9446cf9342d0913ed1903ad28f36d38e33d48d30d48c2dd58b2bd68a28d68a26d78924d78822d8871fd8861dd8851ad88518d98416d98315'],
      [11.360, '648bb65e86b55981b45b82b55d85b7668db97496ba84a0b998aab6acb4b2b8b8aec0bbacc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc0baa8b7b19eafa894b5a485baa077bf9e6ec29d67c59b60c7995ac99854ca964fcc954acd9446cf9241d0913dd1903ad28f36d28e33d38d30d48c2ed58b2bd58a29d68a26d68924d78822d78820d8871ed8861bd88519d88417d98315d98314'],
      [11.370, '6387b05980b35980b35a82b55f86b7678db97496ba85a0b899abb5acb3b1bebbacc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc0baa9b8b19fafa894b2a183b79d74bc9b6ac09a63c4995dc69858c89752ca954dcc9449cd9345ce9241cf913dd0903ad18f36d28e33d38d30d48c2ed48b2bd58a29d58a27d68924d68823d78821d7871fd8861dd8851ad88518d88416d88315d88313'],
      [11.380, '6284aa5a80b0587fb35a82b56087b7688eb97496ba84a0b997a9b6a9b2b2b9b8adc2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc1bcabc2bcabc1bbaab8b29fb0a995b1a080b6996dba9763bf975fc39759c59654c8954fca944bcb9347cd9243ce913fcf903cd08f39d18e36d28d33d38c30d38c2dd48b2bd58a29d58a27d68925d68823d78821d7871fd7871ed8861bd88519d88417d88315d88314d88213'],
      [11.390, '6283a95b80af587fb25a82b46087b66a8eb87597b983a0b994a8b7a5b0b3b3b6afbdbaadc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bcabc2bcabc2bcabb9b3a0b1aa96b09f7fb49466b99159be9357c29453c59450c8934cca9348cb9244cd9141ce903ecf8f3ad08f38d18e35d28d32d28c30d38b2dd48b2bd48a29d58927d68925d68823d78821d7871fd7871ed8861cd8851ad88518d88416d88315d88213d88212'],
      [11.400, '6082aa5a7faf5980b25a82b45f87b6698eb87596b9829fb992a8b8a3afb4b1b5b0bab9adc0bbacc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabbab4a1b2ab97b0a081b39466b88d52bd8f4ec2914cc5914ac89147ca9144cb9141cd903ece8f3bcf8f39d08e36d18d33d28c31d28c2fd38b2cd48a2ad48a28d58926d58924d68823d68821d7871fd7871ed7861cd8861bd88519d88417d88315d88314d88212d88111'],
      [11.410, '5d80ac597fb0587fb35b83b56087b7678db97395b9819eb992a7b7a4b0b4b2b6b0bbb9adc0bbacc1bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabbbb4a2b2ac97b0a183b29568b68c52bd8d4ac38e46c68f44c88f42ca8f40cc8f3dcd8f3bce8e39cf8e36d08d34d18c32d28c30d28b2ed38b2bd48a2ad48928d58926d58824d68822d68721d7871fd7871ed7861cd8861bd8851ad88418d88416d98314d88213d88111d78111'],
      [11.420, '5f81aa577db1587fb35b82b46087b6678db87094ba819eba92a7b8a3afb4b3b6afbdbaacc0bbabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabbbb5a2b3ac98b1a285b4976ab58c51be8c47c58c3fc88d3dca8d3ccb8d3bcd8d39ce8d37cf8d36d08d34d08c32d18c30d28b2ed28b2cd38a2ad38a29d48927d58925d58823d68822d68720d7871fd7861dd7861cd8861bd8851ad88518d88417d98315d98313d98212d88111d78010'],
      [11.430, '5d80ac587eb0577fb25a82b45f87b6678db97396bb809fbc92a7b8a3afb4b1b5b0bcb9adc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabbcb5a3b4ad99b2a487b7996bba8f51c18b42c78a38ca8b37cc8b35cd8c35ce8c34cf8c33cf8c32d08b30d18b2fd18b2ed28a2cd28a2bd38929d38927d48926d58824d58823d68721d68720d7871fd7861dd7861cd8851bd88519d88518d88417d98416d98314d98313d98211d88110d7800f'],
      [11.440, '5c7fad587fb0587fb35982b55e86b76890bb7499be83a0bc93a8b8a3afb4b0b5b0bab9adc0bbacc1bcabc2bcabc2bcabc2bcabc2bcabc2bcabbcb6a4b4ad99b2a489b89b6dbf9152c88c3ccf882ccf892cce8a2ecf8a2ed08a2ed08a2ed08a2ed18a2dd18a2cd28a2bd28a2ad28929d38927d38926d48825d58823d58722d68721d6871fd6861ed7861dd7861cd8851ad88519d88518d88417d98416d98314d98313d98212d98210d9810fd8800f'],
      [11.450, '5a7fae587fb15980b35a83b5618bbb6993c0759abf83a0bb94a8b7a4afb3b2b5b0bab9aebfbbacc0bbacc2bcabc2bcabc2bcabc2bcabbdb7a5b5ae9ab1a58bb89c6fbf9253cb8c39d68720d6871fd48824d28827d28929d28929d28929d28929d28929d28928d28928d38827d38825d38825d48823d58722d58721d68720d6861fd6861dd7861cd7861bd8851ad88519d88518d98417d98416d98415d98313da8312da8211da8210d9810fd9800e'],
      [11.460, '5b80ae587fb25981b45f89ba6692c06b95c17499be83a0ba94a8b7a4afb3b2b6b0bbbaadbfbbacc0bbacc2bcabc2bcabc2bcabbdb7a5b5af9bb1a68db89c71be9355ca8d3bd68720db8516d9861ad6871fd58721d48823d38825d38825d38825d38825d38825d38724d38723d48723d48722d48721d58720d6861fd6861ed6861dd7861cd7851bd8851ad88519d88518d98417d98416d98415d98314da8313da8311da8210db820fdb820edb810d'],
      [11.470, '5c81af5880b45e88ba6591c06894c16c94be7498bc83a0ba94a8b6a4afb3b2b6b0bcbaadc0bbacc2bcabc2bcabc2bcabbeb8a6b6af9cb0a68eb79d73be9357c98d3dd58822dc8515db8515da8617d8861ad7861dd5871fd48721d48722d38722d38722d38622d38621d48621d48620d4861fd5861fd6861ed6861dd7851cd7851bd7851ad88519d88518d88417d98416d98415d98415d98314da8313da8312db8310db820fdc820edd830dde820c'],
      [11.480, '5980b35e87b96490c06693c16691bf6a92bc7598bb849fb996a9b6a6b0b2b2b6b0bbb9adc1bbabc2bcabc2bcabbfb8a7b6b09cb0a790b79e75bd9459c88e3fd48824dc8514de8511dd8511db8514d98517d7851ad6861cd5861ed4861ed4861fd4861fd4851fd4851fd4851ed4851ed5851dd6851cd6851cd7851bd7851ad78519d88518d88418d88417d98416d98415d98414d98313da8313da8312db8311dc8310dc830edd830ddf830cda800c'],
      [11.490, '5d87b96490bf6693c1638ebe618cbc6890bb7396ba849fb997a9b6a9b2b2b3b6afbcb9adbfbbacc1bbabbfb9a7b7b09dafa892b69e77bd955bc88e40d48826dc8514de8410e0840cde840edc8411da8414d88517d68519d5851bd5851cd4841cd4841dd4841dd4841cd4841cd5851cd5851bd6851ad7851ad78519d88518d88418d88417d88416d98415d98415d98314d98313da8312da8312db8311dc8310dd830fde830edf840ddd820cd77f0d'],
      [11.500, '648fbf6693c1628dbd5f89ba618aba648dbb7295bb839fba96a9b6a7b0b3b6b7afbcbaadc0bbacbeb9a9b7b19eafa893b69f79bc955dc78e42d38928dc8515de8410e1840ce0840cdf830cdc830fda8413d88416d68417d58419d48319d4831ad4831ad4831ad4841ad5841ad5841ad68419d78419d78418d88417d88417d88416d98416d98415d98314d98313d98313da8312da8311db8311db8310dc830fde830edf840de0840cde820cd9800c'],
      [11.510, '6793c2628dbd5d87b85d86b75f87b7668cb97195bc829fbb96a8b7a7b0b3b4b6afbdbaacbab5a4b7b19fafa994b5a07bbc965fc68f44d2892adc8515de8411e1840ce1840ce0840cde830ddc830fd98312d88314d68316d58217d48217d48218d38218d48318d58318d58318d68318d78417d78417d88417d88416d98415d98415d98414d98314d98313d98312da8312da8311db8310db8310dc830fdd830edf830de0840ce1840ce0840cdc810c'],
      [11.520, '628dbd5d87b85b83b65981b45e85b5678cb87395ba84a0ba98a9b6a8b1b2b5b7aeb7b5a6b3ad9bafaa95b4a07dbb9761c58f46d18a2cdb8515de8411e0840de1840ce1840cdf830cdd830ddb820fd98211d78213d58114d48115d38116d38116d38116d48216d58216d68316d78316d78316d88415d98415d98415d98414d98314d98313d98312d98312d98211da8211da8210db8210dc830fdd830ede830de0840de1840ce1840ce0830cde820c'],
      [11.530, '5d87b95a83b65880b45980b35c83b4658bb77495b9859fb899aab5acb3b0b2b3a8afad9daea58db3a17fbb9763c49048d08a2ddb8516dd8511e0840de0840ce1840ce0840cdf830cdc820dda810fd88110d68011d48012d38013d28014d28014d38115d48115d68215d78315d88315d88314d98314d98314da8313da8313da8312d98312d98211d98211d98210da8210da820fdb820fdd830ede830ddf840de1840ce1840ce1840cdf830cdb800c'],
      [11.540, '5c84b4587fb4577eb35a81b45d84b5648bb77295b9839fb897aab5a7afacacac9faca590b59c74b99866c3904acf8a2fdb8516dd8512df840de0840ce0840ce0840cdf830cde820cdb810cd9800ed67f0fd47f10d27e11d17e12d17e12d27f13d38013d58113d78213d88213d98313d98313da8313da8312da8312da8312da8311d98211d98210d98210d98110d9810fdb820edc820edf830de0840de0840ce1840ce1840ce1840cdf830cda800c'],
      [11.550, '6083ad587eb0577fb35981b45f86b6658cb86e95bb7f9fba91a6b39ca6a6a5a496b29d77bb945ac1904dce8b31da8517dd8512df840de0840ce0840ce0840ce0840cdf830cde830cdb810dd77f0dd47d0ed17d0fcf7c10ce7c10d17e11d27e11d48012d78112d88212d98312da8312da8312db8311db8311db8311da8311da8210d98210d98110d8810fd8810fd8810edb820edf830de0840ce0840ce0840ce1840ce1840ce1840ce0830cdb810c'],
      [11.560, '6282a85b7faf577fb35a81b45f86b6668db86f95bb7b9dba8aa0ae97a09fa89a7eb6935fc58e41cc8b34d88519dd8412df840ee0840ce0840ce0840ce0840ce0840ce0840cde830cdb810cd77f0dd27c0dcd7a0ecb7a0ecd7b0fd07c10d37f10d68010d88111da8211db8311db8311db8311dc8310dc8310db8310db8210da820fd9810fd8810fd6800ed67f0ed7800eda810ddf830ce1840ce1840ce1840ce1840ce0840ce1840ce0840cdc820c'],
      [11.570, '6081aa597fb1587fb35a81b45e85b6658cb86f94b87b99b2899ca89c9787ac9165bd8b46ce8729d5841bdc8412df840ee0840ce0840ce0840ce0840ce0840ce0840ce0840cdf830cdb810cd67f0dd07b0dc9790dca790dcd7a0ed17c0fd67f0fd9810fda820fdb8310dc8310dc8310dc830fdc830fdc830fdc830fdb820fd9810ed8800ed57f0ed37e0ed47e0ed67f0dd9800dde830ce1840ce1840ce1840ce1840ce0840ce1840cdf830cdc820c'],
      [11.580, '5b7faf587eb1587fb35a81b45d85b6638bb76f91b47b96ae8d9493a18f6fb5894bc6842cd58115d98213df840ee1840ce1840ce0840ce0840ce0840ce0840ce0840cdf840cde830cdb810cd47e0dcd7b0dcc790dcb790dcf7a0dd57e0dda810edb820edd830edd830fdd830fdd840ede830ede830edd830edd830edc820ed9810ed47e0ed07c0dd07c0dd27d0dd47e0ddb810ce0830ce1840ce1840ce1840ce1840ce1840ce1840cde830cd9800c'],
      [11.590, '6081a9577eb1577fb35a82b45d86b5658ab56e90b37e92a1918f85a58a61bc8337cf7e16d88211dc830fe1840ce1840ce1840ce1840ce1840ce0840ce0840ce0840cdf840cdd830cd8800cd17d0dcf7b0dcf7a0dcf7b0dd47d0dda800cdd820dde830dde840ede840ede840edf840ddf840ddf840dde830dde830ddd820dd9800dd27d0dcc790dce7b0dd07c0dd7800dde830ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde830cd8800d'],
      [11.600, '6483a65b7fad577eb25981b45e85b4668ab3728eaa808f9a948d7ca98756bf812ed18118de830de0840ce1840ce1840ce1850ce1850ce1850ce1850ce0840ce0840ce0840cdd820cd8800cd47e0dd27c0dd17c0dd27c0dd67f0ddc820de0840ce0840de0840ddf840de0840de0840ce0840de0840de0840de0840cdf830cda810cd47d0dcf7c0dcd7b0dd37e0dd9820ddf840de1850ce1840ce1850ce2860de1850ce1840ce0840cdf830cdb820c'],
      [11.610, '6583a55c80ad587fb25980b35e84b36889ad768ca2858e8f978b74ac864ec18430d38419de850fe0840de1840ce1860ce2860de1860ce1850ce1850ce1850ce0840ce0840cdf830cdb820cd8800dd57e0dd17d0ed27d0ed7810edd840ee0860de1850ce1850ce1850de1850ce1850ce1840ce0840ce0840ce1840ce1840cdd820cd7800dd37e0dd17f0ed5800edb840edf870ee2880ee2870de2870de3890ee2870de1840ce0840cdf830cde830c'],
      [11.620, '6282a7597eb0587fb15980b26084af6b89a87b8c998f8d80a08c66b18848c4862ad5891adf8a13e28a10e2880de2880de2890ee2880de2870de1850ce1850ce1840ce0840ce0840cdf830cdb820dd6810fd27f0fd48210d98510de8910e28b0fe3890ee2860de2860de2870de3870de1850de0840ce0840ce1840ce1840cde840dd9820ed3810fd28110d78510de8910e28c10e38d10e48d0fe48d0fe48d0fe48b0fe2860de1840ce0840cdf830c'],
      [11.625, '6081a9587eb0577eb15980b16285ad6c89a7808d93948e7aa88e5cb88a3fc78726d88d1be28f13e48e11e48c0fe38a0ee38a0ee3890ee2870de1860ce1850ce1840ce0840ce0840ce0840cdb840ed58310d48311d78611da8811e08c11e48e10e48d0fe38a0ee3880de3890ee3890ee2860de0840ce0840ce1840ce0850dde850ed8830ed28210d08211d98912e08d12e38f11e59011e59011e69111e58f10e58d10e2870de1840ce0840cdd830d'],
    ]
    const rfCss = rfRows.map((r) => {
      const cols: string[] = []
      const s = r[1]
      for (let k = 0; k < s.length; k += 6) {
        cols.push(
          `rgb(${parseInt(s.slice(k, k + 2), 16)},${parseInt(s.slice(k + 2, k + 4), 16)},${parseInt(s.slice(k + 4, k + 6), 16)})`
        )
      }
      return cols
    })
    for (let j = 0; j < rfRows.length - 1; j += 1) {
      const v0 = rfRows[j][0]
      const v1 = rfRows[j + 1][0]
      const top = rfCss[j]
      const bot = rfCss[j + 1]
      for (let i = 0; i < rfUs.length - 1; i += 1) {
        const x0 = rfUs[i]
        const g = ctx.createLinearGradient(0, v0, 0, v1)
        g.addColorStop(0, top[i])
        g.addColorStop(1, bot[i])
        ctx.fillStyle = g
        ctx.fillRect(x0, v0, rfUs[i + 1] - x0 + 0.004, v1 - v0 + 0.002)
      }
    }
  }

  // pillTrayRight: folded cream ribbon/tag + wall/corner/floor surround
  // (U 8.222-8.912, V 10.436-11.84 in reference rect coords).
  // Sampled from the reference as a rect grid of anchors: pod sprites are
  // removed by inpainting and the chevron row is omitted (own waveRow draws it).
  // Each U-segment gets a vertical linear gradient per V-anchor interval.
  {
  const rfUs = [8.222, 8.24, 8.258, 8.275, 8.295, 8.315, 8.335, 8.355, 8.372, 8.388, 8.398, 8.408, 8.417, 8.424, 8.432, 8.44, 8.446, 8.452, 8.458, 8.464, 8.47, 8.476, 8.482, 8.49, 8.5, 8.51, 8.52, 8.53, 8.54, 8.55, 8.56, 8.57, 8.58, 8.59, 8.6, 8.61, 8.62, 8.63, 8.64, 8.65, 8.66, 8.67, 8.68, 8.69, 8.7, 8.71, 8.72, 8.73, 8.74, 8.75, 8.76, 8.77, 8.78, 8.795, 8.803, 8.81, 8.818, 8.825, 8.833, 8.842, 8.852, 8.864, 8.878, 8.895, 8.912]
  const rfRows: [number, string][] = [
    [10.436, '6995c96697cd6797ca6595cb6393ca6393c96394cb6393ca6392c76494ca6494ca6493ca6493ca6594ca6695ca6997c96a97c86b97c76b97c66e95bf7094b97194b77295b77197bc7297bc7496b87895b47895b37995b17a95af7895b27596b77596b77b95af7d94ab7b95ae7696b57596b77895b27b94ae7b95ae7696b67097c06f97c27695b57895b27497b97197be7396bb7695b57795b37895b27995af7795b37496b87395b87493b47692ae7892ac7893ae7595b57596b87995b17b95af6f98c2'],
    [10.440, '6797cd6798cc6897c86595c96392c76493c66393c96392c76391c56493c76493c86493c86492c76593c76794c76996c66c98c66c97c46e96be7294b67493b17593ae7794af7597b57497b97995b17d94ac7f94a97d95ab7e95a97c95ac7996b17d95ab8095a68294a38094a57d95aa7c95ad7d95ac8194a48194a47c95ad7398bd7597b87d95ab7f95a77a96af7398bc7796b47b95ae7e94a97e94a87d95aa7b95ae7895b17993ad7992a97a91a67c91a47d92a67c94aa7b95ad7f94a78194a57398bb'],
    [10.445, '6797cd6998c96897c76693c56390c36593c36492c56491c36390c26391c46491c56591c56491c46591c36793c36995c36c96c27097be7494b37792aa7991a57c91a27e93a27d95a87a97b08095a78494a188939a87949c8395a18195a48295a387949c89949989949888949a86949c85949f85949e8a93968a939685949f7b96af7e96aa86949c87949a8395a17b97b07e96aa8294a487939b88939a8395a28095a68093a380919e81909a81909a82909983919b84929c8493a088939a8993987c97ae'],
    [10.450, '6898cb6998c76896c56592c1628ebf6591c06390c1638fbf638fbf638fc1638fc2648fc1648fc06590bf6791c06993bf6c95be7394b27a92a57d909c808f9685909287919286939885959e88949b8e939192928a91928b8a949887959c8c939391928c92928a91938c90938d90938e8e939091928d9492879492888e939088949b8a949790928b9292898e939188959b85959f8b939592928a9292898c949286949b889193888f8e898e8a8a8e8b898f8d8b908e8d918e8d929092928b939289899599'],
    [10.455, '6998ca6997c56894c26590be618bbb638ebc638ebd628cbc638dbc628dbd628dbe638dbd638dbc648ebc6690bc6992bc6f92b37691a87d8f9a838c8c8b8d85908d81928f8092908491928a90938e9a917f9e90779c917a95928691938d9791829c907b9c917a9a927d9a927e99917f99917f9c907b9f90769e90779991809692859791819c90799e90779a917e95928691938d9792829d90789e90779892808e928a908e82918c7d928c7a938c7b928d7d948e7f968f7f98907e9d90799d9179969283'],
    [10.460, '6998c96996c36692bf638dba5f88b6628bb8628bb96089b8628bb9618bba618aba628bb9638bb9648db9668eb96c90b47390aa7a8f9f818d918c8b80978a719c8b6c9f8c6c9f8e709e90759f9076a78f6aab8e63a88e66a190729d9179a39070a78f6aa78f69a5906ca3906fa3906fa48f6da78f69a98e65a98e65a58f6ca39070a48f6da88e66ab8e62a78f69a290719f9176a4906eab8e63aa8e63a5906c988e77988b709a8a6c9c89699d8a6a9d8b6c9e8d6f9f8e70a38e6da88f68a98f66a3906f'],
    [10.465, '6a98c96894c1648fbb618ab75d84b26087b46088b55f87b46088b56088b66088b66088b6628ab6638bb6668cb66f8eac768ea37d8d97878c88938a76a18963ab8855ac8a57ac8c5cab8d61ad8e60b58c54b88c4eb68c51af8e5cac8e62af8e5db28d58b28d57b08e5bae8e5eae8e5faf8e5cb28d58b38d55b58c52b18d59ae8d5caf8d5ab48c54b98b4bb38d55ae8e5dad8e60b28d58b88c4db88c4db28d55a48b61a1885ea4875aa68757a78757a7895ba88b5faa8c5faf8d5bb28d57b58d52af8d5c'],
    [10.470, '6997c86793bf628cb85f86b35b81ae5d84b15e85b15d83b15e85b25e85b35f85b35f86b36188b46289b4698baf728da6798d9c828c8f8e8b7e9a8a6ca78859b38748b98843b98a47b88b4db98b4cc18a41c78936c58939bc8b47b88c4eba8b4bbe8b45be8b44ba8c4ab88c4eb88c4dba8c4abc8b48bd8b45bf8b43bc8b47b98c4bba8b4abe8b43c38a3cc08a41bb8b49b98c4cbd8b45c78935c78934be8a41b0884dad864baf8447b18444b18547b1874bb2894eb58a4eba8b4abc8b47be8b45ba8b4a'],
    [10.475, '6996c76691be6089b55d83b0597daa5b80ad5c82ae5b80ae5c82af5d83b05d82af5e84b16086b26388b16c8baa758da17d8d97888c86948a75a18963ad8851b78743c28636c68833c3893bc4893bca8831d58620d28724c78935c38a3cc48a3aca8931c88934c48a3ac28a3ec28b3ec58a3ac68938c78936c68938c58a38c38a3bc38a3bc78934c98931cc882dc58938c3893bc78935d18726d7861ac9872fbb863cb9843bba8235bc8132bb8337bb853bbb873fbe893fc48939c68937c58a39c48a3a'],
    [10.480, '6895c66590bd5e85b15b7fad587ba85a7eaa5b7fac5a7eab5b80ad5c80ad5c80ad5d83af5f84b06587ac6e8aa6788c9d838c8e8e8b7e9a8a6da7895bb1874cbb863ec58630d18622cc872ccd882cd28724dc8514dc8514d18726cc882ecd882cd38722d28725ce882bca8931ca8931ce882acf8828d08727cc882dcb882ecc882dcc882dce882ad08728d38722cf8729cc882dd08727d98519df840ed38620c5852ec3832dc48127c57f22c58127c4832bc38531c68732ce882ad08827cc882fcd882c'],
    [10.485, '6895c6658fbb5d83b0597caa5779a7587ba8597daa587ba85a7eab5b7eab5b7fac5c81ad6184ad6787a9708aa37c8b96888b87948b76a08a65aa8855b48646be8538c9852ad18521d48620d48621d8861ae1840ce1840cd98619d48722d48721d8861bdb8516d6861dd18726d18726d48720d98619d6861ed28724d18726d28723d48720d38721d5861fd6861dd6861cd48621d7861cdf840ee0840ddc8413cd8422cb8222ca801fcb7f1bce7f18cc811fcb8426cd8627d48620d8861ad18725d28724'],
    [10.490, '6895c5658eba5d82af587aa85778a65779a6587ca8587aa7597ca95a7daa5b7eab5b7fab6284aa6887a7718aa17f8a908b8a81988a70a4895ead874fb78540c28431c98428d1841fd98518d98518de8511e1840ce1840cdf840fd98518da8518db8516df840fdc8514d7861cd6861dda8618e1840cdb8516d7861cd5861ed7861cd98618d88619da8517d98519d98518d98518dc8514e0840de0840de1840cd48319d18119ce8019ce7e16d27e10d28015d1821cd3841ed98518de8512d6861dd7861d'],
    [10.495, '6894c4658db95d82ae5779a75678a65779a6587aa75779a6587aa7597ca95a7daa5c80aa6384a96987a774899c828a8c8e8a7d9a896ca68759b08548ba8439c3832dc98325d1831cd98415dd8512e1840ce1840ce1840ce1840cde8511dd8513de8511e1840ce1840cdc8515db8516de8511e1840cdf840fdb8516d98618db8616dc8513dd8512dc8514db8515db8514dd8412e0840de0840de1840ce1840cda8312d38014d07e14d07d11d27d0fd67f0ed58114d78417de8511e0840eda8517db8517'],
    [10.500, '6894c3658db95d81ae5779a75678a65779a6577aa75779a65779a6597ba8597ca95d80a96384a96a87a67688998389898f897a9a8869a68656b38442bd8233c3812aca8121d28119da8313df840ee1840ce1840ce1840ce1840ce1840ddf8410e0840ee1840ce1840cdf840fde8511e1840ce1840ce1840cde8511dc8513dd8512de8510e1840cde8410dd8512dd8412df840fe1840ce1840ce1840ce0840cdc820dd47f11d07d11d07c0fd17c0fd57e0ed9810edb8312e0840ee0840ede8512dd8513'],
    [10.510, '6893c3648db85d81ae5779a85677a65778a65779a65779a65779a6587aa75a7ca75e7fa86583a66c86a27688988488878f87779a8565a68353b18241bb8030c57e20cc7d17d58013de830fe1840ce1840ce1840ce1840ce1840ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840ee0840ee1840ce1840ce1840ce0840ee0840ee1840ce1840ce1840ce1840ce0840cd87f0dd07c0ecc7a0ecb790fcc790ed27c0edb810de1840ce1840de1840de1840ce0840e'],
    [10.530, '6894c4638cb95c80ae5779a75678a65779a65779a65779a65779a65779a6587aa75c7da96381a66b84a07686968186878c8577978365a28253ae8042bb8133c78226d2831bdd8411e1840ce1840ce1840ce1840ce2880ce48c0de48e0de48e0de38c0de1860ce1850ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde830cd57e0dcf7b0ec8770ecb790ed37d0ddf830ce0840ce1840ce1840ce1840ce1840ce1840c'],
    [10.550, '6894c4638bb75d81ad587aa85678a65779a65779a65779a65779a6587aa7597ba85d7fab6284ad6788ad738aa0808a8e8b897d998767a88552b6843ec4842dcb8221d18219d68111dc820ee0830ce2880ce5900de7960eea9e0feca30fea9f0fe8990ee6930de48d0de2870ce1850ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0830cdd820cd77f0dd37d0dd27c0ed47d0dd57e0dd8800ddd820ce1840ce1840ce1840ce1840ce1840c'],
    [10.570, '6995c4648cb85c80ad587aa85678a65778a65779a65779a65779a65779a6587aa75c7ea96383a86a86a675899b8389878f87739c855ea8834bb2813abc7f2bc57e20cd7f18d78010de850ce38d0de7970eeca410f1b212f2b412f1b111efac11eda610eba00fe99a0ee6940ee48e0de2880ce1850ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840ce0830cdc820cd57d0dd07b0ecc790ec6770fc9780ed27d0dd9800dde830ce1840ce1840ce1840ce1840c'],
    [10.590, '6996c4648bb75c80ad577aa85678a65779a65779a65779a65779a6587aa7597ca85c7ea96284aa6988aa758b9e838a898e8877998562a6824db37f39bf7e27c87f1fd08219d88714e18f10e89c10eeaa11f1b212f3b712f4bb13f5bd13f4ba12f1b412efad11eda710eba10fe99b0ee7950ee58f0de3890ce1850ce1850ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840cde830cdb810dd67e0dd27c0dd07b0ed07b0ed27c0dd67f0ddd820ce1840ce1840ce1840ce1840ce1840c'],
    [10.610, '6996c4638cb85b7fac587aa85678a65779a65779a65779a65779a6587aa7597ba75e7fa86484a86b88a7738ca47f8d97898b8496866ba28354b08241bc8231c88324d38619dc8b12e39310e89d0feca510f0af11f2b512f3b712f3b912f4bb13f5bd13f4bb13f2b512f0af11eea810eba20fe99c0ee7960ee5900de38a0de1850ce1850ce1850ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cd67e0dd17c0ecf7b0ecd7a0ecf7b0ed37d0dd8800ddd820ce1840ce1840ce1840ce1840c'],
    [10.630, '6a96c5658eba5c81ae5678a75678a65779a65779a65779a65779a6587aa65a7ca75d7ea86182a96a85a47587988286868d8575998361a6804ab37d33c07e24cb801ad48313dc880ee28d0ee5910ee5960fe69d0feaa510eead11f1b412f0b613f0b813f1b913f3bc13f4bc13f2b612f0b011eeaa10eca30fea9d0fe8970ee4910de28b0de1850ce1850ce1850ce1840ce1840cdf830cdd820ddc820dd9800dd07c0dcc790ec9780ecb790ecd7a0ed07c0dd8800ddf830cde820cdd820ce1840cdf830c'],
    [10.650, '6894c3638bb8577aa75678a65678a65779a65779a65678a65779a65779a7597ba85f7ea76682a46d85a077879781898c8c887c988568a58353b2823fbf812ccb811ed58214e0840dd8830ed2820ed5860edc8c0ee0930fe29a10e4a111e5a812e6af13e9b313edb613f1b913f3bc13f5bd13f3b712f0b111edaa11e8a310e39b10e0950fdf8f0ee08a0de1850cd8800dd07d0dd07c0dd57e0dda800dd47d0dcb790ec8770ec6760ec8770ecf7b0dd77f0dda800dd47d0dce7a0ed37d0dd77f0dd37d0d'],
    [10.670, '6995c3648cb85b7fac5678a65678a65678a65678a65779a65678a65879a75a7ba7617fa46983a07287997e898d8a8a7e928a729c8863a68450b2813cc07f29c87f1ecc7e18cb7b12c5770fc1750fc97b0fd1820ed6860ed6890fd38b10d79310dd9c11e4a611ebb012f0b612f2b812f3ba13f4bc13f3bd13efb713e9af12e3a712e0a011df9a10de940fd78c0fcc820fc5790ec4750ecc7a0ed07c0ed07b0ec7760fc9780ecd7a0ed27d0ed37d0dd07b0ecb780ecb790ecc790ece7a0ed17c0ecb780e'],
    [10.690, '6894c5648cb95c80ad5779a75678a65779a65678a65779a65778a65b7ba26983997589918390888b948190957c9592749e9066a88d55b28a46bb8838c5862ace841dd48114d67f0fd37d0ed27d0dd37e0dd77f0ddb830ddb850dd9870ed7890edc8e0ee5990feaa110eda911f1b112f2b612f2b712f1b913efba13efbb14edb613eab012e9aa11e7a411e49d10dd9510d88c0fd5860ed6810dda800dd9800dd47e0dd37d0ed27d0ed27d0dd27d0dd17c0dcf7b0ecf7b0ed27c0dd67e0dd77f0dd37d0d'],
    [10.705, '6894c4648bb85c80ac5678a65678a65779a65779a65879a55b7aa375888d839083979c75a4a36ba19d6ba19868a49563a9945cae9355b7924ac08f3bc68b2ecc8823d2861ad88412dc820ddc820cdd820ce0830ce1840ce1840cdf860cdf890de28d0de4900ee7950eea9d0feca410efac11f1b312f1b612f1b713f1b913f2bb13f3bd13f0b612edb012eaa811e79f10e4970fe18f0ee18a0de2860ce1840cda810dd77f0dd57e0dd47e0dd57e0dd67f0dd67e0dd77f0dda800de0830cdc810cdb810c'],
    [10.720, '6993c2658db85d81ae5779a75677a65778a65879a55e7ca178898a8d94799a9b71a4a068a79d64a89a61aa975caf9555b4944fb99347be913ec38f34c88d29ce8b20d38919d98712dd860ee0850ce1840ce1840ce1840ce1840ce1840ce1850ce2880de48c0de58f0ee6910ee8980feba010eda710f0af11f2b512f2b712f3b912f4bb13f5bd13f2b712edac11eaa110e7970ee5900de38a0ce1850cdf830cd8800dd27c0ece7a0ecc790ecf7b0ed47e0dda800ddd820de0840ce1840ce1840ce0840c'],
    [10.735, '6894c3648cb85d81ad577aa75577a65879a5617e9f72869188907e9697739d986da29867a79761ab965bb09554b5944cba9245be913dc38f34c88e2ccd8d25d28c1cd88b14dd8b0fe28b0de38a0de2870ce1850ce1840ce1840ce1840ce1840ce1840ce2870ce38a0de48d0de5900ee6930ee99b0feca210eeaa11f1b112f2b612f3b812f1b412efaf11eca610e8980fe58f0de3890de1840ce0830cde820cd47d0dcb790ec6770fc7770ecb790ed27d0ddb810de1840ce1840ce1840ce1840ce1840c'],
    [10.750, '6894c4638cb85c81ac5779a7597aa5607da16c83987e8b888d917c9895719e956aa59563aa955cae9456b4934eb99246be923fc29139c69133cb902cd08f25d48f20d98f1be09015e48f0fe48e0de48b0de3890ce2870ce1840ce1840ce1840ce1840ce1840ce1850ce2880de38b0de48e0de6910ee7960eea9e0feda510efab11efad11eea910ea9f0fe7950ee48d0de2870ce1840ce0840cdf830cdd820cd57e0dd07c0ecd7a0ecd7a0ed27d0ddb810ce0840ce0840ce1840ce1840ce1840ce1840c'],
    [10.765, '6794c3638cb75d81ad5b7ca7617fa46a839d778891858e849192799b946ea29467a89460ad9459b29453b7934bbc9344c0923ec49239c89234cc922fd0922ad49225d89221dc921ce09116e39112e58f0de48d0de38a0de2880ce2860ce1840ce1840ce1840ce1840ce1840ce2860ce3890de48c0de58f0ee6920ee8980fea9d0fea9d0fe8990fe6910ee38b0de1850ce1840ce1840ce1840cdf830cdd820dd67f0dd27c0dcf7b0dd07c0dd47e0dd8800ddc820ce0840ce1840ce1840ce1840ce1840c'],
    [10.780, '6895c4648cb76083ad6382a86984a17287987e8b8d8b90819592779f936ca49465aa945eb09457b49451b9944bbe9444c29440c5943bc99437cd9532d0952ed3952bd69527da9522dd951de19418e39313e5910fe58e0de48c0de38a0de2870ce1850ce1840ce1840ce1840ce1840ce1840ce2870ce38a0de48d0de5900ee6920ee6910ee48d0de3880de1840ce1840ce1840ce1840ce1840ce0840cdc820cd47e0dcf7b0dca780ec7760eca780ece7a0dd77f0dde830ce1840ce1840ce1840ce1840c'],
    [10.795, '6a96c4658ab66687ad6986a770889f798b95848e8a8f917f989375a1946ba79464ad955db29557b69552bb964cbf9647c39643c6973fc9973bcc9837cf9833d29830d5992cd99928dd9a22e19b1ce49a17e79a12e8970ee6910de48d0de48b0de3890de2870de1840ce1840ce1840ce1840ce1840de1850ce2880de38a0de48c0de38a0de2860ce0840de0840ee0840ee2850de2850de0840edd830eda820ed47d0dd17b0ece7a0ecb780ecd790ed27c0ddb810cdf830ce1840ce1840ce1840ce1840c'],
    [10.806, '6992c0688cb56989ad6d89a6748a9d7d8d93878f8992927e9b9374a3946aa99564ae965db39657b79753bb974ec09849c39845c69942c9993ecc9a3bcf9b37d29c34d59c30d99d2cdd9f26e2a11fe9a416eca410ea9f0fe8980ee6920ee58e0de38c0ee18a10e08710e1850de2850de0850fdf8510e0850fe1850de2870de2880de2860de0850fde8510de8511df8612e08611e08510de8511db8412d88213d67f10d47d0ed27c0ed37e10d68011db8310dd830de0840cdf830cde830de0840ce0840c'],
    [10.812, '6890be698cb56b8aac6f8aa5778b9c7f8e9289908893927d9c9474a4956aa99664af965eb39758b79854bc984fc0994bc39a47c69a44c99b40cc9c3dcf9d39d29e36d59f33d9a02edea228e4a520eba916eea911eca310ea9c0fe7970ee5910ee28e11e08c13df8a14e08812e1850edf8611de8613dd8614df8611e2860ee2860ee0850fdd8513dd8513dd8615de8616de8716de8616dd8513da8516d78417d58115d57f10d58011d78213d98414dc8412de8410e0840cdc820ddb810dde830ce0840c'],
    [10.820, '698fbc6a8cb36e8bab728ba4798c9b828f918b918794937d9d9473a5966aaa9665af975fb4985ab89955bc9951c09b4dc39b49c69c46c99d43cc9e40cf9f3cd2a039d5a236daa431dfa72ae6ab22ecaf19efad13eea810eba210e99c10e59712e09117dd8f1add8e1cde8c1ade8918dd8616da871bd9881ddb881adf8714e2860fdc8717d9871ad9881ddb871bdb881cdb891fda881ed9881ed8871dd5871fd3851ed4851dd7851ada8618db8617dc8616de8613dc8310d8800ed57f0ed9810de0850d'],
    [10.830, '6a8fba6d8db2708caa758da27c8e9a8490908d928796947d9e9574a6966bab9766b09861b4995bb89a58bc9b54c09c50c39d4dc69f4ac9a047cca144cfa240d2a43dd6a63adba935e2ae2de8b225eeb61df0b517f0af13eea911eaa413e49e18df981dda9526d99429d9932ad89029d68d28d28a2ad18b2dd38c2ed88c28d88a23d48923d18a2bd18c2fd48c2fd68c2bd68c2cd48d30d28d30d28d30d38c2ed18c30d28c2fd48c2dd78a24da881ddb871adb8516d98312d37e10cc7a10d37d0ed57f0f'],
    [10.840, '6c8fb86f8eb0738da9788ea17e8f998691908f938697947d9f9674a7976cab9867b09a62b49b5eb89c5bbc9d57c09f53c3a050c6a14ec9a34bcca448cfa645d3a842d6aa3edcae39e3b432ecbd28f1c121f2bd1cf1b718eeb116e9ab19e4a51edea226d99f2fd59d3bd49b3ed39a3fd09741cc9342c89247c99349cd9548cd9444cb913fc89043c89249cb954bce9548ce9344cc9345cb9448cb9449cc9347cb9345cc9243ce903cd18d33d48b2bd8871fd98417d68113d07d11c97810cc7a0fd07c0f'],
    [10.850, '6d8fb6718eaf758ea77a8fa080909888928f90938699957da09775a7996eac9a69b09b65b59c61b89e5ebc9f5bc0a157c3a255c6a452c9a650cca84dcfaa4ad3ad48d7af44dcb33fe4bb38eec52ff4ca25f3c521f2be1eeeb81de9b21fe3ae27deab2fd9a93cd5a749d1a654cfa55acca25cc89f61c39d66c19f6cc5a26bc7a167c69e64c29b64c09d6ac3a06dc7a16ac8a066c69d62c39d65c39d66c39c63c3995bc59652c7934bcb9040cf8c34d38927d6841ad58012d07c10cb790fce7a0fd27d0f'],
    [10.860, '6f8fb5728fad778fa67c909f82919789928f91948799967ea09877a79a70ac9b6cb09c68b49e64b89f62bba15fbfa35cc2a55ac5a757c8a855ccab53cfae50d3b04ed7b44bdcb948e5c141ecc73af1ca32f5cc27f3c623efbf23eabb26e4b72ddeb53dd9b34dd4b15bd0b069ccb073c9ae7bc5ab80c3ab83c3ad88c2b08ec5ae88c5ac84c3aa84bfab8abfae91c3b08ec5ae88c4ab83bea883b9a481b9a37ebb9d6ebd9964c19556c79146cb8d39d0892bd4851dd58012d37e0fd07c0ed67f0ed67f0e'],
    [10.870, '7090b3748fac7990a57d909f8492978b938f9295879a977fa19978a79b72ac9c6fb09e6bb4a068b7a165bba363bfa661c2a75fc5a95dc8ac5bcbae59cfb157d3b456d6b754dcbd52e3c350e8c84cedcb43f1cc35f5cc28f2c726edc229e6bf38debd4dd8bd62d3bb73cfba81ccb88bc8b797c6b79ac5b79bc5b89dc6b99ec7bba3c7b89dc5b79cc3b79fc2bba8c4bfafc7bba2c6b89cbbaf95b3ab97afa893b2a180b89c6ebe975dc4924bcb8e3ad1892ad5851bd78213d57f0ed7800ddb810ddc810d'],
    [10.880, '7290b27690ab7a90a57f919e8592978c94909396889a9881a19a7aa79c75ab9d72af9f6fb3a16cb6a36abaa568bea766c1aa65c4ac64c7ae63cab161ceb460d2b75fd5bb5edabf5ee0c561e6ca60e9cb52edcb44f1cb37f4cc29efc831e7c546dfc35dd7c377d1c48fcec199cbbfa3c9bea8c8bfaac8c0adc8bfaac9c0abcac0abcac1adc9c0acc7c0aec7c3b3cac5b4cec8b6c2baa7b7b1a0b0ad9daaa99caea287b59d74bb9864c4934ccc8e38d58924d98618db8310db810dde830cde830cdd820d'],
    [10.890, '7390b17791aa7b91a480929e8693978c95909396899a9882a09b7da79d78ab9f75afa172b2a371b5a56fb9a76dbdaa6cc0ac6bc3ae6ac6b16ac9b36bccb66bd0ba6ad3bd6bd8c16eddc770e2c96ce5ca61e9cb53edcb46eecb3eedcb44e6c956dcc774d4c68fd1c7a0cfc7afccc5b2cbc3b0cac4b2cbc4b3cbc5b3ccc4b1ccc4b1ccc4b2ccc5b4cbc5b5cbc6b6cec8b7c5c1b0bbb9a9b3b1a2aeac9faaa99cada38bb39e78bc9962c6934ace8e36d68a24de8613df840ddf830ce0840ce1840cdf830c'],
    [10.900, '7491b07891aa7d92a481929e8794988d959193978a9a9984a09b7fa69e7baaa079aea277b1a475b4a674b8a974bcab73beae72c1b073c4b373c7b573cbb875cdbb78d1be7bd5c37dd9c680ddc97ce1ca70e5ca62e8cb58e7cb58e6cb5de0ca72d8c98dd2c89fcfc8aecec8b7cec8b7cdc7b5ccc6b5cdc6b5cdc7b6cdc7b6cdc7b5cdc6b5cdc7b6cdc7b7cec8b7c6c1b1bcb9aab5b3a5b1afa2acab9faeaa9ab2a487b89f73c0985dca9345d18e33d98a20df8714e1850ee1840ce1840ce1840ce0840c'],
    [10.910, '7591af7991a97d92a482939e8794988d969293978c999a879f9c82a59f7fa8a17daca37bb0a57bb3a87ab6aa7abaad7abdaf7bbfb27bc2b47cc5b77ec8ba81cbbd84cec087d1c391d5c796d9c98dddc97fe0ca73e2ca6de2ca6ddeca7ad8c98ed4c99fd0c8adcec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c7c2b2bdbaaab5b3a5b1afa2adaca0afaea1b1ad9db9a887bfa273c59a5cce923fd68d2bdb891edd8716df8510e1840ce1840ce1840ce1840c'],
    [10.920, '7691ae7a92a97e93a482939f8795998d969393988e999a899e9d85a4a083a7a281aba481aea780b1a980b4ab81b8ae82bab083bdb384c0b587c3b889c6bb8cc9be90cbc196cec4a0d1c8a7d5c89cd9c98fdbc987dcca80dcca83d8c98fd4c99fd1c8adcec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c7c2b2bdbaabb5b4a5b1b0a2adaca0afaea1b2b0a2b5b2a2bdad8fc0a477c59b5fce9342d58d2dda891edc8616df8511e0840de1840ce1840ce1840c'],
    [10.940, '7892ae7b93a97f93a48394a087959b8c9796919992969b8e9b9e8ca0a18ba3a38ba6a58ba9a88cacaa8dafac8fb2af91b5b293b8b496bbb799beba9dc1bca2c4bfa6c8c2aaccc6aed0c8afd0c8add1c8acd2c8a7d3c8a5d2c8a6d1c8adcec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c9c4b3bfbbacb6b4a5b2b0a3adaca0afaea1b2b0a2b6b3a4bcb7a6beb7a3b7ab91b5a280bd9a65c79248cf8c34d68924dc8617df850fe1840de1840ce1840ce1840c'],
    [10.960, '7893ae7b93aa7f94a68295a286969e8a979a8f9997939b95979e949ba1949ea395a0a596a3a798a5aa9aa8ac9dabafa0aeb2a3b1b4a7b4b7aab9bbaebdbeb1c2c1b5c7c4b8cbc7b7cec8b7cfc8b5cfc8b4cfc8b4cfc8b5cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cac5b4c0bdadb7b5a6b2b1a3aeada1afaea1b2b0a2b6b3a4bcb8a8c1bbaac0baa8bfb7a4bdab8abfa274c49a5dcc9142d48a2adb871bdf8613e1840de1840ce1840ce1840ce1840c'],
    [10.980, '7893af7b93ab7e94a88195a58496a188979e8b999c8e9b9b929d9b949f9d96a19e98a3a19aa6a39ca7a69eaaaaa1adaea3afb1a6b2b5abb6b8b2bababbbfbac2c2b9c7c5b8cac6b8cdc8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cbc6b5c2beaeb8b5a6b3b1a4afada1afada1b1b0a2b5b2a4bbb7a8c2bcabc2bcabc2bcaac0b9a7beb6a1bdac8cbea47ac39c63ca9449d18e34d98920df8613e1840ce1840ce1840ce1840ce1840c'],
    [11.000, '7893b07a94ad7c94aa7f95a88196a58496a38698a18899a18a9ba28c9da58d9ea78ea0aa8fa2ad90a3b090a5b58fa7ba93aabd9eb0bca9b6bbb3bbbabbbfb9c1c2b9c7c5b8ccc7b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cdc7b6c3bfafb9b7a7b4b2a4afaea1aeada1b1afa2b4b2a4bbb7a7c1bbaac2bcabc2bcabc2bcabc1bbaabfbaa8beb5a0bfaa86c1a272c39a5ec89146ce8b31d68720dc8515e0850fe1840ce1840ce1840ce1840c'],
    [11.020, '7793b27894b07a94ad7c94ab7e95a97f95a78096a68196a78197a88198ab8299ae819ab1819cb4819db783a0ba89a5bc91a9bd9cb0bca9b6bbb4bcbac0c1b8c5c3b8c8c5b8cbc6b8cdc7b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c4c0b0bab8a8b4b2a4b0afa2aeada0b0afa2b3b1a3bab6a7c0bbaac2bcabc2bcabc2bcabc2bcabc2bcabc1bbaac1b9a6bfb49dbeab89c0a376c39c62c9944bcf8e37d78923e08611e1840ce1840ce1840ce1840ce1840c'],
    [11.040, '7593b57693b37793b07893ae7993ac7a93ab7993ab7892ab7792ad7592b07391b27292b57092b87094ba7498bd80a0be8ba7be98aebda6b5bcb2bbbabcc0b9c4c4b9c8c5b8cbc7b7cdc8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c6c1b1bcb9aab5b3a5b0afa2aeaca0b0afa2b3b1a3b9b5a6bfbaaac2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbabbfbaaabeb6a3bdab8abfa377c29c62c79349cd8d35d58925db8617df8510e1840ce1840ce1840ce1840c'],
    [11.060, '7393b87393b67493b47492b27491b07390ae718eae6e8caf6a8ab06789b36388b46086b66289b7688eb97396bb82a0bc90a9bc9fb1bcaebabbbac0bac3c3b9c8c5b8cbc7b8ccc7b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c7c2b2bdbaabb5b4a5b1b0a2adaca0b0aea1b2b0a3b8b5a6beb9a9c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc1bbaabfb9a8bdb6a3bcaa8ac0a274c49b5fcb9448d18e34d78922dc8513df840ee1840ce1840ce1840ce1840c'],
    [11.080, '7093bb7092b97091b77090b56e8eb26c8cb16789b06184b15c82b25a80b35980b45d85b6638ab86b90ba7598bc82a1bf8ea8be9bafbda7b5bcb2bbbbbcbfbac3c3b9c9c6b8cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7cec8b7c8c3b3bfbbacb6b4a5b2b0a3adaca0afaea1b2b0a2b7b4a5bdb9a9c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc0b8a3c0ab88c1a374c59c60cb9448d08f37d58a27da871bdf8511e1840ce1840ce1840ce1840c'],
    [11.100, '6d92be6d92bc6c90b96b8eb7688bb46487b25e83b2577eb2577eb2587fb35a81b45d85b66289b86a8fb97698bb84a1bc8fa7bd9baebca8b5bcb5bcbabdc0b9c3c3b8c7c5b8ccc7b7cdc8b7cec8b7cec8b7cec8b7cac5b4c0bcadb7b5a6b2b1a3aeada1afaea1b2b0a2b6b3a5bdb8a8c2bcabc2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac2bcabc2bcabc2bcabc2bbaac2bbaac2baa8c1b9a4c0b8a3bdb4a0baad93bea379c29b63c9944bcf8f39d68a26dc8617e08510e1840ce1840ce1840ce1840c'],
    [11.110, '6c92c06b91bd6a8fba688cb76488b46084b25980b2577eb2577eb2587fb25a81b45d85b6648ab86a8fb97597bb83a0bc8fa7bc9baebca7b5bbb2bbbabdc0b9c6c5b8cac6b7ccc7b7cec8b7cec8b7cec8b7cbc5b4c1bdadb7b5a6b3b1a3aeada1afaea1b1b0a2b6b3a4bcb8a8c2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac2bba9c2bba9c2bbaac2bcabc2bba8c2baa6c2b9a4c1b7a1c1b59dbfb299bcaf96bca784bca178c29a62ca9349d08e37d78a26dd8718e2850de1840ce1840ce1840ce1840c'],
    [11.120, '6b92c26a91bf688ebb658ab76186b45c81b2577eb2577eb2577eb2577eb25880b35d85b5648ab86b90b97698bb82a0bd8ea7bd9aaebda5b4bcb0bababbbfb9c3c3b8c9c6b7cdc8b7cec8b7cec8b7cbc6b5c1beaeb7b5a6b3b1a4afada1afada1b1b0a2b5b3a4bcb7a8c2bcabc2bcabc2bcabc2bcabc2bcabc2bcaac2bba8c1baa7c1baa7c2baa7c2b9a5c2b8a3c2b7a0c1b59cc1b398c0b093bfad8ebea986bfa073c29c65c69757cc9143d28e33d98a24df8716e08510e1840ce1840ce1840ce1840c'],
    [11.130, '6993c46891c0668dbb6288b75d82b3597fb2577eb2577eb2577eb2577fb35880b45c84b6638ab86b90ba7698bc83a1bd8ea7bd99aebda5b4bcb0b9bbb9bebac0c2b9c7c5b8ccc7b7cec8b7ccc6b5c2beaeb8b6a7b3b2a4afaea1aeada1b1afa2b5b2a4bbb7a7c2bcabc2bcabc2bcabc2bcabc2bcabc2bbaac1baa8c1b9a6c1b8a4c1b8a3c1b7a2c1b69fc1b59cc1b398c1b194c1af8fc0ac8ac1a882c1a477c49c63c79755cb9348d0903ad58d2ddb891edd8717df8510e0840de1840ce1840ce1840c'],
    [11.140, '6893c66791c1648cbb5e85b6597fb2577eb2577eb2577eb2577eb2577fb35981b45c84b66289b96a90bb7598bc83a1bd8fa7bd9aaebda6b4bcb1babbbabfb9c2c3b8c7c5b8cbc7b7cdc7b6c3bfafb9b6a7b3b2a4afaea1aeada1b1afa2b4b2a4bbb7a7c1bbabc2bcabc2bcabc2bcaac2bbaac2bba9c1baa7c1b8a5c1b7a2c1b6a1c1b59ec1b49cc1b399c1b195c1b091c1ad8cc1ab86c2a77fc2a476c49f6bc89856cc944acf913fd48e31d88b26da881ddc8615de8410df840ee0840ce1840ce0830c'],
    [11.150, '6894c76690c1628aba5b81b4587eb2577eb2577eb2577eb2577eb2587fb35981b45d85b6628ab9688fbb7598bc83a1bd8fa7bd9baebca7b5bbb3bbbabdc0b9c4c4b8c9c6b8cdc7b7c3bfafb9b7a8b4b2a4afaea1aeada1b1afa2b4b2a3bab6a7c1bbaac2bcabc2bcabc2bbaac1baa9c1baa8c1b9a6c0b7a3c0b6a1c0b59fc0b49cc0b39ac1b296c1b092c1ae8fc1ac89c2aa84c2a77dc3a375c4a06bc79c60cb954dce9242d28f37d58c2cd78a25d9871cdb8515dd8410de830edf830cdf830cde820c'],
    [11.160, '6896c96590c15e87b85980b3577eb2577eb2577eb2577eb2577eb2577eb25981b45d85b6648bb96b91bb7598bc84a1bd90a8bc9dafbba8b6bbb3bbbabcbfb9c6c4b8cbc6b6c4bfb0bab7a8b4b2a4b0aea2aeada0b1afa2b3b1a3bab6a7c0bbaac2bcabc2bcabc2bbaac1baa8c0b9a6c0b8a4c0b6a2c0b5a0c0b49dc0b39ac0b297c0b094c1af90c1ad8cc1ab87c2a982c2a67cc3a374c5a06bc69c62c99956cd9345d0903bd28e33d58b2bd78923d8871cda8516dc8311dc820edc820ddc810cdb810d'],
    [11.170, '6897ca6590c15c84b7587fb3577eb2577eb2577eb2577eb2577eb2577fb35880b45c84b6648bb96b91ba7899bc87a3bc93aabc9eb0bba9b6bbb3bbbabdbfb9bebeb5bdbbb0b9b7a9b4b2a4b0afa2adada0b0afa2b3b1a3b9b6a6c0baaac2bcabc2bcabc2bbaac0baa8c0b8a6bfb7a3bfb6a1bfb49ebfb39cbfb299bfb196c0af93c0ae8fc0ac8bc1aa86c2a880c2a67ac3a373c4a06cc69d63c89a59cb964fcf913ed18e36d38c30d58a28d68823d7861dd98417d98212d9810ed9800dd87f0dd67e0d'],
    [11.180, '6997ca638ec05b84b7577eb2577eb2577eb2577eb2577eb2577eb2577fb35981b45c84b6628ab96c91ba7899bc87a2bc92a9bc9eafbcaab6bbb1b9b9b3b8b4b3b6afb2b3aab1b1a6afaea2adaca0b0afa2b3b1a3b9b5a6bfbaaac1bbaac1bbaac1baa9c0b9a7bfb7a5bfb6a3beb5a0beb39dbeb29bbeb198bfb095bfae91bfad8dc0ab89c1a985c1a77fc2a57ac3a373c4a06cc69d64c79a5bca9752cc9449cf8f3ad18d33d38b2cd48926d58722d6851cd68317d68113d57f0fd57e0dd37d0dd07b0e'],
    [11.190, '6896ca628dbf5c84b7587fb3577eb2577eb2577eb2577eb2577eb2587fb35981b45d85b6638ab96a90bb7698bc84a1bd8fa7bd9aaebca2b0b8a8b1b3abb1aeacb0a9acafa7acaea3abaca1afaea2b3b1a3b8b5a6bfbaa9c1bbaac0baa9c0b9a8bfb8a6beb7a4beb5a2bdb49fbdb29dbdb19abdb097beaf94bead90bfac8cbfaa88c0a884c1a77fc2a579c3a273c4a06dc59d65c79b5dc99855cb954ccd9243d08e37d18c30d28a2bd38825d48620d4841cd38117d17e12cf7b0ed27c0dcd7a0ec9770e'],
    [11.200, '6796c9628dbe5b85b75880b4577eb2577eb2577eb2577eb2577eb2577eb25980b45d85b6638ab9698fbb7296bd7f9fbe89a4bc93a7b89aaab3a0abaea4acaaa8aca7aaaca4aaaba1aeaea2b2b0a3b8b5a6beb9a9c1bbaac0baa9bfb8a8beb7a6bdb6a4bcb4a1bcb39fbcb29cbcb099bcaf96bdae93bdac90beab8cbea988bfa883c0a67ec1a479c2a273c3a06dc59d66c69b5fc89857ca964fcc9347cd903fd08c33d18a2dd28928d38723d3851fd3831ad18016cc7b11ce7a0ed67e0dcb780eca780e'],
    [11.210, '6897c9628ebf5c85b75980b4577eb2577eb2577eb2577eb2577eb2577eb2587fb35c83b56289b8688eba7195bd7c9cbb86a0b890a4b497a7b09ca8aca0a9a9a4aaa5a7aba3adaea2b2b0a3b8b4a5beb9a9c1bbaabfb9a9beb8a7bdb6a6bcb5a4bbb3a1bbb29fbbb19cbbaf99bbae96bcad92bcab8fbdaa8bbda887bea783bfa57ec0a379c1a273c29f6dc49d67c59b60c79959c99652ca944acc9143ce8f3bd08b30d1892bd28826d28622d3841dd28219d07e14cd7b10d77f0ddb810dce7a0ed27c0e'],
    [11.220, '6998c9638fc05c85b85880b3577eb2577eb2577eb2577eb2577eb2577eb2587fb35980b46087b8668cba7194bb7d9bb9879fb68fa2b295a5ae9aa6aa9fa8a7a4aaa6a9aca5afafa4b7b4a5beb9a9c1bbabbfb9a9bdb7a8bbb6a5bab4a3bab3a1b9b19fb9b09cbaae99baad96baac92bbaa8fbba98bbca887bda683bea57ebfa379c0a174c29f6ec39d68c49b62c6995bc89754c9944dcb9246cd903ece8d38d08a2dd18828d28724d28520d3831cd38218d27f13d7800fe1840ce0840cd87f0ddd820d'],
    [11.230, '6897c9638fc05c85b7577fb2577eb2577eb2577eb2577eb2577eb2577eb2587fb35a82b65d85b8658cba7093bb7b9ab9829db68aa0b291a3ae9aa6aaa1aaa8a7aca7acafa6b3b3a7bcb8a9c1bbabbeb9a9bbb7a8bab5a6b9b3a4b8b2a1b8b09fb8af9cb8ae99b8ac96b9ab92b9aa8fbaa88bbba787bca583bda47ebea279bfa174c19f6fc29d69c39b63c5995cc79756c8954fca9348cc9041cd8e3bcf8c34d1892bd28726d28622d3841ed4831ad58216da8211df830de1840ce1840cdf830cdf830c'],
    [11.240, '6796c9628ebf5c84b6587fb3577eb2577eb2577eb2577eb2577eb2577eb25980b45b83b66088b9658dbc6c93be7698bb7d9bb8849eb48fa3b199a7aea2abababafa8b2b3a9bab7aac0bbabbdb9aabab6a8b9b4a6b7b2a4b6b1a2b6af9fb6ae9cb6ad99b6ab96b7aa93b8a98fb9a78bb9a687baa583bca37ebda27abea075bf9f6fc19d6ac29b64c4995ec69758c79551c9934bcb9144cc8f3ece8d37cf8b31d18828d28724d38520d4841cd58318d98314de840fe1840ce1840ce1840ce1840ce1840c'],
    [11.250, '6897c9638ebf5b82b55880b3577eb2577eb2577eb2577eb2577eb2587fb35980b45c84b66189b9668ebc6b93bd7096be799bbb85a0b790a4b49aa9b0a5aeaeafb3acb8b7acc0bbacbcb8abb8b6a9b7b4a7b5b2a5b4b0a2b4ae9fb4ad9db4ac9ab4aa96b5a993b6a88fb7a78bb8a587b9a483baa37fbba17abda075be9e70c09d6bc19b65c3995fc59759c69553c8944dca9247cb9041cd8e3ace8c34d08a2fd28726d38622d4851ed6841ad88416db8412de840fe0840de1840ce1840ce1840ce1840c'],
    [11.260, '6b99c9648fbf5c84b65880b3577eb2577eb2577eb2577eb2577eb2587fb35981b45b83b6618aba668ebc6b93bd7599bd7e9dbb88a2b993a7b5a0adb2acb3b0b7b7aebcbaadb9b8acb7b5aab4b3a8b3b1a6b2afa3b2ada0b1ac9db2ab9ab2a997b3a893b4a790b5a68cb6a488b7a384b9a27fbaa17bbc9f76bd9e71bf9c6cc09b66c29961c3975bc59655c7944fc99249ca9043cc8e3dcd8d37cf8b31d0892cd28724d48520d5851cd78418d98415db8311dd830edf830ce0840ce1840ce1840ce1840c'],
    [11.270, '6b99c96691c05c86b7587fb3577eb2577eb2577eb2577eb2577eb2577fb35881b55c86b8618cbb6690bd6f96bd7a9cbc82a1bb8ea6b89dadb5acb4b1b8b9afb7b8aeb5b6adb3b4acb1b2a9b0b0a7afaea4afaca1aeab9eafa99bb0a898b1a794b2a690b3a58db4a489b5a284b7a180b8a07cba9f77bc9d72bd9c6dbf9a67c19962c2975cc49657c69451c7924bc99145cb8f3fcc8d3ace8b34cf8a2ed18829d38622d4851ed6841ad88416d98313db8210dd820ddf830ce1840ce1840ce1840ce1840c'],
    [11.280, '6998ca6591bf5c85b7587fb3577eb2577eb2577eb2577eb2577eb2577fb45b84b7608bbb6590bd6a94be7299bf7d9fbd88a4bb94a9b8a2b0b4adb4b1b0b5afb1b4aeafb3adadb1abacaea8abaca6acaba2aba99faca89cada799aea695afa591b0a48eb2a389b3a285b5a181b79f7cb89e78ba9d73bc9c6ebe9a69bf9963c1975ec39658c59453c6934dc89147ca8f42cb8e3ccd8c37cf8a31d0892cd18727d48520d5841cd68419d78315d88212da820fdc820de0840ce1840ce1840ce1840ce1840c'],
    [11.290, '6897ca638fbe5b83b6587fb3577eb2577eb2577eb2577eb2567fb35983b65f89ba648fbd6893be6d96bf749bbf7ea0be89a5bb96aab89eaeb5a5b0b3a9b1b1aab1afa9afada8adaaa7aba7a7a9a4a8a8a1a9a79daaa69aaba596aca492aea38fb0a28ab1a186b3a082b59f7db79e79b89c74ba9b6fbc9a6abe9965c0975fc2965ac49454c5934fc79149c99044cb8e3ecc8d39ce8b33cf8a2ed18829d28724d4851dd5841ad58317d68214d78111d8810fda810dde830ce1840ce1840ce1840ce1840c'],
    [11.300, '6896c8638fbe5a81b5577eb2577eb2577eb2577eb2577eb2567fb45e89ba628ebd6591be6994bf6e97be769abd7f9fbc89a4bb94a9b89dadb6a4afb3a4aeb1a3acaea3abaca2a9a9a3a8a6a4a6a2a5a59fa6a49ba8a397a9a294aba290ada18cafa087b19f83b39e7eb59d7ab79c75b99b70bb9a6bbd9866bf9761c1965bc29456c49350c6914bc89046ca8e40cb8d3bcd8c36ce8a30d0892cd18727d28622d4841cd58318d58215d48013d37f10d47e0ed8800ddd820de0840ce1840ce1840ce1840c'],
    [11.310, '6997c76590bf5c84b7577eb2577eb2577eb2577eb2567fb35a84b7628ebd638fbe6591bf6892bd6c93bb7496ba809eb98ba3b896a9b79fadb59facb29daaaf9da8ad9da6ab9ea5a89fa4a4a1a3a0a2a39da4a299a6a195a8a091aaa08dac9f89ae9e84b09d80b39c7bb59b76b79a71b9996cbb9867bd9762bf965dc19457c39352c5924dc79047c98f42cb8d3dcc8c38ce8b33cf892ed18829d28624d38520d4831ad48217d48014d37f11d27d0fd37d0ed8800ddd820de0830ce1840ce1840ce1840c'],
    [11.320, '6997c96692c15d86b8587fb3577eb2577eb2577eb2567fb45f8abb628ebd648fbd648ebc658db9678db87395b9809db98ba3b890a5b593a5b395a5b096a4ae97a3ab98a3a999a2a69ca1a29ea19ea0a09aa2a096a49f93a79e8ea99e8aac9d86ae9c81b09b7cb39b78b59a73b7996eb99869bc9663be955ec09459c29354c4924ec69049c88f44ca8e3fcc8c39cd8b34cf8a30d0882bd18726d28622d3841ed48218d38115d37f13d27e10d37e0fd67f0eda810ddd820ce0830cdf830ce1840ce1840c'],
    [11.330, '6897ca6590c15d86b8587fb3577eb2577eb2567fb35b85b8628ebd628dbc618bba6088b76389b66a8eb87395b97e9bb9839db6889fb48b9fb18e9fae90a0ac93a0aa949fa7969fa4999fa09c9e9c9e9e98a19e94a49d90a69d8ca99c87ab9b83ae9b7eb09a79b39974b5986fb8976aba9665bc9560bf945ac19355c39250c5904bc78f45c98e40cb8d3bcc8b36ce8a31d0892dd18828d28624d38520d4831bd48116d38014d37e12d27e10d37e0fd67f0dda810dde820cdd820cdd820dde830cdf830c'],
    [11.340, '6997cb648fc05c84b7587fb3577eb2577eb2567fb4608bbb628dbc5f89ba5b84b65c83b4638ab76a8fb87294b87a97b67e99b4839ab2869baf899cac8c9caa8e9ca8919ca5949ca2979c9e9a9c9a9d9c96a09c92a39b8da69b89a89a84ab9a7fae997bb19876b39871b6976cb89666bb9561bd945cc09357c29251c4904cc68f47c88e42ca8d3dcc8c38ce8b33cf892ed1882ad28725d38521d4841dd48319d48014d37f12d27e10d17d0fd37d0ed77f0ddb810ddb810dda800dd87f0dd9800ddb810d'],
    [11.350, '6896ca648fbf5c84b7587fb3577eb2567fb35a84b7628ebd618cbc5b83b65880b35b83b56189b7698eb77192b67895b47c96b28097af8398ad8698aa8999a88c99a58e9aa3929aa0959a9c999a989c9a939f9a8fa29a8ba59986a89981ab987cae9877b19772b4966db69568b99563bc945dbe9358c19253c3904dc58f48c78e43c98d3ecb8c39cd8b34cf8a30d0892bd28727d38623d4851fd5831bd58217d47f12d37e10d37d0ed37d0ed57e0dd9800dd9800dd77f0dd47d0ed17c0ed77f0dd67f0d'],
    [11.360, '6896c9648fbf5d85b8587fb3577eb2567fb45f8bbb618dbc5d87b8577eb25880b45b84b56189b7688db77091b67693b37a94b07e95ad8195ab8496a88797a68a97a38d98a190989e94989a9899959b99919f988ca29888a59883a9987eac9779af9674b2966fb59569b79464ba935fbd9259bf9154c2904fc48f4ac68e45c98d40cb8c3bcd8b36ce8a31d0892dd18828d38724d48620d5841cd68318d68215d47e10d47d0dd47d0dd57e0dd77f0dd87f0dd57d0ed27c0ecc790ecd7a0ed67e0ed17c0e'],
    [11.370, '6895c9648fbf5d85b8587fb3577eb35a84b7628ebd618cbc5981b4567db25780b35c84b56388b6698db66f8fb47590b07991ad7c92ab8093a98394a68695a48995a18c969f8f969c9397979797939b978f9f978aa29785a69780a9967bac9676af9571b3956bb69466b89360bb925bbe9156c19050c38f4bc68e46c88d41ca8c3ccc8b37ce8a32d0892ed1882ad38725d48621d5851dd78419d78316d88112d67e0dd47d0dd47d0dd57e0dd77f0dd87f0dd57e0ec9780ec3750fd07b0ed47d0ece7a0e'],
    [11.380, '6896c9638ebf5c84b7577eb2567fb45e8aba618dbc5c85b8567db2557db2567eb35c83b46287b5688ab36e8cb0748ead7890ab7c91a97f92a78293a48693a288949f8b949d8f959a9395959796919b968c9f9687a39682a6957daa9578ad9572b0946db49368b79362ba925dbd9157c09052c28f4cc58e47c78d42c98d3dcc8c38ce8b33cf8a2fd1892bd38826d48722d6861ed7851bd88417da8313db820fd9800dd77f0dd67e0dd9800ddc810ddc810dd57e0dc9780ec9780ed67e0dd47d0dcf7a0e'],
    [11.390, '6897c9638ebf5b83b6577eb25982b6628ebd618cbc587fb4567db2567db2577fb35a81b46285b26888b06e8bae748dab788ea97c90a77f91a58291a28592a088939e8b939b8f949893949397958e9b958a9f9584a3957fa7947aab9474ae946fb29369b59264b8925ebb9159be9053c18f4ec48e48c68e43c98d3ecb8c39cd8b35cf8a30d1892cd38827d48723d6861fd7851cd98418da8414dd8311de830edb810dda810cdb810cde820ce0840cdf830cd87f0dd37d0dd57e0dd9800dd87f0dd37d0e'],
    [11.400, '6795c9628dbf5a82b5567eb35d88b9618dbc5d86b8567db2567db2567eb2587fb35d82b26385b06987ae6f8aac758ca9788ea77c8fa57f90a38291a185919e88929c8b92998f939693939198948c9c9487a09482a4947ca89477ac9371af936bb39266b69160ba915abd9055c08f4fc38e4ac68e44c88d3fca8c3acd8b35cf8a31d1892cd38828d48724d68720d8861dd98519db8416dc8412de840fde830ddd820cdc820cdc820cdb810cdb810cdd820cdf830cdc810cdc810cde820cdd820cda800d'],
    [11.410, '6795c8618cbd5b84b75982b6618dbc618cbc5880b4567db2567db2567db2597fb25e81b16585af6a87ad708aaa758ca8798da67c8ea4808fa283909f86919d89919a8b92978f929394938f9893899d9384a1937fa59379a99373ad926eb19268b59162b8915cbc9056bf8f50c28e4bc58e45c78d40ca8c3bcc8b36cf8a32d1892dd38829d48825d68721d8861dd9851adb8516dc8413de8410df840edf830cdc820cda810cd57e0cd17c0dd07b0dd67e0ddd820ce1840cdf830ce0840ce1840cdf830c'],
    [11.420, '6795c8628dbe5b85b85e89ba618dbc5e87b9567db2567db2567db2567db2587eb25f82b06785ad6d88ac718aa9768ca77a8da57d8ea3808fa083909e86909b8991988c919590929195928c9992879e9282a2927ca69276ab9270af926ab39164b7905eba9058be8f52c18e4cc48d46c78d41c98c3ccc8b37ce8a32d1892ed38929d48825d68721d8861eda861adb8517dd8514de8411df840ee1840cdf830cdb810cd27d0dc9780dc3750ecb790ed27d0dd9800dde830ce1840ce1840ce1840ce1840c'],
    [11.430, '6997c9638ebf5e89ba628fbd618cbc5981b5567db2567db2567db2567db25a7fb16383af6a86ad6e88ab738ba9778ca67a8da47e8ea1818f9f848f9c8790998a90968d919491918f96918a9a92849f927fa49279a89272ad916cb19166b59060b99059bc8f53c08e4dc38d47c68d42c98c3dcc8b38ce8a33d08a2ed3892ad58826d68722d8871eda861bdb8517dd8514de8511df840fe1840ce0830cde820cd57e0dcc790dc6760ec8770eca780ed17c0ed87f0dde820ce0840ce1840ce1840ce1840c'],
    [11.440, '6a98cb638fc0628fbe628ebd5e88b9567db2567db2567db2567db2597fb25e82b16685af6b88ad708aab748ca9788da57b8da37f8ea0828f9d858f9b8890988b90958e909292918d9791889c9182a1917ca59175aa916faf9168b39062b78f5bbb8f55bf8e4ec28d48c68d43c98c3dcb8b38ce8a33d08a2fd3892ad58826d78722d8871fda861bdc8618dd8515df8512df840fe1840de1840ce0830cdd810cd17c0dce7a0dce7a0dcf7b0ed17c0ed47d0eda800dde820ce1840ce1840ce1840ce1840c'],
    [11.450, '6797ca6592c26593c0628dbc5982b5567db2567db2567db2567db25b81b36184b26888b06d8aae718bab758ca8798da57c8ea27f8e9f828e9c858f99898f968c90938f909093908b9891859d917fa39178a89172ac906bb19064b58f5dba8f56be8e50c18d49c58d43c88c3ecb8b38ce8a33d08a2fd3892ad58826d78822d9871edb861bdc8618de8515df8512e0840fe1840de1840ce1840cdf830cdb810cd47e0dd47d0dd47e0dd37d0dd37d0dd67e0ddb800ddf830ce1840ce1840ce1840ce1840c'],
    [11.460, '6797c96795c46491bf5f89ba557cb1567db2567db2567db2587fb35c84b46387b46a8bb26f8cae728cab768da87a8da47d8da1808e9e838e9b868f988a8f948d909190908e9590899a91839f917ca59175aa906eaf9067b48f5fb88f58bd8e51c18d4ac48c44c88c3ecb8b39ce8a33d08a2fd3892ad58826d78822d9871edb861bdd8618df8514e08512e0850fe1840de1840ce1840ce1840ce0830cdc810cd9800dd9800dd57e0dd27c0ed27c0ed57e0dda800ddf830ce1840ce1840ce1840ce1840c'],
    [11.470, '6899ca6796c5628ebd5a83b6557cb2567db2567db2567db25981b56087b6668bb66c8cb2708cae738dab778da77b8da37e8da0818e9c848e99888f968b8f938e908f92908c9790879c9180a29179a79071ad906ab28f62b78f5abb8e53c08d4cc48c45c78c3fcb8b39ce8a33d18a2ed3892ad58826d78822d9871edb861bdd8617e08514e18511e1850fe1840de1840ce1840ce1840ce1840ce1840ce0830cdc820cd67f0dd27c0dce7a0ed07b0ed47d0dd8800dde830ce1840ce1840ce1840ce1840c'],
    [11.480, '699acb6694c45f8abb557cb2557cb2567db2567db2577fb45b84b7628ab8688cb66d8db2718cae738caa778ca67b8ca17f8d9e828e9b858e98898f958d8f9190908e94908a9991849f917da59175aa906db09065b58f5cba8e54bf8d4dc38c45c78c3fcb8b39ce8a33d1892ed48929d68825d88821da871edc861ade8617e08614e28511e2850fe1840de1840ce1840ce1840ce1840ce1840ce1840ce1840cd9800dd37d0dcf7b0ecf7b0ed07b0dd27d0dda810ce0840ce1840ce1840ce1840ce1840c'],
    [11.490, '6a9acc6492c25c85b8557db2557cb2567db2567db25981b55d87b9648cb9698db76d8db2708bac738ba9778ba47c8ca07f8d9d838e9a878f978b8f938f909092908c9691889b9182a1917aa89071ad9068b38f5fb98e57be8d4ec38c46c78b3fcb8b38ce8a32d1892dd48929d68824d88720da871ddc861ade8616e08613e28510e2850fe1840de1840ce1840ce1840ce1840ce1840ce1840ce1840cdf830cd47e0dd07b0dd07b0dcf7b0ed27c0dd77f0ddf830ce1840ce1840ce1840ce1840ce1840c'],
    [11.500, '6998cb628fc05981b5547cb2557cb2567db2577fb45b84b75f8bbb668ebb6a8eb86c8bb06f89aa738aa7788ba47d8ca0818d9d858e9a898f968d909391918f95918a9991869e927fa59176ab916db18f63b78e59bd8d50c28c47c78b3fcb8b38cf8a32d2892cd58927d78823d9871fdb871cdc8619de8615e08513e18510e2850ee1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce0840cdd820cd47e0dd17c0dce7a0ed17c0ed57e0ddb810dde820ce0840ce1840ce1840ce1840ce1840c'],
    [11.510, '6797ca628dbe577fb4537bb1557cb2567db25881b55d88ba628dbc688ebc688ab56987ad6e88a97389a6788ba37e8da0838f9d87909a8b919690919294928e9892899c9284a2927ba89172af9067b58f5cbc8e51c28c48c78b3fcc8a37d08a30d3892bd68826d88822da871edc871add8617de8614e08512e1850fe2850ee1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cde830cd67e0dd27c0ed27c0ed47d0dd87f0dd9800dda800ddd820de1840ce1840ce1840ce1840c'],
    [11.520, '6897c9638ebe5780b4537bb1557cb2577fb35a84b75f8bbc648ebe6489b76485b16886ac6e87a97289a6798ca4808fa085909d8a919a8e929693939297948d9b9487a09381a59379ad916cb48f5fba8e54c18c49c78b3fcc8a37d1892fd48929d78824da8820db871cdd8718de8615df8513e08511e1840fe1840de1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cde830cd77f0dd37d0dd37d0dd47e0dd47d0dd47d0ed67e0ddc810de0830ce1840ce1840ce1840c'],
    [11.530, '6997c96490bf5983b6537cb1557cb25881b55d87ba628dbd638cbd5e84b46183b06685ac6e88a9758ba87c8ea58391a288939f8d949b9295979695919b958b9f9585a3947fa99373b19065b98e57c08d4ac78b3ecd8a35d2892dd58827d98822dc871ddd871adf8616e08613e18511e1850fe1840ee1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0830cdd820dd47e0dd17c0ecf7b0ece7b0ece7a0ed07b0ed87f0dde820ce0830ce1840ce1840ce1840c'],
    [11.540, '6997ca6692c25a83b7557db3567eb35a83b75f8bbc648ebf5e87b95a81b35d81b06484ad6d89ac768daa8092a88795a58c97a291989e9598999998939e978ca39682a89478ae926bb68f5bbf8d4bc78b3ece8a33d4892ad88823db871edd871ae08717e28614e18612e2850fe2850ee1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce0830cdc820dd37d0dcb790ec8780ec7770fca790ed27d0dda800cdf830ce1840ce1840ce1840ce1840c'],
    [11.550, '6897cb6390c15882b6557db25780b55c87b9618dbd628bbc5981b5577fb3597fb26184b06b89af738eae7f94ac8b9aa9909ba6949ca2989c9d9c9b97a19889a6957cac9370b39060be8d4dc78a3dcf8930d68826da871fdd871ae08616e18614e48611e38510e2850ee2840de1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdd820cd47e0dcd7a0ec6760fc7770ece7b0ed77f0ddb810cdf830ce1840ce1840ce1840ce1840c'],
    [11.560, '6998cb628ec05882b6557db35982b65f8abc648ebe5d86b85880b4567eb25880b35d84b46789b3708eb27b94b08699ad8e9dab96a0a89b9e9e9f9a8fa49680aa9373b19064bb8d51c68a3dd0882dd98720dd861adf8616e28612e18511e2850fe3850fe2840ee2840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cd87f0dd17c0dcd7a0ece7b0ed47d0dd87f0ddb810cde830ce0840ce1840ce1840ce1840c'],
    [11.570, '6897ca628ebf5982b6567fb45b85b9618cbd638cbd5981b5577eb3577eb35980b45c84b66289b86b8db67593b48098b1889caf929ba19b9993a29783a89374b19061b98d51c3893dcf872bdc861ae18513e08512e2850fe2850ee1840de2840de2840de2840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cdd820cd27d0dce7b0dce7b0dd27d0dd77f0cdc810cde820cdf830ce1840ce1840ce1840c'],
    [11.580, '6796ca628ebe5b85b85982b65e89bb638ebe5e87b9587fb4567db2577eb25980b45d84b66188b8668dba6f92b97b96b18596a48e9596979388a39174b08e5ebb8a49c38738cc862ad8851ae1840fe2840ee1840ee1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cd67f0dcb7a0ec8780ecb790dce7a0dd37d0dd9800cdd820cdf830ce1840ce1840ce1840c'],
    [11.590, '6896ca628ebf5d87b95c86b9618bbd638dbe5981b5567eb2567db2567db2587fb45b83b56088b7658cb96d90b57991a883929b8d918d9b8f77a88c62b5894cc18638ca8528d48319dd830ee0840de1840de1840de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840cde830cd07c0dc9790ec5760ec5760eca780dd17c0dd77f0cdd820ce0840ce1840ce1840ce1840c'],
    [11.600, '6897ca6490bf5f89ba5f89ba658ebc5f87ba5980b3567db2567db2567db2567eb35982b55e87b7668bb3708eab7b8f9f868f8f948d7ba28b66af8950bb883fc6862fcf8520d98310de830de1850ce1850de1850de1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1840ce1850ce1850ce1850ce1850ce1850ce1850ce1850ce1850ce1850ce1840ce1840ce1840ce1840ce0840cdd820cd37d0dce7b0dc9780ec8770eca780dd17c0dd8800cdf830ce1850ce2850ce2860de1850c'],
    [11.620, '6d99c56f94b67191ad7191af728fa86c87a25c7fad597eaf567db2557db2567fb35e83af6688ad6c8dac8091979292819f926fab915db7904bc28e3acc8c2ad38d22da8d1be08e14e48d11e48c0fe3890ee2880de2860de1850ce1840ce1840ce1840ce1850ce2860de1860ce2870de2870de48b0fe48b0fe48a0ee48b0ee48b0ee38a0ee3880ee2870de2870de2860de1840ce1840ce1840cdf830cdf850ddc840eda840fd8840fd78410d98610dd870fe2870de3870de4890de58d0fe3890ee2860d'],
    [11.740, '5995dd588ece467cc83970c73f72c33c6fc13c6dbe3d6dbb416fb94d77b3507ab3527cb55680b75b83b66685ac74859a7f83898b8176987d5ea77a46b47730c07520c97616d2760dda7908dd7a08de7c09de7c09dd7b09dd7b09de7d0adf810cdf820ddf810cdf7f0bde7c09dd7b09dd7a08dd7a08dd7a08dd7b09de7c09de7d0ade7e0adf800bdf810cde7e0bdd7a08dd7a08de7c0ade7e0ade7d0adb7b09cf7409cb710aca710aca700acc7109ce7309d2770ad97d0cdf820ddf810ddf800cde7e0a'],
    [11.760, '5291e24c88d83e78cd386fc7396dc33b6dbe3d6dbc3d6dbb3d6dbb3d6dbb4272bb4576bd4e7abb557db65f7fae6d7f9c797e8a867c75947a5fa17749af7533bd721ccb720bd47609dc7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7b08dd7b09dd7b09dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dc7a08d87808cd720ac66e0ac16c0bc36d0bc56e0acd720ad57609dc7a08dd7b09dd7b09dd7a08dd7a08'],
    [11.780, '4f8fe44884d73c75cb396fc53a6dbf3c6dbc3d6dbb3d6dbb3d6dbb3d6ebc4072bf4577c34c7cc25580bd5f82b46b82a4758195807f848b7d719b7a56ab773eba762ac8771ad27811db7a0add7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08d47609ce730ac9700ac8700acc720ad47609d77708d97808dc7908dd7a08dd7a08dd7a08'],
    [11.800, '4e8de14985d54178ca3c70c13b6cbc3d6cbb3d6dbb3d6dbb3d6dbb3f71c04376c4497ec84f84cc5587ca5b88c56787b4748299837d7c927960a27545b07533be7522c97615d2770dd8790adc7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7a08dd7b09dd7b09dd7b09dd7a08dd7a08dd7a08dd7b08dd7a08dd7a08dd7a08dd7a08dd7b08dd7a08dc7a08da7908ce7309c06c0bb5660cbc690bc36d0acb7109d37508d97808dc7a08dc7b09dd7b09dd7a08'],
    [11.820, '5492dc528bcb467ac04273ba4575b53d6cbb4070b94171b93f71c1487cc44d82c75288ca5b8ec9618fc3698bb07484967d7e7f8b7d6b9b7e57ab7f43b88033c28128ca811ed47f12da7d0bdb7f0cdb810edb820edc7f0cdd7a08dd7a08dc7e0bdc7f0cdc7d0add7a08dd7b09dc7e0bdc7e0cdb7f0cdb800cdb800ddc800cdc7f0cdb7f0cdb810dda830fdb810edb800cdc7f0bdb810dda820eda800dd87a0acb730bc7740dc5740ec4730dc7720cce7209d57709d97c0bdb7f0cdb7f0ddb800ddc800c'],
    [11.840, '6ca6bc649ab26193a85e8fa55f90a45b8da6598aa85f92a95c91b46096b96ba0b770a4b471a1af6f9cae759aa5869b8b949c78a09b65aa9b56b49a47be9839c6972fca982acf9925d39921d59a20d6981fd59b21d59a21d5981fd6951ed6941dd59920d59820d6961dd88f18d88f18d6951dd6981fd6981fd7921bd6941cd5971fd49920d49920d5981fd49a21d59a20d59a20d5981fd59920d39921d19720d1931ed0921dcc9320ca9421cc9421cf931fd5901ad88d17d6941cd59920d6931bd6961e'],
  ]
    const rfCss = rfRows.map((r) => {
      const cols: string[] = []
      const s = r[1]
      for (let k = 0; k < s.length; k += 6) {
        cols.push(
          `rgb(${parseInt(s.slice(k, k + 2), 16)},${parseInt(s.slice(k + 2, k + 4), 16)},${parseInt(s.slice(k + 4, k + 6), 16)})`
        )
      }
      return cols
    })
    for (let j = 0; j < rfRows.length - 1; j += 1) {
      const v0 = rfRows[j][0]
      const v1 = rfRows[j + 1][0]
      const top = rfCss[j]
      const bot = rfCss[j + 1]
      for (let i = 0; i < rfUs.length - 1; i += 1) {
        const x0 = rfUs[i]
        const g = ctx.createLinearGradient(0, v0, 0, v1)
        g.addColorStop(0, top[i])
        g.addColorStop(1, bot[i])
        ctx.fillStyle = g
        ctx.fillRect(x0, v0, rfUs[i + 1] - x0 + 0.004, v1 - v0 + 0.002)
      }
    }

    ctx.restore()
  }

  ctx.restore()

  // Gold pod column on the olive field right of the rim (U 9.385).
  for (let k = 0; k < 8; k += 1) pod(9.385, 10.558 + 0.1825 * k, 0.1, 0.05, 0.58, false)

  /* ---- Bright yellow-green tray rim ---- */
  ctx.save()
  ctx.shadowColor = 'rgba(178,232,98,0.58)'
  ctx.shadowBlur = 3.4
  ctx.strokeStyle = 'rgba(184,238,104,0.84)'
  ctx.lineWidth = 0.038
  roundRectPath(ctx, 2.835, 10.112, 9.182 - 2.835, 11.867 - 10.112, 0.135)
  ctx.stroke()
  ctx.restore()
  // Crisp inner highlight running around the rim.
  ctx.strokeStyle = 'rgba(210,246,142,0.5)'
  ctx.lineWidth = 0.012
  roundRectPath(ctx, 2.840, 10.117, 9.182 - 2.835 - 0.010, 11.867 - 10.112 - 0.010, 0.13)
  ctx.stroke()

  /* ---- Gold corner slashes around the rim ---- */
  ctx.save()
  ctx.lineCap = 'round'
  ctx.shadowColor = 'rgba(244,196,60,0.7)'
  ctx.shadowBlur = 2
  ctx.strokeStyle = 'rgba(246,198,62,0.9)'
  ctx.lineWidth = 0.03
  ctx.beginPath()
  ctx.moveTo(2.772, 10.118)
  ctx.lineTo(2.885, 10.028)
  ctx.moveTo(9.055, 10.105)
  ctx.lineTo(9.135, 10.03)
  ctx.moveTo(2.86, 11.76)
  ctx.lineTo(3.05, 11.93)
  ctx.moveTo(9.19, 11.795)
  ctx.lineTo(9.40, 11.965)
  ctx.stroke()
  ctx.restore()

  /* ---- Wavy gold chevron row along the bottom of the tray ---- */
  waveRow(11.663, 3.0, 8.995, 0.181)
}

const paintLimeFace = (ctx: CanvasRenderingContext2D) => {
  const F = (x: number, y: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }

  /* ---- Top-face band above the landing pad ---- */
  F(5.82, 12.42, 0.765, 0.132, '#759d25')
  F(5.82, 12.42, 0.765, 0.028, '#789f25')
  F(6.585, 12.42, 0.015, 0.74, '#688925')

  /* ---- Right-hand tiled face ---- */
  F(6.385, 12.552, 0.20, 0.61, '#759c25')
  F(6.385, 12.552, 0.02, 0.61, '#82ac30')
  F(6.39, 12.56, 0.145, 0.46, '#759c25')
  F(6.50, 13.02, 0.025, 0.065, '#84ad32')
  // bright lower tile strip
  const strip = ctx.createLinearGradient(6.39, 0, 6.535, 0)
  strip.addColorStop(0, '#9ecd46')
  strip.addColorStop(0.28, '#a9da51')
  strip.addColorStop(0.58, '#9ecd46')
  strip.addColorStop(1, '#83ac31')
  ctx.fillStyle = strip
  ctx.fillRect(6.39, 13.02, 0.145, 0.065)
  F(6.39, 13.085, 0.195, 0.075, '#6b9129')
  F(6.53, 13.085, 0.055, 0.075, '#638527')
  F(6.385, 13.16, 0.20, 0.018, '#5f8f62')

  /* ---- Front face of the lime landing pad ---- */
  F(5.825, 12.60, 0.51, 0.56, '#88d019')
  // slightly cooler right-hand shade
  const rshade = ctx.createLinearGradient(6.13, 0, 6.335, 0)
  rshade.addColorStop(0, 'rgba(133,203,26,0)')
  rshade.addColorStop(0.45, 'rgba(133,203,26,0.82)')
  rshade.addColorStop(1, 'rgba(133,203,26,1)')
  ctx.fillStyle = rshade
  ctx.fillRect(6.13, 12.60, 0.205, 0.56)
  // soft top gloss
  ctx.save()
  ctx.beginPath()
  ctx.rect(5.825, 12.60, 0.51, 0.36)
  ctx.clip()
  const gloss = ctx.createLinearGradient(5.83, 12.615, 6.02, 12.93)
  gloss.addColorStop(0, 'rgba(190,238,84,0.92)')
  gloss.addColorStop(0.3, 'rgba(166,227,64,0.66)')
  gloss.addColorStop(0.62, 'rgba(144,210,44,0.34)')
  gloss.addColorStop(1, 'rgba(136,208,25,0)')
  ctx.fillStyle = gloss
  ctx.fillRect(5.825, 12.60, 0.52, 0.36)
  const topline = ctx.createLinearGradient(0, 12.60, 0, 12.70)
  topline.addColorStop(0, 'rgba(196,241,88,0.5)')
  topline.addColorStop(1, 'rgba(196,241,88,0)')
  ctx.fillStyle = topline
  ctx.fillRect(5.825, 12.60, 0.51, 0.10)
  ctx.restore()
  // subtle panel seam
  const seam = ctx.createLinearGradient(6.12, 0, 6.21, 0)
  seam.addColorStop(0, 'rgba(120,188,22,0)')
  seam.addColorStop(0.5, 'rgba(119,185,22,0.42)')
  seam.addColorStop(1, 'rgba(120,188,22,0)')
  ctx.fillStyle = seam
  ctx.fillRect(6.12, 12.78, 0.09, 0.30)
  // bright lower band
  const low = ctx.createLinearGradient(5.98, 0, 6.335, 0)
  low.addColorStop(0, 'rgba(158,220,62,0)')
  low.addColorStop(0.55, 'rgba(160,222,62,0.72)')
  low.addColorStop(1, 'rgba(158,220,60,0.95)')
  ctx.fillStyle = low
  ctx.fillRect(5.98, 13.02, 0.355, 0.075)
  F(6.15, 13.025, 0.185, 0.025, 'rgba(174,228,74,0.55)')

  /* ---- Blue wall reflection beneath the face ---- */
  ctx.save()
  ctx.beginPath()
  ctx.rect(5.715, 13.155, 0.62, 0.10)
  ctx.clip()
  const refl = ctx.createLinearGradient(0, 13.155, 0, 13.25)
  refl.addColorStop(0, '#9bb1c9')
  refl.addColorStop(0.25, '#739bd0')
  refl.addColorStop(0.58, '#4e88d4')
  refl.addColorStop(1, '#4781cf')
  ctx.fillStyle = refl
  ctx.fillRect(5.715, 13.155, 0.62, 0.10)
  const greenRefl = ctx.createLinearGradient(6.13, 0, 6.34, 0)
  greenRefl.addColorStop(0, 'rgba(119,186,83,0)')
  greenRefl.addColorStop(0.5, 'rgba(119,186,83,0.85)')
  greenRefl.addColorStop(1, 'rgba(96,170,104,0.8)')
  ctx.fillStyle = greenRefl
  ctx.fillRect(6.13, 13.155, 0.21, 0.042)
  ctx.restore()

  /* ---- Grey routing pad set into the lime face ---- */
  ctx.save()
  roundRectPath(ctx, 5.825, 12.785, 0.325, 0.375, 0.024)
  ctx.clip()
  const padFill = ctx.createLinearGradient(0, 12.785, 0, 13.16)
  padFill.addColorStop(0, '#c6cfc8')
  padFill.addColorStop(0.18, '#c5cbce')
  padFill.addColorStop(0.42, '#c4cccc')
  padFill.addColorStop(0.7, '#bcc5c1')
  padFill.addColorStop(0.88, '#b6c0bd')
  padFill.addColorStop(1, '#abb9c7')
  ctx.fillStyle = padFill
  ctx.fillRect(5.82, 12.78, 0.34, 0.39)
  // lime-green bleed down the left edge and upper-left glow
  const padLeft = ctx.createLinearGradient(5.825, 0, 5.93, 0)
  padLeft.addColorStop(0, 'rgba(185,216,164,0.95)')
  padLeft.addColorStop(0.3, 'rgba(193,225,150,0.8)')
  padLeft.addColorStop(0.62, 'rgba(196,222,165,0.32)')
  padLeft.addColorStop(1, 'rgba(196,204,204,0)')
  ctx.fillStyle = padLeft
  ctx.fillRect(5.825, 12.785, 0.12, 0.375)
  const padTop = ctx.createLinearGradient(0, 12.785, 0, 12.845)
  padTop.addColorStop(0, 'rgba(200,224,162,0.6)')
  padTop.addColorStop(1, 'rgba(200,224,162,0)')
  ctx.fillStyle = padTop
  ctx.fillRect(5.825, 12.785, 0.325, 0.06)
  // right-hand lower shade
  const padRight = ctx.createLinearGradient(6.0, 0, 6.15, 0)
  padRight.addColorStop(0, 'rgba(155,167,178,0)')
  padRight.addColorStop(0.55, 'rgba(155,167,178,0.35)')
  padRight.addColorStop(1, 'rgba(146,166,176,0.62)')
  ctx.fillStyle = padRight
  ctx.fillRect(6.0, 12.9, 0.15, 0.26)
  ctx.restore()

  // two glowing lime dots on the pad
  const dot = (cx: number, cy: number, rx: number, ry: number) => {
    ctx.save()
    ctx.shadowColor = 'rgba(196,238,126,0.9)'
    ctx.shadowBlur = 8
    ctx.fillStyle = '#b7de7e'
    ctx.beginPath()
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = 'rgba(204,235,148,0.75)'
    ctx.beginPath()
    ctx.ellipse(cx, cy, rx * 0.68, ry * 0.62, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  dot(5.892, 13.06, 0.047, 0.032)
  dot(6.075, 13.06, 0.05, 0.032)

  // slate diagonal across the pad
  ctx.save()
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(194,208,200,0.45)'
  ctx.lineWidth = 0.05
  ctx.beginPath()
  ctx.moveTo(5.925, 13.075)
  ctx.lineTo(6.125, 12.825)
  ctx.stroke()
  const dg = ctx.createLinearGradient(5.92, 13.07, 6.13, 12.82)
  dg.addColorStop(0, 'rgba(152,168,166,0.15)')
  dg.addColorStop(0.32, 'rgba(151,164,174,0.72)')
  dg.addColorStop(0.78, 'rgba(153,166,177,0.96)')
  dg.addColorStop(1, 'rgba(153,166,177,0.9)')
  ctx.strokeStyle = dg
  ctx.lineWidth = 0.03
  ctx.beginPath()
  ctx.moveTo(5.922, 13.068)
  ctx.lineTo(6.12, 12.82)
  ctx.stroke()
  ctx.restore()

  // faint pad rim
  ctx.strokeStyle = 'rgba(191,214,170,0.5)'
  ctx.lineWidth = 0.016
  roundRectPath(ctx, 5.831, 12.791, 0.313, 0.362, 0.02)
  ctx.stroke()

  /* ---- Bright rounded frame around the landing pad ---- */
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.shadowColor = 'rgba(178,234,86,0.55)'
  ctx.shadowBlur = 6
  const frame = ctx.createLinearGradient(5.66, 12.58, 6.36, 13.28)
  frame.addColorStop(0, '#b4e96b')
  frame.addColorStop(0.28, '#b0e461')
  frame.addColorStop(0.55, '#b3e65a')
  frame.addColorStop(0.8, '#a8dd76')
  frame.addColorStop(1, '#99cf86')
  ctx.strokeStyle = frame
  ctx.lineWidth = 0.058
  roundRectPath(ctx, 5.66, 12.58, 0.70, 0.70, 0.075)
  ctx.stroke()
  ctx.restore()
  // re-brighten the lower right upright
  F(6.337, 13.16, 0.048, 0.118, 'rgba(171,224,114,0.92)')
  // faint inner highlight
  ctx.strokeStyle = 'rgba(232,255,178,0.28)'
  ctx.lineWidth = 0.015
  roundRectPath(ctx, 5.688, 12.608, 0.644, 0.644, 0.055)
  ctx.stroke()
}

const paintLimePad = (ctx: CanvasRenderingContext2D) => {
  const F = (x: number, y: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  /* ---- Dark top-face band below the dashed back edge ---- */
  F(5.82, 12.40, 0.765, 0.142, '#759d26')
  F(6.585, 12.40, 0.03, 0.15, '#688925')

  /* ---- Golden-lime dashed wireframe and corner ticks ---- */
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.shadowColor = 'rgba(180,232,84,0.72)'
  ctx.shadowBlur = 7
  ctx.strokeStyle = '#a9d950'
  ctx.lineWidth = 0.048

  // top dashed edge
  ctx.save()
  ctx.setLineDash([0.075, 0.105])
  ctx.beginPath()
  ctx.moveTo(5.84, 12.366)
  ctx.lineTo(6.59, 12.366)
  ctx.stroke()
  ctx.restore()

  // top-left corner tick
  ctx.strokeStyle = '#ace170'
  ctx.lineWidth = 0.042
  ctx.beginPath()
  ctx.moveTo(5.842, 12.358)
  ctx.lineTo(5.69, 12.508)
  ctx.stroke()

  // top-right corner tick
  ctx.strokeStyle = '#a9da4f'
  ctx.lineWidth = 0.046
  ctx.beginPath()
  ctx.moveTo(6.415, 12.528)
  ctx.lineTo(6.578, 12.385)
  ctx.stroke()

  // bottom-left corner tick
  ctx.strokeStyle = 'rgba(165,218,120,0.82)'
  ctx.lineWidth = 0.034
  ctx.beginPath()
  ctx.moveTo(5.685, 13.2)
  ctx.lineTo(5.82, 13.305)
  ctx.stroke()

  // dashed upright on the right face of the pad
  ctx.shadowColor = 'rgba(180,232,90,0.75)'
  ctx.shadowBlur = 7
  const seg = (x: number, y0: number, y1: number, c: string, lw: number) => {
    ctx.strokeStyle = c
    ctx.lineWidth = lw
    ctx.beginPath()
    ctx.moveTo(x, y0)
    ctx.lineTo(x, y1)
    ctx.stroke()
  }
  seg(6.553, 12.612, 12.665, '#a3d34d', 0.044)
  seg(6.553, 12.792, 12.86, '#a4d44f', 0.044)
  seg(6.553, 12.972, 13.038, '#a5d64f', 0.044)
  ctx.restore()

  // muted halo along the right edge of the pad
  const edge = ctx.createLinearGradient(6.30, 0, 6.40, 0)
  edge.addColorStop(0, 'rgba(171,224,114,0)')
  edge.addColorStop(0.65, 'rgba(171,224,114,0.28)')
  edge.addColorStop(1, 'rgba(171,224,114,0)')
  ctx.fillStyle = edge
  ctx.fillRect(6.30, 12.75, 0.1, 0.40)
}

const paintAmberPad = (ctx: CanvasRenderingContext2D) => {
  const F = (x: number, y: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c
    ctx.fillRect(x, y, w, h)
  }
  const P = (pts: [number, number][], c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(pts[0][0], pts[0][1])
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1])
    ctx.closePath()
    ctx.fill()
  }

  /* ---- Cube: top rhombus ---- */
  const topPts: [number, number][] = [[2.10, 0.31], [2.305, 0.085], [2.995, 0.085], [2.845, 0.31]]
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(topPts[0][0], topPts[0][1])
  for (let i = 1; i < topPts.length; i++) ctx.lineTo(topPts[i][0], topPts[i][1])
  ctx.closePath()
  ctx.clip()
  const topG = ctx.createLinearGradient(0, 0.085, 0, 0.32)
  topG.addColorStop(0, '#57483d')
  topG.addColorStop(0.5, '#594940')
  topG.addColorStop(1, '#56473f')
  ctx.fillStyle = topG
  ctx.fillRect(2.05, 0.07, 1.0, 0.26)
  // tan tile band along the back edge
  const tile = (x0: number, x1: number, y0: number, y1: number, c: string) => {
    ctx.fillStyle = c
    ctx.beginPath()
    ctx.moveTo(x0, y1)
    ctx.lineTo(x0 + 0.06, y0)
    ctx.lineTo(x1 + 0.06, y0)
    ctx.lineTo(x1, y1)
    ctx.closePath()
    ctx.fill()
  }
  tile(2.28, 2.36, 0.09, 0.16, '#85622d')
  tile(2.44, 2.50, 0.09, 0.135, '#4b443f')
  tile(2.51, 2.60, 0.09, 0.15, '#90692b')
  tile(2.62, 2.69, 0.09, 0.135, '#474441')
  tile(2.70, 2.80, 0.09, 0.155, '#82622f')
  tile(2.81, 2.87, 0.09, 0.135, '#434342')
  tile(2.88, 2.98, 0.09, 0.16, '#8e672b')
  // left and right tan edge facets
  P([[2.10, 0.31], [2.25, 0.13], [2.34, 0.16], [2.21, 0.31]], 'rgba(125,95,52,0.85)')
  P([[2.76, 0.13], [2.99, 0.13], [2.94, 0.24], [2.84, 0.31], [2.69, 0.31]], 'rgba(112,85,53,0.6)')
  P([[2.76, 0.20], [2.98, 0.15], [3.0, 0.23], [2.84, 0.31]], 'rgba(92,74,55,0.7)')
  // soft centre shadow
  const topSh = ctx.createLinearGradient(2.25, 0.16, 2.85, 0.30)
  topSh.addColorStop(0, 'rgba(60,48,42,0)')
  topSh.addColorStop(0.45, 'rgba(60,48,42,0.28)')
  topSh.addColorStop(1, 'rgba(55,45,40,0.12)')
  ctx.fillStyle = topSh
  ctx.fillRect(2.2, 0.15, 0.7, 0.17)
  ctx.restore()

  /* ---- Cube: right-hand face ---- */
  ctx.save()
  const facePts: [number, number][] = [[2.845, 0.30], [3.03, 0.085], [3.035, 0.875], [2.845, 1.0]]
  ctx.beginPath()
  ctx.moveTo(facePts[0][0], facePts[0][1])
  for (let i = 1; i < facePts.length; i++) ctx.lineTo(facePts[i][0], facePts[i][1])
  ctx.closePath()
  ctx.clip()
  ctx.fillStyle = '#574840'
  ctx.fillRect(2.82, 0.08, 0.24, 0.94)
  // inner darker plane
  ctx.fillStyle = '#56473f'
  ctx.fillRect(2.84, 0.2, 0.13, 0.8)
  // outer vertical column of alternating tan tiles
  const tiles = [
    [0.10, 0.17, '#7b5f36'],
    [0.17, 0.265, '#93682c'],
    [0.265, 0.335, '#68533c'],
    [0.335, 0.455, '#8e652e'],
    [0.455, 0.535, '#644e3b'],
    [0.535, 0.645, '#89622d'],
    [0.645, 0.74, '#6d563b'],
    [0.74, 0.835, '#8c642d'],
    [0.835, 0.86, '#6f583a'],
  ]
  tiles.forEach(([v0, v1, c]) => F(2.955, v0 as number, 0.075, (v1 as number) - (v0 as number), c as string))
  // seams across the tan column
  ctx.strokeStyle = 'rgba(72,55,42,0.55)'
  ctx.lineWidth = 0.014
  ctx.beginPath()
  ;[0.17, 0.265, 0.335, 0.455, 0.535, 0.645, 0.74, 0.835].forEach((v) => {
    ctx.moveTo(2.95, v)
    ctx.lineTo(3.04, v)
  })
  ctx.stroke()
  // soft shading toward the bottom
  const faceSh = ctx.createLinearGradient(2.85, 0.1, 3.02, 0.95)
  faceSh.addColorStop(0, 'rgba(50,40,36,0.08)')
  faceSh.addColorStop(0.6, 'rgba(50,40,36,0.18)')
  faceSh.addColorStop(1, 'rgba(45,38,36,0.42)')
  ctx.fillStyle = faceSh
  ctx.fillRect(2.82, 0.08, 0.24, 0.94)
  ctx.restore()

  /* ---- Front frame ring ---- */
  ctx.save()
  roundRectPath(ctx, 2.055, 0.295, 0.815, 0.71, 0.06)
  ctx.clip()
  const ringG = ctx.createLinearGradient(2.055, 0.295, 2.87, 1.005)
  ringG.addColorStop(0, '#a9a09a')
  ringG.addColorStop(0.35, '#a3a5ab')
  ringG.addColorStop(0.7, '#9a9ba1')
  ringG.addColorStop(1, '#8e98aa')
  ctx.fillStyle = ringG
  ctx.fillRect(2.04, 0.28, 0.85, 0.74)
  // top warm bevel
  const ringTop = ctx.createLinearGradient(0, 0.295, 0, 0.385)
  ringTop.addColorStop(0, 'rgba(170,158,148,0.95)')
  ringTop.addColorStop(0.55, 'rgba(164,154,146,0.9)')
  ringTop.addColorStop(1, 'rgba(150,154,160,0.4)')
  ctx.fillStyle = ringTop
  ctx.fillRect(2.055, 0.295, 0.815, 0.095)
  // left bevel
  const ringL = ctx.createLinearGradient(2.055, 0, 2.17, 0)
  ringL.addColorStop(0, 'rgba(108,112,122,0.8)')
  ringL.addColorStop(0.3, 'rgba(148,149,150,0.95)')
  ringL.addColorStop(0.62, 'rgba(168,172,180,0.96)')
  ringL.addColorStop(1, 'rgba(155,143,132,0.85)')
  ctx.fillStyle = ringL
  ctx.fillRect(2.055, 0.30, 0.12, 0.68)
  // right bevel darker toward the outer edge
  const ringR = ctx.createLinearGradient(2.775, 0, 2.87, 0)
  ringR.addColorStop(0, 'rgba(176,169,160,0.95)')
  ringR.addColorStop(0.28, 'rgba(152,152,158,0.95)')
  ringR.addColorStop(0.62, 'rgba(126,130,140,0.95)')
  ringR.addColorStop(1, 'rgba(96,94,100,0.95)')
  ctx.fillStyle = ringR
  ctx.fillRect(2.775, 0.30, 0.10, 0.70)
  // bottom bevel (mostly hidden by the beam on the left)
  const ringB = ctx.createLinearGradient(0, 0.93, 0, 1.005)
  ringB.addColorStop(0, 'rgba(171,176,184,0.9)')
  ringB.addColorStop(1, 'rgba(122,136,160,0.9)')
  ctx.fillStyle = ringB
  ctx.fillRect(2.06, 0.93, 0.81, 0.075)
  ctx.restore()

  // outer frame edge soft shadow
  ctx.strokeStyle = 'rgba(72,75,84,0.55)'
  ctx.lineWidth = 0.014
  roundRectPath(ctx, 2.055, 0.295, 0.815, 0.71, 0.06)
  ctx.stroke()
  // inner frame rim light
  ctx.strokeStyle = 'rgba(196,199,204,0.55)'
  ctx.lineWidth = 0.018
  roundRectPath(ctx, 2.075, 0.315, 0.765, 0.67, 0.052)
  ctx.stroke()

  /* ---- Orange inset panel ---- */
  ctx.save()
  roundRectPath(ctx, 2.155, 0.37, 0.625, 0.56, 0.026)
  ctx.clip()
  const panG = ctx.createLinearGradient(0, 0.37, 0, 0.93)
  panG.addColorStop(0, '#b5580e')
  panG.addColorStop(0.3, '#b7570d')
  panG.addColorStop(0.62, '#b5560d')
  panG.addColorStop(1, '#ad530e')
  ctx.fillStyle = panG
  ctx.fillRect(2.15, 0.36, 0.64, 0.58)
  // top inner highlight
  const panTop = ctx.createLinearGradient(0, 0.37, 0, 0.42)
  panTop.addColorStop(0, 'rgba(224,128,24,0.62)')
  panTop.addColorStop(1, 'rgba(200,100,14,0)')
  ctx.fillStyle = panTop
  ctx.fillRect(2.155, 0.37, 0.625, 0.055)
  // left and right inner bevels
  const panL = ctx.createLinearGradient(2.155, 0, 2.19, 0)
  panL.addColorStop(0, 'rgba(126,62,16,0.85)')
  panL.addColorStop(0.55, 'rgba(168,80,18,0.45)')
  panL.addColorStop(1, 'rgba(180,86,14,0)')
  ctx.fillStyle = panL
  ctx.fillRect(2.155, 0.37, 0.04, 0.56)
  const panR = ctx.createLinearGradient(2.74, 0, 2.78, 0)
  panR.addColorStop(0, 'rgba(140,66,10,0)')
  panR.addColorStop(1, 'rgba(126,60,10,0.8)')
  ctx.fillStyle = panR
  ctx.fillRect(2.74, 0.37, 0.04, 0.56)
  // bright vertical rib / reflection
  const ribG = ctx.createLinearGradient(2.29, 0, 2.34, 0)
  ribG.addColorStop(0, 'rgba(196,112,16,0)')
  ribG.addColorStop(0.35, 'rgba(224,134,16,0.82)')
  ribG.addColorStop(0.62, 'rgba(238,148,18,0.92)')
  ribG.addColorStop(1, 'rgba(200,114,14,0)')
  ctx.fillStyle = ribG
  ctx.fillRect(2.285, 0.385, 0.06, 0.36)
  F(2.305, 0.39, 0.024, 0.335, 'rgba(228,138,18,0.65)')
  // bottom highlight along the lower-right of the panel
  const panBot = ctx.createLinearGradient(2.62, 0, 2.78, 0)
  panBot.addColorStop(0, 'rgba(202,108,12,0)')
  panBot.addColorStop(0.35, 'rgba(210,112,12,0.85)')
  panBot.addColorStop(1, 'rgba(196,100,12,0.9)')
  ctx.fillStyle = panBot
  ctx.fillRect(2.62, 0.778, 0.16, 0.085)
  const panBotV = ctx.createLinearGradient(0, 0.778, 0, 0.865)
  panBotV.addColorStop(0, 'rgba(232,146,20,0)')
  panBotV.addColorStop(0.42, 'rgba(232,146,20,0.68)')
  panBotV.addColorStop(1, 'rgba(160,78,10,0.7)')
  ctx.fillStyle = panBotV
  ctx.fillRect(2.62, 0.778, 0.16, 0.085)
  // lower shadow
  F(2.155, 0.885, 0.625, 0.05, 'rgba(130,62,10,0.5)')
  ctx.restore()
  // panel inner outline
  ctx.strokeStyle = 'rgba(126,60,10,0.6)'
  ctx.lineWidth = 0.022
  roundRectPath(ctx, 2.158, 0.373, 0.619, 0.554, 0.024)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(222,132,28,0.28)'
  ctx.lineWidth = 0.012
  roundRectPath(ctx, 2.17, 0.385, 0.595, 0.53, 0.02)
  ctx.stroke()

  /* ---- Pale routing beam over the lower-left of the frame ---- */
  const beamPts: [number, number][] = [
    [1.915, 0.925], [2.295, 0.548], [2.575, 0.53], [2.612, 0.555],
    [2.612, 0.89], [2.578, 0.925],
  ]
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(beamPts[0][0], beamPts[0][1])
  for (let i = 1; i < beamPts.length; i++) ctx.lineTo(beamPts[i][0], beamPts[i][1])
  ctx.closePath()
  ctx.clip()
  const beamG = ctx.createLinearGradient(2.0, 0.55, 2.55, 0.94)
  beamG.addColorStop(0, '#c9cdd1')
  beamG.addColorStop(0.45, '#c6c9ce')
  beamG.addColorStop(0.8, '#bcc1c8')
  beamG.addColorStop(1, '#b1b9c4')
  ctx.fillStyle = beamG
  ctx.fillRect(1.88, 0.5, 0.76, 0.46)
  // warm translucency where orange panel glows through
  ctx.save()
  ctx.shadowColor = 'rgba(224,152,54,0.85)'
  ctx.shadowBlur = 9
  ctx.fillStyle = 'rgba(226,162,70,0.5)'
  ctx.fillRect(2.295, 0.56, 0.042, 0.28)
  ctx.fillStyle = 'rgba(228,162,68,0.42)'
  ctx.fillRect(2.40, 0.795, 0.21, 0.065)
  ctx.restore()
  // top-left and left bevels catch cool light
  const beamL = ctx.createLinearGradient(1.92, 0, 2.24, 0.66)
  beamL.addColorStop(0, 'rgba(196,208,224,0.8)')
  beamL.addColorStop(0.5, 'rgba(202,210,222,0.4)')
  beamL.addColorStop(1, 'rgba(202,210,222,0)')
  ctx.fillStyle = beamL
  ctx.beginPath()
  ctx.moveTo(1.915, 0.925)
  ctx.lineTo(2.295, 0.548)
  ctx.lineTo(2.33, 0.56)
  ctx.lineTo(1.96, 0.93)
  ctx.closePath()
  ctx.fill()
  // right-hand cool shade
  const beamR = ctx.createLinearGradient(2.50, 0, 2.62, 0)
  beamR.addColorStop(0, 'rgba(130,146,168,0)')
  beamR.addColorStop(0.65, 'rgba(130,146,168,0.42)')
  beamR.addColorStop(1, 'rgba(118,134,158,0.55)')
  ctx.fillStyle = beamR
  ctx.fillRect(2.50, 0.54, 0.12, 0.37)
  // lower bluish bevel
  const beamB = ctx.createLinearGradient(0, 0.855, 0, 0.93)
  beamB.addColorStop(0, 'rgba(150,164,186,0)')
  beamB.addColorStop(0.7, 'rgba(146,162,188,0.58)')
  beamB.addColorStop(1, 'rgba(128,148,184,0.72)')
  ctx.fillStyle = beamB
  ctx.fillRect(1.9, 0.855, 0.72, 0.075)
  // top warm lip
  const beamT = ctx.createLinearGradient(0, 0.528, 0, 0.56)
  beamT.addColorStop(0, 'rgba(205,168,136,0.85)')
  beamT.addColorStop(1, 'rgba(205,168,136,0)')
  ctx.fillStyle = beamT
  ctx.fillRect(2.28, 0.528, 0.34, 0.034)
  // slate diagonal shadow through the beam
  ctx.lineCap = 'round'
  ctx.strokeStyle = 'rgba(196,182,170,0.65)'
  ctx.lineWidth = 0.05
  ctx.beginPath()
  ctx.moveTo(2.595, 0.56)
  ctx.lineTo(2.39, 0.785)
  ctx.stroke()
  const diag = ctx.createLinearGradient(2.60, 0.555, 2.33, 0.93)
  diag.addColorStop(0, 'rgba(138,151,168,0.95)')
  diag.addColorStop(0.48, 'rgba(142,155,172,0.88)')
  diag.addColorStop(0.62, 'rgba(150,162,178,0.42)')
  diag.addColorStop(1, 'rgba(150,162,178,0)')
  ctx.strokeStyle = diag
  ctx.lineWidth = 0.032
  ctx.beginPath()
  ctx.moveTo(2.602, 0.556)
  ctx.lineTo(2.31, 0.94)
  ctx.stroke()
  ctx.restore()
  // top edge outline of beam
  ctx.strokeStyle = 'rgba(180,168,164,0.55)'
  ctx.lineWidth = 0.014
  ctx.beginPath()
  ctx.moveTo(1.915, 0.925)
  ctx.lineTo(2.295, 0.548)
  ctx.lineTo(2.575, 0.53)
  ctx.lineTo(2.612, 0.555)
  ctx.stroke()

  /* ---- Gold dashed wireframe around the probe cube ---- */
  ctx.save()
  ctx.lineCap = 'round'
  ctx.shadowColor = 'rgba(246,168,30,0.62)'
  ctx.shadowBlur = 5
  const gdash = (x0: number, y0: number, x1: number, y1: number, c = '#e5a01e', lw = 0.044) => {
    ctx.strokeStyle = c
    ctx.lineWidth = lw
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
  }
  const gold = (x0: number, y0: number, x1: number, y1: number) => {
    gdash(x0, y0, x1, y1, 'rgba(255,186,46,0.85)', 0.03)
    gdash(x0, y0, x1, y1, '#e7a01d', 0.04)
  }
  // top dashed row
  gold(2.332, 0.128, 2.38, 0.128)
  gold(2.53, 0.128, 2.58, 0.128)
  gold(2.713, 0.128, 2.765, 0.128)
  gold(2.895, 0.128, 2.95, 0.128)
  // upright dashes on the left (over the top face and orange panel)
  gdash(2.325, 0.278, 2.324, 0.307, '#e7a01d', 0.042)
  gdash(2.328, 0.452, 2.326, 0.527, 'rgba(244,170,30,0.85)', 0.04)
  gdash(2.327, 0.642, 2.326, 0.712, '#e9a51e', 0.042)
  // upright dashes on the right
  gdash(3.031, 0.183, 3.031, 0.228, '#e7a01d', 0.042)
  gdash(3.031, 0.362, 3.031, 0.406, '#e5a01d', 0.042)
  gdash(3.031, 0.558, 3.031, 0.602, '#e5a01d', 0.042)
  gdash(3.031, 0.74, 3.031, 0.784, '#e6a01d', 0.042)
  // bottom dashed row across the beam
  gold(2.342, 0.828, 2.382, 0.828)
  gold(2.515, 0.828, 2.568, 0.828)
  gold(2.69, 0.826, 2.78, 0.826)
  gold(2.882, 0.828, 2.918, 0.828)
  // slanted corner dashes
  gdash(2.218, 0.228, 2.155, 0.318, '#d9961d', 0.042)
  gdash(2.926, 0.232, 2.862, 0.318, '#df9a1c', 0.042)
  gdash(2.222, 0.928, 2.192, 0.986, '#d89a34', 0.04)
  gdash(2.918, 0.944, 2.876, 0.994, '#d0993c', 0.04)
  ctx.restore()
}

const ACCENTS: [number, number, 'm' | 'c' | 'g'][] = [
  [5.42, 3.18, 'm'],
  [5.50, 3.22, 'm'],
  [5.85, 2.80, 'm'],
  [5.85, 3.00, 'c'],
  [5.85, 3.15, 'm'],
  [5.95, 3.20, 'm'],
  [3.62, 6.72, 'm'],
  [3.70, 6.66, 'm'],
  [3.62, 6.85, 'm'],
  [3.74, 6.80, 'm'],
  [4.42, 10.95, 'm'],
  [4.50, 11.00, 'm'],
  [4.62, 10.98, 'c'],
  [7.50, 10.90, 'm'],
  [7.62, 10.95, 'c'],
  [7.58, 11.08, 'm'],
]

const paintAccents = (ctx: CanvasRenderingContext2D) => {
  ctx.save()
  ctx.lineCap = 'round'
  ACCENTS.forEach(([u, v, kind], index) => {
    const flip = index % 2 === 0 ? 1 : -1
    const warm = kind === 'm'
    const color = warm ? (index % 3 === 0 ? '#e07ae0' : '#d97be6') : index % 2 === 0 ? '#55c8ee' : '#40b5e4'
    ctx.save()
    ctx.shadowColor = warm ? 'rgba(224,122,224,0.75)' : 'rgba(85,200,238,0.75)'
    ctx.shadowBlur = 6
    ctx.strokeStyle = color
    ctx.globalAlpha = 0.9
    ctx.lineWidth = 0.03
    ctx.beginPath()
    ctx.moveTo(u - 0.038, v + 0.052 * flip)
    ctx.lineTo(u + 0.048, v - 0.038 * flip)
    ctx.stroke()
    ctx.globalAlpha = 0.68
    ctx.lineWidth = 0.02
    ctx.beginPath()
    ctx.moveTo(u - 0.012, v + 0.075 * flip)
    ctx.lineTo(u + 0.028, v + 0.022 * flip)
    ctx.stroke()
    ctx.restore()
  })
  ctx.restore()
}

const Decals = () => (
  <group>
    <PlanPlane u0={0.60} u1={4.90} v0={2.54} v1={4.30} h={1.0} paint={paintLLBranch} ppu={150} renderOrder={23} />
    <PlanPlane u0={4.86} u1={7.42} v0={1.48} v1={4.34} h={0.9} paint={paintLLGlass} ppu={220} renderOrder={24} />
    <PlanPlane u0={2.66} u1={5.80} v0={5.42} v1={7.96} h={0.9} paint={paintMidLeftGlass} ppu={120} renderOrder={25} />
    <PlanPlane u0={5.78} u1={9.50} v0={5.52} v1={8.32} h={0.9} paint={paintMidRightGlass} ppu={96} renderOrder={26} />
    <PlanPlane u0={2.55} u1={10.06} v0={9.38} v1={12.18} h={0.96} paint={paintTray} ppu={128} renderOrder={35} />
    <PlanPlane u0={5.55} u1={6.6} v0={12.42} v1={13.38} h={0.508} paint={paintLimeFace} ppu={160} renderOrder={34} />
    <PlanPlane u0={5.45} u1={6.85} v0={12.18} v1={13.5} h={0.78} paint={paintLimePad} ppu={140} renderOrder={36} />
    <PlanPlane u0={1.72} u1={3.2} v0={-0.12} v1={1.18} h={0.66} paint={paintAmberPad} ppu={140} renderOrder={37} />
    <PlanPlane u0={2.4} u1={9.6} v0={2.5} v1={12.4} h={1.04} paint={paintAccents} ppu={72} renderOrder={39} />
  </group>
)

/* ------------------------------------------------------------------ *
 * Camera
 * ------------------------------------------------------------------ */

const CameraRig = ({
  zoomRef,
  reduced,
}: {
  zoomRef: MutableRefObject<number>
  reduced: boolean
}) => {
  const camera = useThree((state) => state.camera) as THREE.OrthographicCamera
  const size = useThree((state) => state.size)
  // Wall-clock start of the intro, set on the first rendered frame. Using real
  // time (instead of R3F's clock, which restarts whenever frameloop toggles)
  // keeps the zoom tied to what is on screen and plays it only once.
  const introStart = useRef<number | null>(null)
  const appliedZoom = useRef(0)

  useLayoutEffect(() => {
    const aspect = size.width / Math.max(1, size.height)
    const halfH = Math.max(FIT_HALF, FIT_HALF / aspect)
    const halfW = halfH * aspect
    camera.left = -halfW
    camera.right = halfW
    camera.top = halfH
    camera.bottom = -halfH
    camera.near = 0.1
    camera.far = 90
    camera.position.copy(CAM_POSITION)
    camera.up.copy(CAM_UP)
    camera.lookAt(LOOK_TARGET)
    camera.updateProjectionMatrix()
  }, [camera, size.width, size.height])

  useFrame(() => {
    if (introStart.current === null) {
      introStart.current = reduced ? -1e6 : performance.now()
    }
    let intro = 1
    if (!reduced) {
      const t = (performance.now() - introStart.current) / 1000
      if (t < INTRO_DURATION) {
        intro = 1 / introScaleAt(t)
      }
    }
    const zoom = zoomRef.current * intro
    if (Math.abs(zoom - appliedZoom.current) > 1e-4) {
      appliedZoom.current = zoom
      camera.zoom = zoom
      camera.updateProjectionMatrix()
    }
  })

  return null
}

/* ------------------------------------------------------------------ *
 * Charge carriers and pulse markers
 * ------------------------------------------------------------------ */

const H_PLUS = 0.7
const H_MINUS = 0.5
const H_PULSE_TRAY = 0.76
const H_PULSE_CELL = 0.5

const PLUS_POINTS: [number, number][] = [
  // row V~10.47-10.52 (8)
  [4.133, 10.519], [4.451, 10.524], [4.707, 10.524], [5.697, 10.473],
  [6.492, 10.474], [7.393, 10.522], [7.645, 10.521], [7.974, 10.520],
  // row V~10.93-10.96 (8)
  [3.843, 10.941], [4.387, 10.962], [4.587, 10.960], [5.376, 10.930],
  [6.778, 10.932], [7.507, 10.958], [7.710, 10.961], [8.295, 10.939],
  // row V~11.36-11.40 (8)
  [3.556, 11.362], [4.326, 11.401], [4.529, 11.398], [5.062, 11.383],
  [7.068, 11.384], [7.576, 11.395], [7.775, 11.399], [8.612, 11.358],
]

// LL pane (12): three lanes streaming along +V at U ~ 5.53 / 6.06 / 6.59
const LL_MINUS_POINTS: [number, number][] = [
  [5.56, 1.79], [6.08, 2.08], [6.59, 2.36], [5.52, 2.68],
  [6.05, 2.79], [6.57, 2.86], [5.52, 2.93], [6.04, 2.99],
  [6.57, 3.05], [5.52, 3.23], [6.07, 3.49], [6.61, 3.74],
]

// midL pane (12): three lanes streaming along +U at V ~ 6.31 / 6.75 / 7.18
const MIDL_MINUS_POINTS: [number, number][] = [
  [3.32, 6.28], [3.60, 6.73], [3.89, 7.19], [4.22, 6.33],
  [4.47, 6.33], [4.80, 6.32], [4.33, 6.77], [4.53, 6.76],
  [5.12, 6.75], [4.40, 7.20], [4.60, 7.20], [5.44, 7.16],
]

// midR pane (12): three lanes streaming along +U at V ~ 6.30 / 6.75 / 7.18
// (rendered pod centres: decal code V + 0.02; pods now drawn by sprites)
const MIDR_MINUS_POINTS: [number, number][] = [
  [6.499, 6.276], [6.784, 6.734], [7.397, 6.326], [7.647, 6.328],
  [7.977, 6.324], [7.513, 6.765], [7.713, 6.766], [8.290, 6.746],
  [7.069, 7.187], [7.572, 7.203], [7.776, 7.204], [8.615, 7.164],
]

const PULSE_POINTS: { u: number; v: number; kind: PulseKind; h: number }[] = [
  { u: 3.85, v: 6.65, kind: 'YO', h: H_PULSE_CELL },
  { u: 4.0, v: 6.55, kind: 'OY', h: H_PULSE_CELL },
  { u: 7.3, v: 6.6, kind: 'YY', h: H_PULSE_CELL },
  { u: 3.05, v: 7.55, kind: 'YO', h: H_PULSE_CELL },
  { u: 4.65, v: 10.75, kind: 'YO', h: H_PULSE_TRAY },
  { u: 4.75, v: 10.65, kind: 'OY', h: H_PULSE_TRAY },
  { u: 5.6, v: 10.75, kind: 'YY', h: H_PULSE_TRAY },
  { u: 6.3, v: 10.7, kind: 'YO', h: H_PULSE_TRAY },
  { u: 7.6, v: 10.75, kind: 'YY', h: H_PULSE_TRAY },
  { u: 8.6, v: 10.65, kind: 'YO', h: H_PULSE_TRAY },
  { u: 5.0, v: 11.5, kind: 'OY', h: H_PULSE_TRAY },
  { u: 6.4, v: 11.6, kind: 'YY', h: H_PULSE_TRAY },
  { u: 8.88, v: 11.62, kind: 'OY', h: H_PULSE_TRAY },
  { u: 3.65, v: 10.7, kind: 'YY', h: H_PULSE_TRAY },
]

type FlowSpec = {
  axis: 'u' | 'v'
  dir: 1 | -1
  start: number
  end: number
  fade: number
  cycle: number
}

type CarrierEntry = {
  base: THREE.Vector3
  h: number
  axis: 'u' | 'v'
  dir: 1 | -1
  start: number
  length: number
  fade: number
  phase0: number
  speed: number
  lane: number
  sway: number
  ay: number
  w: number
  phase: number
  scale: number
}

const FLOW_CYCLE = 1.65

const makeCarrierField = (
  points: [number, number][],
  h: number,
  flow: FlowSpec,
  seedBase: number,
  sizeBase: number
): CarrierEntry[] => {
  const length = flow.end - flow.start
  return points.map(([u, v], index) => {
    const n = seedBase + index * 1.73
    const along = flow.axis === 'u' ? u : v
    return {
      base: new THREE.Vector3(...planToWorld(u, h, v)),
      h,
      axis: flow.axis,
      dir: flow.dir,
      start: flow.start,
      length,
      fade: flow.fade,
      phase0: along - flow.start,
      // One shared speed per lane train: spacing from the static layout is kept
      // as the ions glide and wrap, like the live viewer's uniform phase step.
      speed: length / flow.cycle,
      lane: flow.axis === 'u' ? v : u,
      sway: 0.006 + seeded(n + 4.7) * 0.012,
      ay: 0.012 + seeded(n + 6.3) * 0.02,
      w: 0.9 + seeded(n + 9.2) * 0.9,
      phase: seeded(n + 13.7) * TAU,
      scale: sizeBase * (0.9 + seeded(n + 21.3) * 0.22),
    }
  })
}

// Carrier streams run at ~0.6 cycles/s like the live viewer: + holes stream
// across the PMOS tray (+U), - electrons along their NMOS pane channels. The
// start/end windows keep every base position fully opaque at t = 0.
const PLUS_FIELD = makeCarrierField(
  PLUS_POINTS,
  H_PLUS,
  { axis: 'u', dir: 1, start: 3.28, end: 8.95, fade: 0.25, cycle: FLOW_CYCLE },
  5.3,
  1
)

const MINUS_FIELD = [
  ...makeCarrierField(
    LL_MINUS_POINTS,
    H_MINUS,
    { axis: 'v', dir: 1, start: 1.59, end: 3.94, fade: 0.2, cycle: FLOW_CYCLE },
    31.7,
    0.9
  ),
  ...makeCarrierField(
    MIDL_MINUS_POINTS,
    H_MINUS,
    { axis: 'u', dir: 1, start: 3.12, end: 5.64, fade: 0.2, cycle: FLOW_CYCLE },
    63.1,
    0.9
  ),
  ...makeCarrierField(
    MIDR_MINUS_POINTS,
    H_MINUS,
    { axis: 'u', dir: 1, start: 6.3, end: 8.82, fade: 0.2, cycle: FLOW_CYCLE },
    91.7,
    0.9
  ),
]

const PULSE_FIELD = PULSE_POINTS.map((entry, index) => {
  const n = 71.3 + index * 2.41
  return {
    kind: entry.kind,
    base: new THREE.Vector3(...planToWorld(entry.u, entry.h, entry.v)),
    ax: 0.05 + seeded(n) * 0.06,
    az: 0.03 + seeded(n + 2.2) * 0.04,
    speed: 2.6 + seeded(n + 3.2) * 1.9,
    phase: seeded(n + 8.9) * TAU,
    scale: 0.92 + seeded(n + 15.6) * 0.18,
  }
})

const ICON_SIZE = 0.33
const PULSE_W = 0.38
const PULSE_H = 0.19

const CarrierField = ({ reduced }: { reduced: boolean }) => {
  const bank = useBank()
  const mats = useMemo(() => {
    const make = (map: THREE.Texture) =>
      new THREE.SpriteMaterial({
        map,
        color: 0xffffff,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      })
    return {
      plus: make(bank.plus),
      minus: make(bank.minus),
      YO: make(bank.pulseYO),
      OY: make(bank.pulseOY),
      YY: make(bank.pulseYY),
    }
  }, [bank])

  useEffect(
    () => () => {
      Object.values(mats).forEach((material) => material.dispose())
    },
    [mats]
  )

  const plusRefs = useRef<(THREE.Sprite | null)[]>([])
  const minusRefs = useRef<(THREE.Sprite | null)[]>([])
  const pulseRefs = useRef<(THREE.Sprite | null)[]>([])

  useFrame((state) => {
    if (reduced) return
    const t = state.clock.elapsedTime

    // Each carrier streams along its lane and wraps at the lane ends behind a
    // short feather, so ions dissolve into the contacts and re-enter cleanly
    // while the train keeps its original spacing.
    const move = (sprite: THREE.Sprite | null, entry: CarrierEntry) => {
      if (!sprite) return
      const raw = entry.phase0 + entry.dir * entry.speed * t
      let s = raw % entry.length
      if (s < 0) s += entry.length
      const feather = smooth01(s / entry.fade) * smooth01((entry.length - s) / entry.fade)
      if (feather <= 0.001) {
        sprite.visible = false
        return
      }
      sprite.visible = true
      const p = entry.phase
      const w = entry.w
      const sway = Math.sin(t * w * 0.9 + p) * entry.sway
      const along = entry.start + s
      const lane = entry.lane + sway
      const u = entry.axis === 'u' ? along : lane
      const v = entry.axis === 'u' ? lane : along
      const h = entry.h + Math.sin(t * w * 1.3 + p) * entry.ay
      sprite.position.set(u + A * h - 6, h, 7 - (v - B * h))
      const breathe = 1 + Math.sin(t * w * 1.7 + p * 1.3) * 0.045
      const sc = ICON_SIZE * entry.scale * breathe * feather
      sprite.scale.set(sc, sc, 1)
    }

    PLUS_FIELD.forEach((entry, index) => move(plusRefs.current[index], entry))
    MINUS_FIELD.forEach((entry, index) => move(minusRefs.current[index], entry))

    PULSE_FIELD.forEach((entry, index) => {
      const sprite = pulseRefs.current[index]
      if (!sprite) return
      const wave = Math.sin(t * entry.speed + entry.phase)
      const dx = Math.sin(t * 1.9 + entry.phase) * entry.ax
      const dz = Math.cos(t * 1.5 + entry.phase * 1.3) * entry.az
      sprite.position.set(entry.base.x + dx, entry.base.y, entry.base.z + dz)
      const stretch = 1 + 0.1 * wave
      const breathe = 0.9 + 0.14 * Math.sin(t * entry.speed * 0.8 + entry.phase)
      sprite.scale.set(PULSE_W * stretch * entry.scale * breathe, PULSE_H * entry.scale, 1)
    })
  })

  return (
    <group>
      {PLUS_FIELD.map((entry, index) => (
        <sprite
          key={`plus-${index}`}
          ref={(node) => {
            plusRefs.current[index] = node
          }}
          position={entry.base}
          scale={[ICON_SIZE * entry.scale, ICON_SIZE * entry.scale, 1]}
          renderOrder={52}
          material={mats.plus}
        />
      ))}
      {MINUS_FIELD.map((entry, index) => (
        <sprite
          key={`minus-${index}`}
          ref={(node) => {
            minusRefs.current[index] = node
          }}
          position={entry.base}
          scale={[ICON_SIZE * entry.scale, ICON_SIZE * entry.scale, 1]}
          renderOrder={51}
          material={mats.minus}
        />
      ))}
      {PULSE_FIELD.map((entry, index) => (
        <sprite
          key={`pulse-${index}`}
          ref={(node) => {
            pulseRefs.current[index] = node
          }}
          position={entry.base}
          scale={[PULSE_W * entry.scale, PULSE_H * entry.scale, 1]}
          renderOrder={50}
          material={mats[entry.kind]}
        />
      ))}
    </group>
  )
}

/* ------------------------------------------------------------------ *
 * Scene
 * ------------------------------------------------------------------ */

const GroundGrid = () => {
  const bank = useBank()
  return (
    <mesh rotation-x={-Math.PI / 2} position={[0, -0.74, 0]} renderOrder={-2}>
      <planeGeometry args={[32, 32]} />
      <meshBasicMaterial
        map={bank.grid}
        color="#4f6da9"
        transparent
        opacity={0.045}
        depthWrite={false}
        side={THREE.DoubleSide}
        forceSinglePass
        toneMapped={false}
      />
    </mesh>
  )
}

const Scene = ({
  reduced,
  zoomRef,
}: {
  reduced: boolean
  zoomRef: MutableRefObject<number>
}) => {
  const bank = useMemo(() => buildTextureBank(), [])
  return (
    <BankContext.Provider value={bank}>
      <CameraRig zoomRef={zoomRef} reduced={reduced} />
      <GroundGrid />
      <group>
        {BOXES.map((spec, index) => (
          <PBox key={spec.name} spec={spec} index={index} />
        ))}
      </group>
      <Decals />
      <CarrierField reduced={reduced} />
    </BankContext.Provider>
  )
}

/* ------------------------------------------------------------------ *
 * Component shell
 * ------------------------------------------------------------------ */

const ZOOM_MIN = 0.62
const ZOOM_MAX = 2.6

const AluChip3D = () => {
  const [ready, setReady] = useState(false)
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
  const [coarse, setCoarse] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  )
  const [visible, setVisible] = useState(true)
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const zoomRef = useRef(1)
  const invalidateRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    const pointerQuery = window.matchMedia('(pointer: coarse)')
    const sync = () => {
      setReduced(motionQuery.matches)
      setCoarse(pointerQuery.matches)
    }
    sync()
    motionQuery.addEventListener('change', sync)
    pointerQuery.addEventListener('change', sync)
    return () => {
      motionQuery.removeEventListener('change', sync)
      pointerQuery.removeEventListener('change', sync)
    }
  }, [])

  useEffect(() => {
    const element = frameRef.current
    if (!element) return undefined
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry.isIntersecting),
      { rootMargin: '160px' }
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const value = coarse ? 'pan-y' : 'none'
    let raf = 0
    let attempts = 0
    // The R3F canvas mounts once its container has been measured, which can be
    // a few frames after this effect first runs. Apply immediately when it is
    // already there and otherwise wait for the real canvas element.
    const apply = () => {
      const element = canvasRef.current
      if (!element) {
        if (attempts++ < 240) raf = window.requestAnimationFrame(apply)
        return
      }
      element.style.touchAction = value
      if (element.parentElement) element.parentElement.style.touchAction = value
    }
    apply()
    return () => window.cancelAnimationFrame(raf)
  }, [coarse])

  const zoomBy = (factor: number) => {
    zoomRef.current = THREE.MathUtils.clamp(zoomRef.current * factor, ZOOM_MIN, ZOOM_MAX)
    invalidateRef.current?.()
  }

  useEffect(() => {
    const element = frameRef.current
    if (!element) return undefined

    const handleWheel = (event: WheelEvent) => {
      const zooming = event.ctrlKey || event.metaKey
      if (!zooming) return
      event.preventDefault()
      ;(event as WheelEvent & { lenisStopPropagation?: boolean }).lenisStopPropagation = true
      if (event.deltaY === 0) return
      zoomBy(event.deltaY < 0 ? 1.08 : 1 / 1.08)
    }

    element.addEventListener('wheel', handleWheel, { capture: true, passive: false })
    return () => element.removeEventListener('wheel', handleWheel, { capture: true })
  }, [])

  return (
    <div
      ref={frameRef}
      className="absolute inset-0 select-none overflow-hidden"
      style={{ touchAction: coarse ? 'pan-y' : 'none' }}
    >
      <span className="sr-only">
        Animated isometric 3D integrated-circuit layout diorama: an orange active logic region wrapped by a
        floating yellow wireframe, green standard cells joined by translucent blue glass plates, blue metal
        rails, red diffusion bars and positive and negative charge carriers streaming through the layout.
        Ctrl or Cmd plus scroll to zoom.
      </span>

      {/* Soft navy pool that fades into the hero glow with no hard card edge */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(closest-side at 50% 52%, rgba(4,8,19,0.95) 0%, rgba(4,8,19,0.88) 58%, rgba(4,8,19,0.55) 82%, rgba(4,8,19,0) 100%)',
        }}
      />

      <Canvas
          flat
          orthographic
          aria-hidden="true"
          frameloop={visible && ready ? 'always' : 'never'}
          dpr={[1, 2]}
          gl={{ antialias: true, alpha: true, powerPreference: 'high-performance' }}
          camera={{ position: [18.487, 17.158, 19.403], near: 0.1, far: 90, zoom: 1 }}
          style={{
            position: 'absolute',
            inset: 0,
            background: 'transparent',
            opacity: ready ? 1 : 0,
            transition: reduced ? 'none' : 'opacity 160ms ease-out',
            touchAction: coarse ? 'pan-y' : 'none',
          }}
          onCreated={({ gl, scene, camera, invalidate }) => {
            gl.toneMapping = THREE.NoToneMapping
            // Skip synchronous shader-log diagnostics on first use.
            gl.debug.checkShaderErrors = false
            canvasRef.current = gl.domElement
            const touchAction = coarse ? 'pan-y' : 'none'
            gl.domElement.style.touchAction = touchAction
            if (gl.domElement.parentElement) {
              gl.domElement.parentElement.style.touchAction = touchAction
            }
            invalidateRef.current = invalidate
            // Link shader programs before the render loop starts so the first
            // frame never stalls on driver shader compilation. With
            // KHR_parallel_shader_compile (most desktop GPUs) compileAsync polls
            // non-blocking readiness; otherwise give the driver a short head
            // start while the main thread stays idle.
            const parallel = gl.extensions.has('KHR_parallel_shader_compile')
            const t0 = performance.now()
            const compiled = gl.compileAsync(scene, camera).catch(() => undefined)
            const painted = paintFinished()
            Promise.all([compiled, painted]).then(() => {
              const reveal = () => {
                const wait = parallel ? 0 : Math.max(0, 450 - (performance.now() - t0))
                if (wait > 0) window.setTimeout(() => setReady(true), wait)
                else setReady(true)
              }
              // Upload every painted map in short slices, then draw one frame
              // while the canvas is still hidden (opacity 0 until `ready`).
              // First-use texture upload, buffer setup and the initial draw
              // then finish before the intro starts, so the zoom-out glides
              // from its very first frame instead of freezing on the way in.
              const maps = collectMaps(scene)
              let next = 0
              const warm = () => {
                const start = performance.now()
                while (next < maps.length && performance.now() - start < 8) {
                  gl.initTexture(maps[next++])
                }
                if (next < maps.length) {
                  nextPaintTask(warm)
                  return
                }
                if (!reduced) {
                  // Warm the pipeline with the exact framing the intro opens on,
                  // so even if the browser presents the canvas once before the
                  // first animation frame there is no flash of the final size.
                  const ortho = camera as THREE.OrthographicCamera
                  ortho.zoom = 1 / INTRO_SCALE
                  ortho.updateProjectionMatrix()
                }
                gl.render(scene, camera)
                // The first full draw queues every texture upload and buffer
                // setup for the GPU process. Wait for that batch to finish on
                // the GPU through a fence (polled, never blocking the main
                // thread) while the canvas is still hidden, so the intro's
                // first frames do not stall behind the GPU backlog.
                const context = gl.getContext() as WebGL2RenderingContext
                const fence =
                  typeof context.fenceSync === 'function'
                    ? context.fenceSync(context.SYNC_GPU_COMMANDS_COMPLETE, 0)
                    : null
                if (fence && typeof context.clientWaitSync === 'function') {
                  context.flush()
                  let polls = 0
                  const check = () => {
                    const done =
                      context.clientWaitSync(fence, 0, 0) !== context.TIMEOUT_EXPIRED || polls++ > 240
                    if (!done) {
                      window.requestAnimationFrame(check)
                      return
                    }
                    context.deleteSync(fence)
                    reveal()
                  }
                  check()
                } else {
                  context.flush()
                  reveal()
                }
              }
              warm()
            })
          }}
        >
          <Scene reduced={reduced} zoomRef={zoomRef} />
        </Canvas>

    </div>
  )
}

export default AluChip3D
