// Sound effects: MOSS-SoundEffect v2 (OpenMOSS) through `@qvac/tts-ggml` 0.11+, one short Bare
// process per clip (engine/sfx.cjs). The SDK 0.21 bundles tts-ggml 0.10, which has no sound-effect
// engine, so the desk depends on the addon directly.
//
// The model is 3.5 GB. It is found where the QVAC registry caches it (<hash>_moss-sfx-v2-q8_0.gguf)
// or in ~/.qvac/models/openmoss/. Measured on an M5 Max: 25 steps ~24 s, 50 ~48 s, 100 ~98 s per
// clip, whatever the length (cost is per step, not per second).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const CACHE = path.join(os.homedir(), '.qvac', 'models')
const MODEL = 'moss-sfx-v2-q8_0.gguf'
export const SFX_STEPS = { fast: 25, standard: 50, best: 100 }
export const SFX_SECONDS = [4, 8, 15, 30]

function findPackage (name, ...from) {
  for (const start of from) {
    for (let d = start; ; d = path.dirname(d)) {
      const p = path.join(d, 'node_modules', name)
      if (fs.existsSync(path.join(p, 'package.json'))) return p
      if (path.dirname(d) === d) break
    }
  }
  return null
}

/** The model file, or null. */
export function sfxModel () {
  try {
    const hit = fs.readdirSync(CACHE).find((f) => f.endsWith('_' + MODEL))
    if (hit) return path.join(CACHE, hit)
  } catch {}
  const local = path.join(CACHE, 'openmoss', MODEL)
  return fs.existsSync(local) ? local : null
}

/** Is the sound engine usable here, and if not, why (for the UI). */
export function sfxStatus (dir) {
  const pkg = process.env.QVAC_TTS_GGML ? path.resolve(process.env.QVAC_TTS_GGML) : findPackage('@qvac/tts-ggml', dir)
  if (!pkg) return { ok: false, reason: '@qvac/tts-ggml is not installed' }
  let version = '?'
  try { version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version } catch {}
  let source = ''
  for (const f of ['index.js', 'tts.js']) { try { source += fs.readFileSync(path.join(pkg, f), 'utf8') } catch {} }
  if (!source.includes('moss-sfx')) return { ok: false, reason: `@qvac/tts-ggml ${version} has no sound-effect engine (0.11 or newer)` }
  const model = sfxModel()
  if (!model) return { ok: false, reason: 'MOSS-SoundEffect v2 (3.5 GB) is not downloaded yet: get it under More info' }
  return { ok: true, dir: pkg, model, version }
}

function bareLauncher (dir) {
  const sdk = findPackage('@qvac/sdk', dir)
  const bare = findPackage('bare-runtime', dir, sdk || dir)
  return bare ? path.join(bare, 'bin', 'bare') : null
}

/**
 * One clip. `job`: { prompt, seconds, steps, seed, negativePrompt? }. Resolves { seconds, ms }.
 * `onCancel(fn)` receives a kill switch: the launcher starts the native bare as its own child,
 * so the whole process group goes, or the engine keeps the GPU after a Stop.
 */
export function makeSound (dir, job, outFile, logStream, onCancel) {
  const status = sfxStatus(dir)
  if (!status.ok) return Promise.reject(new Error(status.reason))
  const launcher = bareLauncher(dir)
  if (!launcher) return Promise.reject(new Error('the Bare runtime is missing; reinstall the dependencies'))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, path.join(dir, 'engine', 'sfx.cjs'), status.dir, status.model, outFile, JSON.stringify(job)],
      { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    if (onCancel) onCancel(kill)
    if (logStream) child.stderr.pipe(logStream, { end: false })
    let result = null
    let error = null
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString()
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.t === 'done') result = ev
        if (ev.t === 'error') error = ev.message
      }
    })
    child.on('error', (e) => reject(e))
    child.on('close', (code) => {
      if (result) resolve({ seconds: result.seconds, ms: result.ms })
      else reject(new Error(error || `the sound engine stopped (code ${code})`))
    })
  })
}
