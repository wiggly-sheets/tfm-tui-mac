// --- sudo escalation leaf: privilege-error classification, exact sudo argv,
// and the cached-timestamp-first auth flow. No ui/renderer/state imports —
// callers inject prompt/notify/exec seams so tests never touch real sudo. ---
import { errCode } from "./fsutil";
import { errMessage } from "../lib/uiutil";
import { isDarwin } from "./darwin";

// one password gate per op, memoized: the first call runs the caller's
// ensure (prompt-backed; absent = no sudo), every later call reuses the answer
// (a "no" must not re-prompt per file). Extracts the needSudo closure that was
// hand-rolled in every transfer/rename/extract/compress/trash loop.
export const makeSudoGate = (
  ensure: ((opLabel: string) => Promise<boolean>) | undefined,
  label: string,
): (() => Promise<boolean>) => {
  let ok: boolean | null = null;
  return async () => {
    if (ok === null) ok = ensure ? await ensure(label) : false;
    return ok;
  };
};

export const isPrivilegeError = (err: unknown): boolean => {
  // Typed partial-removal errors (SourceRemovalFailedError /
  // TrashPartialMoveError) carry the real cause on .removalError: classify
  // by the INNER code, never regex the wrapped message.
  if (typeof err === "object" && err !== null && "removalError" in err) {
    const inner = (err as { removalError: unknown }).removalError;
    if (inner !== err) return isPrivilegeError(inner);
  }
  const code = errCode(err);
  if (code === "EACCES" || code === "EPERM") return true;
  if (code !== undefined) return false;
  // Last resort, only for foreign errors with no code at all (tool stderr
  // wrapped in a plain Error): message match. Typed errors never reach here.
  return err instanceof Error && /permission denied/i.test(err.message);
};

export const sudoAvailable = (which: (bin: string) => string | null = Bun.which): boolean => which("sudo") !== null;

export const sudoCpArgv = (src: string, dest: string): string[] => ["sudo", "-n", "cp", "-a", "--", src, dest];
export const sudoMvArgv = (src: string, dest: string): string[] => ["sudo", "-n", "mv", "--", src, dest];
// GNU stat (-c) vs BSD stat (-f): Linux reports birth via %w (Date.parse),
// darwin via %B unix seconds (parsed as seconds, not a date string).
export const sudoStatArgv = (file: string, platform: string = process.platform): string[] =>
  isDarwin(platform)
    ? ["sudo", "-n", "stat", "-f", "%d:%i:%B", "--", file]
    : ["sudo", "-n", "stat", "-c", "%d:%i:%w", "--", file];
// GNU mv -nT (no-clobber + treat dest as file) vs BSD mv -n (no -T flag at
// all): darwin drops -T — the post-mv `test -e staged` still catches
// regular-file races; a dir-into-dir race is the accepted darwin degrade.
export const sudoMvNoClobberArgv = (src: string, dest: string, platform: string = process.platform): string[] =>
  isDarwin(platform) ? ["sudo", "-n", "mv", "-n", "--", src, dest] : ["sudo", "-n", "mv", "-nT", "--", src, dest];
export const sudoRmArgv = (target: string): string[] => ["sudo", "-n", "rm", "-rf", "--", target];
export const sudoCatArgv = (file: string): string[] => ["sudo", "-n", "cat", "--", file];
// parse `stat` stdout from sudoStatArgv above: Linux %w is a date string
// (or "-" when unknown), darwin %B is unix seconds. Null when unparseable.
export const parseSudoStat = (
  out: string,
  platform: string = process.platform,
): { dev: number; ino: number; born?: number } | null => {
  const match = /^(\d+):(\d+):(.+)$/.exec(out.trim());
  if (!match) return null;
  const dev = Number(match[1]);
  const ino = Number(match[2]);
  const when = (match[3] ?? "").trim();
  if (isDarwin(platform)) {
    const secs = Number(when);
    if (!Number.isFinite(secs) || secs <= 0) return { dev, ino };
    return { dev, ino, born: secs * 1000 };
  }
  const parsed = Date.parse(when);
  const fraction = /\.(\d+)/.exec(when)?.[1] ?? "";
  const born = parsed + (fraction.length > 3 ? Number(`0.${fraction.slice(3)}`) : 0);
  return { dev, ino, ...(Number.isFinite(born) ? { born } : {}) };
};
export const sudoCachedArgv = (): string[] => ["sudo", "-n", "true"];
export const sudoValidateArgv = (): string[] => ["sudo", "-S", "-v"];
// Elevated default-open. Deliberately NO `--`: tfm only passes absolute
// paths (leading `/`, never parsed as options), and `--` is only legal when
// XDG_UTILS_ENABLE_DOUBLE_HYPEN=1 is visible — which sudo's env_reset strips,
// so with `--` the open always died as `unexpected option '--'`.
export const sudoOpenArgv = (file: string, platform: string = process.platform): string[] =>
  // same no-`--` rule as below; `open` replaces xdg-open on darwin
  isDarwin(platform) ? ["sudo", "-n", "-E", "open", file] : ["sudo", "-n", "-E", "xdg-open", file];
// elevated chosen-app launch (Open With… on an unreadable file). Same no-`--`
// rule as the open above: both operands are absolute paths.
export const sudoLaunchArgv = (desktopFile: string, file: string, platform: string = process.platform): string[] =>
  // .app bundle path replaces the .desktop id on darwin (`open -a`)
  isDarwin(platform)
    ? ["sudo", "-n", "-E", "open", "-a", desktopFile, file]
    : ["sudo", "-n", "-E", "gio", "launch", desktopFile, file];

export type SudoAuthDeps = {
  cached: () => Promise<boolean>;
  validate: (pw: string) => Promise<boolean>;
  prompt: (title: string, opLabel: string) => Promise<string | null>;
  notify: (msg: string, title?: string, level?: "info" | "success" | "error") => void;
  // injectable sudo probe (tests force "no sudo")
  available?: () => boolean;
};

// Cached timestamp first (no prompt), else up to 3 password attempts via the
// caller's prompt overlay. Password travels via stdin only — never argv.
export const ensureSudoAuth = async (deps: SudoAuthDeps, opLabel = "file operation"): Promise<boolean> => {
  if (await deps.cached()) return true;
  if (!(deps.available?.() ?? sudoAvailable())) {
    deps.notify("Permission denied (no sudo found)", "sudo", "error");
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const pw = await deps.prompt(`Root required: ${opLabel}`, opLabel);
    if (pw === null) return false;
    if (await deps.validate(pw)) return true;
    deps.notify("Authentication failed", "sudo", "error");
  }
  return false;
};

// sudo child failed: keep the tool's first stderr line as the message, but
// carry EACCES when it says permission denied — otherwise fsErrText reduces
// "cp: …: Permission denied" to "cp" (message.split(":")[0]).
export const sudoExecError = (stderr: string): Error => {
  const line =
    stderr
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "permission denied";
  const err = new Error(line) as Error & { code?: string };
  if (/permission denied/i.test(stderr)) err.code = "EACCES";
  return err;
};

// The sudo-tool runner + default exec, shared by fileops (copy/move/remove)
// and trashops (rm): run the argv through the injected exec, throw the tool's
// first stderr line on failure.
export type SudoExecFn = (
  argv: string[],
  opts?: { onCancel?: (cancel: () => void) => void },
) => Promise<{ status: number | null; stderr: string; stdout?: string }>;
export const makeDefaultSudoExec =
  (deps: { onCancel?: (cancel: () => void) => void } = {}): SudoExecFn =>
  async (argv, opts) => {
    const cancel = (c: () => void) => {
      deps.onCancel?.(c);
      opts?.onCancel?.(c);
    };
    const r = await runSudo(argv, { ...(opts ? {} : {}), onCancel: cancel });
    return { status: r.status, stderr: r.stderr, stdout: r.stdout };
  };
// backwards-compat default: no cancel wiring (headless callers). The wiring
// factories pass their own via makeDefaultSudoExec so the toast's ✕ can kill
// a hung `sudo -S` instead of waiting the full 30s bound.
export const defaultSudoExec: SudoExecFn = makeDefaultSudoExec();
export const runSudoTool = async (
  sudoExec: SudoExecFn,
  argv: string[],
  opts?: { onCancel?: (cancel: () => void) => void },
): Promise<void> => {
  const r = await sudoExec(argv, opts);
  if (r.status !== 0) throw sudoExecError(r.stderr);
};
export type PromptOpen = (opts: {
  title: string;
  okLabel?: string;
  password?: boolean;
  placeholder?: string;
  initial?: string;
}) => Promise<string | null>;

// Shared password gate for wirings: cached timestamp first, else the prompt
// overlay (password mode) piped to `sudo -S -v` via stdin — never argv.
export const makeEnsureSudo = (deps: {
  getPrompt: () => { open: PromptOpen };
  notify: SudoAuthDeps["notify"];
  // injectable child runner (tests fake it; default = runSudo)
  exec?: (argv: string[], stdin?: string) => Promise<{ status: number | null }>;
}): ((opLabel: string) => Promise<boolean>) => {
  const exec =
    deps.exec ??
    ((argv: string[], stdin?: string): Promise<{ status: number | null }> =>
      runSudo(argv, stdin !== undefined ? { stdin } : undefined).then(
        (r) => ({ status: r.status }),
        () => ({ status: null }),
      ));
  return (opLabel: string): Promise<boolean> =>
    ensureSudoAuth(
      {
        cached: async () => (await exec(sudoCachedArgv())).status === 0,
        validate: async (pw) => (await exec(sudoValidateArgv(), pw)).status === 0,
        prompt: (title) => deps.getPrompt().open({ title, okLabel: "Authenticate", password: true }),
        notify: deps.notify,
      },
      opLabel,
    );
};
// bound for a sudo child: a wedged `sudo -S` would hold the serial op
// queue with no cancel path (quit/restart refuse while busy). 30s is generous
// for a password validate; the cancel hook below closes stdin, then
// SIGCONT+SIGKILLs the child, so the toast's ✕ stops a hung sudo mid-flight
// instead of waiting the full bound.
export const SUDO_TIMEOUT_MS = 30_000;

export const runSudo = async (
  argv: string[],
  opts?: {
    stdin?: string;
    timeoutMs?: number;
    // when set, runSudo hands the caller a cancel function: closing the stdin
    // pipe mid-prompt makes sudo -S abort, and SIGKILL is the backstop for a
    // child that ignores EOF. The toast's ✕ calls this through prog.processCancel.
    onCancel?: (cancel: () => void) => void;
  },
): Promise<{ status: number | null; stdout: string; stderr: string }> => {
  let stdinWriter: { end(): void } | null = null;
  // the cancel closure is handed out before the child exists, so the proc
  // rides a mutable binding the closure reads once spawn has happened
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelReaders: () => void = () => {};
  let releaseReaders: () => void = () => {};
  opts?.onCancel?.(() => {
    // close stdin first: `sudo -S` reads the password from it, and EOF makes
    // it exit with a non-zero status instead of hanging on a wedged child.
    // `sudo -n` ignores stdin entirely, so the kill is the real cancel
    // there: SIGCONT first (a stopped child never acts on SIGKILL), then
    // SIGKILL — the archive runner's pattern
    try {
      stdinWriter?.end();
    } catch {}
    try {
      proc?.kill("SIGCONT");
    } catch {}
    try {
      proc?.kill("SIGKILL");
    } catch {}
    cancelReaders();
  });
  try {
    const spawned = Bun.spawn(argv, {
      stdin: opts?.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    proc = spawned;
    if (opts?.stdin !== undefined && spawned.stdin && typeof spawned.stdin !== "number") {
      const w = spawned.stdin as unknown as { write(s: string): void; end(): void };
      stdinWriter = w;
      w.write(opts.stdin.endsWith("\n") ? opts.stdin : `${opts.stdin}\n`);
      w.end();
    }
    // manual reader drains (mirrors plugin-install defaultExec / bat.ts): a
    // Response.text() drain cannot be cancelled, so a grandchild holding the
    // pipe (sudo's tool on a dead NFS/FUSE mount) would strand the await
    // after sudo itself dies; cancelling the readers settles the drains
    // with the partial text kept
    const outReader = (spawned.stdout as ReadableStream<Uint8Array>).getReader();
    const errReader = (spawned.stderr as ReadableStream<Uint8Array>).getReader();
    cancelReaders = () => {
      void outReader.cancel().catch(() => {});
      void errReader.cancel().catch(() => {});
    };
    releaseReaders = () => {
      try {
        outReader.releaseLock();
      } catch {}
      try {
        errReader.releaseLock();
      } catch {}
    };
    const drain = async (reader: typeof outReader): Promise<string> => {
      const decoder = new TextDecoder();
      let text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) text += decoder.decode(value, { stream: true });
        }
      } catch {
        // a cancelled reader settles the loop here: keep what drained so far
      }
      return text + decoder.decode(new Uint8Array(0));
    };
    timer = setTimeout(() => {
      try {
        proc?.kill("SIGCONT");
      } catch {}
      try {
        proc?.kill("SIGKILL");
      } catch {}
      cancelReaders();
    }, opts?.timeoutMs ?? SUDO_TIMEOUT_MS);
    const [out, err] = await Promise.all([drain(outReader), drain(errReader)]);
    await spawned.exited;
    return { status: spawned.exitCode, stdout: out, stderr: err };
  } catch (err) {
    // missing sudo binary: Bun throws ENOENT synchronously (unlike node
    // spawn's async error event) — degrade to a null-status result so every
    // caller toasts instead of surfacing an unhandled rejection
    return { status: null, stdout: "", stderr: errMessage(err) };
  } finally {
    if (timer) clearTimeout(timer);
    releaseReaders();
  }
};
