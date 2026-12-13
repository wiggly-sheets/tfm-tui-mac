// --- Network location wiring: the sidebar's "+ → Connect to Server…" and
// disconnect actions, plus the macOS /Volumes watcher that keeps the Devices /
// Network groups honest. Moved out of chrome.ts, which is sidebar, tab strip,
// toolbar, menu and dialogs only.
//
// Linux: connect through gvfs, driving credential prompts through the shared
// text overlay, then refresh places and navigate the FUSE path. `gio` is
// spawned argv-array (never shelled) with stdin/stdout pipes the app scripts,
// so gio's own terminal prompt never touches the TUI.
// Darwin: `open <uri>` hands auth to Finder and the volume lands under
// /Volumes (polled on a longer budget — Finder auth takes seconds); disconnect
// is `diskutil unmount` on the resolved mount path.
//
// The prompt overlay, navigation and toasts arrive injected: the keymap wires
// last (TDZ), so every one of them is only read while a mount runs. ---

import path from "node:path";
import { readdir } from "node:fs/promises";
import { loadSystemPlaces, type SystemPlaces } from "../fs/places";
import { buildMountArgs, buildUnmountArgs, gvfsRoot, takeGioPrompt, type GioPrompt } from "../fs/network";
import { diskutilBin, diskutilUnmountArgv, isDarwin } from "../fs/darwin";
import { darwinNetworkMounts, makeNetworkActions, watchDarwinVolumes, type GioResult } from "../fs/netmount";
import { debounced, errMessage } from "../lib/uiutil";
import type { NotifyLevel } from "../lib/notify-level";
import { dlog } from "../app/log";

export type NetworkWiring = {
  // with no arg opens the "Connect to Server…" prompt; with a URI connects
  // straight to a saved connection
  connectServer(raw?: string): void;
  disconnectServer(mountPath: string, uri?: string): void;
  // stop the /Volumes watcher (quit path); a no-op off macOS
  stop(): void;
};

export const wireNetwork = (deps: {
  getPrompt: () => {
    open(o: {
      title: string;
      placeholder?: string;
      okLabel?: string;
      initial?: string;
      password?: boolean;
    }): Promise<string | null>;
    close(): void;
  };
  notify(msg: string, title?: string, level?: NotifyLevel): void;
  nav: { renderAll(sys?: SystemPlaces): void; navigate(dir: string): void; setStatusMsg(msg: string): void };
  // boot home dir — the disconnect path leaves a share by navigating here
  home: string;
  // live active-pane cwd
  cwd(): string;
}): NetworkWiring => {
  const { nav, notify } = deps;
  const GIO_TIMEOUT_MS = 120_000;

  const runGio = async (args: string[], interactive: boolean): Promise<GioResult> => {
    // separate closure so the narrowed Subprocess subtype survives the
    // try/catch below (an explicit Bun.Subprocess annotation widens stdout/
    // stdin back to number|stream unions and nothing typechecks afterwards)
    const spawnGioProc = (a: string[], i: boolean) =>
      Bun.spawn(["gio", ...a], {
        stdin: i ? "pipe" : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        // LC_ALL=C pins the prompt labels to English (User/Password/Domain) so
        // takeGioPrompt's matcher is deterministic under any user locale
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      });
    let proc: ReturnType<typeof spawnGioProc>;
    try {
      proc = spawnGioProc(args, interactive);
    } catch (err) {
      // missing gio binary: Bun throws ENOENT synchronously — degrade to a
      // failure result (connect/disconnect already toast GioResult failures)
      // instead of an unhandled rejection out of the fire-and-forget wrapper
      return { code: 127, stdout: "", stderr: errMessage(err) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let escalateTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let cancelled = false;
    // readers are assigned when the drains start (below terminate, which
    // the drains' own prompt answers can trigger); cancelReaders is the
    // escalation-time settle for a pipe a descendant still holds open
    // structural reader type: the narrowed spawn subtype's reader carries
    // a readMany the lib DOM reader type also demands — only cancel and
    // releaseLock are used here, so name exactly those
    let outReader: { cancel(): Promise<void>; releaseLock(): void } | undefined;
    let errReader: { cancel(): Promise<void>; releaseLock(): void } | undefined;
    const cancelReaders = (): void => {
      void outReader?.cancel().catch(() => {});
      void errReader?.cancel().catch(() => {});
    };
    const terminate = (): void => {
      try {
        proc.kill("SIGTERM");
      } catch {}
      // a SIGTERM-immune gio (wedged GVFS/FUSE) would hold `await proc.exited`
      // forever — escalate once to SIGKILL, cleared once the drains settle
      // below. Readers cancel HERE, at SIGKILL time (the bat/plugin-install
      // mirror), not at SIGTERM: gio gets its grace window to flush the
      // last prompt output before the partial buf is kept as-is.
      if (escalateTimer === undefined) {
        escalateTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
          cancelReaders();
        }, 2000);
      }
    };
    const arm = (): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
        // the credential prompt may be mid-open above a dead proc — settle
        // it as cancel so answerPrompt's await resolves instead of hanging
        try {
          deps.getPrompt().close();
        } catch {}
      }, GIO_TIMEOUT_MS);
    };
    arm();
    let buf = "";
    let stderr = "";

    const answerPrompt = async (p: GioPrompt): Promise<void> => {
      if (p.message) {
        // last line is the specific ask ("Enter user and password for …");
        // the first is a generic "Authentication Required"
        const line = p.message.split("\n").filter(Boolean).pop();
        if (line) nav.setStatusMsg(line.slice(0, 120));
      }
      let answer: string | null = null;
      try {
        answer = await deps.getPrompt().open({
          title: p.title,
          ...(p.default ? { initial: p.default } : {}),
          ...(p.kind === "choice" ? { placeholder: "Number" } : {}),
          okLabel: p.kind === "choice" ? "Send" : "OK",
          password: p.password,
        });
      } catch {
        // renderer teardown while the credential prompt was up: treat the
        // rejection like a cancel — the proc is already dead underneath us
        answer = null;
      }
      if (answer === null) {
        cancelled = true;
        terminate();
        if (timer) clearTimeout(timer);
        return;
      }
      try {
        if (proc.stdin) {
          proc.stdin.write(`${answer}\n`);
          proc.stdin.flush?.();
        }
      } catch {}
      arm();
    };

    // manual reader drains (mirrors fs/bat.ts, fs/search.ts,
    // plugins/plugin-install.ts): a for-await drain cannot be cancelled,
    // so a pipe-inheriting descendant (gvfs helper) holding a stream open
    // after gio dies would strand the await forever — cancelling the
    // readers at SIGKILL escalation (cancelReaders above) settles these
    // loops with the partial text kept
    const stdoutReader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    outReader = stdoutReader;
    const stderrReader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    errReader = stderrReader;
    const stdoutDone = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          if (cancelled) break;
          const { done, value } = await stdoutReader.read();
          if (done) break;
          if (value) buf += dec.decode(value, { stream: true });
          if (!interactive) continue;
          for (;;) {
            const p = takeGioPrompt(buf);
            if (!p) break;
            buf = buf.slice(p.consumed);
            await answerPrompt(p);
            if (cancelled) return;
          }
        }
      } catch {
        // a cancelled reader settles the loop here: keep the partial buf
        // drained so far instead of rejecting out of runGio
      }
    })();
    const stderrDone = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await stderrReader.read();
          if (done) break;
          if (value) stderr += dec.decode(value, { stream: true });
        }
      } catch {
        // cancelled reader: keep the partial stderr drained so far
      }
    })();
    try {
      const code = await proc.exited;
      await Promise.all([stdoutDone, stderrDone]);
      if (cancelled) return { code: 130, stdout: "", stderr: "cancelled" };
      // buf is what is left after prompt consumption: the output callers can
      // quote when stderr is empty (netmount's lastLine fallback)
      return { code, stdout: buf, stderr: timedOut ? stderr || "timed out" : stderr };
    } finally {
      // both timers stay armed until the drains settle: clearing the
      // escalate timer at proc.exited would disarm the reader cancel for
      // the exact grandchild-holds-pipe case it exists for (gio dead,
      // drain still open, escalation 2s out). The main timer likewise
      // bounds a gio that exits normally while a descendant holds a pipe.
      if (timer) clearTimeout(timer);
      if (escalateTimer) clearTimeout(escalateTimer);
      try {
        outReader?.releaseLock();
      } catch {}
      try {
        errReader?.releaseLock();
      } catch {}
    }
  };

  // darwin `open <uri>`: fire-and-wait exit (Finder owns auth UI from here)
  const runDarwinOpenMount = async (uri: string): Promise<GioResult> => {
    try {
      const proc = Bun.spawn(["open", uri], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        timeout: 30_000,
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, stdout: out, stderr: err };
    } catch (err) {
      return { code: 127, stdout: "", stderr: errMessage(err) };
    }
  };

  // darwin unmount by URI: resolve the /Volumes path through the mount table
  // (the sink only carries URIs), then diskutil unmount
  const runDarwinUnmountUri = async (uri: string, mountPath?: string): Promise<GioResult> => {
    try {
      const norm = uri
        .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")
        .replace(/\/+$/, "")
        .toLowerCase();
      const mounts = (await darwinNetworkMounts()) ?? [];
      const hit =
        mounts.find((m) => m.uri.replace(/\/+$/, "").toLowerCase() === norm) ??
        (mountPath ? mounts.find((m) => m.path === mountPath) : undefined);
      if (!hit) return { code: 1, stdout: "", stderr: `not mounted: ${uri}` };
      const dutil = diskutilBin();
      const up = Bun.spawn([dutil, ...diskutilUnmountArgv(hit.path)], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        timeout: 30_000,
      });
      const [out, err] = await Promise.all([new Response(up.stdout).text(), new Response(up.stderr).text()]);
      return { code: await up.exited, stdout: out, stderr: err };
    } catch (err) {
      return { code: 127, stdout: "", stderr: errMessage(err) };
    }
  };

  const network = makeNetworkActions(
    {
      gvfsRoot,
      // mount can prompt for credentials; unmount never does
      mount: (uri) => (isDarwin() ? runDarwinOpenMount(uri) : runGio(buildMountArgs(uri), true)),
      unmount: (uri, mountPath) =>
        isDarwin() ? runDarwinUnmountUri(uri, mountPath) : runGio(buildUnmountArgs(uri), false),
      readdir: readdir,
      // darwin's registry is the mount table (already-mounted shares resolve
      // by URI); Linux keeps gvfs dir names, so the hook is absent there
      ...(isDarwin() ? { listMounts: async () => (await darwinNetworkMounts()) ?? [] } : {}),
      notify: (m, t, l) => {
        try {
          notify(m, t, l);
        } catch {}
      },
      log: (m) => dlog(m),
    },
    // `open smb://` returns once Finder takes over, well before the volume
    // lands — poll ~10s instead of the gvfs ~1s
    { resolveAttempts: isDarwin() ? 40 : 4, platform: process.platform },
  );

  const connectServerImpl = async (raw?: string): Promise<void> => {
    // fail fast when the mounter is absent (minimal/container distros) —
    // otherwise the URL prompt opens first and only the mount spawn fails
    // afterwards. `open`/diskutil ship macOS, so darwin skips the probe.
    if (!isDarwin() && !Bun.which("gio")) {
      notify("Can't connect: gio not installed", "network", "error");
      return;
    }
    let input = raw ?? "";
    if (!input) {
      const v = await deps.getPrompt().open({
        title: "Connect to Server…",
        // `open` on macOS can only mount smb/afp/nfs (see parseMountableServerInput)
        placeholder: isDarwin() ? "smb://user@host/share" : "sftp://user@host/path",
        okLabel: "Connect",
      });
      if (!v) return;
      input = v;
    }
    const mountPath = await network.connect(input);
    if (!mountPath) return;
    nav.renderAll(await loadSystemPlaces());
    nav.navigate(mountPath);
  };

  const disconnectServerImpl = async (mountPath: string, uri?: string): Promise<void> => {
    if (!isDarwin() && !Bun.which("gio")) {
      notify("Can't disconnect: gio not installed", "network", "error");
      return;
    }
    const cwd = deps.cwd();
    // leave the share before unmounting it — navigating away first avoids
    // reading a dead FUSE path
    if (cwd === mountPath || cwd.startsWith(mountPath + path.sep)) nav.navigate(deps.home);
    const ok = await network.disconnect(mountPath, uri);
    if (!ok) return;
    nav.renderAll(await loadSystemPlaces());
  };

  // /Volumes changes (a share mounted in Finder, a USB plugged in) re-read the
  // places sources so the sidebar's Devices/Network groups reflect reality.
  // Debounced: one mount fires several FS events. Darwin-only (null elsewhere).
  const stopVolumesWatch = watchDarwinVolumes(
    debounced(500, () => {
      void loadSystemPlaces().then((sys) => nav.renderAll(sys));
    }),
  );

  return {
    connectServer: (raw?: string): void => {
      void connectServerImpl(raw);
    },
    disconnectServer: (mountPath: string, uri?: string): void => {
      void disconnectServerImpl(mountPath, uri);
    },
    stop: () => stopVolumesWatch?.(),
  };
};
