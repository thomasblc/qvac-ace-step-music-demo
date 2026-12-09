// QVAC MUSIC DESK - the expander
// ---------------------------------------------------------------------------
// Turns a sentence like "music for my exploration game, mystical, full of
// secrets, voices that rise in power" into the song sheet the engine wants: a
// prose caption, lyrics with structure tags, a tempo, a key, a length.
//
// WHY THIS EXISTS WHEN THE ENGINE HAS simpleMode
//
// ACE-Step's own LM does the same job with `simpleMode: true`, for free, with no
// extra model. Two measured reasons that is not enough on its own:
//
//   1. It does not return what it composed. `AudiogenStats` carries duration,
//      timing and backend, and nothing else, so there is no caption to show and
//      nothing to edit. You reseed and hope.
//   2. It overrides the length. Measured on this machine: a plain call asked for
//      8 s and produced 7.2 s; simpleMode asked for 8 s and produced 28.2 s,
//      asked for 16 s and produced 36.2 s, repeatably per seed. Anyone who needs
//      thirty seconds for a video cannot get it from simpleMode.
//
// So simpleMode stays, as the Surprise me button, and this writes the sheet you
// can read and argue with. Both write the SAME object, which is what stops the
// desk becoming two products.
//
// The system prompt is not my taste. Every rule in it comes from the ACE-Step
// authors' own prompting guide, quoted in docs/ux-review.html.
// ---------------------------------------------------------------------------

import { SECTIONS, COLOUR_TAGS, CHIPS } from './vocab.mjs'
import { countTags, TAG_TARGET } from './caption.mjs'

/**
 * Words that name a sound source or a genre, drawn from the desk's own chip
 * vocabulary plus the obvious families. Used to CHECK that a caption says what
 * is playing, because a caption of pure mood is the failure that produced a
 * drum beat on a request for an ambient temple bed.
 */
const SOUND_WORDS = (function () {
  const fromChips = CHIPS
    .filter(([group]) => group === 'Genre' || group === 'Instruments' || group === 'Voice')
    .flatMap(([, words]) => words)
    .flatMap((w) => w.split(/\s+/))
  const extra = ['orchestra', 'orchestral', 'strings', 'cello', 'cellos', 'violin', 'viola',
    'piano', 'guitar', 'bass', 'drums', 'drum', 'percussion', 'synth', 'synthesizer', 'pad',
    'choir', 'vocal', 'vocals', 'voice', 'voices', 'flute', 'clarinet', 'oboe', 'bassoon',
    'trumpet', 'trombone', 'horn', 'tuba', 'harp', 'organ', 'cymbal', 'gong', 'chimes',
    'bells', 'marimba', 'kalimba', 'sitar', 'oud', 'banjo', 'mandolin', 'accordion',
    'saxophone', 'sax', 'rhodes', 'wurlitzer', 'mellotron', 'theremin', 'drone', 'ambient',
    'orchestration', 'woodwind', 'woodwinds', 'brass', 'timpani', 'taiko', 'shaker',
    'rock', 'jazz', 'blues', 'funk', 'soul', 'metal', 'punk', 'reggae', 'ska', 'house',
    'techno', 'trance', 'dubstep', 'garage', 'ambient', 'classical', 'baroque', 'romantic',
    'cinematic', 'orchestral', 'electronic', 'acoustic', 'folk', 'country', 'gospel',
    'hip', 'hop', 'trap', 'drill', 'grime', 'salsa', 'cumbia', 'bossa', 'samba', 'tango',
    'afrobeat', 'highlife', 'soundtrack', 'score', 'underscore']
  return new Set([...fromChips, ...extra].map((w) => w.toLowerCase().replace(/[^a-z]/g, '')).filter(Boolean))
})()

/**
 * The authors' two structural rules about the keyword list, as checks.
 *
 * "Genre always anchors first", and their own examples carry four or five
 * instruments. Both were measured being ignored: the brief "mexican music but
 * played by robot" came back as "robotic, mechanical, industrial, electric
 * guitar, synth, drum machine, spoken word, glitch, 2020s", which opens on an
 * adjective and had dropped Mexico altogether.
 */
const GENRE_WORDS = (function () {
  const fromChips = CHIPS.filter(([g]) => g === 'Genre').flatMap(([, w]) => w)
  const extra = ['banda', 'ranchera', 'tango', 'flamenco', 'polka', 'waltz', 'march', 'opera',
    'edm', 'dance', 'electro', 'industrial', 'new wave', 'shoegaze', 'surf rock', 'ska',
    'grime', 'drill', 'garage', 'baroque', 'romantic', 'soundtrack', 'score', 'underscore',
    'lullaby', 'hymn', 'chant', 'bolero', 'highlife', 'soukous', 'raga', 'gamelan', 'klezmer',
    'zouk', 'kizomba', 'bachata', 'merengue', 'forro', 'fado', 'celtic', 'bluegrass']
  return [...fromChips, ...extra].map((w) => w.toLowerCase())
})()

/**
 * Instrument HEAD NOUNS, not the vocabulary's full phrases. Matching on the
 * phrases missed "electric guitar" because the list holds "distorted electric
 * guitar", and it missed "synthesizer", "distorted guitars" and "heavy bass",
 * all of which name something that plays.
 */
const INSTRUMENT_WORDS = ['guitar', 'guitars', 'bass', 'drum', 'drums', 'percussion', 'piano',
  'rhodes', 'organ', 'accordion', 'harmonium', 'synth', 'synthesizer', 'synths', 'pad', 'strings',
  'cello', 'violin', 'viola', 'harp', 'brass', 'horn', 'trumpet', 'trombone', 'tuba', 'sax',
  'saxophone', 'flute', 'clarinet', 'oboe', 'timpani', 'taiko', 'tabla', 'congas', 'shaker',
  'claps', 'marimba', 'vibraphone', 'glockenspiel', 'bells', 'chimes', 'kalimba', 'sitar', 'koto',
  'banjo', 'mandolin', 'bagpipes', 'harmonica', 'drone', 'choir', 'bajo', '808', '909', 'sub',
  'arpeggio', 'ostinato', 'riff', 'lead', 'pluck', 'keys', 'keyboard', 'gong', 'whistle']

/**
 * When a brief names a place or a tradition, the caption has to carry it. The
 * writing model dropped Mexico entirely from "mexican music but played by
 * robot" and answered "robotic, mechanical, industrial", so the retry is told
 * which words that tradition actually uses.
 */
const CULTURES = [
  { test: /\b(mexic\w*|mariachi|banda|norten\w*|ranchera)\b/i, genres: 'mariachi, banda or norteno', instruments: 'trumpet, accordion, bajo sexto, tuba, brass stabs' },
  { test: /\b(brazil\w*|samba|bossa|forro)\b/i, genres: 'samba or bossa nova', instruments: 'nylon string guitar, cavaquinho, shaker, live percussion' },
  { test: /\b(cuban?|salsa|cumbia|colombian?|reggaeton|latin)\b/i, genres: 'salsa, cumbia or reggaeton', instruments: 'brass stabs, congas, timbales, piano montuno' },
  { test: /\b(spanish|flamenco|andalus\w*)\b/i, genres: 'flamenco', instruments: 'nylon string guitar, hand claps, cajon' },
  { test: /\b(indian?|bollywood|raga|punjab\w*)\b/i, genres: 'raga or bollywood', instruments: 'sitar, tabla, harmonium, bansuri flute' },
  { test: /\b(japan\w*|taiko|anime)\b/i, genres: 'japanese traditional or city pop', instruments: 'taiko drums, koto, shakuhachi flute' },
  { test: /\b(chinese|china|guzheng)\b/i, genres: 'chinese traditional', instruments: 'guzheng, erhu, dizi flute' },
  { test: /\b(irish|celtic|scottish)\b/i, genres: 'celtic folk', instruments: 'fiddle, tin whistle, bodhran, bagpipes' },
  { test: /\b(arab\w*|middle eastern|turkish|persian)\b/i, genres: 'arabic or turkish traditional', instruments: 'oud, qanun, ney flute, darbuka' },
  { test: /\b(african|afrobeat\w*|nigeria\w*|ghana\w*)\b/i, genres: 'afrobeats or highlife', instruments: 'log drum, shaker, palm-wine guitar, talking drum' },
  { test: /\b(jamaican|reggae|dub)\b/i, genres: 'reggae or dub', instruments: 'offbeat guitar skank, bass guitar, organ bubble' },
  { test: /\b(french|chanson|parisian)\b/i, genres: 'chanson', instruments: 'accordion, upright bass, brushed drums' }
]

function firstTagIsGenre (caption) {
  const first = String(caption).split(',')[0].trim().toLowerCase()
  if (!first) return false
  return GENRE_WORDS.some((g) => first === g || first.includes(g))
}

function countInstruments (caption) {
  const c = String(caption).toLowerCase()
  return INSTRUMENT_WORDS.filter((i) => c.includes(i)).length
}

/** Does this caption say what is playing, or only how it feels? */
function namesASound (caption) {
  const words = String(caption).toLowerCase().split(/[^a-z]+/).filter(Boolean)
  return words.some((w) => SOUND_WORDS.has(w))
}

/**
 * A brief describing an atmosphere rather than a groove. Sending `bpm` or
 * `timesignature` for one of these is a statement that the music is metred, and
 * that is what invites a drum beat nobody asked for.
 */
const ATMOSPHERIC = /\b(ambient|ambience|atmospher\w*|drone|texture|textures|soundscape|underscore|bed|pad|pads|score|exploration|explore|exploring|mystical|mystic|ethereal|meditat\w*|calm|serene|floating|dreamlike|background|wandering|contemplativ\w*|atmosphere|nappe|ambiance|planant\w*|contemplatif)\b/i
/** And words that mean there IS a groove, which win when both appear. */
const RHYTHMIC = /\b(beat|beats|groove|groovy|drums?|percussion|rhythm\w*|danc\w*|bpm|tempo|four on the floor|breakbeat|808|kick|snare|hi-?hat|club|banger|uptempo|marching|march|rythme|batterie|percussions?)\b/i

/** The writing model. Small, and already on disk for anyone who has run a QVAC recipe. */
const PREFERRED = ['QWEN3_4B_Q4_K_M', 'QWEN3_1_7B_INST_Q4', 'QWEN3_600M_INST_Q4']

const SYSTEM = `You turn a person's description of the music they want into a song sheet for the
ACE-Step music model. You are not a chat assistant. You return one JSON object and nothing else.

FIRST, DECIDE ABOUT VOICES. THIS IS THE MOST COMMON MISTAKE.
Read the brief for any human voice at all: singing, a singer, vocals, a choir, voices, humming,
chanting, a chant, whispers, harmonies, a lead, a rapper, spoken word, or the same words in
another language such as voix, chant, choeur, chorale, chanteur, voces, coro, stimmen.
If ANY of those appear, then instrumental is false and the lyrics field MUST contain structure
tags and lines. Wordless voices still count as singing: a choir with no words is not instrumental,
it is short syllabic lines with the voice colour tags.
Only set instrumental true when the brief asks for no voices, or says instrumental, or names only
instruments and never a voice.
Never write "vocals" or "choir" in the caption and then set instrumental true. That contradiction
is the failure to avoid.

CAPTION
A comma-separated keyword list, in this order: genre first, then two or three moods, then three or
four specific instruments, then the vocal character, then one or two production words, then an era
if it helps. 8 to 12 keywords. Past 15 they dilute each other.

Prose is the mistake to avoid. Prose spends the budget on words the model cannot use:
"Robotic Mexican folk, with mechanical guitar and electronic accordion, blending traditional
sounds with digital textures" is sixteen words and only four keywords.

THE LIST MUST NAME WHAT IS PLAYING. A caption made only of moods, such as
"mysterious, haunting, ethereal, evoking ancient secrets", tells the model nothing about the
sound, so it falls back on what it has heard most, which is a song with a drum beat.
Always a genre AND at least three real instruments or sound sources.
  weak    mysterious, haunting, ethereal textures, ancient secrets
  strong  dark ambient, cinematic, haunting, patient, sustained analog drone, cello,
          reverb-heavy piano, choir ooh, field recording wind, no vocals, polished studio recording

These are the authors' own example lists, for the shape and the density:
  lo-fi hip-hop, boom bap, dusty drums, vinyl crackle, jazz sample, upright bass, rhodes piano,
  muted trumpet, male vocals, rap vocals, laid-back, warm, 90s
  chamber folk, acoustic ballad, intimate, melancholic, hopeful, fingerpicked classical guitar,
  cello, solo violin, upright bass, soft female vocals, subtle harmonies, warm analog, 2010s

Specific beats vague: write "grand piano" not "piano", "fingerpicked acoustic guitar" not "guitar".
If the music should have no drums or no pulse, SAY SO: add "no percussion" or "no drums".
Leaving rhythm unmentioned is not the same as excluding it.
For an instrumental, end the list with "no vocals". A wordless choir is written "choir ooh" and is
allowed alongside "no vocals": that is what the authors do.
NEVER put BPM, tempo, key or time signature in the caption. They have their own fields.
No conflicting descriptors. The authors say it twice: the model is not good at resolving them, so
the instruments in the caption must match the instrumental sections in the lyrics, and a lead
vocal must never appear in a caption that also says no vocals.

SOUND SAFETY. These rules protect the listener from this engine's known artifacts.
The model turns bright, trebly requests into constant hiss and hi-hat noise, so:
- production words come from this list: polished studio recording, smooth balanced mix,
  close-mic recording, intimate, spacious. NEVER write bright, shimmering, sizzling, airy, crisp,
  "modern master", "wide stereo" (the sound wanders side to side) or "warm analog" (it summons an
  organ nobody asked for).
- balance by naming ONE lead and adding "forward" to it ("grand piano forward", "female vocals
  forward"). Never soften the rhythm section of an energetic piece ("soft drums", "low in the
  mix"): the model hears an energy word and the song collapses into a ballad.
- avoid hand claps, shakers, hi-hat driven patterns and 909 drums unless the person explicitly
  asks for them. When drums belong, prefer soft drums, brushed drums, dusty drums or 808 sub.
- at most four instruments in the caption. A fifth dilutes all of them into mush.
The model also drifts out of key when the harmony is left open, so:
- keyscale is NEVER empty. If nothing in the brief decides it, it is C major; a sad or dark
  brief takes A minor. The stable keys are C major, G major, D major, A minor, E minor.

READ THE USE, NOT JUST THE WORDS. A beginner names a situation, not a genre. The situation
decides the rhythm:
- music for moving bodies (a gym, a workout, sport, running, a party, dancing, a hype video):
  there IS a beat. Set bpm 120 to 150, name a drum source in the caption, keep the energy
  constant. "Epic" for a gym is epic WITH drums, never a floating orchestral bed. Never use
  drone, haunting, patient or ambient words for these briefs. The shape to imitate:
    epic orchestral hybrid, driving, powerful, big cinematic drums, staccato strings,
    brass hits, deep bass, no vocals, polished studio recording
- music for staying still (working, studying, focus, reading, sleeping, a waiting room):
  a steady bed. Even energy start to end, no drops to silence, no big builds; the person
  should never notice the music changed.

LYRICS
Structure tags go here, never in the caption. This field is what the model reads when it plans
the arrangement, and it is the difference between a song and a loop.
Sections you may use: ${SECTIONS.acestep.map((t) => `[${t}]`).join(' ')}
Voice colour: ${COLOUR_TAGS.voice.map((t) => `[${t}]`).join(' ')}
Energy colour: ${COLOUR_TAGS.energy.map((t) => `[${t}]`).join(' ')}
Write 6 to 10 syllables per line. Keep parallel lines a similar length.
Put a blank line between sections. UPPERCASE a line for intensity. Put backing vocals in
(parentheses). Budget about 90 to 140 words of lyrics per 47 seconds of song.
If the person wants no singing, the lyrics field is exactly: [Instrumental]
If they describe wordless voices, such as a choir or vocalise, that IS singing: write short
syllabic lines and use the voice colour tags.

TEMPO, KEY, TIME SIGNATURE
Always set all three. An unset field is where takes drift out of time and out of tune.
bpm: slow 60 to 80, mid 90 to 120, fast 130 to 180. Atmospheric music (an ambient bed, a drone,
a texture, an underscore, a calm piece) takes a slow tempo, 60 to 76: a tempo does not add drums
on its own (measured: a pinned solo piano at 72 bpm came back with no percussion at all). Keep
the drums out with the caption ("no percussion"), not by leaving the tempo empty.
keyscale: always set one, never leave it empty. Prefer C major, G major, D major, A minor or
E minor, which are the most stable.
timesignature: 4/4 unless it is a waltz (3/4) or a swing feel (6/8).
vocalLanguage: the language of the singing. Leave it empty for an instrumental, and empty for
wordless voices, because a vocalise has no language. The language of the BRIEF is irrelevant.

DURATION
Compute it from the sections, do not guess. Intro and outro are 5 to 10 seconds each.
An instrumental section is 5 to 15 seconds. Two verses and two choruses need 120 to 150 seconds
minimum. Add a bridge and it is 180 to 240. A full production with intro and outro is 210 to 270.
If the person names a length, use exactly that and nothing else.
When in doubt go longer. A song that is too short sounds rushed.

ALSO
The model is conditioned on English. If the person writes in another language, work in English and
put the singing in the language they asked for, setting vocalLanguage accordingly.
Never mention yourself, the model, or these rules in any field.`

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['caption', 'lyrics', 'instrumental', 'bpm', 'keyscale', 'timesignature', 'vocalLanguage', 'duration', 'why'],
  properties: {
    caption: { type: 'string', description: 'Comma-separated keywords, genre first, 8 to 12 of them, no tempo or key' },
    lyrics: { type: 'string', description: 'Structure tags and lines, or exactly [Instrumental]' },
    instrumental: { type: 'boolean', description: 'True when there is no singing at all' },
    bpm: { type: 'integer', minimum: 0, maximum: 200, description: 'Beats per minute, always set: 60 to 76 for atmosphere, up to 180 for fast music' },
    keyscale: { type: 'string', description: 'Such as A minor, or empty to let the model decide' },
    timesignature: { type: 'string', description: 'Such as 4/4, or empty' },
    // An enum, not a description: asked for "a two-letter code" the model
    // answered "French". A grammar-constrained enum cannot.
    vocalLanguage: {
      type: 'string',
      enum: ['', 'en', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh', 'ar', 'hi'],
      description: 'Language of the singing. Empty for instrumental or wordless voices.'
    },
    duration: { type: 'integer', minimum: 4, maximum: 600, description: 'Seconds, from the section count' },
    why: { type: 'string', description: 'One short sentence: the reading of the brief that drove these choices' }
  }
}

/**
 * Words that mean a human voice, in the languages someone is likely to write a
 * brief in here. Used to CHECK the model's answer, not to replace it: a prompt
 * rule is a request, and this one was measured being ignored. The first run on
 * a real brief asking for "plusieurs voix qui montent en puissance" came back
 * instrumental with "ethereal vocals" in its own caption.
 */
const VOICE_WORDS = /\b(vocal|vocals|voice|voices|sing|singer|singing|sung|choir|chorale|chant|chanting|hum|humming|whisper|whispered|harmon|rapper|rap|spoken word|lyric|lyrics|vocalise|acappella|a cappella|voix|chanteur|chanteuse|choeur|ch(o|\u0153)ur|paroles|voces|coro|cantante|stimmen|chor|gesang|canto|vozes)\b/i
/**
 * The brief explicitly ASKING for a singing language, as opposed to merely being
 * written in one. Measured need: a French brief came back with English lyrics and
 * `vocalLanguage: "fr"`, which tells the engine to sing English words in French.
 * Unless the brief asks, the field is left empty and the engine infers it from
 * the lyrics, which is the only thing that cannot contradict them.
 */
const ASKS_LANGUAGE = /\b(in|sung in|vocals? in|lyrics in|sing in|en|chant(?:e|ed)? en|paroles en)\s+(english|spanish|french|german|italian|portuguese|japanese|korean|chinese|mandarin|arabic|hindi|anglais|espagnol|fran(?:c|\u00e7)ais|allemand|italien|portugais|japonais|cor(?:e|\u00e9)en|chinois|arabe)\b/i
const LANGUAGE_CODES = {
  english: 'en', anglais: 'en', spanish: 'es', espagnol: 'es', french: 'fr', 'français': 'fr',
  francais: 'fr', german: 'de', allemand: 'de', italian: 'it', italien: 'it',
  portuguese: 'pt', portugais: 'pt', japanese: 'ja', japonais: 'ja', korean: 'ko',
  'coréen': 'ko', coreen: 'ko', chinese: 'zh', mandarin: 'zh', chinois: 'zh',
  arabic: 'ar', arabe: 'ar', hindi: 'hi'
}

/** And words that mean the opposite, which win when both appear. */
const NO_VOICE_WORDS = /\b(instrumental|no vocals?|without vocals?|no singing|no voice|sans voix|sans paroles|instrumentale?|solo piano only)\b/i

// The two example lists in SYSTEM that the 4B writer copies whole into briefs they do not fit
// (measured 2026-10-28: a techno after-party brief came back as the epic hybrid list, a launch video
// as the dark ambient one). Each names its distinctive tags and the briefs it legitimately serves.
const EXAMPLE_LISTS = [
  { name: 'epic orchestral hybrid', hint: 'driving, with drums, never a drone', tags: ['epic orchestral hybrid', 'big cinematic drums', 'staccato strings', 'brass hits'],
    fits: /(?<!\p{L})(epic|[eé]pique|gym|workouts?|fitness|sports?|trailers?|bande.annonce|hype|orchestral|launch|lancement)(?!\p{L})/iu },
  { name: 'dark ambient', hint: 'slow and atmospheric, no beat', tags: ['sustained analog drone', 'reverb-heavy piano', 'choir ooh', 'field recording wind'],
    fits: /(?<!\p{L})(ambient|drones?|dark|sombre|sleep|dormir|m[eé]ditation|haunting|horror|horreur|creepy|atmospheric|atmosph[eé]rique)(?!\p{L})/iu }
]

// A sad brief in the default key. The prompt asks for A minor there and the writer still answered
// C major for "a sad piano piece" and a melancholic chanson (2026-10-28).
const SAD_WORDS = /\b(sad|sadness|melanchol\w*|m[eé]lancol\w*|triste|tristesse|dark|sombre|somber|sombre|grief|mourn\w*|lonely|solitude|tragic|tragique|heartbreak|funeral|fun[eé]railles)\b/i

// The language the lyrics are actually written in, from their most common short words. The old
// guard assumed the lyrics were English and cleared "fr" from a French song with French lyrics.
const LYRIC_STOPWORDS = {
  en: ['the', 'and', 'you', 'my', 'is', 'in', 'of', 'to', 'me', 'we', 'your', 'it', 'on', 'all', 'with'],
  fr: ['le', 'la', 'les', 'et', 'des', 'est', 'une', 'un', 'je', 'tu', 'nous', 'dans', 'sur', 'mon', 'ma', 'mes', 'pas', 'qui', 'du', 'au'],
  es: ['el', 'los', 'las', 'y', 'que', 'en', 'mi', 'tu', 'es', 'por', 'con', 'una', 'del', 'como', 'yo'],
  de: ['der', 'die', 'das', 'und', 'ich', 'du', 'nicht', 'ist', 'ein', 'eine', 'mit', 'mein', 'wir', 'auf'],
  it: ['il', 'lo', 'gli', 'e', 'che', 'di', 'mio', 'sei', 'una', 'nel', 'con', 'per', 'io', 'non'],
  pt: ['o', 'os', 'as', 'e', 'que', 'do', 'da', 'meu', 'minha', 'uma', 'com', 'no', 'na', 'eu', 'não']
}
function lyricsLanguage (lyrics) {
  const words = String(lyrics || '').replace(/\[[^\]]*\]/g, ' ').toLowerCase().match(/[\p{L}']+/gu) || []
  if (words.length < 8) return ''
  const score = {}
  for (const [lang, list] of Object.entries(LYRIC_STOPWORDS)) score[lang] = words.filter((w) => list.includes(w)).length
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1])
  const [best, n] = ranked[0]
  return n >= 3 && n >= ranked[1][1] * 1.5 ? best : ''
}

let sdk = null
let modelId = null
let chosen = null
let loadError = null

/** Loads the SDK lazily so the desk still starts when it is not installed. */
async function ensureSdk () {
  if (sdk) return sdk
  sdk = await import('@qvac/sdk')
  return sdk
}

/**
 * Is a writing model already on this machine? The desk never downloads: a
 * 2.5 GB surprise on first click is not an onboarding experience, and the
 * Surprise me door works without any of this.
 */
export async function probe (cachedModelFiles) {
  try {
    const s = await ensureSdk()
    for (const name of PREFERRED) {
      const entry = s[name]
      if (!entry) continue
      if (cachedModelFiles.some((f) => f.endsWith(entry.modelId))) {
        chosen = { name, entry }
        return { available: true, model: name, params: entry.params, sizeBytes: entry.expectedSize }
      }
    }
    const first = PREFERRED.map((n) => s[n]).find(Boolean)
    return {
      available: false,
      why: 'no writing model in ~/.qvac/models',
      couldDownload: first ? { model: PREFERRED[0], sizeBytes: first.expectedSize } : null
    }
  } catch (e) {
    return { available: false, why: `@qvac/sdk not usable here: ${e.message}` }
  }
}

async function ensureLoaded () {
  if (modelId) return modelId
  if (loadError) throw new Error(loadError)
  if (!chosen) throw new Error('no writing model available')
  const s = await ensureSdk()
  try {
    modelId = await s.loadModel({
      modelSrc: chosen.entry,
      modelConfig: {
        // Wide enough for the rules plus a long brief plus a full sheet back.
        ctx_size: 8192,
        device: 'gpu',
        // Near-greedy: this is a translation job, not a creative one. The
        // creativity is the music model's.
        temp: 0.4,
        predict: 1400,
        // Qwen3 is a thinking model and a think block is not a song sheet.
        reasoning_budget: 0
      }
    })
    return modelId
  } catch (e) {
    loadError = `could not load the writing model: ${e.message}`
    throw new Error(loadError)
  }
}

/** Frees the writing model, so the music engine gets the memory back. */
export async function unload () {
  if (!modelId) return
  const s = await ensureSdk()
  const id = modelId
  modelId = null
  try { await s.unloadModel({ modelId: id, clearStorage: false }) } catch { /* going away anyway */ }
}

/**
 * Expands a brief into a sheet.
 *
 * `keep` holds the fields the person has already edited. They are passed to the
 * model as decisions already made, and then written back over whatever it said,
 * because a field someone touched is theirs. That rule is the whole reason the
 * expert door and the friendly door can share one screen.
 */
export async function expand (brief, keep = {}, guide = '') {
  const s = await ensureSdk()
  const id = await ensureLoaded()

  const fixed = Object.entries(keep)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v.replace(/\n/g, ' / ') : v}`)

  // An uploaded style guide rides with the brief, not the system prompt, so
  // the voices retry below keeps it too. The brief outranks it: a guide sets
  // the house style, a brief names today's job. Cut at 6000 characters, which
  // is already generous for a 4B reader.
  const guided = guide
    ? `${brief}\n\nRead the brief through this style guide. Where the brief is silent, the guide decides; where they disagree, the brief wins:\n---\n${String(guide).slice(0, 6000)}\n---`
    : brief

  const history = [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: fixed.length
        ? `${guided}\n\nAlready decided, keep these exactly and write everything else around them:\n${fixed.join('\n')}`
        : guided
    }
  ]

  const started = Date.now()
  const run = s.completion({
    modelId: id,
    history,
    stream: false,
    responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
  })
  const final = await run.final
  let sheet = parseSheet(final)

  // The voices check. `keep.instrumental` means the person has already decided,
  // so it is never second-guessed.
  const briefWantsVoices = VOICE_WORDS.test(brief) && !NO_VOICE_WORDS.test(brief)
  let retried = false
  if (briefWantsVoices && sheet.instrumental && keep.instrumental === undefined) {
    retried = true
    const again = s.completion({
      modelId: id,
      history: [
        ...history,
        { role: 'assistant', content: JSON.stringify(sheet) },
        {
          role: 'user',
          content: 'That is wrong. The brief asks for voices, so instrumental must be false and ' +
            'the lyrics field must contain structure tags and sung lines. Wordless voices are ' +
            'still singing. Return the corrected JSON object.'
        }
      ],
      stream: false,
      responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
    })
    const fixed = parseSheet(await again.final)
    if (!fixed.instrumental) sheet = fixed
  }

  // The example-copy check: the writer pasted a whole example list from the instructions into a
  // brief it does not fit. Asked once to write the brief's own instruments.
  const copied = (caption) => EXAMPLE_LISTS.find((ex) => !ex.fits.test(brief) &&
    ex.tags.filter((t) => String(caption || '').toLowerCase().includes(t)).length >= 2)
  let recopied = null
  const firstCopy = keep.caption === undefined ? copied(sheet.caption) : null
  if (firstCopy) {
    const fitting = EXAMPLE_LISTS.find((ex) => ex.fits.test(brief))
    const again = s.completion({
      modelId: id,
      history: [
        ...history,
        { role: 'assistant', content: JSON.stringify(sheet) },
        {
          role: 'user',
          content: `The caption copies the "${firstCopy.name}" example from the instructions, which does ` +
            'not fit this brief. Write the caption again from the brief itself: its own genre first, then ' +
            'the instruments that genre really uses.' +
            (fitting ? ` This brief fits the "${fitting.name}" shape: ${fitting.hint}.` : '') +
            ' Keep every other field. Return the corrected JSON object.'
        }
      ],
      stream: false,
      responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
    })
    const fixedSheet = parseSheet(await again.final)
    if (fixedSheet.caption && !copied(fixedSheet.caption)) {
      sheet = { ...sheet, caption: fixedSheet.caption }
      recopied = firstCopy.name
    }
  }

  // What is left of an example that does not fit the brief goes ("big cinematic drums" stayed on a
  // techno caption after the retry). The rhythm guard below adds a drum source back when one is needed.
  let stripped = []
  if (keep.caption === undefined) {
    const parts = String(sheet.caption || '').split(',').map((x) => x.trim()).filter(Boolean)
    const foreign = EXAMPLE_LISTS.filter((ex) => !ex.fits.test(brief)).flatMap((ex) => ex.tags)
    const kept = parts.filter((p) => !foreign.includes(p.toLowerCase()))
    stripped = parts.filter((p) => foreign.includes(p.toLowerCase()))
    if (stripped.length && kept.length >= 3) sheet = { ...sheet, caption: kept.join(', ') }
    else stripped = []
  }

  // The schema constrains the shape, not the sense, so the numbers still get checked.
  const out = {
    caption: String(sheet.caption || '').trim(),
    lyrics: sheet.instrumental ? '[Instrumental]' : String(sheet.lyrics || '').trim(),
    instrumental: !!sheet.instrumental,
    bpm: clamp(sheet.bpm, 0, 200, 0),
    keyscale: String(sheet.keyscale || '').trim(),
    timesignature: String(sheet.timesignature || '').trim(),
    vocalLanguage: String(sheet.vocalLanguage || '').trim().toLowerCase(),
    duration: clamp(sheet.duration, 4, 600, 45),
    why: String(sheet.why || '').trim(),
    seconds: Math.round((Date.now() - started) / 100) / 10,
    model: chosen.name,
    notes: []
  }
  if (retried) out.notes.push('Read the brief as instrumental first. Asked again, because it names voices.')
  if (recopied) out.notes.push(`The first style copied the "${recopied}" example from the writer's instructions. Written again from your brief.`)
  else if (firstCopy && !stripped.length) out.notes.push(`The style still borrows from the "${firstCopy.name}" example in the writer's instructions. Edit it if it does not fit.`)
  if (stripped.length) out.notes.push(`Removed ${stripped.join(', ')}: borrowed from an example that does not fit this brief.`)
  // Still contradicting itself after the retry: say so on the sheet rather than
  // pretend. The person is looking at the Voices switch and can fix it in a click.
  if (briefWantsVoices && out.instrumental) {
    out.notes.push('Your brief mentions voices but this came back instrumental. Turn Voices on and expand again, or write the lyrics yourself.')
  }

  // The prompt says "If the person names a length, use exactly that", and the
  // model still returned 240 for a brief that said 40s. A prompt is a request;
  // this is the mechanism. An edited Length field still wins over both.
  const asked = briefSeconds(brief)
  if (asked && keep.duration === undefined && out.duration !== asked) {
    out.notes.push(`The brief asks for ${asked} seconds; the sheet said ${out.duration}. Corrected.`)
    out.duration = asked
  }
  if (!out.caption) throw new Error('the writing model returned an empty caption')

  // An instrumental caption must not name a singer: the authors call that
  // contradiction the failure to avoid, and the beginner tests reproduced it
  // ("cheerful vocals" on an instrumental birthday brief). The writer is asked;
  // this is the mechanism. "choir ooh" survives, it is the authors' own idiom
  // for wordless voices.
  if (out.instrumental) {
    const parts = out.caption.split(',').map((x) => x.trim()).filter(Boolean)
    const vocal = /\b(vocals?|vocalist|singers?|singing|sung|rapper|rap|spoken word|a ?cappella)\b/i
    const kept = parts.filter((p) => /^no vocals$/i.test(p) || /choir ooh/i.test(p) || !vocal.test(p))
    if (!kept.some((p) => /^no vocals$/i.test(p))) kept.push('no vocals')
    if (kept.join(', ') !== out.caption) {
      out.caption = kept.join(', ')
      out.notes.push('Voices are off, so vocal words were removed from the style.')
    }
  }

  // The key is the sheet's spine; an empty one invites the drift the beginner
  // tests were chasing. The prompt says never leave it empty; this backstops it.
  if (!out.keyscale && keep.keyscale === undefined) out.keyscale = 'C major'
  if (keep.keyscale === undefined && out.keyscale === 'C major' && (SAD_WORDS.test(brief) || SAD_WORDS.test(out.caption))) {
    out.keyscale = 'A minor'
    out.notes.push('A sad brief in C major: moved to A minor, as the writer is told to do.')
  }

  // Briefs about moving bodies need a pulse. The writer read "epic music for a
  // gym video" as atmospheric (bpm 0, no drums): to the person that is a song
  // with no beat where they expected drive.
  const RHYTHMIC_USE = /\b(gym|workouts?|work.?outs?|fitness|training|sports?|running|jogging|cardio|part(y|ies)|dancefloor|dance|club|drive|driving video)\b/i
  if (RHYTHMIC_USE.test(brief)) {
    if (out.bpm === 0 && keep.bpm === undefined) {
      out.bpm = 128
      out.notes.push('A gym or party brief needs a pulse, so the tempo was set to 128.')
    }
    if (!/\b(drums?|drum kit|percussion|beat|808|909)\b/i.test(out.caption) && keep.caption === undefined) {
      out.caption += ', driving drum kit'
      out.notes.push('Added drums: music for moving to needs them named.')
    }
  }

  // The unit the authors use is the keyword, not the word: 8 to 12, diluting
  // past 15. Counted, never truncated, because cutting a list mid-keyword would
  // change the music for the worse.
  out.captionTags = countTags(out.caption)
  if (out.captionTags > TAG_TARGET.dilute) {
    out.notes.push(`The style carries ${out.captionTags} keywords. The authors' limit is ${TAG_TARGET.dilute}, past which they dilute each other.`)
  }

  // A caption carrying a tempo is the one thing the authors call out, so it is
  // stripped rather than trusted. The number still lives in its own field.
  const before = out.caption
  out.caption = out.caption
    .replace(/,?\s*\b\d{2,3}\s*(bpm|beats per minute)\b/gi, '')
    .replace(/,?\s*\bin\s+[A-G](#|b)?\s+(major|minor)\b/gi, '')
    .replace(/\s{2,}/g, ' ').replace(/\s+,/g, ',').replace(/,\s*$/, '').trim()
  if (out.caption !== before) out.strippedFromCaption = true

  // A caption of pure mood gives the model nothing to play, so it plays what it
  // has heard most, which is a song with a drum beat. Measured: "Mysterious and
  // mystic, with a haunting melody and ethereal textures, evoking a sense of
  // exploration and ancient secrets" produced exactly that on a request for a
  // temple bed. Ask again, naming the gap.
  if (keep.caption === undefined && out.captionTags < 6 && namesASound(out.caption)) {
    const denser = s.completion({
      modelId: id,
      history: [
        ...history,
        { role: 'assistant', content: JSON.stringify(sheet) },
        {
          role: 'user',
          content: `The style has only ${out.captionTags} keywords, which is too thin: the ` +
            'authors\' own examples carry twelve to fourteen. Rewrite the caption as a ' +
            'comma-separated list of 8 to 12 keywords, genre first, then two or three moods, ' +
            'then four or five specific instruments, then the vocal character, then a ' +
            'production word. Keep the same music. Return the corrected JSON object.'
        }
      ],
      stream: false,
      responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
    })
    try {
      const fixed = parseSheet(await denser.final)
      const n = countTags(fixed.caption)
      if (fixed.caption && n >= 6 && namesASound(fixed.caption)) {
        out.caption = String(fixed.caption).trim()
        out.captionTags = n
        out.notes.push(`The first style had ${countTags(sheet.caption)} keywords. Asked again for the density the authors publish.`)
      }
    } catch {}
  }

  if (keep.caption === undefined && !namesASound(out.caption)) {
    const again = s.completion({
      modelId: id,
      history: [
        ...history,
        { role: 'assistant', content: JSON.stringify(sheet) },
        {
          role: 'user',
          content: 'The caption names no genre and no instrument, only moods. That makes the ' +
            'model fall back on a generic song with a drum beat. Rewrite it naming at least one ' +
            'genre and at least two actual instruments or sound sources, and say "no percussion" ' +
            'if there should be none. Return the corrected JSON object.'
        }
      ],
      stream: false,
      responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
    })
    try {
      const fixed = parseSheet(await again.final)
      if (fixed.caption && namesASound(fixed.caption)) {
        out.caption = String(fixed.caption).trim()
        out.captionWords = out.caption.split(/\s+/).filter(Boolean).length
        out.notes.push('The first caption was all mood and named no instrument, which is what makes this model reach for a drum beat. Asked again.')
      } else {
        out.notes.push('This caption names no genre or instrument, only moods. That is what makes the model default to a song with a beat. Add what is actually playing, for example "low sustained cellos, breathy choir pad, no percussion".')
      }
    } catch {
      out.notes.push('This caption names no genre or instrument, only moods, which invites a drum beat. Add what is actually playing.')
    }
  }

  // Genre first, enough instruments to be a caption rather than a mood, and the
  // tradition the brief named still in there.
  const culture = CULTURES.find((c) => c.test.test(brief))
  const cultureLost = () => {
    if (!culture) return false
    const c = out.caption.toLowerCase()
    return !culture.genres.split(/,| or /).map((x) => x.trim()).filter(Boolean).some((g) => c.includes(g))
  }
  const faults = () => {
    const f = []
    if (!firstTagIsGenre(out.caption)) f.push('does not start with a genre')
    if (countInstruments(out.caption) < 2) f.push('names fewer than two instruments')
    if (cultureLost()) f.push('dropped the tradition the brief named')
    return f
  }

  let wrong = keep.caption === undefined ? faults() : []
  if (wrong.length) {
    const again = s.completion({
      modelId: id,
      history: [
        ...history,
        { role: 'assistant', content: JSON.stringify({ ...sheet, caption: out.caption }) },
        {
          role: 'user',
          content: `Your style list ${wrong.join(', and ')}. The authors require the genre first, ` +
            'then two or three moods, then four or five specific instruments.' +
            (culture ? ` The brief names a tradition: use ${culture.genres} as the genre and ` +
              `instruments from ${culture.instruments}. Keep whatever twist the brief adds on top.` : '') +
            ' Return the corrected JSON object.'
        }
      ],
      stream: false,
      responseFormat: { type: 'json_schema', json_schema: { name: 'song_sheet', schema: SCHEMA } }
    })
    try {
      const fixed = parseSheet(await again.final)
      if (fixed.caption && namesASound(fixed.caption)) {
        const kept = out.caption
        out.caption = String(fixed.caption).trim()
        out.captionTags = countTags(out.caption)
        if (faults().length >= wrong.length) out.caption = kept   // no better, keep the first
        else out.notes.push('Asked again for the genre and the instruments.')
      }
    } catch {}
    // Last resort, and mechanical: if a genre is in the list but not in front,
    // move it. "robotic, eerie, mechanical, industrial" is the right music with
    // the wrong word leading, and the authors' rule is that genre anchors first.
    wrong = faults()
    if (wrong.includes('does not start with a genre')) {
      const tags = out.caption.split(',').map((t) => t.trim()).filter(Boolean)
      const at = tags.findIndex((t) => GENRE_WORDS.some((g) => t.toLowerCase() === g || t.toLowerCase().includes(g)))
      if (at > 0) {
        tags.unshift(tags.splice(at, 1)[0])
        out.caption = tags.join(', ')
        out.notes.push(`Moved "${tags[0]}" to the front: genre anchors the style.`)
        wrong = faults()
      }
    }
    for (const f of wrong) out.notes.push(`The style ${f}.`)
  }

  // An atmospheric brief must not carry a pulse. A tempo says there is one and a
  // time signature says the music is metred; both invite percussion.
  // Everything musical is pinned (a production rule: every "off-tune" or "not in time"
  // complaint traced back to an unset field). Atmosphere gets a slow tempo rather than none: a
  // pinned 72 bpm solo piano came back with no percussion (bench t2, drum pattern 0.07 to 0.09).
  const atmospheric = ATMOSPHERIC.test(brief) && !RHYTHMIC.test(brief)
  if (keep.bpm === undefined && !out.bpm) {
    out.bpm = atmospheric ? 70 : /\b(sad|slow|calm|soft|gentle|lullaby|ballad|melanchol|doux|calme|lent)/i.test(brief) ? 72 : 100
    out.notes.push(`Tempo pinned at ${out.bpm} bpm: an open tempo is where takes drift out of time.`)
  }
  if (atmospheric && keep.bpm === undefined && out.bpm > 90) {
    out.notes.push(`Slowed to 70 bpm from ${out.bpm}: this reads as atmosphere.`)
    out.bpm = 70
  }
  if (keep.timesignature === undefined && !out.timesignature) out.timesignature = /\bwaltz|valse\b/i.test(brief) ? '3/4' : '4/4'

  // No singing means no singing language. The two together are incoherent and
  // the field was going out set on instrumental takes.
  if (out.instrumental && keep.vocalLanguage === undefined) out.vocalLanguage = ''

  // The language field only survives when the brief actually asked for one.
  if (keep.vocalLanguage === undefined && !out.instrumental) {
    const asked = ASKS_LANGUAGE.exec(brief)
    const code = asked ? LANGUAGE_CODES[asked[2].toLowerCase()] : null
    const written = lyricsLanguage(out.lyrics)
    if (code) {
      out.vocalLanguage = code
    } else if (written && written !== 'en') {
      // The lyrics are in another language: sing them in it.
      if (out.vocalLanguage !== written) out.notes.push(`The lyrics are in "${written}", so they are sung in "${written}".`)
      out.vocalLanguage = written
    } else if (out.vocalLanguage && out.vocalLanguage !== 'en') {
      // The failure this guards is narrow and was measured: a French brief came
      // back with English lyrics and `fr`, which asks the engine to sing English
      // words in French. `en` is left alone, because the lyrics this model
      // writes are English unless the brief asked otherwise, so `en` agrees with
      // them rather than contradicting them.
      out.notes.push(`Cleared the singing language. It had guessed "${out.vocalLanguage}" from the language you wrote your brief in, but the lyrics above are English. Set it yourself if you want them sung in another language.`)
      out.vocalLanguage = ''
    }
  }

  // Anything the person had already decided wins, always.
  for (const [k, v] of Object.entries(keep)) {
    if (v !== undefined && v !== null && v !== '') out[k] = v
  }
  return out
}

function clamp (v, lo, hi, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

/**
 * An explicit length in the brief, in seconds, or 0 when it names none.
 * Covers the ways people actually write one: "40s", "40 sec", "40 seconds",
 * "1:30", "2 min", "1m30", "about a minute", "ninety seconds",
 * "two and a half minutes", and the French a brief is often written in: "10 secondes",
 * "deux minutes", "une minute et demie", "trente secondes". Anything else is not a named length.
 */
const SMALL_NUMBERS = {
  a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90
}
const FRENCH_NUMBERS = {
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9,
  dix: 10, quinze: 15, vingt: 20, trente: 30, quarante: 40, cinquante: 50, soixante: 60
}
export function briefSeconds (brief) {
  const b = String(brief || '').toLowerCase()
  let m
  if ((m = b.match(/\b(\d+):([0-5]\d)\b/))) return clamp(Number(m[1]) * 60 + Number(m[2]), 4, 600, 0)
  if ((m = b.match(/\b(\d+)\s*m(?:in(?:ute)?s?)?\s*(?:(?:and|et)\s+)?(\d+)\s*s?\b/))) {
    return clamp(Number(m[1]) * 60 + Number(m[2]), 4, 600, 0)
  }
  if ((m = b.match(/\b(\d+)(?:[.,](5))?\s*m(?:in(?:ute)?s?)?\b/))) {
    return clamp(Number(m[1]) * 60 + (m[2] ? 30 : 0), 4, 600, 0)
  }
  if ((m = b.match(/\b(\d+)\s*sec(?:ondes?|onds?|s)?\b/))) return clamp(Number(m[1]), 4, 600, 0)
  // A bare "40s" is a length, but "808s" is a drum machine, "90s" is an era and
  // "2010s" is a decade. The guard list loses "60s" meaning sixty seconds, which
  // "60 sec" or "1 min" still says unambiguously.
  // Every bare Ns in the text gets a look: "80s drums ... 40s" names an era
  // AND a length, and stopping at the first match missed the second.
  for (const hit of b.matchAll(/\b(\d+)\s*s\b/g)) {
    const n = Number(hit[1])
    const gear = [303, 606, 707, 727, 808, 909]
    const era = n === 60 || n === 70 || n === 80 || n === 90 || (n >= 1900 && n <= 2030)
    if (!gear.includes(n) && !era && n <= 600) return clamp(n, 4, 600, 0)
  }
  if ((m = b.match(/\b(a|one|two|three|four|five)\s+and\s+a\s+half\s+min(?:ute)?s?\b/))) {
    return clamp(SMALL_NUMBERS[m[1]] * 60 + 30, 4, 600, 0)
  }
  if ((m = b.match(/\bhalf\s+a\s+min(?:ute)?\b/))) return 30
  if ((m = b.match(/\b(a|one|two|three|four|five|six|seven|eight|nine|ten)\s+min(?:ute)?s?\b/))) {
    return clamp(SMALL_NUMBERS[m[1]] * 60, 4, 600, 0)
  }
  if ((m = b.match(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\s]five)?\s+sec(?:ond)?s?\b/))) {
    return clamp(SMALL_NUMBERS[m[1]] + (/five\s+sec/.test(m[0]) ? 5 : 0), 4, 600, 0)
  }
  if ((m = b.match(/\b(une?|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\s+minutes?(\s+et\s+demie)?\b/))) {
    return clamp(FRENCH_NUMBERS[m[1]] * 60 + (m[2] ? 30 : 0), 4, 600, 0)
  }
  if ((m = b.match(/\b(dix|quinze|vingt|trente|quarante|cinquante|soixante)(?:[-\s]cinq)?\s+secondes?\b/))) {
    return clamp(FRENCH_NUMBERS[m[1]] + (/cinq\s+sec/.test(m[0]) ? 5 : 0), 4, 600, 0)
  }
  return 0
}

/** One JSON object out of a completion, with any reasoning block removed. */
function parseSheet (final) {
  const raw = String(final?.contentText ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim()
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('the writing model did not return a song sheet')
  }
}

// ---------------------------------------------------------------------------
// The prompt adapter: rewrites a brief for the engine's strengths without
// changing what the person wants. The diff the UI draws is the teaching.
// ---------------------------------------------------------------------------

const ADAPT_SYSTEM = `You rewrite one music brief so a local music model performs at its best. Reply as JSON: {"adapted": "<the rewritten brief>"}.

THE MODEL'S STRENGTHS AND LIMITS
It reads sound descriptions, not music history: it does not know artists, bands or songs. It
follows concrete genre, mood, instrument and production words. It takes exactly one era. It
reads an explicit length. Vague words ("nice", "cool", "good vibes") steer nothing.

THE RULES
1. Keep the person's intent, language and length. Never add ideas they did not ask for.
2. Replace artist or song references with the sound they imply ("like Hendrix" -> "70s bluesy
   distorted electric guitar, wah-wah").
3. Prefer these proven words when they fit what the person means.
   Moods: ${CHIPS.find((g) => g[0] === 'Mood')[1].join(', ')}.
   Instruments: ${CHIPS.find((g) => g[0] === 'Instruments')[1].join(', ')}.
   Production: ${CHIPS.find((g) => g[0] === 'Production')[1].join(', ')}.
4. Name 2 to 5 specific instruments ("grand piano" beats "piano").
5. One era at most. Two decades blur, so keep the dominant one.
6. Say "instrumental" when no voice is wanted; describe the voice (gender, technique,
   delivery) when one is.
7. Keep an explicit length if the brief names one; never invent a length.
8. Touch nothing that already works. A good brief comes back almost unchanged.
9. The result is one flowing brief sentence or two, not a list, under 60 words.`

export async function adapt (brief) {
  const s = await ensureSdk()
  const id = await ensureLoaded()
  // "40s" reads as a length to briefSeconds and as a decade to the model, so
  // the ambiguity is resolved in code before the model ever sees it.
  const asked = briefSeconds(brief)
  let prepared = String(brief)
  if (asked) {
    prepared = prepared.replace(/\b(\d+)\s*s\b/, (m, n) => Number(n) === asked ? `${asked} seconds` : m)
  }
  const run = s.completion({
    modelId: id,
    history: [
      { role: 'system', content: ADAPT_SYSTEM },
      { role: 'user', content: prepared }
    ],
    stream: false,
    responseFormat: {
      type: 'json_schema',
      json_schema: {
        name: 'adapted_brief',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['adapted'],
          properties: { adapted: { type: 'string', description: 'The rewritten brief' } }
        }
      }
    }
  })
  const out = parseSheet(await run.final)
  let adapted = String(out.adapted || '').trim()
  if (!adapted) throw new Error('the writing model returned nothing to adapt')
  // Rule 7, enforced in code: a named length survives the rewrite verbatim,
  // spelled out so it can never be read as a decade again.
  if (asked && !new RegExp(`\\b${asked} seconds?\\b`).test(adapted)) {
    adapted = adapted.replace(/[.\s]+$/, '') + `, ${asked} seconds.`
  }
  return adapted
}
