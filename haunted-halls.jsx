import React, { useState, useEffect, useRef, useCallback } from "react";
import * as THREE from "three";

/* ============================================================
   HAUNTED HALLS — asymmetric jump-scare game
   - HAUNTERS build mazes and script the scares
   - SURVIVORS run them in first person: find candles, escape
   - Heart rate rises with every scare — max it and you SCREAM
   - Every scream scores for the map's Haunter
   - Shared map pool + daily Haunter / Survivor leaderboards
   ============================================================ */

const W = 13, H = 13, CELL = 4;
const EMPTY = 0, WALL = 1, START = 2, EXIT = 3, CANDLE = 4, HIDE = 5;
const TOOL_INFO = {
  wall: { icon: "🧱", label: "Wall", desc: "Blocks movement. Shape your maze. Tap again to remove." },
  erase: { icon: "🩹", label: "Erase", desc: "Clears whatever is on a tile." },
  start: { icon: "🚪", label: "Start", desc: "Where survivors spawn. Place exactly one." },
  exit: { icon: "⛩️", label: "Exit", desc: "Locked until all real candles are collected. Place exactly one." },
  candle: { icon: "🕯", label: "Candle", desc: "Survivors must collect every real candle to open the exit. Place 2–6." },
  hide: { icon: "🗄", label: "Wardrobe", desc: "Survivors can hide inside from THE HUNTER — if it didn't see them get in. They must hold their breath while it's close." },
  scream: { icon: "👻", label: "Screamer", desc: "INVISIBLE trigger tile — step on it and a full-screen horror face + shriek hits. +45 heart rate." },
  stalker: { icon: "🏃", label: "Stalker", desc: "INVISIBLE trigger — a ghost spawns BEHIND the survivor and hunts them for 7 seconds." },
  watcher: { icon: "🗿", label: "Watcher", desc: "INVISIBLE trigger — a figure appears that ONLY moves when they're not looking at it. It does not give up." },
  flicker: { icon: "💡", label: "Blackout", desc: "INVISIBLE trigger — kills their flashlight for a few seconds. +15 heart rate." },
  fake: { icon: "☠️", label: "Cursed candle", desc: "Looks EXACTLY like a real candle to survivors. Grabbing it fires a screamer. Not required for the exit." },
};
const TRIGGER_IDS = ["scream", "stalker", "watcher", "flicker", "fake"];

const fmt = (n) => Math.round(n).toLocaleString();
const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

async function sGet(key, shared = false) {
  try {
    const r = await window.storage.get(key, shared);
    return r ? JSON.parse(r.value) : null;
  } catch { return null; }
}
async function sSet(key, val, shared = false) {
  try { await window.storage.set(key, JSON.stringify(val), shared); return true; }
  catch { return false; }
}

/* ---------------- procedural horror audio ---------------- */
let AC = null;
const audio = {
  ensure() {
    if (!AC) AC = new (window.AudioContext || window.webkitAudioContext)();
    if (AC.state === "suspended") AC.resume();
    return AC;
  },
  noiseBuf(dur = 1) {
    const ctx = this.ensure();
    const b = ctx.createBuffer(1, ctx.sampleRate * dur, ctx.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return b;
  },
  _comp: null,
  master() {
    const ctx = this.ensure();
    if (!this._comp) {
      this._comp = ctx.createDynamicsCompressor();
      this._comp.threshold.value = -18;
      this._comp.ratio.value = 8;
      this._comp.connect(ctx.destination);
    }
    return this._comp;
  },
  scream() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime, out = this.master();
      // distorted noise blast
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(1.1);
      const shaper = ctx.createWaveShaper();
      const curve = new Float32Array(256);
      for (let i = 0; i < 256; i++) curve[i] = Math.tanh((i / 128 - 1) * 6);
      shaper.curve = curve;
      const nf = ctx.createBiquadFilter(); nf.type = "bandpass"; nf.frequency.value = 1500; nf.Q.value = 0.5;
      const ng = ctx.createGain(); ng.gain.setValueAtTime(1.2, t); ng.gain.exponentialRampToValueAtTime(0.001, t + 1.05);
      n.connect(nf).connect(shaper).connect(ng).connect(out); n.start(t);
      // sub-bass punch (the physical jolt)
      const sub = ctx.createOscillator(); sub.type = "sine";
      sub.frequency.setValueAtTime(110, t); sub.frequency.exponentialRampToValueAtTime(24, t + 0.5);
      const sg = ctx.createGain(); sg.gain.setValueAtTime(1.1, t); sg.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
      sub.connect(sg).connect(out); sub.start(t); sub.stop(t + 0.6);
      // dissonant shriek cluster, falling
      [830, 880, 1108, 1244].forEach((f, i) => {
        const o = ctx.createOscillator(); o.type = "sawtooth";
        o.frequency.setValueAtTime(f * (1 + i * 0.01), t);
        o.frequency.exponentialRampToValueAtTime(f * 0.22, t + 0.9);
        const g = ctx.createGain(); g.gain.setValueAtTime(0.3, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
        o.connect(g).connect(out); o.start(t); o.stop(t + 0.95);
      });
      // second delayed screech — the "it's still here" hit
      const o2 = ctx.createOscillator(); o2.type = "square";
      o2.frequency.setValueAtTime(420, t + 0.22); o2.frequency.exponentialRampToValueAtTime(1900, t + 0.34);
      o2.frequency.exponentialRampToValueAtTime(160, t + 0.85);
      const g2 = ctx.createGain(); g2.gain.setValueAtTime(0, t); g2.gain.setValueAtTime(0.28, t + 0.22);
      g2.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
      o2.connect(g2).connect(out); o2.start(t + 0.22); o2.stop(t + 0.95);
    } catch {}
  },
  step(vol = 0.5, pan = 0) {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(0.09);
      const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = 340;
      const g = ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
      const o = ctx.createOscillator(); o.type = "sine";
      o.frequency.setValueAtTime(85, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.09);
      const og = ctx.createGain(); og.gain.setValueAtTime(vol * 0.8, t); og.gain.exponentialRampToValueAtTime(0.001, t + 0.1);
      let tail = g, otail = og;
      if (ctx.createStereoPanner) {
        const p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan));
        g.connect(p); og.connect(p); tail = p; otail = null;
      }
      n.connect(f).connect(g); if (otail) { tail.connect(ctx.destination); otail.connect(ctx.destination); }
      else tail.connect(ctx.destination);
      o.connect(og);
      n.start(t); o.start(t); o.stop(t + 0.12);
    } catch {}
  },
  stinger() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime, out = this.master();
      [66, 99, 140].forEach((f) => {
        const o = ctx.createOscillator(); o.type = "sawtooth";
        o.frequency.setValueAtTime(f, t); o.frequency.linearRampToValueAtTime(f * 1.06, t + 0.7);
        const g = ctx.createGain(); g.gain.setValueAtTime(0.001, t);
        g.gain.exponentialRampToValueAtTime(0.4, t + 0.08); g.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
        o.connect(g).connect(out); o.start(t); o.stop(t + 0.95);
      });
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(0.7);
      const nf = ctx.createBiquadFilter(); nf.type = "highpass"; nf.frequency.value = 2000;
      const ng = ctx.createGain(); ng.gain.setValueAtTime(0.001, t);
      ng.gain.exponentialRampToValueAtTime(0.35, t + 0.25); ng.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
      n.connect(nf).connect(ng).connect(out); n.start(t);
    } catch {}
  },
  relief() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const o = ctx.createOscillator(); o.type = "sine";
      o.frequency.setValueAtTime(320, t); o.frequency.exponentialRampToValueAtTime(170, t + 1.1);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.12, t); g.gain.exponentialRampToValueAtTime(0.001, t + 1.2);
      o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 1.25);
    } catch {}
  },
  breath(vol = 0.12, pan = 0) {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(1.0);
      const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = 480; f.Q.value = 1.4;
      const g = ctx.createGain(); g.gain.setValueAtTime(0.001, t);
      g.gain.linearRampToValueAtTime(vol, t + 0.45); g.gain.linearRampToValueAtTime(0.001, t + 1.0);
      let tail = g;
      if (ctx.createStereoPanner) {
        const p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan));
        g.connect(p); tail = p;
      }
      n.connect(f).connect(g); tail.connect(ctx.destination); n.start(t);
    } catch {}
  },
  gasp() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(0.35);
      const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.Q.value = 2;
      f.frequency.setValueAtTime(500, t); f.frequency.exponentialRampToValueAtTime(1600, t + 0.3);
      const g = ctx.createGain(); g.gain.setValueAtTime(0.001, t);
      g.gain.exponentialRampToValueAtTime(0.4, t + 0.12); g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
      n.connect(f).connect(g).connect(ctx.destination); n.start(t);
    } catch {}
  },
  growl() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime, out = this.master();
      const o = ctx.createOscillator(); o.type = "sawtooth"; o.frequency.setValueAtTime(48, t);
      o.frequency.linearRampToValueAtTime(38, t + 0.7);
      const trem = ctx.createOscillator(); trem.frequency.value = 11;
      const tg = ctx.createGain(); tg.gain.value = 0.12;
      const g = ctx.createGain(); g.gain.setValueAtTime(0.28, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.75);
      trem.connect(tg).connect(g.gain);
      const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = 320;
      o.connect(f).connect(g).connect(out); o.start(t); o.stop(t + 0.8); trem.start(t); trem.stop(t + 0.8);
    } catch {}
  },
  thump(vol = 0.7, pan = 0) {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const o = ctx.createOscillator(); o.type = "sine";
      o.frequency.setValueAtTime(70, t); o.frequency.exponentialRampToValueAtTime(30, t + 0.25);
      const g = ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
      let tail = g;
      if (pan && ctx.createStereoPanner) {
        const p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan));
        g.connect(p); tail = p;
      }
      o.connect(g); tail.connect(ctx.destination); o.start(t); o.stop(t + 0.32);
    } catch {}
  },
  whisper(pan = 0) {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const n = ctx.createBufferSource(); n.buffer = this.noiseBuf(1.4);
      const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.frequency.setValueAtTime(2600, t);
      f.frequency.linearRampToValueAtTime(900, t + 1.3); f.Q.value = 4;
      const g = ctx.createGain(); g.gain.setValueAtTime(0.0, t);
      g.gain.linearRampToValueAtTime(0.14, t + 0.3); g.gain.linearRampToValueAtTime(0, t + 1.4);
      let tail = g;
      if (ctx.createStereoPanner) {
        const p = ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan));
        g.connect(p); tail = p;
      }
      n.connect(f).connect(g); tail.connect(ctx.destination); n.start(t);
    } catch {}
  },
  chime() {
    try {
      const ctx = this.ensure(), t = ctx.currentTime;
      const o = ctx.createOscillator(); o.type = "triangle"; o.frequency.value = 720;
      const g = ctx.createGain(); g.gain.setValueAtTime(0.18, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
      o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.5);
    } catch {}
  },
  drone: null,
  startDrone() {
    try {
      const ctx = this.ensure();
      if (this.drone) return;
      const o1 = ctx.createOscillator(); o1.type = "sine"; o1.frequency.value = 52;
      const o2 = ctx.createOscillator(); o2.type = "sine"; o2.frequency.value = 55.5;
      const g = ctx.createGain(); g.gain.value = 0.05;
      o1.connect(g); o2.connect(g); g.connect(ctx.destination);
      o1.start(); o2.start();
      this.drone = { o1, o2, g };
    } catch {}
  },
  stopDrone() {
    try { if (this.drone) { this.drone.o1.stop(); this.drone.o2.stop(); this.drone = null; } } catch {}
  },
};

/* ---------------- screamer face (procedural) ---------------- */
function drawScreamerFace(canvas) {
  const c = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
  const cx = w / 2, cy = h / 2;
  // black with red vignette
  c.fillStyle = "#000"; c.fillRect(0, 0, w, h);
  const vg = c.createRadialGradient(cx, cy, w * 0.2, cx, cy, w * 0.7);
  vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(90,0,0,0.55)");
  c.fillStyle = vg; c.fillRect(0, 0, w, h);
  // pale corpse face, high contrast
  const grad = c.createRadialGradient(cx - w * 0.04, cy - h * 0.05, 10, cx, cy, w * 0.38);
  grad.addColorStop(0, "#e8ead8"); grad.addColorStop(0.45, "#b9bda6");
  grad.addColorStop(0.78, "#5a5e48"); grad.addColorStop(1, "#000");
  c.fillStyle = grad;
  c.beginPath(); c.ellipse(cx, cy, w * 0.3, h * 0.4, 0.02, 0, Math.PI * 2); c.fill();
  // sunken cheek shadows
  c.fillStyle = "rgba(20,22,14,0.55)";
  c.beginPath(); c.ellipse(cx - w * 0.16, cy + h * 0.08, w * 0.07, h * 0.1, 0.4, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.ellipse(cx + w * 0.17, cy + h * 0.07, w * 0.07, h * 0.11, -0.4, 0, Math.PI * 2); c.fill();
  // enormous hollow eyes, red-rimmed, pupils fixed ON the viewer
  const eye = (x, y, rx, ry, rot) => {
    c.save(); c.translate(x, y); c.rotate(rot);
    c.strokeStyle = "rgba(140,10,10,0.8)"; c.lineWidth = 5;
    c.beginPath(); c.ellipse(0, 0, rx * 1.12, ry * 1.12, 0, 0, Math.PI * 2); c.stroke();
    const g2 = c.createRadialGradient(0, 0, 2, 0, 0, rx);
    g2.addColorStop(0, "#000"); g2.addColorStop(0.9, "#000"); g2.addColorStop(1, "#2a2a20");
    c.fillStyle = g2;
    c.beginPath(); c.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#f2f2ea";
    c.beginPath(); c.arc(0, 0, 3.2, 0, Math.PI * 2); c.fill();
    c.restore();
  };
  eye(cx - w * 0.115, cy - h * 0.11, w * 0.075, h * 0.095, -0.15);
  eye(cx + w * 0.12, cy - h * 0.095, w * 0.09, h * 0.078, 0.3);
  // bleeding cracks from the eyes
  c.strokeStyle = "rgba(110,8,8,0.85)"; c.lineWidth = 2.5;
  [[-0.115, -0.02], [-0.14, -0.01], [0.12, -0.005], [0.15, -0.02]].forEach(([ex, ey2]) => {
    c.beginPath();
    let x = cx + w * ex, y = cy + h * ey2;
    c.moveTo(x, y);
    for (let s = 0; s < 4; s++) { x += (Math.random() - 0.5) * 14; y += 18 + Math.random() * 14; c.lineTo(x, y); }
    c.stroke();
  });
  // nose slits
  c.fillStyle = "#0a0a06";
  c.beginPath(); c.ellipse(cx - 7, cy + h * 0.045, 4, 9, 0.2, 0, Math.PI * 2); c.fill();
  c.beginPath(); c.ellipse(cx + 7, cy + h * 0.045, 4, 9, -0.2, 0, Math.PI * 2); c.fill();
  // gaping mouth, unhinged wide
  c.fillStyle = "#000";
  c.beginPath(); c.ellipse(cx + w * 0.005, cy + h * 0.2, w * 0.13, h * 0.17, 0.03, 0, Math.PI * 2); c.fill();
  c.strokeStyle = "rgba(120,10,10,0.6)"; c.lineWidth = 4;
  c.beginPath(); c.ellipse(cx + w * 0.005, cy + h * 0.2, w * 0.13, h * 0.17, 0.03, 0, Math.PI * 2); c.stroke();
  // jagged teeth
  c.fillStyle = "#d8d8c4";
  for (let i = 0; i < 7; i++) {
    const tx = cx - w * 0.1 + i * w * 0.033 + (Math.random() - 0.5) * 4;
    const ty = cy + h * 0.065;
    const len = 12 + Math.random() * 14;
    c.beginPath(); c.moveTo(tx - 5, ty); c.lineTo(tx + 5, ty); c.lineTo(tx, ty + len); c.closePath(); c.fill();
  }
  for (let i = 0; i < 6; i++) {
    const tx = cx - w * 0.085 + i * w * 0.034 + (Math.random() - 0.5) * 4;
    const ty = cy + h * 0.345;
    const len = 10 + Math.random() * 12;
    c.beginPath(); c.moveTo(tx - 5, ty); c.lineTo(tx + 5, ty); c.lineTo(tx, ty - len); c.closePath(); c.fill();
  }
  // film grain
  const img = c.getImageData(0, 0, w, h), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const nz = (Math.random() - 0.5) * 34;
    d[i] += nz; d[i + 1] += nz; d[i + 2] += nz;
  }
  c.putImageData(img, 0, 0);
}

/* ---------------- map helpers ---------------- */
const emptyGrid = () => {
  const g = new Array(W * H).fill(EMPTY);
  // outer walls
  for (let x = 0; x < W; x++) { g[x] = WALL; g[(H - 1) * W + x] = WALL; }
  for (let y = 0; y < H; y++) { g[y * W] = WALL; g[y * W + W - 1] = WALL; }
  return g;
};

function validateMap(grid, triggers) {
  const start = grid.indexOf(START);
  const exit = grid.indexOf(EXIT);
  const candles = grid.reduce((a, v, i) => (v === CANDLE ? [...a, i] : a), []);
  if (start < 0) return "Place a start door 🚪";
  if (exit < 0) return "Place an exit ⛩️";
  if (candles.length < 2) return "Place at least 2 candles 🕯";
  if (candles.length > 6) return "Max 6 candles";
  if (triggers.length < 1) return "Place at least 1 scare";
  // BFS reachability
  const seen = new Set([start]);
  const q = [start];
  while (q.length) {
    const i = q.shift();
    const x = i % W, y = (i / W) | 0;
    [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dx, dy]) => {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
      const ni = ny * W + nx;
      if (grid[ni] !== WALL && !seen.has(ni)) { seen.add(ni); q.push(ni); }
    });
  }
  if (!seen.has(exit)) return "Exit is unreachable";
  for (const c of candles) if (!seen.has(c)) return "A candle is unreachable";
  for (const t of triggers) if (!seen.has(t.y * W + t.x)) return "A scare is in a wall/unreachable";
  return null;
}

/* ============================================================ */
export default function HauntedHalls() {
  const day = todayKey();
  const mountRef = useRef(null);
  const screamerRef = useRef(null);
  const joyBaseRef = useRef(null);
  const joyNubRef = useRef(null);

  const [screen, setScreen] = useState("loading"); // loading|name|home|build|play|results
  const [name, setName] = useState("");
  const nameRef = useRef("");
  useEffect(() => { nameRef.current = name; }, [name]);
  const [nameInput, setNameInput] = useState("");
  const [storageOk, setStorageOk] = useState(true);

  const [maps, setMaps] = useState([]);
  const [feed, setFeed] = useState([]);
  const [lbH, setLbH] = useState([]); // haunters
  const [lbS, setLbS] = useState([]); // survivors
  const [tab, setTab] = useState("maps");

  // builder
  const [grid, setGrid] = useState(emptyGrid);
  const [triggers, setTriggers] = useState([]);
  const [tool, setTool] = useState("wall");
  const [mapName, setMapName] = useState("");
  const [hunterLvl, setHunterLvl] = useState(1);
  const [buildErr, setBuildErr] = useState(null);
  const [publishing, setPublishing] = useState(false);

  // play
  const [currentMap, setCurrentMap] = useState(null);
  const [hud, setHud] = useState({ candles: 0, total: 0, hr: 0, time: 0, msg: null });
  const [scareFx, setScareFx] = useState(null); // 'screamer'|'panic'
  const [results, setResults] = useState(null);

  /* ------------- load ------------- */
  useEffect(() => {
    (async () => {
      const player = await sGet("hh:player");
      const [m, f, lh, ls] = await Promise.all([
        sGet("hh:maps", true),
        sGet(`hh:feed:${day}`, true),
        sGet(`hh:lbH:${day}`, true),
        sGet(`hh:lbS:${day}`, true),
      ]);
      if (m === null) {
        const ok = await sSet("hh:probe", 1);
        setStorageOk(ok);
      }
      setMaps(m || []);
      setFeed(f || []);
      setLbH(lh || []);
      setLbS(ls || []);
      if (player?.name) { setName(player.name); setScreen("home"); }
      else setScreen("name");
    })();
  }, [day]);

  const refreshShared = useCallback(async () => {
    const [m, f, lh, ls] = await Promise.all([
      sGet("hh:maps", true), sGet(`hh:feed:${day}`, true),
      sGet(`hh:lbH:${day}`, true), sGet(`hh:lbS:${day}`, true),
    ]);
    if (m) setMaps(m); if (f) setFeed(f);
    if (lh) setLbH(lh); if (ls) setLbS(ls);
  }, [day]);

  const postFeed = useCallback(async (text) => {
    const cur = (await sGet(`hh:feed:${day}`, true)) || [];
    const next = [{ t: text }, ...cur].slice(0, 18);
    setFeed(next);
    await sSet(`hh:feed:${day}`, next, true);
  }, [day]);

  const startName = async () => {
    const n = nameInput.trim().slice(0, 14);
    if (!n) return;
    setName(n);
    await sSet("hh:player", { name: n });
    setScreen("home");
  };

  /* ------------- builder ------------- */
  const paintCell = (i) => {
    const x = i % W, y = (i / W) | 0;
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) return; // border locked
    setBuildErr(null);
    if (TRIGGER_IDS.includes(tool)) {
      setGrid((g) => { const n = [...g]; if (n[i] === WALL || n[i] === START || n[i] === EXIT || n[i] === CANDLE) n[i] = EMPTY; return n; });
      setTriggers((t) => {
        const rest = t.filter((tr) => !(tr.x === x && tr.y === y));
        if (rest.length >= 10 && rest.length === t.length) return t;
        return [...rest, { x, y, t: tool }];
      });
      return;
    }
    setTriggers((t) => t.filter((tr) => !(tr.x === x && tr.y === y)));
    setGrid((g) => {
      const n = [...g];
      if (tool === "erase") { n[i] = EMPTY; return n; }
      if (tool === "start") { const p = n.indexOf(START); if (p >= 0) n[p] = EMPTY; n[i] = START; return n; }
      if (tool === "exit") { const p = n.indexOf(EXIT); if (p >= 0) n[p] = EMPTY; n[i] = EXIT; return n; }
      if (tool === "candle") { n[i] = n[i] === CANDLE ? EMPTY : CANDLE; return n; }
      if (tool === "hide") { n[i] = n[i] === HIDE ? EMPTY : HIDE; return n; }
      n[i] = n[i] === WALL ? EMPTY : WALL;
      return n;
    });
  };

  const publish = async () => {
    const err = validateMap(grid, triggers);
    if (err) { setBuildErr(err); return; }
    const nm = mapName.trim().slice(0, 20) || "Untitled Horror";
    setPublishing(true);
    const id = `${Date.now().toString(36)}${Math.floor(Math.random() * 999)}`;
    await sSet(`hh:map:${id}`, { grid, triggers, hunter: hunterLvl }, true);
    const cur = (await sGet("hh:maps", true)) || [];
    const meta = { id, name: nm, author: name, plays: 0, screams: 0, escapes: 0 };
    const next = [meta, ...cur].slice(0, 25);
    setMaps(next);
    await sSet("hh:maps", next, true);
    postFeed(`🏚️ ${name} opened a new house: "${nm}"`);
    setPublishing(false);
    setScreen("home");
  };

  /* ------------- play: results posting ------------- */
  const postResults = useCallback(async (mapMeta, screams, escaped, time) => {
    if (!storageOk) return;
    // map stats
    const cur = (await sGet("hh:maps", true)) || [];
    const next = cur.map((m) =>
      m.id === mapMeta.id
        ? { ...m, plays: m.plays + 1, screams: m.screams + screams, escapes: m.escapes + (escaped ? 1 : 0) }
        : m
    );
    setMaps(next);
    await sSet("hh:maps", next, true);
    // haunter lb (screams caused today, credited to map author)
    if (screams > 0 && mapMeta.author !== nameRef.current) {
      const lh = (await sGet(`hh:lbH:${day}`, true)) || [];
      const prev = lh.find((e) => e.n === mapMeta.author);
      const nlh = [...lh.filter((e) => e.n !== mapMeta.author), { n: mapMeta.author, s: (prev?.s || 0) + screams }]
        .sort((a, b) => b.s - a.s).slice(0, 30);
      setLbH(nlh);
      await sSet(`hh:lbH:${day}`, nlh, true);
    }
    // survivor lb
    if (escaped) {
      const ls = (await sGet(`hh:lbS:${day}`, true)) || [];
      const prev = ls.find((e) => e.n === nameRef.current);
      const nls = [...ls.filter((e) => e.n !== nameRef.current), { n: nameRef.current, e: (prev?.e || 0) + 1, t: Math.min(prev?.t || 9999, time) }]
        .sort((a, b) => b.e - a.e || a.t - b.t).slice(0, 30);
      setLbS(nls);
      await sSet(`hh:lbS:${day}`, nls, true);
    }
    // feed
    if (screams >= 2) postFeed(`😱 ${nameRef.current} screamed ${screams}× in ${mapMeta.author}'s "${mapMeta.name}"`);
    else if (escaped) postFeed(`🏃 ${nameRef.current} escaped "${mapMeta.name}" in ${time}s${screams ? ` (${screams} scream)` : " without a scream"}`);
  }, [day, storageOk, postFeed]);
  const postResultsRef = useRef(postResults);
  postResultsRef.current = postResults;

  const startRun = async (meta, test = false) => {
    audio.ensure(); // user gesture unlock
    const data = await sGet(`hh:map:${meta.id}`, true);
    if (!data) return;
    setCurrentMap({ meta: { ...meta, test }, ...data });
    setResults(null);
    setScreen("play");
  };

  const startTest = () => {
    const err = validateMap(grid, triggers);
    if (err) { setBuildErr(err); return; }
    audio.ensure();
    setCurrentMap({
      meta: { id: "test", name: mapName.trim() || "Test Run", author: name, test: true },
      grid: [...grid],
      triggers: [...triggers],
      hunter: hunterLvl,
    });
    setResults(null);
    setScreen("play");
  };

  /* ------------- FIRST PERSON ENGINE ------------- */
  useEffect(() => {
    if (screen !== "play" || !currentMap) return;
    const mount = mountRef.current;
    const { grid: mg, triggers: mt, meta } = currentMap;
    const sIdx = mg.indexOf(START);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.fog = new THREE.FogExp2(0x000000, 0.046);

    const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 100);
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    mount.appendChild(renderer.domElement);
    const resize = () => {
      renderer.setSize(mount.clientWidth, mount.clientHeight);
      camera.aspect = mount.clientWidth / mount.clientHeight;
      camera.updateProjectionMatrix();
    };
    resize();
    window.addEventListener("resize", resize);

    // materials
    const wallMat = new THREE.MeshLambertMaterial({ color: 0x4a4238 });
    const floorMat = new THREE.MeshLambertMaterial({ color: 0x1c1914 });
    const ceilMat = new THREE.MeshLambertMaterial({ color: 0x14110c });
    const candleMat = new THREE.MeshLambertMaterial({ color: 0xd8c9a0, emissive: 0x332200 });
    const flameMat = new THREE.MeshBasicMaterial({ color: 0xffb545 });
    const exitMatLocked = new THREE.MeshLambertMaterial({ color: 0x5a1010, emissive: 0x2a0404 });
    const exitMatOpen = new THREE.MeshLambertMaterial({ color: 0x1a5a2a, emissive: 0x0a3a14 });

    // floor + ceiling
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(W * CELL, H * CELL), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set((W * CELL) / 2, 0, (H * CELL) / 2);
    scene.add(floor);
    const ceil = new THREE.Mesh(new THREE.PlaneGeometry(W * CELL, H * CELL), ceilMat);
    ceil.rotation.x = Math.PI / 2;
    ceil.position.set((W * CELL) / 2, 3.4, (H * CELL) / 2);
    scene.add(ceil);

    // walls
    const wallGeo = new THREE.BoxGeometry(CELL, 3.4, CELL);
    for (let i = 0; i < mg.length; i++) {
      if (mg[i] !== WALL) continue;
      const x = i % W, y = (i / W) | 0;
      const m = new THREE.Mesh(wallGeo, wallMat);
      m.position.set(x * CELL + CELL / 2, 1.7, y * CELL + CELL / 2);
      scene.add(m);
    }

    // candles (real + fake look identical)
    const candleObjs = [];
    const addCandle = (x, y, isFake) => {
      const g = new THREE.Group();
      const stick = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 0.7, 8), candleMat);
      stick.position.y = 0.75;
      const flame = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.28, 6), flameMat);
      flame.position.y = 1.24;
      const base = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.4, 0.4, 8), wallMat);
      base.position.y = 0.2;
      const light = new THREE.PointLight(0xffa030, 0.7, 7, 1.8);
      light.position.y = 1.3;
      g.add(base, stick, flame, light);
      g.position.set(x * CELL + CELL / 2, 0, y * CELL + CELL / 2);
      scene.add(g);
      candleObjs.push({ g, x, y, isFake, taken: false, flame });
    };
    let totalReal = 0;
    for (let i = 0; i < mg.length; i++) {
      if (mg[i] === CANDLE) { addCandle(i % W, (i / W) | 0, false); totalReal++; }
    }
    mt.filter((t) => t.t === "fake").forEach((t) => addCandle(t.x, t.y, true));

    // exit
    const exitIdx = mg.indexOf(EXIT);
    const ex = exitIdx % W, ey = (exitIdx / W) | 0;
    const exitMesh = new THREE.Mesh(new THREE.BoxGeometry(1.6, 2.6, 0.4), exitMatLocked);
    exitMesh.position.set(ex * CELL + CELL / 2, 1.3, ey * CELL + CELL / 2);
    scene.add(exitMesh);
    const exitGlow = new THREE.PointLight(0xff2020, 0.5, 6);
    exitGlow.position.set(ex * CELL + CELL / 2, 2, ey * CELL + CELL / 2);
    scene.add(exitGlow);

    // ghost (stalker)
    const ghost = new THREE.Group();
    const gBody = new THREE.Mesh(
      new THREE.ConeGeometry(0.55, 2.0, 8),
      new THREE.MeshLambertMaterial({ color: 0x0a0a0f })
    );
    gBody.position.y = 1.0;
    const gHead = new THREE.Mesh(new THREE.SphereGeometry(0.38, 8, 8),
      new THREE.MeshLambertMaterial({ color: 0x12121a }));
    gHead.position.y = 2.05;
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const e1 = new THREE.Mesh(new THREE.SphereGeometry(0.06, 6, 6), eyeMat);
    e1.position.set(-0.13, 2.1, 0.3);
    const e2 = e1.clone(); e2.position.x = 0.13;
    ghost.add(gBody, gHead, e1, e2);
    ghost.visible = false;
    scene.add(ghost);

    // watcher (only moves when unseen)
    const watcher = new THREE.Group();
    const wBody = new THREE.Mesh(new THREE.BoxGeometry(0.7, 2.1, 0.5),
      new THREE.MeshLambertMaterial({ color: 0x3a3a42 }));
    wBody.position.y = 1.05;
    const wHead = new THREE.Mesh(new THREE.SphereGeometry(0.32, 8, 8),
      new THREE.MeshLambertMaterial({ color: 0x4a4a52 }));
    wHead.position.y = 2.3;
    const we1 = new THREE.Mesh(new THREE.SphereGeometry(0.05, 6, 6), eyeMat);
    we1.position.set(-0.11, 2.34, 0.27);
    const we2 = we1.clone(); we2.position.x = 0.11;
    watcher.add(wBody, wHead, we1, we2);
    watcher.visible = false;
    scene.add(watcher);

    // ---- wardrobes (hide spots) ----
    const hideSpots = [];
    const wardMat = new THREE.MeshLambertMaterial({ color: 0x4a3520 });
    const wardDark = new THREE.MeshLambertMaterial({ color: 0x1a1208 });
    for (let i = 0; i < mg.length; i++) {
      if (mg[i] !== HIDE) continue;
      const x = i % W, y = (i / W) | 0;
      const g = new THREE.Group();
      const box = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.7, 1.1), wardMat);
      box.position.y = 1.35;
      const slit = new THREE.Mesh(new THREE.BoxGeometry(0.16, 1.6, 0.06), wardDark);
      slit.position.set(0, 1.5, 0.56);
      g.add(box, slit);
      g.position.set(x * CELL + CELL / 2, 0, y * CELL + CELL / 2);
      scene.add(g);
      hideSpots.push({ x: g.position.x, z: g.position.z });
    }

    // ---- THE HUNTER ----
    const hunterLevel = currentMap.hunter ?? 1; // 0 dormant, 1 prowling, 2 relentless
    const hunter = new THREE.Group();
    const hBody = new THREE.Mesh(new THREE.ConeGeometry(0.62, 2.6, 8),
      new THREE.MeshLambertMaterial({ color: 0x060608 }));
    hBody.position.y = 1.3;
    const hHead = new THREE.Mesh(new THREE.SphereGeometry(0.4, 8, 8),
      new THREE.MeshLambertMaterial({ color: 0x0a0a10 }));
    hHead.position.y = 2.65;
    const redEye = new THREE.MeshBasicMaterial({ color: 0xff1a1a });
    const he1 = new THREE.Mesh(new THREE.SphereGeometry(0.07, 6, 6), redEye);
    he1.position.set(-0.14, 2.7, 0.34);
    const he2 = he1.clone(); he2.position.x = 0.14;
    hunter.add(hBody, hHead, he1, he2);
    scene.add(hunter);

    // pathfinding + line of sight helpers
    const openCell = (i) => mg[i] !== WALL;
    const bfsPath = (fromI, toI) => {
      if (fromI === toI) return [toI];
      const prev = new Map([[fromI, -1]]);
      const q = [fromI];
      while (q.length) {
        const i = q.shift();
        if (i === toI) break;
        const x = i % W, y = (i / W) | 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const ni = ny * W + nx;
          if (!openCell(ni) || prev.has(ni)) continue;
          prev.set(ni, i);
          q.push(ni);
        }
      }
      if (!prev.has(toI)) return [];
      const path = [];
      let cur = toI;
      while (cur !== -1) { path.unshift(cur); cur = prev.get(cur); }
      return path.slice(1);
    };
    const hasLOS = (ax, az, bx, bz) => {
      const dx = bx - ax, dz = bz - az;
      const dist = Math.hypot(dx, dz);
      const steps = Math.ceil(dist / 0.6);
      for (let i = 1; i < steps; i++) {
        if (isWallAt(ax + (dx * i) / steps, az + (dz * i) / steps)) return false;
      }
      return true;
    };
    const cellOf = (wx, wz) => ((wz / CELL) | 0) * W + ((wx / CELL) | 0);
    // spawn at farthest open cell from start
    {
      const distMap = new Map([[sIdx, 0]]);
      const q = [sIdx];
      let farI = sIdx, farD = 0;
      while (q.length) {
        const i = q.shift(), dd = distMap.get(i);
        if (dd > farD) { farD = dd; farI = i; }
        const x = i % W, y = (i / W) | 0;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const ni = (y + dy) * W + (x + dx);
          if ((x + dx) < 0 || (y + dy) < 0 || (x + dx) >= W || (y + dy) >= H) continue;
          if (!openCell(ni) || distMap.has(ni)) continue;
          distMap.set(ni, dd + 1);
          q.push(ni);
        }
      }
      hunter.position.set((farI % W) * CELL + CELL / 2, 0, ((farI / W) | 0) * CELL + CELL / 2);
    }
    const HT = {
      state: hunterLevel === 2 ? 1 : 0, // 0 asleep, 1 prowl, 2 chase, 3 search
      wakeT: hunterLevel === 1 ? 16 : Infinity, // dormant wakes on fear instead
      path: [], repathT: 0, losT: 0,
      lastSeen: null, lostT: 0,
      stepT: 0, breathT: 0, beatT: 0, snare: false,
      sawHide: false, spawn: hunter.position.clone(),
    };
    hunter.visible = HT.state !== 0;

    // ambient + flashlight + player glow
    scene.add(new THREE.AmbientLight(0x2e2e3a, 1.15));
    const playerGlow = new THREE.PointLight(0x9a8a68, 0.6, 10, 1.5);
    scene.add(playerGlow);
    const flash = new THREE.SpotLight(0xfff0cc, 2.7, 38, Math.PI / 4.4, 0.5, 1.1);
    const flashTarget = new THREE.Object3D();
    scene.add(flash, flashTarget);
    flash.target = flashTarget;

    /* ----- player state ----- */
    const P = {
      x: (sIdx % W) * CELL + CELL / 2,
      z: ((sIdx / W) | 0) * CELL + CELL / 2,
      yaw: 0, pitch: 0,
      hr: 0, screams: 0, candles: 0,
      frozen: 0, flashOn: true, flashTimer: 0,
      start: performance.now(), done: false,
      ghostT: 0, watcherT: 0,
      shots: [],
      nextWhisper: 6 + Math.random() * 5,
      nextKnock: 8 + Math.random() * 6,
      hidden: false, hideAcc: 0, hideCd: 0,
      breath: 1, holding: false,
      closeCalls: 0, caught: 0, inChase: false,
      nextGlimpse: 16 + Math.random() * 14,
      fired: new Set(),
      shake: 0,
    };
    // face toward open space
    const sx0 = sIdx % W, sy0 = (sIdx / W) | 0;
    if (mg[sy0 * W + sx0 + 1] !== WALL) P.yaw = -Math.PI / 2;
    else if (mg[(sy0 + 1) * W + sx0] !== WALL) P.yaw = Math.PI;
    else if (mg[sy0 * W + sx0 - 1] !== WALL) P.yaw = Math.PI / 2;

    const isWallAt = (wx, wz) => {
      const gx = (wx / CELL) | 0, gz = (wz / CELL) | 0;
      if (gx < 0 || gz < 0 || gx >= W || gz >= H) return true;
      return mg[gz * W + gx] === WALL;
    };
    const collideMove = (nx, nz) => {
      const r = 0.45;
      // x then z, sliding
      if (!isWallAt(nx + r, P.z) && !isWallAt(nx - r, P.z) &&
          !isWallAt(nx + r, P.z + r) && !isWallAt(nx - r, P.z - r) &&
          !isWallAt(nx + r, P.z - r) && !isWallAt(nx - r, P.z + r)) P.x = nx;
      if (!isWallAt(P.x, nz + r) && !isWallAt(P.x, nz - r) &&
          !isWallAt(P.x + r, nz + r) && !isWallAt(P.x - r, nz - r) &&
          !isWallAt(P.x - r, nz + r) && !isWallAt(P.x + r, nz - r)) P.z = nz;
    };

    /* ----- input: pointer events (touch + mouse) ----- */
    const input = { keys: {} };
    const joy = { id: null, sx: 0, sy: 0, dx: 0, dy: 0 };
    const look = { id: null, lx: 0, ly: 0 };
    const el = renderer.domElement;
    el.style.touchAction = "none";

    const onKey = (e, down) => {
      input.keys[e.key.toLowerCase()] = down;
      if ([" ", "arrowup", "arrowdown"].includes(e.key.toLowerCase())) e.preventDefault();
    };
    const kd = (e) => onKey(e, true), ku = (e) => onKey(e, false);
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);

    const joyBase = joyBaseRef.current, joyNub = joyNubRef.current;
    const showJoy = (x, y) => {
      if (!joyBase) return;
      joyBase.style.display = "block";
      joyBase.style.left = x - 55 + "px";
      joyBase.style.top = y - 55 + "px";
    };
    const moveNub = () => {
      if (joyNub) joyNub.style.transform = `translate(${joy.dx}px, ${joy.dy}px)`;
    };
    const hideJoy = () => {
      if (joyBase) joyBase.style.display = "none";
      if (joyNub) joyNub.style.transform = "translate(0,0)";
    };

    const onPD = (e) => {
      try { el.setPointerCapture(e.pointerId); } catch {}
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (e.pointerType !== "mouse" && x < rect.width * 0.45 && joy.id === null) {
        joy.id = e.pointerId; joy.sx = e.clientX; joy.sy = e.clientY; joy.dx = 0; joy.dy = 0;
        showJoy(x, e.clientY - rect.top);
      } else if (look.id === null) {
        look.id = e.pointerId; look.lx = e.clientX; look.ly = e.clientY;
      }
      if (e.pointerType !== "mouse") e.preventDefault();
    };
    const onPM = (e) => {
      if (e.pointerId === joy.id) {
        joy.dx = Math.max(-55, Math.min(55, e.clientX - joy.sx));
        joy.dy = Math.max(-55, Math.min(55, e.clientY - joy.sy));
        moveNub();
      } else if (e.pointerId === look.id) {
        P.yaw -= (e.clientX - look.lx) * 0.0045;
        P.pitch = Math.max(-0.5, Math.min(0.5, P.pitch - (e.clientY - look.ly) * 0.003));
        look.lx = e.clientX; look.ly = e.clientY;
      }
      if (e.pointerType !== "mouse") e.preventDefault();
    };
    const onPU = (e) => {
      if (e.pointerId === joy.id) { joy.id = null; joy.dx = 0; joy.dy = 0; hideJoy(); }
      if (e.pointerId === look.id) look.id = null;
    };
    el.addEventListener("pointerdown", onPD);
    el.addEventListener("pointermove", onPM);
    el.addEventListener("pointerup", onPU);
    el.addEventListener("pointercancel", onPU);

    audio.startDrone();

    /* ----- scare helpers ----- */
    const doScreamer = (big = true) => {
      audio.scream();
      P.hr += big ? 45 : 30;
      P.shake = 1;
      setScareFx("screamer");
      setTimeout(() => setScareFx(null), big ? 750 : 550);
    };
    const doFlicker = () => {
      audio.thump(1.0);
      P.flashOn = false;
      P.flashTimer = 2.1;
      P.hr += 20;
      P.shake = 0.6;
      setTimeout(() => audio.whisper((Math.random() * 2 - 1)), 500);
    };
    const spawnGhost = (tx, tz) => {
      audio.whisper();
      ghost.visible = true;
      ghost.position.set(tx, 0, tz);
      P.ghostT = 7;
      P.hr += 10;
    };
    const spawnWatcher = (tx, tz) => {
      audio.whisper();
      watcher.visible = true;
      watcher.position.set(tx, 0, tz);
      P.watcherT = 22;
      P.hr += 8;
    };
    const takeShot = () => {
      try {
        renderer.render(scene, camera);
        if (P.shots.length < 3) {
          P.shots.push({
            img: renderer.domElement.toDataURL("image/jpeg", 0.45),
            t: Math.round((performance.now() - P.start) / 1000),
          });
        }
      } catch {}
    };

    let heartAccum = 0;

    /* ----- end run ----- */
    const finish = (escaped) => {
      if (P.done) return;
      P.done = true;
      audio.stopDrone();
      const time = Math.round((performance.now() - P.start) / 1000);
      const res = { escaped, screams: P.screams, candles: P.candles, total: totalReal, time, meta, shots: P.shots, closeCalls: P.closeCalls, caught: P.caught };
      setResults(res);
      if (!meta.test) postResultsRef.current(meta, P.screams, escaped, time);
      setTimeout(() => setScreen("results"), escaped ? 400 : 900);
    };
    // expose quit
    quitRef.current = () => finish(false);

    /* ----- loop ----- */
    let last = performance.now();
    let hudAccum = 0;
    let raf;
    const loop = (now) => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (P.done) { renderer.render(scene, camera); return; }

      // input vector
      let f = 0, s = 0;
      if (input.keys["w"] || input.keys["arrowup"]) f += 1;
      if (input.keys["s"] || input.keys["arrowdown"]) f -= 1;
      if (input.keys["a"] || input.keys["arrowleft"]) s -= 1;
      if (input.keys["d"] || input.keys["arrowright"]) s += 1;
      if (joy.id !== null) { f += -joy.dy / 55; s += joy.dx / 55; }
      const panic = P.hr > 80;
      const chase = HT.state === 2;
      const spd = P.frozen > 0 || P.hidden ? 0 : chase ? 4.3 : panic ? 2.7 : 3.6;
      const sin = Math.sin(P.yaw), cos = Math.cos(P.yaw);
      const vx = (s * cos - f * sin) * spd * dt;
      const vz = (-f * cos - s * sin) * spd * dt;
      collideMove(P.x + vx, P.z + vz);

      if (P.frozen > 0) P.frozen -= dt;
      if (!P.flashOn) {
        P.flashTimer -= dt;
        if (P.flashTimer <= 0) P.flashOn = true;
      }
      P.hr = Math.max(0, P.hr - 3.2 * dt);
      P.shake = Math.max(0, P.shake - 2.5 * dt);

      // scream threshold
      if (P.hr >= 100) {
        P.hr = 55;
        P.screams++;
        P.frozen = 1.4;
        takeShot();
        doScreamer(true);
      }

      // heartbeat audio
      heartAccum += dt;
      const beatInt = P.hr > 75 ? 0.4 : P.hr > 45 ? 0.7 : 1.15;
      if (P.hr > 30 && heartAccum > beatInt) {
        heartAccum = 0;
        audio.thump(0.15 + P.hr / 400);
      }

      // triggers
      const gx = (P.x / CELL) | 0, gz = (P.z / CELL) | 0;
      mt.forEach((t) => {
        if (t.t === "fake") return; // handled by candle pickup
        const key = `${t.x},${t.y},${t.t}`;
        if (P.fired.has(key)) return;
        if (t.x === gx && t.y === gz) {
          P.fired.add(key);
          if (t.t === "scream") doScreamer(true);
          else if (t.t === "flicker") doFlicker();
          else if (t.t === "watcher") {
            spawnWatcher(t.x * CELL + CELL / 2, t.y * CELL + CELL / 2);
          }
          else if (t.t === "stalker") {
            // spawn behind player
            const bx = P.x + Math.sin(P.yaw) * 5, bz = P.z + Math.cos(P.yaw) * 5;
            spawnGhost(isWallAt(bx, bz) ? t.x * CELL + CELL / 2 : bx, isWallAt(bx, bz) ? t.y * CELL + CELL / 2 : bz);
          }
        }
      });

      // ghost chase
      if (P.ghostT > 0) {
        P.ghostT -= dt;
        const dx = P.x - ghost.position.x, dz = P.z - ghost.position.z;
        const d = Math.hypot(dx, dz);
        const gs = 3.3 * dt;
        let nx = ghost.position.x + (dx / (d || 1)) * gs;
        let nz = ghost.position.z + (dz / (d || 1)) * gs;
        if (!isWallAt(nx, ghost.position.z)) ghost.position.x = nx;
        if (!isWallAt(ghost.position.x, nz)) ghost.position.z = nz;
        ghost.position.y = Math.sin(now * 0.006) * 0.12;
        ghost.lookAt(P.x, 1, P.z);
        P.hr += 4.5 * dt; // dread while hunted
        if (d < 4.5 && now - (P.lastGrowl || 0) > 850) {
          P.lastGrowl = now;
          audio.growl();
          P.shake = Math.max(P.shake, 0.3);
        }
        if (d < 1.0) {
          P.ghostT = 0;
          ghost.visible = false;
          takeShot();
          doScreamer(true);
          P.hr += 10;
        }
        if (P.ghostT <= 0) ghost.visible = false;
      }

      // watcher: only moves when you're NOT looking at it
      if (P.watcherT > 0) {
        P.watcherT -= dt;
        const dx = P.x - watcher.position.x, dz = P.z - watcher.position.z;
        const d = Math.hypot(dx, dz) || 1;
        // is it in the player's view cone?
        const fx = -Math.sin(P.yaw), fz = -Math.cos(P.yaw);
        const seen = (-dx / d) * fx + (-dz / d) * fz > 0.42;
        if (!seen) {
          const ws = 4.4 * dt;
          const nx = watcher.position.x + (dx / d) * ws;
          const nz = watcher.position.z + (dz / d) * ws;
          if (!isWallAt(nx, watcher.position.z)) watcher.position.x = nx;
          if (!isWallAt(watcher.position.x, nz)) watcher.position.z = nz;
        }
        watcher.lookAt(P.x, 1.2, P.z);
        P.hr += 2.2 * dt;
        if (d < 1.0) {
          P.watcherT = 0;
          watcher.visible = false;
          takeShot();
          doScreamer(true);
          P.hr += 15;
        }
        if (P.watcherT <= 0) watcher.visible = false;
      }

      /* ===== THE HUNTER ===== */
      const hdx = P.x - hunter.position.x, hdz = P.z - hunter.position.z;
      const hDist = Math.hypot(hdx, hdz);
      const rightPan = (hdx / (hDist || 1)) * Math.cos(P.yaw) - (hdz / (hDist || 1)) * Math.sin(P.yaw);

      // waking up
      if (HT.state === 0) {
        HT.wakeT -= dt;
        const fearWake = hunterLevel === 0 && (P.hr > 55 || P.screams > 0);
        if (HT.wakeT <= 0 || fearWake) {
          HT.state = 1;
          hunter.visible = true;
          audio.growl();
        }
      }

      const hunterCatch = () => {
        P.caught++;
        P.screams++;
        P.hidden = false;
        P.inChase = false;
        HT.state = 1; HT.path = []; HT.sawHide = false;
        hunter.position.copy(HT.spawn);
        takeShot();
        doScreamer(true);
        // dragged back into the dark
        P.x = (sIdx % W) * CELL + CELL / 2;
        P.z = ((sIdx / W) | 0) * CELL + CELL / 2;
        P.hr = 70;
        P.frozen = 1.3;
      };

      if (HT.state > 0) {
        // perception (throttled)
        HT.losT -= dt;
        if (HT.losT <= 0) {
          HT.losT = 0.15;
          const visible = !P.hidden && hDist < 15 && hasLOS(hunter.position.x, hunter.position.z, P.x, P.z);
          if (visible && HT.state !== 2) {
            HT.state = 2;
            P.inChase = true;
            HT.lostT = 0;
            audio.stinger();
            P.hr += 12;
          } else if (HT.state === 2) {
            if (visible) { HT.lostT = 0; HT.lastSeen = { x: P.x, z: P.z }; }
            else {
              HT.lostT += 0.15;
              if (HT.lostT > 3.2) {
                // lost them — the relief moment
                HT.state = 3;
                if (P.inChase) { P.closeCalls++; P.inChase = false; audio.relief(); }
              }
            }
          }
          // hidden but heart pounding too loud, and it's right there
          if (P.hidden && !P.holding && P.hr > 65 && hDist < 4.5) HT.sawHide = true;
          if (P.hidden && HT.sawHide && hDist < 2.2) hunterCatch();
        }

        // movement
        HT.repathT -= dt;
        let targetI = null;
        if (HT.state === 2) {
          if (HT.repathT <= 0) { HT.repathT = 0.55; targetI = cellOf(P.hidden && !HT.sawHide ? HT.lastSeen?.x ?? P.x : P.x, P.hidden && !HT.sawHide ? HT.lastSeen?.z ?? P.z : P.z); }
        } else if (HT.state === 3) {
          if (HT.path.length === 0 && HT.lastSeen) { targetI = cellOf(HT.lastSeen.x, HT.lastSeen.z); HT.lastSeen = null; }
          else if (HT.path.length === 0) HT.state = 1;
        } else if (HT.state === 1) {
          if (HT.path.length === 0 && HT.repathT <= 0) {
            HT.repathT = 1.2;
            // wander toward a random open cell
            let tries = 8;
            while (tries--) {
              const ri = Math.floor(Math.random() * mg.length);
              if (openCell(ri)) { targetI = ri; break; }
            }
          }
        }
        if (targetI !== null) HT.path = bfsPath(cellOf(hunter.position.x, hunter.position.z), targetI);

        if (HT.path.length > 0) {
          const ni = HT.path[0];
          const tx = (ni % W) * CELL + CELL / 2, tz = ((ni / W) | 0) * CELL + CELL / 2;
          const ddx = tx - hunter.position.x, ddz = tz - hunter.position.z;
          const dd = Math.hypot(ddx, ddz) || 1;
          const hs = (HT.state === 2 ? 4.0 : HT.state === 3 ? 2.8 : 1.7) * dt;
          hunter.position.x += (ddx / dd) * hs;
          hunter.position.z += (ddz / dd) * hs;
          if (dd < 0.5) HT.path.shift();
        }
        hunter.position.y = Math.sin(now * 0.004) * 0.06;
        hunter.lookAt(P.x, 1.4, P.z);

        // footsteps — audible approach, panned
        HT.stepT -= dt;
        if (HT.stepT <= 0 && hDist < 26) {
          HT.stepT = HT.state === 2 ? 0.34 : HT.state === 3 ? 0.48 : 0.68;
          audio.step(Math.min(0.75, 2.6 / (hDist + 0.5)), rightPan);
        }
        // breathing when it's near but not charging
        HT.breathT -= dt;
        if (HT.breathT <= 0 && HT.state !== 2 && hDist < 9) {
          HT.breathT = 2.4;
          audio.breath(Math.min(0.2, 0.9 / hDist), rightPan);
          P.hr += 3;
        }
        // chase drums
        if (HT.state === 2) {
          HT.beatT -= dt;
          if (HT.beatT <= 0) {
            HT.beatT = 0.42;
            HT.snare = !HT.snare;
            if (HT.snare) audio.thump(0.5); else audio.step(0.45, 0);
          }
          P.hr += 5 * dt;
          // caught in the open
          if (!P.hidden && hDist < 1.15) hunterCatch();
        }
      }

      /* ===== hiding ===== */
      if (P.hideCd > 0) P.hideCd -= dt;
      if (!P.hidden && P.hideCd <= 0) {
        for (const hsp of hideSpots) {
          if (Math.hypot(hsp.x - P.x, hsp.z - P.z) < 1.05) {
            P.hidden = true;
            P.hideAcc = 0;
            P.breath = 1;
            // did it watch you climb in?
            HT.sawHide = HT.state === 2 && hDist < 8 && hasLOS(hunter.position.x, hunter.position.z, P.x, P.z);
            P.x = hsp.x; P.z = hsp.z;
            audio.thump(0.4);
            break;
          }
        }
      }
      if (P.hidden) {
        // step out with sustained movement input
        if (Math.abs(f) + Math.abs(s) > 0.5) {
          P.hideAcc += dt;
          if (P.hideAcc > 0.35) { P.hidden = false; P.hideCd = 1.8; HT.sawHide = false; }
        } else P.hideAcc = 0;
        // hold breath: press and hold anywhere (or space)
        P.holding = joy.id !== null || look.id !== null || !!input.keys[" "];
        if (P.holding) {
          P.breath = Math.max(0, P.breath - dt / 6.5);
          P.hr = Math.max(0, P.hr - 7 * dt);
          if (P.breath <= 0) {
            P.holding = false;
            P.breath = 0.35;
            audio.gasp();
            P.hr += 18;
            if (HT.state > 0 && hDist < 13) { HT.lastSeen = { x: P.x, z: P.z }; HT.state = 3; HT.path = []; }
          }
        } else {
          P.breath = Math.min(1, P.breath + dt / 3);
          if (HT.state > 0 && hDist < 6) P.hr += 6 * dt; // it's RIGHT there
        }
      }

      /* ===== peripheral glimpses ===== */
      P.nextGlimpse -= dt;
      if (P.nextGlimpse <= 0) {
        P.nextGlimpse = 20 + Math.random() * 16;
        if (HT.state !== 2 && !P.hidden && !watcher.visible) {
          const side = Math.random() < 0.5 ? -1 : 1;
          const gx2 = P.x - Math.sin(P.yaw + side * 0.55) * 7;
          const gz2 = P.z - Math.cos(P.yaw + side * 0.55) * 7;
          if (!isWallAt(gx2, gz2)) {
            watcher.position.set(gx2, 0, gz2);
            watcher.visible = true;
            watcher.lookAt(P.x, 1.2, P.z);
            audio.whisper(side * 0.8);
            P.hr += 4;
            setTimeout(() => { if (P.watcherT <= 0) watcher.visible = false; }, 320);
          }
        }
      }

      // distant knocks in the dark
      P.nextKnock -= dt;
      if (P.nextKnock <= 0) {
        P.nextKnock = 9 + Math.random() * 9;
        audio.thump(0.28, Math.random() * 2 - 1);
        P.hr += 2;
      }

      // whispers drift toward the nearest unfired scare
      P.nextWhisper -= dt;
      if (P.nextWhisper <= 0) {
        P.nextWhisper = 7 + Math.random() * 6;
        let bd = 1e9, bx = 0, bz = 0, found = false;
        mt.forEach((t) => {
          if (t.t === "fake") return;
          if (P.fired.has(`${t.x},${t.y},${t.t}`)) return;
          const tx = t.x * CELL + CELL / 2, tz = t.y * CELL + CELL / 2;
          const d = Math.hypot(tx - P.x, tz - P.z);
          if (d < bd) { bd = d; bx = tx; bz = tz; found = true; }
        });
        if (found && bd < 15) {
          const dxw = (bx - P.x) / bd, dzw = (bz - P.z) / bd;
          // pan = direction dotted with the camera's right vector
          const pan = dxw * Math.cos(P.yaw) - dzw * Math.sin(P.yaw);
          audio.whisper(pan);
          P.hr += 3;
        }
      }

      // candles pickup
      candleObjs.forEach((c) => {
        if (c.taken) return;
        c.flame.scale.y = 0.85 + Math.sin(now * 0.02 + c.x) * 0.25;
        const d = Math.hypot(c.g.position.x - P.x, c.g.position.z - P.z);
        if (d < 1.1) {
          c.taken = true;
          c.g.visible = false;
          if (c.isFake) {
            doScreamer(true);
            P.hr += 5;
          } else {
            P.candles++;
            audio.chime();
            if (P.candles >= totalReal) {
              exitMesh.material = exitMatOpen;
              exitGlow.color.setHex(0x30ff60);
            }
          }
        }
      });

      // exit
      if (P.candles >= totalReal) {
        const d = Math.hypot(exitMesh.position.x - P.x, exitMesh.position.z - P.z);
        if (d < 1.4) finish(true);
      }

      // camera
      const targetFov = HT.state === 2 ? 82 : 72;
      if (Math.abs(camera.fov - targetFov) > 0.2) {
        camera.fov += (targetFov - camera.fov) * 3 * dt;
        camera.updateProjectionMatrix();
      }
      const shx = (Math.random() - 0.5) * P.shake * 0.25;
      const shy = (Math.random() - 0.5) * P.shake * 0.25;
      camera.position.set(P.x + shx, 1.62 + shy, P.z);
      camera.rotation.order = "YXZ";
      camera.rotation.y = P.yaw;
      camera.rotation.x = P.pitch;
      // flashlight
      flash.visible = P.flashOn;
      flash.position.copy(camera.position);
      playerGlow.position.copy(camera.position);
      flashTarget.position.set(
        P.x - Math.sin(P.yaw) * 10,
        1.62 + Math.sin(P.pitch) * 8,
        P.z - Math.cos(P.yaw) * 10
      );

      // hud throttle
      hudAccum += dt;
      if (hudAccum > 0.15) {
        hudAccum = 0;
        setHud({
          candles: P.candles, total: totalReal, hr: P.hr,
          time: Math.round((now - P.start) / 1000),
          msg: P.candles >= totalReal ? "THE EXIT IS OPEN — RUN" : null,
          hidden: P.hidden, breath: P.breath, chase: HT.state === 2,
        });
      }

      renderer.render(scene, camera);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      audio.stopDrone();
      window.removeEventListener("resize", resize);
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      el.removeEventListener("pointerdown", onPD);
      el.removeEventListener("pointermove", onPM);
      el.removeEventListener("pointerup", onPU);
      el.removeEventListener("pointercancel", onPU);
      renderer.dispose();
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, currentMap]);

  const quitRef = useRef(() => {});

  // draw the screamer face when scare fires
  useEffect(() => {
    if (scareFx === "screamer" && screamerRef.current) drawScreamerFace(screamerRef.current);
  }, [scareFx]);

  const myMaps = maps.filter((m) => m.author === name);
  const hauntRate = (m) => (m.plays ? (m.screams / m.plays).toFixed(1) : "—");

  /* ================= RENDER ================= */
  return (
    <div className="hh-root">
      <style>{css}</style>

      {screen === "play" && <div className="canvas-wrap" ref={mountRef} />}

      {/* scare overlays */}
      {scareFx === "screamer" && (
        <div className="screamer">
          <canvas ref={screamerRef} width={480} height={640} />
          <div className="strobe" />
        </div>
      )}

      {/* HUD */}
      {screen === "play" && (
        <>
          <div className="hud-top">
            <div className="hud-cell">🕯 {hud.candles}/{hud.total}</div>
            <div className="hud-cell hr">
              <div className="hr-bar"><div className="hr-fill" style={{ width: `${hud.hr}%` }} /></div>
              <span className={hud.hr > 80 ? "hr-crit" : ""}>♥ {Math.round(hud.hr)}</span>
            </div>
            <div className="hud-cell">{hud.time}s</div>
          </div>
          {hud.msg && <div className="hud-msg">{hud.msg}</div>}
          {hud.chase && !hud.hidden && <div className="chase-frame" />}
          {hud.hidden && (
            <div className="hide-view">
              <div className="hide-top" /><div className="hide-bottom" />
              <div className="hide-l" /><div className="hide-r" />
              <div className="hide-ui">
                <div className="hide-label">HIDDEN — HOLD SCREEN TO HOLD BREATH</div>
                <div className="breath-bar"><div className="breath-fill" style={{ width: `${hud.breath * 100}%` }} /></div>
                <div className="hide-sub">push the stick to climb out</div>
              </div>
            </div>
          )}
          <div className="joy-base" ref={joyBaseRef}><div className="joy-nub" ref={joyNubRef} /></div>
          <div className={`vignette ${hud.hr > 80 ? "crit" : ""}`} />
          <button className="quit-btn" onClick={() => quitRef.current()}>GIVE UP</button>
          <div className="hint">HOLD LEFT SIDE + DRAG = MOVE · DRAG RIGHT SIDE = LOOK</div>
        </>
      )}

      {screen === "loading" && (
        <div className="overlay center-col">
          <div className="title">HAUNTED HALLS</div>
          <div className="dim">lighting a match...</div>
        </div>
      )}

      {screen === "name" && (
        <div className="overlay center-col">
          <div className="title">HAUNTED HALLS</div>
          <div className="tag">Build the horror. Or survive it.</div>
          <div className="rules">
            <div>🏚️ HAUNTERS build mazes and script every scare</div>
            <div>🔦 SURVIVORS run them in first person — find the candles, escape</div>
            <div>💓 Scares spike your heart rate. Max it → you SCREAM</div>
            <div>👹 THE HUNTER stalks every house. Hear it coming. Hide. Hold your breath.</div>
            <div>😱 Every scream scores for the Haunter</div>
            <div>🎧 Headphones. Trust me.</div>
          </div>
          <input className="name-in" placeholder="Your name" maxLength={14}
            value={nameInput} onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && startName()} />
          <button className="btn-big" onClick={startName}>STEP INSIDE</button>
          {!storageOk && <div className="offline">Shared maps unavailable — solo mode.</div>}
        </div>
      )}

      {screen === "home" && (
        <div className="overlay scroll">
          <div className="title small">HAUNTED HALLS</div>
          <button className="btn-big" onClick={() => {
            setGrid(emptyGrid()); setTriggers([]); setMapName(""); setBuildErr(null); setHunterLvl(1);
            setScreen("build");
          }}>🏚️ BUILD A HOUSE</button>

          <div className="tabs">
            <button className={tab === "maps" ? "on" : ""} onClick={() => { setTab("maps"); refreshShared(); }}>HOUSES</button>
            <button className={tab === "lb" ? "on" : ""} onClick={() => { setTab("lb"); refreshShared(); }}>LEADERBOARDS</button>
            <button className={tab === "feed" ? "on" : ""} onClick={() => { setTab("feed"); refreshShared(); }}>THE WIRE</button>
          </div>

          {tab === "maps" && (
            <div className="board">
              {maps.length === 0 && <div className="dim pad">No houses yet. Build the first nightmare.</div>}
              {maps.map((m) => (
                <div className="map-line" key={m.id}>
                  <div className="map-info">
                    <div className="map-name">{m.name}</div>
                    <div className="map-meta dim">by {m.author} · {m.plays} runs · 😱 {m.screams} · haunt {hauntRate(m)}/run</div>
                  </div>
                  {m.author === name
                    ? <button className="btn-play mine" onClick={() => startRun(m, true)}>TEST</button>
                    : <button className="btn-play" onClick={() => startRun(m)}>ENTER</button>}
                </div>
              ))}
            </div>
          )}

          {tab === "lb" && (
            <div className="board">
              <div className="lb-head">👻 TOP HAUNTERS (screams caused today)</div>
              {lbH.length === 0 && <div className="dim pad small-pad">Nobody's made anyone scream yet.</div>}
              {lbH.slice(0, 5).map((e, i) => (
                <div className={`lb-line ${e.n === name ? "me" : ""}`} key={i}>
                  <span className="lb-rank">{i === 0 ? "👑" : `#${i + 1}`}</span>
                  <span className="lb-name">{e.n}</span>
                  <span className="lb-score">😱 {e.s}</span>
                </div>
              ))}
              <div className="lb-head" style={{ marginTop: 10 }}>🔦 TOP SURVIVORS (escapes today)</div>
              {lbS.length === 0 && <div className="dim pad small-pad">Nobody's made it out yet.</div>}
              {lbS.slice(0, 5).map((e, i) => (
                <div className={`lb-line ${e.n === name ? "me" : ""}`} key={i}>
                  <span className="lb-rank">{i === 0 ? "👑" : `#${i + 1}`}</span>
                  <span className="lb-name">{e.n}</span>
                  <span className="lb-score">🏃 {e.e} · best {e.t}s</span>
                </div>
              ))}
            </div>
          )}

          {tab === "feed" && (
            <div className="board">
              {feed.length === 0 && <div className="dim pad">Silence... for now.</div>}
              {feed.map((f, i) => <div className="feed-line" key={i}>{f.t}</div>)}
            </div>
          )}

          {myMaps.length > 0 && (
            <div className="my-stats dim">
              Your houses: {myMaps.length} · total screams caused: 😱 {myMaps.reduce((a, m) => a + m.screams, 0)}
            </div>
          )}
        </div>
      )}

      {screen === "build" && (
        <div className="overlay scroll build">
          <div className="build-head">
            <button className="btn-back" onClick={() => setScreen("home")}>←</button>
            <input className="map-name-in" placeholder="Name your house..." maxLength={20}
              value={mapName} onChange={(e) => setMapName(e.target.value)} />
          </div>

          <div className="palette">
            {Object.entries(TOOL_INFO).map(([id, info]) => (
              <button key={id} className={`pal ${tool === id ? "on" : ""}`} onClick={() => setTool(id)}>
                <span>{info.icon}</span><em>{info.label}</em>
              </button>
            ))}
          </div>

          <div className="tool-info">
            <b>{TOOL_INFO[tool].icon} {TOOL_INFO[tool].label}</b> — {TOOL_INFO[tool].desc}
          </div>

          <div className="grid-wrap">
            <div className="bgrid">
              {grid.map((v, i) => {
                const x = i % W, y = (i / W) | 0;
                const tr = triggers.find((t) => t.x === x && t.y === y);
                const border = x === 0 || y === 0 || x === W - 1 || y === H - 1;
                return (
                  <div key={i}
                    className={`cell ${v === WALL ? "wall" : ""} ${border ? "border" : ""}`}
                    onPointerDown={() => paintCell(i)}>
                    {v === START && "🚪"}{v === EXIT && "⛩️"}{v === CANDLE && "🕯"}{v === HIDE && "🗄"}
                    {tr && TOOL_INFO[tr.t].icon}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="hunter-row">
            <span className="hunter-label">👹 THE HUNTER</span>
            {["DORMANT", "PROWLING", "RELENTLESS"].map((l, i) => (
              <button key={l} className={`hopt ${hunterLvl === i ? "on" : ""}`} onClick={() => setHunterLvl(i)}>{l}</button>
            ))}
          </div>
          <div className="tool-info">
            {hunterLvl === 0 && <><b>👹 Dormant</b> — it sleeps until fear wakes it. Their first big scare summons it.</>}
            {hunterLvl === 1 && <><b>👹 Prowling</b> — it starts hunting 16 seconds after they enter.</>}
            {hunterLvl === 2 && <><b>👹 Relentless</b> — it is hunting from the moment the door closes. Place wardrobes or they have no chance.</>}
          </div>

          <div className="build-tip dim">
            Survivors see NONE of your scares — cursed candles look real. {triggers.length}/10 scares placed.
          </div>
          {buildErr && <div className="build-err">{buildErr}</div>}
          <div className="build-actions">
            <button className="btn-ghost" onClick={startTest}>🎬 TEST RUN</button>
            <button className="btn-big" disabled={publishing} onClick={publish}>
              {publishing ? "OPENING..." : "🏚️ PUBLISH"}
            </button>
          </div>
        </div>
      )}

      {screen === "results" && results && (
        <div className="overlay center-col">
          <div className={`title small ${results.escaped ? "escaped" : ""}`}>
            {results.escaped ? "🔦 YOU ESCAPED" : "🏚️ THE HOUSE KEEPS YOU"}
          </div>
          <div className="res-box">
            <div className="res-row"><span>House</span><b>"{results.meta.name}" by {results.meta.author}</b></div>
            <div className="res-row"><span>Candles</span><b>🕯 {results.candles}/{results.total}</b></div>
            <div className="res-row bad"><span>Screams</span><b>😱 {results.screams}</b></div>
            {results.closeCalls > 0 && <div className="res-row"><span>Outran The Hunter</span><b>🏃 ×{results.closeCalls}</b></div>}
            {results.caught > 0 && <div className="res-row bad"><span>Caught & dragged back</span><b>👹 ×{results.caught}</b></div>}
            <div className="res-row"><span>Time</span><b>{results.time}s</b></div>
          </div>
          {results.shots && results.shots.length > 0 && (
            <div className="shots">
              <div className="shots-head">📸 SCARE CAM — what broke you</div>
              <div className="shots-row">
                {results.shots.map((s, i) => (
                  <div className="polaroid" key={i}>
                    <img src={s.img} alt={`scream at ${s.t}s`} />
                    <span>{s.t}s</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {results.meta.test && <div className="dim small-note">🎬 Test run — no stats counted</div>}
          {!results.meta.test && results.screams > 0 && (
            <div className="dim small-note">+{results.screams} 😱 credited to {results.meta.author}</div>
          )}
          {results.meta.id === "test" ? (
            <>
              <button className="btn-big" onClick={startTest}>🎬 TEST AGAIN</button>
              <button className="btn-ghost" onClick={() => setScreen("build")}>BACK TO BUILDER</button>
            </>
          ) : (
            <>
              <button className="btn-big" onClick={() => startRun(results.meta, results.meta.test)}>😤 RUN IT BACK</button>
              <button className="btn-ghost" onClick={() => { setScreen("home"); refreshShared(); }}>BACK TO THE LOBBY</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const css = `
@import url('https://fonts.googleapis.com/css2?family=Creepster&family=Space+Grotesk:wght@400;600;700&display=swap');

.hh-root { position:relative; width:100%; height:100vh; overflow:hidden; background:#050404;
  font-family:'Space Grotesk', system-ui, sans-serif; color:#cfc6b8; }
.canvas-wrap { position:absolute; inset:0; }
.canvas-wrap canvas { display:block; touch-action:none; }

.title { font-family:'Creepster', cursive; font-size:52px; color:#b8ffb0; letter-spacing:3px;
  text-shadow:0 0 24px #3aff5044, 0 4px 10px #000; text-align:center; line-height:1; }
.title.small { font-size:32px; margin-top:6px; }
.title.escaped { color:#b8ffb0; }
.tag { opacity:0.8; font-weight:600; }
.dim { opacity:0.5; }

.overlay { position:absolute; inset:0; background:rgba(4,3,3,0.94);
  display:flex; flex-direction:column; align-items:center; gap:14px; padding:18px; box-sizing:border-box; z-index:5; }
.overlay.scroll { overflow-y:auto; justify-content:flex-start; }
.center-col { justify-content:center; }
.rules { font-size:13px; line-height:2; background:#0a0808; border:1px solid #ffffff12; border-radius:12px; padding:10px 16px; }
.name-in, .map-name-in { background:#0a0808; border:2px solid #3a4a38; color:#cfc6b8; border-radius:10px;
  padding:12px 16px; font-size:17px; text-align:center; font-family:inherit; outline:none; }
.name-in { width:220px; }
.name-in:focus, .map-name-in:focus { border-color:#b8ffb0; }
.offline { font-size:12px; color:#c98f5a; }

.btn-big { font-family:'Creepster'; font-size:20px; letter-spacing:2px; padding:14px 28px; border:none; border-radius:14px;
  background:linear-gradient(180deg,#2a4a28,#12280f); color:#b8ffb0; cursor:pointer;
  border:1px solid #3aff5033; box-shadow:0 0 22px #3aff5022, 0 6px 16px #000; }
.btn-big:active { transform:translateY(3px); }
.btn-big:disabled { opacity:0.5; }
.btn-ghost { background:transparent; border:1px solid #ffffff22; color:#cfc6b8; border-radius:12px;
  padding:10px 22px; font-family:inherit; font-weight:700; font-size:13px; cursor:pointer; }

.hud-top { position:absolute; top:0; left:0; right:0; display:flex; justify-content:space-between;
  align-items:center; padding:12px 14px; pointer-events:none; z-index:6; font-weight:700; font-size:15px;
  text-shadow:0 2px 6px #000; }
.hud-cell.hr { display:flex; align-items:center; gap:8px; flex:1; margin:0 14px; }
.hr-bar { flex:1; height:7px; background:#00000088; border-radius:4px; border:1px solid #ffffff18; overflow:hidden; }
.hr-fill { height:100%; background:linear-gradient(90deg,#7ED88A,#ffd23c 55%,#ff2a2a); transition:width 0.15s; }
.hr-crit { color:#ff4a4a; animation:blink 0.4s infinite; }
@keyframes blink { 50% { opacity:0.3; } }
.hud-msg { position:absolute; top:52px; left:0; right:0; text-align:center; font-family:'Creepster';
  font-size:20px; color:#b8ffb0; letter-spacing:2px; text-shadow:0 0 16px #3aff5066; z-index:6; pointer-events:none; }
.hint { position:absolute; bottom:8px; left:0; right:0; text-align:center; font-size:10.5px; opacity:0.55;
  z-index:6; pointer-events:none; letter-spacing:1px; font-weight:700; text-shadow:0 1px 4px #000; }

.chase-frame { position:absolute; inset:0; pointer-events:none; z-index:6;
  box-shadow: inset 0 0 60px 18px rgba(190,10,10,0.55); animation:chasepulse 0.45s infinite; }
@keyframes chasepulse { 50% { box-shadow: inset 0 0 90px 34px rgba(220,10,10,0.7); } }

.hide-view { position:absolute; inset:0; z-index:9; pointer-events:none; }
.hide-top, .hide-bottom, .hide-l, .hide-r { position:absolute; background:#020202; }
.hide-top { top:0; left:0; right:0; height:26%; border-bottom:2px solid #000; }
.hide-bottom { bottom:0; left:0; right:0; height:30%; border-top:2px solid #000; }
.hide-l { top:0; bottom:0; left:0; width:14%; }
.hide-r { top:0; bottom:0; right:0; width:14%; }
.hide-ui { position:absolute; bottom:8%; left:0; right:0; display:flex; flex-direction:column;
  align-items:center; gap:6px; }
.hide-label { font-size:11px; font-weight:700; letter-spacing:1.5px; color:#cfc6b8; text-shadow:0 1px 4px #000; }
.hide-sub { font-size:9.5px; opacity:0.5; letter-spacing:1px; }
.breath-bar { width:150px; height:7px; background:#00000099; border:1px solid #ffffff22; border-radius:4px; overflow:hidden; }
.breath-fill { height:100%; background:linear-gradient(90deg,#4a7aff,#9ac8ff); transition:width 0.15s; }

.hunter-row { display:flex; gap:6px; align-items:center; flex-wrap:wrap; max-width:380px; justify-content:center; }
.hunter-label { font-size:11px; font-weight:700; letter-spacing:1.5px; color:#ff6b4a; }
.hopt { background:#0a0808; color:#cfc6b8; border:1px solid #3a4a38; border-radius:9px;
  padding:6px 10px; font-size:10px; font-weight:700; letter-spacing:1px; cursor:pointer; opacity:0.6;
  font-family:'Space Grotesk'; }
.hopt.on { opacity:1; border-color:#ff6b4a; color:#ff6b4a; background:#ff6b4a14; }
.joy-base { position:absolute; width:110px; height:110px; border-radius:50%;
  border:2px solid #ffffff30; background:#ffffff0c; display:none; z-index:8; pointer-events:none; }
.joy-nub { position:absolute; left:50%; top:50%; width:44px; height:44px; margin:-22px 0 0 -22px;
  border-radius:50%; background:#ffffff2c; border:1px solid #ffffff48; }
.quit-btn { position:absolute; bottom:26px; right:14px; z-index:7; background:#00000099; color:#cfc6b8aa;
  border:1px solid #ffffff22; border-radius:10px; padding:8px 12px; font-size:11px; font-weight:700; font-family:inherit; }

.vignette { position:absolute; inset:0; pointer-events:none; z-index:5;
  box-shadow: inset 0 0 120px 50px rgba(0,0,0,0.9); }
.vignette.crit { box-shadow: inset 0 0 140px 70px rgba(120,0,0,0.75); animation:pulse 0.5s infinite; }
@keyframes pulse { 50% { box-shadow: inset 0 0 160px 90px rgba(160,0,0,0.85); } }

.screamer { position:absolute; inset:0; z-index:20; background:#000; display:flex; align-items:center;
  justify-content:center; animation:lunge 0.09s ease-out; overflow:hidden; }
.screamer canvas { width:100%; height:100%; object-fit:cover;
  animation:twitch 0.06s infinite, flick 0.17s infinite; }
.screamer .strobe { position:absolute; inset:0; background:#ff0000; mix-blend-mode:overlay;
  opacity:0; animation:strobe 0.12s infinite; pointer-events:none; }
@keyframes lunge { from { transform:scale(0.15); opacity:0.2; } to { transform:scale(1); opacity:1; } }
@keyframes twitch { 0% { transform:translate(0,0) scale(1.04); } 25% { transform:translate(-14px,9px) scale(1.1); }
  50% { transform:translate(12px,-11px) scale(1.06) rotate(0.6deg); } 75% { transform:translate(-9px,-7px) scale(1.12); }
  100% { transform:translate(10px,6px) scale(1.05) rotate(-0.5deg); } }
@keyframes flick { 0%, 82% { filter:contrast(1.25) brightness(1); } 84% { filter:invert(0.9) contrast(2.2); }
  86%, 100% { filter:contrast(1.25) brightness(1.05); } }
@keyframes strobe { 0%, 68% { opacity:0; } 74% { opacity:0.55; } 80%, 100% { opacity:0; } }
@media (prefers-reduced-motion: reduce) { .screamer canvas { animation:none; } .screamer .strobe { animation:none; } }

.tabs { display:flex; gap:8px; width:100%; max-width:360px; }
.tabs button { flex:1; padding:8px 4px; font-weight:700; font-size:10.5px; letter-spacing:1.5px;
  background:transparent; color:#cfc6b8; border:1px solid #3a4a38; border-radius:10px; cursor:pointer; opacity:0.6;
  font-family:'Space Grotesk'; }
.tabs button.on { opacity:1; background:#b8ffb01a; border-color:#b8ffb0; color:#b8ffb0; }
.board { background:#0a0808dd; border:1px solid #ffffff12; border-radius:14px; padding:8px 12px;
  width:100%; max-width:360px; min-height:80px; box-sizing:border-box; }
.pad { padding:14px 4px; text-align:center; font-size:13px; }
.small-pad { padding:6px 4px; font-size:12px; }
.feed-line { font-size:12.5px; padding:5px 0; border-bottom:1px solid #ffffff0a; }
.map-line { display:flex; align-items:center; gap:10px; padding:8px 0; border-bottom:1px solid #ffffff0a; }
.map-info { flex:1; min-width:0; }
.map-name { font-weight:700; font-size:14px; }
.map-meta { font-size:11px; }
.btn-play { font-family:'Creepster'; font-size:14px; letter-spacing:1px; background:#2a4a28; color:#b8ffb0;
  border:1px solid #3aff5033; border-radius:10px; padding:8px 14px; cursor:pointer; }
.yours { font-size:10px; font-weight:700; opacity:0.5; letter-spacing:1px; }
.lb-head { font-size:11px; font-weight:700; letter-spacing:1px; opacity:0.7; padding:6px 0 2px; }
.lb-line { display:flex; align-items:center; gap:10px; padding:5px 0; border-bottom:1px solid #ffffff0a; font-size:13px; }
.lb-line.me { background:#b8ffb014; border-radius:8px; padding-left:6px; padding-right:6px; }
.lb-rank { width:30px; font-weight:700; font-size:12px; color:#8aa888; }
.lb-name { flex:1; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lb-score { font-weight:700; font-size:12px; }
.my-stats { font-size:12px; padding-bottom:16px; }

.build { gap:10px; }
.build-head { display:flex; gap:10px; width:100%; max-width:380px; align-items:center; }
.btn-back { background:transparent; border:1px solid #ffffff22; color:#cfc6b8; border-radius:10px;
  padding:8px 14px; font-size:16px; cursor:pointer; }
.map-name-in { flex:1; font-size:14px; padding:10px 12px; text-align:left; }
.palette { display:flex; flex-wrap:wrap; gap:6px; justify-content:center; max-width:380px; }
.pal { display:flex; flex-direction:column; align-items:center; gap:1px; background:#0a0808; color:#cfc6b8;
  border:1px solid #3a4a38; border-radius:10px; padding:6px 8px; cursor:pointer; min-width:54px; }
.pal span { font-size:17px; } .pal em { font-style:normal; font-size:8.5px; letter-spacing:0.5px; opacity:0.7; }
.pal.on { border-color:#b8ffb0; background:#b8ffb014; }
.grid-wrap { width:100%; max-width:380px; }
.bgrid { display:grid; grid-template-columns:repeat(${W},1fr); gap:1px; background:#000;
  border:1px solid #3a4a38; border-radius:8px; overflow:hidden; touch-action:manipulation; }
.cell { aspect-ratio:1; background:#141210; display:flex; align-items:center; justify-content:center;
  font-size:13px; cursor:pointer; user-select:none; }
.cell.wall { background:#4a4238; }
.cell.border { background:#2a2620; cursor:default; }
.build-tip { font-size:11.5px; text-align:center; max-width:340px; }
.build-err { color:#ff6b4a; font-weight:700; font-size:13px; }
.tool-info { background:#0a0808; border:1px solid #3a4a38; border-radius:10px; padding:8px 12px;
  font-size:12px; line-height:1.5; max-width:380px; width:100%; box-sizing:border-box; }
.tool-info b { color:#b8ffb0; }
.build-actions { display:flex; gap:10px; align-items:center; padding-bottom:16px; }
.btn-play.mine { background:#2a2a4a; color:#b0c8ff; border-color:#5a7aff33; }

.shots { width:100%; max-width:340px; }
.shots-head { font-size:11px; font-weight:700; letter-spacing:1.5px; opacity:0.75; text-align:center; margin-bottom:8px; }
.shots-row { display:flex; gap:10px; justify-content:center; }
.polaroid { background:#e8e2d2; padding:5px 5px 16px; border-radius:3px; transform:rotate(-2deg);
  box-shadow:0 4px 14px #000; position:relative; }
.polaroid:nth-child(2) { transform:rotate(2.5deg); }
.polaroid:nth-child(3) { transform:rotate(-1deg); }
.polaroid img { width:88px; height:66px; object-fit:cover; display:block; filter:contrast(1.15) saturate(0.7); }
.polaroid span { position:absolute; bottom:1px; left:0; right:0; text-align:center; font-size:9px;
  color:#3a3630; font-weight:700; }

.res-box { background:#0a0808dd; border:1px solid #ffffff16; border-radius:16px; padding:16px;
  width:100%; max-width:320px; display:flex; flex-direction:column; gap:9px; }
.res-row { display:flex; justify-content:space-between; font-size:14px; gap:10px; }
.res-row b { text-align:right; }
.res-row.bad b { color:#ff6b4a; }
.small-note { font-size:12px; }
`;
