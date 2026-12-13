import { RGBA, StyledText, TextAttributes, type TextChunk } from "@opentui/core";

// --- ANSI SGR -> OpenTUI StyledText (renderer layer: bat's ANSI output
// becomes OpenTUI chunks here, not in the ../fs/bat spawn leaf). bat emits
// 256-color / truecolor SGR per token plus line-number decorations;
// OpenTUI has no ANSI parser (core only strips ANSI for paste), so convert
// the subset bat actually produces: reset,
// bold/dim/italic/underline/inverse/strikethrough (+ their clears),
// basic + bright 30-37/40-47/90-97/100-107, 38;5/48;5, 38;2/48;2, 39/49.
// Other CSI/OSC sequences are consumed and dropped. Text passes through. ---
type SgrState = { fg: RGBA | undefined; bg: RGBA | undefined; attr: number };

const inByteRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 255;

// extended-color operand: only a plain decimal digit string parses;
// empty/missing/hex/signed input is INVALID (NaN), not Number()'s lax
// coercion ("38;5;" must not apply palette index 0, "0x10" no palette 16)
const operandNum = (s: string | undefined): number => (s === undefined || !/^\d+$/.test(s) ? Number.NaN : Number(s));

const applySgr = (cur: SgrState, raw: string): void => {
  // segments split on ";"; an empty segment (or wholly empty params) is
  // code 0 (reset semantics). Colon sub-parameters (38:5:n,
  // 38:2:<colorspace>:r:g:b) ride inside one segment and never touch the
  // following segments. Extended-color operands outside 0..255 are
  // skipped, never thrown on: RGBA.fromIndex throws RangeError there,
  // and a throw here would blank the preview instead of falling back.
  const segments = raw.split(";");
  for (let i = 0; i < segments.length; i++) {
    const colon = (segments[i] ?? "").split(":");
    const code = colon[0] === "" || colon[0] === undefined ? 0 : operandNum(colon[0]);
    // 58 = underline color: consume its operands exactly like 38/48 or
    // they leak back as fresh codes (58;5;1 turned text bold) — discarded,
    // TextChunk has no underline-color field
    if (code === 38 || code === 48 || code === 58) {
      const setColor = (c: RGBA): void => {
        if (code === 38) cur.fg = c;
        else if (code === 48) cur.bg = c;
      };
      if (colon.length > 1) {
        const colonMode = operandNum(colon[1]);
        if (colonMode === 5) {
          const n = operandNum(colon[2]);
          if (inByteRange(n)) setColor(RGBA.fromIndex(n));
        } else if (colonMode === 2) {
          // 38:2:<colorspace>:r:g:b (6 parts) or 38:2:r:g:b (5, no colorspace)
          const off = colon.length >= 6 ? 3 : 2;
          const r = operandNum(colon[off]);
          const g = operandNum(colon[off + 1]);
          const b = operandNum(colon[off + 2]);
          if (inByteRange(r) && inByteRange(g) && inByteRange(b)) setColor(RGBA.fromInts(r, g, b));
        }
        continue;
      }
      const mode = operandNum(segments[i + 1]);
      if (mode === 5) {
        const n = operandNum(segments[i + 2]);
        if (inByteRange(n)) setColor(RGBA.fromIndex(n));
        // consume operands even when invalid/incomplete, so they are
        // never re-read as fresh codes (the 2->DIM, 0->reset leak)
        i += 2;
      } else if (mode === 2) {
        // bat/syntect dialect only: 38;2;r;g;b. The ITU spelling
        // 38;2;<colorspace>;r;g;b is never emitted by bat, and with
        // trailing codes its operand count is ambiguous — guessing
        // sequence-final ITU misparsed fg+attribute sequences
        // leftovers as fresh codes. Always consume 4.
        const r = operandNum(segments[i + 2]);
        const g = operandNum(segments[i + 3]);
        const b = operandNum(segments[i + 4]);
        if (inByteRange(r) && inByteRange(g) && inByteRange(b)) setColor(RGBA.fromInts(r, g, b));
        i += 4;
      } else {
        // invalid mode (58;1, 38;0): operand arity is unknowable, so
        // drop the REST of the sequence — re-reading operands as fresh
        // codes would leak bold/reset/dim out of a malformed color
        break;
      }
      continue;
    }
    if (code === 0) {
      cur.fg = undefined;
      cur.bg = undefined;
      cur.attr = 0;
    } else if (code === 1) cur.attr |= TextAttributes.BOLD;
    else if (code === 2) cur.attr |= TextAttributes.DIM;
    else if (code === 3) cur.attr |= TextAttributes.ITALIC;
    else if (code === 4) cur.attr |= TextAttributes.UNDERLINE;
    else if (code === 7) cur.attr |= TextAttributes.INVERSE;
    else if (code === 9) cur.attr |= TextAttributes.STRIKETHROUGH;
    else if (code === 22) cur.attr &= ~(TextAttributes.BOLD | TextAttributes.DIM);
    else if (code === 23) cur.attr &= ~TextAttributes.ITALIC;
    else if (code === 24) cur.attr &= ~TextAttributes.UNDERLINE;
    else if (code === 27) cur.attr &= ~TextAttributes.INVERSE;
    else if (code === 29) cur.attr &= ~TextAttributes.STRIKETHROUGH;
    else if (code === 39) cur.fg = undefined;
    else if (code === 49) cur.bg = undefined;
    else if (code >= 30 && code <= 37) cur.fg = RGBA.fromIndex(code - 30);
    else if (code >= 90 && code <= 97) cur.fg = RGBA.fromIndex(code - 90 + 8);
    else if (code >= 40 && code <= 47) cur.bg = RGBA.fromIndex(code - 40);
    else if (code >= 100 && code <= 107) cur.bg = RGBA.fromIndex(code - 100 + 8);
  }
};

export const ansiToStyledText = (ansi: string): StyledText => {
  const cur: SgrState = { fg: undefined, bg: undefined, attr: 0 };
  const chunks: TextChunk[] = [];
  let buf = "";
  const flush = (): void => {
    if (!buf) return;
    const chunk: TextChunk = { __isChunk: true, text: buf };
    if (cur.fg) chunk.fg = cur.fg;
    if (cur.bg) chunk.bg = cur.bg;
    if (cur.attr) chunk.attributes = cur.attr;
    chunks.push(chunk);
    buf = "";
  };
  for (let i = 0; i < ansi.length; i++) {
    const ch = ansi[i];
    if (ch !== "\x1b") {
      buf += ch;
      continue;
    }
    const next = ansi[i + 1];
    if (next === "[") {
      let j = i + 2;
      while (j < ansi.length && !/[\x40-\x7e]/.test(ansi[j] ?? "")) j++; // ECMA-48 final-byte range 0x40-0x7e
      if (ansi[j] === "m") {
        flush();
        applySgr(cur, ansi.slice(i + 2, j));
      }
      i = j;
    } else if (next === "]") {
      // OSC (hyperlinks etc.): consume through BEL or ST, drop it
      let j = i + 2;
      while (j < ansi.length && ansi[j] !== "\x07" && !(ansi[j] === "\x1b" && ansi[j + 1] === "\\")) j++;
      i = ansi[j] === "\x1b" ? j + 1 : j;
    } else {
      i++; // stray ESC: drop it and the following byte
    }
  }
  flush();
  return new StyledText(chunks);
};
