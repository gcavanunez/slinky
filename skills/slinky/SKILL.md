---
name: slinky
description: >
  User guide for the local `slinky` CLI and terminal UI for managing agent
  skill catalogs, global skill stores, profiles, upstream vendor updates,
  adoption, and project-local skill links. Use this skill whenever someone
  asks an agent to inspect, install, enable, disable, synchronize, update,
  vendor, restore, fork, adopt, link, or configure automatic invocation of coding-agent skills through Slinky. Prefer
  Slinky commands over editing its machine state or global skill directories
  by hand.
compatibility: Requires the slinky CLI, Git, tar, diff, Node.js/npx, and network access for upstream operations.
---

# Slinky

Use the local `slinky` CLI to manage the desired state of an agent skills catalog. The catalog lives in a separate skills host repository; Slinky materializes it into global and project-local skill directories.

## Setup

Confirm the CLI is available:

```bash
slinky help
```

Install the CLI with `npm install --global @gcavanunez/slinky`, then install this skill with `npx skills add gcavanunez/slinky --skill slinky --global --yes`. The repository README has separate source-checkout instructions for contributors.

Point it at an existing skills host:

```bash
slinky init /path/to/my-agent-skills
```

For a new machine with no host checkout:

```bash
slinky bootstrap --clone=https://github.com/owner/my-agent-skills.git
```

Use `SLINKY_REPO=/path/to/host` for a one-command override. Do not guess which host is active; run `slinky status` before catalog mutations.

Slinky expects the host to contain `skills.manifest.json`. If the user needs an empty host, create `skills/`, `vendor/`, an initial `{ "version": 1, "skills": {}, "profiles": {} }` manifest, a `.skill-lock.json` containing `{ "version": 3, "skills": {} }`, and a `.gitignore` entry for `.local/`. Initialize Git and commit that baseline before running `slinky init`.

## Mental Model

```text
skills host
├─ skills/                 locally authored source
├─ vendor/                 committed upstream baselines
├─ .skill-lock.json        committed vendor update provenance
├─ skills.manifest.json    catalog and profiles
└─ .local/state.json       machine-local desired state
          │
          └─ slinky sync
             ├─ ~/.agents/skills
             ├─ ~/.claude/skills           symlinks for Claude Code
             └─ ~/.gemini/config/skills    symlinks for Antigravity (when ~/.gemini exists)

slinky link ──────────────> project-local skill directories
```

Local skills are symlinked from the host, or from a generated copy when global invocation metadata is needed. Vendor skills are real directories in the global store so `npx skills` can update them, while the host retains the reviewable baseline.

## Default Workflow

Inspect before changing anything:

```bash
slinky status
slinky sync --dry-run
```

Apply reconciliation only after the preview matches the requested outcome:

```bash
slinky sync
```

After a mutation, run `slinky status` again and report warnings or skipped actions to the user.

## Enablement And Profiles

Change individual skills with:

```bash
slinky enable <skill...>
slinky disable <skill...>
```

Profiles are shared enabled sets committed in the manifest. A machine following a profile gets exactly its skills, and picks up profile edits when it syncs:

```bash
slinky profile list                        # also shows what this machine follows
slinky profile apply <name>                # follow it; clears this machine's own changes
slinky profile add <name> <skill...>       # edit the shared set (creates the profile)
slinky profile remove <name> <skill...>
slinky profile create <name> [skill...]    # default: what is enabled on this machine
slinky profile rename <name> <new-name>
slinky profile delete <name>               # not the one this machine follows
slinky profile promote                     # move this machine's changes into its profile
```

Without a profile, every catalog skill is enabled unless disabled here. With a profile, a new catalog skill stays off until it is added to the profile. `enable` and `disable` on a machine that follows a profile record a change for this machine only (gitignored), and the machine keeps following the profile. Profile edits change `skills.manifest.json`; `save` and `sync` commit them like any catalog change. When the user wants a change on every machine, edit the profile rather than enabling or disabling locally.

After editing a local skill under `skills/`, refresh its content hash before verification:

```bash
slinky rehash <local-skill...>
slinky verify
```

Install a new upstream skill through Slinky rather than invoking skills.sh directly:

```bash
slinky skills add <source>                         # skills.sh picks, Slinky vendors
slinky skills add <source> --skill <name>          # or name them
slinky skills add <source> --skill a --skill b
```

Slinky never implements skill discovery. It runs `npx skills add` project-scoped inside the host repo (`--project -a universal`), so omitting `--skill` hands you skills.sh's own picker. skills.sh cannot install into `vendor/<owner>/<name>` — its target directory is a fixed constant — so it writes to the repo's `.agents/skills/` staging inbox and Slinky consolidates from there: vendor by owner, index in the manifest, reconcile, clear the inbox.

Never edit anything under `.agents/skills/`. It is a handoff point, and re-running `npx skills add` overwrites it silently.

A skill published on a website rather than in a repository is added by its `SKILL.md` URL: `slinky skills add https://site/skills/<name>/SKILL.md [--owner <dir>]`. Slinky downloads it and the files it links to, and `update` checks and fetches that URL.

You can also fill the inbox yourself and consolidate later:

```bash
cd <host-repo>
npx skills add <source>     # skills.sh installs into .agents/skills/
slinky adopt                # review what is staged
slinky adopt all            # vendor, index, and sync every candidate
```

`slinky adopt` lists staged skills next to host skills missing from the manifest; `slinky adopt all` imports every candidate, with `slinky adopt --all` retained as an equivalent flag form. A staged copy wins its name when both exist. Staged provenance comes from temporary `<repo>/skills-lock.json`; global provenance comes from the machine skills.sh lock. Usable entries are absorbed into committed `<repo>/.skill-lock.json`. Project-scoped locks omit the git tree hash, so Slinky recovers it from GitHub to keep `update --check` working, falling back to untracked when that call fails. After adopting, Slinky clears the staging dir, removes the dangling `.claude` symlink, and prunes the temporary lock entry; a staged copy identical to an indexed baseline is discarded as redundant. Agent directories that a hand-run `npx skills add` populated are reported, not deleted.

A staged copy that differs from an already-indexed baseline is left alone: updating a vendored skill from the inbox is not supported yet, so use `slinky update` for that.

For an unindexed skill, select it in the TUI and press `a`. Enter the source alone or paste the matching `skills add <source> --skill <name>` command. Slinky indexes existing `skills/` and `vendor/` directories in place; it removes an old host-local `.agents` copy only when its content matches the global installation.

## Automatic invocation

To keep a global skill installed but stop agents from loading it on their own:

```bash
slinky autoinvoke <skill> off --dry-run
slinky autoinvoke <skill> off                    # this machine only
slinky autoinvoke <skill> off --profile <name>   # every machine following the profile
slinky status
```

Use `on` for explicit automatic invocation and `inherit` to remove the choice. Each skill takes the first setting it has: this machine's choice (gitignored state, kept across enablement and profile changes), then the followed profile's choice (in the manifest, shared on save and sync), then upstream `metadata.opencode/autoinvoke`, then `disable-model-invocation: true` as manual, otherwise the default. `slinky profile promote` moves this machine's choices into its profile. Explicit activation by ID remains available; slash-command visibility is separate.

Installed copies get `metadata.opencode/autoinvoke` for OpenCode. A choice from this machine or a profile also sets `disable-model-invocation` for Claude Code, which reads the same copy through `~/.claude/skills`. A manifest with profile choices does not load on older releases, so upgrade every machine that pulls the catalog before setting one.

The command reconciles the catalog, so review every action in its preview. Slinky decorates global installations and tracks its additions in receipts outside skill discovery directories. Edit local skills in the host; generated copies refresh on reconciliation. Use Slinky's diff, vendor, and update commands so host-local additions stay out of accepted source content. Project links use catalog sources and do not receive invocation choices.

The TUI's `A` key cycles manual, automatic, and inherit for the selected skill. Details show the effective setting and its source.

## Upstream Updates

Check persisted upstream tree hashes without changing live skills:

```bash
slinky update --check
```

Only GitHub vendors with persisted tree provenance can be checked. Treat `unchecked` as unknown, not current; it can indicate a well-known or untracked source, a private repository, a rate limit, or a request failure.

Run an interactive update for selected vendor skills:

```bash
slinky update <skill...>
```

Slinky first checks upstream and keeps only the skills that changed or could not be checked; current skills are skipped and skills gone upstream are reported and kept. It seeds those entries in the machine skills.sh lock from committed `.skill-lock.json`, hides every other lock entry while `npx skills update` runs (one dead entry would make skills.sh refuse its whole repository), then compares live copies with committed baselines and asks whether to accept, reject, or skip each change. Accepted updates advance both content and provenance; rejected or skipped updates leave the committed provenance unchanged. This makes source selection consistent across machines sharing a host commit. If skills.sh fails partway, what it updated still goes to review, disabled skills it installed are removed, and the command exits non-zero naming the skills that were not updated.

On a fleet leader, `slinky update --yes --fleet` also commits the accepted baselines and runs `slinky fleet sync`. Run it only when the user wants every follower updated in the same step.

Inspect or resolve a specific drift directly:

```bash
slinky diff <skill> --patch
slinky diff <skill...> --hunk
slinky diff <skill...> --delta
slinky diff <skill...> --pager hunk
slinky vendor <skill>   # accept live content as the new baseline
slinky restore <skill>  # restore live content from the current baseline
slinky restore all      # restore every drifting live vendor from the catalog
```

Pager mode opens one clean patch stream for all selected drifting skills. Use `--hunk` for interactive review, `--delta` for terminal rendering, or the equivalent `--pager hunk|delta` form.

## Forking A Vendor Skill

Never edit a vendor baseline under `vendor/` by hand: it must keep tracking upstream and a hand edit fails `slinky verify`. When the user wants their own version of a vendored skill, fork it into `skills/`:

```bash
slinky fork <vendor-skill>                  # creates skills/my-<vendor-skill>
slinky fork <vendor-skill> --as <name>      # choose the name
slinky fork <vendor-skill> --dry-run
```

`fork` copies the committed baseline, rewrites `name:` in the copied `SKILL.md` frontmatter to the new name, indexes the copy as a local skill with `forkedFrom` provenance, and reconciles so it is live. The vendor entry stays in the catalog and stays enabled. If the user wants only the fork, run `slinky disable <vendor-skill>` afterwards; if a profile is active, `slinky profile add <profile> <fork>` or `slinky enable` it on this machine only. Then edit the fork under `skills/<name>/` like any local skill and `slinky save`.

`fork` refuses when the live vendor copy differs from the baseline; resolve that with `slinky diff`, then `vendor` or `restore`, before forking. `--force` forks the committed baseline anyway and is a user decision. In the TUI, `F` on a vendor skill opens the same flow.

In the TUI, dragging across text copies it automatically. `Ctrl-C` copies an active text selection; without a selection it retains the normal quit behavior. The catalog is one tree of author headings with their skills beneath: `space` on a heading toggles the whole group, `z` folds it, `Z` folds or unfolds all. `v` and `V` cycle between the split, catalog only, and document only; `<` and `>` resize the split. `f` shows `SKILL.md` frontmatter, `t` picks a theme, and `S` runs `slinky sync` when the tab row reports commits waiting on the store; on a leader, `S` runs the fleet sync and `m` manages followers. On a local catalog skill or unindexed local skill, `e` suspends the TUI and opens the skill from the skills host directory. The editor resolves from the configured `editor`, then `$VISUAL`, `$EDITOR`, and `nvim`; vendor, staging-inbox, and project-only copies are excluded.

In the TUI, group headings show a yellow `⚠` when any of their visible skills has confirmed drift. Select a drifting vendor skill and press `d`. The drift review accepts `a` to vendor the live global copy, `r` to restore the repository baseline, `h` to open Hunk, and `d` to open Delta.

Do not use `update --yes` unless the user explicitly wants every detected change accepted without individual review. Host baseline changes must be committed or stashed before updating, and `update` refuses to run while the store has unpulled commits; run `slinky sync` first.

## Adopting Existing Skills

List global skills that are not represented in the host:

```bash
slinky adopt
```

Import selected skills after reviewing the candidates:

```bash
slinky adopt <skill...>
slinky adopt <skill...> --local
slinky adopt --all
```

The default is a vendor skill. Use `--local` only for skills the user intends to author in the host. After adoption, inspect the host with `git status` and `git diff`.

Commit reviewed catalog changes without capturing unrelated staged work:

```bash
slinky save
slinky save --message "Add project skills"
```

`save` rejects unindexed `skills/` or `vendor/` directories, verifies manifest hashes and vendor provenance, and commits only `.skill-lock.json`, the manifest, and indexed skill directories. It does not include staged paths elsewhere in the host. On an older host, `save` creates the committed lock from manifest provenance and compatible machine metadata.

Share that commit through the branch's configured upstream:

```bash
slinky push
```

On another machine, fast-forward and reconcile without discarding unrelated live vendor drift:

```bash
slinky pull
```

Use the complete convergence workflow when reviewed catalog changes should be saved and every live vendor should be reset to the resulting baseline:

```bash
slinky sync --dry-run
slinky sync
```

`sync` saves, pulls or rebases, reconciles global stores, and restores all live vendor drift. The command itself authorizes that restore, including deletion of a drifting vendor retired by the incoming catalog. Always inspect the dry-run or `slinky diff` first. `pull` remains the narrower operation and refuses destructive retirement drift. Both preserve local disabled skills, project links, recent projects, and profiles that still exist. They block removal of a skill that has a local project link. `sync --pull` remains accepted as a compatibility alias but is no longer required.

When one machine (the leader) can push and reach the others over ssh, keep the rest current from there:

```bash
slinky fleet                               # followers recorded in this machine's config
slinky fleet add <name> <ssh-target> [--command <remote-slinky>] [--upgrade <remote-command>]
slinky fleet sync --dry-run
slinky fleet sync [follower...] [--upgrade]
slinky fleet upgrade --dry-run
slinky fleet upgrade [follower...]
```

`fleet sync` runs `sync` on the leader and pushes, then runs `slinky sync --follower` on each follower over ssh in parallel. `sync --follower` pulls, reconciles, and restores vendor drift but never saves; it fails on a dirty worktree instead of committing. Treat `fleet sync` like `sync`: it restores vendor drift on every follower, so preview it first. A failing follower is reported without stopping the others. Each follower's slinky version is read first, and one that differs from the leader's gets a warning line.

`fleet upgrade` brings each follower's slinky to the leader's release, never past it, by running the follower's recorded `--upgrade` command over ssh (`{version}` is replaced with the leader's version), then confirms the version it reports. It exits non-zero naming followers left on another version. `fleet sync --upgrade` does the same before each follower pulls. Run `fleet upgrade --dry-run` first; it shows each follower's version and the command that would run. Re-running `fleet add` for a registered follower keeps options left out; `--command ""` or `--upgrade ""` removes one.

## Project Links

Copy a skill into a project by default:

```bash
slinky link <skill> /path/to/project
```

The default link updates the project's `.git/info/exclude`. If the project already has `.claude/`, it also creates a Claude skill symlink. Use `--no-exclude` or `--no-claude` when the user does not want those side effects.

Use a symlink when the project should always follow the host copy:

```bash
slinky link <skill> /path/to/project --symlink
```

Inspect and remove links with:

```bash
slinky links --check
slinky links --prune --dry-run
slinky unlink <skill> /path/to/project
```

Copy mode records a snapshot hash and refuses to remove locally modified content. Symlink mode refuses to remove a path that was replaced or retargeted. Inspect first; use `--force` only when the user intends to discard the conflicting path.

`links --check` statuses beyond `ok`, `outdated`, `drifted-local`, and `missing`: `stale-link` is a symlink pointing at nothing because the skill moved to another catalog folder, and `slinky sync` points it at the new folder. `project-gone` means the project folder was deleted (often a removed worktree); `slinky links --prune` forgets those records without touching disk, and reports exclude lines that may remain in the main checkout for the user to remove.

## Bootstrap

Preview first-run reconciliation:

```bash
slinky bootstrap --dry-run
```

Then apply it:

```bash
slinky bootstrap
```

Bootstrap backs up global skill directories before mutation. If it reports foreign skills, leave them untouched unless the user chooses specific adoptions or explicitly requests `--adopt-all`.

`bootstrap --clone ... --dry-run` still clones the remote and writes Slinky's config; only the later reconciliation is a dry run. Dry-run reports foreign skills but does not preview `--adopt-all`, so use `slinky adopt` to review candidates. Backups are stored under `~/.local/state/my-agent-skills-backups`. There is no automatic undo command, so inspect an archive before manually restoring it.

## Safety Rules

- Prefer preview commands: `sync --dry-run`, `bootstrap --dry-run`, and `update --check`.
- Treat `--force`, `--adopt-all`, `adopt all`, `restore all`, `sync`, and `update --yes` as explicit user decisions. Plain `sync` restores all vendor drift.
- Do not edit `.local/state.json` or global skill directories by hand.
- Do not delete vendor drift before showing `slinky diff` or explaining the restore/vendor choice.
- Do not hand-edit `vendor/`; use `slinky fork` to make a local copy the user can own.
- Keep the skills host under Git and review its diff after adoption or accepted updates.
- Use `slinky save` after review when the catalog changes should become the new committed baseline.
- Use `slinky push` after saving, and `slinky pull` on other machines; do not replace these safety checks with force-pushes or merge pulls.
- Keep `.local/` ignored because state can contain absolute project paths and machine-specific preferences.
- If Slinky reports an unowned file or directory, stop and inspect it rather than forcing replacement automatically.

## Reporting

Tell the user:

- The installed version from `slinky version` when diagnosing behavior that may differ between releases.
- Which host and skills were affected.
- Which commands were run.
- Whether changes were previewed or applied.
- Which warnings, skipped actions, or unresolved drift remain.
- Whether the host repository now has changes to review or commit.
