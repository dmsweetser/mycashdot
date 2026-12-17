'use strict';

/* voice-parse.js — round 30: turn a spoken sentence into a DRAFT
   one-time entry. Pure rules, no model, no guessing: whatever the
   rules can't pin down comes back null and the form keeps its own
   default, so the person can fix it by hand before anything saves.
   An amount is NEVER invented — no amount-shaped words, no amount.

   parseVoiceTranscript(text, todayISO) -> {
     description: string|null,   // cleaned-up "what it was"
     amount:      number|null,   // always positive; direction is apart
     direction:   'in'|'out'|null,
     dateISO:     'YYYY-MM-DD',  // defaults to today
     transcript:  string,        // the words, untouched
   }
   voiceSummary(draft, todayISO) -> the plain "I heard: …" line.

   Loads as a classic script (window.VoiceParse) and under Node
   (module.exports) so the test suite can drive the same code. */

const MONTH_NAMES = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3,
  april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7,
  august: 8, aug: 8, september: 9, sept: 9, sep: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};
const WEEKDAY_NAMES = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
};
const SMALL_NUMBERS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ---- date helpers: plain Y/M/D math, no clock, no timezone ------- */
function isoParts(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return { y, m, d };
}
function partsIso(y, m, d) {
  const p = (x) => String(x).padStart(2, '0');
  return `${y}-${p(m)}-${p(d)}`;
}
function addDays(iso, n) {
  const { y, m, d } = isoParts(iso);
  const t = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return partsIso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
function weekdayOf(iso) {
  const { y, m, d } = isoParts(iso);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function daysBetween(a, b) { // b - a, in whole days
  const pa = isoParts(a); const pb = isoParts(b);
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

/* "forty five" / "one hundred and twenty" -> 245-style values.
   Returns null when any token is not a number word. */
function wordsToNumber(tokens) {
  let total = 0;
  let current = 0;
  let seen = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === 'and') continue;
    if (tok === 'a' || tok === 'an') {
      // "a hundred" is 100; a stray "a" before other words is not.
      if (tokens[i + 1] === 'hundred' || tokens[i + 1] === 'thousand') { current += 1; seen = true; }
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SMALL_NUMBERS, tok)) {
      current += SMALL_NUMBERS[tok];
      seen = true;
    } else if (tok === 'hundred') {
      current = (current || 1) * 100;
      seen = true;
    } else if (tok === 'thousand') {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

function parseVoiceTranscript(text, todayISO) {
  const transcript = String(text || '');
  const draft = { description: null, amount: null, direction: null, dateISO: todayISO, transcript };

  /* Normalised working copy: lowercase, punctuation to spaces
     (keeping $ . , inside numbers and / in dates), single spaces. */
  let work = ` ${transcript.toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9$.,/\s-]/g, ' ')
    .replace(/\s+/g, ' ')} `;
  // Hyphenated number words ("forty-five") become two tokens.
  work = work.replace(/([a-z])-([a-z])/g, '$1 $2');

  const cut = (match) => { // remove a matched span from the working copy
    if (!match) return null;
    work = `${work.slice(0, match.index)} ${work.slice(match.index + match[0].length)}`;
    return match;
  };

  /* ---------------- date ---------------- */
  let m;
  if ((m = cut(work.match(/\b(yesterday|today|tomorrow)\b/)))) {
    draft.dateISO = m[1] === 'yesterday' ? addDays(todayISO, -1)
      : m[1] === 'tomorrow' ? addDays(todayISO, 1) : todayISO;
  } else if ((m = cut(work.match(new RegExp(`\\b(${Object.keys(MONTH_NAMES).join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`))))) {
    draft.dateISO = monthDayISO(MONTH_NAMES[m[1]], Number(m[2]), todayISO);
  } else if ((m = cut(work.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${Object.keys(MONTH_NAMES).join('|')})\\b`))))) {
    draft.dateISO = monthDayISO(MONTH_NAMES[m[2]], Number(m[1]), todayISO);
  } else if ((m = cut(work.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/)))) {
    const yr = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
    draft.dateISO = yr
      ? partsIso(yr, Number(m[1]), Number(m[2]))
      : monthDayISO(Number(m[1]), Number(m[2]), todayISO);
  } else if ((m = cut(work.match(/\b(last|next|this)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/)))) {
    draft.dateISO = weekdayISO(WEEKDAY_NAMES[m[2]], m[1] || '', todayISO);
  } else if ((m = cut(work.match(/\bon the (\d{1,2})(?:st|nd|rd|th)?\b/)))) {
    // "on the 20th": this month; step back a month if it lands far ahead.
    const { y, mo } = { y: isoParts(todayISO).y, mo: isoParts(todayISO).m };
    let iso = partsIso(y, mo, Number(m[1]));
    if (daysBetween(todayISO, iso) > 14) {
      const prev = new Date(Date.UTC(y, mo - 2, 1));
      iso = partsIso(prev.getUTCFullYear(), prev.getUTCMonth() + 1, Number(m[1]));
    }
    draft.dateISO = iso;
  }

  /* ---------------- amount ---------------- */
  // Direction cues are read from this snapshot: cutting the amount
  // span out first could take a cue word with it ("got 50 bucks"
  // loses its "got"), and the cues are word-shaped, never digits.
  const cueCopy = work;
  draft.amount = extractAmount(work, (match) => cut(match));

  /* ---------------- direction ---------------- */
  draft.direction = extractDirection(cueCopy, draft.amount != null);

  /* ---------------- description ---------------- */
  draft.description = cleanDescription(work);

  return draft;
}

/* A month/day with no year: this year, unless that lands more than
   ~6 months away, in which case the nearer year wins — "December 20"
   said on January 3 means last month, not next December. */
function monthDayISO(month, day, todayISO) {
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return todayISO;
  const { y } = isoParts(todayISO);
  let iso = partsIso(y, month, day);
  const gap = daysBetween(todayISO, iso);
  if (gap > 183) iso = partsIso(y - 1, month, day);
  else if (gap < -183) iso = partsIso(y + 1, month, day);
  return iso;
}

/* Weekday rules (documented in the tests): a bare weekday or "on
   Friday" names the most recent one, today included — you usually
   record money after it moved. "last Friday" is strictly before
   today. "this Friday" is the coming one, today included; "next
   Friday" is the one after that. */
function weekdayISO(target, qualifier, todayISO) {
  const todayWd = weekdayOf(todayISO);
  const back = (todayWd - target + 7) % 7; // days since the most recent one
  const fwd = (target - todayWd + 7) % 7; // days until the coming one
  if (qualifier === 'last') return addDays(todayISO, back === 0 ? -7 : -back);
  if (qualifier === 'this') return addDays(todayISO, fwd);
  if (qualifier === 'next') return addDays(todayISO, fwd + 7);
  return addDays(todayISO, -back);
}

function saneAmount(n) {
  return Number.isFinite(n) && n > 0 && n < 10000000 ? Math.round(n * 100) / 100 : null;
}

const NUM_WORD = `(?:${[...Object.keys(SMALL_NUMBERS), 'hundred', 'thousand', 'and', 'a', 'an'].join('|')})`;
const WORD_RUN = `${NUM_WORD}(?:\\s+${NUM_WORD})*`;
const WORD_COMBO_RE = new RegExp(`\\b(${WORD_RUN})\\s+dollars?\\s+and\\s+(${WORD_RUN})\\s+cents?\\b`);
const WORD_UNIT_RE = new RegExp(`\\b(${WORD_RUN})\\s+(?:dollars?|bucks|usd)\\b`);

/* Amount hunt, most-explicit first. `cut` removes the winning span
   from the working copy so its digits can't leak into the
   description. The spans are kept TIGHT — just the number and its
   unit — so the words around the money ("the electric bill") stay
   in the description. Returns null when nothing amount-shaped is
   said: an amount is never invented. */
function extractAmount(work, cut) {
  let m;
  // "$45.50" / "$1,200"
  if ((m = work.match(/\$\s*(\d[\d,]*(?:\.\d{1,2})?)/))) {
    cut(m);
    return saneAmount(Number(m[1].replace(/,/g, '')));
  }
  // "45 dollars and 50 cents" (digits)
  if ((m = work.match(/(\d[\d,]*(?:\.\d{1,2})?)\s+dollars?\s+and\s+(\d{1,2})\s+cents?\b/))) {
    cut(m);
    return saneAmount(Number(m[1].replace(/,/g, '')) + Number(m[2]) / 100);
  }
  // "forty five dollars and fifty cents" (words)
  if ((m = work.match(WORD_COMBO_RE))) {
    const d = wordsToNumber(m[1].trim().split(/\s+/));
    const c = wordsToNumber(m[2].trim().split(/\s+/));
    if (d != null && c != null && c < 100) { cut(m); return saneAmount(d + c / 100); }
  }
  // "45 dollars" (digits + unit)
  if ((m = work.match(/(\d[\d,]*(?:\.\d{1,2})?)\s*(?:dollars?|bucks|usd)\b/))) {
    cut(m);
    return saneAmount(Number(m[1].replace(/,/g, '')));
  }
  // "forty five bucks" (number words + unit)
  if ((m = work.match(WORD_UNIT_RE))) {
    const v = wordsToNumber(m[1].trim().split(/\s+/));
    if (v != null) { cut(m); return saneAmount(v); }
  }
  // "50 cents" on its own
  if ((m = work.match(/\b(\d{1,2})\s*cents?\b/))) {
    cut(m);
    return saneAmount(Number(m[1]) / 100);
  }
  // a number right after "for" — "bought 2 pizzas for 20"
  if ((m = work.match(/\bfor\s+(\d[\d,]*(?:\.\d{1,2})?)\b/))) {
    cut(m);
    return saneAmount(Number(m[1].replace(/,/g, '')));
  }
  // the ONLY number left standing — "spent 45 on groceries"
  const numbers = work.match(/\d[\d,]*(?:\.\d{1,2})?/g) || [];
  if (numbers.length === 1) {
    cut(work.match(/\d[\d,]*(?:\.\d{1,2})?/));
    return saneAmount(Number(numbers[0].replace(/,/g, '')));
  }
  return null;
}

/* Direction cues. Money-in phrases win over money-out ones, so
   "got paid" is income even though it contains "paid". "got" only
   counts as income when an amount rides along with a for/from —
   "got groceries from the store" is not income. */
function extractDirection(work, hasAmount) {
  const has = (re) => re.test(work);
  if (has(/\b(got paid|was paid|get paid|getting paid)\b/)) return 'in';
  if (has(/\b(received|receive|sold|earned|earn|deposited|deposit|refund|paycheck|reimbursed|income)\b/)) return 'in';
  if (hasAmount && has(/\bgot\b[^$]*\b(for|from)\b/)) return 'in';
  if (has(/\b(spent|spend|paid|pay|bought|buy|purchased|purchase|cost|charged|withdrew|withdrawal|tipped|donated|gave)\b/)) return 'out';
  return null;
}

/* What's left after the date, amount, and cue words are lifted
   out is the description. Cue verbs and glue words are stripped;
   if nothing real remains, the description is null — never filled
   in from imagination. */
function cleanDescription(work) {
  let s = ` ${work} `;
  const cues = [
    'got paid', 'was paid', 'get paid', 'spent', 'spend', 'paid', 'pay',
    'bought', 'buy', 'purchased', 'purchase', 'received', 'receive',
    'sold', 'earned', 'earn', 'deposited', 'deposit', 'cost', 'charged',
    'withdrew', 'gave', 'got',
  ];
  for (const cue of cues) s = s.replace(new RegExp(`\\b${cue}\\b`, 'g'), ' ');
  s = s.replace(/\$/g, ' ').replace(/\b(um|uh|like)\b/g, ' ').replace(/\s+/g, ' ').trim();
  // Interior glue: "a refund of 30 from the store" -> "a refund the store".
  // (Twice: one pass can eat the space the next glue word needed.)
  s = s.replace(/\s+(of|from|at)\s+/g, ' ').replace(/\s+(of|from|at)\s+/g, ' ');
  const glue = new Set(['on', 'at', 'for', 'from', 'the', 'a', 'an', 'to', 'into', 'of', 'my', 'this', 'that', 'it', 'i']);
  const words = s.split(' ').filter(Boolean);
  while (words.length && glue.has(words[0])) words.shift();
  while (words.length && glue.has(words[words.length - 1])) words.pop();
  if (!words.length) return null;
  const desc = words.join(' ').slice(0, 120).trim();
  if (!desc) return null;
  return desc.charAt(0).toUpperCase() + desc.slice(1);
}

/* The "I heard: …" line, built from the draft exactly as it will
   land in the form — so what you read is what gets added. */
function voiceSummary(draft, todayISO) {
  const money = draft.amount != null
    ? `$${Number.isInteger(draft.amount) ? draft.amount.toLocaleString('en-US') : draft.amount.toFixed(2)}`
    : null;
  const verb = draft.direction === 'in' ? 'Received' : 'Spent';
  const when = draft.dateISO === todayISO ? 'today'
    : draft.dateISO === addDays(todayISO, -1) ? 'yesterday'
    : draft.dateISO === addDays(todayISO, 1) ? 'tomorrow'
    : `on ${shortDay(draft.dateISO)}`;
  let line = 'I heard: ';
  line += money ? `${verb} ${money}` : 'An entry with no amount yet';
  if (draft.description) line += ` — ${draft.description}`;
  line += ` — ${when}.`;
  if (!money) line += ' I couldn\'t pick out an amount, so add it by hand.';
  if (!draft.description) line += ' I couldn\'t pick out a description, so add one by hand.';
  return line;
}

function shortDay(iso) {
  const { y, m, d } = isoParts(iso);
  return `${WEEKDAY_SHORT[weekdayOf(iso)]}, ${MONTH_SHORT[m - 1]} ${d}, ${y}`;
}

const VoiceParse = { parseVoiceTranscript, voiceSummary };
if (typeof module !== 'undefined' && module.exports) module.exports = VoiceParse;
if (typeof window !== 'undefined') window.VoiceParse = VoiceParse;
