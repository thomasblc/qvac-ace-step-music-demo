# QVAC ACE-Step Music Studio Demo

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/badges/built-with-qvac-dark-mode-landscape-transparent.svg">
  <img alt="Built with QVAC" src="docs/badges/built-with-qvac-light-mode-landscape-transparent.svg" width="200">
</picture>

A demo of a music studio that runs entirely on your own computer. Describe a track in one sentence
and the open ACE-Step 1.5 model writes it; add sound effects, a spoken voice-over or a cloned
voice, then lay everything out on a timeline and export the mix. It is built with the
[QVAC SDK](https://qvac.tether.io), and nothing is uploaded: no account, no API key, no cloud.

![The Music view](docs/screenshot.png)

This is an example to learn from and build on, not a finished product.

## What It Does

| View | What you do there | Model |
|---|---|---|
| Music, Wish | Write one sentence, get a full song sheet and the music | Qwen3 4B writes the sheet, ACE-Step 1.5 plays it |
| Music, Craft | Set every field yourself: style, lyrics, tempo, key, length, quality | ACE-Step 1.5 |
| Takes | Cover a take in a new style, change one part, make it longer, restyle it, check its loudness | ACE-Step 1.5 |
| Voice | Type words, pick a voice and a language, get a spoken wav | Supertonic 3 |
| Create voice | Clone a voice from a short recording of your own | QVAC audio8 voice model |
| Sound FX | Describe a sound ("rain on a tin roof"), get a clip of 4 to 30 seconds | MOSS-SoundEffect v2 |
| Arrange | Drag takes, sounds and voices onto tracks and export one mix | ffmpeg |
| Library | Everything you made or imported, ready to play, export or reuse | |

## Requirements

- **Node.js 22** or newer.
- **ffmpeg** on your `PATH` (`brew install ffmpeg` on macOS). It converts imports, writes exports
  and builds mixes.
- **Memory:** about 8 GB free for music alone. The optional writing model (Wish), the 4B planner
  and sound effects each load on top of it, so 16 GB or more is the comfortable size, and 32 GB
  lets you use everything.
- **Disk:** 3.3 GB for the essential music model, about 18 GB with every optional model.
- Tested on a MacBook Pro with an Apple M5 Max and 36 GB of memory, macOS. The QVAC addons also
  publish builds for Linux and Windows; those were not tested with this demo.

## Install and Run

```bash
git clone https://github.com/thomasblc/qvac-ace-step-music-demo
cd qvac-ace-step-music-demo
npm install
npm start
```

Then open http://localhost:3108. To use another port: `PORT=4000 npm start`. The server listens on
127.0.0.1 only.

## First Run

Nothing downloads on its own. On first start the app has no model, and a banner offers
**Download 3.3 GB**: that fetches the four stages of ACE-Step 1.5 from the QVAC model registry into
`~/.qvac/models`, where every QVAC app shares them. **More info** (bottom left) lists every model
with a **Get** button for the optional ones.

| Model | Size | Needed for | How to get it |
|---|---|---|---|
| ACE-Step 1.5: text encoder, songwriter, audio decoder, fast generator | 3.3 GB | All music | The banner, or More info |
| ACE-Step 1.5 generator, 50 steps | 2.5 GB | Quality: Detailed | More info |
| Qwen3 4B | 2.5 GB | Wish and Boost prompt | More info |
| MOSS-SoundEffect v2 | 3.5 GB | Sound FX | More info |
| Supertonic 3 | 0.13 GB | Voice | Downloads the first time you press Speak it |
| audio8 voice model | 1.3 GB | Create voice | Downloads the first time you speak with a cloned voice |
| ACE-Step 1.5 planner 4B | 4.5 GB | Fewer loops on long instrumentals (optional) | Manual, see below |
| MiniMax-Music3 | 12.7 GB | Quality: Richer vocals (optional) | Bring your own, see below |

**The 4B planner.** The songwriter stage plans the whole piece before the generator plays it, and
the bigger planner repeats itself less. It is not in the QVAC registry; get it from the community
GGUF build on Hugging Face (MIT):

```bash
mkdir -p ~/.qvac/models/acestep-hf
curl -L -o ~/.qvac/models/acestep-hf/acestep-5Hz-lm-4B-Q8_0.gguf \
  https://huggingface.co/Serveurperso/ACE-Step-1.5-GGUF/resolve/main/acestep-5Hz-lm-4B-Q8_0.gguf
```

Restart the app and a **Planner** control appears in Craft, set to Large by default.

**MiniMax-Music3** is not distributed by QVAC (MiniMax-Music3 Community License). If you have the
weights, put `mm3-lm-*.gguf` and `mm3-synth-*.gguf` in one folder and point the app at it from More
info, or start with `MM3_DIR=/path/to/folder npm start`. Everything except Richer vocals works
without it.

## Using the App

### Music: Wish

1. Write what you want in one sentence: what it is for, how it should feel, how long. For example
   "a calm lo-fi beat for a study video, two minutes" or "a 30 second upbeat jingle with piano and
   strings". The example chips under the box fill it for you.
2. Choose **Voices** on or off (sung lyrics or an instrumental) and how many **Takes** to make,
   1 to 4.
3. Press **Make music**. The writing model turns your sentence into a song sheet (style keywords,
   lyrics, tempo, key, time signature, length), then ACE-Step renders each take.

Wish plays it safe on purpose: it pins the key and tempo, keeps to four instruments or fewer, and
removes words this model turns into hiss or harsh highs. Two optional helpers sit under the box:

- **Upload style guide:** a Markdown file describing your sound (a brand, a channel, a project).
  The writing model reads every brief through it.
- **Boost prompt for model:** rewrites your sentence in the words the music model responds to and
  shows the changes in green and red. **Apply** keeps them, **Keep mine** discards them.

### Music: Craft

Craft shows the whole song sheet, and every field you edit stays as you wrote it. Build the style
with the Genre, Voice and Era pickers and the Mood, Instruments and Production chips (five show
per row, the + count opens the rest, 59 instruments in all), or type it yourself. **Write the sheet** asks the
writing model to fill the fields you have not touched from a sentence.

| Field | What it does |
|---|---|
| Style | Comma-separated keywords: genre, mood, instruments, vocal type, production, era |
| Guidance | How strictly the 50-step generator follows the style (no effect on Fast) |
| Tempo, Key, Time | Leave on auto, or pin them: pinned values are respected |
| Lyrics & voice | Lyrics with section tags such as `[Verse]` and `[Chorus]`, or instrumental |
| Language | The singing language |
| Length | Seconds of music |
| Seed | The random start of a take; leave it on auto for a new one each time |
| Takes | 1 to 4 versions, rendered one after another |
| Quality | Fast (8 steps), Detailed (50 steps), Richer vocals (MiniMax, if installed) |
| Planner | Standard (0.6B) or Large (4B), shown when the 4B planner is installed |
| Output | wav, m4a or flac, more under Advanced |

### Takes

Each take appears on the right with its waveform, its settings and any change the app made to
your request. Under **More…**:

- **Cover it:** type a new style ("orchestral", "jazz trio") and the take's melody, chords and
  structure are played again in it. To cover a song of your own, import it with **Drop Song file**
  and press **Cover it** next to it.
- **Change this part:** drag across the waveform to select a range, say what happens there ("analog
  synth solo"), and only that part is rewritten.
- **Make it longer:** adds up to 60 seconds at the end, following the music before it. It tends to
  write an ending, so extend in short steps.
- **Restyle it:** rewrites the whole track from one description to another ("dark synthwave").

Change this part, Make it longer and Restyle it always run on the fast generator.
- **More like this:** new takes from the same sheet with new seeds.
- **Sound quality check:** measures loudness, true peak and the high end, and can fix them into a
  new file or in place.

**Export…** saves a take as wav, flac, m4a, mp3, aiff, alac, opus, ogg and more.

### Voice and Create Voice

**Voice** turns text into speech with four built-in voices (Male 1 and 2, Female 1 and 2) in
English, Spanish, Portuguese, French, German, Italian, Korean or Japanese. The wav lands in the
Library, ready for the Arrange timeline.

**Create voice** clones a voice: give it a name, 10 to 30 seconds of clean speech with no music or
noise, and the exact words the recording says. The new voice joins the picker in Voice. Only clone
voices you have the rights to.

### Sound FX

Describe the sound, pick a length (4, 8, 15 or 30 seconds) and a quality. Quality sets the number
of steps, and the time does not depend on the length: Fast takes about 25 seconds, Standard about
50 and Best about 100 on the test machine. **Avoid** takes words for what you do not want to hear.
Quiet sounds are brought up to a usable level automatically.

### Arrange

Add takes, sounds and voices, drag them along the tracks, set each track's gain or mute it, and
press **Mix**. The mix is rendered with ffmpeg and saved to the Library.

## Prompting ACE-Step

Most of the quality comes from how the style is written. These rules come from the ACE-Step 1.5
authors' own tutorial and examples, and the app applies them for you in Wish.

- **The style is a list of keywords, not a sentence.** Genre first, then two or three moods, four
  or five specific instruments, the vocal character, one or two production words and an era. The
  authors' own example: `lo-fi hip-hop, boom bap, dusty drums, vinyl crackle, jazz sample, upright
  bass, rhodes piano, muted trumpet, male vocals, rap vocals, laid-back, warm, 90s`
- **Use 5 to 12 keywords.** Past 15 they dilute each other.
- **Be specific.** "grand piano" works better than "piano", "fingerpicked acoustic guitar" better
  than "guitar".
- **Keep tempo, key and time signature out of the style.** They have their own fields, and a
  pinned field beats anything written in the style.
- **Avoid conflicts.** A lead vocal in an instrumental, or "no vocals" with lyrics, is the failure
  the authors warn about most.
- **One main genre plus one modifier.** A third genre gets lost.
- **Name what plays.** A style made only of moods produces a default drum beat. Write "no
  percussion" when there should be none.
- **Put structure in the lyrics, never in the style.** `[Intro]`, `[Verse]`, `[Chorus]`,
  `[Bridge]`, `[Outro]` shape the arrangement. For an instrumental, describing a section helps on
  long pieces, for example `[Bridge - drums drop out, different chords]`.
- **Lyrics:** 6 to 10 syllables a line, about 90 to 140 words for every 47 seconds. Two verses and
  two choruses need 120 seconds or more.

## Speed and Limits

Measured on the test machine (Apple M5 Max, 36 GB). Compute time divided by the length of the
music, so lower is faster:

| Quality | Time per second of music | Notes |
|---|---|---|
| Fast, 8 steps | 0.12 to 0.29 | A 60 second track in 7 to 17 seconds |
| Detailed, 50 steps | 0.56 to 0.76 | The quality reference, the only one where Guidance acts |
| Richer vocals, MiniMax-Music3 | about 4.4 | Stronger singing, no editing |

Limits worth knowing before you start:

- **Loops on some genres.** Lo-fi and orchestral instrumentals can repeat a 10 second phrase. The
  4B planner cuts this a lot (measured repetition 0.59 with the standard planner, 0.39 with the
  4B, over 24 takes of 90 seconds) for about 6 seconds more per take.
- **Short lengths end early.** Asked for 10 seconds, the model may stop after 4 to 7 and pad with
  silence. The app asks for more than you set, then trims the silence and fades anything past
  your length.
- **A cover keeps the band.** It follows the source's melody and chords, but the drums and the
  lead instrument tend to come back whatever style you ask for. It is a re-arrangement in another
  genre, not a solo piano version.
- **Surprise takes ignore the length.** Rolling a surprise gives a song, not a duration.

## How It Works

```
public/        the page: plain HTML, CSS and JavaScript, no build step
server.js      a small Node HTTP server: models, the render queue, imports, exports, mixes
engine/        one short Bare process per render (worker.cjs), per sound effect (sfx.cjs),
               and a probe of what the installed addon accepts (caps.cjs)
lib/           the song-sheet writer and its guards (sheet.mjs), the style rules (caption.mjs),
               the vocabulary (vocab.mjs), speech (speak.mjs), sound effects (sfx.mjs)
```

- **Music** runs on `@qvac/audiogen-ggml`, QVAC's native ACE-Step engine. It is a Bare addon, so
  Node cannot load it directly: every render is a separate `bare engine/worker.cjs` process, one
  at a time, which also keeps memory predictable.
- **The writing model, speech and voice cloning** go through `@qvac/sdk`: `loadModel`,
  `completion` and `textToSpeech`. Model files come from the QVAC registry with `downloadAsset`.
- **Sound effects** run on `@qvac/tts-ggml` (MOSS-SoundEffect v2), also in its own Bare process.
- **What the engine accepts is read, not assumed.** At startup `engine/caps.cjs` asks the
  installed addon which options it takes, and the page only offers those.
- **A rule the model was told is not trusted.** Every guard in `lib/sheet.mjs` and
  `lib/caption.mjs` exists because an instruction in the prompt was measured being ignored, so it
  is enforced in code.

Files you make stay in this folder: takes in `out/`, imports, voice-overs, sounds and mixes in
`library/`, cloned voices in `voices/`. All three are git-ignored.

Environment variables: `PORT`, `HOST`, `MM3_DIR`, `ACESTEP_DIR` (an extra folder to search for
ACE-Step files).

## Models and Licences

The code is Apache 2.0, see [LICENSE](LICENSE). No model weights are included; each model is
under its own licence:

- ACE-Step 1.5: [ace-step/ACE-Step-1.5](https://github.com/ace-step/ACE-Step-1.5), MIT.
- MOSS-SoundEffect v2: [OpenMOSS](https://github.com/OpenMOSS).
- MiniMax-Music3: MiniMax-Music3 Community License, not distributed here.
- Qwen3 4B, Supertonic 3 and the audio8 voice model: downloaded from the QVAC registry under their
  own licences.

The Geist typeface in `public/assets` is under the SIL Open Font License 1.1, with its licence file
next to it.

QVAC documentation: [docs.qvac.tether.io](https://docs.qvac.tether.io). More examples:
[tetherto/qvac-examples](https://github.com/tetherto/qvac-examples).
