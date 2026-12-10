// --- Remote fetch/reassembly (OSC 72, X=1 cross-machine payloads): request
// frames, chunk collection under the byte cap, timeout/abort handling and
// the landing hand-off, behind a dependency-injected seam (the same style
// as ./remote-drop). The temp-dir staging itself lives in ./remote-drop;
// the router, outgoing drag sessions and remote serve stay in ./dnd72. ---

import {
  cancelDropFrame,
  finishDropFrame,
  releaseRemoteDirFrame,
  requestRemoteChildFrame,
  requestRemoteFileFrame,
} from "./osc72";
import {
  createRemoteStaging,
  dedupeStagedName,
  DROP_TOO_LARGE,
  type RemoteStaging,
  safeEntryName,
} from "./remote-drop";
import { fileUriToPath } from "../fs/uri";
import type { NotifyLevel } from "../lib/notify-level";

// terminal-provided error text can be long or binary — keep one short line
// for the status bar; the full payload stays in the debug log
export const shortReason = (s: string): string => (s.length > 80 ? `${s.slice(0, 77)}…` : s) || "unknown error";

export type RemoteFetchDeps = {
  // emit a wire frame with its debug label (the router's logged writer)
  write(frame: string, label: string): void;
  log(msg: string): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  // per-request timeout (ms) + total staged-bytes cap; absent = production
  // defaults (injectable so tests don't wait out / fill up the prod values)
  remoteTimeoutMs?(): number | undefined;
  remoteMaxBytes?(): number | undefined;
  // landing: real folders copy, the trash view trashes the staged files
  inTrashView(): boolean;
  trashPaths(paths: string[]): Promise<void>;
  cwd(): string;
  runTransfer(op: "copy" | "move", destDir: string, srcs: string[], label: string): Promise<void>;
};

export type RemoteFetch = {
  readonly active: boolean;
  // abort the in-flight fetch (a null reason stays silent, e.g. DropLeave)
  abortCurrent(reason: string | null): void;
  receiveRemoteDrop(uriIdx: number, listText: string): Promise<void>;
  handleRemoteChunk(t: string, x: number, y: number, X: number, Y: number, m: boolean, payload: string): void;
};

export const createRemoteFetch = (deps: RemoteFetchDeps): RemoteFetch => {
  const write = deps.write;
  // --- remote drops (cross-machine, X=1): per-entry bytes are fetched with
  // t=r:x=idx:y=subidx (both 1-based) into a staging dir, then land through
  // the normal runTransfer path. Requests run strictly sequentially, so at
  // most one fetch is outstanding — responses are matched by key, and a
  // metadata-less chunk (continuations may omit all keys but m) continues it.
  type RemotePending = {
    key: string;
    chunks: string[];
    pendingBytes: number;
    X: number; // entry kind from the first chunk (NaN->0 file, 1 symlink, else dir handle)
    resolve: (data: Buffer, X: number) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  type RemoteFetchState = {
    token: number;
    // null only while the synchronous staging creation runs (no chunk can
    // arrive in that window — no request has gone out yet)
    staging: RemoteStaging | null;
    pending: RemotePending | null;
  };
  let remoteFetch: RemoteFetchState | null = null;
  let remoteToken = 0;

  const remoteKey = (x: number, y: number, Y: number, t: string): string | null => {
    if (!Number.isNaN(y) && !Number.isNaN(x)) return `${x}:${y}`;
    if (!Number.isNaN(Y) && !Number.isNaN(x)) return `Y${Y}:${x}`;
    // continuation chunks may carry no keys at all — they extend the pending fetch
    if (t === "" && remoteFetch?.pending) return remoteFetch.pending.key;
    return null;
  };

  // Cancel the in-flight remote fetch. The pending request is REJECTED:
  // before, it was only nulled, so the awaiting fetch hung FOREVER (a leaked
  // promise, a drop nobody finished, the one-in-flight-fetch rule broken).
  // The token scopes the cancel to THIS fetch: a newer one is left alone.
  const abortRemoteFetch = (token: number, reason: string | null): void => {
    const st = remoteFetch;
    if (!st || st.token !== token) return;
    remoteFetch = null;
    if (st.pending) {
      const p = st.pending;
      st.pending = null;
      clearTimeout(p.timer);
      p.reject(new Error(reason ?? "drop aborted"));
    }
    st.staging?.dispose();
    write(cancelDropFrame(), "remote drop aborted");
    if (reason) deps.notify(`Remote drop failed (${reason})`, "drop failed", "error");
  };

  // send one fetch request and resolve with the reassembled bytes + kind when
  // its EOF (empty payload, m=0) arrives; terminal errors and the timeout
  // reject instead. Timer spans the whole request (all its chunks).
  const awaitRemoteResponse = (frame: string, label: string, key: string): Promise<{ data: Buffer; X: number }> =>
    new Promise((resolve, reject) => {
      const st = remoteFetch;
      if (!st) {
        reject(new Error("drop ended"));
        return;
      }
      // the fetch this request belongs to — a settle must only clear ITS
      // own pending (a newer fetch may own the state by then)
      const token = st.token;
      const clearOwnPending = (): void => {
        if (remoteFetch?.token === token && remoteFetch.pending?.key === key) remoteFetch.pending = null;
      };
      const timer = setTimeout(() => {
        clearOwnPending();
        reject(new Error("timed out waiting for the terminal"));
      }, deps.remoteTimeoutMs?.() ?? 30000);
      st.pending = {
        key,
        chunks: [],
        pendingBytes: 0,
        X: NaN,
        resolve: (data, X) => {
          clearTimeout(timer);
          clearOwnPending();
          resolve({ data, X });
        },
        reject: (err) => {
          clearTimeout(timer);
          clearOwnPending();
          reject(err);
        },
        timer,
      };
      write(frame, label);
    });

  const fetchRemoteEntry = async (uriIdx: number, subIdx: number, dest: string): Promise<void> => {
    const { data, X } = await awaitRemoteResponse(
      requestRemoteFileFrame(uriIdx, subIdx),
      `remote fetch entry ${subIdx}`,
      `${uriIdx}:${subIdx}`,
    );
    await stageRemoteData(data, X, dest);
  };

  const fetchRemoteChild = async (handle: number, num: number, dest: string): Promise<void> => {
    const { data, X } = await awaitRemoteResponse(
      requestRemoteChildFrame(handle, num),
      `remote fetch child ${num} of ${handle}`,
      `Y${handle}:${num}`,
    );
    await stageRemoteData(data, X, dest);
  };

  // the staging record owns the temp dir, the name/symlink guards and the
  // byte cap; a fetch that outlives its drop is refused here
  const stageRemoteData = async (data: Buffer, X: number, dest: string): Promise<void> => {
    const staging = remoteFetch?.staging;
    if (!staging) throw new Error("drop ended");
    await staging.stage(data, X, dest);
  };

  const receiveRemoteDrop = async (uriIdx: number, listText: string): Promise<void> => {
    const lines = listText.split(/\r?\n/).filter(Boolean);
    if (!lines.length || lines.some((l) => !l.startsWith("file://"))) {
      write(cancelDropFrame(), "remote drop rejected");
      if (lines.length) deps.notify("Remote drop has unsupported entries (only file://)", "drop failed", "error");
      return;
    }
    if (remoteFetch) {
      // busy-guarded at t=M time; defensive — never interleave two fetches
      write(cancelDropFrame(), "remote drop busy");
      return;
    }
    // the staging dir is created up front so a mkdtemp throw routes through
    // the abort below (cancel frame + toast) instead of escaping as an
    // unhandled rejection out of the fire-and-forget finishDrop
    const token = ++remoteToken;
    remoteFetch = { token, staging: null, pending: null };
    let staging: RemoteStaging | null = null;
    try {
      staging = createRemoteStaging({
        maxBytes: () => deps.remoteMaxBytes?.(),
        fetchChild: (handle, num, dest) => fetchRemoteChild(handle, num, dest),
        releaseDir: (handle) => write(releaseRemoteDirFrame(handle), `remote release dir ${handle}`),
      });
      const st = remoteFetch;
      if (st) st.staging = staging;
      const staged: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        const p = fileUriToPath(line);
        const name = p ? safeEntryName(p) : null;
        if (!name) {
          // a single bad entry name must not abort the whole drop — skip it,
          // log, and continue with the remaining entries. We do not issue a
          // fetch request for it: the peer's response for the skipped subidx
          // arrives as a stray chunk and is logged+ignored (a stray chunk
          // never kills the drop), so the remaining requests stay aligned.
          deps.log(`remote drop: skipping bad entry ${JSON.stringify(line)}`);
          continue;
        }
        const dest = dedupeStagedName(staging.dir, name);
        await fetchRemoteEntry(uriIdx, i + 1, dest);
        staged.push(dest);
      }
      if (!staged.length) {
        // every entry was rejected — nothing to land, finish cleanly
        write(finishDropFrame(), "remote drop finished (no entries)");
        return;
      }
      // same landing as local drops: real folders copy (conflict/undo free),
      // the trash view trashes the staged files (trashinfo metadata)
      if (deps.inTrashView()) await deps.trashPaths(staged);
      else
        await deps.runTransfer(
          "copy",
          deps.cwd(),
          staged,
          `drop ${staged.length} item${staged.length === 1 ? "" : "s"}`,
        );
      write(finishDropFrame(), "remote drop finished");
    } catch (err) {
      // protocol-level failure (bad X, oversized, fetch timeout, symlink
      // escape): abort the drop and clean up. Per-entry name problems are
      // skipped above, never raised here.
      const reason = err instanceof Error ? err.message : String(err);
      // The fetch ENDED — exactly one of {EOF, timer, terminal error, abort}
      // settled the pending request. This is the proof the awaiting fetch
      // settled: before, an abort only NULLED the pending, so the awaiting
      // fetch hung forever (leaked promise, leaked staging dir, drop never
      // acked).
      deps.log(`remote drop failed · ${shortReason(reason)}`);
      abortRemoteFetch(token, shortReason(reason));
    } finally {
      // only THIS fetch's record is cleared — a newer one may own it
      if (remoteFetch?.token === token) remoteFetch = null;
      staging?.dispose();
    }
  };

  // route one t=r/t=R/t="" frame into the pending fetch; anything unmatched is
  // logged and ignored (a stray chunk must not kill the drop)
  const handleRemoteChunk = (
    t: string,
    x: number,
    y: number,
    X: number,
    Y: number,
    m: boolean,
    payload: string,
  ): void => {
    const st = remoteFetch;
    if (!st) return;
    if (t === "R") {
      const reason = shortReason(payload.split(":")[0] || "terminal error");
      st.pending?.reject(new Error(reason));
      return;
    }
    const key = remoteKey(x, y, Y, t);
    if (!key || !st.pending || st.pending.key !== key) {
      deps.log(`remote stray chunk t=${JSON.stringify(t)} key=${key ?? "none"}`);
      return;
    }
    const pending = st.pending;
    // first chunk carries the full meta (continuations may omit keys) — its X
    // decides file (0/absent) vs symlink (1) vs dir (handle)
    if (pending.chunks.length === 0 && t !== "") pending.X = Number.isNaN(X) ? 0 : X;
    pending.pendingBytes += Math.ceil((payload.length * 3) / 4); // b64 chars -> decoded bytes
    // cap check is the SAME predicate the staging writer uses, just applied
    // to the reassembled-but-not-yet-staged bytes
    const staging = st.staging;
    if (staging && !staging.fitsPending(pending.pendingBytes)) {
      pending.reject(new Error(DROP_TOO_LARGE));
      return;
    }
    pending.chunks.push(payload);
    // end of data is an empty payload with m=0 (same rule as the local path)
    if (!payload && !m) {
      const data = Buffer.concat(pending.chunks.map((c) => Buffer.from(c, "base64")));
      // a metadata-less first chunk leaves X unknown (spec-violating peer —
      // the first chunk must carry meta) — default to file, never dir
      pending.resolve(data, Number.isNaN(pending.X) ? 0 : pending.X);
    }
  };

  return {
    get active() {
      return remoteFetch !== null;
    },
    abortCurrent: (reason: string | null): void => {
      if (remoteFetch) abortRemoteFetch(remoteFetch.token, reason);
    },
    receiveRemoteDrop,
    handleRemoteChunk,
  };
};
