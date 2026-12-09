// QVAC MUSIC DESK - server
// ---------------------------------------------------------------------------
// A thin local server around `@qvac/audiogen-ggml`. It does four things:
//
//   1. finds the model files on this machine (nothing is ever downloaded)
//   2. turns anything you import into what the addon actually accepts, which is
//      interleaved stereo float PCM at 48 kHz and nothing else
//   3. runs one render at a time as a `bare` child process and streams its stages
//   4. serves the takes back for playback and export
//
// No dependencies. The engine itself is a Bare native addon and cannot be loaded
// from Node, which is why every render is a child process (see engine/worker.js).
// ---------------------------------------------------------------------------

import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { STARTERS, CHIPS, KEYS, TIME_SIGNATURES, LANGUAGES,
  COMMON_FORMATS, SECTIONS, COLOUR_TAGS, translateTags } from './lib/vocab.mjs'
import * as writer from './lib/sheet.mjs'
import * as speaker from './lib/speak.mjs'
import { sfxStatus, sfxModel, makeSound, SFX_STEPS, SFX_SECONDS } from './lib/sfx.mjs'
import { conformCaption, makeSoundSafe, TAG_TARGET } from './lib/caption.mjs'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3108)
const OUT = path.join(DIR, 'out')
const LIB = path.join(DIR, 'library')
const PCM_DIR = path.join(OUT, 'pcm')
const GUIDE_DIR = path.join(DIR, 'guide')
const VOICES_DIR = path.join(DIR, 'voices')
for (const d of [OUT, LIB, PCM_DIR, GUIDE_DIR, VOICES_DIR]) fs.mkdirSync(d, { recursive: true })

/**
 * Custom voices: one wav (the reference) and one json (name + the words the
 * reference says) per voice. That pair IS the voice - Audio8 encodes it fresh
 * on every call, so there is no enrolment artifact to manage.
 */
function readVoices () {
  let names = []
  try { names = fs.readdirSync(VOICES_DIR).filter((n) => n.endsWith('.json')) } catch {}
  const voices = []
  for (const n of names) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(VOICES_DIR, n), 'utf8'))
      if (fs.existsSync(v.file)) voices.push(v)
    } catch {}
  }
  return voices.sort((a, b) => String(b.at).localeCompare(String(a.at)))
}
const publicVoices = () => readVoices().map(({ id, name, seconds, at }) => ({ id, name, seconds, at }))

/**
 * The style guide: one markdown file the writer reads the brief through. One
 * at a time, persisted in guide/ so it survives restarts, cleared by upload
 * or by its delete button.
 */
function readGuide () {
  let names = []
  try { names = fs.readdirSync(GUIDE_DIR).filter((n) => !n.startsWith('.')) } catch {}
  if (!names.length) return null
  const file = path.join(GUIDE_DIR, names[0])
  try {
    const text = fs.readFileSync(file, 'utf8')
    return { name: names[0], chars: text.length, text }
  } catch { return null }
}
const publicGuide = (g) => g ? { name: g.name, chars: g.chars } : null

// `bare` ships with @qvac/cli. Add the local bin so the server works whether it was
// started by npm (which puts it on PATH) or by a bare `node server.js` (which does not).
process.env.PATH = `${path.join(DIR, 'node_modules', '.bin')}${path.delimiter}${process.env.PATH || ''}`

// ---------------------------------------------------------------------------
// Model discovery
//
// The addon opens local paths and downloads nothing, so the desk has to find the
// files. MiniMax-Music3 is not distributed by QVAC (licence), so its folder is the
// one thing a person may have to point at by hand. ACE-Step, if `audioGen()` has
// ever run on this machine, is already in ~/.qvac/models under hashed filenames,
// which is why every stage is matched on its SUFFIX rather than its whole name.
// ---------------------------------------------------------------------------

const QVAC_MODELS = path.join(os.homedir(), '.qvac', 'models')

/**
 * What the desk can fetch for you, and what it cannot.
 *
 * The four ACE-Step stages are in the QVAC registry, so `downloadAsset` from
 * @qvac/sdk can pull them: the desk checks the cache first and only fetches what
 * is missing. MiniMax-Music3 is NOT ours to distribute (MiniMax-Music3 Community
 * Licence), so it stays a folder you point at.
 *
 * `sdkConstant` is resolved lazily against the installed SDK, so a rename shows
 * up as one missing entry rather than a crash at startup.
 */
const FETCHABLE = {
  textEncModel: 'AUDIOGEN_QWEN3_EMBEDDING_0_6B_Q8_0',
  lmModel: 'AUDIOGEN_ACESTEP_5HZ_LM_0_6B_Q8_0',
  vaeModel: 'AUDIOGEN_VAE_BF16',
  'dit:turbo-q4': 'AUDIOGEN_ACESTEP_V15_TURBO_Q4_K_M',
  'dit:turbo-q8': 'AUDIOGEN_ACESTEP_V15_TURBO_Q8_0',
  'dit:sft': 'AUDIOGEN_ACESTEP_V15_SFT_Q8_0'
}
/**
 * Sound effects: MOSS-SoundEffect v2 is in the QVAC registry without an SDK constant, so it is
 * fetched by its registry path. lib/sfx.mjs finds it in the cache afterwards.
 */
const SFX_ASSET = {
  key: 'sfx',
  label: 'moss-sfx-v2-q8_0.gguf',
  bytes: 3493811520,
  src: 'registry://s3/qvac_models_compiled/ggml/openmoss/2026-10-01/moss-sfx-v2-q8_0.gguf'
}
/** The smallest set that makes the desk work: three stages plus the fast DiT. */
const ESSENTIAL = ['textEncModel', 'lmModel', 'vaeModel', 'dit:turbo-q4']

const ACESTEP_STAGES = {
  textEncModel: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
  lmModel: 'acestep-5Hz-lm-0.6B-Q8_0.gguf',
  vaeModel: 'vae-BF16.gguf'
}
// Only the DiT changes between variants, and Flow-Edit is turbo-only. CFG works on sft only.
const ACESTEP_DITS = {
  'turbo-q4': { file: 'acestep-v15-turbo-Q4_K_M.gguf', flowEdit: true, label: 'turbo Q4_K_M, fastest' },
  'turbo-q8': { file: 'acestep-v15-turbo-Q8_0.gguf', flowEdit: true, label: 'turbo Q8_0, higher precision' },
  sft: { file: 'acestep-v15-sft-Q8_0.gguf', flowEdit: false, cfg: true, label: 'sft Q8_0, 50 steps, no Flow-Edit' }
}
// The optional 4B planner comes from Hugging Face (Serveurperso/ACE-Step-1.5-GGUF, MIT) into
// ~/.qvac/models/acestep-hf/. It has no registry entry, so its size is written down here.
const HF_SIZES = {
  'acestep-5Hz-lm-4B-Q8_0.gguf': 4457323648
}

/**
 * Expected byte sizes from the registry, filled at startup.
 *
 * Matching on a filename alone is not enough. An interrupted download leaves a
 * short file in ~/.qvac/models under its final name and with no partial marker,
 * so the desk offered a 208 MB stub of a 2.55 GB DiT as an available variant and
 * the render failed at load. Found by aborting a real download on purpose.
 */
let EXPECTED = { ...HF_SIZES }

/** Short of what the registry says it should be, so not usable. */
function isTruncated (file) {
  const base = path.basename(file).replace(/^[0-9a-f]{16}_/, '')
  const want = EXPECTED[base]
  if (!want) return false
  try {
    // A small tolerance, since a registry size can be a rounded figure.
    return fs.statSync(file).size < want * 0.98
  } catch { return true }
}

function findBySuffix (dirs, suffix) {
  for (const dir of dirs) {
    let entries
    try { entries = fs.readdirSync(dir) } catch { continue }
    const hit = entries.find((f) => f === suffix || f.endsWith(`_${suffix}`) || f.endsWith(`-${suffix}`))
    if (hit) {
      const full = path.join(dir, hit)
      if (isTruncated(full)) continue     // a partial download is not a model
      return full
    }
  }
  return null
}

let mm3Dir = process.env.MM3_DIR || null

function discover () {
  const searchDirs = [
    path.join(DIR, 'models', 'acestep'),
    process.env.ACESTEP_DIR,
    QVAC_MODELS
  ].filter(Boolean)

  const acestep = { files: {}, missing: [], dits: {} }
  for (const [key, file] of Object.entries(ACESTEP_STAGES)) {
    const found = findBySuffix(searchDirs, file)
    if (found) acestep.files[key] = found
    else acestep.missing.push(file)
  }
  const hfDirs = [...searchDirs, path.join(QVAC_MODELS, 'acestep-hf')]
  for (const [variant, spec] of Object.entries(ACESTEP_DITS)) {
    const found = findBySuffix(searchDirs, spec.file)
    if (found) acestep.dits[variant] = { path: found, ...spec }
  }
  // Anything present but short is named, so the reason is on screen rather than
  // showing up later as a load failure.
  acestep.truncated = []
  for (const dir of searchDirs) {
    let entries
    try { entries = fs.readdirSync(dir) } catch { continue }
    for (const f of entries) {
      const full = path.join(dir, f)
      if (EXPECTED[f.replace(/^[0-9a-f]{16}_/, '')] && isTruncated(full)) {
        acestep.truncated.push(f.replace(/^[0-9a-f]{16}_/, ''))
      }
    }
  }
  // The planner (the LM that lays out the song before the DiT plays it). The registry ships the
  // 0.6B; the 4B, from Hugging Face (Serveurperso/ACE-Step-1.5-GGUF, MIT) into
  // ~/.qvac/models/acestep-hf/, loads on the same engine (bench: 9 s in 26 s against 18 s) and
  // repeated itself less on long instrumentals (bench t1: repetition 0.77 against 0.83).
  acestep.planners = {}
  if (acestep.files.lmModel) acestep.planners.standard = { label: 'Standard (0.6B)', path: acestep.files.lmModel }
  const big = findBySuffix([...searchDirs, path.join(QVAC_MODELS, 'acestep-hf')], 'acestep-5Hz-lm-4B-Q8_0.gguf')
  if (big) acestep.planners.large = { label: 'Large (4B), slower', path: big }
  acestep.ready = acestep.missing.length === 0 && Object.keys(acestep.dits).length > 0
  if (!Object.keys(acestep.dits).length) acestep.missing.push('one acestep DiT (turbo-Q4_K_M, turbo-Q8_0 or sft-Q8_0)')

  // MiniMax: two GGUFs, matched on the documented prefixes so any quant works.
  const mmCandidates = [mm3Dir, path.join(DIR, 'models', 'minimax'), path.join(os.homedir(), 'mm3-demo', 'models', 'minimax')].filter(Boolean)
  const minimax = { files: {}, missing: [], dir: null }
  for (const dir of mmCandidates) {
    let entries
    try { entries = fs.readdirSync(dir) } catch { continue }
    const lm = entries.find((f) => /^mm3-lm.*\.gguf$/.test(f))
    const synth = entries.find((f) => /^mm3-synth.*\.gguf$/.test(f))
    if (lm && synth) {
      minimax.dir = dir
      minimax.files = { lmModel: path.join(dir, lm), synthModel: path.join(dir, synth) }
      break
    }
  }
  if (!minimax.dir) minimax.missing.push('mm3-lm-<quant>.gguf and mm3-synth-<quant>.gguf')
  minimax.ready = !!minimax.dir
  // Desktop only, and the addon refuses on mobile platforms.
  minimax.supported = ['darwin', 'linux', 'win32'].includes(process.platform)

  const sizeOf = (p) => { try { return fs.statSync(p).size } catch { return 0 } }
  const total = (files) => Object.values(files).reduce((a, p) => a + sizeOf(p), 0)
  return {
    minimax: { ...minimax, bytes: total(minimax.files) },
    acestep: { ...acestep, bytes: total(acestep.files) + (Object.values(acestep.dits)[0] ? sizeOf(Object.values(acestep.dits)[0].path) : 0) }
  }
}

// ---------------------------------------------------------------------------
// Audio in: ffmpeg is the only thing that gets to decide about sample rates
//
// referenceAudio and sourceAudio must be finite normalized interleaved stereo
// Float32 at 48 kHz. The addon does not resample, does not convert channels and
// does not normalize, so an import that is 44.1 kHz mono is not "close enough":
// it is either converted here or it is a wrong-speed render. A MiniMax take is
// itself 44.1 kHz, so feeding one into an ACE-Step edit goes through here too.
// ---------------------------------------------------------------------------

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${cmd} failed: ${String(stderr || err.message).split('\n').slice(-4).join(' ')}`))
    else resolve({ stdout, stderr })
  })
})

/**
 * ACE-Step sometimes ends a render on a raw buffer edge instead of a close:
 * an audible glitch in the last fraction of a second. A 0.6 s fade on the
 * tail removes it and costs nothing musical. Stems are spared, because a
 * layer meant for mixing should keep its full level to the end.
 */
async function fadeTail (file, maxSeconds = 0) {
  const info = await probe(file)
  if (!info.seconds || info.seconds < 2) return
  const ext = path.extname(file)
  // The music often stops before the length asked for and the engine pads the rest with a low
  // rumble around -47 dBFS: 1.6 to 18 s in 22 of 22 bench takes (bench/analyze.py, endsEarly). Only
  // the TAIL is trimmed (reversed, its leading quiet removed, reversed back), never a rest inside
  // the music, 26 dB under the take's own loudness (an absolute -50 dB missed the rumble), and
  // 0.8 s of it is kept so the last note can ring.
  const trimmed = `${file.slice(0, -ext.length)}.trim${ext}`
  let src = file
  let seconds = info.seconds
  try {
    const { lufs } = await measureLoudness(file)
    const floor = lufs === null ? -50 : Math.max(-70, Math.min(-35, lufs - 26))
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file,
      '-af', `areverse,silenceremove=start_periods=1:start_threshold=${floor}dB:start_silence=0.8,areverse`, trimmed])
    const t = await probe(trimmed)
    // A take that is nearly all silence is left alone: something else is wrong with it.
    if (t.seconds && t.seconds >= 2 && t.seconds < seconds - 0.5) { src = trimmed; seconds = t.seconds }
  } catch {}
  // Over-asked lengths (translateRequest): music that runs well past what was asked is cut there,
  // with a longer fade, rather than handed back half as long again.
  let fade = 0.6
  let cut = ''
  if (maxSeconds && seconds > maxSeconds * 1.15 + 0.5) { seconds = maxSeconds; fade = 1.5; cut = `atrim=end=${maxSeconds},` }
  const tmp = `${file.slice(0, -ext.length)}.fade${ext}`
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src,
    '-af', `${cut}afade=t=out:st=${Math.max(0, seconds - fade)}:d=${fade}`, tmp])
  await fsp.rename(tmp, file)
  try { await fsp.unlink(trimmed) } catch {}
}

/**
 * The sound safety pass Wish applies to every take before anyone hears it:
 * the same clean the manual Sound quality check offers, done in place. High
 * end above ACE-Step's 16 kHz content ceiling is the fizz, so it goes; the
 * level is trimmed until the true peak clears -1 dBTP. The lowpass can RAISE
 * the peak through ringing, so the trim is checked once against the result.
 */
async function soundSafetyPass (file, { lowpass = true } = {}) {
  const before = await measureLoudness(file)
  const ext = path.extname(file)
  const tmp = `${file.slice(0, -ext.length)}.clean${ext}`
  let gain = before.peak !== null && before.peak > -1
    ? -(Math.round((before.peak + 1.1) * 10) / 10)
    : 0
  for (let pass = 0; pass < 2; pass++) {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file,
      // A sound effect keeps its top end (real recordings fill up to 20 kHz): level only.
      '-af', [lowpass ? 'lowpass=f=16000:p=2' : '', gain ? `volume=${gain}dB` : ''].filter(Boolean).join(',') || 'anull',
      '-ar', '48000', tmp])
    const after = await measureLoudness(tmp)
    if (after.peak === null || after.peak <= -1) break
    gain -= Math.round((after.peak + 1.1) * 10) / 10
  }
  await fsp.rename(tmp, file)
}

/**
 * Brings a quiet sound effect up to `target` LUFS. A peak cap alone left a vinyl crackle at
 * -43 LUFS (two clicks set the peak, everything else sat 30 dB under it), which reads as
 * "too discreet" on its own and vanishes in a mix. Gain plus a fast limiter that shaves those
 * clicks, corrected twice because the limiter takes back part of the gain. Louder sounds
 * (a crowd at -13 LUFS) are left as they are; the gain is capped at +30 dB.
 */
async function liftQuietSound (file, target = -20) {
  const before = await measureLoudness(file)
  if (before.lufs === null || before.lufs >= target) return null
  const ext = path.extname(file)
  const tmp = `${file.slice(0, -ext.length)}.lift${ext}`
  let gain = Math.min(30, target - before.lufs)
  let after = before
  for (let pass = 0; pass < 3; pass++) {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file,
      '-af', `volume=${gain.toFixed(1)}dB,alimiter=limit=0.82:attack=0.1:release=30:asc=1:level=disabled`, '-ar', '48000', tmp])
    after = await measureLoudness(tmp)
    if (after.lufs === null || Math.abs(after.lufs - target) < 1 || gain >= 30) break
    gain = Math.min(30, gain + (target - after.lufs))
  }
  await fsp.rename(tmp, file)
  return { from: before.lufs, to: after.lufs }
}

/**
 * Loudness and true peak, the two numbers that decide whether a track survives
 * a big PA: integrated LUFS between -14 and -9 feels strong with headroom, a
 * true peak at or under -1 dBTP never clips the converter.
 */
async function measureLoudness (file) {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', file,
    '-af', 'ebur128=peak=true', '-f', 'null', '-'])
  // ebur128 logs a running "I:" line per frame before the summary, so only the
  // LAST match of each number is the verdict.
  const i = [...String(stderr).matchAll(/I:\s*(-?[\d.]+)\s*LUFS/g)].pop()
  const p = [...String(stderr).matchAll(/Peak:\s*(-?[\d.]+)\s*dBFS/g)].pop()
  return {
    lufs: i ? Number(i[1]) : null,
    peak: p ? Number(p[1]) : null
  }
}

async function toEnginePcm (inputFile, id) {
  const out = path.join(PCM_DIR, `${id}.f32le`)
  if (fs.existsSync(out)) return out
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputFile,
    '-f', 'f32le', '-acodec', 'pcm_f32le', '-ar', '48000', '-ac', '2', out])
  return out
}

async function probe (file) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration:stream=sample_rate,channels', '-of', 'json', file])
    const j = JSON.parse(stdout)
    const s = (j.streams || [])[0] || {}
    return {
      seconds: j.format && j.format.duration ? Math.round(Number(j.format.duration) * 100) / 100 : null,
      sampleRate: s.sample_rate ? Number(s.sample_rate) : null,
      channels: s.channels ?? null
    }
  } catch { return { seconds: null, sampleRate: null, channels: null } }
}

// ---------------------------------------------------------------------------
// State. One render at a time: the addon admits overlapping runs in order, but a
// second 22 GB model pair on the same GPU is not a feature, it is a stall.
// ---------------------------------------------------------------------------

/**
 * Takes that survived a restart. Each finished render writes `take-<id>.json`
 * next to its audio, so the list can be rebuilt instead of forgotten. A record
 * whose audio has been deleted is skipped rather than shown as a dead card.
 */
function restoreTakes () {
  let names = []
  try { names = fs.readdirSync(OUT) } catch { return [] }
  const takes = []
  const seen = new Set()
  for (const name of names) {
    if (!/^take-[0-9a-f]+\.json$/.test(name)) continue
    try {
      const take = JSON.parse(fs.readFileSync(path.join(OUT, name), 'utf8'))
      const files = (take.files || []).filter((f) => fs.existsSync(f.file || f))
      if (!files.length) continue
      seen.add(take.id)
      takes.push({ ...take, files })
    } catch {}
  }
  // Audio with no record: renders made before takes were persisted, or a
  // record deleted by hand. The job file next to it says what it was, and a
  // card with no statistics still plays.
  for (const name of names) {
    const m = name.match(/^take-([0-9a-f]+)\.(wav|flac|m4a|ogg|opus|aiff|caf|aac|alac|ac3|wma|mp2|pcm)$/)
    if (!m || seen.has(m[1])) continue
    seen.add(m[1])
    const audio = path.join(OUT, name)
    let job = {}
    try { job = JSON.parse(fs.readFileSync(path.join(OUT, `job-${m[1]}.json`), 'utf8')) } catch {}
    takes.push({
      id: m[1],
      engine: job.engine || 'acestep',
      task: job.mode || 'compose',
      mode: job.mode || 'compose',
      caption: job.caption || 'recovered take',
      sheet: null,
      notes: [],
      opts: job.opts || {},
      operations: [],
      files: [{ format: path.extname(name).slice(1), file: audio }],
      recovered: true,
      at: fs.statSync(audio).mtime.toISOString()
    })
  }
  return takes.sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

/**
 * Imports that survived a restart. Uploads are written as `<id>-<name>` into
 * library/, but until now only lived in memory: a restart made them invisible
 * while the files stayed on disk. Probing happens again because the metadata
 * was never persisted; the PCM conversion is lazy at render time either way.
 */
async function restoreLibrary () {
  let names = []
  try { names = fs.readdirSync(LIB) } catch { return [] }
  const items = []
  for (const name of names) {
    const m = name.match(/^([0-9a-f]+)-(.+)$/)
    if (!m) continue
    const file = path.join(LIB, name)
    try {
      const info = await probe(file)
      // What only the maker knew (a sound's words, its steps): kept in library/.meta/<id>.json.
      let meta = {}
      try { meta = JSON.parse(fs.readFileSync(path.join(LIB, '.meta', `${m[1]}.json`), 'utf8')) } catch {}
      if (!meta.kind && /^sfx-/.test(m[2])) meta.kind = 'sfx'
      // A sound made before the sidecar existed: its words survive only in the file name.
      if (meta.kind === 'sfx' && !meta.prompt) meta.prompt = m[2].replace(/^sfx-/, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ')
      items.push({
        id: m[1], name: m[2], file, bytes: fs.statSync(file).size, ...info,
        engineReady: true, at: fs.statSync(file).mtime.toISOString(), ...meta
      })
    } catch {}
  }
  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)))
}

const state = {
  models: discover(),
  library: [],   // imported audio, filled by restoreLibrary() once the server is up
  takes: restoreTakes(),
  job: null,     // the live one
  queue: [],     // variations waiting their turn, one engine at a time
  // What the INSTALLED addon accepts, read at startup by engine/caps.cjs rather
  // than hand-written here. The previous hand-written table drifted out of date
  // the moment the caret in package.json resolved to a new patch release.
  caps: null,
  // The optional model that turns a brief into a song sheet. Absent is fine:
  // the Surprise me door and the manual sheet both work without it.
  writer: { available: false, why: 'not probed yet' },
  download: null
}

/**
 * Reads the addon's real capability surface. Runs under `bare` because the addon
 * cannot be required from Node, loads no model and generates nothing: it asks
 * the validator what it refuses.
 */
function readCaps () {
  return new Promise((resolve) => {
    let out = ''
    const child = spawn('bare', [path.join(DIR, 'engine', 'caps.cjs')], {
      cwd: DIR, stdio: ['ignore', 'pipe', 'ignore']
    })
    child.stdout.on('data', (c) => { out += c.toString() })
    child.on('error', () => resolve(null))
    child.on('close', () => {
      const line = out.trim().split('\n').filter(Boolean).pop()
      if (!line) return resolve(null)
      try {
        const caps = JSON.parse(line)
        try {
          caps.addonVersion = JSON.parse(
            fs.readFileSync(path.join(DIR, 'node_modules', '@qvac', 'audiogen-ggml', 'package.json'), 'utf8')
          ).version
        } catch { caps.addonVersion = 'unknown' }
        resolve(caps.error ? null : caps)
      } catch { resolve(null) }
    })
  })
}

/**
 * Every fetchable asset with its size and whether it is already on disk, so the
 * UI can show a real download button instead of a paragraph telling someone to
 * go and find four GGUF files.
 */
async function modelCatalogue () {
  let sdk
  try { sdk = await import('@qvac/sdk') } catch { return { available: false, items: [] } }
  const found = state.models.acestep
  const items = []
  for (const [key, constant] of Object.entries(FETCHABLE)) {
    const entry = sdk[constant]
    if (!entry) continue
    const onDisk = key.startsWith('dit:')
      ? !!found.dits[key.slice(4)]
      : !!found.files[key]
    items.push({
      key,
      constant,
      label: entry.modelId,
      bytes: entry.expectedSize || 0,
      onDisk,
      essential: ESSENTIAL.includes(key)
    })
  }
  // The optional writing model for the Prompt mode expander.
  const w = sdk[WRITER_CONSTANT]
  if (w) {
    let cached = []
    try { cached = fs.readdirSync(QVAC_MODELS) } catch {}
    items.push({
      key: 'writer',
      constant: WRITER_CONSTANT,
      label: w.modelId,
      bytes: w.expectedSize || 0,
      onDisk: cached.some((f) => f.endsWith(w.modelId)),
      essential: false,
      optional: 'brief expander'
    })
  }
  // The optional sound-effect model for the Sound FX view.
  items.push({
    key: SFX_ASSET.key,
    label: SFX_ASSET.label,
    src: SFX_ASSET.src,
    bytes: SFX_ASSET.bytes,
    onDisk: !!sfxModel(),
    essential: false,
    optional: 'sound effects'
  })
  return { available: true, items }
}
const WRITER_CONSTANT = 'QWEN3_4B_Q4_K_M'

/** One asset at a time, reporting bytes as they land. */
async function fetchModels (keys) {
  if (state.download && state.download.running) throw new Error('a download is already running')
  const sdk = await import('@qvac/sdk')
  const cat = await modelCatalogue()
  const wanted = cat.items.filter((i) => keys.includes(i.key) && !i.onDisk)
  if (!wanted.length) return { nothing: true }

  state.download = { running: true, total: wanted.length, done: 0, current: null, percent: 0 }
  push({ t: 'download', download: state.download })

  ;(async () => {
    for (const item of wanted) {
      state.download.current = item.label
      state.download.percent = 0
      push({ t: 'download', download: state.download })
      try {
        await sdk.downloadAsset({
          assetSrc: item.src || sdk[item.constant],
          onProgress: (p) => {
            const pct = Math.round(p.percentage || 0)
            if (pct !== state.download.percent) {
              state.download.percent = pct
              push({ t: 'download', download: state.download })
            }
          }
        })
      } catch (e) {
        state.download.running = false
        state.download.error = `${item.label}: ${e.message}`
        push({ t: 'download', download: state.download })
        return
      }
      state.download.done++
      // Re-discover after each one so the UI unlocks as soon as it can work.
      state.models = discover()
      push({ t: 'models', models: state.models })
    }
    state.download.running = false
    state.download.current = null
    let cached = []
    try { cached = fs.readdirSync(QVAC_MODELS) } catch {}
    state.writer = await writer.probe(cached)
    push({ t: 'download', download: state.download })
    push({ t: 'ready', caps: state.caps, writer: state.writer, sfx: publicSfx() })
  })()

  return { started: wanted.map((i) => i.label) }
}

/**
 * Which engine runs a task. Never a question put to the person.
 *
 * Everything that takes audio in is ACE-Step only, because MiniMax refuses
 * referenceAudio, covers, stems and editing by name. That leaves one genuine
 * choice, plain text to music, and there it is a speed trade rather than a
 * model name: measured on this machine, ACE-Step turbo runs at 0.12 to 0.29
 * times the audio length and MiniMax at 4.37.
 */
/**
 * Which DiT to run. This is the quality axis and the desk used to ignore it: it
 * always loaded turbo-q4, the 4-bit 8-step variant, which the addon's own
 * benchmark doc calls the smallest and fastest and which the authors pair with
 * "sketching". `sft` is 50 steps and the only variant that supports CFG, and
 * the addon calls it the quality reference. Judging the model on turbo-q4 alone
 * was judging its draft mode.
 */
function pickDit (prefer, requested) {
  const have = state.models.acestep.dits || {}
  if (requested && have[requested]) return requested
  if (prefer === 'detailed') {
    if (have.sft) return 'sft'
    if (have['turbo-q8']) return 'turbo-q8'
  }
  if (have['turbo-q4']) return 'turbo-q4'
  return Object.keys(have)[0]
}

function engineFor (task, prefer) {
  const needsAudioIn = ['cover', 'repaint', 'extend', 'flow-edit'].includes(task)
  if (needsAudioIn) return 'acestep'
  if (task === 'surprise') return 'acestep'   // simpleMode is ACE-Step's LM stage
  if (prefer === 'minimax' && state.models.minimax.ready && state.models.minimax.supported) return 'minimax'
  return 'acestep'
}

const clients = new Set()
function push (event) {
  const line = `data: ${JSON.stringify(event)}\n\n`
  for (const res of clients) { try { res.write(line) } catch {} }
}

const short = () => crypto.randomBytes(6).toString('hex')

// Sound effects: the running clip (null when idle) and what the page may show about the engine.
let sfxRun = null
function publicSfx () {
  const s = sfxStatus(DIR)
  return s.ok ? { ok: true, seconds: SFX_SECONDS, quality: Object.keys(SFX_STEPS) } : { ok: false, reason: s.reason }
}

async function resolvePcmRef (ref) {
  if (!ref) return null
  if (ref.kind === 'library') {
    const item = state.library.find((l) => l.id === ref.id)
    if (!item) throw new Error(`no imported audio with id ${ref.id}`)
    return toEnginePcm(item.file, `lib-${item.id}`)
  }
  const take = state.takes.find((t) => t.id === ref.id)
  if (!take) throw new Error(`no take with id ${ref.id}`)
  const wav = (take.files || []).find((f) => f.format === 'wav')
  if (!wav) throw new Error('that take has no wav to read')
  return toEnginePcm(wav.file, `take-${take.id}`)
}

async function runOne (body) {
  if (state.job && state.job.status === 'running') throw new Error('a render is already running')

  const engineKey = body.engine === 'minimax' ? 'minimax' : 'acestep'
  const found = state.models[engineKey]
  if (!found.ready) throw new Error(`${engineKey} models are not on this machine: ${found.missing.join(', ')}`)
  if (engineKey === 'minimax' && !found.supported) throw new Error('MiniMax-Music3 is desktop only')
  if (engineKey === 'minimax' && body.mode !== 'compose') {
    // The addon throws for these; saying so here keeps the reason readable.
    throw new Error('MiniMax-Music3 does not support covers or audio editing. Switch to ACE-Step.')
  }

  const files = { ...found.files }
  if (engineKey === 'acestep') {
    const variant = found.dits[body.ditVariant] || Object.values(found.dits)[0]
    files.ditModel = variant.path
    const planner = (found.planners || {})[body.planner]
    if (planner) files.lmModel = planner.path
    if (body.mode === 'edit' && (body.operations || []).some((o) => o.type === 'flow-edit') && !variant.flowEdit) {
      throw new Error('Restyle needs the 8-step generator: set Quality to Fast.')
    }
  }

  const id = short()
  const job = {
    engine: engineKey,
    files,
    config: {
      useGPU: body.useGPU !== false,
      ...(body.threads ? { threads: Number(body.threads) } : {})
    },
    mode: body.mode || 'compose',
    caption: body.caption || '',
    opts: body.opts || {},
    operations: body.operations || [],
    formats: body.formats && body.formats.length ? body.formats : ['wav'],
    out: path.join(OUT, `take-${id}`)
  }
  if (body.reference) job.referencePcm = await resolvePcmRef(body.reference)
  if (body.source) job.sourcePcm = await resolvePcmRef(body.source)

  // Extending a track: there is no continuation API in the addon, and a repaint range
  // has to sit INSIDE the source. So the source grows first. Silence is appended to the
  // PCM, and the extend becomes a repaint of the new tail, which the engine fills with
  // material conditioned on the music before it.
  //
  // Measured on this machine before shipping it (7.44 s take extended to 15 s):
  // Balanced 0.5 and Conservative both fill the tail at -16.5 dBFS and leave the kept
  // part at its original -20.0 dBFS, with 246 of 64,582 sampled points changed by at
  // most 0.1 percent of full scale. Aggressive with strength 0 regenerates EVERYTHING
  // (124 percent full-scale deltas in the part that was supposed to be kept), which is
  // why the desk does not offer it here.
  if (job.mode === 'edit') {
    const extend = job.operations.find((o) => o.type === 'extend')
    if (extend) {
      if (!job.sourcePcm) throw new Error('extending needs a source track')
      const seconds = Math.max(0.5, Math.min(120, Number(extend.seconds) || 0))
      const srcBytes = fs.statSync(job.sourcePcm).size
      const srcSeconds = srcBytes / 4 / 2 / 48000
      const padded = path.join(PCM_DIR, `pad-${id}.f32le`)
      // Zeros written here rather than through ffmpeg: the sample count has to be exact,
      // and 48 kHz stereo float is 8 bytes per frame with nothing to interpret.
      const zeros = Buffer.alloc(Math.round(seconds * 48000) * 2 * 4)
      await fsp.writeFile(padded, Buffer.concat([await fsp.readFile(job.sourcePcm), zeros]))
      job.sourcePcm = padded
      job.operations = job.operations.map((o) => (o.type === 'extend'
        ? {
            type: 'repaint',
            caption: o.caption,
            lyrics: o.lyrics || '[Instrumental]',
            start: Math.max(0, srcSeconds - 0.04),  // one latent frame of overlap, so the seam is generated
            end: null,
            mode: o.mode === 'Conservative' ? 'Conservative' : 'Balanced',
            strength: o.strength === undefined ? 0.5 : Number(o.strength)
          }
        : o))
      job.extended = { seconds, from: Math.round(srcSeconds * 100) / 100, to: Math.round((srcSeconds + seconds) * 100) / 100 }
    }
  }

  const jobFile = path.join(OUT, `job-${id}.json`)
  await fsp.writeFile(jobFile, JSON.stringify(job, null, 2))

  const log = fs.openSync(path.join(OUT, 'engine.log'), 'a')
  fs.writeSync(log, `\n=== ${new Date().toISOString()} ${id} ${engineKey} ${job.mode} ===\n`)
  // stdout is the event channel, stderr is the noise channel. The Metal kernel
  // compiler writes 119 lines of model paths carrying a home directory, so stderr
  // is never forwarded to the browser.
  const child = spawn('bare', [path.join(DIR, 'engine', 'worker.cjs'), jobFile], {
    cwd: DIR,
    stdio: ['ignore', 'pipe', log]
  })

  state.job = {
    id,
    status: 'running',
    engine: engineKey,
    task: body.task || job.mode,
    variation: body.variation || null,
    mode: job.mode,
    caption: job.caption,
    startedAt: Date.now(),
    stage: null,
    step: 0,
    total: 0,
    loadMs: null,
    notes: []
  }
  // This run's own job record. With a queue, `state.job` may already hold the
  // NEXT variation by the time this child exits, and writing to it from here
  // marked a perfectly healthy render as failed.
  const myJob = state.job
  const isCurrent = () => state.job === myJob
  push({ t: 'job', job: state.job })

  let buffered = ''
  child.stdout.on('data', (chunk) => {
    buffered += chunk.toString()
    const lines = buffered.split('\n')
    buffered = lines.pop() || ''
    for (const line of lines) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.t === 'loaded') { myJob.loadMs = event.ms }
      else if (event.t === 'progress') { Object.assign(myJob, { stage: event.stage, step: event.step, total: event.total }) }
      else if (event.t === 'note') { myJob.notes.push(event.message) }
      else if (event.t === 'done') {
        // The engine exits while the take is still being finished here (fade, clean, convert):
        // that exit is the normal end, not a crash.
        myJob.finishing = true
        ;(async () => {
        const askedSeconds = body.task === 'compose' && engineKey === 'acestep' ? Number((body.sheet || {}).duration) || 0 : 0
        for (const f of event.files || []) { try { await fadeTail(f.file || f, askedSeconds) } catch {} }
        // Wish's quality guarantee: the master is cleaned before anyone hears
        // it or any conversion copies it.
        if (body.autoClean) {
          const wavFile = (event.files || []).find((f) => f.format === 'wav')
          if (wavFile) {
            try {
              await soundSafetyPass(wavFile.file)
              body.notes = (body.notes || []).concat('Sound safety pass: high end cleaned above 16 kHz, true peak under -1 dBTP.')
            } catch {}
          }
        }
        // The sheet's format picks decide what a take keeps. The engine always
        // renders the wav master (and, outside Wish, any engine-native extras);
        // whatever wanted format is still missing is made here by the system
        // ffmpeg from the master; a wav nobody asked for retires once the
        // conversions are done.
        if (Array.isArray(body.wantedFormats) && body.wantedFormats.length) {
          const files = event.files || []
          const wavFile = files.find((f) => f.format === 'wav')
          const codec = { mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'], m4a: ['-c:a', 'aac', '-b:a', '256k'], flac: ['-c:a', 'flac'] }
          for (const fmt of body.wantedFormats) {
            if (!wavFile || fmt === 'wav' || files.some((f) => f.format === fmt) || !codec[fmt]) continue
            const target = wavFile.file.replace(/\.wav$/, `.${fmt}`)
            try {
              await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavFile.file,
                ...codec[fmt], target])
              files.push({ format: fmt, file: target })
            } catch {}
          }
          if (wavFile && !body.wantedFormats.includes('wav') && files.length > 1) {
            try { fs.unlinkSync(wavFile.file) } catch {}
            event.files = files.filter((f) => f !== wavFile)
          } else {
            event.files = files
          }
        }
        const take = {
          id,
          engine: engineKey,
          task: body.task || job.mode,
          mode: job.mode,
          caption: job.caption,
          // The sheet that produced this take, so "more like this" has something
          // to start from and the person can see what was actually sent.
          sheet: body.sheet || null,
          notes: (body.notes || []).concat(myJob.notes),
          variation: body.variation || null,
          opts: job.opts,
          operations: job.operations,
          ditVariant: engineKey === 'acestep' ? (body.ditVariant || Object.keys(found.dits)[0]) : null,
          planner: engineKey === 'acestep' ? (body.planner || 'standard') : null,
          extended: job.extended || null,
          files: event.files,
          sampleRate: event.sampleRate,
          channels: event.channels,
          level: event.level,
          stats: event.stats,
          loadMs: myJob.loadMs,
          wallMs: Date.now() - myJob.startedAt,
          at: new Date().toISOString()
        }
        state.takes.unshift(take)
        // The take record goes to disk next to its audio. In memory only, the
        // list was wiped by every server restart while the wavs stayed behind,
        // orphaned: the app forgot renders the user could still hear.
        try { fs.writeFileSync(path.join(OUT, `take-${id}.json`), JSON.stringify(take)) } catch {}
        myJob.status = 'done'
        push({ t: 'take', take })
        if (isCurrent()) push({ t: 'job', job: state.job })
        drainQueue()
        })()
      } else if (event.t === 'error') {
        myJob.status = 'failed'
        myJob.error = event.message
        push({ t: 'failed', error: event.message })
        // A worker that reported an error must not stay alive holding the GPU while the next
        // render starts (addon 0.5.1 hung there for 10 minutes): it gets 5 s to exit by itself.
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) try { child.kill() } catch {} }, 5000)
        // A failed seed does not cancel the batch: the next one may well work.
        drainQueue()
      }
      if (isCurrent()) push({ t: 'job', job: state.job })
    }
  })

  child.on('exit', (code, signal) => {
    // Only ever judge OUR run. A late exit from the previous variation used to
    // land on the one now running and mark it failed.
    if (myJob.status === 'running' && !myJob.finishing) {
      myJob.status = signal ? 'cancelled' : 'failed'
      if (!myJob.error && !signal) myJob.error = `the engine exited with code ${code}, see out/engine.log`
      if (isCurrent()) push({ t: 'job', job: state.job })
      // Cancelling means cancelling the batch, not just this seed.
      if (signal) state.queue = []
      else drainQueue()
    }
    try { fs.closeSync(log) } catch {}
  })

  state.job.pid = child.pid
  return state.job
}

// ---------------------------------------------------------------------------
// Tasks, variations, and the queue
//
// The desk no longer asks which engine or which mode. It is given a TASK and a
// song sheet, works out the rest, and renders two to four seeds when asked
// because the ACE-Step authors say to: "Always generate 2-4 versions at once."
// At 0.12x on turbo-q4 three variations of a one-minute idea cost about twenty
// seconds of compute in total, so there is nothing to protect anyone from.
// ---------------------------------------------------------------------------

/** Turns a task-shaped request into the job body the worker already understands. */
function translateRequest (req) {
  const task = req.task || 'compose'
  const engine = engineFor(task, req.prefer === 'vocals' ? 'minimax' : req.prefer)
  const ditVariant = engine === 'acestep' ? pickDit(req.prefer, req.ditVariant) : null
  const sheet = req.sheet || {}
  const adv = req.advanced || {}
  const accepts = (key) => !state.caps || state.caps.accepts[engine][key] !== false

  const opts = {}
  const notes = []

  // Structure tags are rewritten for whichever engine is about to read them,
  // because the two published vocabularies are not the same and an unknown
  // bracket is a line the model may try to sing.
  let lyrics = sheet.instrumental ? '[Instrumental]' : (sheet.lyrics || '').trim() || '[Instrumental]'
  if (task !== 'surprise') {
    const t = translateTags(lyrics, engine)
    lyrics = t.lyrics
    for (const c of t.changes) {
      notes.push(c.to ? `${c.from} became ${c.to}${c.why ? `, ${c.why}` : ''}` : `dropped ${c.from}, ${c.why}`)
    }
  }

  // The caption, put in the shape the authors describe, with every change said
  // out loud. Both doors go through here: the expander writes one and the chips
  // build one, and neither is trusted to have got the rules right.
  let caption = (sheet.caption || '').trim()
  if (task !== 'surprise' && caption) {
    // Wish: nobody picked these words by hand, so the ones this engine turns into artefacts go
    // (the production rules in lib/caption.mjs). Craft keeps what the person typed.
    if (req.autoClean) {
      const safe = makeSoundSafe(caption, req.brief || '')
      caption = safe.caption
      for (const n of safe.notes) notes.push(n)
    }
    const fixed = conformCaption(caption, { instrumental: !!sheet.instrumental })
    caption = fixed.caption
    for (const n of fixed.notes) notes.push(n)
  }

  const mode = task === 'cover' ? 'cover'
    : ['repaint', 'extend', 'flow-edit'].includes(task) ? 'edit'
      : 'compose'

  if (task === 'surprise') {
    // The engine's own LM writes the caption, the lyrics and every unset field.
    // Duration used to be overridden by simpleMode (asked 8 s, got 28.2 s);
    // sent again since 0.3.3 so the measurement can be repeated - see the
    // surprise length test in the work log.
    opts.simpleMode = true
    opts.lmPhase1 = true
    if (Number(sheet.duration)) opts.duration = Number(sheet.duration)
    if (sheet.instrumental) opts.lyrics = '[Instrumental]'
  } else if (mode !== 'edit') {
    opts.lyrics = lyrics
    if (task === 'compose' && sheet.duration) {
      opts.duration = Number(sheet.duration)
      // ACE-Step ends its music early and pads the rest with silence, worst on short lengths:
      // asked 10 s, the music lasted 3.5 to 7.5 s; asked 30 s, 17.5 to 26 s (18 renders, 2026-10-28);
      // at 90 to 180 s it lost 1 to 6 s. So the engine is asked for more (x1.5 up to 15 s, easing to
      // x1.05 at 90 s), fadeTail() trims the silence, and anything past 1.15 times the length asked
      // is cut with a fade. The sheet keeps the length the person asked for.
      if (engine === 'acestep') {
        const asked = opts.duration
        const factor = asked <= 15 ? 1.5 : asked >= 90 ? 1.05 : 1.5 - 0.45 * (asked - 15) / 75
        opts.duration = Math.min(600, Math.round(asked * factor))
        if (opts.duration > asked) notes.push(`Asked the engine for ${opts.duration} s to get ${asked} s of music: it ends early and pads the rest with silence.`)
      }
    }
    // A cover keeps the song's own tempo, key and metre (the worker reads them from the source):
    // the codes it renders were written at that tempo, and a sheet value would fight them.
    if (task !== 'cover') {
      if (accepts('bpm') && Number(sheet.bpm)) opts.bpm = Number(sheet.bpm)
      if (accepts('keyscale') && sheet.keyscale) opts.keyscale = sheet.keyscale
      if (accepts('timesignature') && sheet.timesignature) opts.timesignature = sheet.timesignature
    }
    if (accepts('vocalLanguage') && sheet.vocalLanguage) opts.vocalLanguage = sheet.vocalLanguage
  }

  // A cover (mode 'cover') is a re-arrangement: the worker understands the source and renders its
  // semantic codes with this caption (engine/worker.cjs). The engine's own cover-nofsq task handed
  // the source back, and its lego stems did too, so neither is offered (2026-10-28).

  // Advanced, only what this engine accepts, only when actually set.
  if (adv.normalizeLoudness === false && accepts('normalizeLoudness')) opts.normalizeLoudness = false
  if (Number(adv.guidanceScale) && accepts('guidanceScale')) opts.guidanceScale = Number(adv.guidanceScale)
  else if ((ACESTEP_DITS[ditVariant] || {}).cfg && accepts('guidanceScale')) {
    // The authors: CFG is only functional on base and sft, and the default is
    // 7.0. On turbo it is fixed at 1 and setting it does nothing.
    opts.guidanceScale = 7
  }
  if (Number(adv.inferenceSteps) && accepts('inferenceSteps')) opts.inferenceSteps = Number(adv.inferenceSteps)
  if (Number(adv.cfgScale) && accepts('cfgScale')) opts.cfgScale = Number(adv.cfgScale)
  if (Number(adv.lmTemperature) && accepts('lmTemperature')) opts.lmTemperature = Number(adv.lmTemperature)
  if (Number(adv.lmTopP) && accepts('lmTopP')) opts.lmTopP = Number(adv.lmTopP)
  if (adv.augment && accepts('augmentCaptionWithMetadata')) opts.augmentCaptionWithMetadata = true
  if (adv.dcw && accepts('dcwEnabled')) {
    // 0.05 and 0.02 are the engine's own defaults. The old UI defaulted these
    // sliders to 1.00, so ticking the box applied twenty and fifty times the
    // official correction.
    opts.dcwEnabled = true
    opts.dcwScaler = adv.dcwScaler === undefined ? 0.05 : Number(adv.dcwScaler)
    opts.dcwHighScaler = adv.dcwHighScaler === undefined ? 0.02 : Number(adv.dcwHighScaler)
  }

  const operations = []
  if (task === 'repaint') {
    operations.push({
      type: 'repaint',
      caption: req.op.caption || sheet.caption,
      lyrics: req.op.lyrics || '[Instrumental]',
      start: Number(req.op.start),
      end: req.op.end === null || req.op.end === undefined || req.op.end === '' ? null : Number(req.op.end),
      mode: req.op.mode || 'Balanced',
      strength: req.op.strength === undefined ? 0.5 : Number(req.op.strength)
    })
  } else if (task === 'extend') {
    operations.push({
      type: 'extend',
      seconds: Number(req.op.seconds) || 8,
      caption: req.op.caption || sheet.caption,
      lyrics: req.op.lyrics || '[Instrumental]',
      mode: req.op.mode || 'Balanced',
      strength: req.op.strength === undefined ? 0.5 : Number(req.op.strength)
    })
  } else if (task === 'flow-edit') {
    operations.push({
      type: 'flow-edit',
      fromCaption: req.op.fromCaption || sheet.caption,
      fromLyrics: req.op.fromLyrics || '[Instrumental]',
      toCaption: req.op.toCaption,
      toLyrics: req.op.toLyrics || '[Instrumental]',
      nMin: req.op.nMin,
      nMax: req.op.nMax,
      nAvg: req.op.nAvg
    })
  }

  const wanted = (req.formats && req.formats.length ? req.formats : ['wav']).slice(0, 3)
  // Wish cleans the wav master in place after the render, so the extras are
  // converted from the cleaned master here rather than rendered dirty by the
  // engine alongside it.
  const autoClean = req.autoClean === true
  const formats = (autoClean ? ['wav'] : ['wav'].concat(wanted.filter((f) => f !== 'wav' && f !== 'mp3')))
    .filter((f) => !state.caps || state.caps.formats.includes(f))

  return {
    autoClean,
    task,
    engine,
    mode,
    caption: task === 'surprise' ? (req.brief || '').trim() : caption,
    opts,
    operations,
    formats,
    ditVariant,
    planner: engine === 'acestep' && ['standard', 'large'].includes(req.planner) ? req.planner : 'standard',
    useGPU: req.useGPU !== false,
    source: req.source,
    reference: req.reference,
    sheet,
    notes,
    wantedFormats: wanted
  }
}

/**
 * Queues one to four renders of the same request, each with its own seed, and
 * starts the first. One engine process at a time, because two at once on a
 * 39 GB machine is how you meet the out-of-memory killer.
 */
async function startRender (req) {
  if (state.job && state.job.status === 'running') throw new Error('a render is already running')
  const base = translateRequest(req)
  const count = Math.max(1, Math.min(4, Number(req.variations) || 1))
  const firstSeed = Number.isFinite(Number(req.seed)) ? Number(req.seed) : Math.floor(Math.random() * 1e9)

  state.queue = []
  for (let i = 0; i < count; i++) {
    const body = { ...base, opts: { ...base.opts, seed: firstSeed + i } }
    body.variation = { index: i + 1, of: count }
    state.queue.push(body)
  }
  const first = state.queue.shift()
  const job = await runOne(first)
  push({ t: 'queue', pending: state.queue.length })
  return job
}

/** Called when a render ends, whatever the reason. */
function drainQueue () {
  if (!state.queue.length) return
  const next = state.queue.shift()
  push({ t: 'queue', pending: state.queue.length })
  runOne(next).catch((e) => {
    state.queue = []
    push({ t: 'failed', error: e.message })
  })
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.wav': 'audio/wav', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.opus': 'audio/opus', '.ogg': 'audio/ogg', '.aiff': 'audio/aiff', '.caf': 'audio/x-caf',
  '.ac3': 'audio/ac3', '.wma': 'audio/x-ms-wma', '.mp2': 'audio/mpeg', '.pcm': 'audio/L16',
  '.json': 'application/json', '.mp3': 'audio/mpeg', '.png': 'image/png'
}

const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'Content-Type': type })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

function sendFile (req, res, file) {
  let stat
  try { stat = fs.statSync(file) } catch { return send(res, 404, { error: 'not found' }) }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
  // Range support, because an <audio> element seeking a 30 MB wav asks for one.
  const range = req.headers.range
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range)
    const start = m && m[1] ? Number(m[1]) : 0
    const end = m && m[2] ? Number(m[2]) : stat.size - 1
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1
    })
    return fs.createReadStream(file, { start, end }).pipe(res)
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' })
  fs.createReadStream(file).pipe(res)
}

const readBody = (req, limit = 1 << 28) => new Promise((resolve, reject) => {
  const parts = []
  let size = 0
  req.on('data', (c) => {
    size += c.length
    if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
    parts.push(c)
  })
  req.on('end', () => resolve(Buffer.concat(parts)))
  req.on('error', reject)
})

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  try {
    if (url.pathname === '/api/state') {
      return send(res, 200, {
        models: state.models,
        library: state.library,
        guide: publicGuide(readGuide()),
        voices: publicVoices(),
        takes: state.takes,
        job: state.job,
        pending: state.queue.length,
        caps: state.caps,
        writer: state.writer,
        download: state.download,
        // The vocabulary lives on the server so there is one copy of it, and so
        // the tag lists the UI offers are the ones the translator knows about.
        vocab: { starters: STARTERS, chips: CHIPS, keys: KEYS, timeSignatures: TIME_SIGNATURES,
          languages: LANGUAGES, commonFormats: COMMON_FORMATS,
          sections: SECTIONS, colourTags: COLOUR_TAGS, tagTarget: TAG_TARGET },
        machine: { platform: process.platform, arch: process.arch, cpus: os.cpus().length, ramGB: Math.round(os.totalmem() / 1e9) },
        sfx: { ...publicSfx(), busy: !!sfxRun }
      })
    }

    // A sound effect (MOSS-SoundEffect v2): one clip into the Library. One at a time; it runs
    // next to a music render if one is going, which the 3.5 GB model leaves room for on 32 GB+.
    if (url.pathname === '/api/sfx' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      const text = String(body.text || '').trim().slice(0, 1000)
      if (!text) return send(res, 400, { error: 'describe the sound first' })
      const status = sfxStatus(DIR)
      if (!status.ok) return send(res, 400, { error: status.reason })
      if (sfxRun) return send(res, 409, { error: 'a sound is already being made' })
      const steps = SFX_STEPS[body.quality] || SFX_STEPS.standard
      const seconds = SFX_SECONDS.includes(Number(body.seconds)) ? Number(body.seconds) : 8
      const avoid = String(body.avoid || '').trim().slice(0, 300)
      const seed = Number.isInteger(body.seed) ? body.seed : Math.floor(Math.random() * 2 ** 31)
      const id = short()
      const slug = text.slice(0, 28).replace(/[^\w ]+/g, '').trim().replace(/\s+/g, '_') || 'sound'
      const file = path.join(LIB, `${id}-sfx-${slug}.wav`)
      fs.mkdirSync(LIB, { recursive: true })
      const log = fs.createWriteStream(path.join(OUT, 'engine.log'), { flags: 'a' })
      sfxRun = { id, text, steps, seconds, startedAt: Date.now(), kill: null }
      push({ t: 'sfx', state: 'running', id, text, steps, seconds })
      try {
        const r = await makeSound(DIR, { prompt: text, seconds, steps, seed, ...(avoid ? { negativePrompt: avoid } : {}) }, file, log, (k) => { if (sfxRun) sfxRun.kill = k })
        // MOSS does not normalize: a crowd came out at 0.0 dBFS true peak, which clips as soon as
        // it is mixed into a song, and a crackle at -43 LUFS that nobody could hear. Quiet sounds
        // are lifted to -20 LUFS. Ceiling first (under -1 dBTP, the music's own), then the lift,
        // whose limiter shaves the clicks, then the ceiling again: a crackle with one click over
        // 0 dBFS otherwise had the whole sound pulled down to -22 LUFS for that one click.
        await soundSafetyPass(file, { lowpass: false })
        if (await liftQuietSound(file)) await soundSafetyPass(file, { lowpass: false })
        const info = await probe(file)
        const item = { id, name: `sfx-${slug}.wav`, file, bytes: fs.statSync(file).size, ...info, engineReady: true,
          kind: 'sfx', prompt: text, avoid, steps, seed, ms: Math.round(r.ms), at: new Date().toISOString() }
        state.library.unshift(item)
        try {
          fs.mkdirSync(path.join(LIB, '.meta'), { recursive: true })
          fs.writeFileSync(path.join(LIB, '.meta', `${id}.json`), JSON.stringify({ kind: 'sfx', prompt: text, avoid, steps, seed, ms: item.ms }))
        } catch {}
        push({ t: 'library', item })
        push({ t: 'sfx', state: 'done', id })
        return send(res, 200, { item })
      } catch (e) {
        try { fs.rmSync(file, { force: true }) } catch {}
        push({ t: 'sfx', state: 'failed', id, error: e.message })
        return send(res, 500, { error: e.message })
      } finally {
        sfxRun = null
        log.end()
      }
    }
    // The composer's mixdown: up to 16 clips (takes, sounds, voices, uploads), each placed at a
    // start time with a gain, summed without normalisation and brought under -1 dBTP. The mix
    // lands in the Library, so it can be played, exported, covered or mixed again.
    if (url.pathname === '/api/mix' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      const clips = []
      for (const c of (Array.isArray(body.clips) ? body.clips : []).slice(0, 16)) {
        if (!c || c.mute) continue
        let file = null
        if (c.kind === 'take') {
          const t = state.takes.find((x) => x.id === c.id)
          const f = t && ((t.files || []).find((x) => x.format === 'wav') || (t.files || [])[0])
          file = f && (f.file || f)
        } else if (c.kind === 'library') {
          const l = state.library.find((x) => x.id === c.id)
          file = l && l.file
        }
        if (!file || !fs.existsSync(file)) return send(res, 400, { error: `a clip is gone: ${c.kind} ${c.id}` })
        const start = Math.max(0, Math.min(600, Number(c.start) || 0))
        const gain = Math.max(-30, Math.min(12, Number(c.gain) || 0))
        clips.push({ file, start, gain })
      }
      if (!clips.length) return send(res, 400, { error: 'add at least one track that is not muted' })
      const id = short()
      fs.mkdirSync(LIB, { recursive: true })
      const name = `mix-${String(body.name || 'arrangement').slice(0, 28).replace(/[^\w ]+/g, '').trim().replace(/\s+/g, '_') || 'arrangement'}.wav`
      const file = path.join(LIB, `${id}-${name}`)
      const inputs = clips.flatMap((c) => ['-i', c.file])
      const chains = clips.map((c, i) => `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${c.gain}dB,adelay=${Math.round(c.start * 1000)}:all=1[a${i}]`)
      const graph = `${chains.join(';')};${clips.map((_, i) => `[a${i}]`).join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0[m]`
      try {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', graph, '-map', '[m]', '-c:a', 'pcm_s16le', '-ar', '48000', file])
        await soundSafetyPass(file, { lowpass: false })
      } catch (e) {
        try { fs.unlinkSync(file) } catch {}
        return send(res, 500, { error: e.message })
      }
      const info = await probe(file)
      const item = { id, name, file, bytes: fs.statSync(file).size, ...info, engineReady: true, kind: 'mix', tracks: clips.length, at: new Date().toISOString() }
      try {
        fs.mkdirSync(path.join(LIB, '.meta'), { recursive: true })
        fs.writeFileSync(path.join(LIB, '.meta', `${id}.json`), JSON.stringify({ kind: 'mix', tracks: clips.length, clips: body.clips }))
      } catch {}
      state.library.unshift(item)
      push({ t: 'library', item })
      return send(res, 200, { item })
    }

    if (url.pathname === '/api/sfx/cancel' && req.method === 'POST') {
      if (sfxRun && sfxRun.kill) sfxRun.kill()
      return send(res, 200, { ok: true })
    }

    // The brief expander. Fields already edited are sent as `keep` and come back
    // untouched, which is what lets one sheet serve both the person who types a
    // paragraph and the person who knows they want 76 BPM in A minor.
    if (url.pathname === '/api/sheet' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      if (!state.writer.available) return send(res, 400, { error: `the brief expander is off: ${state.writer.why}` })
      const brief = String(body.brief || '').trim()
      if (!brief) return send(res, 400, { error: 'write a brief first' })
      try {
        const g = readGuide()
        const sheet = await writer.expand(brief, body.keep || {}, g ? g.text : '')
        return send(res, 200, { sheet })
      } catch (e) {
        return send(res, 500, { error: e.message })
      }
    }

    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(': connected\n\n')
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }

    if (url.pathname === '/api/models/catalogue') {
      return send(res, 200, await modelCatalogue())
    }

    if (url.pathname === '/api/models/download' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      const keys = Array.isArray(body.keys) ? body.keys : []
      if (!keys.length) return send(res, 400, { error: 'nothing to download' })
      try {
        return send(res, 200, await fetchModels(keys))
      } catch (e) {
        return send(res, 400, { error: e.message })
      }
    }

    if (url.pathname === '/api/models' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      // A folder path, typed by the person who owns the weights. MiniMax-Music3 is
      // not ours to distribute, so this field is the whole licence story in the UI.
      if (body.mm3Dir) mm3Dir = body.mm3Dir.replace(/^~(?=\/|$)/, os.homedir())
      state.models = discover()
      return send(res, 200, { models: state.models })
    }

    if (url.pathname === '/api/import' && req.method === 'POST') {
      const name = (req.headers['x-filename'] || 'import.wav').toString().replace(/[^\w.\-]+/g, '_')
      const bytes = await readBody(req)
      if (!bytes.length) return send(res, 400, { error: 'empty upload' })
      const id = short()
      const file = path.join(LIB, `${id}-${name}`)
      await fsp.writeFile(file, bytes)
      const info = await probe(file)
      const item = { id, name, file, bytes: bytes.length, ...info, at: new Date().toISOString() }
      // Converted now rather than at render time, so a bad import fails while the
      // person is still looking at the file they picked.
      try {
        await toEnginePcm(file, `lib-${id}`)
        item.engineReady = true
      } catch (e) {
        item.engineReady = false
        item.error = e.message
      }
      state.library.unshift(item)
      push({ t: 'library', item })
      return send(res, 200, { item })
    }

    if (url.pathname === '/api/render' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      const job = await startRender(body)
      return send(res, 200, { ok: true, job })
    }

    if (url.pathname === '/api/cancel' && req.method === 'POST') {
      if (state.job && state.job.status === 'running' && state.job.pid) {
        try { process.kill(state.job.pid, 'SIGKILL') } catch {}
        return send(res, 200, { ok: true })
      }
      return send(res, 200, { ok: false, error: 'nothing is running' })
    }

    // Text to speech. The utterance lands in the library as a wav, where the
    // desk already knows how to play it, use it as a reference and delete it.
    if (url.pathname === '/api/speak' && req.method === 'POST') {
      const { text, voice, language } = JSON.parse((await readBody(req)).toString() || '{}')
      if (!text || !String(text).trim()) return send(res, 400, { error: 'write the words first' })
      let spoken
      if (String(voice || '').startsWith('custom:')) {
        const v = readVoices().find((x) => x.id === String(voice).slice(7))
        if (!v) return send(res, 404, { error: 'that voice is gone from voices/' })
        spoken = await speaker.speakCloned(String(text).trim(), v.file, v.transcript)
      } else {
        spoken = await speaker.speak(String(text).trim(), voice || 'M1', language || 'en')
      }
      const id = short()
      const slug = String(text).trim().slice(0, 28).replace(/[^\w ]+/g, '').trim().replace(/\s+/g, '_') || 'speech'
      const file = path.join(LIB, `${id}-vo-${slug}.wav`)
      await new Promise((resolve, reject) => {
        const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
          '-f', 's16le', '-ar', String(spoken.sampleRate), '-ac', '1', '-i', 'pipe:0', file])
        p.on('exit', (c) => c === 0 ? resolve() : reject(new Error('could not write the wav')))
        p.on('error', reject)
        p.stdin.write(Buffer.from(spoken.pcm.buffer))
        p.stdin.end()
      })
      const info = await probe(file)
      const item = {
        id, name: `vo-${slug}.wav`, file, bytes: fs.statSync(file).size, ...info,
        engineReady: true, voice: voice || 'M1', at: new Date().toISOString()
      }
      state.library.unshift(item)
      push({ t: 'library', item })
      return send(res, 200, { item })
    }

    // A new voice: the reference audio arrives as raw bytes, its name and the
    // words it says in headers. ffmpeg conforms it to mono 44.1 kHz wav so the
    // cloning encoder always reads the same shape.
    // The prompt adapter: same writing model, stricter job. The UI diffs the
    // answer against the brief so the person sees what changed and learns.
    if (url.pathname === '/api/adapt' && req.method === 'POST') {
      const { brief } = JSON.parse((await readBody(req)).toString() || '{}')
      if (!state.writer.available) return send(res, 400, { error: `the writing model is off: ${state.writer.why}` })
      if (!brief || !String(brief).trim()) return send(res, 400, { error: 'write the idea first' })
      try {
        const adapted = await writer.adapt(String(brief).trim())
        return send(res, 200, { adapted })
      } catch (e) {
        return send(res, 500, { error: e.message })
      }
    }

    if (url.pathname === '/api/voices' && req.method === 'POST') {
      const name = decodeURIComponent((req.headers['x-voice-name'] || '').toString()).trim()
      const transcript = decodeURIComponent((req.headers['x-transcript'] || '').toString()).trim()
      if (!name) return send(res, 400, { error: 'name the voice first' })
      if (!transcript) return send(res, 400, { error: 'the engine needs the words the recording says' })
      const bytes = await readBody(req)
      if (!bytes.length) return send(res, 400, { error: 'empty recording' })
      const id = short()
      const raw = path.join(VOICES_DIR, `${id}.upload`)
      await fsp.writeFile(raw, bytes)
      const file = path.join(VOICES_DIR, `${id}.wav`)
      try {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw,
          '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', file])
      } catch (e) {
        try { fs.unlinkSync(raw) } catch {}
        return send(res, 400, { error: `that recording will not decode: ${e.message}` })
      }
      try { fs.unlinkSync(raw) } catch {}
      const info = await probe(file)
      if (info.seconds && info.seconds < 3) {
        try { fs.unlinkSync(file) } catch {}
        return send(res, 400, { error: 'that recording is under 3 seconds; the clone needs more voice to learn from' })
      }
      const voiceRec = { id, name, transcript, file, seconds: info.seconds, at: new Date().toISOString() }
      fs.writeFileSync(path.join(VOICES_DIR, `${id}.json`), JSON.stringify(voiceRec))
      push({ t: 'voices', voices: publicVoices() })
      return send(res, 200, { voice: voiceRec })
    }

    if (url.pathname === '/api/voices/delete' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString() || '{}')
      for (const ext of ['.wav', '.json']) { try { fs.unlinkSync(path.join(VOICES_DIR, `${id}${ext}`)) } catch {} }
      push({ t: 'voices', voices: publicVoices() })
      return send(res, 200, { ok: true })
    }

    if (url.pathname === '/api/guide' && req.method === 'POST') {
      const name = (req.headers['x-filename'] || 'guide.md').toString().replace(/[^\w.\-]+/g, '_')
      const bytes = await readBody(req)
      if (!bytes.length) return send(res, 400, { error: 'empty file' })
      if (bytes.length > 512 * 1024) return send(res, 400, { error: 'that guide is over 512 KB, which no writing model will read' })
      for (const n of fs.readdirSync(GUIDE_DIR)) { try { fs.unlinkSync(path.join(GUIDE_DIR, n)) } catch {} }
      await fsp.writeFile(path.join(GUIDE_DIR, name), bytes)
      const guide = publicGuide(readGuide())
      push({ t: 'guide', guide })
      return send(res, 200, { guide })
    }

    if (url.pathname === '/api/guide/delete' && req.method === 'POST') {
      for (const n of fs.readdirSync(GUIDE_DIR)) { try { fs.unlinkSync(path.join(GUIDE_DIR, n)) } catch {} }
      push({ t: 'guide', guide: null })
      return send(res, 200, { ok: true })
    }

    if (url.pathname === '/api/library/delete' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString() || '{}')
      const i = state.library.findIndex((l) => l.id === id)
      if (i < 0) return send(res, 404, { error: 'not in the library' })
      const item = state.library[i]
      try { fs.unlinkSync(item.file) } catch {}
      try { fs.unlinkSync(path.join(PCM_DIR, `lib-${id}.f32le`)) } catch {}
      try { fs.unlinkSync(path.join(LIB, '.meta', `${id}.json`)) } catch {}
      state.library.splice(i, 1)
      push({ t: 'library:removed', id })
      return send(res, 200, { ok: true })
    }

    // The sound quality check. Measures the wav, renders a cleaned candidate
    // (high end filtered above ACE-Step's 16 kHz content ceiling, level trimmed
    // until the true peak clears -1 dBTP) and reports both sets of numbers.
    // Nothing is replaced until /api/takes/qc/apply says how.
    if (url.pathname === '/api/takes/qc' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString() || '{}')
      const take = state.takes.find((t) => t.id === id)
      const wav = take && ((take.files || []).find((f) => f.format === 'wav') || (take.files || [])[0])
      if (!wav) return send(res, 404, { error: 'that take has no audio to check' })
      const before = await measureLoudness(wav.file)
      const candidate = path.join(OUT, `take-${id}.qc.wav`)
      // The lowpass can RAISE the true peak through ringing, so the trim is
      // checked against the candidate and corrected once if the peak still
      // rides above -1 dBTP.
      let gain = before.peak !== null && before.peak > -1
        ? -(Math.round((before.peak + 1.1) * 10) / 10)
        : 0
      let after
      for (let pass = 0; pass < 2; pass++) {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', wav.file,
          '-af', `lowpass=f=16000:p=2${gain ? `,volume=${gain}dB` : ''}`,
          '-ar', '48000', candidate])
        after = await measureLoudness(candidate)
        if (after.peak === null || after.peak <= -1) break
        gain -= Math.round((after.peak + 1.1) * 10) / 10
      }
      return send(res, 200, { before, after, gainDb: gain })
    }

    if (url.pathname === '/api/takes/qc/apply' && req.method === 'POST') {
      const { id, mode } = JSON.parse((await readBody(req)).toString() || '{}')
      const take = state.takes.find((t) => t.id === id)
      const wav = take && ((take.files || []).find((f) => f.format === 'wav') || (take.files || [])[0])
      const candidate = path.join(OUT, `take-${id}.qc.wav`)
      if (!wav || !fs.existsSync(candidate)) return send(res, 404, { error: 'run the check first' })
      if (mode === 'replace') {
        if (path.extname(wav.file) !== '.wav') {
          // The candidate is a wav; the stored take may not be. Convert over.
          await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', candidate, wav.file])
          try { fs.unlinkSync(candidate) } catch {}
        } else {
          await fsp.rename(candidate, wav.file)
        }
        try { fs.unlinkSync(path.join(PCM_DIR, `take-${id}.f32le`)) } catch {}
        take.at = new Date().toISOString()
        take.notes = (take.notes || []).concat('Sound quality pass: high end cleaned above 16 kHz, peak brought under -1 dBTP.')
        try { fs.writeFileSync(path.join(OUT, `take-${id}.json`), JSON.stringify(take)) } catch {}
        push({ t: 'take:updated', take })
        return send(res, 200, { ok: true, take })
      }
      const newId = short()
      const file = path.join(OUT, `take-${newId}.wav`)
      await fsp.rename(candidate, file)
      const copy = {
        ...take,
        id: newId,
        caption: take.caption,
        files: [{ format: 'wav', file }],
        notes: ['Sound quality pass of take ' + id.slice(0, 6) + ': high end cleaned above 16 kHz, peak brought under -1 dBTP.'],
        variation: null,
        at: new Date().toISOString()
      }
      state.takes.unshift(copy)
      try { fs.writeFileSync(path.join(OUT, `take-${newId}.json`), JSON.stringify(copy)) } catch {}
      push({ t: 'take', take: copy })
      return send(res, 200, { ok: true, take: copy })
    }

    if (url.pathname === '/api/takes/delete' && req.method === 'POST') {
      const { id } = JSON.parse((await readBody(req)).toString() || '{}')
      const i = state.takes.findIndex((t) => t.id === id)
      if (i < 0) return send(res, 404, { error: 'no such take' })
      const take = state.takes[i]
      for (const f of take.files || []) { try { fs.unlinkSync(f.file || f) } catch {} }
      for (const name of [`take-${id}.json`, `job-${id}.json`, `take-${id}.qc.wav`]) {
        try { fs.unlinkSync(path.join(OUT, name)) } catch {}
      }
      try { fs.unlinkSync(path.join(PCM_DIR, `take-${id}.f32le`)) } catch {}
      state.takes.splice(i, 1)
      push({ t: 'take:removed', id })
      return send(res, 200, { ok: true })
    }

    // On-demand export: the wav master converted to the asked format by the
    // system ffmpeg (which, unlike the engine's, carries mp3). The file is
    // built fresh, streamed, and left in out/exports for cheap re-asks.
    if (url.pathname === '/api/export' && req.method === 'GET') {
      const id = url.searchParams.get('id') || ''
      const fmt = (url.searchParams.get('fmt') || '').toLowerCase()
      const EXPORTS = {
        wav: ['-c:a', 'pcm_s16le'],
        flac: ['-c:a', 'flac'],
        m4a: ['-c:a', 'aac', '-b:a', '256k'],
        mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'],
        aiff: ['-c:a', 'pcm_s16be'],
        alac: ['-c:a', 'alac'],
        caf: ['-c:a', 'pcm_s16le'],
        aac: ['-c:a', 'aac', '-b:a', '256k', '-f', 'adts'],
        opus: ['-c:a', 'libopus', '-b:a', '160k'],
        ogg: ['-c:a', 'libvorbis', '-q:a', '6'],
        ac3: ['-c:a', 'ac3', '-b:a', '384k'],
        wma: ['-c:a', 'wmav2', '-b:a', '256k'],
        mp2: ['-c:a', 'mp2', '-b:a', '320k'],
        pcm: ['-f', 's16le', '-c:a', 'pcm_s16le']
      }
      if (!EXPORTS[fmt]) return send(res, 400, { error: `no exporter for .${fmt}` })
      // Takes and library items (imports, spoken voice-overs) export alike.
      let source = null
      if (url.searchParams.get('src') === 'library') {
        const item = state.library.find((l) => l.id === id)
        if (item) source = item.file
      } else {
        const take = state.takes.find((t) => t.id === id)
        const master = take && ((take.files || []).find((f) => f.format === 'wav') || (take.files || [])[0])
        if (master) source = master.file
      }
      if (!source) return send(res, 404, { error: 'nothing to export from under that id' })
      const dir = path.join(OUT, 'exports')
      fs.mkdirSync(dir, { recursive: true })
      const out = path.join(dir, `exp-${id}.${fmt}`)
      if (!fs.existsSync(out) || fs.statSync(out).mtime < fs.statSync(source).mtime) {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, ...EXPORTS[fmt], out])
      }
      res.setHeader('content-disposition', `attachment; filename="${id.slice(0, 6)}.${fmt}"`)
      return sendFile(req, res, out)
    }

    if (url.pathname.startsWith('/api/audio/')) {
      // Only ever from out/ or library/, and only a basename: a path from the client
      // is a path an attacker can write, so it never reaches the filesystem intact.
      const [, , , which, ...rest] = url.pathname.split('/')
      const base = which === 'library' ? LIB : OUT
      const file = path.join(base, path.basename(decodeURIComponent(rest.join('/'))))
      return sendFile(req, res, file)
    }

    // Static UI
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    const file = path.join(DIR, 'public', path.normalize(rel).replace(/^(\.\.[/\\])+/, ''))
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(req, res, file)
    return send(res, 404, { error: 'not found' })
  } catch (e) {
    return send(res, 500, { error: e.message })
  }
})

server.listen(PORT, process.env.HOST || '127.0.0.1', async () => {
  const m = state.models
  console.log(`\nQVAC Music Studio Demo  http://localhost:${PORT}`)
  console.log(`  MiniMax-Music3  ${m.minimax.ready ? `ready, ${(m.minimax.bytes / 1e9).toFixed(1)} GB in ${m.minimax.dir}` : `not found (${m.minimax.missing.join(', ')})`}`)
  console.log(`  ACE-Step 1.5    ${m.acestep.ready ? `ready, DiT variants: ${Object.keys(m.acestep.dits).join(', ')}` : `not found (${m.acestep.missing.join(', ')})`}`)

  // Learn the expected sizes before anything trusts a filename, then look again.
  try {
    const sdk = await import('@qvac/sdk')
    for (const constant of Object.values(FETCHABLE)) {
      const e = sdk[constant]
      if (e && e.modelId && e.expectedSize) EXPECTED[e.modelId] = e.expectedSize
    }
    const w = sdk[WRITER_CONSTANT]
    if (w && w.modelId && w.expectedSize) EXPECTED[w.modelId] = w.expectedSize
    state.models = discover()
  } catch { /* no SDK, fall back to matching on the name alone */ }

  state.caps = await readCaps()
  if (state.caps) {
    const refuses = (e) => Object.entries(state.caps.accepts[e]).filter(([, v]) => !v).length
    console.log(`  capabilities    read from addon ${state.caps.addonVersion}: acestep refuses ${refuses('acestep')} options, minimax ${refuses('minimax')}`)
  } else {
    console.log('  capabilities    could not be read, every control is offered and the engine decides')
  }

  let cached = []
  try { cached = fs.readdirSync(QVAC_MODELS) } catch {}
  state.writer = await writer.probe(cached)
  console.log(`  brief expander  ${state.writer.available ? `${state.writer.model}, already on disk` : `off (${state.writer.why})`}`)
  push({ t: 'ready', caps: state.caps, writer: state.writer })
  console.log('  engine stderr goes to out/engine.log\n')

  state.library = await restoreLibrary()
  for (const item of state.library) push({ t: 'library', item })
})
