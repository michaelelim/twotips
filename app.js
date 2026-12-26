// Two Tips · phone party app
// The host screen (laptop/TV) owns the game state, has admin controls, and plays too.
// Each phone is a player's private easel. Transport follows the phone-join tech notes.

import qrcode from './vendor/qrcode.js'
import { CARDS } from './cards.js?v=2'
import {
  MAX_PLAYERS, MIN_PLAYERS, TOTAL_CARDS, CLUE_MS, COMPARE_MS, GUESS_MS, TURN_END_MS,
  MAX_CLUE_LENGTH, MAX_GUESS_LENGTH, MAX_NAME_LENGTH,
  dealDeck, scoreFor, cluesPerWriter, validateClueInput, validateGuess,
  compareClues, toggleClueCancelled, survivingClues, clueKey
} from './rules.js?v=2'
import { genCode, genId, openRoom, roomUrl, parseJoinPayload, clampBroker } from './net.js?v=1'
import audio from './audio.js?v=1'

const app = document.getElementById('app')
const toastEl = document.getElementById('toast')

const SNAP_MS = 180
const HEARTBEAT_MS = 800
const DISCONNECT_MS = 15000
const STALE_MS = 60000
const ACTIVE_AWAY_MS = 22000
const ROUND_INTRO_MS = 4000
const MIN_REACTION_GAP = 550
const REACTIONS = [
  { emoji: '❤️', label: 'love' },
  { emoji: '👏', label: 'clap' },
  { emoji: '😂', label: 'funny face' },
  { emoji: '🤣', label: 'rolling laugh' },
  { emoji: '🤪', label: 'zany face' },
  { emoji: '😜', label: 'silly face' },
  { emoji: '😎', label: 'cool' },
  { emoji: '🥳', label: 'party face' },
  { emoji: '🤩', label: 'star-struck' },
  { emoji: '😱', label: 'shocked' },
  { emoji: '🤯', label: 'mind blown' },
  { emoji: '💩', label: 'poop' },
  { emoji: '🤡', label: 'clown' },
  { emoji: '👻', label: 'ghost' },
  { emoji: '🤖', label: 'robot' },
  { emoji: '🐸', label: 'frog' },
  { emoji: '🙈', label: 'see-no-evil' },
  { emoji: '🙊', label: 'speak-no-evil' },
  { emoji: '🔥', label: 'fire' },
  { emoji: '🎉', label: 'party' }
]

let session = null
let hostTimer = null
let toastTimer = null
let lastRenderKey = ''

/* audio state owned by the host screen */
let audioPhase = null
let audioRound = null
let audioCardCueTimer = null
const audioTimer = { key: null, lastSec: null }

const NO_UI_TAP = new Set([
  'toggle-sound', 'react', 'edit-clues', 'toggle-clue', 'like-clue',
  'host-toggle-clue', 'host-like-clue', 'host-verdict', 'host-vote',
  'host-change-verdict', 'skip-turn', 'host-skip-turn', 'start-game',
  'next-turn', 'compare-done', 'host-compare-done', 'play-again'
])

const ui = {
  clues: ['', ''],
  guessDraft: '',
  editingClues: false,
  hostNameDraft: null
}

const scan = { active: false, stream: null, raf: 0, last: 0, onKey: null }

/* ------------------------------------------------------------------ */
/* small utilities                                                     */
/* ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function toast(message) {
  toastEl.textContent = message
  toastEl.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastEl.hidden = true }, 2800)
}

function forceRender() {
  lastRenderKey = ''
  render()
}

function hostCue(name) {
  audio.playSfx(name)
  if (session?.net) {
    try { session.net.sendEvent({ kind: 'audio', cue: name }) } catch (e) {}
  }
}

function syncHostAudio() {
  if (!session || session.role !== 'host' || !session.state) return
  const s = session.state
  if (audioPhase === s.phase && audioRound === s.round) return
  const prevPhase = audioPhase
  if (audioCardCueTimer) { clearTimeout(audioCardCueTimer); audioCardCueTimer = null }
  audioPhase = s.phase
  audioRound = s.round
  if (s.phase === 'lobby') {
    audio.playMusic('music_lobby', { fade: 0.25, loop: true })
  } else if (s.phase === 'intro') {
    hostCue('turnStart')
    audio.playMusic('music_clue', { fade: 0.3, loop: true })
  } else if (s.phase === 'clue') {
    if (prevPhase !== 'intro') hostCue('turnStart')
    audio.playMusic('music_clue', { fade: 0.3, loop: true })
  } else if (s.phase === 'compare') {
    hostCue('cluesReveal')
    audio.playMusic('music_guess', { fade: 0.3, loop: true })
  } else if (s.phase === 'guess' || s.phase === 'reveal') {
    audio.playMusic('music_guess', { fade: 0.3, loop: true })
  } else if (s.phase === 'turn_end') {
    if (s.result) {
      const cue = s.result.outcome === 'success' ? 'cardKept' : 'cardReturned'
      audioCardCueTimer = setTimeout(() => {
        audioCardCueTimer = null
        if (session?.state?.phase === 'turn_end') hostCue(cue)
      }, 320)
    }
  } else if (s.phase === 'game_end') {
    const celebrated = (s.solved?.length || 0) >= 7
    audio.playJingle(celebrated ? 'jingle_victory' : 'jingle_end', { fadeOut: 0.4 })
  }
}

function tickTimerAudio(s, now) {
  if (!s || (s.phase !== 'clue' && s.phase !== 'guess') || !s.phaseDeadline) {
    audioTimer.key = null
    audioTimer.lastSec = null
    return
  }
  const remaining = s.phaseDeadline - now
  const key = s.phase + ':' + s.round + ':' + s.phaseDeadline
  if (audioTimer.key !== key) {
    audioTimer.key = key
    audioTimer.lastSec = Math.ceil(Math.max(0, remaining) / 1000)
    return
  }
  if (remaining <= 0) return
  const sec = Math.ceil(remaining / 1000)
  if (sec !== audioTimer.lastSec) {
    audioTimer.lastSec = sec
    if (sec >= 1 && sec <= 10) hostCue(sec <= 3 ? 'timerUrgent' : 'timerTick')
  }
}

let reactionLayer = null

function showReaction(emoji, name = '') {
  if (!REACTIONS.some(r => r.emoji === emoji) || !document.body) return
  audio.playSfx('reactionPop')
  if (!reactionLayer || !reactionLayer.isConnected) {
    reactionLayer = document.createElement('div')
    reactionLayer.id = 'reaction-layer'
    reactionLayer.className = 'reaction-layer'
    reactionLayer.setAttribute('aria-hidden', 'true')
    document.body.appendChild(reactionLayer)
  }
  const bubble = document.createElement('div')
  bubble.className = 'reaction-pop'
  bubble.style.setProperty('--x', (8 + Math.random() * 78).toFixed(1) + '%')
  const emojiEl = document.createElement('span')
  emojiEl.className = 'reaction-emoji'
  emojiEl.textContent = emoji
  bubble.appendChild(emojiEl)
  if (name) {
    const nameEl = document.createElement('span')
    nameEl.className = 'reaction-name'
    nameEl.textContent = String(name).slice(0, 24)
    bubble.appendChild(nameEl)
  }
  reactionLayer.appendChild(bubble)
  setTimeout(() => bubble.remove(), 2100)
}

function reactionBarHtml(title = 'Send a reaction') {
  return `
    <div class="reaction-bar">
      <div class="eyebrow">${esc(title)}</div>
      <div class="reaction-buttons">
        ${REACTIONS.map(r => `<button class="reaction-btn" type="button" data-action="react" data-value="${r.emoji}" aria-label="React with ${r.label}" title="${r.label}">${r.emoji}</button>`).join('')}
      </div>
      <p class="hint center">Reactions pop up live for everyone.</p>
    </div>`
}

function canReactNow(snap) {
  if (!snap) return false
  return snap.phase !== 'lobby'
}

function sendReaction(emoji) {
  const snap = session?.snap
  if (!session || !snap || !canReactNow(snap)) return
  if (!REACTIONS.some(r => r.emoji === emoji)) return
  const now = Date.now()
  if (session.lastReactionAt && now - session.lastReactionAt < MIN_REACTION_GAP) return
  session.lastReactionAt = now
  const name = session.role === 'host'
    ? (snap.players?.find(p => p.id === session.selfId)?.name || 'Host')
    : (session.name || 'Player')
  if (session.role === 'host') {
    showReaction(emoji, name)
    if (session.net) session.net.sendEvent({ kind: 'reaction', emoji, name })
  } else {
    session.net.sendIntent({ type: 'react', emoji }, snap.hostId)
  }
}

function saveName(name) {
  try { localStorage.setItem('just-one-name', name) } catch (e) {}
}

function loadName() {
  try { return localStorage.getItem('just-one-name') || '' } catch (e) { return '' }
}

function loadHostName() {
  try { return localStorage.getItem('just-one-host-name') || 'Host' } catch (e) { return 'Host' }
}

function playerKey(code) { return 'just-one-player-' + String(code).toUpperCase() }

function loadPlayerRecord(code) {
  try {
    const rec = JSON.parse(localStorage.getItem(playerKey(code)) || 'null')
    return rec && typeof rec.id === 'string' && rec.id ? rec : null
  } catch (e) { return null }
}

function savePlayerRecord(code, name, id) {
  try {
    localStorage.setItem(playerKey(code), JSON.stringify({ name, id, at: Date.now() }))
  } catch (e) {}
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean)
  return ((parts[0] || '?').charAt(0) + (parts[1] ? parts[1].charAt(0) : '')).toUpperCase()
}

function currentYou() {
  return session?.snap?.you || null
}

function resetRoundUi() {
  ui.clues = ['', '']
  ui.guessDraft = ''
  ui.editingClues = false
}

function secondsLeft(snap) {
  return Math.max(0, Math.ceil((Number(snap?.phaseRemaining) || 0) / 1000))
}

function timerHtml(extraClass = '') {
  const snap = session?.snap
  if (!snap || !snap.phaseRemaining) return ''
  const deadline = Date.now() + snap.phaseRemaining
  const secs = Math.ceil(snap.phaseRemaining / 1000)
  return `
    <div class="timer ${extraClass}" data-deadline="${deadline}" data-total="${snap.phaseTotal || 0}" role="timer">
      <div class="timer-top"><span data-time-num>${secs}</span><small>sec</small></div>
      <div class="timer-track"><div class="timer-fill"></div></div>
    </div>`
}

function clampName(raw, fallback = 'Player') {
  return (String(raw || '').trim().slice(0, MAX_NAME_LENGTH) || fallback)
}

/* ------------------------------------------------------------------ */
/* home screen                                                         */
/* ------------------------------------------------------------------ */

function renderHome() {
  lastRenderKey = 'home'
  if (hostTimer) { clearInterval(hostTimer); hostTimer = null }
  closeScanner()
  removeQrOverlay()
  const params = new URLSearchParams(location.search)
  const prefill = (params.get('room') || '').toUpperCase()
  app.innerHTML = `
    <div class="screen home">
      <div class="home-grid">
        <section class="home-hero">
          <div class="logo-cards" aria-hidden="true">
            <span class="logo-card one">T</span>
            <span class="logo-card two">W</span>
            <span class="logo-card three">O</span>
            <span class="logo-card four">T</span>
            <span class="logo-card five">I</span>
            <span class="logo-card six">P</span>
            <span class="logo-card seven">S</span>
          </div>
          <div class="eyebrow">Cooperative party game · 3 to 10 players</div>
          <h1>Two Tips</h1>
          <p class="lede">Two secret clues each. No repeats. One guess. Team up to guess the mystery word before your clues cancel each other out.</p>
          <div class="steps">
            <div><b>1</b><span>One player gets a random mystery word</span></div>
            <div><b>2</b><span>Everyone else writes two secret one-word clues</span></div>
            <div><b>3</b><span>Matching clues cancel out</span></div>
            <div><b>4</b><span>The guesser gets one shot at the word</span></div>
          </div>
          <p class="home-note">Host on a laptop or TV and play along. Everyone else joins on their phone. No app install, no account.</p>
        </section>
        <section class="panel home-panel">
          <div class="field">
            <label for="name">Your name</label>
            <input id="name" type="text" maxlength="${MAX_NAME_LENGTH}" autocomplete="nickname" autocapitalize="words" placeholder="e.g. Alex" value="${esc(loadName())}">
          </div>
          <div class="divider">Join a room on your phone</div>
          <div class="field">
            <label for="code">Room code</label>
            <input id="code" class="code" type="text" maxlength="6" autocapitalize="characters" autocomplete="off" spellcheck="false" placeholder="ABC123" value="${esc(prefill)}">
          </div>
          <button class="btn primary big" data-action="join-room">Join room</button>
          <button class="btn scan-btn" data-action="scan-qr">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/>
              <path d="M8 12h8"/>
            </svg>
            Scan QR code
          </button>
          <p class="hint scan-hint">Point your camera at the host screen.</p>
          <div class="host-cta">
            <div class="divider">Got the big screen?</div>
            <button class="btn host-btn big" data-action="create-room">Host a room</button>
            <p class="hint">You play on the host screen too, with admin controls to start turns, skip and call guesses. Keep its tab open and awake: closing or reloading it ends the session.</p>
          </div>
          <div class="home-sound-row">${soundToggleHtml()}</div>
        </section>
      </div>
    </div>`
}

function focusHomeInput() {
  const params = new URLSearchParams(location.search)
  const prefill = (params.get('room') || '').toUpperCase()
  requestAnimationFrame(() => {
    const target = prefill && document.getElementById('code')?.value
      ? document.getElementById('code')
      : document.getElementById('name')
    if (target) target.focus({ preventScroll: true })
  })
}

/* ------------------------------------------------------------------ */
/* QR scanner (camera)                                                 */
/* ------------------------------------------------------------------ */

async function openScanner() {
  if (scan.active) return
  if (!window.jsQR) { toast('QR scanning is not available here. Type the room code instead.'); return }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('This browser cannot open the camera. Type the room code instead.'); return
  }
  scan.active = true
  const el = document.createElement('div')
  el.id = 'scanner'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'Scan a room QR code')
  el.innerHTML = `
    <video id="scan-video" playsinline muted autoplay></video>
    <div class="scan-overlay">
      <div class="scan-copy"><strong>Scan the host's QR code</strong><span>Line the code up inside the frame</span></div>
      <div class="scan-frame" aria-hidden="true"></div>
      <button class="btn scan-cancel" data-scan-cancel>Cancel</button>
    </div>
    <canvas id="scan-canvas" hidden></canvas>`
  el.addEventListener('click', e => {
    if (e.target.closest('[data-scan-cancel]')) closeScanner()
  })
  document.body.appendChild(el)
  document.body.classList.add('scan-open')
  const onKey = e => { if (e.key === 'Escape') closeScanner() }
  document.addEventListener('keydown', onKey)
  scan.onKey = onKey
  try {
    scan.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    })
    if (!scan.active) { scan.stream.getTracks().forEach(t => t.stop()); return }
    const video = document.getElementById('scan-video')
    video.srcObject = scan.stream
    await video.play()
    scan.raf = requestAnimationFrame(scanTick)
  } catch (err) {
    closeScanner()
    toast('Camera not available. Type the room code instead.')
  }
}

function scanTick() {
  if (!scan.active) return
  const now = Date.now()
  if (now - scan.last < 120) { scan.raf = requestAnimationFrame(scanTick); return }
  scan.last = now
  const video = document.getElementById('scan-video')
  const canvas = document.getElementById('scan-canvas')
  if (video && canvas && video.readyState >= 2 && video.videoWidth) {
    const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight))
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const found = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
      if (found) {
        const payload = parseJoinPayload(found.data)
        if (payload.code) {
          closeScanner()
          const input = document.getElementById('code')
          if (input) input.value = payload.code
          toast('Joining room ' + payload.code)
          joinRoomAsPlayer({ code: payload.code, broker: payload.broker, fixedBroker: payload.broker != null })
          return
        }
      }
    }
  }
  scan.raf = requestAnimationFrame(scanTick)
}

function closeScanner() {
  if (!scan.active && !document.getElementById('scanner')) return
  scan.active = false
  if (scan.raf) { cancelAnimationFrame(scan.raf); scan.raf = 0 }
  if (scan.stream) {
    try { scan.stream.getTracks().forEach(t => t.stop()) } catch (e) {}
    scan.stream = null
  }
  const el = document.getElementById('scanner')
  if (el) el.remove()
  document.body.classList.remove('scan-open')
  if (scan.onKey) { document.removeEventListener('keydown', scan.onKey); scan.onKey = null }
}

/* ------------------------------------------------------------------ */
/* QR display                                                          */
/* ------------------------------------------------------------------ */

function makeQrSvg(url, cellSize = 4) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createSvgTag({ cellSize, margin: 2, scalable: true })
}

function drawInlineQr() {
  const box = document.getElementById('qr')
  if (!box || !session || session.role !== 'host') return
  if (!session.connected) {
    if (box.dataset.state !== 'waiting') {
      box.dataset.state = 'waiting'
      box.innerHTML = '<div class="qr-wait">Connecting...</div>'
    }
    return
  }
  const url = roomUrl(session.code, session.brokerIndex)
  if (box.dataset.url === url) return
  try {
    box.innerHTML = makeQrSvg(url, 4)
    box.dataset.url = url
    box.dataset.state = 'ready'
  } catch (e) {
    box.textContent = 'QR unavailable'
  }
}

let qrOverlayCleanup = null

function updateQrFullPlayers(snap = session?.snap) {
  const el = document.getElementById('qr-full')
  if (!el) return
  const label = el.querySelector('.qr-joined')
  if (!label) return
  const count = snap?.connectedCount ?? 0
  label.textContent = `Players: ${count}`
}

function showQrFull() {
  if (!session?.code) return
  if (session.role === 'host' && !session.connected) { toast('Still connecting to the relay.'); return }
  if (document.getElementById('qr-full')) { removeQrOverlay(); return }
  let svg = ''
  try {
    const url = roomUrl(session.code, session.role === 'host' ? session.brokerIndex : session.broker)
    svg = makeQrSvg(url, 12)
  } catch (e) {}
  const el = document.createElement('div')
  el.id = 'qr-full'
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'Room QR code full screen')
  el.innerHTML = `
    <div class="qr-big">${svg}</div>
    <div class="qr-footer">
      <div class="qr-join-code">${esc(session.code)}</div>
      <div class="qr-joined" aria-live="polite">Players: ${session.snap?.connectedCount ?? 0}</div>
      <div class="qr-close">Tap anywhere to close</div>
    </div>`
  let enteredFs = false
  let closed = false
  const exitNativeFs = () => {
    if (!enteredFs) return
    try {
      const exit = document.exitFullscreen || document.webkitExitFullscreen
      if (exit) { const res = exit.call(document); if (res?.catch) res.catch(() => {}) }
    } catch (e) {}
  }
  const close = () => {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey)
    document.removeEventListener('fullscreenchange', onFsChange)
    document.removeEventListener('webkitfullscreenchange', onFsChange)
    document.body.classList.remove('qr-open')
    el.remove()
    if (qrOverlayCleanup === close) qrOverlayCleanup = null
    exitNativeFs()
  }
  const onKey = e => {
    if (e.key === 'Escape') { e.preventDefault(); close() }
  }
  const onFsChange = () => {
    if (enteredFs && document.fullscreenElement !== el && document.webkitFullscreenElement !== el) close()
  }
  el.addEventListener('click', close)
  document.body.classList.add('qr-open')
  document.body.appendChild(el)
  document.addEventListener('keydown', onKey)
  document.addEventListener('fullscreenchange', onFsChange)
  document.addEventListener('webkitfullscreenchange', onFsChange)
  qrOverlayCleanup = close
  try {
    const request = el.requestFullscreen || el.webkitRequestFullscreen
    if (request) {
      const res = request.call(el, { navigationUI: 'hide' })
      if (res?.then) {
        res.then(() => {
          enteredFs = true
          if (!closed && document.fullscreenElement !== el && document.webkitFullscreenElement !== el) close()
        }).catch(() => {})
      } else {
        enteredFs = true
      }
    }
  } catch (e) {}
}

function removeQrOverlay() {
  if (qrOverlayCleanup) {
    const cleanup = qrOverlayCleanup
    qrOverlayCleanup = null
    cleanup()
  }
  const el = document.getElementById('qr-full')
  if (el) el.remove()
  document.body.classList.remove('qr-open')
}

/* ------------------------------------------------------------------ */
/* host state                                                          */
/* ------------------------------------------------------------------ */

function createInitialState(code, hostId, hostName) {
  return {
    code,
    phase: 'lobby',
    round: 0,
    turn: 0,
    version: 1,
    players: {
      [hostId]: { name: hostName || 'Host', connected: true, isHost: true, lastSeen: Date.now() }
    },
    order: [hostId],
    knownNames: { [hostId]: hostName || 'Host' },
    rotation: [],
    deck: [],
    solved: [],
    discards: [],
    history: [],
    card: null,
    number: null,
    isFinalTurn: false,
    participants: [],
    slotsPerWriter: 2,
    activeId: null,
    clues: [],
    clueSeq: 0,
    guess: null,
    votes: {},
    result: null,
    phaseDeadline: 0,
    activeAwaySince: null
  }
}

function currentWord(s) {
  return s.card && s.number ? (s.card.words[s.number - 1] || '') : ''
}

function connectedInOrder(s) {
  const ids = s.order.filter(id => s.players[id]?.connected)
  for (const [id, p] of Object.entries(s.players)) {
    if (p.connected && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function connectedCountOf(s) {
  return Object.values(s.players).filter(p => p.connected).length
}

function publicPlayers(s) {
  const ids = []
  for (const id of s.order) if (s.players[id]) ids.push(id)
  for (const id of Object.keys(s.players)) if (!ids.includes(id)) ids.push(id)
  return ids.map(id => ({
    id,
    name: s.players[id].name,
    connected: !!s.players[id].connected,
    isHost: !!s.players[id].isHost
  }))
}

function writersFor(s) {
  const parts = (s.participants || []).filter(id => s.players[id]?.connected)
  return parts.filter(id => id !== s.activeId)
}

function ownCluesFor(s, playerId) {
  return s.clues.filter(c => c.playerId === playerId).sort((a, b) => a.slot - b.slot)
}

function writerLocked(s, playerId) {
  const own = ownCluesFor(s, playerId)
  const slots = s.slotsPerWriter || 2
  const filled = new Set(own.map(c => c.slot))
  return filled.size >= slots
}

function allWritersLocked(s) {
  const writers = writersFor(s)
  return writers.every(id => writerLocked(s, id))
}

function authorName(s, id) {
  return s.players[id]?.name || s.knownNames[id] || 'Player'
}

function snapshotFor(viewerId) {
  const s = session.state
  const now = Date.now()
  const players = publicPlayers(s)
  const connectedCount = players.filter(p => p.connected).length
  const word = currentWord(s)
  const participants = (s.participants || []).slice()
  const writers = writersFor(s)
  const viewerIsParticipant = !!viewerId && participants.includes(viewerId)
  const viewerIsActive = !!viewerId && viewerId === s.activeId
  const viewerIsWriter = !!viewerId && writers.includes(viewerId) && !viewerIsActive
  const phase = s.phase

  // Words are only sent to clue writers while they need them. The guesser never
  // receives the card words until the word is revealed after the guess.
  let words = null
  if ((phase === 'clue' || phase === 'compare') && viewerIsWriter) {
    words = s.card ? s.card.words.slice() : null
  }

  const clueLikes = c => {
    const likedBy = Array.isArray(c.likedBy) ? c.likedBy : []
    return { likes: likedBy.length, likedByMe: !!viewerId && likedBy.includes(viewerId) }
  }

  let clues = []
  if (phase === 'clue') {
    if (viewerIsWriter) {
      clues = ownCluesFor(s, viewerId).map(c => ({
        id: c.id, text: c.text, slot: c.slot, author: s.players[c.playerId]?.name || '', mine: true, cancelled: false, reason: null
      }))
    }
  } else if (phase === 'compare') {
    if (!viewerIsActive) {
      clues = s.clues.map(c => ({
        id: c.id, text: c.text, slot: c.slot,
        author: authorName(s, c.playerId), mine: c.playerId === viewerId,
        cancelled: !!c.cancelled, reason: c.reason || null, ...clueLikes(c)
      }))
    }
  } else if (phase === 'guess' || phase === 'reveal') {
    clues = survivingClues(s.clues).map(c => ({
      id: c.id, text: c.text, slot: c.slot,
      author: authorName(s, c.playerId), mine: c.playerId === viewerId,
      cancelled: false, reason: null, ...clueLikes(c)
    }))
  } else if (phase === 'turn_end') {
    clues = s.clues.map(c => ({
      id: c.id, text: c.text, slot: c.slot,
      author: authorName(s, c.playerId), mine: c.playerId === viewerId,
      cancelled: !!c.cancelled, reason: c.reason || null, ...clueLikes(c)
    }))
  }

  const totalMs = phase === 'intro' ? ROUND_INTRO_MS : phase === 'clue' ? CLUE_MS : phase === 'compare' ? COMPARE_MS : phase === 'guess' ? GUESS_MS : phase === 'turn_end' ? TURN_END_MS : 0
  const remaining = s.phaseDeadline ? Math.max(0, s.phaseDeadline - now) : 0

  let vote = null
  if (phase === 'reveal') {
    const eligibleIds = voteEligibleIds(s)
    const votes = s.votes || {}
    const hasVote = id => Object.prototype.hasOwnProperty.call(votes, id) && (votes[id] === true || votes[id] === false)
    const list = eligibleIds.map(id => ({
      name: authorName(s, id),
      connected: !!s.players[id]?.connected,
      vote: hasVote(id) ? !!votes[id] : null
    }))
    const correct = list.filter(v => v.vote === true).length
    const wrong = list.filter(v => v.vote === false).length
    const cast = correct + wrong
    const pendingConnected = list.filter(v => v.connected && v.vote === null).length
    const myVote = viewerId && hasVote(viewerId) ? !!votes[viewerId] : null
    vote = {
      eligible: eligibleIds.length,
      cast, correct, wrong,
      pending: pendingConnected,
      tied: cast > 0 && pendingConnected === 0 && correct === wrong,
      voters: list,
      canVote: phase === 'reveal' && !!viewerId && eligibleIds.includes(viewerId) && !!s.players[viewerId]?.connected,
      myVote
    }
  }

  let you = null
  if (viewerId) {
    you = {
      id: viewerId,
      isActive: viewerIsActive,
      isWriter: viewerIsWriter,
      isParticipant: viewerIsParticipant,
      slots: s.slotsPerWriter || 2,
      submitted: viewerIsWriter && writerLocked(s, viewerId),
      myClues: viewerIsWriter ? ownCluesFor(s, viewerId).map(c => ({ slot: c.slot, text: c.text })) : [],
      canToggleClues: phase === 'compare' && !!viewerId && viewerId !== s.activeId && !!s.players[viewerId]?.connected
    }
  }

  const revealWord = (phase === 'reveal' || phase === 'turn_end') ? word : null
  let result = null
  if (phase === 'turn_end' && s.result) {
    result = { ...s.result }
  }

  return {
    kind: 'snap',
    code: s.code,
    hostId: session.selfId,
    phase,
    version: s.version,
    round: s.round,
    players,
    connectedCount,
    maxPlayers: MAX_PLAYERS,
    minPlayers: MIN_PLAYERS,
    canStart: connectedCount >= MIN_PLAYERS,
    activeId: s.activeId,
    activeName: s.activeId ? authorName(s, s.activeId) : null,
    activeConnected: s.activeId ? !!s.players[s.activeId]?.connected : false,
    slotsPerWriter: s.slotsPerWriter || 2,
    writersTotal: writers.length,
    writers: writers.map(id => ({ id, name: authorName(s, id), locked: writerLocked(s, id) })),
    lockedIds: writers.filter(id => writerLocked(s, id)),
    lockedCount: writers.filter(id => writerLocked(s, id)).length,
    number: s.number,
    isFinalTurn: !!s.isFinalTurn,
    words,
    clues,
    score: s.solved.length,
    solvedWords: s.solved.map(x => ({ word: x.word, turn: x.turn, name: x.name })),
    cardsLeft: s.deck.length,
    totalCards: TOTAL_CARDS,
    phaseRemaining: remaining,
    phaseTotal: totalMs,
    guessText: phase === 'reveal' && s.guess ? s.guess.text : null,
    vote,
    word: revealWord,
    result,
    history: phase === 'game_end' ? s.history.map(h => ({ ...h })) : null,
    scoreInfo: phase === 'game_end' ? scoreFor(s.solved.length) : null,
    you
  }
}

function broadcast(force = false) {
  if (!session || session.role !== 'host' || !session.state) return
  const now = Date.now()
  if (!force && now - session.lastBroadcast < SNAP_MS) return
  session.lastBroadcast = now
  const state = session.state
  if (session.net) {
    for (const [id, p] of Object.entries(state.players)) {
      if (id === session.selfId || !p.connected) continue
      try { session.net.sendSnap(snapshotFor(id), id) } catch (e) {}
    }
  }
  // The host is a player too, so its own view is a private viewer snapshot.
  session.snap = snapshotFor(session.selfId)
  syncHostAudio()
  render()
}

/* ------------------------------------------------------------------ */
/* host actions                                                        */
/* ------------------------------------------------------------------ */

function createRoom() {
  const code = genCode()
  const net = openRoom({ code, id: genId(), broker: 0, fixedBroker: false })
  session = {
    role: 'host',
    code,
    net,
    selfId: net.myId,
    brokerIndex: 0,
    connected: false,
    snap: null,
    state: createInitialState(code, net.myId, loadHostName()),
    lastBroadcast: 0,
    lastHeartbeat: 0
  }
  resetRoundUi()
  ui.hostNameDraft = null
  lastRenderKey = ''

  net.onIntent((msg, from) => hostIntent(from, msg))
  net.onSnap(() => {})
  net.onEvent(() => {})
  net.onOpen(broker => {
    if (!session || session.role !== 'host') return
    session.connected = true
    session.brokerIndex = clampBroker(broker)
    history.replaceState(null, '', '?room=' + code + '&b=' + session.brokerIndex)
    lastRenderKey = ''
    broadcast(true)
  })
  net.onClose(() => {
    if (!session || session.role !== 'host') return
    session.connected = false
    lastRenderKey = ''
    render()
  })

  if (hostTimer) clearInterval(hostTimer)
  hostTimer = setInterval(hostTick, 100)
  history.replaceState(null, '', '?room=' + code + '&b=0')
  broadcast(true)
}

function startGame() {
  const s = session.state
  const connected = connectedInOrder(s)
  if (connected.length < MIN_PLAYERS) return
  s.deck = dealDeck(CARDS)
  s.solved = []
  s.discards = []
  s.history = []
  s.turn = 0
  s.round = 0
  s.rotation = connected.slice()
  s.order = connected.slice()
  s.activeId = null
  s.participants = []
  s.slotsPerWriter = 2
  s.card = null
  s.number = null
  s.clues = []
  s.clueSeq = 0
  s.guess = null
  s.result = null
  s.isFinalTurn = false
  s.activeAwaySince = null
  resetRoundUi()
  beginTurn()
}

function pickNextActive(s) {
  const rot = s.rotation && s.rotation.length ? s.rotation : connectedInOrder(s)
  if (!rot.length) return null
  let start = s.activeId ? rot.indexOf(s.activeId) : -1
  if (start < 0) start = -1
  for (let i = 1; i <= rot.length; i++) {
    const id = rot[(start + i + rot.length) % rot.length]
    if (s.players[id]?.connected) return id
  }
  return null
}

function beginTurn() {
  const s = session.state
  s.guess = null
  s.votes = {}
  s.result = null
  s.number = null
  s.clues = []
  s.clueSeq = 0
  s.phaseDeadline = 0
  s.activeAwaySince = null
  if (!s.deck.length) { endGame(); return }
  const nextId = pickNextActive(s)
  if (!nextId) { endGame(); return }
  s.activeId = nextId
  s.turn += 1
  s.round = s.turn
  s.card = s.deck.pop()
  s.isFinalTurn = s.deck.length === 0
  const rot = s.rotation && s.rotation.length ? s.rotation : connectedInOrder(s)
  s.participants = rot.filter(id => s.players[id]?.connected)
  if (!s.participants.includes(nextId)) s.participants.unshift(nextId)
  s.slotsPerWriter = cluesPerWriter(s.participants.length)
  // No number picking: draw one of the five card words at random, then show a short round intro.
  s.number = 1 + Math.floor(Math.random() * (s.card.words.length || 5))
  s.phase = 'intro'
  s.phaseDeadline = Date.now() + ROUND_INTRO_MS
  s.version += 1
  resetRoundUi()
  broadcast(true)
}

function startCluePhase() {
  const s = session.state
  if (s.phase !== 'intro') return
  s.phase = 'clue'
  s.phaseDeadline = Date.now() + CLUE_MS
  s.activeAwaySince = null
  s.version += 1
  resetRoundUi()
  broadcast(true)
}

function endGame() {
  const s = session.state
  s.phase = 'game_end'
  s.phaseDeadline = 0
  s.guess = null
  s.result = null
  s.activeId = null
  s.activeAwaySince = null
  s.version += 1
  resetRoundUi()
  broadcast(true)
}

function playAgain() {
  const s = session.state
  s.phase = 'lobby'
  s.round = 0
  s.turn = 0
  s.deck = []
  s.solved = []
  s.discards = []
  s.history = []
  s.card = null
  s.number = null
  s.isFinalTurn = false
  s.participants = []
  s.slotsPerWriter = 2
  s.activeId = null
  s.clues = []
  s.guess = null
  s.votes = {}
  s.result = null
  s.phaseDeadline = 0
  s.rotation = []
  s.activeAwaySince = null
  s.version += 1
  resetRoundUi()
  broadcast(true)
}

function closeClue() {
  const s = session.state
  if (s.phase !== 'clue') return
  const word = currentWord(s)
  s.clues = compareClues(s.clues, word)
  s.phase = 'compare'
  s.phaseDeadline = Date.now() + COMPARE_MS
  s.version += 1
  broadcast(true)
}

function closeCompare() {
  const s = session.state
  if (s.phase !== 'compare') return
  if (!survivingClues(s.clues).length) {
    finishTurn('all_cancel')
    return
  }
  s.phase = 'guess'
  s.phaseDeadline = Date.now() + GUESS_MS
  s.version += 1
  ui.guessDraft = ''
  broadcast(true)
}

function finishTurn(outcome) {
  const s = session.state
  const fromPhase = s.phase
  if (!['intro', 'clue', 'compare', 'guess', 'reveal'].includes(fromPhase)) return
  const word = currentWord(s)
  const activeName = authorName(s, s.activeId)
  const guessText = (outcome === 'success' || outcome === 'wrong') && s.guess ? s.guess.text : null
  let extraDiscard = false
  let removedSolved = null
  let removedSolvedEntry = null

  if (outcome === 'success') {
    s.solved.push({ cardId: s.card.id, word, by: s.activeId, name: activeName, turn: s.turn })
  } else if (outcome === 'wrong') {
    if (s.isFinalTurn) {
      if (s.solved.length) {
        const removed = s.solved.pop()
        removedSolved = removed.word
        removedSolvedEntry = { ...removed }
      }
    } else if (s.deck.length) {
      const extra = s.deck.pop()
      s.discards.push({ cardId: extra.id, words: extra.words, reason: 'wrong guess' })
      extraDiscard = true
    }
  }

  const result = {
    outcome,
    word,
    guess: guessText,
    score: s.solved.length,
    cardsLeft: s.deck.length,
    extraDiscard,
    removedSolved,
    activeId: s.activeId,
    activeName,
    round: s.turn,
    isFinalTurn: !!s.isFinalTurn
  }
  s.result = result
  s.history.push({
    turn: s.turn, cardId: s.card.id, activeId: s.activeId, activeName, word, outcome, guess: guessText,
    extraDiscard, removedSolved, removedSolvedEntry, isFinalTurn: !!s.isFinalTurn
  })
  s.guess = null
  s.phase = 'turn_end'
  s.phaseDeadline = Date.now() + TURN_END_MS
  s.activeAwaySince = null
  s.version += 1
  if (fromPhase === 'reveal' && (outcome === 'success' || outcome === 'wrong')) {
    hostCue(outcome === 'success' ? 'verdictCorrect' : 'verdictWrong')
  }
  broadcast(true)
}

function nextTurn() {
  if (session.state.phase !== 'turn_end') return
  beginTurn()
}

function applyVerdict(correct) {
  const s = session.state
  if (s.phase !== 'reveal') return
  finishTurn(correct ? 'success' : 'wrong')
}

// Everyone except the guesser votes on the guess. A strict majority of the
// eligible voters wins; if all connected voters are done and it is still tied,
// the reveal stays open until the host overrides it.
function voteEligibleIds(s) {
  return (s.participants || []).filter(id => id !== s.activeId)
}

function decideVote(s) {
  const eligible = voteEligibleIds(s)
  const votes = s.votes || {}
  const total = eligible.length
  if (!total) return null
  let correct = 0
  let wrong = 0
  for (const id of eligible) {
    if (votes[id] === true) correct += 1
    else if (votes[id] === false) wrong += 1
  }
  if (correct > total / 2) return 'success'
  if (wrong > total / 2) return 'wrong'
  const pendingConnected = eligible.filter(id => s.players[id]?.connected && votes[id] === undefined)
  if (pendingConnected.length === 0 && correct !== wrong) return correct > wrong ? 'success' : 'wrong'
  return null
}

function hostRecordVote(playerId, correct) {
  const s = session.state
  if (s.phase !== 'reveal') return { ok: false, error: 'Voting is closed for this turn.' }
  if (playerId === s.activeId) return { ok: false, error: "The guesser doesn't vote." }
  if (!voteEligibleIds(s).includes(playerId)) return { ok: false, error: "You're not voting this turn." }
  if (playerId !== session.selfId && !s.players[playerId]?.connected) return { ok: false }
  if (!s.votes || typeof s.votes !== 'object') s.votes = {}
  s.votes[playerId] = !!correct
  const outcome = decideVote(s)
  if (outcome) { finishTurn(outcome); return { ok: true } }
  s.version += 1
  broadcast(true)
  return { ok: true }
}

function hostVoteLocal(correct) {
  if (!session) return
  const res = hostRecordVote(session.selfId, correct)
  if (!res.ok && res.error) toast(res.error)
}

// Admin override for the turn that just finished. Reverses the score/deck
// effect of the old verdict before applying the new one, so the next turn or
// final score continues from a consistent state.
function changeLastVerdict(newOutcome) {
  if (!session || session.role !== 'host' || !session.state) return
  const s = session.state
  if (!['turn_end', 'game_end'].includes(s.phase)) return
  if (newOutcome !== 'success' && newOutcome !== 'wrong') return
  const last = s.history[s.history.length - 1]
  if (!last || !['success', 'wrong'].includes(last.outcome) || last.outcome === newOutcome) return
  const wasFinal = last.isFinalTurn != null ? !!last.isFinalTurn : s.deck.length === 0

  if (last.outcome === 'success') {
    // success -> wrong
    let idx = s.solved.findIndex(x => x.cardId === last.cardId && x.turn === last.turn)
    if (idx < 0) idx = s.solved.length - 1
    if (idx >= 0) s.solved.splice(idx, 1)
    last.extraDiscard = false
    last.removedSolved = null
    last.removedSolvedEntry = null
    if (wasFinal) {
      if (s.solved.length) {
        const removed = s.solved.pop()
        last.removedSolved = removed.word
        last.removedSolvedEntry = { ...removed }
      }
    } else if (s.deck.length) {
      const extra = s.deck.pop()
      s.discards.push({ cardId: extra.id, words: extra.words, reason: 'wrong guess' })
      last.extraDiscard = true
    }
    last.outcome = 'wrong'
  } else {
    // wrong -> success: undo the extra discard / removed solved card first
    if (wasFinal) {
      if (last.removedSolvedEntry) s.solved.push({ ...last.removedSolvedEntry })
      else if (last.removedSolved) s.solved.push({ cardId: last.cardId || ('r-' + last.turn), word: last.removedSolved, by: last.activeId || null, name: last.activeName, turn: last.turn })
    } else if (last.extraDiscard) {
      let di = -1
      for (let i = s.discards.length - 1; i >= 0; i--) {
        if (s.discards[i].reason === 'wrong guess') { di = i; break }
      }
      if (di >= 0) {
        const d = s.discards[di]
        s.discards.splice(di, 1)
        s.deck.push({ id: d.cardId, words: d.words.slice() })
      }
    }
    s.solved.push({ cardId: last.cardId || ('h-' + last.turn), word: last.word, by: last.activeId || null, name: last.activeName, turn: last.turn })
    last.outcome = 'success'
    last.extraDiscard = false
    last.removedSolved = null
    last.removedSolvedEntry = null
  }

  if (s.phase === 'turn_end' && s.result) {
    const r = s.result
    r.outcome = last.outcome
    r.score = s.solved.length
    r.cardsLeft = s.deck.length
    r.extraDiscard = !!last.extraDiscard
    r.removedSolved = last.removedSolved || null
    s.phaseDeadline = Date.now() + TURN_END_MS
  }
  s.version += 1
  broadcast(true)
  hostCue(newOutcome === 'success' ? 'verdictCorrect' : 'verdictWrong')
  hostCue(newOutcome === 'success' ? 'cardKept' : 'cardReturned')
}

function hostSkipTurn() {
  const s = session.state
  if (!['intro', 'clue', 'compare', 'guess'].includes(s.phase)) return
  if (s.phase === 'guess') hostCue('guessSubmit')
  finishTurn('skip')
}

function toggleClueLocal(clueId) {
  const s = session.state
  if (s.phase !== 'compare') return
  const i = s.clues.findIndex(c => c.id === clueId)
  if (i < 0) return
  const wasCancelled = !!s.clues[i].cancelled
  s.clues[i] = toggleClueCancelled(s.clues[i])
  s.version += 1
  broadcast(true)
  if (!!s.clues[i].cancelled !== wasCancelled) {
    hostCue(s.clues[i].cancelled ? 'clueCancel' : 'clueRestore')
  }
}

function hostToggleClueLike(playerId, clueId) {
  const s = session.state
  if (!s || !['compare', 'guess'].includes(s.phase)) return { ok: false }
  if (playerId !== session.selfId && !s.players[playerId]?.connected) return { ok: false }
  const clue = s.clues.find(c => c.id === clueId)
  if (!clue || clue.cancelled) return { ok: false }
  if (!Array.isArray(clue.likedBy)) clue.likedBy = []
  const i = clue.likedBy.indexOf(playerId)
  if (i >= 0) clue.likedBy.splice(i, 1)
  else clue.likedBy.push(playerId)
  s.version += 1
  broadcast(true)
  if (i < 0) hostCue('clueLike')
  return { ok: true }
}

function toggleClueLikeLocal(clueId) {
  if (!session) return
  hostToggleClueLike(session.selfId, clueId)
}

/* ------------------------------------------------------------------ */
/* shared turn actions (host plays locally, phones send intents)        */
/* ------------------------------------------------------------------ */

function hostSubmitClues(playerId, rawClues) {
  const s = session.state
  if (s.phase !== 'clue') return { ok: false, error: 'Clues are closed for this turn.' }
  if (playerId === s.activeId) return { ok: false, error: "The guesser doesn't write a clue." }
  if (!(s.participants || []).includes(playerId)) return { ok: false, error: "You're not clue-writing this turn." }
  const word = currentWord(s)
  const expected = s.slotsPerWriter || 2
  if (!Array.isArray(rawClues) || rawClues.length !== expected) {
    return { ok: false, error: 'Clue could not be sent. Try again.' }
  }
  const clean = []
  for (let i = 0; i < expected; i++) {
    const check = validateClueInput(rawClues[i], word)
    if (!check.ok) {
      return { ok: false, error: expected > 1 ? `Clue ${i + 1}: ${check.error}` : check.error }
    }
    clean.push(check.text)
  }
  s.clues = s.clues.filter(c => c.playerId !== playerId)
  clean.forEach((text, slot) => {
    s.clues.push({
      id: 'cl' + (++s.clueSeq), playerId, slot, text,
      cancelled: false, reason: null, autoCancelled: false, manual: false, likedBy: []
    })
  })
  s.version += 1
  broadcast(true)
  hostCue('clueLocked')
  if (allWritersLocked(s)) closeClue()
  return { ok: true }
}

function hostSubmitGuess(playerId, rawText) {
  const s = session.state
  if (s.phase !== 'guess' || playerId !== s.activeId) return { ok: false, error: 'Not your guess right now.' }
  const check = validateGuess(rawText)
  if (!check.ok) return { ok: false, error: check.error }
  s.guess = { text: check.text, by: playerId, at: Date.now() }
  s.votes = {}
  s.phase = 'reveal'
  s.phaseDeadline = 0
  s.version += 1
  broadcast(true)
  hostCue('guessSubmit')
  return { ok: true }
}

function commitHostName(raw) {
  if (!session || session.role !== 'host') return
  const s = session.state
  const name = clampName(raw, 'Host')
  const me = s.players[session.selfId]
  if (me) me.name = name
  s.knownNames[session.selfId] = name
  ui.hostNameDraft = null
  try { localStorage.setItem('just-one-host-name', name) } catch (e) {}
  s.version += 1
  broadcast(true)
}

/* ------------------------------------------------------------------ */
/* host tick + intents                                                 */
/* ------------------------------------------------------------------ */

function hostTick() {
  if (!session || session.role !== 'host' || !session.state) return
  const s = session.state
  const now = Date.now()

  if (s.phase === 'intro' && s.phaseDeadline && now >= s.phaseDeadline) startCluePhase()
  else if (s.phase === 'clue' && s.phaseDeadline && now >= s.phaseDeadline) { hostCue('timeUp'); closeClue() }
  else if (s.phase === 'compare' && s.phaseDeadline && now >= s.phaseDeadline) closeCompare()
  else if (s.phase === 'guess' && s.phaseDeadline && now >= s.phaseDeadline) { hostCue('timeUp'); finishTurn('skip') }
  else if (s.phase === 'turn_end' && s.phaseDeadline && now >= s.phaseDeadline) beginTurn()

  tickTimerAudio(s, now)

  let changed = false
  const removedIds = []
  for (const [id, p] of Object.entries(s.players)) {
    if (id === session.selfId) {
      p.connected = true
      p.lastSeen = now
      continue
    }
    if (!p.connected) {
      if (now - (p.lastSeen || 0) > STALE_MS) {
        s.knownNames[id] = p.name || s.knownNames[id] || 'Player'
        delete s.players[id]
        s.order = s.order.filter(x => x !== id)
        removedIds.push(id)
        changed = true
      }
    } else if (now - (p.lastSeen || 0) > DISCONNECT_MS) {
      p.connected = false
      changed = true
    }
  }

  const activeRemoved = s.activeId && removedIds.includes(s.activeId)
  if (activeRemoved && ['intro', 'clue', 'compare', 'guess'].includes(s.phase)) {
    finishTurn('skip')
  } else {
    if (changed && s.phase === 'clue' && allWritersLocked(s)) {
      closeClue()
    } else if (changed && s.phase === 'reveal') {
      const outcome = decideVote(s)
      if (outcome) { finishTurn(outcome); return }
      s.version += 1
      broadcast(true)
    } else if (changed) {
      s.version += 1
      broadcast(true)
    }
    if (['intro', 'clue', 'compare', 'guess'].includes(s.phase) && s.activeId) {
      if (!s.players[s.activeId]?.connected) {
        if (!s.activeAwaySince) s.activeAwaySince = now
        else if (now - s.activeAwaySince > ACTIVE_AWAY_MS) {
          finishTurn('skip')
        }
      } else {
        s.activeAwaySince = null
      }
    }
  }

  if (now - session.lastHeartbeat > HEARTBEAT_MS) {
    session.lastHeartbeat = now
    broadcast(true)
  }
}

function hostIntent(rawPeerId, msg) {
  if (!session || session.role !== 'host' || !msg || typeof msg !== 'object') return
  const peerId = String(rawPeerId || '')
  if (!peerId) return
  const s = session.state
  const net = session.net

  if (msg.type === 'join') {
    const name = clampName(msg.name, 'Guest')
    let player = s.players[peerId]
    const wasConnected = !!player?.connected
    if (!player) {
      if (Object.keys(s.players).length >= MAX_PLAYERS) {
        net.sendEvent({ kind: 'room_full', max: MAX_PLAYERS }, peerId)
        return
      }
      s.players[peerId] = { name, connected: true, lastSeen: Date.now() }
      if (!s.order.includes(peerId)) s.order.push(peerId)
      if (s.phase !== 'lobby' && s.phase !== 'game_end' && s.rotation && !s.rotation.includes(peerId)) {
        s.rotation.push(peerId)
      }
      s.knownNames[peerId] = name
    } else {
      player.name = name
      player.connected = true
      player.lastSeen = Date.now()
      s.knownNames[peerId] = name
    }
    if (!wasConnected) s.version += 1
    net.sendSnap(snapshotFor(peerId), peerId)
    lastRenderKey = ''
    broadcast(true)
    if (!wasConnected) hostCue('playerJoin')
    if (s.phase === 'clue' && allWritersLocked(s)) closeClue()
    return
  }

  const player = s.players[peerId]
  if (!player) return

  if (msg.type === 'ping') {
    player.lastSeen = Date.now()
    if (!player.connected) {
      player.connected = true
      s.version += 1
      broadcast(true)
      hostCue('playerJoin')
      if (s.phase === 'clue' && allWritersLocked(s)) closeClue()
    }
    return
  }

  if (msg.type === 'leave') {
    s.knownNames[peerId] = player.name || s.knownNames[peerId] || 'Player'
    delete s.players[peerId]
    s.order = s.order.filter(x => x !== peerId)
    const wasActive = s.activeId === peerId
    if (wasActive && ['intro', 'clue', 'compare', 'guess'].includes(s.phase)) {
      finishTurn('skip')
      return
    }
    if (s.phase === 'reveal') {
      const outcome = decideVote(s)
      if (outcome) { finishTurn(outcome); return }
    }
    s.version += 1
    broadcast(true)
    if (s.phase === 'clue' && allWritersLocked(s)) closeClue()
    return
  }

  player.lastSeen = Date.now()

  if (msg.type === 'clue') {
    const res = hostSubmitClues(peerId, msg.clues)
    if (!res.ok) net.sendEvent({ kind: 'notice', message: res.error }, peerId)
  } else if (msg.type === 'toggle-cancel') {
    if (s.phase !== 'compare' || peerId === s.activeId) return
    const clue = s.clues.find(c => c.id === msg.clueId)
    if (!clue) return
    const i = s.clues.indexOf(clue)
    s.clues[i] = toggleClueCancelled(clue)
    s.version += 1
    broadcast(true)
    hostCue(s.clues[i].cancelled ? 'clueCancel' : 'clueRestore')
  } else if (msg.type === 'toggle-like') {
    hostToggleClueLike(peerId, msg.clueId)
  } else if (msg.type === 'compare-done') {
    if (s.phase !== 'compare' || peerId === s.activeId) return
    closeCompare()
  } else if (msg.type === 'guess') {
    const res = hostSubmitGuess(peerId, msg.text)
    if (!res.ok) net.sendEvent({ kind: 'notice', message: res.error }, peerId)
  } else if (msg.type === 'skip') {
    if (s.phase !== 'guess' || peerId !== s.activeId) return
    hostCue('guessSubmit')
    finishTurn('skip')
  } else if (msg.type === 'vote') {
    const res = hostRecordVote(peerId, !!msg.correct)
    if (!res.ok && res.error) net.sendEvent({ kind: 'notice', message: res.error }, peerId)
  } else if (msg.type === 'react') {
    if (s.phase === 'lobby') return
    if (!REACTIONS.some(r => r.emoji === msg.emoji)) return
    const now = Date.now()
    if (!session.lastReactionBy) session.lastReactionBy = {}
    if (now - (session.lastReactionBy[peerId] || 0) < MIN_REACTION_GAP) return
    session.lastReactionBy[peerId] = now
    const name = player.name || s.knownNames[peerId] || 'Player'
    showReaction(msg.emoji, name)
    net.sendEvent({ kind: 'reaction', emoji: msg.emoji, name })
  }
}

/* ------------------------------------------------------------------ */
/* player networking                                                   */
/* ------------------------------------------------------------------ */

function joinRoomAsPlayer(prefill = {}) {
  const nameEl = document.getElementById('name')
  const codeEl = document.getElementById('code')
  const name = clampName(prefill.name || nameEl?.value || loadName(), 'Guest')
  const code = String(prefill.code || codeEl?.value || '').trim().toUpperCase()
  if (code.length < 4) { toast('Enter the room code'); return }
  if (!prefill.ephemeral) saveName(name)
  const rec = prefill.ephemeral ? null : loadPlayerRecord(code)
  const myPlayerId = prefill.id || rec?.id || genId()
  const params = new URLSearchParams(location.search)
  const broker = prefill.broker != null
    ? clampBroker(prefill.broker)
    : (params.get('b') != null ? clampBroker(params.get('b')) : 0)
  const fixedBroker = prefill.fixedBroker != null
    ? !!prefill.fixedBroker
    : params.get('b') != null
  const net = openRoom({ code, id: myPlayerId, broker, fixedBroker })

  session = {
    role: 'player',
    code,
    name,
    net,
    selfId: net.myId,
    broker,
    snap: null,
    snapAt: 0,
    joined: false,
    hostGone: false,
    full: false,
    joinSlow: false,
    startedAt: Date.now(),
    lastSnapTime: 0,
    lastNudge: 0,
    netConnected: false,
    ephemeral: !!prefill.ephemeral,
    retry: null,
    ping: null,
    watch: null
  }
  if (!prefill.ephemeral) savePlayerRecord(code, name, myPlayerId)
  resetRoundUi()
  lastRenderKey = ''
  closeScanner()
  history.replaceState(null, '', '?room=' + code + (broker ? '&b=' + broker : ''))

  net.onSnap(snap => applySnapshot(snap))
  net.onEvent(evt => {
    if (!session || session.role !== 'player' || !evt) return
    if (evt.kind === 'session_ended') {
      session.hostGone = true
      render()
    } else if (evt.kind === 'room_full') {
      session.full = true
      if (session.retry) { clearInterval(session.retry); session.retry = null }
      render()
    } else if (evt.kind === 'notice') {
      toast(evt.message || 'That did not work.')
      const snap = session.snap
      if (snap?.phase === 'clue' && snap.you?.isWriter) {
        ui.editingClues = !snap.you.submitted || ui.editingClues
        forceRender()
      }
    } else if (evt.kind === 'reaction') {
      showReaction(evt.emoji, evt.name)
    } else if (evt.kind === 'audio') {
      if (typeof evt.cue === 'string') audio.playSfx(evt.cue)
    }
  })
  net.onIntent(() => {})
  net.onOpen(() => {
    if (!session || session.role !== 'player') return
    session.netConnected = true
    playerSayHello()
    render()
  })
  net.onClose(() => {
    if (!session || session.role !== 'player') return
    session.netConnected = false
  })

  setTimeout(playerSayHello, 300)
  session.retry = setInterval(() => {
    if (!session || session.role !== 'player' || session.hostGone || session.full) return
    if (!session.joined) playerSayHello()
  }, 2500)
  session.ping = setInterval(() => {
    if (!session || session.role !== 'player' || session.hostGone || session.full) return
    session.net.sendIntent({ type: 'ping' }, session.snap?.hostId)
  }, 4000)
  session.watch = setInterval(checkHostAlive, 1000)
  render()
}

function playerSayHello() {
  if (!session || session.role !== 'player' || session.hostGone || session.full) return
  const msg = { type: 'join', name: session.name }
  if (session.snap?.hostId) session.net.sendIntent(msg, session.snap.hostId)
  else session.net.sendIntent(msg)
}

function applySnapshot(snap) {
  if (!session || session.role !== 'player' || session.full || !snap || typeof snap !== 'object') return
  if (session.hostGone) session.hostGone = false
  const prev = session.snap
  const changedTurn = !prev || prev.round !== snap.round || prev.phase !== snap.phase || prev.activeId !== snap.activeId
  if (changedTurn) {
    // New turn or new phase: clear drafts for the phase we are entering.
    if (snap.phase === 'intro' || snap.phase === 'clue') { ui.clues = ['', '']; ui.guessDraft = ''; ui.editingClues = false }
    if (snap.phase === 'guess') { ui.guessDraft = '' }
    if (snap.phase === 'lobby' || snap.phase === 'game_end') {
      ui.clues = ['', '']; ui.guessDraft = ''; ui.editingClues = false
    }
  }
  const wasJoined = !!prev && Array.isArray(prev.players) && prev.players.some(p => p.id === session.selfId)
  session.snap = snap
  session.snapAt = performance.now()
  session.lastSnapTime = Date.now()
  session.joinSlow = false
  session.joined = Array.isArray(snap.players) && snap.players.some(p => p.id === session.selfId)
  if (wasJoined && !session.joined) playerSayHello()
  render()
}

function checkHostAlive() {
  if (!session || session.role !== 'player' || session.hostGone || session.full) return
  if (!session.joined) {
    if (!session.joinSlow && Date.now() - session.startedAt > 12000) {
      session.joinSlow = true
      render()
    }
    return
  }
  if (document.hidden || !session.lastSnapTime) return
  const stale = Date.now() - session.lastSnapTime
  if (stale < 8000) return
  if (Date.now() - (session.lastNudge || 0) > 2500) {
    session.lastNudge = Date.now()
    playerSayHello()
  }
  if (stale > 30000) {
    session.hostGone = true
    render()
  }
}

function resumePlayer() {
  if (!session || session.role !== 'player' || session.hostGone || session.full) return
  session.lastSnapTime = Date.now()
  session.lastNudge = Date.now()
  playerSayHello()
}

/* ------------------------------------------------------------------ */
/* player actions                                                      */
/* ------------------------------------------------------------------ */

function submitCluesFromForm() {
  const snap = session?.snap
  const you = snap?.you
  if (!snap || snap.phase !== 'clue' || !you?.isWriter) return
  const mystery = snap.words?.[snap.number - 1] || ''
  const slots = you.slots || 1
  const clues = []
  for (let i = 0; i < slots; i++) {
    const val = ui.clues[i] || ''
    const check = validateClueInput(val, mystery)
    if (!check.ok) {
      toast((slots > 1 ? `Clue ${i + 1}: ` : '') + check.error)
      const input = document.getElementById('clue-input-' + i)
      if (input) input.focus()
      return
    }
    clues.push(check.text)
    ui.clues[i] = check.text
  }
  ui.editingClues = false
  if (session.role === 'host') {
    const res = hostSubmitClues(session.selfId, clues)
    if (!res.ok) {
      toast(res.error)
      ui.editingClues = true
      forceRender()
    }
    return
  }
  session.net.sendIntent({ type: 'clue', clues }, snap.hostId)
}

function editClues() {
  const you = currentYou()
  if (!you) return
  audio.playSfx('clueEdit')
  ui.clues = ['', '']
  for (const c of (you.myClues || [])) ui.clues[c.slot] = c.text
  ui.editingClues = true
  forceRender()
  requestAnimationFrame(() => {
    const input = document.getElementById('clue-input-0')
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length) }
  })
}

function cancelEditClues() {
  ui.editingClues = false
  ui.clues = ['', '']
  forceRender()
}

function submitGuessFromForm() {
  const snap = session?.snap
  if (!snap || snap.phase !== 'guess' || !snap.you?.isActive) return
  const check = validateGuess(ui.guessDraft)
  if (!check.ok) {
    toast(check.error)
    document.getElementById('guess-input')?.focus()
    return
  }
  if (session.role === 'host') {
    const res = hostSubmitGuess(session.selfId, check.text)
    if (!res.ok) toast(res.error)
    return
  }
  session.net.sendIntent({ type: 'guess', text: check.text }, snap.hostId)
}

function sendVote(correct) {
  const snap = session?.snap
  if (!snap || snap.phase !== 'reveal' || !snap.vote?.canVote) return
  session.net.sendIntent({ type: 'vote', correct: !!correct }, snap.hostId)
}

function leaveRoom() {
  if (!session) { renderHome(); return }
  const old = session
  try {
    if (old.net) {
      if (old.role === 'host') old.net.sendEvent({ kind: 'session_ended', reason: 'host_left' })
      else old.net.sendIntent({ type: 'leave' }, old.snap?.hostId)
      const net = old.net
      setTimeout(() => { try { net.close() } catch (e) {} }, 250)
    }
  } catch (e) {}
  if (hostTimer) { clearInterval(hostTimer); hostTimer = null }
  if (old.role === 'host') {
    audio.stopMusic(0.2)
    if (audioCardCueTimer) { clearTimeout(audioCardCueTimer); audioCardCueTimer = null }
    audioPhase = null
    audioRound = null
    audioTimer.key = null
    audioTimer.lastSec = null
  }
  if (old.retry) clearInterval(old.retry)
  if (old.watch) clearInterval(old.watch)
  if (old.ping) clearInterval(old.ping)
  try { if (old.role === 'player' && !old.ephemeral) localStorage.removeItem(playerKey(old.code)) } catch (e) {}
  session = null
  resetRoundUi()
  lastRenderKey = ''
  closeScanner()
  removeQrOverlay()
  history.replaceState(null, '', location.pathname)
  renderHome()
}

/* ------------------------------------------------------------------ */
/* shared render helpers                                               */
/* ------------------------------------------------------------------ */

function soundToggleHtml(extraClass = '') {
  const off = audio.isMuted()
  return `<button class="btn ghost tiny sound-toggle ${extraClass}" type="button" data-action="toggle-sound" aria-pressed="${off ? 'false' : 'true'}" aria-label="${off ? 'Turn sound on' : 'Turn sound off'}" title="${off ? 'Sound is off' : 'Sound is on'}">${off ? '🔇' : '🔊'}<span>${off ? 'Sound off' : 'Sound on'}</span></button>`
}

function brandMini() {
  return `<div class="brand-mini"><span class="brand-cards" aria-hidden="true"><i></i><i></i></span><span>Two Tips</span></div>`
}

function topbar(snap) {
  const isHost = session.role === 'host'
  const inGame = !['lobby', 'game_end'].includes(snap.phase)
  return `
    <header class="topbar">
      ${brandMini()}
      <div class="top-chips">
        ${inGame ? `<span class="chip">Round ${snap.round}</span>` : ''}
        ${inGame || snap.phase === 'game_end'
          ? `<span class="chip soft">Deck ${snap.cardsLeft}</span><span class="chip score-chip">Score ${snap.score}</span>`
          : `<button class="chip code-chip chip-btn" data-action="show-qr" aria-label="Show room QR code" title="Show room QR code">Room ${esc(snap.code)}<span class="chip-qr" aria-hidden="true"><svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor"><rect x="1" y="1" width="4" height="4"/><rect x="2.2" y="2.2" width="1.6" height="1.6" fill="var(--teal)"/><rect x="7" y="1" width="4" height="4"/><rect x="8.2" y="2.2" width="1.6" height="1.6" fill="var(--teal)"/><rect x="1" y="7" width="4" height="4"/><rect x="2.2" y="8.2" width="1.6" height="1.6" fill="var(--teal)"/><rect x="6.3" y="6.3" width="1.5" height="1.5"/><rect x="8.6" y="6.3" width="2.4" height="1.5"/><rect x="6.3" y="8.6" width="1.5" height="2.4"/><rect x="8.8" y="8.8" width="2.2" height="2.2"/></svg></span></button>`}
      </div>
      ${soundToggleHtml()}
      <button class="btn ghost tiny" data-action="leave">Leave</button>
    </header>`
}

function playerListHtml(players, activeId = null) {
  if (!players.length) return '<p class="empty-note">No players yet.</p>'
  return `<ul class="player-list">${players.map(p => `
    <li class="player-row ${p.connected ? '' : 'is-offline'} ${p.id === activeId ? 'is-active-player' : ''}">
      <span class="avatar">${esc(initials(p.name))}</span>
      <span class="player-name">${esc(p.name)}${p.id === activeId ? ' <em>guesser</em>' : ''}${p.isHost ? ' <em>host</em>' : ''}</span>
      ${p.connected ? '' : '<span class="offline-pill">offline</span>'}
      ${p.id === activeId ? '<span class="active-dot" aria-hidden="true"></span>' : ''}
    </li>`).join('')}</ul>`
}

function clueTokensHtml(clues, { action = null, host = false } = {}) {
  if (!clues.length) return '<p class="empty-note">No clues here yet.</p>'
  return clues.map(c => {
    const tag = action ? 'button' : 'div'
    const actionAttr = action ? `data-action="${action}" data-value="${esc(c.id)}"` : ''
    const pressed = action ? `aria-pressed="${!c.cancelled}"` : ''
    const who = c.mine ? 'You' : (c.author || 'Player')
    const likes = c.likes || 0
    const liked = likes > 0
    const likeAction = host ? 'host-like-clue' : 'like-clue'
    const token = `<${tag} class="clue-token ${c.cancelled ? 'is-cancelled' : ''} ${liked ? 'is-liked' : ''}" ${actionAttr} ${pressed}>
      <span class="clue-mark" aria-hidden="true">${c.cancelled ? '✕' : '✓'}</span>
      <span class="clue-word${c.text.length > 18 ? ' is-long' : ''}">${esc(c.text)}</span>
      <span class="clue-meta">${esc(who)}${c.cancelled && c.reason ? ` · ${esc(c.reason)}` : ''}</span>
    </${tag}>`
    return `<div class="clue-item">
      ${token}
      <button type="button" class="clue-like-btn ${c.likedByMe ? 'is-on' : ''}" data-action="${likeAction}" data-value="${esc(c.id)}" aria-pressed="${!!c.likedByMe}" aria-label="${c.likedByMe ? 'Unlike' : 'Like'} ${esc(c.text)}" ${c.cancelled ? 'disabled' : ''}>
        <span class="clue-like-heart" aria-hidden="true">${c.likedByMe ? '♥' : '♡'}</span>
        <span class="clue-like-count">${likes > 0 ? likes : '&nbsp;'}</span>
      </button>
    </div>`
  }).join('')
}

function cardBackHtml(label = '') {
  return `<div class="card-back" aria-hidden="true">
    <div class="card-back-inner"><span>JUST</span><span>ONE</span></div>
    ${label ? `<div class="card-back-label">${esc(label)}</div>` : ''}
  </div>`
}

function scoreScaleHtml(score) {
  const rows = [
    { label: '13', title: 'Perfect score!', match: n => n === 13 },
    { label: '12', title: 'Incredible!', match: n => n === 12 },
    { label: '11', title: 'Awesome!', match: n => n === 11 },
    { label: '9–10', title: 'Wow, not bad at all!', match: n => n >= 9 && n <= 10 },
    { label: '7–8', title: "You're in the average.", match: n => n >= 7 && n <= 8 },
    { label: '4–6', title: "That's a good start.", match: n => n >= 4 && n <= 6 },
    { label: '0–3', title: 'Try again, and again, and again.', match: n => n <= 3 }
  ]
  return `<div class="score-scale">${rows.map(r => `
    <div class="scale-row ${r.match(score) ? 'is-current' : ''}">
      <span class="scale-num">${r.label}</span>
      <span class="scale-title">${esc(r.title)}</span>
      <span class="scale-check">${r.match(score) ? '← you' : ''}</span>
    </div>`).join('')}</div>`
}

function outcomeLabel(outcome) {
  if (outcome === 'success') return 'Got it ✓'
  if (outcome === 'wrong') return 'Wrong guess'
  if (outcome === 'skip') return 'Skipped'
  if (outcome === 'all_cancel') return 'All clues cancelled'
  return outcome
}

function verdictToggleHtml(current) {
  return `<div class="verdict-toggle">
    <button type="button" class="btn small ${current === 'success' ? 'success' : 'ghost'}" data-action="host-change-verdict" data-value="success" ${current === 'success' ? 'disabled' : ''}>Correct ✓</button>
    <button type="button" class="btn small ${current === 'wrong' ? 'danger' : 'ghost'}" data-action="host-change-verdict" data-value="wrong" ${current === 'wrong' ? 'disabled' : ''}>Wrong ✗</button>
  </div>`
}

function lastVerdictAdminHtml(history) {
  const last = history[history.length - 1]
  if (!last || !['success', 'wrong'].includes(last.outcome)) return ''
  return `<div class="admin-verdict gameover-verdict">
    <span class="eyebrow">Admin · Last turn verdict</span>
    <p class="tiny">Round ${last.turn} · ${esc(last.activeName)}${last.guess ? ` guessed “${esc(last.guess)}”` : ''} · the word was “${esc(last.word)}”</p>
    ${verdictToggleHtml(last.outcome)}
  </div>`
}

function voteTallyHtml(vote, { host = false } = {}) {
  if (!vote) return ''
  const total = vote.eligible || 0
  const cast = vote.cast || 0
  let line
  if (vote.tied) {
    line = `Tied ${vote.correct}–${vote.wrong}. ${host ? 'Use admin override to decide.' : 'Waiting for the host to decide.'}`
  } else if (!cast) {
    line = total ? `0 of ${total} vote${total === 1 ? '' : 's'} in` : 'Waiting for voters'
  } else {
    line = `${cast} of ${total} vote${total === 1 ? '' : 's'} in · ${vote.correct} correct · ${vote.wrong} wrong`
  }
  const chips = host && vote.voters?.length
    ? `<div class="vote-voters">${vote.voters.map(v => `<span class="vote-chip ${v.vote === true ? 'is-yes' : v.vote === false ? 'is-no' : ''}">${esc(v.name)} ${v.vote === true ? '✓' : v.vote === false ? '✗' : (v.connected ? '…' : 'offline')}</span>`).join('')}</div>`
    : ''
  return `<div class="vote-tally" aria-live="polite"><div class="vote-summary">${esc(line)}</div>${chips}</div>`
}

function resultCardHtml(result, { host = false } = {}) {
  const meta = {
    success: { icon: '✓', cls: 'good', title: 'Got it!' },
    wrong: { icon: '✕', cls: 'bad', title: 'Not quite.' },
    skip: { icon: '→', cls: 'neutral', title: 'Turn skipped' },
    all_cancel: { icon: '✕', cls: 'neutral', title: 'Every clue was cancelled' }
  }[result.outcome] || { icon: '•', cls: 'neutral', title: 'Turn over' }

  let sub = ''
  let penalty = ''
  if (result.outcome === 'success') {
    sub = `${result.activeName} guessed “${result.word}”. One card for the team.`
  } else if (result.outcome === 'wrong') {
    sub = `${result.activeName} guessed “${result.guess}”. The word was “${result.word}”.`
    if (result.removedSolved) penalty = `Final turn: “${result.removedSolved}” was removed from your score.`
    else if (result.extraDiscard) penalty = 'The next card in the deck was also returned to the box.'
    else penalty = 'The card went back in the box.'
  } else if (result.outcome === 'skip') {
    sub = `The word was “${result.word}”. The card went back in the box.`
  } else if (result.outcome === 'all_cancel') {
    sub = `The word was “${result.word}”. Every clue cancelled, so the card went back in the box without a guess.`
  }

  return `
    <section class="result-card ${meta.cls}">
      <div class="result-icon" aria-hidden="true">${meta.icon}</div>
      <div class="eyebrow">Round ${result.round} · ${esc(result.activeName)}</div>
      <h1>${meta.title}</h1>
      <p class="lead">${esc(sub)}</p>
      ${result.outcome === 'success' ? '<div class="result-chip good">+1 card</div>' : ''}
      ${penalty ? `<div class="penalty-note">${esc(penalty)}</div>` : ''}
      <div class="result-stats">
        <div class="stat-box"><span class="stat-num">${result.score}</span><span class="stat-label">team score</span></div>
        <div class="stat-box"><span class="stat-num">${result.cardsLeft}</span><span class="stat-label">cards left</span></div>
      </div>
      ${host && (result.outcome === 'success' || result.outcome === 'wrong')
        ? `<div class="admin-verdict"><span class="tiny">Admin: change the verdict if needed.</span>${verdictToggleHtml(result.outcome)}</div>`
        : ''}
      ${host
        ? `<button class="btn primary big" data-action="next-turn">${result.cardsLeft > 0 ? 'Next turn →' : 'See final score →'}</button>
           <p class="tiny">Next turn starts by itself in a few seconds.</p>`
        : '<p class="waiting-note"><span class="pulse-dot"></span>Next turn starts in a moment…</p>'}
    </section>`
}

/* ------------------------------------------------------------------ */
/* host screens                                                        */
/* ------------------------------------------------------------------ */

function renderHostConnecting(snap) {
  // Lobby always renders; the QR box shows a connecting note until the relay is up.
  return renderHostLobby(snap)
}

function renderHostLobby(snap) {
  const canStart = snap.canStart && session.connected
  const needMore = Math.max(0, MIN_PLAYERS - snap.connectedCount)
  const me = snap.players.find(p => p.id === session.selfId)
  const hostNameValue = ui.hostNameDraft != null ? ui.hostNameDraft : (me?.name || 'Host')
  const startLabel = !session.connected
    ? 'Connecting to the relay…'
    : needMore > 0
      ? `Need ${needMore} more player${needMore === 1 ? '' : 's'}`
      : 'Start game'
  return `
    <div class="screen host-screen">
      ${topbar(snap)}
      <main class="host-lobby">
        <section class="panel join-card">
          <div class="eyebrow">Scan to join · Room ${esc(snap.code)}</div>
          <button class="qr-hit" data-action="show-qr" aria-label="Show room QR code full screen">
            <div id="qr" class="qr-box"><div class="qr-wait">Connecting...</div></div>
          </button>
          <div class="join-code-big">${esc(snap.code)}</div>
          <p class="hint">Scan the code or open the link on your phone, type your name, and you're in. Your phone becomes your easel.</p>
          <button class="btn ghost small" data-action="show-qr">Make the QR bigger</button>
        </section>
        <div class="lobby-side">
          <section class="panel players-panel">
            <div class="panel-head">
              <h2>Players <span class="count-badge">${snap.connectedCount}</span></h2>
              <span class="mini-note">3 to ${snap.maxPlayers} players</span>
            </div>
            ${playerListHtml(snap.players)}
            ${needMore > 0 ? `<p class="empty-note">At least ${MIN_PLAYERS} players are needed and you count as one.${needMore === 1 ? ' One more phone and you can start.' : ` Invite ${needMore} more players.`}</p>` : ''}
          </section>
          <section class="panel start-panel">
            <div class="field host-name-field">
              <label for="host-name">Your name at the table</label>
              <input id="host-name" type="text" maxlength="${MAX_NAME_LENGTH}" autocomplete="nickname" autocapitalize="words" placeholder="Host" value="${esc(hostNameValue)}">
            </div>
            <button class="btn primary big" data-action="start-game" ${canStart ? '' : 'disabled'}>${startLabel}</button>
            <p class="hint">${needMore > 0
              ? 'The host plays too, with admin controls on this screen. Phones join as the other players; 3 to 10 players total.'
              : 'You play on this screen with admin controls. 13 cards, one guess per turn, cooperative score. Every clue writer gives two clues every turn.'}</p>
          </section>
          <section class="panel how-panel">
            <div class="eyebrow">How a turn works</div>
            <ol class="how-list">
              <li><b>The guesser gets a random word</b><span>Drawn from the card. They never see the other words.</span></li>
              <li><b>Everyone else writes two words</b><span>Two secret one-word clues on their own screen, about the mystery word.</span></li>
              <li><b>Repeats cancel out</b><span>Identical clues and clues too close to the word are cancelled.</span></li>
              <li><b>One guess</b><span>Right: keep the card. Wrong: lose the card and the next one too.</span></li>
            </ol>
          </section>
        </div>
      </main>
    </div>`
}

function hostPhaseHead(kicker, title, sub = '') {
  return `
    <div class="phase-head host-phase-head">
      <div>
        <div class="eyebrow">${kicker}</div>
        <h1>${title}</h1>
        ${sub ? `<p class="lead">${sub}</p>` : ''}
      </div>
      ${timerHtml('timer big-timer')}
    </div>`
}

function writerChipsHtml(snap) {
  return `<div class="writer-chips">${(snap.writers || []).map(p => `
    <span class="writer-chip ${p.locked ? 'done' : ''}"><span class="avatar small">${esc(initials(p.name))}</span>${esc(p.name)}${p.id === session.selfId ? ' <em class="you-tag">you</em>' : ''}<b>${p.locked ? '✓ locked' : 'writing…'}</b></span>`).join('')}</div>`
}

function renderHostGame(snap) {
  const activeName = snap.activeName || 'Player'
  const you = snap.you || null
  const host = true
  const hostActive = !!you?.isActive
  const hostWriter = !!you?.isWriter
  const hostName = snap.players.find(p => p.id === session.selfId)?.name || 'You'
  let body = ''

  if (snap.phase === 'intro') {
    const readyText = hostActive
      ? 'Eyes off the other phones. Everyone else is about to write two clues for a random mystery word.'
      : `Get ready to write two clues for a random mystery word. ${esc(activeName)} will be guessing.`
    body = `
      <section class="host-phase-card round-intro-card ${hostActive ? 'is-guesser' : ''}">
        <div class="eyebrow">Round ${snap.round} of ${snap.totalCards}</div>
        <div class="round-intro-num" aria-label="Round ${snap.round} of ${snap.totalCards}"><span class="round-now">${snap.round}</span><span class="round-of">/ ${snap.totalCards}</span></div>
        ${hostActive
          ? `<h1>You're the guesser!</h1>`
          : `<h1><span class="name-pill">${esc(activeName)}</span> is the guesser</h1>`}
        <p class="lead">${readyText}</p>
        ${timerHtml('round-intro-timer')}
        <button class="btn primary big" data-action="start-clues">Start clue time →</button>
        <p class="tiny">Clue time starts automatically in a moment.</p>
        ${!snap.activeConnected ? '<button class="btn ghost small" data-action="host-skip-turn">Skip turn (guesser offline)</button>' : ''}
        ${hostActive ? reactionBarHtml('Send a reaction while you wait') : ''}
      </section>`
  } else if (snap.phase === 'clue') {
    if (hostActive) {
      body = `
        ${hostPhaseHead(`Round ${snap.round} · Writing clues`, `Eyes off the other phones, ${esc(hostName)}!`, 'You have a random mystery word. Everyone else is writing two one-word clues on their screens.')}
        <section class="panel progress-panel host-wait-panel">
          <div class="progress-head">
            <h2>${snap.lockedCount} of ${snap.writersTotal} clue writers locked in</h2>
            <span class="mini-note">Two clues each</span>
          </div>
          ${writerChipsHtml(snap)}
          <p class="hint">No card words are shown on this screen while you're the guesser.</p>
        </section>
        ${reactionBarHtml('Send a reaction while you wait')}`
    } else if (hostWriter) {
      body = `
        <div class="host-clue-layout">
          <section class="turn-card clue-card host-clue-card">
            <div class="phase-head">
              <div>
                <div class="eyebrow">Round ${snap.round} · Clue time</div>
                <h1>Help ${esc(activeName)} guess</h1>
              </div>
              ${timerHtml()}
            </div>
            ${clueWriterInnerHtml(snap, you)}
          </section>
          <aside class="host-side">
            <section class="panel progress-panel">
              <div class="progress-head">
                <h2>${snap.lockedCount} of ${snap.writersTotal} locked in</h2>
                <span class="mini-note">Two clues each</span>
              </div>
              ${writerChipsHtml(snap)}
              <p class="hint">${esc(activeName)} is guessing on their phone and can't see this screen. Clues stay secret until the compare step.</p>
              ${!snap.activeConnected ? '<button class="btn ghost small" data-action="host-skip-turn">Skip turn (guesser offline)</button>' : ''}
            </section>
          </aside>
        </div>`
    } else {
      body = `
        ${hostPhaseHead(`Round ${snap.round} · Writing clues`, `<span class="name-pill">${esc(activeName)}</span> is guessing`, 'Everyone else is secretly writing two one-word clues about a random mystery word. Identical clues will cancel each other out.')}
        <section class="panel progress-panel">
          <div class="progress-head">
            <h2>${snap.lockedCount} of ${snap.writersTotal} locked in</h2>
            <span class="mini-note">Two clues each</span>
          </div>
          ${writerChipsHtml(snap)}
          ${!snap.activeConnected ? '<button class="btn ghost small" data-action="host-skip-turn">Skip turn (guesser offline)</button>' : ''}
        </section>`
    }
  } else if (snap.phase === 'compare') {
    if (hostActive) {
      body = `
        ${hostPhaseHead(`Round ${snap.round} · Compare clues`, `Eyes closed, ${esc(hostName)}!`, `The others are checking for matching or invalid clues. Open your eyes when guessing starts.`)}
        <section class="panel host-wait-panel eyes-panel">
          <div class="big-emoji" aria-hidden="true">🙈</div>
          <p class="waiting-note"><span class="pulse-dot"></span>${snap.clues.length ? `${snap.clues.length} clue${snap.clues.length === 1 ? '' : 's'} being checked…` : 'Checking the clues…'}</p>
        </section>`
    } else {
      const live = snap.clues.filter(c => !c.cancelled).length
      body = `
        ${hostPhaseHead(`Round ${snap.round} · Compare clues`, 'Check the clues', `${esc(activeName)} has eyes closed. Tap a clue to cancel or restore it. Tap ♥ to highlight a clue you like.`)}
        <section class="panel compare-panel">
          <div class="clue-grid host-clue-grid">${clueTokensHtml(snap.clues, { action: 'host-toggle-clue', host })}</div>
          <div class="compare-foot">
            <span class="stat">${live} clue${live === 1 ? '' : 's'} left in play</span>
            <button class="btn primary big" data-action="host-compare-done">Start guessing →</button>
          </div>
          <p class="tiny">The compare step also moves on by itself when the timer runs out.</p>
        </section>`
    }
  } else if (snap.phase === 'guess') {
    if (hostActive) {
      body = `
        <section class="turn-card guess-card host-guess-card">
          <div class="phase-head">
            <div>
              <div class="eyebrow">One guess only</div>
              <h1>What's the word?</h1>
            </div>
            ${timerHtml()}
          </div>
          <div class="clue-grid host-clue-grid">${clueTokensHtml(snap.clues)}</div>
          <form class="guess-form" data-form="guess-form" autocomplete="off">
            <div class="field">
              <label for="guess-input">Your one guess</label>
              <input id="guess-input" type="text" maxlength="${MAX_GUESS_LENGTH}" autocapitalize="words" autocomplete="off" spellcheck="false" placeholder="Say the word…" value="${esc(ui.guessDraft)}">
            </div>
            <button class="btn primary big" type="submit">Lock in my guess</button>
          </form>
          <button class="btn ghost" data-action="skip-turn">Skip this turn instead</button>
          <p class="tiny">${snap.isFinalTurn
            ? 'Final turn: a wrong guess removes one card you already got. Skipping keeps your score but loses this card.'
            : 'One guess only. A wrong guess sends this card and the next card in the deck back to the box. Skipping just loses this card.'}</p>
        </section>`
    } else {
      body = `
        ${hostPhaseHead(`Round ${snap.round} · One guess only`, `<span class="name-pill">${esc(activeName)}</span> is guessing…`, `${snap.clues.length} clue${snap.clues.length === 1 ? '' : 's'} left. ${esc(activeName)} gets one guess.`)}
        <section class="clue-grid host-clue-grid">${clueTokensHtml(snap.clues, { host: true })}</section>
        <p class="waiting-note"><span class="pulse-dot"></span>Waiting for ${esc(activeName)} to say the word…</p>
        <p class="tiny">Tap ♥ to highlight a clue you like. Everyone sees the highlights live.</p>
        ${snap.isFinalTurn ? '<p class="tiny final-turn-note">Final turn: a wrong guess removes a card you already got.</p>' : ''}
        ${!snap.activeConnected ? '<button class="btn ghost small" data-action="host-skip-turn">Skip turn (guesser offline)</button>' : ''}
        ${reactionBarHtml('Send a reaction while you wait')}`
    }
  } else if (snap.phase === 'reveal') {
    const guess = snap.guessText || ''
    const vote = snap.vote || { eligible: 0, cast: 0, correct: 0, wrong: 0, canVote: false, myVote: null, voters: [] }
    body = `
      <section class="host-phase-card reveal-stage">
        <div class="eyebrow">Round ${snap.round} · The word was</div>
        <div class="answer-word">${esc(snap.word)}</div>
        <div class="guess-line">${hostActive ? 'You' : esc(activeName)} guessed <b>“${esc(guess)}”</b></div>
        ${hostActive
          ? `<p class="lead">Your guess is in. The other players are voting on it — majority wins.</p>
             <p class="waiting-note"><span class="pulse-dot"></span>Waiting for the table to vote…</p>`
          : `<p class="lead">Was ${esc(activeName)}'s guess right? Vote below — majority wins.</p>
             ${vote.canVote ? `<div class="verdict-row">
               <button class="btn success big" data-action="host-vote" data-value="1" aria-pressed="${vote.myVote === true}">Correct ✓</button>
               <button class="btn danger big" data-action="host-vote" data-value="0" aria-pressed="${vote.myVote === false}">Wrong ✗</button>
             </div>` : ''}`}
        ${voteTallyHtml(vote, { host: true })}
        <div class="admin-override">
          <div class="eyebrow">Admin override</div>
          <p class="tiny">Skip the vote and decide now.</p>
          <div class="verdict-row override-row">
            <button class="btn success small" data-action="host-verdict" data-value="1">Override: Correct</button>
            <button class="btn danger small" data-action="host-verdict" data-value="0">Override: Wrong</button>
          </div>
        </div>
        <p class="tiny">${snap.isFinalTurn
          ? 'Final turn: if this guess is wrong, one card you already got is removed.'
          : 'If this guess is wrong, the top card of the deck is also returned to the box.'}</p>
      </section>`
  } else if (snap.phase === 'turn_end') {
    body = `<div class="result-stage host-result">${resultCardHtml(snap.result, { host })}${solvedStripHtml(snap)}</div>`
  } else if (snap.phase === 'game_end') {
    body = renderGameOverHtml(snap, { host })
  }

  return `
    <div class="screen host-screen game-host">
      ${topbar(snap)}
      <main class="host-main">${body}</main>
    </div>`
}

function solvedStripHtml(snap) {
  if (!snap.solvedWords?.length) return '<p class="tiny solved-strip">No cards found yet. The team score is still 0.</p>'
  return `<div class="solved-strip"><span class="tiny">Found so far:</span>${snap.solvedWords.map(s => `<span class="solved-chip">${esc(s.word)}</span>`).join('')}</div>`
}

function gameTallyHtml(snap, info, history) {
  const turns = history.length
  const extraLost = history.filter(h => h.extraDiscard).length
  const lostOnTurns = Math.max(0, turns - info.score)
  const parts = [
    `<b>${info.score}</b> kept`,
    `<b>${lostOnTurns}</b> missed on a turn`
  ]
  if (extraLost) parts.push(`<b>${extraLost}</b> returned unplayed after wrong guess${extraLost === 1 ? '' : 'es'}`)
  const note = extraLost
    ? `<p class="tiny deck-tally-note">A wrong guess also returns the next card to the box, so this game used ${turns} turn${turns === 1 ? '' : 's'} instead of ${snap.totalCards}.</p>`
    : ''
  return `<div class="deck-tally">${snap.totalCards} cards: ${parts.join(' · ')}</div>${note}`
}

function renderGameOverHtml(snap, { host = false } = {}) {
  const info = snap.scoreInfo || scoreFor(snap.score)
  const history = snap.history || []
  return `
    <section class="gameover-card">
      <div class="eyebrow">${host ? 'Game over · Cooperative score' : 'Final score'}</div>
      <div class="final-score"><span class="final-score-num">${info.score}</span><span class="final-score-den">/ ${snap.totalCards}</span></div>
      <h1>${esc(info.title)}</h1>
      <p class="lead">${esc(info.message)}</p>
      ${gameTallyHtml(snap, info, history)}
      ${host ? lastVerdictAdminHtml(history) : ''}
      <div class="gameover-grid">
        <div class="panel score-scale-panel">
          <div class="eyebrow">Score table</div>
          ${scoreScaleHtml(info.score)}
        </div>
        <div class="panel recap-panel">
          <div class="eyebrow">Your game, turn by turn</div>
          ${history.length ? `<ul class="history-list">${history.map(h => `
            <li class="history-row outcome-${esc(h.outcome)}">
              <span class="history-mark" aria-hidden="true">${h.outcome === 'success' ? '✓' : h.outcome === 'skip' ? '→' : '✕'}</span>
              <span class="history-word">${esc(h.word)}</span>
              <span class="history-meta">${esc(outcomeLabel(h.outcome))}${h.guess ? ` · “${esc(h.guess)}”` : ''} · ${esc(h.activeName)}</span>
            </li>`).join('')}</ul>` : '<p class="empty-note">No turns were played.</p>'}
        </div>
      </div>
      ${host
        ? '<button class="btn primary big" data-action="play-again">Play again with the same room</button>'
        : '<p class="waiting-note"><span class="pulse-dot"></span>Waiting for the host to start a new game…</p>'}
    </section>`
}

/* ------------------------------------------------------------------ */
/* player screens                                                      */
/* ------------------------------------------------------------------ */

function renderConnecting() {
  const key = `connecting|${session.netConnected ? 'on' : 'off'}|${session.joinSlow ? 'slow' : 'fast'}`
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        <div class="spinner" aria-hidden="true"></div>
        <div class="eyebrow">Room ${esc(session.code)}</div>
        <h2>${session.netConnected ? 'Finding the host...' : 'Connecting to the relay...'}</h2>
        <p>${session.joinSlow
          ? 'Still looking for this room. Check the code, or ask the host to show the QR again.'
          : 'Your phone is joining the room. This usually takes a moment.'}</p>
        <button class="btn ghost" data-action="leave">Cancel</button>
      </div>
    </div>`
}

function renderFull() {
  const key = 'full'
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        <div class="big-emoji" aria-hidden="true">🙈</div>
        <div class="eyebrow">Room ${esc(session.code)}</div>
        <h2>This room is full</h2>
        <p>This table already has ${MAX_PLAYERS} players. Ask the host to start a new room, or try again later.</p>
        <button class="btn primary" data-action="leave">Back to home</button>
      </div>
    </div>`
}

function renderHostGone() {
  const key = 'hostgone'
  if (lastRenderKey === key) return
  lastRenderKey = key
  app.innerHTML = `
    <div class="screen center-screen">
      <div class="panel message-card">
        <div class="big-emoji" aria-hidden="true">👋</div>
        <div class="eyebrow">Room ${esc(session.code)}</div>
        <h2>The table has closed</h2>
        <p>The host screen left or lost connection, so this game ended. Join a new room when the host puts a fresh QR on screen.</p>
        <button class="btn primary" data-action="leave">Back to home</button>
      </div>
    </div>`
}

function renderPlayerLobby(snap) {
  return `
    <div class="screen phone-screen">
      ${topbar(snap)}
      <main class="phone-main">
        <section class="panel phone-hero">
          <div class="avatar huge">${esc(initials(session.name))}</div>
          <div class="eyebrow">Room ${esc(snap.code)} · Lobby</div>
          <h1>You're in, ${esc(session.name)}.</h1>
          <p class="lead">Your phone is your easel. When the host starts, you'll see the card or guess the mystery word.</p>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>At the table <span class="count-badge">${snap.connectedCount}</span></h2><span class="mini-note">3 to ${snap.maxPlayers} players</span></div>
          <p class="tiny invite-hint">Tap the Room badge at the top to show the QR code so a friend can scan and join.</p>
          ${playerListHtml(snap.players)}
          ${snap.connectedCount < MIN_PLAYERS ? `<p class="empty-note">Waiting for ${MIN_PLAYERS - snap.connectedCount} more player${MIN_PLAYERS - snap.connectedCount === 1 ? '' : 's'}. The host counts as a player.</p>` : ''}
        </section>
        <section class="panel how-panel">
          <div class="eyebrow">Your job as a clue writer</div>
          <ol class="how-list compact">
            <li><b>See the secret word</b><span>Drawn at random from the card. The guesser never sees it.</span></li>
            <li><b>Write two words</b><span>Two separate one-word clues. No spaces, no forms of the mystery word, no repeats of anyone else.</span></li>
            <li><b>Watch the clues cancel</b><span>Same clue or same word family = both cancelled before the guess.</span></li>
          </ol>
        </section>
      </main>
    </div>`
}

function wordStripHtml(snap) {
  const word = snap.words?.[snap.number - 1]
  if (!word) return ''
  return `<div class="word-strip" aria-label="Your mystery word">
    <div class="word-cell chosen">
      <span class="word-text">${esc(word)}</span>
      <span class="mystery-tag">mystery word</span>
    </div>
  </div>`
}

function clueWriterInnerHtml(snap, you) {
  const locked = you.submitted && !ui.editingClues
  return `
    ${wordStripHtml(snap)}
    ${locked ? `
      <div class="locked-clues">
        <div class="check-badge">✓</div>
        <div>
          <div class="eyebrow">Locked in · waiting for the others</div>
          <div class="locked-pills">${(you.myClues || []).map(c => `<span class="clue-pill">${esc(c.text)}</span>`).join('')}</div>
        </div>
      </div>
      <div class="row-actions">
        <button class="btn ghost small" data-action="edit-clues">Edit clue${you.slots > 1 ? 's' : ''}</button>
      </div>
      <p class="hint">${snap.lockedCount} of ${snap.writersTotal} players locked in. You can still edit until everyone is done.</p>
      ${reactionBarHtml('Send a reaction while you wait')}` : `
      ${clueFormHtml(snap, you)}
      <p class="hint">${snap.lockedCount} of ${snap.writersTotal} players locked in. Every clue writer gives two clues.</p>`}
`}

function clueFormHtml(snap, you) {
  const slots = you.slots || 1
  const mystery = snap.words?.[snap.number - 1] || ''
  let fields = ''
  for (let i = 0; i < slots; i++) {
    const val = ui.clues[i] || ''
    let status = 'One word. No spaces. Don\'t use the mystery word or a variant of it.'
    let bad = false
    if (val.trim()) {
      const check = validateClueInput(val, mystery)
      if (check.ok) { status = 'Looks good.' } else { status = check.error; bad = true }
    }
    fields += `
      <div class="field clue-field">
        <label for="clue-input-${i}">${slots > 1 ? `Clue ${i + 1}` : 'Your one-word clue'}</label>
        <input id="clue-input-${i}" data-clue-slot="${i}" type="text" maxlength="${MAX_CLUE_LENGTH}"
          autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"
          placeholder="${slots > 1 ? `One word for clue ${i + 1}…` : 'One word…'}" value="${esc(val)}">
        <div class="clue-check ${bad ? 'bad' : ''}" id="clue-check-${i}">${esc(status)}</div>
      </div>`
  }
  return `
    <form class="clue-form" data-form="clue-form" autocomplete="off">
      ${fields}
      <button class="btn primary big" type="submit">${you.submitted ? 'Update clues' : (slots > 1 ? 'Lock in both clues' : 'Lock in clue')}</button>
      ${you.submitted ? '<button class="btn ghost" type="button" data-action="cancel-edit-clues">Never mind</button>' : ''}
    </form>`
}

function renderPlayerGame(snap, you) {
  const activeName = snap.activeName || 'The guesser'
  let body = ''

  if (snap.phase === 'intro') {
    const roundHead = `
      <div class="eyebrow">Round ${snap.round} of ${snap.totalCards}</div>
      <div class="round-intro-num" aria-label="Round ${snap.round} of ${snap.totalCards}"><span class="round-now">${snap.round}</span><span class="round-of">/ ${snap.totalCards}</span></div>`
    if (you?.isActive) {
      body = `
        <section class="turn-card round-intro-card is-guesser">
          ${roundHead}
          <h1>You're the guesser!</h1>
          <p class="lead">Eyes off the other phones. Everyone else is about to write two clues for a random mystery word.</p>
          ${timerHtml('round-intro-timer')}
          <p class="waiting-note"><span class="pulse-dot"></span>Clue time starts in a moment…</p>
          ${reactionBarHtml('Send a reaction while you wait')}
        </section>`
    } else if (you?.isWriter) {
      body = `
        <section class="turn-card round-intro-card">
          ${roundHead}
          <h1>${esc(activeName)} is the guesser</h1>
          <p class="lead">Get ready to write two clues for a random mystery word.</p>
          ${timerHtml('round-intro-timer')}
          <p class="waiting-note"><span class="pulse-dot"></span>Your mystery word appears when clue time starts…</p>
        </section>`
    } else {
      body = `
        <section class="turn-card waiting-card round-intro-card">
          ${roundHead}
          <h1>${esc(activeName)} is the guesser</h1>
          <p class="lead">Watch this round and you'll play from the next one.</p>
          ${timerHtml('round-intro-timer')}
        </section>
        ${reactionBarHtml('Send a reaction while you wait')}`
    }
  } else if (snap.phase === 'clue') {
    if (you?.isActive) {
      body = `
        <section class="turn-card waiting-card eyes-card">
          <div class="big-emoji" aria-hidden="true">🙈</div>
          <div class="eyebrow">You're the guesser</div>
          <h1>Eyes off the other phones!</h1>
          <p class="lead">${snap.lockedCount} of ${snap.writersTotal} players have locked in their clue${snap.writersTotal === 1 ? '' : 's'}. Wait until it's time to guess.</p>
          ${timerHtml()}
        </section>
        ${reactionBarHtml('Send a reaction while you wait')}`
    } else if (you?.isWriter) {
      body = `
        <section class="turn-card clue-card">
          <div class="phase-head">
            <div>
              <div class="eyebrow">Round ${snap.round} · Clue time</div>
              <h1>Help ${esc(activeName)} guess</h1>
            </div>
            ${timerHtml()}
          </div>
          ${clueWriterInnerHtml(snap, you)}
        </section>`
    } else {
      body = `
        <section class="turn-card waiting-card">
          <div class="eyebrow">Round ${snap.round} · Writing clues</div>
          <h1>You joined mid-turn</h1>
          <p class="lead">${esc(activeName)} is guessing a random mystery word and the others are writing clues. You're in from the next turn.</p>
        </section>
        ${reactionBarHtml('Send a reaction while you wait')}`
    }
  } else if (snap.phase === 'compare') {
    if (you?.isActive) {
      body = `
        <section class="turn-card waiting-card eyes-card">
          <div class="big-emoji" aria-hidden="true">🙈</div>
          <div class="eyebrow">Round ${snap.round} · Compare clues</div>
          <h1>Eyes closed, ${esc(activeName)}!</h1>
          <p class="lead">The others are checking for matching or invalid clues. Open your eyes when guessing starts.</p>
          ${timerHtml()}
        </section>`
    } else if (you?.canToggleClues) {
      const live = snap.clues.filter(c => !c.cancelled).length
      body = `
        <section class="turn-card compare-card">
          <div class="phase-head">
            <div>
              <div class="eyebrow">Round ${snap.round} · Clue check</div>
              <h1>Any repeats?</h1>
            </div>
            ${timerHtml()}
          </div>
          <p class="lead">${esc(activeName)} has eyes closed. Tap a clue to cancel or restore it. Tap ♥ to highlight a clue you like.</p>
          <div class="clue-grid">${clueTokensHtml(snap.clues, { action: 'toggle-clue' })}</div>
          <div class="compare-foot">
            <span class="stat">${live} clue${live === 1 ? '' : 's'} left in play</span>
            <button class="btn primary big" data-action="compare-done">All checked → start guessing</button>
          </div>
          <p class="tiny">This moves on by itself when the timer runs out.</p>
        </section>`
    } else {
      body = `
        <section class="turn-card waiting-card">
          <div class="eyebrow">Round ${snap.round} · Clue check</div>
          <h1>Clues are being checked</h1>
          <p class="lead">${esc(activeName)} is guessing, and the others are checking for matching clues. You joined mid-turn.</p>
        </section>`
    }
  } else if (snap.phase === 'guess') {
    const clueBlock = `<div class="clue-grid">${clueTokensHtml(snap.clues)}</div>`
    if (you?.isActive) {
      body = `
        <section class="turn-card guess-card">
          <div class="phase-head">
            <div>
              <div class="eyebrow">One guess only</div>
              <h1>What's the word?</h1>
            </div>
            ${timerHtml()}
          </div>
          ${clueBlock}
          <form class="guess-form" data-form="guess-form" autocomplete="off">
            <div class="field">
              <label for="guess-input">Your one guess</label>
              <input id="guess-input" type="text" maxlength="${MAX_GUESS_LENGTH}" autocapitalize="words" autocomplete="off" spellcheck="false" placeholder="Say the word…" value="${esc(ui.guessDraft)}">
            </div>
            <button class="btn primary big" type="submit">Lock in my guess</button>
          </form>
          <button class="btn ghost" data-action="skip-turn">Skip this turn instead</button>
          <p class="tiny">${snap.isFinalTurn
            ? 'Final turn: a wrong guess removes one card you already got. Skipping keeps your score but loses this card.'
            : 'One guess only. A wrong guess sends this card and the next card in the deck back to the box. Skipping just loses this card.'}</p>
        </section>`
    } else {
      body = `
        <section class="turn-card waiting-card">
          <div class="phase-head">
            <div>
              <div class="eyebrow">One guess only</div>
              <h1>${esc(activeName)} is guessing…</h1>
            </div>
            ${timerHtml()}
          </div>
          ${you?.isParticipant ? clueBlock : '<p class="lead">You joined mid-turn, so watch this one.</p>'}
          <p class="waiting-note"><span class="pulse-dot"></span>${snap.clues.length} clue${snap.clues.length === 1 ? '' : 's'} left in play</p>
          ${you?.isParticipant ? '<p class="tiny">Tap ♥ to highlight a clue you like. Everyone sees the highlights live.</p>' : ''}
          ${reactionBarHtml('Send a reaction while you wait')}
        </section>`
    }
  } else if (snap.phase === 'reveal') {
    const vote = snap.vote || { eligible: 0, cast: 0, correct: 0, wrong: 0, canVote: false, myVote: null, voters: [] }
    body = `
      <section class="turn-card reveal-card">
        <div class="eyebrow">Round ${snap.round} · The word was</div>
        <div class="answer-word">${esc(snap.word)}</div>
        <div class="guess-line">${you?.isActive ? 'You' : esc(activeName)} guessed <b>“${esc(snap.guessText || '')}”</b></div>
        ${you?.isActive ? `
          <p class="lead">Your guess is in. The other players are voting on it — majority wins.</p>
          <p class="waiting-note"><span class="pulse-dot"></span>Waiting for their votes…</p>` : vote.canVote ? `
          <p class="lead">Was ${esc(activeName)}'s guess right? Vote below — majority wins.</p>
          <div class="verdict-row">
            <button class="btn success big" data-action="vote" data-value="1" aria-pressed="${vote.myVote === true}">Correct ✓</button>
            <button class="btn danger big" data-action="vote" data-value="0" aria-pressed="${vote.myVote === false}">Wrong ✗</button>
          </div>
          ${vote.myVote !== null ? `<p class="vote-mine">You voted <b>${vote.myVote ? 'Correct ✓' : 'Wrong ✗'}</b>. Tap the other button to change it.</p>` : ''}` : `
          <p class="waiting-note"><span class="pulse-dot"></span>${you?.isParticipant ? 'Waiting for the other players to vote…' : 'You joined mid-turn. The other players are voting on this guess.'}</p>`}
        ${voteTallyHtml(vote)}
        <p class="tiny">Majority wins. The host can override the vote.</p>
        <p class="tiny">${snap.isFinalTurn
          ? 'Final turn: if this guess is wrong, one card you already got is removed.'
          : 'A wrong guess also returns the next card in the deck to the box.'}</p>
      </section>`
  } else if (snap.phase === 'turn_end') {
    body = `<div class="result-stage">${resultCardHtml(snap.result, { host: false })}${solvedStripHtml(snap)}</div>`
  } else if (snap.phase === 'game_end') {
    body = renderGameOverHtml(snap, { host: false })
  }

  return `
    <div class="screen phone-screen game-phone">
      ${topbar(snap)}
      <main class="phone-main">${body}</main>
    </div>`
}

/* ------------------------------------------------------------------ */
/* main render                                                         */
/* ------------------------------------------------------------------ */

function render() {
  if (!session) { renderHome(); return }
  if (session.role === 'player') {
    if (session.full) { renderFull(); return }
    if (session.hostGone) { renderHostGone(); return }
    if (!session.snap) { renderConnecting(); return }
  }
  const snap = session.role === 'host' ? session.snap : session.snap
  if (!snap) return
  if (snap.phase === 'lobby') updateQrFullPlayers(snap)

  const you = currentYou()
  let key
  if (session.role === 'host') {
    key = [
      'host', session.connected ? 'live' : 'wait', snap.version, snap.connectedCount, snap.phase,
      ui.editingClues ? 'edit' : '',
      ui.hostNameDraft != null ? 'namedraft' : '',
      you?.isActive ? 'active' : '',
      you?.isWriter ? 'writer' : '',
      you?.submitted ? 'sub' : '',
      (you?.myClues || []).map(c => c.slot + ':' + c.text).join(',')
    ].join('|')
  } else {
    key = [
      'player', snap.version, session.joined ? 'in' : 'out', session.netConnected ? 'net' : 'nonet',
      session.joinSlow ? 'slow' : 'fast', session.ephemeral ? 'eph' : '',
      ui.editingClues ? 'edit' : '',
      you?.submitted ? 'sub' : '',
      you?.isActive ? 'active' : '',
      you?.isWriter ? 'writer' : '',
      (you?.myClues || []).map(c => c.slot + ':' + c.text).join(',')
    ].join('|')
  }
  if (key === lastRenderKey) return
  lastRenderKey = key

  let html = ''
  if (session.role === 'host') {
    html = snap.phase === 'lobby' ? renderHostLobby(snap) : renderHostGame(snap)
  } else if (snap.phase === 'lobby') {
    html = renderPlayerLobby(snap)
  } else {
    html = renderPlayerGame(snap, you)
  }

  // Preserve focus and caret in a text input while snapshots re-render the page.
  const activeEl = document.activeElement && app.contains(document.activeElement) && document.activeElement.id
    ? document.activeElement
    : null
  const focusState = activeEl
    ? { id: activeEl.id, start: activeEl.selectionStart, end: activeEl.selectionEnd }
    : null

  app.innerHTML = html

  if (snap.phase === 'game_end' || (session.role === 'host' && snap.phase === 'lobby' && snap.version === 1)) {
    window.scrollTo(0, 0)
  }
  if (focusState) {
    const el = document.getElementById(focusState.id)
    if (el) {
      el.focus({ preventScroll: true })
      try {
        if (typeof focusState.start === 'number' && /^(text|search|email|url|tel|password|)$/i.test(el.type || '')) {
          el.setSelectionRange(focusState.start, focusState.end)
        }
      } catch (e) {}
    }
  }
  afterRender()
  updateTimers()
}

function afterRender() {
  if (!session) { focusHomeInput(); return }
  const snap = session.snap
  if (!snap) return
  if (session.role === 'host' && snap.phase === 'lobby') drawInlineQr()
}

function updateTimers() {
  document.querySelectorAll('[data-deadline]').forEach(el => {
    const deadline = Number(el.dataset.deadline)
    const total = Number(el.dataset.total) || 0
    if (!deadline) return
    const remaining = Math.max(0, deadline - Date.now())
    const secs = Math.ceil(remaining / 1000)
    const num = el.querySelector('[data-time-num]')
    if (num && num.textContent !== String(secs)) num.textContent = String(secs)
    const fill = el.querySelector('.timer-fill')
    if (fill && total > 0) fill.style.width = Math.max(0, Math.min(100, (remaining / total) * 100)).toFixed(1) + '%'
    el.classList.toggle('urgent', remaining > 0 && remaining <= 10000)
    el.classList.toggle('done', remaining <= 0)
  })
}

/* ------------------------------------------------------------------ */
/* action handling                                                     */
/* ------------------------------------------------------------------ */

function handleAction(action, value, dir = null) {
  if (action === 'toggle-sound') {
    audio.unlock({ withMusic: session?.role === 'host' })
    const nowMuted = audio.toggleMuted()
    forceRender()
    if (!nowMuted) audio.playSfx('uiTap')
    return
  }
  if (!session) {
    if (action === 'join-room') joinRoomAsPlayer()
    else if (action === 'create-room') createRoom()
    else if (action === 'scan-qr') openScanner()
    return
  }
  const snap = session.snap
  if (action === 'leave') { leaveRoom(); return }
  if (action === 'show-qr') { showQrFull(); return }
  if (action === 'scan-qr') { openScanner(); return }
  if (action === 'react') { sendReaction(value); return }

  if (session.role === 'host') {
    if (action === 'start-game') startGame()
    else if (action === 'start-clues') startCluePhase()
    else if (action === 'host-toggle-clue') toggleClueLocal(value)
    else if (action === 'host-like-clue') toggleClueLikeLocal(value)
    else if (action === 'host-compare-done') closeCompare()
    else if (action === 'host-verdict') applyVerdict(value === '1')
    else if (action === 'host-vote') hostVoteLocal(value === '1')
    else if (action === 'host-change-verdict') changeLastVerdict(value)
    else if (action === 'host-skip-turn') hostSkipTurn()
    else if (action === 'next-turn') nextTurn()
    else if (action === 'play-again') playAgain()
    // The host plays on this screen too.
    else if (action === 'edit-clues') editClues()
    else if (action === 'cancel-edit-clues') cancelEditClues()
    else if (action === 'toggle-clue') toggleClueLocal(value)
    else if (action === 'compare-done') closeCompare()
    else if (action === 'skip-turn') {
      if (snap?.phase === 'guess' && snap.you?.isActive) hostSkipTurn()
    }
    else if (action === 'vote') hostVoteLocal(value === '1')
    return
  }

  if (!snap) return
  switch (action) {
    case 'edit-clues': editClues(); break
    case 'cancel-edit-clues': cancelEditClues(); break
    case 'toggle-clue': session.net.sendIntent({ type: 'toggle-cancel', clueId: value }, snap.hostId); break
    case 'like-clue': session.net.sendIntent({ type: 'toggle-like', clueId: value }, snap.hostId); break
    case 'compare-done': session.net.sendIntent({ type: 'compare-done' }, snap.hostId); break
    case 'skip-turn': session.net.sendIntent({ type: 'skip' }, snap.hostId); break
    case 'vote': sendVote(value === '1'); break
  }
}

app.addEventListener('click', e => {
  const target = e.target.closest('[data-action]')
  if (!target || !app.contains(target) || target.disabled) return
  const action = target.dataset.action
  if (action === 'create-room') audio.unlock({ withMusic: true })
  else if (action === 'join-room' || action === 'scan-qr') audio.unlock({ withMusic: false })
  if (!NO_UI_TAP.has(action)) audio.playSfx('uiTap')
  handleAction(action, target.dataset.value, target.dataset.dir || null)
})

app.addEventListener('submit', e => {
  const form = e.target.closest('[data-form]')
  if (!form) return
  e.preventDefault()
  if (form.dataset.form === 'clue-form') submitCluesFromForm()
  else if (form.dataset.form === 'guess-form') submitGuessFromForm()
})

app.addEventListener('input', e => {
  const t = e.target
  if (!t) return
  if (t.dataset && t.dataset.clueSlot != null) {
    const slot = Number(t.dataset.clueSlot)
    ui.clues[slot] = t.value
    const snap = session?.snap
    const checkEl = document.getElementById('clue-check-' + slot)
    if (checkEl && snap) {
      const mystery = snap.words?.[snap.number - 1] || ''
      const val = t.value
      if (!val.trim()) {
        checkEl.textContent = "One word. No spaces. Don't use the mystery word or a variant of it."
        checkEl.classList.remove('bad')
      } else {
        const check = validateClueInput(val, mystery)
        checkEl.textContent = check.ok ? 'Looks good.' : check.error
        checkEl.classList.toggle('bad', !check.ok)
      }
    }
  } else if (t.id === 'guess-input') {
    ui.guessDraft = t.value
  } else if (t.id === 'host-name' && session?.role === 'host') {
    ui.hostNameDraft = t.value
    const s = session.state
    const me = s.players[session.selfId]
    if (me) me.name = clampName(t.value, 'Host')
    s.knownNames[session.selfId] = clampName(t.value, 'Host')
  }
})

app.addEventListener('change', e => {
  if (e.target?.id === 'host-name' && session?.role === 'host') {
    commitHostName(e.target.value)
  }
})

app.addEventListener('keydown', e => {
  if (e.target?.id === 'name' && e.key === 'Enter') {
    e.preventDefault()
    document.getElementById('code')?.focus()
  } else if (e.target?.id === 'code' && e.key === 'Enter') {
    e.preventDefault()
    handleAction('join-room')
  } else if (e.target?.id === 'host-name' && e.key === 'Enter') {
    e.preventDefault()
    e.target.blur()
  }
})

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) resumePlayer()
})
window.addEventListener('focus', resumePlayer)

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

renderHome()

setInterval(() => { updateTimers() }, 200)

// Unlock audio on the first user gesture on this device, and never before one.
for (const evt of ['pointerdown', 'touchstart', 'keydown']) {
  window.addEventListener(evt, () => { audio.unlock({ withMusic: session?.role === 'host' }) }, { capture: true, passive: true, once: true })
}

// Small local debugging hooks: read session and audio state for automated checks.
window.__justOne = { getSession: () => session }
window.__twotipsAudio = audio

try {
  const params = new URLSearchParams(location.search)
  const bootCode = (params.get('room') || '').toUpperCase()
  const paramId = params.get('id')
  if (bootCode) {
    const rec = paramId ? null : loadPlayerRecord(bootCode)
    if (rec || paramId) {
      const bootName = params.get('name') || rec?.name || loadName() || 'Guest'
      const nameEl = document.getElementById('name')
      if (nameEl && bootName) nameEl.value = bootName
      joinRoomAsPlayer({
        name: bootName,
        code: bootCode,
        id: paramId || rec.id,
        ephemeral: !!paramId,
        broker: params.get('b') != null ? clampBroker(params.get('b')) : 0,
        fixedBroker: params.get('b') != null
      })
    }
  }
} catch (e) {}
