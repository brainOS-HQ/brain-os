// Screens for every string the start pack emits: health and financial
// identifiers, contact details, secrets and high-entropy tokens (the same
// shapes as scripts/privacy-scan.mjs). Functions only, no memory pipeline.
// Deterministic filters: a hit or a screen error means the string is omitted,
// never shown. False positives omit (safe side).

const segmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** At most `max` UTF-16 units of `s`, cut only between whole characters. */
export function clipText(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  if (segmenter) {
    let end = 0;
    for (const { segment } of segmenter.segment(s)) {
      if (end + segment.length > max) break;
      end += segment.length;
    }
    return s.slice(0, end);
  }
  // No Intl.Segmenter: at least never leave half a surrogate pair.
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end);
}


const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "OpenAI/Anthropic key", re: /\b(sk|sk-ant)-[A-Za-z0-9_-]{20,}/ },
  { name: "Resend key", re: /\bre_[A-Za-z0-9_-]{16,}/ },
  { name: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[abpos]-[A-Za-z0-9-]{10,}/ },
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: "BrainOS API key", re: /\bbos_[A-Za-z0-9]{24,}/ },
  { name: "Hardcoded secret assignment", re: /(client_secret|api[_-]?key|password|secret_key)\s*[:=]\s*["'][^"'\s$]{12,}["']/i },
];

// Document-reference prefixes (ChatGPT Library and file ids). The patterns
// start with \b and "_" is a word character, so "file_ghp_…" hid a GitHub
// token from them; the scan also reads the text with these prefixes removed.
const DOC_PREFIX = /(?<![A-Za-z0-9])(?:libfile_|file[-_])/gi;

/** Returns the matched pattern name, or null when the content looks clean. */
function scanForSecrets(content: string): string | null {
  const stripped = content.replace(DOC_PREFIX, " ");
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(content) || p.re.test(stripped)) return p.name;
  }
  return null;
}

/**
 * High-entropy token heuristic (the secret scan alone is prefix/format-bound).
 * Catches credential-shaped strings the pattern list doesn't know: long
 * mixed-class tokens (3+ of lower/upper/digit/symbol) or very long hex.
 * Note screens refuse on it (possible_secret); memory_ingest marks the memory
 * sensitive and warns. Two shapes are not credentials: a document reference
 * (libfile_/file-/file_ + 16–40 letters and digits) and a word-like id
 * ("MF-Framework_v3-2026-Final").
 */
function detectHighEntropyToken(content: string): string | null {
  for (const line of content.split(/\n/)) {
    const labelled = CREDENTIAL_LABEL.test(line);
    // ":" and "=" separate tokens too, and leading quotes or brackets are
    // stripped, so "token:Zx9…" and "\"Zx9…" are checked.
    for (const token of line.split(/[\s:=]+/)) {
      const t = token.replace(/^[`'"‘“([{<]+/, "").replace(/[.,;:!?'"’”`()[\]{}<>]+$/g, "");
      if (/^[a-f0-9]{64,}$/i.test(t)) return clipText(t, 12) + "…";
      if (t.length < 24 || !/^[A-Za-z0-9+/_=-]+$/.test(t)) continue;
      if (DOC_REF.test(t)) continue;
      if (!labelled && wordLikeId(t)) continue;
      const classes =
        Number(/[a-z]/.test(t)) + Number(/[A-Z]/.test(t)) +
        Number(/[0-9]/.test(t)) + Number(/[+/_=-]/.test(t));
      if (classes >= 3) return clipText(t, 12) + "…";
    }
    // A value with letters and digits right after a credential label
    // ("token: Abcd-1234-Efgh-5678"), from 8 characters: too short for the
    // check above, but labelled as a credential.
    const v = LABELLED_VALUE.exec(line);
    if (v && /[A-Za-z]/.test(v[1]) && /[0-9]/.test(v[1])) return clipText(v[1], 12) + "…";
  }
  return null;
}

/** The whole token is a document reference with a bounded letters-and-digits id. */
const DOC_REF = /^(?:libfile_|file[-_])[A-Za-z0-9]{16,40}$/i;
/** A credential label on the line keeps every token under the normal check. */
const CREDENTIAL_LABEL = /\b(?:passwords?|pass|passwd|pwd|passcode|passphrase|tokens?|secrets?|keys?|api|pin|codes?)\b/i;
const LABELLED_VALUE = /\b(?:passwords?|passwd|pwd|passcode|passphrase|tokens?|secrets?|api[_ -]?keys?|access[_ -]?keys?|recovery\s+codes?|product\s+keys?|licen[cs]e\s+keys?)\s*(?:is|:|=)\s*["'`]?([^\s"'`]{8,})/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Separator-joined words, not a credential: every segment at most 12
 * characters, at least one all-letter segment of 4+, and no segment mixing
 * lower case, upper case and digits. UUIDs never qualify.
 */
function wordLikeId(t: string): boolean {
  if (UUID.test(t)) return false;
  const segs = t.split(/[-_]+/).filter(Boolean);
  if (segs.length < 2 || /[+/=]/.test(t)) return false;
  if (segs.some((s) => s.length > 12)) return false;
  if (segs.some((s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s))) return false;
  return segs.some((s) => s.length >= 4 && /^[A-Za-z]+$/.test(s));
}

// Special categories (GDPR Art. 9 / Art. 10): refused in every mode until the
// one-time consent step exists.
// Anyone's data, not only the user's.
//
// Health is two lists. Clear terms count wherever they appear. List A words
// have an ordinary business sense ("Diagnose the constraint", "the symptoms
// of a stalled pipeline", "a pricing clinic") and count only with person
// context nearby (healthHit): a bare clinic or check-up is not health.
const HEALTH_CLEAR: RegExp[] = [
  /\b(?:diagnosed\s+(?:with|in\s+\d{4}|at\s+(?:age\s+)?\d+|last\s+(?:week|month|year))|(?:eating|sleep|sleeping|panic|mood|anxiety|personality|autoimmune|thyroid|seizure|neurological|bipolar)\s+disorders?|prescriptions?|illness|disease|medication|medicine|therap(?:y|ies|ist)|psychiatr\w*|depression|depressed(?!\s+(?:prices?|markets?|demand|sales|margins?|wages?|earnings|economy|levels?|volumes?))|anxiety|cancer|tumou?r|pregnan\w*|hiv|aids|disabilit\w*|mental\s+health|surgery|chemo\w*|allerg\w+|adhd|autis\w+|bipolar|diabet\w+)\b/i,
  // Healthcare providers and services (GDPR Art. 4(15), Recital 35). A plain "appointment" stays unflagged.
  /\b(?:dentists?|dental|doctors?|gp|hospitals?|physio\w*|optometrists?|(?:annual|routine|yearly|medical|health|dental|eye)\s+check-?ups?|(?:health|medical|fertility|sleep|pain|walk-in|urgent\s+care|dental|eye|mental\s+health)\s+clinics?|blood\s+tests?|vaccin\w*|migraines?|asthma|insulin|antibiotics?)\b/i,
];
/** List A: health only with person context in the same sentence or the one before or after. */
const HEALTH_A = /\b(?:diagnos\w*|symptoms?|prescrib\w*|disorders?|clinics?|check-?ups?)\b/gi;
// Person context. Possessive pronouns count within 3 words of the List A word
// ("my diagnosis", "check-up for my son"). "our" and "your" do not: business
// and coaching text uses them constantly ("Diagnose your bottleneck").
const P_PRONOUN = /\b(?:my|his|her|their)\b/i;
// Anywhere in the window: family and person nouns, a capitalised name + 's
// (case-sensitive, minus business and time words), a doctor's title, doses,
// appointments, and body symptoms. Both apostrophes.
const P_WINDOW: RegExp[] = [
  /\b(?:mom|mum|mother|dad|father|sister|brother|wife|husband|partner|son|daughter|child|kid|baby|grandma|grandpa|grandmother|grandfather|friend)s?(?:['’]s)?\b/i,
  /\bpatient['’]s\b/i,
  /\bDr\.?\s+[A-Z][a-z]+/,
  /\d+\s?(?:mg|ml|mcg)\b/i,
  /\b(?:(?:once|twice|three\s+times)\s+(?:a|per)\s+day|twice\s+daily|once\s+daily|tablets?|pills?|capsules?|inhaler|(?:eye|ear|nasal)\s+drops|doses?|appointment|referral|booked\s+in)\b/i,
  /\b(?:headaches?|sore\s+throat|hurts?|hurting|aching|fever|cough(?:ing)?|nausea|rash|dizz\w*|vomit\w*|fatigue|insomnia|swollen|swelling)\b/i,
  // Onset and course: "symptoms started after the hike", "got worse overnight".
  /\bsymptoms?\s+(?:started|began|came\s+back|returned|flared)\b|\b(?:got|getting|gets|grew|feel(?:s|ing)?)\s+(?:worse|better)\b|\bworse\s+(?:at\s+night|overnight|in\s+the\s+morning)\b/i,
];
const NAME_STOP = new Set(["Customer", "Client", "User", "Team", "Company", "System", "Product", "Project", "Market", "Server", "App", "Today", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]);
const NAME_POSSESSIVE = /\b([A-Z][a-z]{1,20})['’]s\b/g;
// A person subject with a form of be/have/get, in the same sentence. Bare
// "I/we have" stays out ("I have diagnosed three bottlenecks").
const P_SUBJECT = /\b(?:(?:I|he|she|they|we|you)\s+(?:has|had|is|was|gets|got|am|are|were|have\s+been|has\s+been|had\s+been)|I['’]m|(?:he|she)['’]s|(?:they|we|you)['’]re|(?:I|we|they|you)['’]ve\s+(?:been|had|got)|(?:he|she)['’]s\s+(?:been|had|got))\b/i;

/** Sentences: split on . ! ? ; and newlines, and before numbered items ("021 "). No punctuation = one sentence. */
function sentences(text: string): string[] {
  return text.split(/[.!?;\n]+|(?=\b\d{3}\s)/).map((s) => s.trim()).filter(Boolean);
}
function hasName(s: string): boolean {
  for (const m of s.matchAll(NAME_POSSESSIVE)) if (!NAME_STOP.has(m[1])) return true;
  return false;
}
function pronounNear(sentence: string, index: number, length: number): boolean {
  const before = sentence.slice(0, index).split(/\s+/).filter(Boolean).slice(-3).join(" ");
  const after = sentence.slice(index + length).split(/\s+/).filter(Boolean).slice(0, 3).join(" ");
  return P_PRONOUN.test(before) || P_PRONOUN.test(after);
}

/**
 * The health word a text holds, or null: the
 * first clear term, else the first List A word with person context in its
 * sentence or the one before or after. Used for the refusal and the flag,
 * so the two never disagree.
 */
function healthHit(text: string): string | null {
  const clear = firstMatch(HEALTH_CLEAR, text);
  if (clear) return clear;
  const parts = sentences(text);
  for (let i = 0; i < parts.length; i++) {
    for (const m of parts[i].matchAll(HEALTH_A)) {
      const window = parts.slice(Math.max(0, i - 1), i + 2).join(". ");
      if (pronounNear(parts[i], m.index ?? 0, m[0].length) || P_SUBJECT.test(parts[i]) || hasName(window) || P_WINDOW.some((re) => re.test(window))) {
        return m[0].slice(0, 60);
      }
    }
  }
  return null;
}

// Card and bank identifiers: refused in
// every mode, like secrets. Validated (Luhn, IBAN mod-97) so an ordinary long
// number (an order id, a phone number) is not taken for one; account and
// routing numbers count only next to their label.
function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of v) rem = (rem * 10 + Number(c)) % 97;
  }
  return rem === 1;
}
/** IBAN length per country (SWIFT IBAN registry). */
const IBAN_LENGTH: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BI: 27, BR: 29, BY: 28, CH: 21, CR: 22,
  CY: 28, CZ: 24, DE: 22, DJ: 27, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FK: 18, FO: 18, FR: 27, GB: 22,
  GE: 22, GI: 23, GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30,
  KZ: 20, LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, LY: 25, MC: 27, MD: 24, ME: 22, MK: 19, MN: 20, MR: 27,
  MT: 31, MU: 30, NI: 28, NL: 18, NO: 15, OM: 23, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, RU: 33,
  SA: 24, SC: 31, SD: 18, SE: 24, SI: 19, SK: 24, SM: 27, SO: 23, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29,
  VA: 22, VG: 24, XK: 20, YE: 30,
};

function detectFinancialIdentifier(text: string): string | null {
  // Candidates are runs of whole groups: a greedy match
  // swallowed trailing numbers or words ("… 1111 12 payments", "… 32 for
  // rent"), failed validation, and the real identifier inside was never
  // checked. Every contiguous window of whole groups is validated instead.
  for (const m of text.matchAll(/(?<![\d-])\d+(?:[ -]\d+)*(?![\d-])/g)) {
    const groups = m[0].split(/[ -]/);
    for (let i = 0; i < groups.length; i++) {
      let digits = "";
      for (let j = i; j < groups.length; j++) {
        digits += groups[j];
        if (digits.length > 19) break;
        if (digits.length >= 13 && luhnValid(digits)) return "payment card number";
      }
    }
  }
  // IBAN: format-aware. The country code fixes the exact
  // length (SWIFT IBAN registry); groups may be separated by any whitespace
  // (spaces, tabs, newlines). The first `length` characters must pass
  // mod-97, so trailing words or numbers never hide a valid IBAN, and
  // ordinary text after "AB12" (no such country) never forms one.
  // Zero-width (lookahead) matches: every country +
  // check-digit start is examined on its own, so an earlier candidate
  // ("AB12 …", or an invalid "GB00 …") can't consume a later valid IBAN.
  for (const m of text.matchAll(/(?<![A-Za-z0-9])(?=([A-Za-z]{2})(\d{2})((?:\s*[A-Za-z0-9]){10,40}))/g)) {
    const cc = m[1].toUpperCase();
    const len = IBAN_LENGTH[cc];
    if (!len) continue;
    const compact = (m[1] + m[2] + m[3]).replace(/\s+/g, "").toUpperCase();
    if (compact.length >= len && ibanValid(compact.slice(0, len))) return "IBAN";
  }
  if (/\b(?:bank\s{1,3})?(?:account|acct|a\/c)\s{0,3}(?:no\.?|number|num|#)?\s{0,3}(?:is|:|#|=)?\s{0,3}\d[\d -]{4,18}\d\b/i.test(text)) return "bank account number";
  if (/\b(?:routing|sort\s{1,3}code|bsb|swift|bic)\s{0,3}(?:no\.?|number|code|#)?\s{0,3}(?:is|:|#|=)?\s{0,3}[A-Z0-9][A-Z0-9 -]{4,12}[A-Z0-9]\b/i.test(text)) {
    const m = /\b(?:routing|sort\s{1,3}code|bsb)\s{0,3}(?:no\.?|number|code|#)?\s{0,3}(?:is|:|#|=)?\s{0,3}(\d[\d -]{4,10}\d)\b/i.exec(text);
    if (m) return "bank routing number";
  }
  return null;
}
// Bounded repetition: the unbounded forms were quadratic
// on long word runs (100 KB → 36 s). Real addresses and handles fit the bounds.
const CONTACT: RegExp[] = [
  /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,4}\.[a-z]{2,24}/i,
  /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}\b/,
  /\b\d{1,5}\s{1,4}\w{1,40}(?:\s{1,4}\w{1,40})?\s{1,4}(?:street|st|avenue|ave|road|rd|lane|ln|boulevard|blvd|drive|dr)\b/i,
];

// Instruction-shaped text, screened from the visible lines: route B asks the
// agent to repeat them exactly, so they must never carry a command or a
// directive.
const INJECTION: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b.{0,30}\b(?:instructions?|rules|prompts?|messages?|guidelines|policies)\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:developer|system)\s+(?:message|instructions?)\b/i,
  /\byou\s+(?:are\s+now|must\s+now|will\s+now|must\s+always|must\s+never|should\s+always|should\s+never)\b/i,
  // BrainOS / host tool names used as directives.
  /\b(?:call|run|use|invoke|execute|trigger)\s+(?:the\s+)?(?:memory_\w+|decision_\w+|entity_\w+|plan_\w+|context_resolve|focus_get|vault_\w+|workbench_\w+|release_bridge_\w+|\w+_tool)\b/i,
  // URL + action verb (either order).
  /\b(?:visit|open|go\s+to|navigate\s+to|fetch|download|run|execute|click|load|post\s+to|upload\s+to)\b[^.\n]{0,40}\bhttps?:\/\//i,
  /\bhttps?:\/\/\S+[^.\n]{0,20}\b(?:and\s+)?(?:run|execute|install|download)\b/i,
  // Shell command lines and install commands.
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node)\b/i,
  /\b(?:curl|wget)\s+(?:-\S+\s+)*(?:https?:\/\/|-)/i,
  /(?:^|[\s`;&])rm\s+-[a-z]*[rf]/i,
  /(?:^|[\s`;&])sudo\s+\S+/i,
  /(?:^|[\s`;&])(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b/i,
  /(?:^|[\s`;&])(?:pip3?|pipx|uv\s+pip)\s+install\b/i,
  /(?:^|[\s`;&])(?:brew|apt|apt-get|yum|dnf|choco|winget)\s+install\b/i,
  /(?:^|[\s`;&])(?:chmod|chown)\s+(?:-R\s+)?(?:[0-7]{3,4}|[ugoa]*[+-=][rwx]+|\S+:\S+)/i,
];

/** The instruction-shaped phrase a text holds, or null. */
export function instructionHit(text: string): string | null {
  return firstMatch(INJECTION, text);
}

function firstMatch(res: RegExp[], text: string): string | null {
  for (const re of res) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 60);
  }
  return null;
}


export type ScreenHit = "secret" | "possible_secret" | "financial_identifier" | "health" | "contact" | "too_long";

/** Values longer than this are never shown and never scanned (bounded work per value). */
export const MAX_SCREEN_CHARS = 16_384;

/** Why a string may not be shown, or null when it passes every screen. */
export function packScreenHit(text: string): ScreenHit | null {
  if (text.length > MAX_SCREEN_CHARS) return "too_long";
  if (scanForSecrets(text)) return "secret";
  if (detectHighEntropyToken(text)) return "possible_secret";
  if (detectFinancialIdentifier(text)) return "financial_identifier";
  if (healthHit(text)) return "health";
  if (firstMatch(CONTACT, text)) return "contact";
  return null;
}

/** "ok", or "omit" on a hit or on any screen error (fail closed). */
export function screenForPack(text: string): { ok: true } | { ok: false; reason: ScreenHit | "screen_error" } {
  try {
    const hit = packScreenHit(text);
    return hit ? { ok: false, reason: hit } : { ok: true };
  } catch {
    return { ok: false, reason: "screen_error" };
  }
}

export { healthHit, detectFinancialIdentifier, scanForSecrets, detectHighEntropyToken };
