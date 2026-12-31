/**
 * Text a site or a contract chose, with the characters that do not draw, or that
 * change how the rest reads, shown as code points. Default_Ignorable is
 * Unicode's own list of what draws as nothing: fillers, joiners, variation
 * selectors, the tag block. Cf and Cc add the format and control characters,
 * and the last few are blank letters and symbols outside those classes.
 */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u2028\u2029\u2800\u{1D159}\u{16FE4}\u{13441}\u{13442}]/gu;
/** the same, plus every blank that is not an ordinary space */
const HIDDEN_OR_BLANK = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Zl}\p{Zp}\u2800\u{1D159}\u{16FE4}\u{13441}\u{13442}]|(?! )\p{Zs}/gu;

const hex = (c: string) => c.codePointAt(0)!.toString(16);

/** for a message to read: line breaks stay, and so does the selector that makes an emoji an emoji */
export function visible(s: string): string {
  return s.replace(HIDDEN, (c) => (c === '\n' || c === '\r' || c === '\t' || c === '\uFE0F'
    ? c
    : `<U+${hex(c).toUpperCase().padStart(4, '0')}>`));
}

/** for one name in quotes: nothing hidden is left in it, and the escapes cannot be faked */
export function quoted(value: string): string {
  return JSON.stringify(value).replace(HIDDEN_OR_BLANK, (c) => (c.length > 1
    ? `\\u{${hex(c)}}`
    : `\\u${hex(c).padStart(4, '0')}`));
}
