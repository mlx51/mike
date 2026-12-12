const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Text from a sandbox or a model, as a stored event can keep it. PostgreSQL
 * text holds no NUL and jsonb refuses a lone surrogate: either one in an
 * event makes the database reject the whole message it is stored with.
 */
export function storableText(text: string): string {
  return text.replace(/\u0000/g, "").replace(LONE_SURROGATE, "�");
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;

/** At most the first `max` UTF-16 units of `text`, never ending inside a surrogate pair. */
export function headOf(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max > 0 && isHigh(text.charCodeAt(max - 1)) ? max - 1 : max);
}

/** At most the last `max` UTF-16 units of `text`, never starting inside a surrogate pair. */
export function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  return text.slice(isHigh(text.charCodeAt(start - 1)) ? start + 1 : start);
}
