// Two Tips · plain Web Audio controller (no libraries)
// Host owns music; all devices play SFX after their own first gesture unlock.

const MUTE_KEY = 'twotips-sound-muted'
const MUSIC_BUS_VOLUME = 0.33
const SFX_BUS_VOLUME = 1.0

// Suggested levels from the audio pack manifest (linear gain).
const MUSIC_VOLUME = {
  music_lobby: 0.34,
  music_clue: 0.32,
  music_guess: 0.34,
  jingle_victory: 0.60,
  jingle_end: 0.55
}

const SFX_VOLUME = {
  uiTap: 0.50,
  playerJoin: 0.65,
  turnStart: 0.70,
  clueLocked: 0.65,
  clueEdit: 0.55,
  timerTick: 0.45,
  timerUrgent: 0.55,
  timeUp: 0.60,
  cluesReveal: 0.65,
  clueCancel: 0.55,
  clueRestore: 0.55,
  clueLike: 0.55,
  guessSubmit: 0.65,
  verdictCorrect: 0.75,
  verdictWrong: 0.60,
  cardKept: 0.65,
  cardReturned: 0.55,
  reactionPop: 0.50
}

const MUSIC_NAMES = Object.keys(MUSIC_VOLUME)
const SFX_NAMES = Object.keys(SFX_VOLUME)

function readMuted() {
  try { return localStorage.getItem(MUTE_KEY) === '1' } catch (e) { return false }
}

let muted = readMuted()
let ctx = null
let master = null
let musicBus = null
let sfxBus = null
let canOgg = true

const buffers = new Map()
const loading = new Map()
let active = null
let desired = null
let pendingStart = null
let opId = 0
let pendingSfx = new Map()
let duckTimer = null
let sfxPreloaded = false
let musicPreloaded = false

try {
  const probe = document.createElement('audio')
  canOgg = !!(probe.canPlayType && probe.canPlayType('audio/ogg; codecs="vorbis"'))
} catch (e) { canOgg = false }

function audioUrl(kind, name, ext) {
  return new URL(`audio/${kind}/${name}.${ext}`, import.meta.url).href
}

async function decodeResponse(res) {
  const data = await res.arrayBuffer()
  return new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(data, resolve, reject)
    if (p && p.catch) p.catch(reject)
  })
}

function loadBuffer(name, kind) {
  const key = kind + '/' + name
  if (buffers.has(key)) return Promise.resolve(buffers.get(key))
  if (loading.has(key)) return loading.get(key)
  const p = (async () => {
    if (!ctx) return null
    const exts = canOgg ? ['ogg', 'mp3'] : ['mp3', 'ogg']
    for (const ext of exts) {
      try {
        const res = await fetch(audioUrl(kind, name, ext))
        if (!res.ok) continue
        const buf = await decodeResponse(res)
        if (buf) { buffers.set(key, buf); return buf }
      } catch (e) {}
    }
    return null
  })()
  loading.set(key, p)
  p.then(() => loading.delete(key), () => loading.delete(key))
  return p
}

function preloadAll(withMusic = true) {
  if (withMusic && !musicPreloaded) {
    musicPreloaded = true
    for (const name of MUSIC_NAMES) loadBuffer(name, 'music')
  }
  if (!sfxPreloaded) {
    sfxPreloaded = true
    for (const name of SFX_NAMES) loadBuffer(name, 'sfx')
  }
}

export function unlock(opts = {}) {
  const withMusic = opts.withMusic !== false
  if (ctx) {
    if (ctx.state === 'suspended') { try { ctx.resume() } catch (e) {} }
    preloadAll(withMusic)
    return ctx
  }
  const AC = window.AudioContext || window.webkitAudioContext
  if (!AC) return null
  try {
    ctx = new AC()
  } catch (e) { ctx = null; return null }
  master = ctx.createGain()
  master.gain.value = muted ? 0 : 1
  master.connect(ctx.destination)
  musicBus = ctx.createGain()
  musicBus.gain.value = MUSIC_BUS_VOLUME
  musicBus.connect(master)
  sfxBus = ctx.createGain()
  sfxBus.gain.value = SFX_BUS_VOLUME
  sfxBus.connect(master)
  if (ctx.state === 'suspended') { try { ctx.resume() } catch (e) {} }
  preloadAll(withMusic)
  if (desired && !active && !pendingStart) {
    const d = desired
    playMusic(d.name, { fade: d.fade, loop: d.loop, delay: d.delay })
  }
  return ctx
}

export function isMuted() { return muted }

export function setMuted(value) {
  muted = !!value
  try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0') } catch (e) {}
  if (ctx && master) {
    const now = ctx.currentTime
    try {
      master.gain.cancelScheduledValues(now)
      master.gain.setTargetAtTime(muted ? 0 : 1, now, 0.015)
    } catch (e) { master.gain.value = muted ? 0 : 1 }
  }
  return muted
}

export function toggleMuted() { return setMuted(!muted) }

function trackTrim(name) {
  const suggested = MUSIC_VOLUME[name] ?? 0.34
  return Math.max(0.05, suggested / 0.34)
}

function duckMusic(factor = 0.55, holdMs = 800) {
  if (!ctx || !musicBus) return
  const now = ctx.currentTime
  try {
    musicBus.gain.cancelScheduledValues(now)
    musicBus.gain.setTargetAtTime(MUSIC_BUS_VOLUME * factor, now, 0.04)
  } catch (e) {}
  if (duckTimer) clearTimeout(duckTimer)
  duckTimer = setTimeout(() => {
    duckTimer = null
    if (!ctx || !musicBus) return
    const t = ctx.currentTime
    try {
      musicBus.gain.cancelScheduledValues(t)
      musicBus.gain.setTargetAtTime(MUSIC_BUS_VOLUME, t, 0.12)
    } catch (e) {}
  }, holdMs)
}

export function playSfx(name) {
  if (!ctx || muted) return
  if (!(name in SFX_VOLUME)) return
  // A short duck under the two big reveal/verdict cues keeps them clear.
  if (name === 'cluesReveal') duckMusic(0.55, 750)
  else if (name === 'verdictCorrect') duckMusic(0.55, 1000)
  const key = 'sfx/' + name
  const buf = buffers.get(key)
  if (buf) {
    startSfx(buf, SFX_VOLUME[name])
    return
  }
  const count = Math.min(2, (pendingSfx.get(name) || 0) + 1)
  pendingSfx.set(name, count)
  loadBuffer(name, 'sfx').then(b => {
    const queued = pendingSfx.get(name) || 0
    pendingSfx.delete(name)
    if (!b || !ctx || muted || !queued) return
    for (let i = 0; i < Math.min(2, queued); i++) startSfx(b, SFX_VOLUME[name])
  })
}

function startSfx(buf, volume) {
  try {
    const src = ctx.createBufferSource()
    src.buffer = buf
    const gain = ctx.createGain()
    gain.gain.value = volume
    src.connect(gain)
    gain.connect(sfxBus)
    src.onended = () => { try { gain.disconnect() } catch (e) {} }
    src.start()
  } catch (e) {}
}

function startTrack(name, buf, { loop = true, fade = 0.3 } = {}) {
  if (!ctx) return
  try {
    if (active) { fadeTrack(active, fade); active = null }
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.loop = loop
    const gain = ctx.createGain()
    const target = trackTrim(name)
    const now = ctx.currentTime
    if (fade > 0) {
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(target, now + fade)
    } else {
      gain.gain.setValueAtTime(target, now)
    }
    src.connect(gain)
    gain.connect(musicBus)
    const track = { name, source: src, gain, loop, stopping: false, startedAt: Date.now() }
    src.onended = () => {
      if (active === track) active = null
      try { gain.disconnect() } catch (e) {}
    }
    active = track
    src.start()
  } catch (e) {}
}

function fadeTrack(track, fade) {
  if (!track || track.stopping) return
  track.stopping = true
  const now = ctx.currentTime
  const gain = track.gain.gain
  try {
    gain.cancelScheduledValues(now)
    gain.setValueAtTime(Math.max(0.0001, gain.value), now)
    if (fade > 0) gain.linearRampToValueAtTime(0, now + fade)
    else gain.setValueAtTime(0, now)
  } catch (e) {}
  try { track.source.stop(now + Math.max(0.01, fade) + 0.03) } catch (e) {}
}

export function playMusic(name, { fade = 0.3, loop = true, delay = 0 } = {}) {
  if (!(name in MUSIC_VOLUME)) return
  if (!ctx) {
    desired = { name, fade, loop, delay }
    return
  }
  if (active && !active.stopping && active.name === name && active.loop === loop) {
    desired = { name, fade, loop, delay }
    return
  }
  if (pendingStart && pendingStart.name === name && pendingStart.loop === loop && !active) {
    desired = { name, fade, loop, delay }
    return
  }
  const id = ++opId
  desired = { name, fade, loop, delay }
  pendingStart = { name, loop, id }
  if (active) { fadeTrack(active, fade); active = null }
  loadBuffer(name, 'music').then(buf => {
    if (id !== opId || !ctx) return
    if (pendingStart && pendingStart.id === id) pendingStart = null
    if (!buf) return
    const begin = () => {
      if (id !== opId || !ctx) return
      startTrack(name, buf, { loop, fade })
    }
    if (delay > 0) setTimeout(begin, delay * 1000)
    else begin()
  })
}

export function stopMusic(fade = 0.3) {
  opId += 1
  desired = null
  pendingStart = null
  if (ctx && active) { fadeTrack(active, fade); active = null }
}

export function playJingle(name, { fadeOut = 0.4 } = {}) {
  if (!(name in MUSIC_VOLUME)) return
  if (!ctx) {
    desired = { name, fade: 0.05, loop: false, delay: fadeOut * 0.85 }
    return
  }
  const id = ++opId
  pendingStart = { name, loop: false, id }
  desired = { name, fade: 0.05, loop: false, delay: fadeOut * 0.85 }
  if (active) { fadeTrack(active, fadeOut); active = null }
  loadBuffer(name, 'music').then(buf => {
    if (id !== opId || !ctx) return
    if (pendingStart && pendingStart.id === id) pendingStart = null
    if (!buf) return
    setTimeout(() => {
      if (id !== opId || !ctx) return
      startTrack(name, buf, { loop: false, fade: 0.05 })
    }, Math.max(0, fadeOut * 0.85) * 1000)
  })
}

export function debugState() {
  return {
    muted,
    unlocked: !!ctx,
    contextState: ctx ? ctx.state : 'none',
    active: active ? active.name : null,
    activeLoop: active ? active.loop : null,
    activeStartedAt: active ? active.startedAt : null,
    desired: desired ? desired.name : null,
    buffers: Array.from(buffers.keys()),
    canOgg
  }
}

export const audio = {
  unlock,
  isMuted,
  setMuted,
  toggleMuted,
  playSfx,
  playMusic,
  stopMusic,
  playJingle,
  debugState
}

export default audio
