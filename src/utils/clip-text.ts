// Cutting user text to a length without breaking a character.
// `s.slice(0, n)` counts UTF-16 units, so it can cut an emoji in
// half (a lone surrogate, shown as "�") or split a flag, a skin tone or a
// family emoji into pieces. These helpers cut on whole user-perceived
// characters (grapheme clusters) and never return more than `max` UTF-16
// units, so every existing length limit still holds.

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

/**
 * `s` if it fits in `max` units, else the start of it plus `ellipsis`, the
 * whole result still within `max` units. When the limit is too small to hold
 * the ellipsis at all, the text is cut without one (never longer than `max`).
 */
export function clipWithEllipsis(s: string, max: number, ellipsis = "…"): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  if (ellipsis.length >= max) return clipText(s, max);
  return clipText(s, max - ellipsis.length) + ellipsis;
}
