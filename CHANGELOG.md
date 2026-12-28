# @gcavanunez/slinky

## 0.10.0

### Minor Changes

- ae2e0d3: `slinky fleet upgrade [follower...] [--dry-run]` brings every follower's slinky to the leader's release. Each follower records how it installs slinky with `slinky fleet add <name> <ssh-target> --upgrade <command>`, where `{version}` stands for the leader's version (an npm install, or a checkout's `git pull` and `bun install`). The command reads each follower's version, runs its upgrade command when it is older, and confirms the version afterwards, exiting non-zero naming every follower left on another version. `fleet sync` now reads each follower's version before it pulls, warns about one that differs from the leader's, and tries an unreachable follower once instead of twice; `fleet sync --upgrade` upgrades older followers first. Running `fleet add` again for a registered follower now keeps the options you leave out (`--command ""` removes one), so the TUI's follower form keeps a follower's upgrade command. Upgrade the leader before recording an upgrade command: older releases reject the field in the config file.

## 0.9.0

### Minor Changes

- e98863b: Stale project links and `update` failures. `links --check` adds two states: `project-gone` (the project folder was deleted, such as a removed worktree) and `stale-link` (a symlink pointing at nothing because its skill moved to another catalog folder). `slinky sync` now points stale symlinks at the skill's current folder, `unlink` removes a symlink pointing at nothing without `--force`, and `slinky links --prune [--dry-run]` forgets links to deleted projects and reports exclude lines they may have left. `slinky update` checks upstream first and hands skills.sh only the skills that changed. It hides every other machine lock entry while skills.sh runs, because one entry gone upstream made skills.sh refuse its whole repository. It also reconciles when skills.sh fails, so skills it installed that are off on this machine are removed, and exits non-zero naming the skills that were not updated. `slinky update --fleet` then saves the accepted updates and runs `slinky fleet sync`.

## 0.8.0

### Minor Changes

- f47a3bd: Vendor skills published on a website: `slinky skills add <url-to-SKILL.md>` downloads the skill and the files its `SKILL.md` links to, and records a new `url` upstream (`--owner` picks the vendor directory, defaulting to the site's name). `update --check` compares the downloaded files with the baseline, and `update` fetches new versions for the usual review. `update` also reconciles when nothing changed, so skills it installed that are off on this machine are removed. A manifest containing a `url` upstream needs this release; upgrade every machine before syncing one.

## 0.7.0

### Minor Changes

- b4f1eb7: Mirror enabled skills into Antigravity's `~/.gemini/config/skills` with relative symlinks, the same way they are mirrored into `~/.claude/skills`, on machines where `~/.gemini` exists. Disabling or retiring a skill removes its Antigravity link too, and bootstrap backs up that directory with the others.

## 0.6.1

### Patch Changes

- 06ce2cc: Authenticate upstream update checks with `GITHUB_TOKEN`, `GH_TOKEN`, or the signed-in GitHub CLI, so large catalogs are no longer cut off by the anonymous 60-request limit.
- 7c2dfc3: `slinky update` reconciles when it finishes, so skills that skills.sh installed globally but that are disabled on this machine are removed again.

## 0.6.0

### Minor Changes

- a368aa7: Share invocation choices through profiles. `slinky autoinvoke <skill> off --profile fleet` makes a skill manual-only on every machine following `fleet`, `on` explicitly allows automatic invocation, and `inherit` removes the profile's choice. Choices live in a new optional `autoinvoke` field in `skills.manifest.json`, so they travel with `save`, `push`, and `fleet sync` like profile membership does. A machine's own `slinky autoinvoke` setting still wins, and `slinky profile promote` now moves those settings into the profile along with enable and disable changes. `status` labels a profile's choice `(profile)` and `profile list` shows each profile's choices. A choice made on a machine or a profile now also sets Claude Code's `disable-model-invocation` in the installed copy, not only OpenCode's `metadata.opencode/autoinvoke`; skills without one keep their author's Claude Code flag, so on upgrade only skills that already have a `slinky autoinvoke` setting are rewritten, on the next sync. The field is left out when no profile has a choice; a manifest that has one does not load on older Slinky releases, so upgrade every machine before setting the first.

## 0.5.0

### Minor Changes

- b55dfe4: `L` in the TUI now opens a single form instead of a three-step wizard. Pick the target, either this project (the git repository around the working directory) or global (turn the skill on in the global stores), then for a project choose copy or symlink and the `[x]` options for hiding it from Git and adding the `.claude/skills` symlink. `tab` or the arrow keys move between rows, skipping ones that do not apply, `space` chooses or toggles, `enter` links, and a failed link keeps the form open with its error.

### Patch Changes

- f6276f5: "Hide from git" now works when the project is a linked Git worktree. Slinky used to skip it silently there because `.git` is a file, so the linked skill showed up in `git status`. The exclude lines now go to the main checkout's `.git/info/exclude`, the file Git actually reads for every worktree. Since that file is shared, unlinking a skill from one worktree keeps its line while another worktree's link still uses it. Links made in a worktree before this fix are still recorded as tracked; unlink and link them again to hide them.
- f6276f5: Linking a skill into a project no longer fails with "already linked (unlink first)" when the recorded link's files are gone, such as after deleting `.agents/skills/<name>` by hand or recreating a removed worktree at the same path. The stale record is replaced, its dangling `.claude/skills` symlink and `.git/info/exclude` lines are cleaned up, and the skill is linked fresh.

## 0.4.0

### Minor Changes

- 0bc9df2: Add `slinky fleet` so one leader machine can keep the others current: `fleet add <name> <ssh-target>` records a follower in the leader's config, and `fleet sync` syncs and pushes the leader, then runs the new `sync --follower` (pull, reconcile, restore; never save) on every follower over ssh in parallel.

  Fix `pull` and `sync` failing with "no deterministic update provenance" once a vendor skill of unknown origin matched its catalog baseline.

- 737e225: Add host-local OpenCode V2 invocation preferences through `slinky autoinvoke` and the TUI's `A` key. Render invocation metadata into global installations, translate portable manual-only flags, and keep generated additions out of source hashes, vendor diffs, and accepted upstream updates.
- 761c540: Make profiles the shared on/off state for a fleet. Enabling or disabling a skill while following a profile now records a change for this machine only instead of dropping the profile, so the machine keeps picking up profile edits on sync. `slinky profile add` and `profile remove` edit a profile in the manifest (creating it if needed), `profile promote` moves this machine's changes into its profile, `profile create`, `rename`, and `delete` complete the set, and `status`, `profile list`, and the TUI show what the machine follows. The TUI profiles modal (`p`) now creates, edits (as a skill checklist), renames, and deletes profiles too.
- 55fdc38: Drive the fleet from the TUI. On a leader, `S` now runs the fleet sync (this machine, then every follower, each reported as it finishes), and `m` opens the fleet to add, edit, remove, and connection-check followers. Open modals also dim the view behind them.

## 0.3.0

### Minor Changes

- f627ba6: Add `slinky fork <vendor-skill> [--as <name>]` and the TUI `F` binding, which copy a committed vendor baseline into `skills/` as a local skill you own. The fork gets a rewritten `name:` in its frontmatter, a `forkedFrom` record in the manifest, and is reconciled into the global stores; the vendor entry is left as is.

  Show foreign global skills in a TO ADOPT tab, with provenance, file previews, and an adoption action.

## 0.2.1

### Patch Changes

- f019a13: Publish every platform binary from the release workflow, so the npm packages carry provenance and match the GitHub release assets byte for byte.

## 0.2.0

### Minor Changes

- 737c34c: Add `slinky restore all` to reset every drifting live vendor skill from the catalog baseline, and add positional `slinky adopt all` as an equivalent to `slinky adopt --all` for importing every unindexed global or staged skill.
- f9170bd: Record a preferred diff pager and review updates in one session. `slinky config diff-pager <hunk|delta|none>` persists the choice in `~/.config/slinky/config.json`, and `slinky config` shows the recorded host and pager. Both `slinky diff` and `slinky update` use it, with the existing `--hunk`/`--delta`/`--pager` flags overriding it for one run and a new `--no-pager` forcing inline output.

  `slinky update` now collects every changed skill into a single aggregate patch and opens that one pager session before prompting, instead of dumping each unified diff into the terminal where it could not be read. Writing one config field no longer drops another, so setting a pager survives a later `slinky init`.

- 8c85ed3: Resolve the TUI editor instead of hardcoding `nvim`. Pressing `e` previously always spawned `nvim`, with no `$EDITOR` or `$VISUAL` lookup anywhere. The editor now resolves in order: `editor` from `~/.config/slinky/config.json`, then `$VISUAL`, then `$EDITOR`, then `nvim`. Set it with `slinky config editor "code -w"`, or `none` to fall back to the environment.

  The spec may carry flags and is tokenised with single and double quotes respected, so an editor at a path containing spaces works. The resulting argv is spawned directly rather than through a shell, so a skill path can never be interpreted as shell syntax. The TUI's help text and failure notice now name the resolved editor rather than saying `nvim`.

- 09d0bf6: Add Hunk and Delta integrations to `slinky diff` through direct flags, a generic pager option, and the TUI drift review. The TUI can also accept a live global skill as the repository baseline or restore the global skill from that baseline, and author groups now flag contained drift.
- 4877ba1: Commit vendor update provenance in the skills host, absorb it during staged and global adoption, and seed the machine skills.sh lock before updates so shared catalogs use consistent upstream sources across machines.
- 7d58707: Make `slinky pull` replay diverged local commits onto the upstream tip instead of refusing. Running `slinky save` on two machines is the ordinary way this catalog diverges, and those commits almost always touch disjoint skills, so pull now rebases them itself. It only does so when it can prove the outcome first: `git merge-tree` has to merge both sides without conflict, and the merged catalog must not retire a skill, because retirement needs the preflight the fast-forward path runs. Conflicts and retirements are still reported — now naming the conflicting paths or the retired skills — and a replay that cannot be completed is aborted so the branch is left where it was found.
- 57631f4: Stop making a stale local hash block `slinky save`. Local skills are symlinked into the global store, so editing the installed copy edits the repo copy directly and leaves the manifest hash behind; `save` already committed that content, so the mismatch was bookkeeping rather than a reason to abort. `slinky save` now refreshes stale local hashes itself and prints each skill it touched, and `slinky rehash` with no arguments sweeps every stale local skill. Vendor skills are still excluded: a hash mismatch on a committed baseline means it was hand-edited instead of going through `slinky vendor`, and that remains a verification failure.
- 35cf614: Add safe `push`, fast-forward-only `pull`, and `sync --pull` workflows for sharing a catalog across machines while preserving each machine's local state. Add `slinky version` as a discoverable equivalent to `slinky --version`.
- 0c5f0ff: Add `slinky save` to verify and commit catalog-managed paths in the skills host without including unrelated staged files.
- 5318287: Add `slinky skills add` for lock-aware skills.sh installation, surface host skill directories that are not indexed in the manifest, let users index matching skills from the TUI, show project placement and Git visibility on skill rows, and provide top-level `available here` and `all skills` catalog tabs.
- 7586d61: Consolidate skills through a staging inbox instead of driving skills.sh non-interactively.

  `slinky skills add <source>` now runs `npx skills add` project-scoped inside the host repo (`--project -a universal`), so omitting `--skill` hands you skills.sh's own picker rather than a reimplementation of it, and `--skill` may be repeated. Installing project-scoped also stops skills.sh reporting failures for agents that do not support global installs.

  skills.sh writes into `<repo>/.agents/skills/`, which Slinky now treats as a staging inbox: `slinky adopt` lists staged skills alongside host skills missing from the manifest, reads provenance from `<repo>/skills-lock.json`, and recovers the git tree hash from GitHub that project-scoped locks omit so `update --check` keeps working. Adoption clears the staging directory, removes the `.claude` symlink pointing at it, and prunes the adopted lock entry; a staged copy identical to an indexed baseline is discarded as redundant, and agent directories populated by a hand-run `npx skills add` are reported rather than deleted.

  This means you can run `npx skills add <source>` in the host repo yourself and let `slinky adopt` vendor the result.

  Removes the `--list` flag and the ANSI-scraping skill listing added for it, which are no longer needed now that skills.sh does its own discovery.

- 570ba30: Notice unpulled catalog commits: `slinky update` refuses to run on a store behind its upstream (`--force` overrides) and `update --check` reports it; the TUI checks in the background on launch, shows `⇣ N to pull`, and `S` runs `slinky sync` in a scrollable modal.
- 285d3e8: Copy TUI text selections on mouse release or Ctrl-C through OSC52 and native clipboard utilities.
- 570ba30: Redesign the TUI: open panes divided by rails with a single foldable catalog tree (headings toggle, fold, and summarise their group), labelled status columns, persistent document zoom, `f` to reveal `SKILL.md` frontmatter, and 27 colour themes chosen with `t` or `slinky config theme`.
- 9d467d2: Add `x` to zoom the focused TUI pane, `v`/`V` to cycle the split, catalog-only, and document-only layouts, `<`/`>` to resize the split, and an `e` editor action for local skills in the skills host.
- 5318287: Extend TUI navigation: full-page (`ctrl-f`/`ctrl-b`) and line-wise (`ctrl-e`/`ctrl-y`) scrolling, in-document search from the document pane (`/` with `n`/`N` match jumping), markdown heading jumps (`{`/`}`), and mouse support — click rows, panels, and catalog tabs; wheel-scroll lists and the file tree.

### Patch Changes

- d9e4116: Stop treating `$HOME` as a project. Its `.agents/skills` and `.claude/skills` are the global stores, so opening the TUI from the home directory reported every installed skill as an `unmanaged` project skill. Linking is now refused there as well: the guard that already blocked linking into the skills repo has moved into `linkSkill`, where it covers the TUI as well as the CLI, and it now also rejects any directory whose `.agents/skills` resolves to the global store.
- fc89a81: Upgrade to Effect 4.0.0-rc.112 and TypeScript 7.0.2, consolidate Effect imports through the package root, and remove the unused Effect Node platform dependency.
- 7586d61: Fix the TUI failing to start from a project that sets its own `jsxImportSource`. Bun resolves `tsconfig.json` from the current working directory rather than from the source file, so running `slinky` inside (for example) a Vue project transformed the TUI's JSX against that project's runtime and failed with `Cannot find module 'vue/jsx-dev-runtime'`. The TUI's `.tsx` files now pin `@jsxImportSource @opentui/react` per file.
- 8193f73: Publish standalone macOS and Linux binaries for ARM64 and x64. The main npm package now selects the matching platform package and no longer requires Bun at runtime.
- b57ce7d: Ignore machine-local disabled-skill tombstones after a catalog removes or renames a skill, while continuing to reject stale project links that require explicit cleanup.
- 5e38d83: Allow `slinky save` to stage tracked catalog paths removed or renamed by a catalog migration.
- d582df5: Route CLI and TUI catalog behavior through shared application operations. Adoption now compensates manifest, state, lock, and filesystem changes as one transaction; save, pull, push, and sync own their Git lifecycle outside the CLI adapter; and catalog inspection consistently rejects wrong-target links. Machine state migrates to a version-2 custom/profile selection that derives profile membership without caching duplicate disabled-skill state.
- f282797: Consolidate catalog mutations into shared application workflows used by both the CLI and TUI. `enable`, `disable`, and `profile apply` with `--dry-run` no longer persist state; previews leave `.local/state.json` and the global stores untouched. Project-link timestamps are now constructed through the canonical encoded form, and immutable aggregate transitions validate decoded values correctly.
