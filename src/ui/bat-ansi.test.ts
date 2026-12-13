import { describe, expect, test } from "bun:test";
import { RGBA, TextAttributes } from "@opentui/core";
import { ansiToStyledText } from "./bat-ansi";

const plain = (ansi: string): string =>
  ansiToStyledText(ansi)
    .chunks.map((c) => c.text)
    .join("");

describe("ansiToStyledText edges", () => {
  test("truncated CSI at EOF is dropped, prior text preserved", () => {
    expect(plain("ok \x1b[31")).toBe("ok ");
    expect(plain("\x1b[38;5;111mconst\x1b[0m")).toBe("const");
  });

  test("OSC terminated by ST (ESC backslash) is consumed", () => {
    const s = "a\x1b]8;;http://example.com\x1b\\link\x1b]8;;\x1b\\b";
    expect(plain(s)).toBe("alinkb");
  });

  test("basic SGR fg (31) maps via RGBA.fromIndex; 39 clears it", () => {
    const chunks = ansiToStyledText("\x1b[31mred\x1b[39mplain").chunks;
    expect(chunks[0]?.text).toBe("red");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(1));
    expect(chunks[1]?.text).toBe("plain");
    expect(chunks[1]?.fg).toBeUndefined();
  });

  test("invalid extended-color forms leak no fresh codes (round-4 L1)", () => {
    // 58;1 / 38;0: mode invalid — rest of sequence dropped, no bold/reset
    expect(ansiToStyledText("\x1b[58;1mX").chunks[0]?.attributes).toBeUndefined();
    const b = ansiToStyledText("\x1b[31mA\x1b[38;0mB").chunks;
    expect(b[1]?.fg).toEqual(RGBA.fromIndex(1));
    // ITU spelling is NOT guessed (round-5 L1): bat emits only the RGB
    // form, so 38;2;00;10;20;30 reads RGB(0,10,20) then leftover 30 runs
    // as basic fg — fg ends at index 0, never RGB(10,20,30)
    expect(ansiToStyledText("\x1b[38;2;00;10;20;30mX").chunks[0]?.fg).toEqual(RGBA.fromIndex(0));
    // colon mode compares numerically too: "05" is mode 5
    expect(ansiToStyledText("\x1b[38:05:111mX").chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
  });

  test("out-of-range 256-color index is skipped, never throws", () => {
    // RGBA.fromIndex(999) throws RangeError; the parser must validate
    // instead of blanking the preview (round-2 review M1)
    const chunks = ansiToStyledText("\x1b[38;5;999mX\x1b[48;5;300mY").chunks;
    expect(chunks.map((c) => c.text).join("")).toBe("XY");
    expect(chunks[0]?.fg).toBeUndefined();
    expect(chunks[0]?.bg).toBeUndefined();
  });

  test("out-of-range truecolor operands are skipped, never thrown on", () => {
    const chunks = ansiToStyledText("\x1b[38;2;999;0;0mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toBeUndefined();
  });

  test("empty SGR param means 0 (ESC[1;;31m = bold, reset, red)", () => {
    const chunks = ansiToStyledText("\x1b[1;;31mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(1));
    expect(chunks[0]?.attributes).toBeUndefined();
  });

  test("incomplete extended color consumes its operands (no DIM/reset leak)", () => {
    const chunks = ansiToStyledText("\x1b[1mA\x1b[38;2;255;0mB").chunks;
    const joined = chunks.map((c) => c.text).join("");
    expect(joined).toBe("AB");
    const b = chunks.find((c) => c.text.includes("B"));
    expect(b?.attributes).toBe(TextAttributes.BOLD);
    expect(b?.fg).toBeUndefined();
  });

  test("colon sub-parameter colors (38:5:n and 38:2::r:g:b)", () => {
    const chunks = ansiToStyledText("\x1b[38:5:111mA\x1b[38:2::10:20:30mB").chunks;
    expect(chunks[0]?.text).toBe("A");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
    expect(chunks[1]?.text).toBe("B");
    expect(chunks[1]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
  });

  test("non-m CSI ending in an ECMA final byte is consumed exactly", () => {
    // backtick is 0x60, inside the 0x40-0x7e final range but outside [A-Za-z@~]
    const chunks = ansiToStyledText("\x1b[1`BOLD").chunks;
    expect(chunks.map((c) => c.text).join("")).toBe("BOLD");
    expect(chunks[0]?.attributes).toBeUndefined();
  });

  test("underline color 58 operands are consumed, never re-read as codes", () => {
    const a = ansiToStyledText("\x1b[58;5;1mX").chunks;
    expect(a[0]?.text).toBe("X");
    expect(a[0]?.attributes).toBeUndefined();
    expect(a[0]?.fg).toBeUndefined();
    const b = ansiToStyledText("\x1b[58;2;10;20;30mY").chunks;
    expect(b[0]?.text).toBe("Y");
    expect(b[0]?.attributes).toBeUndefined();
    expect(b[0]?.bg).toBeUndefined();
  });

  test("truecolor without colorspace (colon 5-part, semicolon RGB + trailing codes)", () => {
    const a = ansiToStyledText("\x1b[38:2:10:20:30mX").chunks;
    expect(a[0]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
    // bat dialect: RGB consumes exactly 4 operands, trailing codes run —
    // the ITU colorspace spelling is not guessed (round-5 L1)
    const b = ansiToStyledText("\x1b[38;2;10;20;30;1mY").chunks;
    expect(b[0]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
    expect(b[0]?.attributes).toBe(TextAttributes.BOLD);
  });

  test("empty extended-color operand is invalid, not index 0", () => {
    const chunks = ansiToStyledText("\x1b[38;5;mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toBeUndefined();
  });
});

describe("ansiToStyledText", () => {
  test("plain text passes through as one unstyled chunk", () => {
    const st = ansiToStyledText("hello\nworld");
    expect(st.chunks).toHaveLength(1);
    expect(st.chunks[0]?.text).toBe("hello\nworld");
    expect(st.chunks[0]?.fg).toBeUndefined();
  });

  test("256-color fg applies and reset clears it", () => {
    const st = ansiToStyledText("\x1b[38;5;111mconst\x1b[0m plain");
    expect(plain("\x1b[38;5;111mconst\x1b[0m plain")).toBe("const plain");
    expect(st.chunks[0]?.text).toBe("const");
    expect(st.chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
    expect(st.chunks[1]?.text).toBe(" plain");
    expect(st.chunks[1]?.fg).toBeUndefined();
  });

  test("truecolor bg and bold attribute", () => {
    const st = ansiToStyledText("\x1b[1;48;2;10;20;30mx\x1b[0m");
    expect(st.chunks[0]?.attributes).toBe(TextAttributes.BOLD);
    expect(st.chunks[0]?.bg).toEqual(RGBA.fromInts(10, 20, 30));
  });

  test("OSC sequences are consumed, text survives", () => {
    expect(plain("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe("link");
  });
});
