// --- VT protocol constants/builders moved out of ui/ui-term.ts (pure). ---

export const hexToRgb16 = (hex: string): string => {
  const b = (/^#?([0-9a-f]{6})$/i.exec(hex.trim()) ?? ["", "ffffff"])[1];
  const ch = (i: number) => `${b.slice(i, i + 2)}${b.slice(i, i + 2)}`;
  return `${ch(0)}/${ch(2)}/${ch(4)}`;
};

export const terminalProbeReply = (buf: string): { resp: string; tail: string } => {
  let resp = "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is the byte terminals send
  if (/\x1b\[[0-9]*c/.test(buf)) resp += "\x1b[?62;1;2;6;9;15;22c";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is the byte terminals send
  if (/\x1b\[>[0-9]*c/.test(buf)) resp += "\x1b[>0;0;0c";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC is the byte terminals send
  if (/\x1b\[5n/.test(buf)) resp += "\x1b[0n";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: partial-ESC tail detection
  const tail = /(?:\x1b|\x1b\[|\x1b\[>)[0-9=>]*$/.test(buf) ? buf.slice(-8) : "";
  return { resp, tail };
};

export const xtShiftEscapeFrame = (enable: boolean): string => (enable ? "\x1b[>1s" : "\x1b[>0s");

export const kittyDeleteAllImages = (): string => "\x1b_Ga=d,d=A\x1b\\";

const shellQuotePath = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;
export const shellQuotePaths = (paths: string[]): string => paths.map(shellQuotePath).join(" ");

export type TermDropSink = {
  ptyWrite(s: string): void;
  focusTerm(): void;
  finishDrag(): void;
  paintCue(hot: boolean): void;
  log(msg: string): void;
};

export const pasteDroppedPaths = (paths: string[] | null | undefined, sink: TermDropSink): boolean => {
  sink.finishDrag();
  sink.paintCue(false);
  if (!paths?.length) return false;
  sink.ptyWrite(`${shellQuotePaths(paths)} `);
  sink.focusTerm();
  sink.log(`term drop n=${paths.length}`);
  return true;
};

export type PtyScreenState = { mouse: boolean; alt: boolean };

export const ptyScreenState = (chunk: string, prev: PtyScreenState): { state: PtyScreenState; tail: string } => {
  const state = { ...prev };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: DECSET sequences are literal control bytes
  const re = /\x1b\[\?(1000|1002|1003|1049)(h|l)/g;
  let m: RegExpExecArray | null;
  // biome-ignore lint/suspicious/noAssignInExpressions: classic exec-loop idiom
  while ((m = re.exec(chunk))) {
    const on = m[2] === "h";
    if (m[1] === "1049") state.alt = on;
    else state.mouse = on;
  }
  return { state, tail: chunk.slice(-8) };
};

export const promptClickArrows = (
  cursorX: number,
  cursorRow: number,
  clickX: number,
  clickRow: number,
  lineText: string,
): string | null => {
  if (clickRow !== cursorRow || clickX === cursorX) return null;
  const lastTextCol = Math.max(0, lineText.trimEnd().length - 1);
  const target = Math.min(clickX, lastTextCol);
  const dx = target - cursorX;
  if (dx === 0) return null;
  return (dx > 0 ? "\x1b[C" : "\x1b[D").repeat(Math.min(Math.abs(dx), 200));
};
