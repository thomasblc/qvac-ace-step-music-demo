// QVAC MUSIC DESK - the speaking model
// ---------------------------------------------------------------------------
// Text to speech through @qvac/sdk, the same door the sheet writer uses. The
// engine is Supertonic 3 multilingual (~126 MB, in the shared QVAC registry
// cache), which bakes its voices in: F1, F2... female, M1, M2... male. The
// voice is a LOAD option, not a call option, so changing voice reloads the
// model - measured at a few seconds, against synthesis at ~13x realtime.
// Output is int16 mono at 44.1 kHz; the server writes the wav.
// ---------------------------------------------------------------------------

let sdk = null
let modelId = null
let loadedVoice = null
let loadedLanguage = null

async function ensureSdk () {
  if (sdk) return sdk
  sdk = await import('@qvac/sdk')
  return sdk
}

async function ensureLoaded (voice, language) {
  const s = await ensureSdk()
  if (modelId && loadedVoice === voice && loadedLanguage === language) return modelId
  if (modelId) {
    try { await s.unloadModel({ modelId }) } catch {}
    modelId = null
  }
  modelId = await s.loadModel({
    modelSrc: s.TTS_MULTILINGUAL_SUPERTONIC3_Q8_0,
    modelConfig: { ttsEngine: 'supertonic', language, voice, ttsSpeed: 1.0, ttsNumInferenceSteps: 5 }
  })
  loadedVoice = voice
  loadedLanguage = language
  return modelId
}

/** The languages the picker offers; Supertonic 3 itself speaks 31. */
export const LANGUAGES = [
  { id: 'en', label: 'English' },
  { id: 'es', label: 'Spanish' },
  { id: 'pt', label: 'Portuguese' },
  { id: 'fr', label: 'French' },
  { id: 'de', label: 'German' },
  { id: 'it', label: 'Italian' },
  { id: 'ko', label: 'Korean' },
  { id: 'ja', label: 'Japanese' }
]

/** The voices Supertonic bakes in. A short list is a feature, not a lack. */
export const VOICES = [
  { id: 'M1', label: 'Male 1' },
  { id: 'M2', label: 'Male 2' },
  { id: 'F1', label: 'Female 1' },
  { id: 'F2', label: 'Female 2' }
]

/** One utterance to raw PCM: { pcm: Int16Array, sampleRate: 44100 }. */
export async function speak (text, voice = 'M1', language = 'en') {
  const s = await ensureSdk()
  const id = await ensureLoaded(voice, LANGUAGES.some((l) => l.id === language) ? language : 'en')
  const run = s.textToSpeech({ modelId: id, text: String(text), inputType: 'text', stream: false })
  const buffer = await run.buffer
  if (!buffer || !buffer.length) throw new Error('the speaking model returned no audio')
  return { pcm: Int16Array.from(buffer), sampleRate: 44100 }
}

// ---------------------------------------------------------------------------
// Cloned voices: Audio8. The reference wav and its transcript ride with every
// call, encoded in-process - no enrolment, so a voice is just two files on
// disk. The three model parts (~0.8 GB) live in the shared QVAC cache.
// ---------------------------------------------------------------------------

let cloneModelId = null

async function ensureCloneLoaded () {
  const s = await ensureSdk()
  if (cloneModelId) return cloneModelId
  cloneModelId = await s.loadModel({
    modelSrc: s.TTS_LM_MULTILINGUAL_AUDIO8_Q8_0,
    modelConfig: {
      ttsEngine: 'audio8',
      audio8CodecDecoderModelSrc: s.TTS_CODEC_DECODER_AUDIO8_Q8_0,
      audio8CodecEncoderModelSrc: s.TTS_CODEC_ENCODER_AUDIO8_Q8_0,
      // 0.7 reads expressively but breathes all over the punctuation; cloned
      // voice-over wants discipline.
      temperature: 0.35,
      topP: 0.85
    }
  })
  return cloneModelId
}

/** Speak in a cloned voice: a reference wav plus the words it contains. */
export async function speakCloned (text, referenceWav, referenceText) {
  const s = await ensureSdk()
  const id = await ensureCloneLoaded()
  const run = s.textToSpeech({
    modelId: id,
    text: String(text),
    inputType: 'text',
    stream: false,
    referenceAudioSrc: referenceWav,
    referenceText: String(referenceText || '')
  })
  const buffer = await run.buffer
  if (!buffer || !buffer.length) throw new Error('the cloning model returned no audio')
  return { pcm: Int16Array.from(buffer), sampleRate: 44100 }
}
