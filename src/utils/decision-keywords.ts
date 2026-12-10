// Keyword topic matcher for decision_check. Pure: no storage, no I/O, no
// imports. Tests: tests/decision-keywords.mjs.
//
// It decides whether a proposed action is about the same thing as an active
// decision when no embeddings are available (and as a floor when they are).
// A match is only ever a caution, never a conflict: the caller routes these to
// its topic cautions and never to the layers that can be promoted to conflict.

/** Most topic matches one check returns; the rest are counted, not shown. */
export const TOPIC_CAP = 3;

/** A decision with at most this many topic words of its own counts as short. */
export const SHORT_DECISION_WORDS = 10;

// Function words (copied from 0.12.0 src/utils/decision-search.ts).
const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "had", "her", "was", "one", "our",
  "out", "has", "have", "this", "that", "with", "from", "they", "them", "then", "than", "there", "their",
  "what", "when", "where", "which", "who", "why", "how", "about", "into", "over", "under", "again", "also",
  "just", "only", "some", "such", "very", "will", "would", "should", "could", "does", "did", "done", "been",
  "being", "were", "your", "yours", "its", "his", "she", "him", "these", "those", "here", "each", "both",
  "more", "most", "other", "same", "own", "too", "now", "use", "used", "using", "via", "per", "decided",
  "decision", "decisions", "we", "our", "ours", "let", "lets", "make", "made", "want", "need",
]);

// Words that never count toward a match: action verbs, direction and
// sequence words, filler nouns and adjectives, and shouted instruction words.
// Inflected forms are listed where the stemmer's 4-letter floor keeps them.
const GENERIC = new Set(`
add adds added adding fix fixes fixed fixing update updates updated updating run runs running ran
build builds built building ship ships shipped shipping start starts started starting begin begins began beginning
work works worked working create creates created creating write writes wrote written writing
remove removes removed removing change changes changed changing set sets setting get gets got getting
put puts putting keep keeps kept keeping move moves moved moving check checks checked checking
plan plans planned planning implement implements implemented implementing implementation make makes making
test tests tested testing enable enables enabled disable disables disabled allow allows allowed
open opens opened close closes closed show shows showed shown try tries tried increase increases increased
decrease decreases decreased clean cleans cleaned cleanup define defines defined go goes going
first next last now today later after before until till once still
new old step steps page pages thing things item items part parts way ways time times
basic simple small big good better best real full main focused all every
must never always stop todo please
`.trim().split(/\s+/));

// Two-letter capitals that are words, not acronyms worth matching on.
const CAPS_DENY = new Set(["OK", "IT", "US", "NO", "AI", "ID", "PR", "CI"]);

// A decision that puts work off. Ranks higher; never matches on its own.
const DEFERRAL = /\b(postpone[sd]?|postponing|defer(?:s|red|ring)?|delay(?:s|ed|ing)?|hold(?:s|ing)? off|put(?:s|ting)? off|park(?:s|ed|ing)?|not now)\b/i;

// Words that start a condition ("until the 1.0 launch").
const CONDITION_WORDS = new Set(["until", "till", "after", "once", "before", "when"]);

/**
 * Stem of a lower-case word. Rules are tried in order; the first whose suffix
 * matches AND leaves enough letters fires, and no later suffix rule runs. The
 * floor is 4 letters, except that "-es" after x/z/ch/sh and the plain "-s" of
 * a 4-letter word may leave 3 (boxes → box; PDFs, APIs, CSVs, docs, keys →
 * pdf, api, csv, doc, key). Then a trailing "e" is dropped if 4+ letters remain.
 */
export function stem(word: string): string {
  let w = word;
  const rules: Array<[RegExp, (s: string) => string, number]> = [
    [/ies$/, (s) => s.slice(0, -3) + "y", 4],
    [/sses$/, (s) => s.slice(0, -2), 4],
    [/(x|z|ch|sh)es$/, (s) => s.slice(0, -2), 3],
    [/ing$/, (s) => s.slice(0, -3), 4],
    [/ed$/, (s) => s.slice(0, -2), 4],
    // A 4-letter word's plain "-s" (not "ss") strips to 3 letters.
    [/^.{2}[^s]s$/, (s) => s.slice(0, -1), 3],
    // Otherwise a plain "-s" never strips after ss, us or is (class, status, analysis).
    [/(?<![siu])s$/, (s) => s.slice(0, -1), 4],
  ];
  for (const [re, cut, floor] of rules) {
    if (!re.test(w)) continue;
    const out = cut(w);
    if (out.length >= floor) { w = out; break; }
  }
  if (w.endsWith("e") && w.length - 1 >= 4) w = w.slice(0, -1);
  return w;
}

function isNoise(lower: string, stemmed: string): boolean {
  return STOPWORDS.has(lower) || STOPWORDS.has(stemmed) || GENERIC.has(lower) || GENERIC.has(stemmed);
}

/** One raw word → its topic token, or null when it never counts. */
function token(raw: string): string | null {
  if (!raw) return null;
  // Two-letter capitals (SSO is 3 letters and handled below): DB, UI, QA.
  if (raw.length === 2) {
    if (/^\p{Lu}{2}$/u.test(raw) && !CAPS_DENY.has(raw)) return raw.toLowerCase();
    return null;
  }
  const lower = raw.toLowerCase();
  if (lower.length < 3 || /^\p{N}+$/u.test(lower)) return null;
  const s = stem(lower);
  return isNoise(lower, s) ? null : s;
}

const splitWords = (text: string): string[] => String(text ?? "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Topic tokens of a text (deduplicated, in first-seen order). */
export function topicTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of splitWords(text)) {
    const t = token(raw);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * The object part of a clause: the text before its first condition word, but
 * only when at least 2 topic words come before it; otherwise the whole text
 * ("Until the format is stable, postpone CSV export" keeps everything).
 */
export function objectTokens(text: string): string[] {
  const words = splitWords(text);
  const cut = words.findIndex((w) => CONDITION_WORDS.has(w.toLowerCase()));
  if (cut > 0) {
    const before = topicTokens(words.slice(0, cut).join(" "));
    if (before.length >= 2) return before;
  }
  return topicTokens(words.join(" "));
}

export interface TopicDecision {
  id: string;
  decision: string;
  chosen_direction?: string | null;
  alternatives?: Array<{ option: string }> | null;
}

export interface TopicMatch {
  id: string;
  score: number;
  /** Topic words the action and the decision share. */
  shared: string[];
  /** Whether the decision puts work off (postpone, defer, hold off…). */
  deferral: boolean;
}

/**
 * Decisions the action is about, best first. `decisions` are the active
 * decisions being checked; rarity is measured among them.
 */
export function matchTopics(action: string, decisions: TopicDecision[]): TopicMatch[] {
  const n = decisions.length;
  if (n === 0) return [];
  const actionTokens = new Set(topicTokens(action));
  if (actionTokens.size === 0) return [];

  const perDecision = decisions.map((d) => {
    const own = objectTokens(d.decision);
    const topic = new Set([
      ...own,
      ...objectTokens(d.chosen_direction ?? ""),
      ...(d.alternatives ?? []).flatMap((a) => topicTokens(a.option)),
    ]);
    return { d, own: new Set(own), topic };
  });

  const df = new Map<string, number>();
  for (const { topic } of perDecision) for (const t of topic) df.set(t, (df.get(t) ?? 0) + 1);
  const rareMax = Math.max(1, Math.floor(n * 0.01));
  const uncommonMax = Math.max(1, Math.floor(n * 0.1));
  const rare = (t: string) => (df.get(t) ?? 0) <= rareMax;
  const uncommon = (t: string) => (df.get(t) ?? 0) <= uncommonMax;

  const out: TopicMatch[] = [];
  perDecision.forEach(({ d, own, topic }) => {
    const shared = [...topic].filter((t) => actionTokens.has(t));
    if (shared.length === 0) return;
    const rareShared = shared.filter(rare);
    const sharedOwn = shared.filter((t) => own.has(t));
    const deferral = DEFERRAL.test(`${d.decision} ${d.chosen_direction ?? ""}`);
    const rareOwn = rareShared.filter((t) => own.has(t));
    const short = own.size <= SHORT_DECISION_WORDS;
    const match = short
      ? // A short decision (the demo's "Postpone CSV export until after the 1.0 launch"):
        // two shared words with one rare in this store; three shared words, two
        // of its own and one of those uncommon; one rare word of its own text;
        // or it puts work off and two words of its own text are shared (a
        // subject decided on more than once is not rare, but is still put off).
        (shared.length >= 2 && rareShared.length >= 1) ||
        (shared.length >= 3 && sharedOwn.length >= 2 && sharedOwn.some(uncommon)) ||
        rareOwn.length >= 1 ||
        (deferral && sharedOwn.length >= 2)
      : // A long decision has so many words that one rare word plus common ones
        // match almost any action. It needs two rare shared words, one rare
        // word of its own text among three of its own, or four of its own
        // words; a long deferral needs two of its own words, one of them rare.
        rareShared.length >= 2 ||
        (rareOwn.length >= 1 && sharedOwn.length >= 3) ||
        // Four words of its own text: the action restates the decision.
        sharedOwn.length >= 4 ||
        (deferral && sharedOwn.length >= 2 && rareOwn.length >= 1);
    if (!match) return;
    out.push({ id: d.id, score: shared.length + 2 * rareShared.length + (deferral ? 2 : 0), shared, deferral });
  });
  // Ties break by id, so every store gives the same order whatever order it
  // returns decisions in.
  out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}
