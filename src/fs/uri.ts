import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import { envOr } from "../lib/env";

// --- Pure path/URI/XDG primitives shared by the sidebar places, recent/starred
// registries and the clipboard bridge. No state, no UI. ---

export const RECENT_URI = "recent://";
export const STARRED_URI = "starred://";
// an archive opened as a folder: "archive:///path/foo.zip?inner/sub" (see
// app/archive-nav for the model). Only the prefix is needed here, so a URI is
// recognized without pulling the archive engine into this leaf module.
export const ARCHIVE_URI = "archive://";

export const isArchiveUri = (p: string): boolean => p.startsWith(ARCHIVE_URI);

export const isVirtualUri = (p: string): boolean => p === RECENT_URI || p === STARRED_URI || isArchiveUri(p);

export const xdgDataHome = (): string => envOr("XDG_DATA_HOME", path.join(os.homedir(), ".local/share"));

export const xdgStateHome = (): string => envOr("XDG_STATE_HOME", path.join(os.homedir(), ".local/state"));

// XBEL timestamps are ISO-8601; Date.parse handles them
export const parseIso = (s: string): number => {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
};

// lenient file:// -> path decode for external payloads (kitty/yazi drops,
// gnome-clipboard payloads): strips an optional authority part with the first
// slash and swallows malformed percent escapes instead of dropping the line.
//
// A remote drop can carry file:///../../../etc/shadow: decode alone yields
// /../../../etc/shadow and the caller copies it into cwd. So any `..` segment
// is rejected before resolving. `root` is OPTIONAL: only a caller that passes
// it gets the extra containment check (lexically AND against symlinks that
// point outside it) — no production caller does, because a dropped path may
// legitimately live anywhere. `root` is normalized so a trailing-slash or
// symlinked root still bounds the check.
// segment-aware escape check: only a whole ".." segment (or an absolute
// relative result) leaves the root — "..notes" is a plain in-root name
const escapesRoot = (rel: string): boolean => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

export const fileUriToPath = (uri: string, root?: string): string | null => {
  if (!uri.startsWith("file://")) return null;
  let u = uri.slice(7);
  // file://host/path → /path (keep the slash: a host-strip that drops it turns
  // an absolute path into a cwd-relative one that ENOENTs or copies wrongly)
  if (!u.startsWith("/")) {
    const slash = u.indexOf("/");
    if (slash >= 0) u = u.slice(slash);
  }
  // swallow malformed escapes (return the raw slice) — a bad escape is not a
  // traversal, and dropping the line would lose a legitimately-decoded entry
  try {
    u = decodeURIComponent(u);
  } catch {}
  if (!u.startsWith("/")) return null;
  // A remote drop can carry file:///../../../etc/shadow: decode alone yields
  // /../../../etc/shadow and the caller copies it into cwd. Reject any `..`
  // segment — the escape vector — before resolving.
  if (u.split("/").some((seg) => seg === "..")) return null;
  const resolved = path.resolve(u);
  if (root) {
    // caller knows its own root: bound the result lexically AND against
    // symlinks that point outside it
    let base: string;
    try {
      base = path.resolve(root);
    } catch {
      return null;
    }
    // canonical root: a symlinked root (/tmp -> /private/tmp on macOS) must
    // bound the REALPATH check below, or every existing in-root file fails
    // it — resolved is lexically under the alias, its realpath is not. The
    // lexical gate accepts either spelling of the root (alias or real).
    let realBase = base;
    try {
      realBase = realpathSync(base);
    } catch {}
    const inside = (b: string, target: string): boolean => !escapesRoot(path.relative(b, target));
    if (!inside(base, resolved) && !inside(realBase, resolved)) return null;
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      // absent: nothing to escape through; the lexical check above bounds it
      return resolved;
    }
    if (!inside(realBase, real)) return null;
  }
  return resolved;
};

// deprecated alias: there is ONE decoder. This one delegates to fileUriToPath,
// so `..` segments are rejected and an optional root bounds the result — the old
// blind decode let a file:///../../../etc/shadow through. Non-file schemes are
// rejected inside fileUriToPath itself, so this guard is belt-and-braces.
export const uriToPath = (uri: string, root?: string): string | null =>
  uri.startsWith("file://") ? fileUriToPath(uri, root) : null;

// path -> file:// URI, percent-encoding every segment except the root slash.
// (Named xmlEscapeUri in the monolith days — it escapes for URIs, not XML.)
export const pathToUri = (p: string): string =>
  `file://${p
    .split("/")
    .map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg)))
    .join("/")}`;
