// QVAC MUSIC DESK - the client
// ---------------------------------------------------------------------------
// Two modes, one object underneath both of them.
//
//   Prompt  describe it in a sentence. Write the sheet expands it with a local
//           model; Surprise me hands the whole job to the music model's own LM.
//   Manual  pick presets and fill the fields, with no model in the loop.
//
// Both write the same sheet, so switching modes never loses work and a field you
// touched is never overwritten by an expansion.
//
// UI COPY RULE, after a round of feedback: no standing paragraphs. Explanation
// lives in a `title` on a help glyph, in a placeholder, or nowhere. A control
// the eye has to hunt for behind three lines of grey text is a worse control.
//
// The sheet is the shared artefact. That is the whole design: the friendly door
// has no ceiling, the expert door is not a mode you graduate into, and a field
// you have touched is never overwritten by an expansion.
//
// There is no engine switch. Every task that takes audio in is ACE-Step only,
// and on the one task where both engines work it is a speed trade, so the
// server routes and the top bar reports what ran, after the fact.
// ---------------------------------------------------------------------------

(function () {
  var $ = function (id) { return document.getElementById(id) }
  var el = function (tag, cls, html) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (html !== undefined) n.innerHTML = html
    return n
  }
  var icon = function (n, cls) { return '<svg class="icon' + (cls ? ' ' + cls : '') + '"><use href="#i-' + n + '"/></svg>' }
  var esc = function (s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
    })
  }

  // ---------- state ----------
  var st = {
    caps: null,
    writer: null,
    vocab: null,
    models: null,
    machine: null,
    library: [],
    takes: [],
    job: null,
    pending: 0,
    // Fields the person has edited. Never recomputed by an expansion.
    touched: {},
    moreOpen: {},  // take ids whose deep verbs are unfolded
    prefer: 'detailed',  // 50 steps: quality matters more than the wait
    planner: 'large',    // the LM that lays the song out: 4B (Hugging Face) when present, else the 0.6B
    mode: 'prompt',
    catalogue: null,
    download: null,
    sheetOpen: false,
    openVerb: null,    // { takeId, verb }
    range: null        // { takeId, from, to }
  }

  var audio = new Audio()
  var playing = null
  audio.addEventListener('ended', function () {
    // A selected range on the playing take loops instead of ending.
    if (playing && st.range && st.range.file === playing && st.range.to > st.range.from) {
      audio.currentTime = st.range.from
      audio.play().catch(function () {})
      return
    }
    playing = null; renderTakes()
  })
  // The playhead moves on the playing take's waveform, nowhere else, and a
  // selected range on it plays as a loop.
  audio.addEventListener('timeupdate', function () {
    if (!playing) return
    if (st.range && st.range.file === playing && st.range.to > st.range.from &&
        audio.currentTime >= st.range.to) {
      audio.currentTime = st.range.from
    }
    var cv = document.querySelector('canvas.wave[data-file="' + CSS.escape(playing) + '"]')
    if (cv && cv._paint) cv._paint()
  })

  // Two voices: 'warn' (amber triangle) for problems, 'info' (acqua dot) for
  // status that merely says the desk is doing what was asked. Problems are the
  // default so every error path stays a warning without saying so.
  function toast (msg, kind) {
    var info = kind === 'info'
    $('toast-text').textContent = msg
    $('toast').classList.toggle('info', info)
    $('toast-icon').setAttribute('href', info ? '#i-info' : '#i-warn')
    $('toast').hidden = false
    clearTimeout(toast._t)
    toast._t = setTimeout(function () { $('toast').hidden = true }, 9000)
  }

  function api (path, body) {
    return fetch(path, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok || j.error) throw new Error(j.error || ('HTTP ' + r.status))
        return j
      })
    })
  }

  function secs (n) {
    if (n === null || n === undefined) return '-'
    var s = Math.round(n * 10) / 10
    if (s < 60) return s + ' s'
    return Math.floor(s / 60) + 'm ' + String(Math.round(s % 60)).padStart(2, '0') + 's'
  }

  // ============================================================
  // The sheet: reading it, writing it, and remembering what is yours
  // ============================================================

  function sheetFromForm () {
    var voices = $('has-voices').checked
    return {
      caption: $('caption').value.trim(),
      lyrics: voices ? $('lyrics').value : '[Instrumental]',
      instrumental: !voices,
      bpm: Number($('bpm').value) || 0,
      keyscale: $('keyscale').value,
      timesignature: $('timesignature').value,
      vocalLanguage: $('vocal-language').value,
      duration: Number($('duration').value)
    }
  }

  /**
   * Writes a sheet into the form, skipping anything the person has edited.
   * `force` is for a starter card, where the whole point is to replace what is
   * there.
   */
  function sheetToForm (sheet, force) {
    var keep = force ? {} : st.touched
    if (sheet.caption !== undefined && !keep.caption) $('caption').value = sheet.caption
    if (sheet.instrumental !== undefined && !keep.instrumental) {
      $('has-voices').checked = !sheet.instrumental
    }
    if (sheet.lyrics !== undefined && !keep.lyrics && sheet.lyrics !== '[Instrumental]') {
      $('lyrics').value = sheet.lyrics
    }
    if (sheet.bpm !== undefined && !keep.bpm) $('bpm').value = sheet.bpm
    if (sheet.keyscale !== undefined && !keep.keyscale) $('keyscale').value = sheet.keyscale
    if (sheet.timesignature !== undefined && !keep.timesignature) $('timesignature').value = sheet.timesignature
    if (sheet.vocalLanguage !== undefined && !keep.vocalLanguage) $('vocal-language').value = sheet.vocalLanguage
    if (sheet.duration !== undefined && !keep.duration) $('duration').value = sheet.duration
    if (force) st.touched = {}
    syncSheet()
  }

  /** The sliders' cyan fill follows their value; CSS reads --fill. */
  function rangeFill (el) {
    var min = Number(el.min) || 0
    var max = Number(el.max) || 100
    var pct = max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0
    el.style.setProperty('--fill', pct + '%')
  }
  function wireRangeFill () {
    Array.prototype.forEach.call(document.querySelectorAll('input[type=range]'), function (el) {
      rangeFill(el)
      el.addEventListener('input', function () { rangeFill(el) })
    })
  }

  /**
   * Library tooltips for the .help buttons: their title text moves to
   * data-tip at boot (so the browser's own tooltip stands down) and a white
   * card floats above on hover or focus.
   */
  function wireTips () {
    var tip = el('div', 'tip')
    tip.hidden = true
    document.body.appendChild(tip)
    function show (b) {
      var text = b.getAttribute('data-tip')
      if (!text) return
      tip.textContent = text
      tip.hidden = false
      var r = b.getBoundingClientRect()
      var w = Math.min(300, tip.offsetWidth)
      var x = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2))
      tip.style.left = x + 'px'
      tip.style.top = Math.max(8, r.top - tip.offsetHeight - 10) + 'px'
      tip.style.setProperty('--beak', (r.left + r.width / 2 - x - 7) + 'px')
    }
    function hide () { tip.hidden = true }
    document.addEventListener('mouseover', function (e) {
      var b = e.target.closest ? e.target.closest('.help') : null
      if (!b) return hide()
      if (b.title) { b.setAttribute('data-tip', b.title); b.removeAttribute('title') }
      show(b)
    })
    document.addEventListener('focusin', function (e) {
      var b = e.target.closest ? e.target.closest('.help') : null
      if (!b) return hide()
      if (b.title) { b.setAttribute('data-tip', b.title); b.removeAttribute('title') }
      show(b)
    })
    document.addEventListener('scroll', hide, true)
  }

  /** The copy boxes grow with their text instead of scrolling. */
  function autoGrow (ta) {
    // Hidden boxes measure as lies, and measuring at 'auto' can read a
    // stretched height and ratchet upward forever. Zero first: scrollHeight
    // is then the content's own height, nothing else's.
    if (!ta || ta.offsetParent === null) return
    ta.style.height = '0'
    ta.style.height = (ta.scrollHeight + 2) + 'px'
  }
  ;['brief', 'caption'].forEach(function (id) {
    $(id).addEventListener('input', function () { autoGrow($(id)) })
  })

  /** A select resting on Auto greys out like a placeholder. */
  function tintSelects () {
    Array.prototype.forEach.call(document.querySelectorAll('select'), function (s) {
      s.classList.toggle('is-auto', s.value === '')
    })
  }
  document.addEventListener('change', function (e) {
    if (e.target && e.target.tagName === 'SELECT') tintSelects()
  })

  /** Keeps the readouts, the voices switch and the length advice honest. */
  function syncSheet () {
    var voices = $('has-voices').checked
    $('voices-label').textContent = voices ? 'on' : 'off'
    $('lyrics-wrap').hidden = !voices
    $('lang-field').style.opacity = voices ? '1' : '0.5'
    $('vocal-language').disabled = !voices
    // A dead control with no reason is a dead end.
    $('vocal-language').title = voices ? '' : 'There is no singing to give a language to. Turn Voices on.'

    renderTagCount()

    var d = Number($('duration').value)
    if (!$('duration-out').dataset.editing) $('duration-out').textContent = secs(d)
    // The authors' duration maths, as a tooltip rather than a paragraph.
    $('duration').title = d < 30 ? 'A clip, fine for a sting or a loop'
      : d < 120 ? 'Short for a song with verses. Two verses and two choruses want 120 s or more.'
        : d < 180 ? 'Room for two verses and two choruses'
          : d < 240 ? 'Room for a bridge as well'
            : 'A full production, intro and outro included'

    var bpm = Number($('bpm').value)
    if (!$('bpm-out').dataset.editing) $('bpm-out').textContent = bpm ? bpm + ' bpm' : 'Auto'
    var n = Number($('variations').value)
    $('variations-out').textContent = n
    if ($('wish-takes')) { $('wish-takes').value = n; $('wish-takes-out').textContent = n; rangeFill($('wish-takes')) }
    $('variations').title = 'The model authors recommend two to four and pick from them'
    renderRenderButton()
    renderSheetSummary()
    tintSelects()
    autoGrow($('brief'))
    autoGrow($('caption'))
    Array.prototype.forEach.call(document.querySelectorAll('input[type=range]'), rangeFill)
  }

  /**
   * The style is a keyword list, so the counter counts keywords. The authors'
   * range is 5 to 12, and past 15 they dilute each other, so the number goes
   * quiet inside the range and warns outside it. It used to count words, which
   * rewarded prose: sixteen words carrying four keywords read as plenty.
   */
  function renderTagCount () {
    var t = (st.vocab.tagTarget || { low: 5, high: 12, dilute: 15 })
    var n = $('caption').value.split(',').map(function (x) { return x.trim() }).filter(Boolean).length
    var out = $('caption-count')
    out.textContent = n ? n + (n === 1 ? ' keyword' : ' keywords') : ''
    out.classList.toggle('warn', n > 0 && (n < t.low || n > t.dilute))
    out.title = n < t.low ? 'Thin. ' + t.low + ' to ' + t.high + ' keywords works best'
      : n > t.dilute ? 'Past ' + t.dilute + ' keywords they dilute each other'
        : t.low + ' to ' + t.high + ' keywords works best'
  }

  /** The one line that stands in for the sheet while it is collapsed. */
  function renderSheetSummary () {
    var cap = $('caption').value.trim()
    var bits = []
    if (cap) bits.push(cap.length > 48 ? cap.slice(0, 48) + '...' : cap)
    bits.push(secs(Number($('duration').value)))
    if (Number($('bpm').value)) bits.push($('bpm').value + ' bpm')
    if ($('has-voices').checked) bits.push('voices')
    $('sheet-summary').textContent = cap ? bits.join('  ·  ') : 'empty'
  }

  /**
   * The button says how many takes it will make and roughly what that costs.
   * Three tracks appearing from one click reads as a bug when the button just
   * says "Make music". The factor is measured on this machine: ACE-Step turbo
   * runs at about 0.12x, MiniMax at about 4.4x.
   */
  function renderRenderButton () {
    var running = st.job && st.job.status === 'running'
    $('render').classList.toggle('working', !!running)
    if (running) { $('render').textContent = 'Working'; return }
    // One primary action per state. With no style there is nothing to render, so
    // the render button steps down and says why, and writing the sheet is the
    // action. A dead enabled button that answers with a toast is a dead end.
    var hasStyle = !!$('caption').value.trim()
    $('do-expand').classList.toggle('primary', !hasStyle)
    $('render').disabled = !hasStyle
    $('render').title = hasStyle ? '' :
      'The sheet has no style yet. Write a brief above, or type a style into the sheet.'
    var n = Number($('variations').value) || 1
    var d = Number($('duration').value) || 60
    // Measured here, compute divided by audio length: turbo-q4 0.12 to 0.20,
    // the 50-step sft 0.56, MiniMax 4.4.
    var factor = { vocals: 4.4, detailed: 0.56 }[st.prefer] || 0.12
    // The 4B planner adds about 6 s per 90 s take (15.6 s against 9.8 s on turbo, 24 renders).
    if (st.prefer !== 'vocals' && st.planner === 'large') factor += 0.065
    var est = Math.round(n * d * factor)
    $('render').textContent = 'Make music'
    if (hasStyle) {
      $('render').title = n + (n === 1 ? ' take' : ' takes') + ' of ' + secs(d) +
        ', roughly ' + secs(est) + ' of compute on this machine'
    }
    // Whenever nothing is running, the status line carries the estimate. Keying
    // this on `!st.job` left it stuck on "done" from the previous render, which
    // is the moment the estimate is most useful.
    $('prog-stage').textContent = !hasStyle ? 'the sheet needs a style'
      : n === 1 ? 'ready, about ' + secs(est)
      : 'ready, ' + n + ' takes of ' + secs(d) + ', about ' + secs(est)
  }

  /**
   * Five examples drawn from the pool, plus a chip that draws five more. Six
   * fixed titles under the brief read as a menu, and the brief accepts anything:
   * the pool exists to show how wide that is, not to constrain it. Five, not
   * six, because the titles vary in length and six wrapped the reroll chip onto
   * a line of its own.
   */
  function renderStarters (all) {
    var pool = (st.vocab.starters || []).slice()
    var pick = []
    if (all) {
      pick = pool
    } else {
      while (pick.length < 5 && pool.length) {
        pick.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0])
      }
    }
    $('starters').innerHTML = ''
    $('starters').appendChild(el('span', 'starters-label', 'Examples'))
    pick.forEach(function (item) {
      var b = el('button', 'starter', esc(item.title))
      b.title = item.brief
      b.onclick = function () {
        $('brief').value = item.brief
        // The same listening as typing: vocal words flip the toggle, the box grows.
        $('brief').dispatchEvent(new Event('input', { bubbles: true }))
        $('brief').focus()
        renderSheetSummary()
        renderRenderButton()
      }
      $('starters').appendChild(b)
    })
    if ((st.vocab.starters || []).length > 5) {
      var more = el('button', 'chip-more', all ? 'less' : 'more')
      more.title = all ? 'Back to five' : 'Show all ' + (st.vocab.starters || []).length + ' examples. Anything you can describe works, these are only a start.'
      more.onclick = function () { renderStarters(!all) }
      $('starters').appendChild(more)
    }
  }

  /**
   * The loading state of the one button that has a wait behind it. It used to
   * write into a hint element that the paragraph purge deleted, which threw and
   * left the button disabled with nothing happening: the flow was dead and no
   * measurement of the page could see it, because nothing had been clicked.
   */
  function expandBusy (on) {
    var b = $('do-expand')
    b.disabled = on || !st.writer.available
    b.classList.toggle('working', !!on)
    b.innerHTML = on
      ? 'Writing it'
      : '<svg class="icon"><use href="#i-wand"/></svg> Write the sheet'
  }

  /** Adds or removes one preset word from the caption. */
  function toggleWord (word) {
    var box = $('caption')
    var parts = box.value.split(',').map(function (x) { return x.trim() }).filter(Boolean)
    var at = parts.findIndex(function (x) { return x.toLowerCase() === word.toLowerCase() })
    if (at >= 0) parts.splice(at, 1)
    else parts.push(word)
    box.value = parts.join(', ')
    markTouched('caption')
    syncSheet()
    markPresets()
  }

  /** Shows only the words that match what is typed, and every one of them. */
  function filterRow (row, term) {
    var q = String(term || '').trim().toLowerCase()
    row.classList.toggle('filtering', !!q)
    Array.prototype.forEach.call(row.querySelectorAll('.chip-word'), function (b) {
      b.hidden = !!q && (b.getAttribute('data-w') || '').toLowerCase().indexOf(q) < 0
    })
    var more = row.querySelector('.chip-more')
    if (more) more.hidden = !!q
  }

  /**
   * Genre, voice and era are one-of. A row of chips for a one-of choice is a
   * radio group drawn as a wall, so they are selects, and picking one replaces
   * whatever word of that group was in the caption.
   */
  function setOneWord (group, word) {
    var box = $('caption')
    var lower = group.map(function (w) { return w.toLowerCase() })
    var parts = box.value.split(',').map(function (x) { return x.trim() }).filter(Boolean)
      .filter(function (x) { return lower.indexOf(x.toLowerCase()) < 0 })
    if (word) parts.push(word)
    box.value = parts.join(', ')
    markTouched('caption')
    syncSheet()
    markPresets()
  }

  /** Shows which preset words are currently in the caption. */
  function markPresets () {
    var cap = $('caption').value.toLowerCase()
    Array.prototype.forEach.call(document.querySelectorAll('.presets .chip-word'), function (b) {
      var w = (b.getAttribute('data-w') || '').toLowerCase()
      b.classList.toggle('on', cap.indexOf(w) >= 0)
    })
    Array.prototype.forEach.call(document.querySelectorAll('.presets select[data-group]'), function (sel) {
      var found = ''
      Array.prototype.forEach.call(sel.options, function (o) {
        if (o.value && cap.indexOf(o.value.toLowerCase()) >= 0) found = o.value
      })
      sel.value = found
    })
    // A chosen word hidden behind the count would be invisible and unremovable,
    // so its row opens and stays open.
    Array.prototype.forEach.call(document.querySelectorAll('.presets .preset-row'), function (row) {
      if (row.querySelector('.chip-word.extra.on')) {
        row.classList.add('all')
        var more = row.querySelector('.chip-more')
        if (more) more.textContent = 'less'
      }
    })
  }

  // Every edit marks its field. This is the promise that makes one sheet serve
  // both doors: the expander proposes, and anything you touched stays yours.
  function markTouched (key) { st.touched[key] = true; renderSheetNotes() }

  /**
   * Which fields are yours, as removable chips. This used to be a sentence
   * ending in a link, which is three lines of prose to say what four chips say
   * at a glance.
   */
  function renderSheetNotes () {
    var box = $('kept')
    var touched = Object.keys(st.touched)
    box.hidden = !touched.length
    if (!touched.length) return
    box.innerHTML = '<span class="kept-label">yours</span>'
    touched.forEach(function (k) {
      var b = el('button', 'kept-chip', esc(LABEL[k] || k) + ' ' + icon('x'))
      b.title = 'Release ' + (LABEL[k] || k) + ', so an expansion may rewrite it'
      b.onclick = function () { delete st.touched[k]; renderSheetNotes() }
      box.appendChild(b)
    })
  }
  var LABEL = { caption: 'style', lyrics: 'lyrics', bpm: 'tempo', keyscale: 'key',
    timesignature: 'time', duration: 'length', vocalLanguage: 'language', instrumental: 'voices' }

  // ============================================================
  // Static controls, populated from the server's vocabulary
  // ============================================================

  function fillStatics () {
    var v = st.vocab

    renderStarters()

    var keys = $('keyscale')
    keys.innerHTML = ''
    v.keys.forEach(function (k) {
      keys.appendChild(el('option', null, k || 'Auto')).value = k
    })
    var sig = $('timesignature')
    sig.innerHTML = ''
    v.timeSignatures.forEach(function (t) {
      sig.appendChild(el('option', null, esc(t[1]))).value = t[0]
    })
    var lang = $('vocal-language')
    lang.innerHTML = ''
    v.languages.forEach(function (l) {
      lang.appendChild(el('option', null, esc(l[1]))).value = l[0]
    })

    // The presets, by the shape of the choice rather than all as chips.
    //
    // Five rows of six chips is thirty equal-weight options on one screen, which
    // is an unsorted list and not an interface. Genre, mood and voice are one-of,
    // so they are selects. Instruments and texture are genuinely multi-pick, so
    // they stay chips: five visible, the rest behind a count. See
    // note that in Prompt mode the whole block
    // is hidden, because there the model writes the style.
    var VISIBLE = 5
    $('preset-picks').innerHTML = ''
    $('preset-chips').innerHTML = ''

    var picks = el('div', 'preset-picks')
    v.chips.filter(function (g) { return g[2] === 'one' }).forEach(function (g) {
      var id = 'pick-' + g[0].toLowerCase()
      var f = el('div', 'field')
      var lab = el('label', null, esc(g[0]))
      lab.setAttribute('for', id)
      var sel = el('select')
      sel.id = id
      sel.setAttribute('data-group', g[0])
      sel.appendChild(el('option', null, 'Auto')).value = ''
      g[1].forEach(function (word) { sel.appendChild(el('option', null, esc(word))).value = word })
      sel.onchange = function () { setOneWord(g[1], sel.value) }
      f.appendChild(lab)
      f.appendChild(sel)
      picks.appendChild(f)
    })
    if (picks.childNodes.length) $('preset-picks').appendChild(picks)

    v.chips.filter(function (g) { return g[2] !== 'one' }).forEach(function (g) {
      var name = g[0]
      var words = g[1]
      var row = el('div', 'preset-row')
      row.appendChild(el('span', 'preset-label', esc(name)))
      var wrap = el('div', 'preset-chips')
      // Fifty-nine instruments cannot be a row of chips and cannot be a select
      // either. Typing "guit" and seeing the four guitars is the control for a
      // list this long: the five likely ones stay visible until you type.
      if (words.length > 12) {
        var f = el('input', 'chip-filter')
        f.type = 'search'
        f.placeholder = 'filter'
        f.setAttribute('aria-label', 'Filter ' + name.toLowerCase())
        f.oninput = function () { filterRow(row, f.value) }
        wrap.appendChild(f)
      }
      words.forEach(function (word, i) {
        var b = el('button', 'chip-word' + (i >= VISIBLE ? ' extra' : ''), esc(word))
        b.setAttribute('data-w', word)
        b.onclick = function () { toggleWord(word) }
        wrap.appendChild(b)
      })
      if (words.length > VISIBLE) {
        var more = el('button', 'chip-more', '+' + (words.length - VISIBLE))
        more.title = 'Show the other ' + (words.length - VISIBLE) + ' ' + name.toLowerCase() + ' words'
        more.onclick = function () {
          var open = row.classList.toggle('all')
          more.textContent = open ? 'less' : '+' + (words.length - VISIBLE)
        }
        wrap.appendChild(more)
      }
      row.appendChild(wrap)
      $('preset-chips').appendChild(row)
    })
    markPresets()

    // Structure tags, from the list the server's translator actually knows.
    // Same shape as the vocabulary above it: an eyebrow, five tags, the rest
    // behind a count. Three full rows of these was twenty-nine equal chips over
    // the lyrics box, which is the wall this app keeps growing back.
    var bar = $('tagbar')
    bar.innerHTML = ''
    var groups = [['Sections', v.sections.acestep], ['Voice', v.colourTags.voice], ['Energy', v.colourTags.energy]]
    groups.forEach(function (g) {
      var row = el('div', 'preset-row')
      row.appendChild(el('span', 'preset-label', esc(g[0])))
      var wrap = el('div', 'preset-chips')
      g[1].forEach(function (t, i) {
        var b = el('button', 'tag' + (i >= VISIBLE ? ' extra' : ''), '[' + esc(t) + ']')
        b.onclick = function () {
          var box = $('lyrics')
          var at = box.selectionStart === undefined ? box.value.length : box.selectionStart
          var tag = '[' + t + ']\n'
          box.value = box.value.slice(0, at) + tag + box.value.slice(at)
          box.focus()
          box.selectionStart = box.selectionEnd = at + tag.length
          markTouched('lyrics')
        }
        wrap.appendChild(b)
      })
      if (g[1].length > VISIBLE) {
        var more = el('button', 'chip-more', '+' + (g[1].length - VISIBLE))
        more.title = 'Show the other ' + (g[1].length - VISIBLE) + ' ' + g[0].toLowerCase() + ' tags'
        more.onclick = function () {
          var open = row.classList.toggle('all')
          more.textContent = open ? 'less' : '+' + (g[1].length - VISIBLE)
        }
        wrap.appendChild(more)
      }
      row.appendChild(wrap)
      bar.appendChild(row)
    })

    // Voice quality: the ONE place the two engines are a real choice, framed as
    // what the person hears rather than as a model name.
    // Quality is mostly which generator runs, and the desk used to ignore that:
    // every render went through the 4-bit 8-step draft variant. The 50-step one
    // is the reference, and it is the only one where guidance does anything.
    var mmReady = st.models.minimax.ready && st.models.minimax.supported
    var dits = st.models.acestep.dits || {}
    var detailed = !!(dits.sft || dits['turbo-q8'])
    $('prefer').innerHTML = ''
    ;[['fast', 'Fast', '8 steps'], ['detailed', 'Detailed', '50 steps'], ['vocals', 'Richer vocals', 'MiniMax']]
      .forEach(function (o) {
        var b = el('button', 'seg-btn' + (st.prefer === o[0] ? ' on' : ''),
          esc(o[1]) + '<em>' + esc(o[2]) + '</em>')
        if (o[0] === 'vocals' && !mmReady) {
          b.disabled = true
          b.title = 'Needs MiniMax-Music3, which you supply yourself. Info panel.'
        } else if (o[0] === 'detailed' && !detailed) {
          b.disabled = true
          b.title = 'Needs the 50-step generator, 2.5 GB. Get it in the Info panel.'
        } else {
          b.title = o[0] === 'fast' ? 'The 8-step generator. About eight times faster and the one to sketch with.'
            : o[0] === 'detailed' ? 'The 50-step generator, the quality reference. Roughly six times the compute.'
              : 'MiniMax-Music3, stronger singing, about thirty times the compute.'
        }
        b.onclick = function () { st.prefer = o[0]; fillStatics(); syncSheet() }
        $('prefer').appendChild(b)
      })
    // The planner: shown only when the 4B is on this machine.
    var planners = (st.models.acestep && st.models.acestep.planners) || {}
    $('planner-field').hidden = !planners.large
    $('planner').innerHTML = ''
    if (!planners.large) st.planner = 'standard'
    // Large first and the default: it is what keeps long instrumentals from cycling one phrase.
    ;[['large', 'Large', '4B'], ['standard', 'Standard', '0.6B']].forEach(function (o) {
      if (!planners[o[0]]) return
      var b = el('button', 'seg-btn' + (st.planner === o[0] ? ' on' : ''), esc(o[1]) + '<em>' + esc(o[2]) + '</em>')
      b.title = o[0] === 'large' ? 'Plans the song with the 4B model. On 90 s instrumentals it repeated about a third less than the 0.6B (orchestral halved), for about 6 s more per take.' : 'The registry planner, 0.6B. Faster, loops more on long instrumentals.'
      b.onclick = function () { st.planner = o[0]; fillStatics() }
      $('planner').appendChild(b)
    })
    renderAdvanced()
    $('do-expand').disabled = !st.writer.available
    $('brief-warn').hidden = st.writer.available
    if (!st.writer.available) {
      $('brief-warn').textContent = 'no writing model on this machine'
      $('brief-warn').title = st.writer.why
    }
  }

  /**
   * Advanced, built from what the addon says it accepts rather than from a list
   * in this file. The old desk hard-coded that list and it went stale the moment
   * the dependency's caret resolved to a new release.
   */
  /**
   * Advanced, built from what the addon says it accepts rather than from a list
   * in this file. Every explanation is a tooltip: this panel used to carry six
   * paragraphs of grey text over the controls it was describing.
   */
  function renderAdvanced () {
    var engine = st.prefer === 'vocals' ? 'minimax' : 'acestep'
    var accepts = function (k) { return !st.caps || st.caps.accepts[engine][k] !== false }
    var rows = []

    rows.push(row('Loudness',
      '<label class="check"><input type="checkbox" id="adv-norm" checked> normalize</label>',
      'On by default in the engine. Off gives the raw output. Audio edits are never normalized either way.'))

    // Guidance moved next to the Style field it governs; only its visibility
    // and its auto value are decided here, from the addon and the quality pick.
    $('guidance-field').hidden = !accepts('guidanceScale')
    var fifty = st.prefer === 'detailed'
    $('adv-guidance').placeholder = 'auto (' + (fifty ? 7 : 1) + ')'
    if (accepts('inferenceSteps')) {
      rows.push(row('Steps',
        '<input type="number" id="adv-steps" min="0" max="200" step="1" placeholder="auto (' + (fifty ? 50 : 8) + ')">',
        'Diffusion steps. Blank uses the model default.'))
    }
    if (accepts('cfgScale')) {
      rows.push(row('Flow guidance',
        '<input type="number" id="adv-cfg" min="0" max="10" step="0.1" placeholder="auto">', ''))
    }
    if (accepts('lmTemperature')) {
      rows.push(row('Songwriter',
        '<div class="row">' +
        '<label class="mini">Temperature<input type="number" id="adv-lmtemp" min="0" max="2" step="0.05" placeholder="auto (0.85)" title="How daring each arrangement decision is. Lower plays it safe, higher takes risks."></label>' +
        '<label class="mini">Arrangement variation<input type="number" id="adv-lmtopp" min="0" max="1" step="0.05" placeholder="auto (0.9)" title="How many different ways of arranging the song are considered: structure, phrasing, transitions. The style stays yours; the seed decides the song."></label>' +
        '</div>',
        'The stage that plans the arrangement. Blank leaves the engine\'s own 0.85 and 0.9.'))
    }
    // Haar correction (display-only: the engine applies it regardless) and
    // Repeat tempo in style (the authors say don't) are gone from the menu:
    // a setting that controls nothing, and a setting whose manual says never.

    // The formats a render writes, picked like the export modal's chips:
    // the mains on one line, the long tail below, three at most. A take
    // keeps only what is picked; an unpicked wav retires after conversion.
    rows.push(row('Formats',
      '<div class="preset-chips">' +
      '<button class="chip-word fmt-chip" data-f="wav">wav</button>' +
      '<button class="chip-word fmt-chip" data-f="flac">flac</button>' +
      '<button class="chip-word fmt-chip" data-f="m4a">m4a</button>' +
      '</div>' +
      '<div class="preset-chips">' +
      '<button class="chip-word fmt-chip" data-f="mp3">mp3</button>' +
      '<button class="chip-word fmt-chip" data-f="aiff">aiff</button>' +
      '<button class="chip-word fmt-chip" data-f="alac">alac</button>' +
      '<button class="chip-word fmt-chip" data-f="caf">caf</button>' +
      '<button class="chip-word fmt-chip" data-f="aac">aac</button>' +
      '<button class="chip-word fmt-chip" data-f="opus">opus</button>' +
      '<button class="chip-word fmt-chip" data-f="ogg">ogg</button>' +
      '<button class="chip-word fmt-chip" data-f="ac3">ac3</button>' +
      '<button class="chip-word fmt-chip" data-f="wma">wma</button>' +
      '<button class="chip-word fmt-chip" data-f="mp2">mp2</button>' +
      '<button class="chip-word fmt-chip" data-f="pcm">pcm</button>' +
      '</div>' +
      '<div class="voices-row" style="margin-top:8px">' +
      '<button class="verb" id="fmt-dir">Choose folder\u2026</button>' +
      '<span class="quiet" id="fmt-dir-name">app only (no export folder)</span></div>',
      'Up to three per render, at least one from the first line so the desk can play it. wav: the untouched master, biggest files. flac: the same sound zipped, every bit kept at about half the size. m4a: small but lossy. With a folder chosen, every finished take also lands there in each picked format.'))

    // The Formats row lives in the Output accordion, the dials in Options.
    var fmtRow = rows.pop()
    $('adv-body').innerHTML = rows.join('')
    $('output-body').innerHTML = fmtRow
    Array.prototype.forEach.call(document.querySelectorAll('#adv-body input[type=number]'), numberStepper)
    numberStepper($('adv-guidance'))
    wireFormatChips()

    function row (label, control, tip) {
      return '<div class="adv-row"><div class="adv-label">' + esc(label) +
        (tip ? ' <button type="button" class="help" aria-label="What this means" title="' + esc(tip) + '"><svg class="icon"><use href="#i-help"/></svg></button>' : '') +
        '</div><div class="adv-control">' + control + '</div></div>'
    }
  }

  /**
   * One number control instead of the browser's: pill-sized, typed into
   * directly, stepped with the house chevrons. The native spinner hides in
   * CSS; stepping fires the input's own events so nothing downstream changes.
   */
  function numberStepper (input) {
    if (!input || input.dataset.stepped) return
    input.dataset.stepped = '1'
    var wrap = el('span', 'numwrap')
    input.parentNode.insertBefore(wrap, input)
    wrap.appendChild(input)
    var btns = el('span', 'numbtns')
    var mk = function (up) {
      var b = el('button', 'numbtn' + (up ? ' up' : ''))
      b.type = 'button'
      b.tabIndex = -1
      b.innerHTML = '<svg class="icon"><use href="#i-chev"/></svg>'
      b.onclick = function () {
        // An empty field steps from its auto value, not from zero: the first
        // click materializes the number the engine would use, the next ones
        // move it.
        if (input.value === '') {
          var m = (input.placeholder || '').match(/auto \((\d+(?:\.\d+)?)\)/)
          input.value = m ? m[1] : (input.min || 0)
        } else {
          try { up ? input.stepUp() : input.stepDown() } catch (e) {}
        }
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
      }
      btns.appendChild(b)
    }
    mk(true)
    mk(false)
    wrap.appendChild(btns)
  }

  function advancedFromForm () {
    var num = function (id) { var n = $(id); return n && n.value !== '' ? Number(n.value) : undefined }
    return {
      normalizeLoudness: $('adv-norm') ? $('adv-norm').checked : true,
      guidanceScale: num('adv-guidance'),
      inferenceSteps: num('adv-steps'),
      cfgScale: num('adv-cfg'),
      lmTemperature: num('adv-lmtemp'),
      lmTopP: num('adv-lmtopp'),
      dcw: false,
      augment: false
    }
  }

  var MAIN_FORMATS = ['wav', 'flac', 'm4a']
  function pickedFormats () {
    try {
      var p = JSON.parse(localStorage.getItem('formats') || '["wav"]')
      if (Array.isArray(p) && p.length) return p.slice(0, 3)
    } catch (e) {}
    return ['wav']
  }
  function wireFormatChips () {
    var picked = pickedFormats()
    Array.prototype.forEach.call(document.querySelectorAll('.fmt-chip'), function (b) {
      var f = b.getAttribute('data-f')
      b.classList.toggle('on', picked.indexOf(f) >= 0)
      b.onclick = function () {
        var p = pickedFormats()
        var at = p.indexOf(f)
        if (at >= 0) {
          var rest = p.filter(function (x) { return x !== f })
          if (!rest.some(function (x) { return MAIN_FORMATS.indexOf(x) >= 0 })) {
            return toast('Keep at least one of wav, flac or m4a so the desk can play the take.')
          }
          p = rest
        } else {
          if (p.length >= 3) return toast('Three formats is the limit per render.')
          p.push(f)
        }
        try { localStorage.setItem('formats', JSON.stringify(p)) } catch (e) {}
        Array.prototype.forEach.call(document.querySelectorAll('.fmt-chip'), function (c) {
          c.classList.toggle('on', p.indexOf(c.getAttribute('data-f')) >= 0)
        })
      }
    })
    $('fmt-dir').onclick = function () {
      if (!window.showDirectoryPicker) return toast('This browser cannot pick folders.')
      window.showDirectoryPicker({ mode: 'readwrite' })
        .then(function (dir) {
          rememberDir(dir)
          $('fmt-dir-name').textContent = dir.name
          toast('Every finished take will also land in ' + dir.name + '.', 'info')
        })
        .catch(function () {})
    }
    if (exportDir) $('fmt-dir-name').textContent = exportDir.name
  }
  function formatsFromForm () {
    return pickedFormats()
  }

  // ============================================================
  // Library and the cover source
  // ============================================================

  // ---------- the style guide ----------
  // One markdown file the writer reads every brief through. The row says which
  // one is loaded; the model work happens server-side in /api/sheet.
  function renderGuide () {
    var g = st.guide
    ;['', '-m'].forEach(function (sfx) {
      if (!$('guide-state' + sfx)) return
      $('guide-state' + sfx).textContent = g ? g.name + ' (' + Math.round(g.chars / 100) / 10 + 'k chars)' : 'none'
      $('guide-up' + sfx).textContent = g ? 'Replace style guide' : 'Upload style guide'
      $('guide-rm' + sfx).hidden = !g
    })
  }

  // ---------- the prompt adapter ----------
  // Word-level diff by longest common subsequence: enough text to teach, small
  // enough to read. Kept words plain, added words green, removed words struck.
  function wordDiff (a, b) {
    var A = a.split(/\s+/).filter(Boolean)
    var B = b.split(/\s+/).filter(Boolean)
    var n = A.length; var m = B.length
    var L = []
    for (var i = 0; i <= n; i++) { L.push(new Array(m + 1).fill(0)) }
    for (i = n - 1; i >= 0; i--) {
      for (var j = m - 1; j >= 0; j--) {
        L[i][j] = A[i].toLowerCase() === B[j].toLowerCase() ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
      }
    }
    var out = []
    i = 0; j = 0
    while (i < n && j < m) {
      if (A[i].toLowerCase() === B[j].toLowerCase()) { out.push({ t: 'same', w: B[j] }); i++; j++ } else if (L[i + 1][j] >= L[i][j + 1]) { out.push({ t: 'del', w: A[i] }); i++ } else { out.push({ t: 'add', w: B[j] }); j++ }
    }
    while (i < n) { out.push({ t: 'del', w: A[i++] }) }
    while (j < m) { out.push({ t: 'add', w: B[j++] }) }
    return out
  }

  function wireAdapt () {
    // Two instances of the same flow: Prompt mode adapts the brief, Manual
    // mode adapts the style text. Same model, same diff, different box.
    wireAdaptOne('', 'brief')
    wireAdaptOne('-m', 'caption')
  }
  function wireAdaptOne (sfx, boxId) {
    var proposal = null
    $('do-adapt' + sfx).onclick = function () {
      var brief = $(boxId).value.trim()
      if (!brief) return toast('Write the idea first.')
      if (!st.writer.available) return toast('The writing model is off: ' + st.writer.why)
      var b = $('do-adapt' + sfx)
      b.classList.add('working'); b.disabled = true; b.textContent = 'Boosting'
      api('/api/adapt', { brief: brief })
        .then(function (r) {
          proposal = r.adapted
          var html = wordDiff(brief, r.adapted).map(function (d) {
            if (d.t === 'add') return '<span class="diff-add">' + esc(d.w) + '</span>'
            if (d.t === 'del') return '<span class="diff-del">' + esc(d.w) + '</span>'
            return esc(d.w)
          }).join(' ')
          $('adapt-diff' + sfx).innerHTML = html
          $('adapt-panel' + sfx).hidden = false
        })
        .catch(function (e) { toast(e.message) })
        .then(function () { b.classList.remove('working'); b.disabled = false; b.textContent = 'Boost prompt for model' })
    }
    $('adapt-apply' + sfx).onclick = function () {
      if (proposal) {
        $(boxId).value = proposal
        $(boxId).dispatchEvent(new Event('input', { bubbles: true }))
        toast('Applied. Your original is one undo away (Cmd+Z in the box).', 'info')
      }
      $('adapt-panel' + sfx).hidden = true
    }
    $('adapt-x' + sfx).onclick = function () { $('adapt-panel' + sfx).hidden = true }
  }

  function wireGuide () {
    ;['', '-m'].forEach(function (sfx) {
      if (!$('guide-up' + sfx)) return
      $('guide-up' + sfx).onclick = function () { $('guide-file' + sfx).click() }
      $('guide-rm' + sfx).onclick = function () {
        api('/api/guide/delete', {}).catch(function (e) { toast(e.message) })
      }
      $('guide-file' + sfx).onchange = function () {
        var f = $('guide-file' + sfx).files[0]
        if (!f) return
        fetch('/api/guide', { method: 'POST', headers: { 'x-filename': f.name }, body: f })
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (j.error) throw new Error(j.error)
            toast('The writer now reads every brief through ' + f.name + '.', 'info')
          })
          .catch(function (e) { toast(e.message) })
        $('guide-file' + sfx).value = ''
      }
      // The song file lives next to the brief: one pick imports it, then Cover it lends its whole
      // composition to the next render. (Reference, its sound alone, was removed on 2026-10-28:
      // the singer did not change with or without it, by ear and by measure.)
      $('ref-up' + sfx).onclick = function () { $('ref-file' + sfx).click() }
      $('ref-file' + sfx).onchange = function () {
        var f = $('ref-file' + sfx).files[0]
        if (!f) return
        fetch('/api/import', {
          method: 'POST',
          headers: { 'x-filename': f.name.replace(/[^\w.\-]+/g, '_') },
          body: f
        })
          .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j } }) })
          .then(function (res) {
            if (!res.ok || res.j.error) throw new Error(res.j.error || 'import failed')
            var item = res.j.item
            if (item.engineReady === false) throw new Error('the engine cannot use it: ' + item.error)
            st.songFile = { kind: 'library', id: item.id, name: item.name, seconds: item.seconds }
            renderLibrary()
            songRowUpdate()
            toast(item.name + ' is loaded. Press Cover it to re-play it in the style on the sheet.', 'info')
          })
          .catch(function (e) { toast('Could not use that song: ' + e.message) })
        $('ref-file' + sfx).value = ''
      }
      $('song-cover' + sfx).onclick = function () {
        if (!st.songFile) return
        var on = st.coverSource && st.coverSource.id === st.songFile.id
        st.coverSource = on ? null : { kind: 'library', id: st.songFile.id, name: st.songFile.name }
        if (!on) {
          // The measurable basics come from the file itself; tempo, key and
          // structure ride in with the source audio at render time.
          if (st.songFile.seconds) {
            $('duration').value = Math.round(st.songFile.seconds)
            markTouched('duration'); syncSheet()
          }
          toast('Cover armed: Make music re-performs ' + st.songFile.name + ' in the style on the sheet.', 'info')
        }
        songRowUpdate(); renderLibrary()
      }
    })
  }

  /** The song row's state: the loaded file's name and which role it plays. */
  function songRowUpdate () {
    ;['', '-m'].forEach(function (sfx) {
      if (!$('song-state' + sfx)) return
      var s = st.songFile
      $('song-state' + sfx).textContent = s
        ? (s.name.length > 18 ? s.name.slice(0, 18) + '…' : s.name)
        : 'none'
      $('song-cover' + sfx).hidden = !s
      $('song-cover' + sfx).classList.toggle('on-toggle', !!(s && st.coverSource && st.coverSource.id === s.id))
    })
    // With a cover armed, the brief field asks for the one thing it needs.
    $('brief').placeholder = st.coverSource
      ? 'The new clothes: what style to cover it in. One line is enough.'
      : 'Describe the music. What it is for, how it should feel, how long. One sentence is enough.'
  }

  function renderLibrary () {
    var list = $('lib-list')
    list.innerHTML = ''
    st.library.forEach(function (item) {
      var li = el('li', 'lib-item')
      li.innerHTML = '<span class="lib-name">' + esc(item.name) + '</span>' +
        '<span class="quiet">' + secs(item.seconds) + '</span>'
      var cov = el('button', 'link standalone', 'cover it')
      cov.onclick = function () { coverFrom({ kind: 'library', id: item.id }, item.name) }
      var dl = el('a', 'link standalone', 'download')
      dl.href = '/api/audio/library/' + encodeURIComponent(item.file)
      dl.setAttribute('download', item.name)
      var del = el('button', 'link standalone danger', 'delete')
      del.onclick = function () {
        if (!confirm('Delete ' + item.name + '? The file is removed from disk.')) return
        api('/api/library/delete', { id: item.id }).catch(function (e) { toast(e.message) })
      }
      li.appendChild(cov)
      li.appendChild(dl)
      li.appendChild(del)
      list.appendChild(li)
    })
    // The armed cover, where the render happens: a quiet line over the takes.
    var rn = $('ref-note')
    rn.hidden = !st.coverSource
    if (st.coverSource) rn.innerHTML = 'Cover source: <b>' + esc(st.coverSource.name) + '</b> &middot; Make music re-performs it in the sheet’s style'
  }

  // ---------- the views ----------
  function setView (v) {
    st.view = v
    $('view-create').hidden = v !== 'create'
    $('view-voice').hidden = v !== 'voice'
    $('view-createvoice').hidden = v !== 'createvoice'
    $('view-library').hidden = v !== 'library'
    $('view-soundfx').hidden = v !== 'soundfx'
    $('view-arrange').hidden = v !== 'arrange'
    $('view-title').textContent = v === 'create' ? 'Music' : v === 'voice' ? 'Voice'
      : v === 'createvoice' ? 'Create voice' : v === 'soundfx' ? 'Sound FX' : v === 'arrange' ? 'Arrange' : 'Library'
    $('modes').style.display = v === 'create' ? '' : 'none'
    if (v === 'soundfx') renderSounds()
    if (v === 'arrange') renderArrange()
    ;['nav-create', 'nav-voice', 'nav-createvoice', 'nav-library', 'nav-soundfx', 'nav-arrange'].forEach(function (id) {
      $(id).classList.toggle('on', $(id).getAttribute('data-view') === v)
    })
  }
  // The sidebar's door: closed is an icon rail, and the choice is remembered.
  function sideToggleIcon () {
    var closed = document.body.classList.contains('side-collapsed')
    $('side-toggle-icon').setAttribute('href', closed ? '#i-panel-open' : '#i-panel')
  }
  $('side-toggle').onclick = function () {
    var closed = document.body.classList.toggle('side-collapsed')
    try { localStorage.setItem('sideCollapsed', closed ? '1' : '') } catch (e) {}
    sideToggleIcon()
  }
  try { if (localStorage.getItem('sideCollapsed') === '1') document.body.classList.add('side-collapsed') } catch (e) {}
  sideToggleIcon()

  $('nav-create').onclick = function () { setView('create') }
  $('nav-voice').onclick = function () { setView('voice') }
  $('nav-createvoice').onclick = function () { setView('createvoice') }
  $('nav-library').onclick = function () { setView('library') }
  $('nav-soundfx').onclick = function () { setView('soundfx') }
  $('nav-arrange').onclick = function () { setView('arrange') }

  // ---------- arrange: the composer ----------
  // Each track is one clip (a take, a sound, a voice line, an upload) on a shared timeline: drag
  // it, or move it with the arrow keys, to set where it starts; a volume and a mute per track.
  // Mix sums them on this machine (ffmpeg) into a Library item. The arrangement is kept in the
  // browser, so a reload does not lose it.
  st.arrange = (function () { try { return JSON.parse(localStorage.getItem('arrange') || '[]') } catch (e) { return [] } })()
  function arSave () { try { localStorage.setItem('arrange', JSON.stringify(st.arrange)) } catch (e) {} }
  function arSources () {
    var out = []
    ;(st.takes || []).forEach(function (t) {
      out.push({ kind: 'take', id: t.id, group: 'Takes', label: (t.caption || 'take').slice(0, 48),
        seconds: t.stats && t.stats.audioDurationMs ? t.stats.audioDurationMs / 1000 : 30 })
    })
    ;(st.library || []).forEach(function (l) {
      out.push({ kind: 'library', id: l.id, group: l.kind === 'sfx' ? 'Sounds' : l.kind === 'mix' ? 'Mixes' : 'Library',
        label: (l.prompt || l.name || 'clip').slice(0, 48), seconds: l.seconds || 10 })
    })
    return out
  }
  function arFind (c) { return arSources().find(function (x) { return x.kind === c.kind && x.id === c.id }) }
  function arTotal () {
    var end = 0
    st.arrange.forEach(function (c) { var s = arFind(c); end = Math.max(end, c.start + (s ? s.seconds : 0)) })
    return Math.max(30, Math.ceil((end + 5) / 10) * 10)
  }
  function renderArrange () {
    // The picker, grouped.
    var sel = $('ar-add')
    var keep = sel.value
    sel.innerHTML = ''
    var groups = {}
    arSources().forEach(function (x) { (groups[x.group] = groups[x.group] || []).push(x) })
    Object.keys(groups).forEach(function (g) {
      var og = document.createElement('optgroup')
      og.label = g
      groups[g].forEach(function (x) {
        var o = document.createElement('option')
        o.value = x.kind + ':' + x.id
        o.textContent = x.label + ' (' + secs(x.seconds) + ')'
        og.appendChild(o)
      })
      sel.appendChild(og)
    })
    if (keep) sel.value = keep
    $('ar-add-btn').disabled = !sel.options.length
    $('ar-add-btn').title = sel.options.length ? '' : 'Make a take, a sound or a voice line first'

    // Drop tracks whose clip is gone (deleted from the Library).
    st.arrange = st.arrange.filter(function (c) { return !!arFind(c) })
    var total = arTotal()
    $('ar-total').textContent = st.arrange.length ? secs(total) + ' timeline' : ''
    var ruler = $('ar-ruler')
    ruler.innerHTML = ''
    var step = total > 240 ? 60 : total > 90 ? 30 : 10
    for (var t = 0; t <= total; t += step) {
      var tick = el('span', null, Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'))
      tick.style.left = (t / total * 100) + '%'
      ruler.appendChild(tick)
    }
    ruler.hidden = !st.arrange.length

    var list = $('ar-tracks')
    list.innerHTML = ''
    $('ar-empty').hidden = st.arrange.length > 0
    st.arrange.forEach(function (c, i) {
      var src = arFind(c)
      var li = el('li', 'ar-track' + (c.mute ? ' muted' : ''))
      var meta = el('div', 'ar-meta')
      meta.appendChild(el('span', 'ar-name', esc(src.label)))
      var ctl = el('div', 'ar-ctl')
      var gain = document.createElement('input')
      gain.type = 'range'; gain.min = '-24'; gain.max = '6'; gain.step = '1'; gain.value = String(c.gain || 0)
      gain.setAttribute('aria-label', 'Volume of ' + src.label)
      var out = el('span', null, (c.gain > 0 ? '+' : '') + (c.gain || 0) + ' dB')
      gain.oninput = function () { c.gain = Number(gain.value); out.textContent = (c.gain > 0 ? '+' : '') + c.gain + ' dB'; arSave() }
      var mute = el('button', 'link standalone', c.mute ? 'unmute' : 'mute')
      mute.onclick = function () { c.mute = !c.mute; arSave(); renderArrange() }
      var del = el('button', 'link standalone danger', 'remove')
      del.setAttribute('aria-label', 'Remove ' + src.label)
      del.onclick = function () { st.arrange.splice(i, 1); arSave(); renderArrange() }
      ctl.appendChild(gain); ctl.appendChild(out); ctl.appendChild(mute); ctl.appendChild(del)
      meta.appendChild(ctl)
      var lane = el('div', 'ar-lane')
      var clip = el('div', 'ar-clip', esc(src.label) + ' · ' + c.start.toFixed(1) + ' s')
      clip.tabIndex = 0
      clip.setAttribute('role', 'slider')
      clip.setAttribute('aria-label', 'Start of ' + src.label)
      clip.setAttribute('aria-valuemin', '0'); clip.setAttribute('aria-valuemax', '600'); clip.setAttribute('aria-valuenow', String(c.start))
      clip.style.left = (c.start / total * 100) + '%'
      clip.style.width = (src.seconds / total * 100) + '%'
      var place = function (start) {
        c.start = Math.max(0, Math.min(600, Math.round(start * 10) / 10))
        clip.style.left = (c.start / total * 100) + '%'
        clip.firstChild.textContent = src.label + ' · ' + c.start.toFixed(1) + ' s'
        clip.setAttribute('aria-valuenow', String(c.start))
      }
      clip.addEventListener('pointerdown', function (e) {
        clip.setPointerCapture(e.pointerId)
        var x0 = e.clientX; var s0 = c.start; var w = lane.clientWidth || 1
        clip.onpointermove = function (m) { place(s0 + (m.clientX - x0) / w * total) }
        clip.onpointerup = function () { clip.onpointermove = null; clip.onpointerup = null; arSave(); renderArrange() }
      })
      clip.addEventListener('keydown', function (e) {
        var d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
        if (!d) return
        e.preventDefault()
        place(c.start + d * (e.shiftKey ? 5 : 0.5))
        arSave()
      })
      lane.appendChild(clip)
      li.appendChild(meta)
      li.appendChild(lane)
      list.appendChild(li)
    })
    var live = st.arrange.filter(function (c) { return !c.mute }).length
    $('ar-mix').disabled = !live
    $('ar-mix').title = live ? '' : 'Add a track that is not muted'
    $('ar-mix').textContent = live > 1 ? 'Mix ' + live + ' tracks' : 'Mix'
  }
  $('ar-add-btn').onclick = function () {
    var v = $('ar-add').value
    if (!v) return
    var kind = v.split(':')[0]; var id = v.slice(kind.length + 1)
    // A new track starts where the arrangement ends, so it never lands on top of another.
    var end = 0
    st.arrange.forEach(function (c) { var s = arFind(c); end = Math.max(end, c.start + (s ? s.seconds : 0)) })
    st.arrange.push({ kind: kind, id: id, start: st.arrange.length ? Math.round(end * 10) / 10 : 0, gain: 0, mute: false })
    arSave()
    renderArrange()
  }
  $('ar-play').onclick = function () {
    if (!st.lastMix) return
    if (playing === st.lastMix.file && !audio.paused) { audio.pause(); return }
    play(st.lastMix.file, st.lastMix.at, 'library')
  }
  $('ar-mix').onclick = function () {
    var b = $('ar-mix')
    var label = b.textContent
    b.classList.add('working'); b.disabled = true; b.textContent = 'Mixing'
    api('/api/mix', { clips: st.arrange, name: 'arrangement' })
      .then(function (r) {
        st.lastMix = r.item
        if (!st.library.some(function (l) { return l.id === r.item.id })) st.library.unshift(r.item)
        $('ar-note').hidden = false
        $('ar-note').textContent = r.item.name + ', ' + secs(r.item.seconds) + ', in the Library.'
        $('ar-actions').hidden = false
        var cv = $('ar-wave')
        cv.setAttribute('data-file', r.item.file); cv.setAttribute('data-base', 'library')
        cv.setAttribute('data-take', 'mix-' + r.item.id); cv.setAttribute('data-at', r.item.at || '')
        delete cv.dataset.drawn
        drawWave(cv)
        renderArrange()
      })
      .catch(function (e) { toast(e.message) })
      .then(function () { b.classList.remove('working'); b.textContent = label; renderArrange() })
  }

  // ---------- sound effects ----------
  // MOSS-SoundEffect v2 on this machine. The cost is per step, not per second, so the quality
  // choice carries its time; the clip lands in the Library like a spoken line.
  var FX_SECONDS = { fast: 25, standard: 50, best: 100 }
  function fxReady () {
    var s = st.sfx || {}
    var b = $('fx-make')
    b.disabled = !s.ok || !!s.busy
    b.title = !s.ok ? (s.reason || 'The sound engine is not available') : s.busy ? 'A sound is being made' : ''
  }
  function fxShow (item) {
    $('fx-actions').hidden = false
    var cv = $('fx-wave')
    cv.setAttribute('data-file', item.file)
    cv.setAttribute('data-base', 'library')
    cv.setAttribute('data-take', 'fx-' + item.id)
    cv.setAttribute('data-at', item.at || '')
    delete cv.dataset.drawn
    drawWave(cv)
    st.lastSound = item
  }
  function renderSounds () {
    var list = $('fx-list')
    list.innerHTML = ''
    var sounds = (st.library || []).filter(function (l) { return l.kind === 'sfx' })
    $('fx-empty').hidden = sounds.length > 0
    sounds.forEach(function (item) {
      var li = el('li', 'lib-item')
      li.innerHTML = '<span class="lib-name">' + esc(item.prompt || item.name) + '</span><span class="lib-meta">' + secs(item.seconds) + '</span>'
      var pl = el('button', 'link standalone', 'play')
      pl.onclick = function () { fxShow(item); play(item.file, item.at, 'library') }
      var dl = el('a', 'link standalone', 'download')
      dl.href = '/api/audio/library/' + encodeURIComponent(item.file)
      dl.setAttribute('download', item.name)
      li.appendChild(pl)
      li.appendChild(dl)
      list.appendChild(li)
    })
    fxReady()
  }
  $('fx-play').onclick = function () {
    if (!st.lastSound) return
    if (playing === st.lastSound.file && !audio.paused) { audio.pause(); return }
    play(st.lastSound.file, st.lastSound.at, 'library')
  }
  $('fx-make').onclick = function () {
    var text = $('fx-text').value.trim()
    if (!text) return toast('Describe the sound first.')
    var quality = $('fx-quality').value
    var b = $('fx-make')
    var t0 = Date.now()
    b.classList.add('working'); b.disabled = true; b.textContent = 'Making the sound'
    var note = $('fx-note')
    note.hidden = false
    var tick = setInterval(function () {
      note.textContent = 'Making it: ' + Math.round((Date.now() - t0) / 1000) + ' s of about ' + FX_SECONDS[quality] + ' s'
    }, 1000)
    api('/api/sfx', { text: text, seconds: Number($('fx-seconds').value), quality: quality, avoid: $('fx-avoid').value.trim() })
      .then(function (r) {
        note.textContent = 'Made in ' + Math.round(r.item.ms / 1000) + ' s.'
        if (!st.library.some(function (l) { return l.id === r.item.id })) st.library.unshift(r.item)
        fxShow(r.item)
        renderSounds()
      })
      .catch(function (e) { note.textContent = e.message; toast(e.message) })
      .then(function () { clearInterval(tick); b.classList.remove('working'); b.textContent = 'Make the sound'; fxReady() })
  }

  $('vo-export').onclick = function () {
    if (!st.lastSpoken) return
    exportModal({ id: st.lastSpoken.id, name: st.lastSpoken.name.replace(/^vo-/, '').replace(/\.wav$/, ''), kind: 'library' })
  }
  function voSyncPlay () {
    var f = st.lastSpoken && st.lastSpoken.file
    var on = f && playing === f && !audio.paused
    $('vo-play').innerHTML = '<svg class="icon"><use href="#i-' + (on ? 'pause' : 'play') + '"/></svg>'
  }
  $('vo-play').onclick = function () {
    if (!st.lastSpoken) return
    play(st.lastSpoken.file, st.lastSpoken.at, 'library')
    voSyncPlay()
  }
  audio.addEventListener('pause', voSyncPlay)
  audio.addEventListener('ended', voSyncPlay)
  audio.addEventListener('playing', voSyncPlay)
  function voShowWave (item) {
    $('vo-actions').hidden = false
    var cv = $('vo-wave')
    cv.setAttribute('data-file', item.file)
    cv.setAttribute('data-base', 'library')
    cv.setAttribute('data-take', 'vo-' + item.id)
    cv.setAttribute('data-at', item.at || '')
    delete cv.dataset.drawn
    drawWave(cv)
    voSyncPlay()
  }

  // ---------- custom voices ----------
  function renderVoices () {
    // The picker: baked voices, then yours.
    var sel = $('vo-voice')
    var keep = sel.value
    Array.prototype.forEach.call(sel.querySelectorAll('option[data-custom]'), function (o) { o.remove() })
    ;(st.voices || []).forEach(function (v) {
      var o = el('option', null, esc(v.name))
      o.value = 'custom:' + v.id
      o.setAttribute('data-custom', '1')
      sel.appendChild(o)
    })
    if ([].some.call(sel.options, function (o) { return o.value === keep })) sel.value = keep
    // The list in Create voice.
    var list = $('cv-list')
    list.innerHTML = ''
    ;(st.voices || []).forEach(function (v) {
      var li = el('li', 'lib-item')
      li.innerHTML = '<span class="lib-name">' + esc(v.name) + '</span>' +
        '<span class="quiet">' + secs(v.seconds) + '</span>'
      var del = el('button', 'link standalone danger', 'delete')
      del.onclick = function () {
        if (!confirm('Delete the voice "' + v.name + '"? Its reference recording is removed from disk.')) return
        api('/api/voices/delete', { id: v.id }).catch(function (e) { toast(e.message) })
      }
      li.appendChild(del)
      list.appendChild(li)
    })
    if (!(st.voices || []).length) list.appendChild(el('li', 'lib-note', 'None yet. The first one takes a minute.'))
  }

  function wireCreateVoice () {
    var picked = null
    $('cv-pick').onclick = function () { $('cv-file').click() }
    $('cv-file').onchange = function () {
      picked = $('cv-file').files[0] || null
      $('cv-file-name').textContent = picked ? picked.name : 'none'
    }
    $('cv-create').onclick = function () {
      var name = $('cv-name').value.trim()
      var transcript = $('cv-transcript').value.trim()
      if (!name) return toast('Name the voice first.')
      if (!picked) return toast('Choose the recording first.')
      if (!transcript) return toast('Type exactly what the recording says: the engine clones from the pair.')
      var b = $('cv-create')
      b.classList.add('working'); b.disabled = true; b.textContent = 'Creating'
      fetch('/api/voices', {
        method: 'POST',
        headers: { 'x-voice-name': encodeURIComponent(name), 'x-transcript': encodeURIComponent(transcript) },
        body: picked
      })
        .then(function (r) { return r.json() })
        .then(function (j) {
          if (j.error) throw new Error(j.error)
          toast('"' + name + '" is in the voice picker now.', 'info')
          $('cv-name').value = ''; $('cv-transcript').value = ''; $('cv-file').value = ''
          picked = null; $('cv-file-name').textContent = 'none'
        })
        .catch(function (e) { toast(e.message) })
        .then(function () { b.classList.remove('working'); b.disabled = false; b.textContent = 'Create voice' })
    }
  }

  // ---------- text to speech ----------
  $('vo-speak').onclick = function () {
    var text = $('vo-text').value.trim()
    if (!text) return toast('Write the words first.')
    var b = $('vo-speak')
    b.classList.add('working'); b.disabled = true; b.textContent = 'Speaking'
    api('/api/speak', { text: text, voice: $('vo-voice').value, language: $('vo-lang').value })
      .then(function (r) {
        toast('Spoken. ' + r.item.name + ' is in the Library.', 'info')
        st.lastSpoken = r.item
        voShowWave(r.item)
        $('vo-note').hidden = false
        $('vo-note').textContent = 'Last spoken: "' + text.slice(0, 60) + (text.length > 60 ? '…' : '') + '" as ' + $('vo-voice').options[$('vo-voice').selectedIndex].text + '.'
        $('vo-actions').hidden = false
      })
      .catch(function (e) { toast(e.message) })
      .then(function () { b.classList.remove('working'); b.disabled = false; b.textContent = 'Speak it' })
  }

  /**
   * One request per file, raw bytes with the name in a header, because that is
   * what the server reads. ffmpeg converts it to the interleaved stereo 48 kHz
   * float the engine accepts, and it happens now rather than at render time so
   * a file that cannot be read fails while you are still looking at it.
   */
  // ============================================================
  // Takes, and the verbs on them
  // ============================================================

  function renderTakes () {
    $('takes-count').textContent = st.takes.length
      ? st.takes.length + (st.pending ? ' plus ' + st.pending + ' queued' : '')
      : ''
    var box = $('takes-list')
    box.innerHTML = ''

    if (!st.takes.length) {
      box.appendChild(el('div', 'empty', 'Nothing yet'))
      return
    }

    st.takes.forEach(function (t) {
      var wav = (t.files || []).find(function (f) { return f.format === 'wav' }) || (t.files || [])[0]
      var card = el('div', 'take' + (t.level && t.level.silent ? ' bad' : ''))
      var v = t.variation
      var dur = t.stats && t.stats.audioDurationMs ? t.stats.audioDurationMs / 1000 : null

      card.appendChild(el('div', 'take-head',
        '<span class="take-title">' + esc(t.sheet && t.sheet.caption ? t.sheet.caption.slice(0, 64) : t.caption.slice(0, 64)) + '</span>' +
        '<span class="quiet">' + (v ? 'take ' + v.index + ' of ' + v.of + ' &middot; ' : '') + secs(dur) + '</span>'))

      var wrapRow = el('div', 'take-row')
      var pb = el('button', 'btn icon' + (playing === (wav && wav.file) ? ' on' : ''),
        icon(playing === (wav && wav.file) ? 'pause' : 'play'))
      pb.onclick = function () { play(wav && wav.file, t.at) }
      wrapRow.appendChild(pb)
      var cv = el('canvas', 'wave')
      cv.setAttribute('data-file', wav ? wav.file : '')
      cv.setAttribute('data-take', t.id)
      // The take's timestamp rides along as a cache buster, so a take replaced
      // by the sound quality check redraws and replays as its new audio.
      cv.setAttribute('data-at', t.at || '')
      wrapRow.appendChild(cv)
      card.appendChild(wrapRow)

      if (st.range && st.range.takeId === t.id) {
        card.appendChild(el('div', 'range-note',
          'Selected ' + st.range.from.toFixed(1) + ' s to ' + st.range.to.toFixed(1) + ' s &middot; play loops this part'))
      }

      var meta = []
      if (t.level) meta.push('peak ' + t.level.peakDb + ' dB')
      if (t.stats && t.stats.realTimeFactor) meta.push(t.stats.realTimeFactor.toFixed(2) + 'x compute')
      meta.push(t.engine === 'minimax' ? 'MiniMax-Music3' : 'ACE-Step')
      card.appendChild(el('div', 'take-meta', meta.join(' &middot; ')))

      if (t.level && t.level.silent) {
        card.appendChild(el('div', 'take-warn', icon('warn') + ' This take is silent. Try another seed.'))
      }
      if (t.level && t.level.clipped) {
        card.appendChild(el('div', 'take-warn', icon('warn') + ' Peaks at full scale, so it may be clipped.'))
      }
      if (t.notes && t.notes.length) {
        card.appendChild(el('div', 'take-warn', icon('info') + ' ' + t.notes.map(esc).join('. ')))
      }

      // The verbs. Every ACE-Step operation is here, and none of them is called
      // by its API name.
      // Basic first, depth on demand: the three verbs everyone uses stay out,
      // the rest wait behind More.
      var verbs = el('div', 'verbs')
      if (wav) {
        verb(verbs, 'Export\u2026', function () { exportModal({ id: t.id, name: t.caption, kind: 'take' }) }, true)
      }
      var rm = verb(verbs, 'Delete', function () {
        if (!confirm('Delete this take? Its audio is removed from disk.')) return
        api('/api/takes/delete', { id: t.id }).catch(function (e) { toast(e.message) })
      })
      rm.classList.add('danger')
      var moreOpen = !!st.moreOpen[t.id]
      var moreBtn = verb(verbs, moreOpen ? 'Less' : 'More…', function () {
        st.moreOpen[t.id] = !moreOpen
        renderTakes()
      })
      if (moreOpen) moreBtn.classList.add('on-toggle')
      card.appendChild(verbs)

      if (moreOpen) {
        var deep = el('div', 'verbs verbs-deep')
        verb(deep, 'More like this', function () { moreLikeThis(t) })
        verb(deep, 'Make it longer', function () { openVerb(t.id, 'extend') })
        verb(deep, 'Change this part', function () { openVerb(t.id, 'repaint') })
        verb(deep, 'Restyle it', function () { openVerb(t.id, 'flow') })
        verb(deep, 'Cover it', function () { openVerb(t.id, 'cover') })
        // Use as reference and Pull out a stem were removed on 2026-10-28: a reference did not
        // change the singer, and a stem (lego, base DiT) handed the source back (correlation 0.99).
        if (wav) verb(deep, 'Sound quality check', function () { qcTake(t, this) })
        card.appendChild(deep)
      }

      if (st.openVerb && st.openVerb.takeId === t.id) {
        card.appendChild(verbPanel(t, st.openVerb.verb))
      }

      box.appendChild(card)
    })

    Array.prototype.forEach.call(document.querySelectorAll('canvas.wave'), drawWave)

    function verb (parent, label, fn, primary) {
      var b = el('button', 'verb' + (primary ? ' pri' : ''), label)
      b.onclick = fn
      parent.appendChild(b)
      return b
    }
  }

  /** QWEN3_4B_Q4_K_M is a filename, not a name a person should read. */
  function prettyModel (n) {
    if (!n) return 'none'
    var m = /^QWEN3_(\d+)(?:_(\d+))?B?_/.exec(n)
    if (m) return 'Qwen3 ' + m[1] + (m[2] ? '.' + m[2] : '') + 'B'
    return String(n).replace(/_/g, ' ')
  }

  function openVerb (takeId, verb) {
    st.openVerb = st.openVerb && st.openVerb.takeId === takeId && st.openVerb.verb === verb
      ? null
      : { takeId: takeId, verb: verb }
    renderTakes()
  }

  /** The little form each verb needs, inline on the take it applies to. */
  function verbPanel (take, verb) {
    var p = el('div', 'verb-panel')
    var source = { kind: 'take', id: take.id }
    var sheet = take.sheet || { caption: take.caption }

    if (verb === 'extend') {
      p.innerHTML = '<h4 title="Silence is appended and the engine fills it, conditioned on the music before it. It resolves rather than continues, so expect an ending. Go in short steps.">Make it longer <button type="button" class="help" aria-label="What this means"><svg class="icon"><use href="#i-help"/></svg></button></h4>' +
        '<div class="row"><input type="number" id="v-sec" value="8" min="1" max="60" step="1" title="seconds to add">' +
        '<input type="text" id="v-cap" placeholder="the new part" value="' + esc(sheet.caption) + '"></div>'
      go(p, function () {
        return { task: 'extend', sheet: sheet, source: source,
          op: { seconds: Number($('v-sec').value), caption: $('v-cap').value, mode: 'Balanced', strength: 0.5 } }
      })
    } else if (verb === 'repaint') {
      var r = st.range && st.range.takeId === take.id ? st.range : null
      p.innerHTML = '<h4>Change this part <em>' + (r
        ? r.from.toFixed(1) + ' s to ' + r.to.toFixed(1) + ' s'
        : 'drag the waveform first') + '</em></h4>' +
        '<input type="text" id="v-cap" placeholder="what happens there, e.g. analog synth solo">'
      go(p, function () {
        if (!r) throw new Error('Drag across the waveform to choose a range first.')
        return { task: 'repaint', sheet: sheet, source: source,
          op: { start: r.from, end: r.to, caption: $('v-cap').value || sheet.caption, mode: 'Balanced', strength: 0.5 } }
      })
    } else if (verb === 'flow') {
      p.innerHTML = '<h4 title="The whole track is rewritten from one description to another.">Restyle it <button type="button" class="help" aria-label="What this means"><svg class="icon"><use href="#i-help"/></svg></button></h4>' +
        '<input type="text" id="v-from" value="' + esc(sheet.caption) + '" title="from">' +
        '<input type="text" id="v-to" placeholder="to, e.g. dark synthwave">'
      go(p, function () {
        if (!$('v-to').value.trim()) throw new Error('Say what the new style should be.')
        return { task: 'flow-edit', sheet: sheet, source: source,
          op: { fromCaption: $('v-from').value, toCaption: $('v-to').value } }
      })
    } else if (verb === 'cover') {
      p.innerHTML = '<h4 title="The melody, chords and structure of this take, played again in a new style.">Cover it <button type="button" class="help" aria-label="What this means"><svg class="icon"><use href="#i-help"/></svg></button></h4>' +
        '<input type="text" id="v-cap" placeholder="the new style, e.g. orchestral, jazz trio">'
      go(p, function () {
        if (!$('v-cap').value.trim()) throw new Error('Say what style to cover it in.')
        return { task: 'cover', sheet: { caption: $('v-cap').value, instrumental: sheet.instrumental, lyrics: sheet.lyrics },
          source: source }
      })
    }
    return p

    function go (parent, build) {
      var b = el('button', 'btn primary', 'Go')
      b.onclick = function () {
        var req
        try { req = build() } catch (e) { return toast(e.message) }
        req.variations = 1
        req.formats = formatsFromForm()
        req.advanced = advancedFromForm()
        st.openVerb = null
        render(req)
      }
      parent.appendChild(b)
    }
  }

  function moreLikeThis (take) {
    var sheet = take.sheet
    // A surprise take has no caption on its sheet: the engine wrote its own and
    // never returns it. More of that surprise is the same brief rolled again:
    // composing with the empty caption was the 'caption must be a non-empty
    // string' refusal.
    if (!sheet || !String(sheet.caption || '').trim()) {
      var brief = String(take.caption || '').trim()
      if (!brief) return toast('That take has no sheet to reuse.')
      render({
        task: 'surprise',
        brief: brief,
        sheet: { instrumental: sheet ? !!sheet.instrumental : true },
        variations: Number($('variations').value) || 2,
        formats: formatsFromForm(),
        advanced: advancedFromForm()
      })
      toast('Rolling the same brief again. A surprise take has no sheet, so its brief is what there is to reuse.', 'info')
      return
    }
    sheetToForm(sheet, true)
    render({
      task: 'compose',
      sheet: sheet,
      prefer: st.prefer,
      variations: Number($('variations').value) || 2,
      formats: formatsFromForm(),
      advanced: advancedFromForm()
    })
  }

  // ---------- export ----------
  // Up to three formats at once, written straight into a folder the person
  // picks with the system dialog. The wav master stays the app's working
  // copy; exports are fresh conversions by the system ffmpeg.
  var exportDir = null
  function exportModal (src) {
    // src: { id, name, kind } - kind 'take' (default) or 'library'.
    var old = $('export-overlay')
    if (old) old.remove()
    var MAIN = ['wav', 'flac', 'm4a']
    var MORE = ['mp3', 'aiff', 'alac', 'caf', 'aac', 'opus', 'ogg', 'ac3', 'wma', 'mp2', 'pcm']
    var picked = ['wav']
    var overlay = el('div', 'qc-overlay')
    overlay.id = 'export-overlay'
    var card = el('div', 'qc-card')
    var chips = function (list) {
      return list.map(function (f) {
        return '<button class="chip-word' + (picked.indexOf(f) >= 0 ? ' on' : '') + '" data-f="' + f + '">' + f + '</button>'
      }).join('')
    }
    card.innerHTML =
      '<h3>Export take</h3>' +
      '<p class="quiet">Pick up to three formats. wav and flac keep every bit; the rest trade size for weight.</p>' +
      '<div class="preset-chips" id="exp-main">' + chips(MAIN) + '</div>' +
      '<div class="preset-chips" id="exp-more">' + chips(MORE) + '</div>' +
      '<div class="voices-row" style="margin-top:12px">' +
      '<button class="verb" id="exp-dir">Choose folder\u2026</button>' +
      '<span class="quiet" id="exp-dir-name">' + (exportDir ? esc(exportDir.name) : 'Downloads (browser default)') + '</span></div>'
    var row = el('div', 'qc-actions')
    var go = el('button', 'btn primary', 'Export')
    var x = el('button', 'btn', 'Close')
    row.appendChild(go); row.appendChild(x)
    card.appendChild(row)
    overlay.appendChild(card)
    document.body.appendChild(overlay)
    overlay.onclick = function (e) { if (e.target === overlay) overlay.remove() }
    x.onclick = function () { overlay.remove() }
    Array.prototype.forEach.call(card.querySelectorAll('.chip-word'), function (b) {
      b.onclick = function () {
        var f = b.getAttribute('data-f')
        var at = picked.indexOf(f)
        if (at >= 0) { picked.splice(at, 1); b.classList.remove('on'); return }
        if (picked.length >= 3) return toast('Three formats is the limit per export.')
        picked.push(f); b.classList.add('on')
      }
    })
    card.querySelector('#exp-dir').onclick = function () {
      if (!window.showDirectoryPicker) {
        return toast('This browser cannot pick folders; exports will go to Downloads.')
      }
      window.showDirectoryPicker({ mode: 'readwrite' })
        .then(function (dir) { rememberDir(dir); card.querySelector('#exp-dir-name').textContent = dir.name })
        .catch(function () {})
    }
    go.onclick = function () {
      if (!picked.length) return toast('Pick at least one format.')
      go.classList.add('working'); go.disabled = true; go.textContent = 'Exporting'
      var name = (src.name || 'take').toLowerCase().replace(/[^\w ]+/g, '').trim()
        .replace(/\s+/g, '-').slice(0, 40) || 'take'
      var jobs = picked.map(function (f) {
        return fetch('/api/export?id=' + src.id + '&fmt=' + f + (src.kind === 'library' ? '&src=library' : ''))
          .then(function (r) {
            if (!r.ok) return r.json().then(function (j) { throw new Error(j.error || ('HTTP ' + r.status)) })
            return r.blob()
          })
          .then(function (blob) {
            var fname = name + '-' + src.id.slice(0, 6) + '.' + f
            if (exportDir) {
              return exportDir.getFileHandle(fname, { create: true })
                .then(function (fh) { return fh.createWritable() })
                .then(function (w) { return w.write(blob).then(function () { return w.close() }) })
            }
            var a = document.createElement('a')
            a.href = URL.createObjectURL(blob)
            a.download = fname
            a.click()
            setTimeout(function () { URL.revokeObjectURL(a.href) }, 4000)
          })
      })
      Promise.all(jobs)
        .then(function () {
          toast(picked.length + ' file' + (picked.length > 1 ? 's' : '') + ' exported to ' +
            (exportDir ? exportDir.name : 'Downloads') + '.', 'info')
          overlay.remove()
        })
        .catch(function (e) { toast(e.message) })
        .then(function () { go.classList.remove('working'); go.disabled = false; go.textContent = 'Export' })
    }
  }

  // The chosen folder outlives the session: its handle sleeps in IndexedDB
  // and is re-authorized on the next user gesture.
  function idb (mode, val) {
    return new Promise(function (resolve) {
      var open = indexedDB.open('desk', 1)
      open.onupgradeneeded = function () { open.result.createObjectStore('kv') }
      open.onerror = function () { resolve(null) }
      open.onsuccess = function () {
        var tx = open.result.transaction('kv', mode === 'set' ? 'readwrite' : 'readonly')
        var store = tx.objectStore('kv')
        var r = mode === 'set' ? store.put(val, 'exportDir') : store.get('exportDir')
        r.onsuccess = function () { resolve(r.result) }
        r.onerror = function () { resolve(null) }
      }
    })
  }
  function rememberDir (dir) { exportDir = dir; idb('set', dir) }
  function restoreDir () {
    idb('get').then(function (dir) {
      if (!dir) return
      exportDir = dir
      var n = $('fmt-dir-name'); if (n) n.textContent = dir.name
    })
  }
  function ensureDirPermission () {
    if (!exportDir || !exportDir.queryPermission) return
    exportDir.queryPermission({ mode: 'readwrite' }).then(function (p) {
      if (p === 'prompt') return exportDir.requestPermission({ mode: 'readwrite' })
    }).catch(function () {})
  }

  /** With a folder chosen, each finished take writes its picked formats there. */
  function autoExportTake (take) {
    if (!exportDir || !take || !take.files) return
    var name = (take.caption || 'take').toLowerCase().replace(/[^\w ]+/g, '').trim()
      .replace(/\s+/g, '-').slice(0, 40) || 'take'
    take.files.forEach(function (f) {
      fetch('/api/audio/out/' + encodeURIComponent(f.file))
        .then(function (r) { return r.blob() })
        .then(function (blob) {
          return exportDir.getFileHandle(name + '-' + take.id.slice(0, 6) + '.' + f.format, { create: true })
            .then(function (fh) { return fh.createWritable() })
            .then(function (w) { return w.write(blob).then(function () { return w.close() }) })
        })
        .catch(function () {})
    })
    toast('Take saved to ' + exportDir.name + ' as ' + take.files.map(function (f) { return f.format }).join(', ') + '.', 'info')
  }

  // ---------- the sound quality check ----------
  // Measures the take against the event safe zones (LUFS -14 to -9, true peak
  // <= -1 dBTP, nothing above ACE-Step's 16 kHz content ceiling), prepares a
  // cleaned candidate on the server, and asks what to do with it.
  function qcTake (take, btn) {
    if (btn) { btn.classList.add('working'); btn.disabled = true }
    api('/api/takes/qc', { id: take.id })
      .then(function (r) { qcModal(take, r) })
      .catch(function (e) { toast(e.message) })
      .then(function () { if (btn) { btn.classList.remove('working'); btn.disabled = false } })
  }

  function qcModal (take, r) {
    var old = $('qc-overlay')
    if (old) old.remove()
    var zone = function (ok) { return ok ? '<em class="qc-ok">in the safe zone</em>' : '<em class="qc-no">outside</em>' }
    var lufsOk = function (v) { return v !== null && v >= -14 && v <= -9 }
    var peakOk = function (v) { return v !== null && v <= -1 }
    var fmt = function (v, unit) { return v === null ? '?' : v.toFixed(1) + ' ' + unit }
    var overlay = el('div', 'qc-overlay')
    overlay.id = 'qc-overlay'
    var card = el('div', 'qc-card')
    card.innerHTML =
      '<h3>Sound quality check</h3>' +
      '<table class="qc-table">' +
      '<tr><th></th><th>now</th><th>cleaned</th></tr>' +
      '<tr><td>Loudness</td><td>' + fmt(r.before.lufs, 'LUFS') + ' ' + zone(lufsOk(r.before.lufs)) +
        '</td><td>' + fmt(r.after.lufs, 'LUFS') + ' ' + zone(lufsOk(r.after.lufs)) + '</td></tr>' +
      '<tr><td>True peak</td><td>' + fmt(r.before.peak, 'dB') + ' ' + zone(peakOk(r.before.peak)) +
        '</td><td>' + fmt(r.after.peak, 'dB') + ' ' + zone(peakOk(r.after.peak)) + '</td></tr>' +
      '</table>' +
      '<p class="qc-note">The cleaned version filters the noise above 16 kHz, where this model leaves artifacts and no music lives' +
      (r.gainDb ? ', and trims ' + Math.abs(r.gainDb).toFixed(1) + ' dB so the peak clears -1 dBTP' : '') + '.</p>'
    var row = el('div', 'qc-actions')
    var rep = el('button', 'btn primary', 'Replace this take')
    var neu = el('button', 'btn', 'Save as new file')
    var x = el('button', 'btn', 'Close')
    var apply = function (mode) {
      api('/api/takes/qc/apply', { id: take.id, mode: mode })
        .then(function () {
          overlay.remove()
          toast(mode === 'replace' ? 'Take replaced with the cleaned version.' : 'Saved as a new take.', 'info')
        })
        .catch(function (e) { toast(e.message) })
    }
    rep.onclick = function () { apply('replace') }
    neu.onclick = function () { apply('new') }
    x.onclick = function () { overlay.remove() }
    overlay.onclick = function (e) { if (e.target === overlay) overlay.remove() }
    row.appendChild(rep); row.appendChild(neu); row.appendChild(x)
    card.appendChild(row)
    overlay.appendChild(card)
    document.body.appendChild(overlay)
  }

  function coverFrom (source, name) {
    var cap = $('caption').value.trim()
    if (!cap) return toast('Write a style in the sheet first: that is what it will be covered as.')
    render({
      task: 'cover',
      sheet: sheetFromForm(),
      source: source,
      variations: 1,
      formats: formatsFromForm(),
      advanced: advancedFromForm()
    })
    toast('Covering ' + name + ' in the style on the sheet.', 'info')
  }

  // ---------- the waveform, and dragging a range on it ----------
  // Decoded peaks survive re-renders. Without this cache, every renderTakes()
  // refetched and re-decoded every take, so a click blanked the whole list for
  // seconds. Keyed by file and the take's timestamp, so a replaced take still
  // redraws from its new audio.
  var waveCache = {}
  // The one drag in flight. A single window listener beats one per canvas,
  // which accumulated a closure for every take on every render.
  var waveDrag = null
  window.addEventListener('mouseup', function (e) {
    var d = waveDrag
    if (!d) return
    waveDrag = null
    if (st.range && st.range.takeId === d.takeId && st.range.to - st.range.from >= 0.2) {
      renderTakes()   // a real range: show the note under the card
      return
    }
    // A drag too short to be a range is a click. On the playing take it jumps
    // live; on a silent one it only places the cursor, and the play button
    // starts from there: clicking the picture should not start sound.
    st.range = null
    if (d.canvas.contains(e.target)) seekTo(d.file, d.startSec, d.base)
    if (d.paint) d.paint()
  })

  // Seeking into a source that has no duration yet waits for its metadata.
  var pendingSeek = null
  audio.addEventListener('loadedmetadata', function () {
    if (pendingSeek !== null) { audio.currentTime = pendingSeek; pendingSeek = null }
  })
  // Where the next playback of a silent take should start, placed by a click
  // on its waveform. Consumed by play().
  var cursor = null
  function seekTo (file, sec, base) {
    if (playing === file) { audio.currentTime = sec; return }
    cursor = { file: file, sec: sec, base: base }
  }

  function drawWave (canvas) {
    var file = canvas.getAttribute('data-file')
    var takeId = canvas.getAttribute('data-take')
    if (!file || canvas.dataset.drawn) return
    canvas.dataset.drawn = '1'
    var version = canvas.getAttribute('data-at') || ''
    var base = canvas.getAttribute('data-base') || 'out'
    var w = canvas.clientWidth || 300
    var dpr = window.devicePixelRatio || 1
    canvas.width = w * dpr
    canvas.height = 46 * dpr
    var ctx = canvas.getContext('2d')
    ctx.scale(dpr, dpr)

    var key = file + '|' + version
    if (waveCache[key]) return ready(waveCache[key])

    fetch('/api/audio/' + base + '/' + encodeURIComponent(file) + '?v=' + encodeURIComponent(version))
      .then(function (r) { return r.arrayBuffer() })
      .then(function (buf) {
        // One AudioContext for every waveform: browsers allow about six per
        // page, and a take list is longer than six.
        if (!drawWave._ctx) drawWave._ctx = new (window.AudioContext || window.webkitAudioContext)()
        return drawWave._ctx.decodeAudioData(buf)
      })
      .then(function (ab) {
        var ch = ab.getChannelData(0)
        var per = Math.floor(ch.length / w) || 1
        var peaks = []
        for (var x = 0; x < w; x++) {
          var peak = 0
          for (var i = x * per; i < (x + 1) * per && i < ch.length; i++) {
            var a = Math.abs(ch[i])
            if (a > peak) peak = a
          }
          peaks.push(peak)
        }
        // Older versions of the same file are stale: a replaced take never
        // paints its previous audio again.
        Object.keys(waveCache).forEach(function (k) {
          if (k.indexOf(file + '|') === 0) delete waveCache[k]
        })
        waveCache[key] = { peaks: peaks, duration: ab.duration, width: w }
        ready(waveCache[key])
      })
      .catch(function () {
        ctx.fillStyle = '#5a5c5b'
        ctx.fillRect(0, 22, w, 1)
      })

    function ready (entry) {
      var duration = entry.duration
      // Peaks were sampled at the width of their first draw; a different
      // width maps nearest rather than decoding again.
      var peaks = entry.width === w ? entry.peaks : (function () {
        var out = []
        for (var x = 0; x < w; x++) out.push(entry.peaks[Math.floor((x / w) * entry.width)] || 0)
        return out
      })()
      canvas.dataset.seconds = duration
      canvas._peaks = peaks
      canvas._paint = paint

      // Dragging a range beats two numeric fields: you choose the part you
      // just heard, on the picture of it.
      canvas.onmousedown = function (e) {
        var sec = xToSec(e)
        waveDrag = { canvas: canvas, takeId: takeId, file: file, version: version, base: base, startSec: sec, paint: paint }
        st.range = { takeId: takeId, file: file, from: sec, to: sec }
        paint()
      }
      canvas.onmousemove = function (e) {
        if (!waveDrag || waveDrag.canvas !== canvas) return
        var at = xToSec(e)
        st.range = { takeId: takeId, file: file, from: Math.min(waveDrag.startSec, at), to: Math.max(waveDrag.startSec, at) }
        paint()
      }

      function xToSec (e) {
        var r = canvas.getBoundingClientRect()
        var frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
        return frac * duration
      }

      function paint () {
        ctx.clearRect(0, 0, w, 46)
        var sel = st.range && st.range.takeId === takeId ? st.range : null
        if (sel) {
          ctx.fillStyle = 'rgba(22,227,193,0.14)'
          ctx.fillRect((sel.from / duration) * w, 0, ((sel.to - sel.from) / duration) * w, 46)
        }
        for (var x = 0; x < peaks.length; x++) {
          var inSel = sel && (x / w) * duration >= sel.from && (x / w) * duration <= sel.to
          ctx.fillStyle = inSel ? '#16e3c1' : 'rgba(22,227,193,0.55)'
          var h = Math.max(1, peaks[x] * 21)
          ctx.fillRect(x, 23 - h, 1, h * 2)
        }
        // The playhead, while this take is the one playing; otherwise the
        // placed cursor, dimmer, waiting for the play button.
        if (playing === file && audio.duration) {
          var px = (audio.currentTime / audio.duration) * w
          ctx.fillStyle = '#ECF1EE'
          ctx.fillRect(px - 1, 0, 2, 46)
        } else if (cursor && cursor.file === file) {
          var cx = (cursor.sec / duration) * w
          ctx.fillStyle = 'rgba(236,241,238,0.5)'
          ctx.fillRect(cx - 1, 0, 2, 46)
        }
      }
      paint()
    }
  }

  /**
   * An <audio> that cannot reach the server says "no supported source was
   * found", which reads as a broken file and is not. That message sent a real
   * diagnosis down the wrong path, so the failure is asked what it actually is
   * before it gets to say anything.
   */
  function play (file, version, base) {
    if (!file) return
    if (playing === file && !audio.paused) { audio.pause(); playing = null; return renderTakes() }
    // A selected range on this take loops; a placed cursor says where to start.
    if (st.range && st.range.file === file) { pendingSeek = st.range.from }
    else if (cursor && cursor.file === file) { pendingSeek = cursor.sec; cursor = null }
    var url = '/api/audio/' + (base || 'out') + '/' + encodeURIComponent(file) + (version ? '?v=' + encodeURIComponent(version) : '')
    audio.src = url
    audio.play().catch(function (e) {
      fetch(url, { method: 'HEAD' })
        .then(function (r) {
          if (r.ok) toast('That file will not decode: ' + e.message)
          else if (r.status === 404) toast('That audio is gone from the out folder.')
          else toast('The server answered ' + r.status + ' for that file.')
        })
        .catch(function () { toast('The desk server is not answering. Is it still running?') })
    })
    playing = file
    renderTakes()
  }

  // ============================================================
  // Rendering
  // ============================================================

  function render (req) {
    // Wish keeps it simple: m4a out, engine defaults everywhere, and the
    // sound safety pass baked in so every take arrives already cleaned.
    // Craft renders what its chips say and keeps the master raw for the
    // manual Sound quality check.
    var wish = document.body.getAttribute('data-mode') === 'prompt'
    req.formats = wish ? ['m4a'] : pickedFormats()
    req.autoClean = wish
    req.planner = st.planner
    // The words the person typed: what they asked for by name (claps, 909s) survives the
    // server's sound-safety pass on the style.
    if (wish) req.brief = ($('brief') && $('brief').value) || ''
    // Cover armed: the compose becomes a re-performance of the loaded song
    // in the sheet's style, in either mode.
    if (st.coverSource && req.task === 'compose') {
      req.task = 'cover'
      req.source = st.coverSource
    }
    ensureDirPermission()
    api('/api/render', req)
      .then(function () { renderTransport() })
      .catch(function (e) { toast(e.message) })
  }

  function renderTransport () {
    var j = st.job
    var running = j && j.status === 'running'
    $('render').disabled = running
    $('cancel').hidden = !running
    renderRenderButton()

    if (!j) { $('prog-count').textContent = ''; $('bar').style.width = '0%'; return }

    var label = { lm: 'writing the arrangement', dit: 'generating audio', vae: 'decoding' }[j.stage] || j.stage || 'loading the model'
    var pre = j.variation && j.variation.of > 1 ? 'take ' + j.variation.index + ' of ' + j.variation.of + ': ' : ''
    // A finished render already announced itself: the take is in the list. So the
    // status line goes back to costing the next one, which is the useful thing to
    // read. Only a running job or a failure gets to hold it.
    if (running) $('prog-stage').textContent = pre + label
    else if (j.status === 'failed') $('prog-stage').textContent = 'failed: ' + (j.error || 'unknown')
    else if (j.status === 'cancelled') $('prog-stage').textContent = 'cancelled'
    $('prog-count').textContent = st.pending ? st.pending + ' queued' : (j.total ? j.step + ' / ' + j.total : '')
    // Indeterminate until there is a real total: a bar parked on one number
    // reads as a dead run.
    $('bar').className = 'bar-fill' + (running && !j.total ? ' pulse' : '')
    $('bar').style.width = running ? (j.total ? Math.round((j.step / j.total) * 100) + '%' : '100%') : '0%'

    $('engine-chip').textContent = j.engine === 'minimax' ? 'MiniMax-Music3' : 'ACE-Step 1.5'
  }

  // ---------- models: what is here, and what the desk can fetch ----------

  function gb (b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB' }

  /**
   * What each file is FOR. A row used to read `Qwen3-Embedding-0.6B-Q8_0.gguf`,
   * which tells a person nothing they can act on. The filename moves to the
   * tooltip, where it is still there for anyone who needs it.
   */
  var ROLE = {
    textEncModel: 'Text encoder',
    lmModel: 'Songwriter',
    vaeModel: 'Audio decoder',
    'dit:turbo-q4': 'Generator, fast',
    'dit:turbo-q8': 'Generator, precise',
    'dit:sft': 'Generator, 50 steps',
    writer: 'Brief expander',
    sfx: 'Sound effects'
  }

  function loadCatalogue () {
    return fetch('/api/models/catalogue').then(function (r) { return r.json() })
      .then(function (c) { st.catalogue = c; renderDetail(); renderBanner() })
      .catch(function () {})
  }

  function downloadKeys (keys, label) {
    api('/api/models/download', { keys: keys })
      .then(function (r) { if (r.nothing) toast('Already on this machine.', 'info') })
      .catch(function (e) { toast(e.message) })
    if (label) toast('Fetching ' + label + '. It lands in ~/.qvac/models and is reused by every QVAC app.', 'info')
  }

  /**
   * The banner. Without the ACE-Step stages the desk cannot make a sound, so
   * that fact belongs on the screen with the button that fixes it, not in a
   * README.
   */
  function renderBanner () {
    var host = $('stage-scroll')
    var old = $('banner')
    if (old) old.remove()
    if (!st.models || st.models.acestep.ready) return
    var cat = st.catalogue
    var missing = cat && cat.items ? cat.items.filter(function (i) { return i.essential && !i.onDisk }) : []
    var bytes = missing.reduce(function (a, i) { return a + i.bytes }, 0)
    var b = el('div', 'banner')
    b.id = 'banner'
    b.innerHTML = '<b>No music model on this machine yet.</b>'
    if (missing.length) {
      var btn = el('button', 'btn primary', 'Download ' + gb(bytes))
      btn.onclick = function () { downloadKeys(missing.map(function (i) { return i.key }), 'the music model') }
      b.appendChild(btn)
    }
    var info = el('button', 'link standalone', 'see all models')
    info.onclick = function () { $('detail').hidden = false }
    b.appendChild(info)
    host.insertBefore(b, host.firstChild)
  }

  /** One model row: role, size, and either a state or a way to get it. */
  function mrow (i) {
    var role = ROLE[i.key] || i.label
    return '<li' + (i.onDisk ? ' class="on"' : '') +
      '><span class="m-role" title="' + esc(i.label) + '">' + esc(role) + '</span>' +
      '<em>' + gb(i.bytes) + '</em>' +
      (i.onDisk
        ? '<b class="ok">ready</b>'
        : '<button class="link standalone dl-one" data-k="' + esc(i.key) + '" title="Download ' +
          esc(i.label) + ', ' + gb(i.bytes) + '">Get</button>') + '</li>'
  }

  function renderDetail () {
    var body = $('detail-body')
    var cat = st.catalogue
    var d = st.download
    var out = []

    if (d && d.running) {
      out.push('<div class="dl"><b>Downloading ' + esc(d.current || '') + '</b>' +
        '<div class="bar"><div class="bar-fill" style="width:' + (d.percent || 0) + '%"></div></div>' +
        '<span class="quiet">' + d.done + ' of ' + d.total + ', ' + (d.percent || 0) + '%</span></div>')
    } else if (d && d.error) {
      out.push('<div class="dl bad">' + esc(d.error) + '</div>')
    }

    out.push('<h4>Music model <span class="quiet">ACE-Step 1.5</span></h4>')
    if (!cat || !cat.available) {
      out.push('<p class="quiet">Catalogue unavailable.</p>')
    } else {
      out.push('<ul class="mlist">' + cat.items.filter(function (i) { return i.key !== 'writer' && i.key !== 'sfx' })
        .map(function (i) { return mrow(i) }).join('') + '</ul>')
    }

    var trunc = (st.models.acestep && st.models.acestep.truncated) || []
    if (trunc.length) {
      out.push('<div class="dl bad">Short files, ignored: ' + trunc.map(esc).join(', ') +
        '. An interrupted download leaves the final name on a partial file. Delete it from ~/.qvac/models and fetch it again.</div>')
    }

    out.push('<h4>Brief expander <span class="quiet">optional, Wish</span></h4>')
    var w = cat && cat.items ? cat.items.find(function (i) { return i.key === 'writer' }) : null
    if (w) {
      out.push('<ul class="mlist">' + mrow(w) + '</ul>')
    }

    out.push('<h4>Sound effects <span class="quiet">optional, Sound FX</span></h4>')
    var fx = cat && cat.items ? cat.items.find(function (i) { return i.key === 'sfx' }) : null
    if (fx) {
      out.push('<ul class="mlist">' + mrow(fx) + '</ul>')
    }

    out.push('<h4>MiniMax-Music3 <span class="quiet">bring your own weights</span></h4>')
    out.push('<p class="quiet">Point the desk at your own <code>mm3-lm-*</code> and ' +
      '<code>mm3-synth-*</code>.</p>')
    out.push('<div class="row"><input type="text" id="mm3-dir" placeholder="/path/to/minimax-music3" value="' +
      esc((st.models.minimax && st.models.minimax.dir) || '') + '"><button class="btn" id="mm3-scan">Scan</button></div>')

    if (st.caps) {
      out.push('<h4>Addon <span class="quiet">' + esc(st.caps.addonVersion) + '</span></h4>')
      var no = function (e) {
        return Object.keys(st.caps.accepts[e]).filter(function (k) { return !st.caps.accepts[e][k] }).length
      }
      out.push('<p class="quiet" title="Read from the addon at startup by asking its validator, ' +
        'not from a table in this app.">ACE-Step refuses ' + no('acestep') +
        ' options, MiniMax ' + no('minimax') + '.</p>')
    }
    var m = st.machine
    out.push('<h4>Machine</h4><p class="quiet">' + esc(m.platform) + ' ' + esc(m.arch) + ', ' +
      m.cpus + ' cores, ' + m.ramGB + ' GB</p>')

    body.innerHTML = out.join('')
    Array.prototype.forEach.call(body.querySelectorAll('.dl-one'), function (b) {
      b.onclick = function () {
        var row = b.closest('li')
        var role = row ? row.querySelector('.m-role').textContent : 'the model'
        downloadKeys([b.getAttribute('data-k')], role)
      }
    })
    if ($('mm3-scan')) {
      $('mm3-scan').onclick = function () {
        api('/api/models', { mm3Dir: $('mm3-dir').value }).then(function (j) {
          st.models = j.models
          fillStatics(); renderDetail(); renderBanner()
          toast(st.models.minimax.ready ? 'MiniMax found.' : 'Not found there: ' + st.models.minimax.missing.join(', '), st.models.minimax.ready ? 'info' : undefined)
        }).catch(function (e) { toast(e.message) })
      }
    }
  }

  // ============================================================
  // Wiring
  // ============================================================

  function applyState (s) {
    st.sfx = s.sfx || null
    st.caps = s.caps
    st.writer = s.writer
    st.vocab = s.vocab
    st.models = s.models
    st.machine = s.machine
    st.library = s.library || []
    st.guide = s.guide || null
    st.voices = s.voices || []
    st.takes = s.takes || []
    st.job = s.job
    st.pending = s.pending || 0
    st.download = s.download
    fillStatics()
    renderGuide()
    renderVoices()
    renderLibrary()
    renderTakes()
    syncSheet()          // paints the Length, Tempo and Takes readouts
    markPresets()
    renderTransport()
    renderDetail()
    renderBanner()
    loadCatalogue()
  }

  /**
   * Prompt or Manual. Both drive the same sheet, so switching is only ever a
   * change of surface: the brief box appears or goes, and the sheet is open by
   * default in Manual because filling it in IS Manual.
   */
  function setMode (m) {
    st.mode = m
    document.body.setAttribute('data-mode', m)
    Array.prototype.forEach.call(document.querySelectorAll('.mode'), function (b) {
      var on = b.getAttribute('data-m') === m
      b.classList.toggle('on', on)
      b.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    setSheetOpen(m === 'manual' ? true : st.sheetOpen)
    // Craft always opens on a sheet that matches the brief in the box.
    if (m === 'manual' && typeof sheetStale === 'function' && sheetStale()) {
      toast('The brief changed, so the sheet is being rewritten to match.', 'info')
      writeSheet()
    }
  }

  function setSheetOpen (open) {
    st.sheetOpen = open
    $('block-sheet').classList.toggle('open', open)
    $('sheet-toggle').setAttribute('aria-expanded', open ? 'true' : 'false')
  }

  Array.prototype.forEach.call(document.querySelectorAll('.mode'), function (b) {
    b.onclick = function () { setMode(b.getAttribute('data-m')) }
  })
  $('sheet-toggle').onclick = function () { setSheetOpen(!st.sheetOpen) }

  // The number next to a slider is also a door: click it and type the value.
  // Committing sets the slider and fires its own events, so touched-tracking
  // and the sheet sync see a typed value exactly as a dragged one.
  function editableCounter (outId, rangeId, parse) {
    var out = $(outId)
    out.title = 'Click to type a value'
    out.classList.add('counter-click')
    out.onclick = function () {
      if (out.dataset.editing) return
      out.dataset.editing = '1'
      // The number itself opens for typing, in place: no box appears.
      try { out.contentEditable = 'plaintext-only' } catch (e) { out.contentEditable = 'true' }
      out.focus()
      var sel = window.getSelection()
      var r = document.createRange()
      r.selectNodeContents(out)
      sel.removeAllRanges()
      sel.addRange(r)
      var done = function (commit) {
        if (!out.dataset.editing) return
        delete out.dataset.editing
        out.contentEditable = 'false'
        if (commit) {
          var v = parse(out.textContent)
          if (v !== null) {
            var range = $(rangeId)
            v = Math.max(Number(range.min), Math.min(Number(range.max), Math.round(v)))
            range.value = v
            range.dispatchEvent(new Event('input', { bubbles: true }))
            range.dispatchEvent(new Event('change', { bubbles: true }))
          }
        }
        syncSheet()
      }
      out.onblur = function () { done(true) }
      out.onkeydown = function (e) {
        if (e.key === 'Enter') { e.preventDefault(); out.blur() }
        else if (e.key === 'Escape') { done(false); out.blur() }
      }
    }
  }
  editableCounter('duration-out', 'duration', function (raw) {
    var s = String(raw).trim().toLowerCase()
    var m
    if ((m = s.match(/^(\d+):([0-5]?\d)$/))) return Number(m[1]) * 60 + Number(m[2])
    if ((m = s.match(/^(\d+(?:[.,]\d+)?)\s*m(?:in)?\s*(\d+)?\s*s?$/))) {
      return Number(m[1].replace(',', '.')) * 60 + Number(m[2] || 0)
    }
    if ((m = s.match(/^(\d+(?:[.,]\d+)?)\s*s?(?:ec)?$/))) return Number(m[1].replace(',', '.'))
    return null
  })
  editableCounter('bpm-out', 'bpm', function (raw) {
    var s = String(raw).trim().toLowerCase()
    if (!s || s === 'off' || s === 'auto' || s === '0') return 0
    var m = s.match(/^(\d+)\s*(?:bpm)?$/)
    return m ? Number(m[1]) : null
  })

  ;['caption', 'lyrics', 'bpm', 'keyscale', 'timesignature', 'duration'].forEach(function (id) {
    var node = $(id)
    var key = id === 'timesignature' ? 'timesignature' : id
    node.addEventListener('input', function () { markTouched(key); syncSheet(); if (id === 'caption') markPresets() })
    node.addEventListener('change', function () { markTouched(key); syncSheet(); if (id === 'caption') markPresets() })
  })
  $('vocal-language').addEventListener('change', function () { markTouched('vocalLanguage') })
  $('has-voices').addEventListener('change', function () { markTouched('instrumental'); syncSheet() })
  $('variations').addEventListener('input', syncSheet)
  $('reseed').onclick = function () { $('seed').value = Math.floor(Math.random() * 1e9) }

  // The sheet always belongs to the brief that wrote it. st.sheetBrief
  // remembers that brief; the moment the box says something else, the sheet
  // is stale and gets rewritten: entering Craft, leaving the box, or
  // pressing Make music all trigger it, so an old style can never leak into
  // a new song.
  function sheetStale () {
    var brief = $('brief').value.trim()
    return !!brief && brief !== st.sheetBrief && st.writer.available
  }

  function writeSheet (then) {
    var brief = $('brief').value.trim()
    if (!brief) return toast('Write what the music is for first.')
    if ($('do-expand').classList.contains('working')) return
    // A new brief is a new song: the whole sheet is rewritten and manual
    // tweaks from the old one are let go. The same brief again is a
    // refinement: fields the person touched are kept.
    var fresh = brief !== st.sheetBrief
    var keep = {}
    if (!fresh) {
      var form = sheetFromForm()
      Object.keys(st.touched).forEach(function (k) {
        if (k === 'instrumental') keep.instrumental = form.instrumental
        else if (form[k] !== '' && form[k] !== 0) keep[k] = form[k]
      })
    }
    expandBusy(true)
    api('/api/sheet', { brief: brief, keep: keep })
      .then(function (j) {
        sheetToForm(j.sheet, fresh)
        st.sheetBrief = brief
        // Open the sheet so the expansion is visible, and say what changed in a
        // toast rather than parking prose on the screen. The model's own
        // reasoning about the brief is not shown at all: it is an essay, and the
        // sheet next to it is the answer.
        setSheetOpen(true)
        var notes = j.sheet.notes || []
        if (notes.length) toast(notes.join(' '), 'info')
        if (then) then()
      })
      .catch(function (e) { toast(e.message) })
      .then(function () { expandBusy(false) })
  }

  $('do-expand').onclick = function () { writeSheet() }

  $('brief').addEventListener('change', function () {
    if (st.mode === 'manual' && sheetStale()) {
      toast('The brief changed, so the sheet is being rewritten to match.', 'info')
      writeSheet()
    }
  })

  // Wish: one press, the whole chain. The writer plans, the engine plays;
  // without a writer the engine plans too (the surprise path).
  $('wish-voices').onchange = function () {
    $('wish-voices-label').textContent = $('wish-voices').checked ? 'on' : 'off'
    $('has-voices').checked = $('wish-voices').checked
    $('has-voices').dispatchEvent(new Event('change', { bubbles: true }))
  }
  $('do-make').onclick = function () {
    // A stale sheet never renders: the new brief writes its sheet first,
    // then the render starts on its own.
    if (sheetStale()) {
      toast('The brief changed, so the sheet is rewritten first. The render starts right after.', 'info')
      return writeSheet(function () { $('render').click() })
    }
    if (!$('caption').value.trim()) return toast('The sheet needs a style. Open Style below, or press Write the sheet.')
    $('render').click()
  }
  var wishVoicesTouched = false
  $('wish-voices').addEventListener('click', function () { wishVoicesTouched = true })
  var SINGS = /\b(sing(er|ing|s)?|sung|vocals?|voices?|choir|rap(per)?|lyrics|a ?cappella|duet|anthem with words)\b/i
  var SILENT = /\b(no vocals?|instrumental|without (vocals?|singing|voices?))\b/i
  $('brief').addEventListener('input', function () {
    if (wishVoicesTouched || $('wish-voices').checked) return
    var b = $('brief').value
    if (SINGS.test(b) && !SILENT.test(b)) {
      $('wish-voices').checked = true
      $('wish-voices').dispatchEvent(new Event('change'))
      toast('Your words mention singing, so Voices switched on. Flip it back if not.', 'info')
    }
  })

  // A brief that names a length leads; one that does not gets the default.
  function briefNamesLength (b) {
    b = String(b).toLowerCase()
    if (/\b\d+:\d\d\b/.test(b)) return true
    if (/\b\d+\s*(sec(ondes?|onds?|s)?|min(ute)?s?)\b/.test(b)) return true
    if (/\b(a|one|two|three|four|five|ninety|thirty|sixty)( and a half)? (minutes?|seconds?)\b/.test(b)) return true
    // French, as briefSeconds() in lib/sheet.mjs reads it: "10 secondes", "deux minutes", "trente secondes".
    if (/\b(une?|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\s+minutes?\b/.test(b)) return true
    if (/\b(dix|quinze|vingt|trente|quarante|cinquante|soixante)([-\s]cinq)?\s+secondes?\b/.test(b)) return true
    var m = b.match(/\b(\d+)\s*s\b/)
    if (m) {
      var n = Number(m[1])
      if (![60, 70, 80, 90, 303, 606, 707, 727, 808, 909].includes(n) && !(n >= 1900 && n <= 2030) && n <= 600) return true
    }
    return false
  }

  $('wish-takes').addEventListener('input', function () {
    $('variations').value = $('wish-takes').value
    $('variations').dispatchEvent(new Event('input', { bubbles: true }))
  })
  $('do-wish').onclick = function () {
    var brief = $('brief').value.trim()
    // Cover armed: the brief IS the new style, and the song supplies the
    // rest. No writer in between, one click does it.
    if (st.coverSource) {
      if (!brief) return toast('Cover it needs the new clothes: write the style in the field, e.g. "big band swing, brass section forward".')
      render({
        task: 'compose',
        sheet: { caption: brief, lyrics: '[Instrumental]', instrumental: !$('wish-voices').checked,
                 bpm: 0, keyscale: '', timesignature: '', vocalLanguage: '',
                 duration: Number($('duration').value) || 0 },
        prefer: st.prefer,
        variations: Number($('variations').value) || 2,
        advanced: advancedFromForm()
      })
      toast('Covering ' + st.coverSource.name + ' as: ' + brief, 'info')
      return
    }
    if (!brief) return toast('Write what the music is for first.')
    var b = $('do-wish')
    var done = function () { b.classList.remove('working'); b.disabled = false; b.innerHTML = '<svg class="icon"><use href="#i-wand"/></svg> Make music' }
    b.classList.add('working'); b.disabled = true; b.textContent = 'Making it'
    if (!st.writer.available) {
      render({
        task: 'surprise', brief: brief,
        sheet: { instrumental: !$('wish-voices').checked, duration: Number($('duration').value) || 45 },
        variations: Number($('variations').value) || 2,
        advanced: advancedFromForm()
      })
      toast('No writing model here, so the music model plans it itself.', 'info')
      return done()
    }
    var keep = { instrumental: !$('wish-voices').checked }
    if (!briefNamesLength(brief)) keep.duration = Number($('duration').value) || 45
    api('/api/sheet', { brief: brief, keep: keep })
      .then(function (r) {
        sheetToForm(r.sheet, true)
        st.sheetBrief = brief
        render({
          task: 'compose',
          sheet: sheetFromForm(),
          prefer: st.prefer,
          variations: Number($('variations').value) || 2,
          advanced: advancedFromForm()
        })
        toast('Wished. The sheet it wrote is waiting under Craft if you want to shape take two.', 'info')
      })
      .catch(function (e) { toast(e.message) })
      .then(done)
  }


  $('render').onclick = function () {
    var sheet = sheetFromForm()
    if (!sheet.caption) return toast('The sheet needs a style. Write a brief and press Write the sheet, or type one in.')
    render({
      task: 'compose',
      sheet: sheet,
      prefer: st.prefer,
      seed: Number($('seed').value) || undefined,
      variations: Number($('variations').value) || 2,
      formats: formatsFromForm(),
      advanced: advancedFromForm()
    })
  }

  $('cancel').onclick = function () { api('/api/cancel', {}).catch(function (e) { toast(e.message) }) }
  $('toast-x').onclick = function () { $('toast').hidden = true }
  $('open-detail').onclick = function () { $('detail').hidden = false }
  $('detail-x').onclick = function () { $('detail').hidden = true }
  $('detail').onclick = function (e) { if (e.target === $('detail')) $('detail').hidden = true }

  // ---------- live events ----------
  function connect () {
    var es = new EventSource('/api/events')
    es.onmessage = function (m) {
      var d
      try { d = JSON.parse(m.data) } catch { return }
      if (d.t === 'job') { st.job = d.job; renderTransport() }
      else if (d.t === 'queue') { st.pending = d.pending; renderTransport(); renderTakes() }
      else if (d.t === 'take') {
        st.takes.unshift(d.take); renderTakes(); renderTransport()
        autoExportTake(d.take)
      }
      else if (d.t === 'failed') { toast(d.error); renderTransport() }
      else if (d.t === 'sfx') {
        st.sfx = Object.assign({}, st.sfx, { busy: d.state === 'running' })
        fxReady()
      }
      else if (d.t === 'library') {
        if (!st.library.some(function (l) { return l.id === d.item.id })) st.library.unshift(d.item)
        renderLibrary()
        if (d.item.kind === 'sfx') renderSounds()
      } else if (d.t === 'library:removed') {
        st.library = st.library.filter(function (l) { return l.id !== d.id })
        if (st.coverSource && st.coverSource.id === d.id) st.coverSource = null
        if (st.songFile && st.songFile.id === d.id) st.songFile = null
        renderLibrary()
        songRowUpdate()
      } else if (d.t === 'guide') {
        st.guide = d.guide
        renderGuide()
      } else if (d.t === 'voices') {
        st.voices = d.voices || []
        renderVoices()
      } else if (d.t === 'take:updated') {
        var at = st.takes.findIndex(function (t) { return t.id === d.take.id })
        if (at >= 0) st.takes[at] = d.take
        renderTakes()
      } else if (d.t === 'take:removed') {
        // A deleted take stops making sound, and loses its cursor and loop.
        var gone = st.takes.find(function (t) { return t.id === d.id })
        var goneWav = gone && ((gone.files || []).find(function (f) { return f.format === 'wav' }) || (gone.files || [])[0])
        if (goneWav && playing === goneWav.file) { audio.pause(); playing = null }
        if (st.range && st.range.takeId === d.id) st.range = null
        if (goneWav && cursor && cursor.file === goneWav.file) cursor = null
        st.takes = st.takes.filter(function (t) { return t.id !== d.id })
        renderTakes(); renderTransport(); renderLibrary()
      }
      else if (d.t === 'ready') {
        st.caps = d.caps; st.writer = d.writer
        if (d.sfx) { st.sfx = Object.assign({}, st.sfx, d.sfx); fxReady() }
        fillStatics(); renderDetail()
      }
      else if (d.t === 'models') { st.models = d.models; fillStatics(); renderDetail(); renderBanner() }
      else if (d.t === 'download') {
        st.download = d.download
        renderDetail()
        if (!d.download.running && !d.download.error) { loadCatalogue(); toast('Models ready.', 'info') }
        if (d.download.error) toast('Download failed. ' + d.download.error)
      }
    }
    es.onerror = function () { setTimeout(connect, 2000) }
  }

  restoreDir()
  wireGuide()
  wireRangeFill()
  wireTips()
  wireAdapt()
  wireCreateVoice()
  setMode('prompt')
  $('seed').value = Math.floor(Math.random() * 1e9)
  api('/api/state').then(function (s) { applyState(s); connect() }).catch(function (e) {
    toast('Could not reach the desk: ' + e.message)
  })
})()
