// --- OSC 72 (kitty drag-and-drop) state machine: outgoing drag sessions,
// incoming drop payloads and the self-drop hover/highlight routing, as a
// factory with injected UI callbacks (same seam as grid-input.ts). The wire
// frames and payload decoding live in ./osc72 (pure, byte-exact with yazi);
// the remote fetch/reassembly lives in ./remote-fetch, and the remote-drop
// temp dir, staged tree and byte cap live in ./remote-drop;
// everything renderer-coupled (hit-testing, tile visuals, place hover)
// arrives via ctx. ---

import path from "node:path";
import { closeSync, openSync, readdirSync, readlinkSync, readSync, statSync } from "node:fs";
import {
  agreeDragFrame,
  agreeDropFrame,
  agreeSelfDropFrame,
  cancelDropFrame,
  dragIconFrame,
  dragOutEnableFrame,
  dropDisableFrame,
  dropInEnableFrame,
  dropMachineIdFrame,
  dropPayloadToPaths,
  finishDropFrame,
  finishSelfDropFrame,
  parseOsc72Meta,
  presentDragFrames,
  rejectHoverFrame,
  serveDataFrames,
  serveErrorFrame,
  startDragFrame,
  startDropFrame,
  uriListPayload,
} from "./osc72";
import { createRemoteFetch, shortReason } from "./remote-fetch";
import { gridDrag, TileVisual, type GridTileRef, type TileVisualMode } from "../input/grid-input";
import type { ClipItem } from "../lib/file-op-types";
import { trashFilesDir } from "../fs/fsutil";
import type { NotifyLevel } from "../lib/notify-level";

// "]72;<meta>;<payload>" → { meta, payload } — ST/BEL/8-bit terminators are
// stripped; null when the sequence isn't OSC 72
export const splitOsc72Seq = (seq: string): { meta: string; payload: string } | null => {
  const start = seq.indexOf("]72;");
  if (start < 0) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: OSC terminators (ST/BEL) are control bytes
  const body = seq.slice(start + 4).replace(/(\x1b\\|\x07|\x9c)$/, "");
  const sep = body.indexOf(";");
  return { meta: sep < 0 ? body : body.slice(0, sep), payload: sep < 0 ? "" : body.slice(sep + 1) };
};

// cap on ONE incoming drop's reassembled uri-list (base64 chars: ~bytes) —
// generous enough that no real uri-list reaches it, small enough that a
// stalled/runaway sender cannot grow `incoming.payload` without bound and
// wedge the busy guard until a leave/error frame happens to arrive
export const LOCAL_DROP_MAX_BYTES = 16 * 1024 * 1024;

export type DropTarget = { kind: "folder" | "place" | "terminal"; path: string };

export type Dnd72Ctx = {
  log(msg: string): void;
  // emit a wire frame (stdout in the app; captured in tests)
  writeFrame(s: string): void;
  // resolve a terminal cell to an internal drop target (folder tile or place);
  // dragPaths lets the hit filter exclude the tiles being dragged
  hitTargetAt(x: number, y: number, dragPaths: string[] | null): DropTarget | null;
  tileRefs: Map<string, GridTileRef>;
  setTileVisual(key: string, mode: TileVisualMode): void;
  // sidebar place highlight while a self-drop hovers it
  hoverPlace(path: string): void;
  clearHoverPlace(): void;
  // embedded terminal as a self-drop target: a plain kitty drag released over
  // the pane pastes the payload like the internal ctrl+drag drop does.
  // Optional so old fakes keep working — absent means "no terminal target".
  isTerminalOpen?(): boolean;
  hoverTerminal?(hot: boolean): void;
  pasteToTerminal?(paths: string[]): boolean;
  // pointer is about to be grabbed by the terminal — end the internal drag
  finishDrag(): void;
  escMenuOpen(): boolean;
  fileMenuOpen(): boolean;
  trashPaths(paths: string[]): Promise<void>;
  moveInto(destDir: string, items: ClipItem[]): Promise<void>;
  runTransfer(op: "copy" | "move", destDir: string, srcs: string[], label: string): Promise<void>;
  cwd(): string;
  virtualCwd(): boolean;
  // trash view — external drops land in Trash: route them through trashPaths
  // (trashinfo metadata), never a raw copy into Trash/files
  inTrashView(): boolean;
  // live drag state stays on the status bar (transient, reclaimed after);
  // outcomes (sent/failed) surface as leveled toasts
  setStatusMsg(msg: string): void;
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  // hashed local machine id for the drop-side declaration (lets kitty flag
  // cross-machine payloads with X=1). Absent = unknown, id frame is skipped.
  machineId?(): string;
  // per-request timeout for remote file fetches (ms) + total staged-bytes cap;
  // injectable so tests don't wait out / fill up the production values
  remoteTimeoutMs?(): number;
  remoteMaxBytes?(): number;
  // local uri-list reassembly cap; absent = LOCAL_DROP_MAX_BYTES (injectable
  // so tests don't fill up the production value)
  localMaxBytes?(): number;
  // sanctioned OSC receiver — never a second process.stdin listener
  subscribeOsc(cb: (seq: string) => void): void;
};

export const makeDnd72 = (ctx: Dnd72Ctx) => {
  const write = (s: string, label: string): void => {
    ctx.log(`tx ${label}`);
    try {
      ctx.writeFrame(s);
    } catch {}
  };

  const enableDrops = (): void => {
    // id omitted when unknown — without it kitty treats every drop as local
    // (today's behavior); declared, kitty flags cross-machine payloads (X=1)
    const id = ctx.machineId?.() ?? "";
    write(dragOutEnableFrame(id), "enable drag-out");
    write(dropInEnableFrame(), "enable drop-in");
    // drop-side declaration rides a second frame (kitty Go StartAcceptingDrops order)
    if (id) write(dropMachineIdFrame(id), "enable drop machine-id");
  };
  const disableDrops = (): void => write(dropDisableFrame(), "disable drop");

  // --- session state ---
  // The incoming drop's ONE explicit state. `null` = no drop in flight
  // (the busy guard reads it directly). `remote` is set when ANY chunk
  // carries X=1 (the flag is not guaranteed to ride the first chunk).
  type IncomingDrop = { idx: number; payload: string; remote: boolean };
  let incoming: IncomingDrop | null = null;
  // the drop is over — ONE place clears the record (the busy guard, leave,
  // the error branch and the finish all go through here)
  const clearIncoming = (): void => {
    incoming = null;
  };
  // Append one reassembly chunk. False means the cap was exceeded and the
  // drop was aborted (record cleared, cancel frame sent, user notified), so
  // a later drop is accepted instead of wedging on the busy guard.
  const appendIncoming = (payload: string): boolean => {
    if (!incoming) return false;
    const cap = ctx.localMaxBytes?.() ?? LOCAL_DROP_MAX_BYTES;
    if (incoming.payload.length + payload.length > cap) {
      const size = incoming.payload.length + payload.length;
      clearIncoming();
      write(cancelDropFrame(), "local drop too large");
      ctx.log(`local drop aborted: uri-list ${size} bytes exceeds cap ${cap}`);
      ctx.notify("Drop failed (uri-list too large)", "drop failed", "error");
      return false;
    }
    incoming.payload += payload;
    return true;
  };
  let dragPaths: string[] | null = null;
  // entries behind the outgoing drag, in presented order — t=k serve requests
  // resolve their 1-based idx against this (cleared with dragPaths)
  let dragEntries: ClipItem[] | null = null;
  let dragOp = 1; // 1 copy / 2 move
  // dir-handle counter for served subtrees (0/1 are file/symlink, never handles)
  let serveHandle = 1;
  let selfTargetKey: string | null = null; // folder tile currently highlighted
  // session whose self-drop already finished — the end event (t=e:x=4:y=1,
  // canceled=true) that follows every accepted drop must not overwrite the
  // status with "drag cancelled" after a successful internal move
  let selfDropDoneSession = -1;
  let endTimer: ReturnType<typeof setTimeout> | null = null;
  let endTimerSession = 0; // which drag session the pending epilogue belongs to
  // monotonically rising session token: the deferred end epilogue closes over
  // the token it belongs to, so a stale timer firing inside a NEWER session
  // can neither read the new session's live op (a copy drag's sources were
  // trashed when the new drag was a move) nor clear the new session's state
  let dragSession = 0;

  const clearSelfDropHighlight = (): void => {
    if (selfTargetKey) {
      const r = ctx.tileRefs.get(selfTargetKey);
      if (r && !r.selected) ctx.setTileVisual(selfTargetKey, TileVisual.Rest);
      selfTargetKey = null;
    }
  };

  // kitty renders this text badge next to the cursor for the whole drag session —
  // the visual feedback we lose by handing the pointer to the OS
  const sendDragIcon = (n: number): void => {
    write(dragIconFrame(n), "drag icon");
  };

  // length of the unpadded base64 payload, for the debug label only
  const dropPayloadLength = (paths: string[]): number => uriListPayload(paths).length;

  const presentDragUriList = (entries: ClipItem[]): void => {
    // directory URLs MUST end with / or the far side reads them as files;
    // the slash survives percentEncodePath (empty trailing segment)
    const paths = entries.map((e) => (e.isDir && !e.path.endsWith("/") ? `${e.path}/` : e.path));
    const [dataFrame, endFrame] = presentDragFrames(paths);
    write(dataFrame, `present drag ${dropPayloadLength(paths)} b64 chars`);
    write(endFrame, "present drag end");
  };

  const beginDrag = (entries: ClipItem[]): void => {
    // a drag starting inside a previous session's 700ms end window must not
    // inherit the stale epilogue: it would wipe THIS payload and read THIS
    // session's op against the OLD session's paths
    dragSession++;
    dragPaths = entries.map((e) => e.path);
    dragEntries = entries;
    serveHandle = 1;
    dragOp = 1;
    selfDropDoneSession = -1;
    ctx.finishDrag(); // pointer is about to be grabbed by the terminal
    write(agreeDragFrame(), "agree drag either");
    presentDragUriList(entries);
    sendDragIcon(entries.length);
    write(startDragFrame(), "start drag");
    ctx.setStatusMsg(
      `Dragging ${entries.length} item${entries.length === 1 ? "" : "s"} — drop into another app or a folder`,
    );
  };

  // self-dropped back onto tfm: route to the folder/place under the cursor,
  // otherwise cancel — this is what makes one plain drag serve both worlds.
  // Returns the resolved target so the caller answers kitty's hover offer
  // (agree/reject per hover — without an answer kitty marks the drop as not
  // accepted and cancels it on release, so the t=M below never arrives).
  const setTermCue = (hot: boolean): void => {
    try {
      ctx.hoverTerminal?.(hot);
    } catch {}
  };

  const handleSelfDropHover = (x: number, y: number): DropTarget | null => {
    clearSelfDropHighlight();
    const target = x >= 0 ? ctx.hitTargetAt(x, y, dragPaths) : null;
    ctx.log(`self hover ${x},${y} -> ${target ? `${target.kind}:${target.path}` : "none"}`);
    if (!target) {
      ctx.clearHoverPlace();
      setTermCue(false);
      return null;
    }
    if (target.kind === "terminal") {
      // the pane must be open: accepting into a dead host strands the accept
      const open = ctx.isTerminalOpen?.() ?? false;
      ctx.clearHoverPlace();
      if (open) setTermCue(true);
      return open ? target : null;
    }
    setTermCue(false);
    if (target.kind === "folder") {
      selfTargetKey = target.path;
      // a folder tile wins over any previous place hover highlight
      ctx.clearHoverPlace();
      ctx.setTileVisual(target.path, TileVisual.Selected);
    } else {
      ctx.hoverPlace(target.path);
    }
    return target;
  };

  const finishSelfDrop = async (x: number, y: number): Promise<void> => {
    ctx.log(`self drop at ${x},${y}`);
    if (endTimer && endTimerSession === dragSession) {
      // this session's own pending epilogue is superseded by a self drop;
      // an OLDER session's deferred epilogue still runs — cancelling it here
      // would skip its move-semantics source cleanup (the trash)
      clearTimeout(endTimer);
      endTimer = null;
    }
    const paths = dragPaths;
    selfDropDoneSession = dragSession;
    const target = ctx.hitTargetAt(x, y, dragPaths);
    clearSelfDropHighlight();
    ctx.clearHoverPlace();
    setTermCue(false);
    dragPaths = null;
    dragEntries = null;
    if (!paths?.length || !target) {
      write(cancelDropFrame(), "self drop rejected");
      ctx.setStatusMsg("drag cancelled");
      return;
    }
    // the embedded terminal pastes the payload (quoted paths, like the
    // internal ctrl+drag drop) — never a move/copy/transfer
    if (target.kind === "terminal") {
      let pasted = false;
      try {
        pasted = ctx.isTerminalOpen?.() === true && (ctx.pasteToTerminal?.(paths) ?? false);
      } catch {}
      write(
        pasted ? finishSelfDropFrame() : cancelDropFrame(),
        pasted ? "self drop to terminal" : "self drop rejected",
      );
      if (!pasted) ctx.setStatusMsg("drag cancelled");
      return;
    }
    const destDir = target.path;
    write(finishSelfDropFrame(), "self drop accepted");
    // same routing as tile/place drops: conflict prompt, undo units, honest counts —
    // never silently skip collisions; the trash place must go through
    // trashPaths (own .trashinfo writer), not raw-move
    if (destDir === trashFilesDir()) {
      void ctx.trashPaths(paths);
      return;
    }
    const items: ClipItem[] = paths.map((p) => ({
      path: p,
      isDir:
        ctx.tileRefs.get(p)?.isDir ??
        (() => {
          try {
            return statSync(p).isDirectory();
          } catch {
            return false;
          }
        })(),
    }));
    await ctx.moveInto(destDir, items);
  };

  // --- remote drops (cross-machine, X=1): the fetch/reassembly flow lives
  // in ./remote-fetch; the router below only routes frames into it, checks
  // `active` for the busy guard, and aborts it on DropLeave. ---
  const remoteFetchCtl = createRemoteFetch({
    write,
    log: (msg) => ctx.log(msg),
    notify: (msg, title, level) => ctx.notify(msg, title, level),
    remoteTimeoutMs: () => ctx.remoteTimeoutMs?.(),
    remoteMaxBytes: () => ctx.remoteMaxBytes?.(),
    inTrashView: () => ctx.inTrashView(),
    trashPaths: (paths) => ctx.trashPaths(paths),
    cwd: () => ctx.cwd(),
    runTransfer: (op, destDir, srcs, label) => ctx.runTransfer(op, destDir, srcs, label),
  });

  // --- remote serve (dragging TO a remote machine): the terminal requests our
  // entries with t=k:x=idx (1-based into the presented uri-list). Files serve
  // bytes, symlinks serve X=1 + target, dirs serve X=handle + NUL names and
  // then push EVERY child recursively (breadth-first — the terminal never
  // requests children itself). Read failures answer t=E so the terminal
  // aborts the drag instead of hanging on a missing EOF.
  const posixName = (err: unknown): string => {
    const code =
      err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string"
        ? ((err as NodeJS.ErrnoException).code ?? "")
        : "";
    return /^[A-Z]+$/.test(code) ? code : "EIO";
  };

  // readlink first so links classify as links even when dangling (statSync
  // follows them); anything else yields null (missing, fifo, socket, …)
  const kindOf = (p: string): "link" | "dir" | "file" | null => {
    try {
      readlinkSync(p);
      return "link";
    } catch {}
    try {
      const st = statSync(p);
      if (st.isDirectory()) return "dir";
      if (st.isFile()) return "file";
      return null;
    } catch {
      return null;
    }
  };

  // one file streamed as serveDataFrames' exact wire shape: 4096-char b64
  // chunks (m=1, last m=0) then the empty m=0 EOF frame. 3072 raw bytes encode
  // to exactly one 4096-char chunk with no padding, so block boundaries never
  // split a 3-byte group and the tail is the only padded chunk. Reading one
  // block at a time keeps peak memory at the block, not several times the file.
  const serveFile = (fsPath: string, meta: string, label: string): void => {
    const fd = openSync(fsPath, "r");
    try {
      const block = 3072;
      const buf = Buffer.alloc(block);
      const emit = (chunk: string, last: boolean): void =>
        write(`\x1b]72;${meta}:m=${last ? 0 : 1};${chunk}\x1b\\`, `${label} file`);
      let pending: string | null = null;
      let filled = 0;
      for (;;) {
        const n = readSync(fd, buf, filled, block - filled, null);
        if (n === 0) break;
        filled += n;
        // a short read would misalign base64 (chunk must be a multiple of 3
        // bytes), so top the block up before encoding it
        if (filled < block) continue;
        if (pending !== null) emit(pending, false);
        pending = buf.toString("base64");
        filled = 0;
      }
      if (filled > 0) {
        if (pending !== null) emit(pending, false);
        pending = buf.subarray(0, filled).toString("base64").replace(/=+$/, "");
      }
      if (pending !== null) emit(pending, true);
      write(`\x1b]72;${meta}:m=0\x1b\\`, `${label} file`);
    } finally {
      closeSync(fd);
    }
  };

  const serveDragPath = (fsPath: string, meta: string, label: string): void => {
    const kind = kindOf(fsPath);
    try {
      if (kind === "link") {
        const target = readlinkSync(fsPath);
        const b64 = Buffer.from(target, "utf8").toString("base64").replace(/=+$/, "");
        for (const f of serveDataFrames(`${meta}:X=1`, b64)) write(f, `${label} symlink`);
        return;
      }
      if (kind === "dir") {
        serveDragDir(fsPath, meta, label);
        return;
      }
      if (kind === "file") {
        serveFile(fsPath, meta, label);
        return;
      }
    } catch (err) {
      write(serveErrorFrame(posixName(err)), `${label} read failed`);
      return;
    }
    // classified as nothing (vanished between kindOf and the read, or a
    // fifo/socket) — report the stat errno so the terminal aborts the drag
    let code = "EIO";
    try {
      statSync(fsPath);
    } catch (err) {
      code = posixName(err);
    }
    write(serveErrorFrame(code), `${label} unreadable`);
  };

  const serveDragDir = (fsPath: string, meta: string, label: string): void => {
    // BFS: the terminal never requests children itself — every level's names
    // go out with a fresh handle and the whole next level is enqueued
    const queue: Array<{ dir: string; meta: string; handle: number }> = [
      { dir: fsPath, meta, handle: ++serveHandle + 1 },
    ];
    try {
      while (queue.length) {
        const item = queue.shift();
        if (!item) break;
        const names: string[] = [];
        for (const name of readdirSync(item.dir)) {
          if (kindOf(path.join(item.dir, name))) names.push(name);
        }
        const b64 = Buffer.from(names.join("\0"), "utf8").toString("base64").replace(/=+$/, "");
        for (const f of serveDataFrames(`${item.meta}:X=${item.handle}`, b64)) write(f, `${label} dir`);
        names.forEach((name, n) => {
          const childMeta = `${item.meta}:Y=${item.handle}:y=${n + 1}`;
          const child = path.join(item.dir, name);
          if (kindOf(child) === "dir") queue.push({ dir: child, meta: childMeta, handle: ++serveHandle + 1 });
          else serveDragPath(child, childMeta, `${label} child`);
        });
      }
    } catch (err) {
      write(serveErrorFrame(posixName(err)), `${label} dir failed`);
    }
  };

  const handleServeRequest = (idx: number): void => {
    const entries = dragEntries;
    if (!entries) {
      ctx.log(`serve request x=${idx} with no session — ignored`);
      return;
    }
    const entry = entries[idx - 1];
    if (!entry) {
      write(serveErrorFrame("EINVAL", `entry ${idx} out of range`), "serve out of range");
      return;
    }
    serveDragPath(entry.path, `t=k:x=${idx}`, `serve entry ${idx}`);
  };

  const finishDrop = async (idx: number): Promise<void> => {
    // only the drop THIS index belongs to may be finished — a stale finish
    // for an older index must not clear the live drop's state
    if (!incoming || incoming.idx !== idx) {
      write(finishDropFrame(), `finish drop idx=${idx} stale`);
      return;
    }
    const drop = incoming;
    clearIncoming();
    const b64 = drop.payload;
    const remote = drop.remote;
    if (!b64) {
      write(finishDropFrame(), `finish drop idx=${idx}`);
      return;
    }
    const text = Buffer.from(b64, "base64").toString("utf8");
    if (ctx.virtualCwd()) {
      // virtual places have no folder to land in — refuse before any fetching
      write(remote ? cancelDropFrame() : finishDropFrame(), `finish drop idx=${idx} refused`);
      ctx.notify("Drops land in a real folder", "drop", "info");
      return;
    }
    if (remote) {
      // cross-machine payload: fetch each entry's bytes (t=r y=subidx) into
      // staging, then land through the normal copy path. The finish handshake
      // goes out only after the transfer — it means "drop completed".
      await remoteFetchCtl.receiveRemoteDrop(idx, text);
      return;
    }
    write(finishDropFrame(), `finish drop idx=${idx}`);
    ctx.log(`drop complete, uri-list bytes=${Buffer.from(b64, "base64").length}`);
    const paths = dropPayloadToPaths(text);
    ctx.log(`paths: ${paths.join(" | ") || "(none)"}`);
    if (!paths.length) return;
    // dropping onto Trash trashes (same as the trash-place self-drop route)
    if (ctx.inTrashView()) {
      void ctx.trashPaths(paths);
      return;
    }
    await ctx.runTransfer("copy", ctx.cwd(), paths, `drop ${paths.length} item${paths.length === 1 ? "" : "s"}`);
  };

  const handleOsc72 = (meta: string, payload: string): void => {
    const { t, x, y, m, X, Y } = parseOsc72Meta(meta);

    // --- outgoing drag session ---
    // middle-button drags go external (OS session + icon badge); left drags are
    // declined so the internal move flow keeps the pointer and its UI feedback
    if (t === "o" && x >= 0) {
      const want = !gridDrag.ctrl && !!gridDrag.keys?.length && !ctx.escMenuOpen() && !ctx.fileMenuOpen();
      ctx.log(
        `drag offer x=${x} y=${y} ctrl=${gridDrag.ctrl} accept=${want} keys=${gridDrag.keys?.length ?? -1} menu=${ctx.escMenuOpen()} fmenu=${ctx.fileMenuOpen()}`,
      );
      if (!want || !gridDrag.keys) return; // left-drag: kitty falls back to normal mouse events
      beginDrag(gridDrag.keys);
      return;
    }
    if (t === "e") {
      if (x === 2) {
        dragOp = y === 2 ? 2 : 1;
        ctx.log(`drag op=${dragOp === 2 ? "move" : "copy"}`);
      } else if (x === 3) {
        ctx.log(`drag landed op=${dragOp}`);
      } else if (x === 4) {
        const canceled = y !== 0;
        ctx.log(`drag end canceled=${canceled} op=${dragOp}`);
        // snapshot EVERYTHING the epilogue needs at end time — the timer may
        // fire after a newer session began, and the live values then belong
        // to that newer session
        const seqAtEnd = dragSession;
        const pathsAtEnd = dragPaths;
        const opAtEnd = dragOp;
        const selfDoneAtEnd = selfDropDoneSession === seqAtEnd;
        const finishExternal = (): void => {
          if (!canceled && pathsAtEnd) {
            // released over another app: honor move semantics by trashing our copies
            if (opAtEnd === 2) void ctx.trashPaths(pathsAtEnd);
            else
              ctx.notify(
                `Sent ${pathsAtEnd.length} item${pathsAtEnd.length === 1 ? "" : "s"}`,
                "drag & drop",
                "success",
              );
          } else if (canceled && !selfDoneAtEnd) ctx.setStatusMsg("drag cancelled");
          if (dragSession === seqAtEnd) {
            dragPaths = null;
            dragEntries = null;
            clearSelfDropHighlight();
          }
        };
        if (endTimer && endTimerSession === dragSession) {
          // duplicate end events for the same session — reschedule, don't stack
          clearTimeout(endTimer);
          endTimer = null;
        }
        // a self-drop M may still be in flight behind the end event — defer
        if (!canceled && pathsAtEnd) {
          endTimerSession = seqAtEnd;
          endTimer = setTimeout(finishExternal, 700);
        } else finishExternal();
      } else if (x === 5 && dragEntries) {
        ctx.log("drag send request");
        presentDragUriList(dragEntries);
      }
      return;
    }

    // --- self-drop: hover/drop events landing back on tfm during OUR session ---
    if ((t === "m" || t === "M") && dragPaths) {
      if (x === -1 && y === -1) {
        clearSelfDropHighlight();
        ctx.clearHoverPlace();
        setTermCue(false);
        return;
      }
      if (t === "m") {
        const target = handleSelfDropHover(x, y);
        write(target ? agreeSelfDropFrame() : rejectHoverFrame(), target ? "self drop agree" : "self drop reject");
        return;
      }
      void finishSelfDrop(x, y); // M — dropped on ourselves
      return;
    }

    // DropLeave
    if (t === "m" && x === -1 && y === -1) {
      ctx.log("leave");
      clearIncoming();
      // a drag leaving mid-fetch aborts it silently — the user dragged away,
      // there is nothing to report. The abort REJECTS the pending request,
      // so the awaiting fetch settles instead of hanging forever.
      if (remoteFetchCtl.active) remoteFetchCtl.abortCurrent(null);
      return;
    }

    // a remote fetch owns every t=r/t=R frame until it settles (a second drop
    // is refused at t=M time, so nothing else can be in flight); metadata-less
    // continuation chunks (t="") belong to it too
    if (remoteFetchCtl.active && (t === "r" || t === "R" || t === "")) {
      remoteFetchCtl.handleRemoteChunk(t, x, y, X, Y, m, payload);
      return;
    }

    if (t === "m" || t === "M") {
      const mimes = payload.split(/\s+/).filter(Boolean);
      const idx = mimes.indexOf("text/uri-list");
      ctx.log(`${t === "M" ? "ready" : "enter"} mimes=[${mimes}] uriIdx=${idx} busy=${incoming !== null}`);
      // one in-flight drop AND one in-flight remote fetch at most — a second
      // t=M while fetching would interleave indistinguishable responses
      if (idx < 0 || incoming !== null || remoteFetchCtl.active) return;
      write(agreeDropFrame(), "agree copy");
      if (t === "M") {
        // kitty's mime indices are 1-based (yazi requests ipairs index)
        incoming = { idx: idx + 1, payload: "", remote: false };
        write(startDropFrame(incoming.idx), `start drop uriIdx=${idx} wire=${incoming.idx}`);
      }
      return;
    }
    if (t === "r" && incoming && x === incoming.idx) {
      // X=1 flags a cross-machine payload. It can ride ANY chunk — the first
      // one is not guaranteed to carry it.
      if (X === 1) incoming.remote = true;
      if (!appendIncoming(payload)) return;
      // presence of payload or m=1 means more chunks are coming
      if (!payload && !m) void finishDrop(incoming.idx);
      return;
    }
    // keyless continuation chunk (kitty sends `m=1;<data>` after the first
    // chunk): it extends the in-flight drop's reassembly. Without this a
    // >3KB uri-list never completes and the in-flight drop wedges every
    // later drop.
    if (t === "" && incoming) {
      if (!appendIncoming(payload)) return;
      if (!payload && !m) void finishDrop(incoming.idx);
      return;
    }
    if (t === "R") {
      ctx.log(`drop error: ${payload}`);
      // the drop is OVER (the source gave up) — the record must be cleared
      // here too, or the busy guard refuses every LATER drop for the rest
      // of the session (silently: no frame, no message)
      clearIncoming();
      const summary = `Drop failed (${shortReason(payload)})`;
      ctx.notify(summary, "drop failed", "error");
      return;
    }
    if (t === "k") {
      // terminal requests our entry bytes (dragging to a remote machine) —
      // idx is 1-based into the presented uri-list
      handleServeRequest(x);
      return;
    }
    if (t === "E") {
      // kitty ACKs our StartDrag with `E:OK` ~5ms after every ACCEPTED drag
      // and the session continues normally — only a non-OK payload is a real
      // failure (every E in the wild has been exactly "OK"; a genuine reason
      // names itself, so the match stays tight). A bare `E` (empty payload)
      // is the same ack, not an error.
      if (!payload.trim() || payload.trim().toLowerCase() === "ok") {
        ctx.log("drag acknowledged");
        return;
      }
      ctx.log(`drag offer error: ${payload}`);
      const summary = `Drag failed (${shortReason(payload)})`;
      ctx.notify(summary, "drag failed", "error");
      return;
    }
    ctx.log(`unhandled osc72 type t=${JSON.stringify(t)} x=${x} y=${y} payloadLen=${payload.length}`);
  };

  ctx.subscribeOsc((seq: string) => {
    const parts = splitOsc72Seq(seq);
    if (parts) handleOsc72(parts.meta, parts.payload);
  });

  return { handleOsc72, enableDrops, disableDrops };
};
