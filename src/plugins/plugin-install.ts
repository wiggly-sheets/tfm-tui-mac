// --- Plugin installer: paste-a-git-URL -> validated -> cloned -> normalized
// into plugins/<name>/<name>.ts (folder layout the loader discovers).
// Pure + injectable: the git spawn arrives as an ExecFn so tests fake it
// (no network/binary needed). Takes the plugins dir as a param — never
// imports ./plugins (sibling) or ui/ (layering: the settings model must not
// pull node:fs through here; wiring passes callbacks instead).
// Security: argv is array-passed (no shell), dash-prefixed URLs rejected,
// file:// and bare paths rejected, names gated by PLUGIN_NAME_RE (shared
// leaf with the loader), .tmp staging dirs are dot-prefixed so the rescan
// skips them. ---

import { pathOccupied } from "../fs/fsutil";
import { errMessage } from "../lib/uiutil";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { PLUGIN_NAME_RE } from "./plugin-api";

type ParsedGitUrl = { url: string; ref?: string; subdir?: string };

const REF_RE = /^[A-Za-z0-9._\-/]+$/;
const SUBDIR_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const SCP_RE = /^[\w.-]+@[\w.-]+:.+/;

// paste format: URL[#ref] [subdir] — the ref pins a branch/tag, the subdir
// picks one plugin out of a monorepo (both optional)
export const parseGitUrl = (raw: string): ParsedGitUrl => {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("enter a git URL (e.g. https://github.com/owner/repo)");
  for (const ch of trimmed) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) throw new Error("invalid git URL (control characters)");
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length > 2) throw new Error("expected: URL[#ref] [subdir]");
  const [first, subdir] = parts as [string, string | undefined];
  // argv is array-passed straight to `git` (never shelled), so metacharacters
  // are inert by construction — the denylist below is belt-and-braces against
  // pastes that were never URLs at all. Dash checks: a URL that STARTS with
  // `-` parses as a git flag, and a HOST that starts with `-` (ssh://-oProxy
  // …) is handed to ssh as an option (git passes the host as an argv element
  // with no `--`). Tab is deliberately NOT a separator: it fails the
  // control-char check above (paste format is space-separated only).
  if (!first || first.startsWith("-")) throw new Error(`invalid git URL: ${JSON.stringify(first ?? "")}`);
  if (first.includes(";") || first.includes("|") || first.includes("`") || first.includes("$(")) {
    throw new Error(`invalid git URL: ${JSON.stringify(first)}`);
  }
  let url = first;
  let ref: string | undefined;
  const hash = first.indexOf("#");
  if (hash >= 0) {
    url = first.slice(0, hash);
    ref = first.slice(hash + 1);
    if (!ref || !REF_RE.test(ref)) throw new Error(`invalid #ref: ${JSON.stringify(ref)}`);
  }
  const ok =
    url.startsWith("https://") ||
    url.startsWith("http://") ||
    url.startsWith("ssh://") ||
    url.startsWith("git://") ||
    SCP_RE.test(url);
  if (!ok) throw new Error(`unsupported git URL (use https://, ssh://, git:// or git@host:…): ${JSON.stringify(url)}`);
  // host leading with `-` = ssh option injection (git forwards the host to
  // ssh as an argv element without `--`)
  const host = ((): string | null => {
    const uri = url.match(/^(?:https?|ssh|git):\/\/([^/?#]+)/);
    // authority is [userinfo@]host[:port] — the host follows the LAST `@`, so
    // ssh://git@-oProxyCommand=… is checked on `-oProxyCommand=…`, not `git`
    if (uri) {
      const authority = uri[1] ?? "";
      return authority.slice(authority.lastIndexOf("@") + 1);
    }
    const scp = url.match(/^[\w.-]+@([^/]+):/);
    return scp ? (scp[1] ?? null) : null;
  })();
  if (host?.startsWith("-")) {
    throw new Error(`invalid git URL (host starts with '-'): ${JSON.stringify(url)}`);
  }
  if (subdir !== undefined) {
    const segs = subdir.split("/");
    if (!SUBDIR_RE.test(subdir) || segs.some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`invalid subdir: ${JSON.stringify(subdir)}`);
    }
  }
  return subdir !== undefined
    ? ref !== undefined
      ? { url, ref, subdir }
      : { url, subdir }
    : ref !== undefined
      ? { url, ref }
      : { url };
};

const baseOf = (s: string): string => {
  const noTrail = s.replace(/\/+$/, "");
  const last = noTrail.slice(Math.max(noTrail.lastIndexOf("/"), noTrail.lastIndexOf(":")) + 1);
  return last.replace(/\.git$/, "") || noTrail;
};

// folder name under plugins/ — from the subdir when given, else the repo.
// The SINGLE-main normalize step below may still rename it to the found
// plugin's own name (repo names often differ from plugin names).
export const derivePluginName = (parsed: ParsedGitUrl): string => {
  const base = parsed.subdir ? baseOf(parsed.subdir) : baseOf(parsed.url);
  if (!PLUGIN_NAME_RE.test(base)) throw new Error(`could not derive plugin name from ${JSON.stringify(base)}`);
  return base;
};

// relative mains under a (cloned) root: folder mains (<sub>/<sub>.ts) plus
// flat files (*.ts). Mirrors discoverPlugins without migrating anything.
export const findPluginMains = (root: string): string[] => {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    if (n.startsWith(".")) continue;
    const full = path.join(root, n);
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      const main = path.join(full, `${n}.ts`);
      try {
        if (statSync(main).isFile()) out.push(`${n}/${n}.ts`);
      } catch {}
    } else if (st.isFile() && n.endsWith(".ts")) {
      out.push(n);
    }
  }
  return out;
};

type ExecResult = { exit: number; output: string };
export type ExecFn = (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<ExecResult>;

// production spawn: array argv (no shell), piped output, 120s kill cap.
// Never throws — failures arrive as non-zero exit (callers surface output).
// timeoutMs/graceMs carry the production 120s/5s defaults; the test seam
// passes short values to exercise the grandchild-pipe kill path.
export const defaultExec = async (
  cmd: string,
  args: string[],
  opts?: { cwd?: string },
  timeoutMs = 120_000,
  graceMs = 5_000,
): Promise<ExecResult> => {
  try {
    const proc = Bun.spawn([cmd, ...args], {
      cwd: opts?.cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    // manual reader drains (mirrors src/fs/bat.ts): a Response.text() drain
    // cannot be cancelled, so a grandchild holding the pipe open strands it
    const outReader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const errReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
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
    let escalateTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
      // escalation: SIGKILL a SIGTERM-immune hung git rather than hold the install forever;
      // readers cancelled at this hard deadline — a grandchild holding the pipe past SIGKILL must not strand the drain
      escalateTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
        void outReader.cancel().catch(() => {});
        void errReader.cancel().catch(() => {});
      }, graceMs);
    }, timeoutMs);
    try {
      const [out, err, exit] = await Promise.all([drain(outReader), drain(errReader), proc.exited]);
      const output = `${out}\n${err}`.trim();
      return { exit, output };
    } finally {
      clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      try {
        outReader.releaseLock();
      } catch {}
      try {
        errReader.releaseLock();
      } catch {}
    }
  } catch (err) {
    return { exit: 127, output: errMessage(err) };
  }
};

export class AmbiguousPluginError extends Error {
  candidates: string[];
  constructor(candidates: string[]) {
    super(`repo holds ${candidates.length} plugins — pick one: ${candidates.join(", ")}`);
    this.name = "AmbiguousPluginError";
    this.candidates = candidates;
  }
}

const rmrf = (p: string): void => {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {}
};

// install provenance: where this folder came from, so Update works even
// when the install carries no .git of its own (folder-main and subdir
// installs copy just the plugin subfolder — the clone's .git never leaves
// tmp). Manual installs have no provenance file and keep the old refusal.
const SOURCE_FILE = ".tfm-source.json";
type SourceRecord = { url: string; ref?: string; subdir?: string };

export const readSourceManifest = (dest: string): SourceRecord | null => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dest, SOURCE_FILE), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const r = parsed as Record<string, unknown>;
    if (typeof r.url !== "string" || !r.url) return null;
    return {
      url: r.url,
      ...(typeof r.ref === "string" && r.ref ? { ref: r.ref } : {}),
      ...(typeof r.subdir === "string" && r.subdir ? { subdir: r.subdir } : {}),
    };
  } catch {
    return null;
  }
};

export const installPlugin = async (opts: {
  dir: string;
  raw: string;
  exec?: ExecFn;
}): Promise<{ name: string; dest: string }> => {
  const { dir, raw, exec = defaultExec } = opts;
  const parsed = parseGitUrl(raw);
  // fail fast on underivable names before paying for a clone
  derivePluginName(parsed);
  const tmp = path.join(dir, `.tmp-install-${process.pid}-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  rmrf(tmp);
  try {
    const args = ["clone", "--depth", "1"];
    if (parsed.ref) args.push("--branch", parsed.ref);
    args.push(parsed.url, tmp);
    const res = await exec("git", args);
    if (res.exit !== 0) throw new Error(`clone failed: ${res.output.slice(0, 200) || `exit ${res.exit}`}`);
    const source = parsed.subdir ? path.join(tmp, parsed.subdir) : tmp;
    try {
      if (!statSync(source).isDirectory()) throw new Error();
    } catch {
      throw new Error(`subdir not found in repo: ${JSON.stringify(parsed.subdir)}`);
    }
    const mains = findPluginMains(source);
    const [main] = mains;
    if (main === undefined) throw new Error("no plugin found (need <name>/<name>.ts or <name>.ts)");
    if (mains.length > 1) throw new AmbiguousPluginError(mains);
    // folder main: install just that folder; flat file: install the whole
    // source root (helpers ride along) under the file's own name
    const srcFolder = main.includes("/") ? path.join(source, path.dirname(main)) : source;
    const finalName = main.includes("/") ? path.basename(path.dirname(main)) : path.basename(main, ".ts");
    if (!PLUGIN_NAME_RE.test(finalName)) throw new Error(`unsafe plugin name: ${JSON.stringify(finalName)}`);
    const dest = path.join(dir, finalName);
    if (pathOccupied(dest)) throw new Error(`"${finalName}" already installed (remove it first)`);
    try {
      cpSync(srcFolder, dest, { recursive: true });
      writeFileSync(
        path.join(dest, SOURCE_FILE),
        JSON.stringify(
          {
            url: parsed.url,
            ...(parsed.ref ? { ref: parsed.ref } : {}),
            ...(parsed.subdir ? { subdir: parsed.subdir } : {}),
          },
          null,
          2,
        ),
      );
    } catch (err) {
      // a throw mid-copy would leave a half-populated folder: the existence
      // guard above then refuses every re-install forever and the loader may
      // pick up the fragments. Remove what we created.
      rmrf(dest);
      throw err;
    }
    return { name: finalName, dest };
  } finally {
    rmrf(tmp);
  }
};

export const updatePlugin = async (opts: { dir: string; name: string; exec?: ExecFn }): Promise<string> => {
  const { dir, name, exec = defaultExec } = opts;
  if (!PLUGIN_NAME_RE.test(name)) throw new Error(`unsafe plugin name: ${JSON.stringify(name)}`);
  const dest = path.join(dir, name);
  try {
    if (!statSync(dest).isDirectory()) throw new Error();
  } catch {
    throw new Error(`"${name}" is not installed`);
  }
  let isGit = false;
  try {
    isGit = statSync(path.join(dest, ".git")).isDirectory();
  } catch {}
  if (isGit) {
    const res = await exec("git", ["-C", dest, "pull", "--ff-only"]);
    if (res.exit !== 0) throw new Error(`update failed: ${res.output.slice(0, 200) || `exit ${res.exit}`}`);
    return res.output.slice(0, 200) || "updated";
  }
  // refresh path: folder/subdir installs carry provenance but no .git, so
  // re-clone and swap the same plugin in via a staged copy. Root state.json
  // (enabled flag, keybinds) and the provenance record survive; everything
  // else is upstream's new tree.
  const src = readSourceManifest(dest);
  if (!src) throw new Error(`"${name}" is not a git checkout (installed manually?)`);
  // re-validate provenance: install gated the URL through parseGitUrl, update
  // must too — a tampered .tfm-source.json could otherwise smuggle a
  // dash-prefixed git option or a local path into the clone argv
  const srcUrl = parseGitUrl(src.url).url;
  if (src.ref && (src.ref.startsWith("-") || /\s/.test(src.ref)))
    throw new Error(`unsafe ref in ${SOURCE_FILE}: ${JSON.stringify(src.ref)}`);
  if (src.subdir && (path.isAbsolute(src.subdir) || src.subdir.split(/[\\/]/).includes("..")))
    throw new Error(`unsafe subdir in ${SOURCE_FILE}: ${JSON.stringify(src.subdir)}`);
  const tmp = path.join(dir, `.tmp-update-${process.pid}-${crypto.randomUUID()}`);
  const staged = path.join(dir, `.tmp-update-staged-${process.pid}-${crypto.randomUUID()}`);
  const backup = path.join(dir, `.tmp-update-old-${process.pid}-${crypto.randomUUID()}`);
  rmrf(tmp);
  rmrf(staged);
  try {
    const args = ["clone", "--depth", "1"];
    if (src.ref) args.push("--branch", src.ref);
    args.push(srcUrl, tmp);
    const res = await exec("git", args);
    if (res.exit !== 0) throw new Error(`update failed: ${res.output.slice(0, 200) || `exit ${res.exit}`}`);
    const source = src.subdir ? path.join(tmp, src.subdir) : tmp;
    try {
      if (!statSync(source).isDirectory()) throw new Error();
    } catch {
      throw new Error(`subdir not found in update: ${JSON.stringify(src.subdir)}`);
    }
    const mains = findPluginMains(source);
    const main = mains.find((m) => m === `${name}/${name}.ts` || m === `${name}.ts`);
    if (!main) throw new Error(`upstream no longer contains "${name}" (reinstall from URL?)`);
    const srcFolder = main.includes("/") ? path.join(source, path.dirname(main)) : source;
    // Stage the new version beside dest, then swap: root-level user state
    // and provenance carry over explicitly (nested files with those names
    // come from upstream normally), and files deleted upstream disappear
    // with the old folder instead of persisting as an overlay left them.
    cpSync(srcFolder, staged, { recursive: true });
    for (const f of ["state.json", SOURCE_FILE]) {
      const cur = path.join(dest, f);
      if (!existsSync(cur)) continue;
      const target = path.join(staged, f);
      rmSync(target, { recursive: true, force: true });
      cpSync(cur, target, { recursive: true });
    }
    renameSync(dest, backup);
    try {
      renameSync(staged, dest);
    } catch (err) {
      // restore the old install — a failed swap must not strand the user
      // without a plugin (if the restore also fails, the backup stays put
      // for manual recovery)
      try {
        renameSync(backup, dest);
      } catch {}
      throw err;
    }
    rmrf(backup);
    return "updated";
  } finally {
    rmrf(tmp);
    rmrf(staged);
  }
};

export const removePluginDir = (dir: string, name: string): string => {
  if (!PLUGIN_NAME_RE.test(name)) throw new Error(`unsafe plugin name: ${JSON.stringify(name)}`);
  // existence-checked: silent success on a missing dir would let the caller
  // toast "Removed <name>" for nothing (mirrors updatePlugin's guard)
  try {
    if (!statSync(path.join(dir, name)).isDirectory()) throw new Error();
  } catch {
    throw new Error(`"${name}" is not installed`);
  }
  rmrf(path.join(dir, name));
  return name;
};
