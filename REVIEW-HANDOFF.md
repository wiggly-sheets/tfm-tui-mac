# Handoff: adversarial review-and-fix loop

Paused after round 16 of a whole-codebase structural review of tfm. This file explains the
process so the loop can be resumed later. HANDOFF.md is a different, older document about
upstream parity; this one covers only the review process.

## What this was

A structural quality review at a deliberately harsh bar, not a bug hunt in one feature.
Acceptance criteria: no structural regression, no missed dramatic simplification, no
unjustified file growth past ~1000 lines, no spaghetti, no boundary leaks. Findings ranked
structural regression > missed code-judo > spaghetti > boundary/type > file-size >
legibility.

## The loop

1. **Baseline gate.** Run `bun run check` (biome + tsgo) and `bun test` before touching
   anything, so later failures can be attributed.
2. **Audit.** Three read-only reviewer subagents split the tree (fs, ui,
   config/input/wiring/app/dnd/plugins/lib), each reporting at 80% confidence with
   file:line evidence.
3. **Verify before dispatch.** The integrator reads the cited code for every load-bearing
   claim before acting. Subagent reports have been wrong or phantom more than once.
4. **Fix waves.** Workers run in parallel with EXCLUSIVE, disjoint file ownership (the
   worktree is shared and dirty). Each verifies the claim against production construction
   sites first, fixes the smallest complete way, adds red-first tests, and reports
   Fixed / Skipped / Blocked / Tests / Risks.
5. **Blocked edits.** A worker needing a file it does not own reports the exact edit; the
   integrator applies it after the owning worker finishes.
6. **Verification.** Integrator runs check plus the full suite after each wave, then
   commits in dependency-ordered batches with conventional messages.
7. **Adversarial rounds.** Two fresh read-only reviewers (UI half, non-UI half) review the
   committed diff against the base (3840ec8) with a self-contained prompt: scope split, the
   previous round's fix list, accepted deviations, the known-flake note. Findings feed the
   next wave.
8. **Acceptance.** Done only after TWO CONSECUTIVE CLEAN ROUNDS. Rounds 1-16 each found
   something, so no clean pair yet; round 17 is next.

## Hard rules learned the hard way

- **Workers never run mutating git.** One worker once ran `git stash` and wiped the tree's
  tracked edits. Recovered with `git stash apply` plus a backup tar of post-stash files.
  Every prompt now forbids stash/checkout/restore/reset/clean/add/commit.
- **Never trust a worker report blindly.** Two phantom-report incidents claimed tests or
  edits that the tree contradicted. Verify with rg, tsgo and tests.
- **Red before green.** A regression test must fail without the fix (temporary local
  revert, no git) so it proves the bug.
- **Flake attribution needs a base worktree.** Under load the fail set churns. Compare
  against a throwaway worktree at 3840ec8 with symlinked node_modules before calling
  anything a flake. The fs/watcher real-fs.watch test fails here because `fs.watch` fires
  no events in this sandbox; watcher files are byte-identical to base.
- **A cancelled worker may leave partial work.** Check the tree, keep what is sound, fix
  trivial leftovers, and do not commit unverified edits.
- **Recurring themes.** Never hand-decode `file://`; use lstat-based `pathOccupied` for
  existence instead of existsSync; keep read-modify-write inside a serialized lane; guard
  every async settle with a generation token.

## Roles and models

- Integrator: the main agent. Owns verification, commits, cross-worker edits, judgment.
- Reviewer subagents: read-only, adversarial, Blocker/Major/Minor at 80% confidence plus
  an appendix re-verifying earlier claims.
- Fix workers: general subagents with disjoint ownership, usually
  `opencode-go/muse-ember-1.1-free#max` (earlier rounds used
  `opencode-go/subq-savant-1.4-free#max`).

## Accepted deviations (do not re-report unless they hide a bug)

Conflict-dialog keys are horizontal-only. Consumed keys are not preventDefaulted while a
focused editor popup is open. Truncated tar listings show completed entries while
countTarEntries stays all-or-nothing. FileOpsCtx keeps optional seams with single-sited
defaults. fsutil.ts split skipped. Places globals remain the backing store with the
snapshot as consumer API. ui-grid.ts ~1167 lines and ui-slots.ts ~1019 unsplit.
config-schema rows are ~2000 lines of data. ui-settings reducer split skipped. Merge drops
a flattened child's own sizing. JS archive lanes cannot preempt one hung sync stretch.
Hardlink-less filesystems fail compress loudly. Restore keeps dir/symlink cross-device
residue.

## Environment notes

- github.com does not resolve from the agent shell (scoped DNS). `memory_publish` has 11
  staged proposals and still needs a retry once DNS is back; the tmux workaround applies
  only to shell commands, not tools.
- The machine can be very loaded; timeouts masquerade as failures. Compare with base.

## State at pause

HEAD a2f83fd, working tree clean. Round-16 fixes committed in four batches
(f21490f, d459578, 1092f5c, a2f83fd). Round-16 included a cancelled worker whose
ui-slots icon-drain fix was finished by the integrator (test typing only); 61 ui-slots
tests pass. Verification at pause: `bun run check` clean over 352 files; `bun test`
2831 pass, 25 skip, 0 fail across 147 files (the watcher flake did not fire this run).

## How to resume

```sh
bun run check
bun test
```

Then launch the round-17 reviewers with the round-16 fix list (delete-cancel, move-cancel,
URL host, dangling search, sidecar gate, float rollback, star-adopt guard, bookmark
honesty, icon-drain repaint, menu notify wiring) and keep going until two consecutive
clean rounds.
