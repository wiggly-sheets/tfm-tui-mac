<div align="center">

  <img src="assets/icons/tfm.svg" width="128" alt="tfm logo" />

  <h1>tfm</h1>

  <p><strong>Your files, in the terminal, both mouse and keyboard.</strong></p>

  <p>
    A terminal file manager with Finder-style columns, a preview pane,<br />
    tabs, dual panes and full mouse support. One binary on macOS and Linux.
  </p>

  <p>
    <a href="https://github.com/wiggly-sheets/tfm-tui-mac/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/wiggly-sheets/tfm-tui-mac/ci.yml?branch=main&label=build" alt="Build status" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/wiggly-sheets/tfm-tui-mac?color=blue" alt="License" /></a>
    <a href="https://github.com/wiggly-sheets/tfm-tui-mac/releases/latest"><img src="https://img.shields.io/github/v/release/wiggly-sheets/tfm-tui-mac?label=latest&color=red" alt="Latest release" /></a>
    <a href="https://wiggly-sheets.github.io/tfm-tui-mac/"><img src="https://img.shields.io/badge/website-tfm--tui--mac-blue?style=flat-square&logo=githubpages&logoColor=white" alt="Website" /></a>
  </p>

  <p>
    <a href="https://github.com/wiggly-sheets/tfm-tui-mac/releases/latest"><strong>Download</strong></a>
    &nbsp;·&nbsp;
    <a href="#install">Install guide</a>
    &nbsp;·&nbsp;
    <a href="#build-targets">Build from source</a>
    &nbsp;·&nbsp;
    <a href="https://wiggly-sheets.github.io/tfm-tui-mac/">Documentation</a>
  </p>

</div>

![tfm](screenshot.png)

## Showcase



https://github.com/user-attachments/assets/29c1e441-d871-4008-922f-47d0c1bc554f



### Embedded terminal



https://github.com/user-attachments/assets/06b395db-8a91-4402-9ad7-158a5f77ccfe



### Preview pane



https://github.com/user-attachments/assets/f0007e09-c273-4f77-9f9a-d3e7187405c0



### Animations


https://github.com/user-attachments/assets/b47c7136-642c-4c85-8b2a-dcab1bd0b37b

## Features

- Mouse: click, rubber-band select, right-click menus, drag and drop.
- Browse files in grid, list or Miller (Finder-style) columns view.
- Sidebar with places, bookmarks, drives, trash, recent, starred.
- Toggleable right-hand info sidebar with details for the current selection.
- Go to Folder quick jump, plus Cmd/Super key bindings.
- Search as you type, including inside subfolders.
- Sort by name, size, date.
- Copy, move, paste, duplicate, rename.
- Bulk rename multiple files at once.
- New file / new folder inline.
- Drag and drop inside any terminal (OSC 72 on kitty, press-hold fallback elsewhere) and from other apps.
- Trash, restore, delete forever, empty trash.
- Undo / redo file operations.
- Preview text, code, images, videos, folders.
- Thumbnail fit: show the whole image, crop to fill, or stretch (`[ui] thumbnail-fit`).
- Native macOS support: Intel, Apple Silicon and universal binaries, with Finder
  trash, mounts, tags and file opens.
- Recoverable file operations: a failed extraction reports where it kept the
  files, and a partial trash move reports what remains restorable.
- Open files + Open With app picker.
- Properties dialog with permissions editing.
- Tabs + panes: dual pane with sync browsing, and a mixed vertical/horizontal
  split tree.
- Optional mouse drag-resize for the sidebar, pane split and preview.
- Connect to network servers.
- Extract and compress archives.
- Embedded terminal.
- Clipboard copy/paste with other apps.
- Open privileged files with sudo prompt.
- Customizable themes, settings GUI, keybinds.
- Plugin support with hot reload.
- …and many more.

## Requirements

- Linux (x86_64 / arm64) or macOS (Intel / Apple Silicon; a lipo universal
  binary is released too).
- Any terminal (need image support for the full experience).
- Everything below is optional.
  - Linux: `xdg-open` (opening files) · `gio` (starred files and servers) · `udisksctl` (USB drives) · `wl-clipboard` / `xclip` (copy and paste with other apps). macOS covers those with built-in `open`, `diskutil`, `pbcopy` / `pbpaste`.
  - `magick` (extra photo thumbnails; `brew install imagemagick` on macOS)
  - `tag` (macOS Finder tags for starred files; `brew install tag`)
  - `fd` (fast recursive search; `brew install fd` on macOS)
  - `ffmpeg` (macOS video thumbnails without the sidecar; `brew install ffmpeg`)
  - `tar` / `unzip` / `zip` / `7z` (zip files and archives)

## Icons and terminal support

Icons are Material Design Icons SVGs bundled with tfm. Where the terminal can
draw images, tfm rasterizes the SVG in-process (resvg) and sends a color raster
over the terminal's image protocol. Where it cannot, tfm draws a Nerd Font glyph
in the icon's place.

The fallback order:

- kitty, WezTerm, Ghostty → kitty graphics protocol (color rasters).
- iTerm2 → sixel, but only when the terminal reports pixel dimensions. Stable
  iTerm2 does not report them, so tfm keeps the glyph there instead of reserving
  cells for a placement that would render blank.
- tmux and terminals with no graphics protocol → Nerd Font glyphs.
- Linux text console and dumb terminals (`TERM` of `linux*`, `vt*`, `dumb`) →
  ASCII glyphs and a fixed 16-color palette, no rasters.

The Nerd Font glyph fallback needs a Nerd Font installed and selected as the
terminal font (for example `MesloLGLDZ Nerd Font Mono`). Without one the glyphs
show as tofu boxes.

Rasterizing uses the resvg addon embedded in released binaries, so packaged
builds draw icons out of the box. A source install without `devDependencies` has
no addon and falls back to glyphs.

## Install

### Install with Homebrew

```bash
brew install wiggly-sheets/tap/tfm
```

tfm is a command-line tool, so it installs as a Homebrew formula rather than a cask.

### Install with the install script

```bash
curl -fsSL https://raw.githubusercontent.com/wiggly-sheets/tfm-tui-mac/main/install.sh | bash
```

### dev build

Latest dev branch, needs git and Bun 1.4 or newer:

```bash
curl -fsSL https://raw.githubusercontent.com/wiggly-sheets/tfm-tui-mac/dev/source.sh | bash
```

Or manually build from source:

```bash
git clone https://github.com/wiggly-sheets/tfm-tui-mac.git
cd tfm-tui-mac
bun install --frozen-lockfile
make test
cp dist/tfm ~/.local/bin/
```

Cross-compile release-target binaries from one host:

```bash
bun run scripts/build.ts linux-x64 mac-arm64   # any subset
bun run scripts/build.ts all                   # full matrix
```

Targets: `linux-x64`, `linux-arm64`, `mac-x64`, `mac-arm64`, `mac-universal`
(`mac-universal` lipos both darwin slices into `dist/tfm-universal-macos` and
needs a macOS host). The same targets are wired as `bun run build:<target>`
scripts in `package.json`.

## Build targets

`make` prints the list of targets. The names are the same in every repository
of the estate.

- `make help` — list every target (the default).
- `make build` — compile the binary into `dist/tfm`.
- `make build-arm` — cross-compile the arm64 macOS binary into
  `dist/tfm-aarch64-macos`.
- `make build-intel` — cross-compile the x86_64 macOS binary into
  `dist/tfm-x86_64-macos`.
- `make build-linux-arm` — cross-compile the arm64 Linux binary into
  `dist/tfm-aarch64-linux`.
- `make build-linux-intel` — cross-compile the x86_64 Linux binary into
  `dist/tfm-x86_64-linux`.
- `make test` — run the changelog check, the checks, the test suite and the
  version smoke test.
- `make verify` — check the compiled binary, the two macOS slices against
  their exact Mach-O architecture (and their `--version` where the host can
  run them), the two Linux slices against their exact ELF architecture, and,
  when present, the release checksums. Linux slices are read, never executed.
- `make run` — run the compiled binary.
- `make install` — install the compiled binary with `install.sh` into
  `~/.local/bin`.
- `make release-artifacts VERSION=1.2.3` — build the four per-architecture
  archives, the universal macOS binary and the verified
  `release/checksums.txt`. The version defaults to the one in `package.json`.
- `make release-notes VERSION=1.2.3` — print the changelog section of a version.
- `make release VERSION=1.2.3` — move `[Unreleased]` to `1.2.3`, update
  `package.json`, test, build, verify, commit the bump and tag `v1.2.3`. It
  prints the push commands and never pushes by itself.
- `make clean` — remove the build output and the release archives.

The release publishes four per-architecture archives, one pair per platform:
`tfm-<version>-arm64-linux.gz`, `tfm-<version>-x86_64-linux.gz`,
`tfm-<version>-arm64-macos.gz` and `tfm-<version>-x86_64-macos.gz`, with one
`checksums.txt` (`shasum -a 256 -c` ready from inside `release/`). Each
platform's pair is built and smoke-tested on a runner native to it: the
Linux x64 and arm64 runners for the `-linux` pair, the macOS runner for the
`-macos` pair and the universal binary. The release job only downloads those
artifacts and writes the one `checksums.txt`. It also
keeps the unversioned `tfm-{aarch64,x86_64}-{linux,macos}.gz` that
`install.sh` downloads, and the universal `tfm-universal-macos.gz` with its
`tfm-universal-macos.gz.sha256` sidecar. The Homebrew tap matches those two
universal names, so they never change.

## Updating

Install.sh installs can update themselves; everything else must be updated the
way it was installed.

```bash
tfm --update
```

`tfm --update` checks the latest release on `wiggly-sheets/tfm-tui-mac`, downloads the
binary for your platform, verifies its `sha256` against the published checksum,
smoke-tests the staged build, and atomically replaces the installed `tfm`. It
also refreshes the `terminal-file-manager` second name and the bundled
`tfm-ffmpeg` sidecar when those already exist. Restart tfm to use the new
build.

It only updates copies install.sh installed. It refuses with a short message
otherwise:

- not a compiled binary (a `bun run` dev checkout) — rebuild or re-run install.sh
- not installed by install.sh — re-run install.sh
- not from `wiggly-sheets/tfm-tui-mac` — re-run install.sh
- managed by a package manager — update it with that package manager
- not the install.sh install directory — re-run install.sh
- no prebuilt binary for this platform — re-run install.sh to build from source

A background check runs at most once a day and toasts when a newer release
exists. **escape → About → Update** shows the live update state; click it to
check GitHub and, after a confirmation, download and install the release in
the background. Turn the daily check off with `[update] check = false` in
`config.toml`.

## Uninstalling

```bash
tfm uninstall
```

`tfm uninstall` removes an install.sh install: `tfm`,
`terminal-file-manager`, `tfm-ffmpeg`, the install marker, the update cache
and the PATH entry from your shell profile. Settings, plugins, state and cache
are kept. Add `--purge` to remove those too, along with the data directory.

## Keys

- `enter` open · `f2` rename · `backspace`/`alt+up` up · `alt+home` home · `escape` menu · `f1` help
- `ctrl+c/x/v/d` copy/cut/paste/duplicate · `ctrl+z/y` undo/redo
- `tab` switch focused pane · `f5`/`f6` copy/move to the other pane (dual pane)
- `ctrl+shift+h`/`ctrl+shift+v` split pane right/below · `ctrl+shift+w` close pane
- `ctrl+t/w` new/close tab · `ctrl+tab` switch tab (per pane)
- `delete` trash · `alt+enter` properties · `ctrl+q` quit
- `ctrl+a` select all · `space` toggle · `shift+arrows` extend selection
- `alt+left/right` history back/forward · `ctrl+shift+n` / `ctrl+alt+n` new folder/file
- `ctrl+shift+d` dual pane · `ctrl+shift+b` sync browsing · `ctrl+=/-` zoom · `ctrl+r` reload places · `ctrl+alt+r` restart
- `ctrl+h` hidden · `ctrl+l` path bar · `ctrl+b` sidebar · `shift+cmd+g` / `ctrl+shift+g` go to folder
- `ctrl+g` cycle view (grid/list/columns) · `f3` preview · `f7` info sidebar · `alt+t` next theme
- `alt+s` cycle sort · `alt+shift+s` reverse sort · `ctrl+\``/`f4` terminal · `ctrl+shift+s` connect to server
- `arrows` move · `pageup`/`pagedown` page · `home`/`end` first/last

Everything is remappable: `esc` → Settings → keys.

## Config

`esc` → Settings or:

```bash
TFM_CONFIG=/custom/path/config.toml tfm
```
See [config.example.toml](config.example.toml).

Config and cache/state directories follow the XDG conventions on macOS too
(`~/.config/tfm`, `~/.cache`).

## Settings

`escape` opens the menu; pick **Settings** for the in-app GUI. The root menu
also lists Plugins (once a plugin contributes rows), Help and About.

- Rows come from the same `[ui]` schema as `config.toml`, grouped by category:
  step numbers, toggle booleans, pick enums, choose a theme preset.
- **keys** rows capture a new binding on `enter`, and reject a conflicting one.
- **reset to defaults** puts every setting back.
- **edit config.toml…** opens the file in your editor, not an in-app editor.

## Plugins

`esc` → Plugins or:

```bash
tfm plugins search
tfm plugins add <url|id>
tfm plugins new my-plugin
```
See [docs/plugins.md](docs/plugins.md).

## Notes

- Cross-app drag & drop is kitty-only; internal drag works on every terminal
  (OSC 72 on kitty, press-hold fallback elsewhere).
- Mouse on the Linux console (TTY) needs `gpm` running.
- macOS ships for Intel, Apple Silicon and a universal binary: trash, servers,
  tags and file opens integrate with Finder natively (`trash`, `open`,
  `diskutil`); restore works for items tfm trashed (Finder-trashed items have
  no Put Back API — use Finder for those). `tty-mode` has no Linux console
  there, so `auto` only fires for dumb/vt terms.
- Mouse drag-resize of the sidebar, pane split and preview is opt-in
  (`[ui] mouse-resize-*`, all off by default).
- Icons can show a black box behind open menus or while rubber-band selecting.
- Custom kitty themes can misbehave.
- Archive extraction that cannot land a member keeps it in a recovery folder and
  prints the path. Trash moves that cannot remove the source report a partial
  result instead of pretending the file vanished.

## License

[MIT](LICENSE)
