import { CHIPS } from './vocab.mjs'

/**
 * The caption, conformed to the rules the ACE-Step 1.5 authors state.
 *
 * From docs/en/Tutorial.md in ace-step/ACE-Step-1.5 and their published example
 * tag sets:
 *
 * - The caption is a comma-separated keyword list. Genre anchors the front,
 *   then mood, instruments, vocal character, production, era. Natural language
 *   is accepted too, but prose spends its budget on words the model cannot use:
 *   "Robotic Mexican folk, with mechanical guitar and electronic accordion,
 *   blending traditional sounds with digital textures" is sixteen words and
 *   four keywords.
 * - **5 to 12 keywords.** Past 15 they dilute each other.
 * - Specific beats vague: "grand piano" over "piano".
 * - Tempo, key and time signature NEVER go in the caption. They are parameters.
 * - Conflicts are the failure mode the authors name twice: "models are not good
 *   at resolving conflicts". A lead vocal named in an instrumental request is
 *   one, and so is "no vocals" in a request that has lyrics.
 * - A wordless choir is NOT a conflict: their own cinematic example carries
 *   "choir ooh" and "no vocals" in the same caption.
 *
 * This module is the mechanism for those rules, because a rule that lives only
 * in a system prompt is a rule that gets ignored.
 */

/** The recommended keyword count, shown in the UI as a target. */
export const TAG_TARGET = { low: 5, high: 12, dilute: 15 }

/**
 * "Avoid stacking: limit to one primary genre plus one modifier maximum." So a
 * list that opens "mariachi, mexican, eerie, mechanical, banda, norteno" keeps
 * the first two genres and drops the third, which is the one competing with
 * them rather than adding to them.
 */
const GENRES = new Set(CHIPS.filter(([g]) => g === 'Genre').flatMap(([, w]) => w).map((w) => w.toLowerCase()))
const MAX_GENRES = 2

/** Tempo, key and time signature: parameters, not caption words. */
const META = /(\b\d{2,3}\s*bpm\b|\bbpm\s*\d{2,3}\b|\bin\s+[A-G][#b]?\s+(major|minor)\b|\b[A-G][#b]?\s+(major|minor)\b|\b\d\s*\/\s*\d\b|\btempo\b)/i

/** A named singer or lead line, which an instrumental take must not ask for. */
const LEAD_VOCAL = /(lead vocal|male vocals?|female vocals?|rap vocals?|spoken word|whispered vocal|gang vocals?|child vocals?|\bsinger\b|\bsinging\b|\bsung\b|falsetto|belting|ad-lib|harmonies)/i

/** A choir that sings words. Instrumentally, the authors write "choir ooh". */
const WORD_CHOIR = /(layered choir|gospel choir|choir)/i

const NO_VOCALS = /^(no vocals?|instrumental|without vocals?)$/i

/** A length written into the style ("30 seconds", "2 min"): it has its own field. */
const LENGTH = /^(about\s+)?(\d+(\.\d+)?|a|one|two|three|ten|twenty|thirty|forty|fifty|sixty|ninety)[\s-]*(s|sec|secs|seconds?|min|mins|minutes?)( long)?$|^(\d+:\d{2})$|^(short|long) (song|track|piece)$/i

/**
 * Sound safety, from listening campaigns on this engine: words this
 * engine turns into artefacts, each with what it did and what replaces it. Applied to Wish
 * captions, where nobody chose the words by hand; Craft keeps what the person typed.
 *   [pattern, replacement or null to drop, why]
 */
const RISKY = [
  [/^(bright|brilliant|shimmer(ing)?|sizzl(ing|e)|airy|crisp|sparkl(ing|y)|glossy)$/i, null, 'hiss above 16 kHz'],
  [/^(bright )?modern master(ing)?$|^bright modern master$/i, 'polished studio recording', 'hiss above 16 kHz'],
  [/^(bright|shimmer(ing)?|sizzling|airy|crisp|sparkling|glossy) (.+)$/i, '$3', 'hiss above 16 kHz'],
  [/^(wide|ultra[- ]wide|huge) stereo$|^stereo width$|^panning$/i, 'centered stable stereo image', 'the sound wandered side to side'],
  [/^warm analog$/i, 'warm', 'summoned a loud organ nobody asked for'],
  [/^(heavy )?sub[- ]?(weight|bass drops?|drops?)$|^heavy sub$/i, null, 'saturated the low end'],
  [/^(hand ?claps?|claps?)$/i, null, 'claps come out too loud and bright', 'clap'],
  // Not "soft drums": on an energetic song a softening word collapses it into a ballad.
  [/^909( drums| hats| hi-?hats)?$/i, 'drum machine', 'trebly hats', '909'],
  [/^(hi-?hat driven|crisp hi-?hats)$/i, null, 'trebly hats', 'hi-?hat']
]

/**
 * The style made safe for this engine: risky words replaced or dropped, a length moved out, and
 * one lead named "forward" (the one balance word the engine obeys in listening tests: balance by
 * naming the lead, never by hushing the rhythm section). `brief` keeps what the person asked for
 * by name: a brief that says "claps" keeps its claps.
 */
export function makeSoundSafe (caption, brief = '') {
  const notes = []
  let tags = String(caption || '').split(',').map((t) => t.trim()).filter(Boolean)
  tags = tags.flatMap((t) => {
    if (LENGTH.test(t)) { notes.push(`"${t}" moved out of the style, the length has its own field`); return [] }
    for (const [re, to, why, askedBy] of RISKY) {
      if (!re.test(t)) continue
      if (askedBy && new RegExp(`\\b${askedBy}`, 'i').test(brief)) return [t]
      const next = to === null ? null : t.replace(re, to)
      notes.push(next ? `"${t}" became "${next}" (${why})` : `dropped "${t}" (${why})`)
      return next ? [next] : []
    }
    return [t]
  })
  // Deduplicate after replacements ("bright piano" -> "piano" may repeat).
  tags = tags.filter((t, i) => tags.findIndex((u) => u.toLowerCase() === t.toLowerCase()) === i)
  if (!tags.some((t) => /\bforward\b/i.test(t))) {
    // A sung song: the voice leads, or it sinks under the bed. Otherwise the first melodic
    // instrument (never the drums or the bass, which carry no melody).
    const usable = (t, i) => i > 0 && !/\b(no|without)\b/i.test(t) && !/choir ooh/i.test(t)
    let lead = tags.findIndex((t, i) => usable(t, i) && /\b(vocals?|voice|singer|choir)\b/i.test(t))
    if (lead < 0) lead = tags.findIndex((t, i) => usable(t, i) && INSTRUMENT_HEAD.test(t) && !/\b(drums?|percussion|kick|snare|hats?|bass)\b/i.test(t))
    if (lead > 0) {
      notes.push(`"${tags[lead]}" leads: marked forward`)
      tags[lead] = `${tags[lead]} forward`
    }
  }
  return { caption: tags.join(', '), notes }
}

/** The instrument nouns a lead can be (not drums or bass: the lead carries the melody). */
const INSTRUMENT_HEAD = /\b(piano|guitar|guitars|violin|cello|strings|synth|synthesizer|rhodes|organ|flute|saxophone|sax|trumpet|horns?|brass|harp|marimba|kalimba|vibraphone|accordion|mandolin|banjo|sitar|oud|clarinet|oboe|bells|pad|lead|choir|vocals?|voice)\b/i

/**
 * @param {string} caption raw text from the sheet
 * @param {{instrumental: boolean}} opts
 * @returns {{caption: string, tags: string[], notes: string[]}}
 */
export function conformCaption (caption, opts = {}) {
  const instrumental = !!opts.instrumental
  const notes = []
  let tags = String(caption || '').split(',').map((t) => t.trim()).filter(Boolean)

  const seen = new Set()
  tags = tags.filter((t) => {
    const k = t.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })

  tags = tags.filter((t) => {
    if (!META.test(t)) return true
    notes.push(`"${t}" moved out of the style, it has its own field`)
    return false
  })

  if (instrumental) {
    tags = tags
      .filter((t) => !NO_VOCALS.test(t))
      .filter((t) => {
        if (!LEAD_VOCAL.test(t)) return true
        notes.push(`dropped "${t}", this take is instrumental`)
        return false
      })
      .map((t) => {
        if (!WORD_CHOIR.test(t) || /choir ooh/i.test(t)) return t
        notes.push(`"${t}" became "choir ooh", wordless`)
        return 'choir ooh'
      })
    tags.push('no vocals')
  } else {
    tags = tags.filter((t) => {
      if (!NO_VOCALS.test(t)) return true
      notes.push(`dropped "${t}", this take has voices`)
      return false
    })
  }

  let genres = 0
  tags = tags.filter((t) => {
    if (!GENRES.has(t.toLowerCase())) return true
    genres += 1
    if (genres <= MAX_GENRES) return true
    notes.push(`dropped the third genre "${t}", two is the authors' limit`)
    return false
  })

  if (tags.length > TAG_TARGET.dilute) {
    notes.push(`${tags.length} keywords, past ${TAG_TARGET.dilute} they dilute`)
  }

  return { caption: tags.join(', '), tags, notes }
}

/** How many keywords a caption carries, for the counter next to the field. */
export function countTags (caption) {
  return String(caption || '').split(',').map((t) => t.trim()).filter(Boolean).length
}
