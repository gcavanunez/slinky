# Slinky

```text
skills host                          global agent stores
├─ skills/              ┐            ~/.agents/skills/
├─ vendor/              ├─ slinky ─> ~/.claude/skills/
└─ skills.manifest.json ┘            ~/.gemini/config/skills/
                                     project-local skills
```

Slinky keeps your coding-agent skills in one versioned repository and reconciles them into the global stores agents read from. Skills you write live in `skills/`; skills you pull from others are vendored under `vendor/` with their upstream provenance, so they can be updated, diffed, and shared across machines through git.

## Install

```bash
npm install --global @gcavanunez/slinky
npx skills add gcavanunez/slinky --skill slinky --global --yes   # the agent-facing skill
```

The npm package installs a standalone binary for macOS and glibc Linux on ARM64 and x64; Bun is not required at runtime. Archives are also attached to each [GitHub release](https://github.com/gcavanunez/slinky/releases). Slinky needs Git, `tar`, `diff`, and Node.js/`npx` on `PATH`.

## Quick start

```bash
slinky init /path/to/my-agent-skills     # record the host repo
slinky bootstrap --dry-run               # see what would change
slinky bootstrap                         # back up, materialise, verify
slinky                                   # open the TUI
```

On another machine, clone and set up in one step:

```bash
slinky bootstrap --clone=https://github.com/you/my-agent-skills.git
```

Starting from nothing? The [guide](docs/guide.md#bootstrap) shows how to create an empty host.

## Everyday use

```bash
slinky status                            # catalog, live state, drift
slinky enable <skill>                    # or disable, or profile apply <name>
slinky autoinvoke <skill> off            # keep installed; run only when called by name
slinky skills add owner/repo --skill x   # vendor a skill from skills.sh
slinky update --check                    # anything new upstream?
slinky update                            # review and accept changes
slinky sync                              # save, pull, reconcile, restore
```

`sync` is the whole loop: it commits reviewed catalog changes, pulls the upstream, rebuilds the global stores, and resets live vendor copies to the catalog. Preview it with `--dry-run`.

To keep other machines current without logging into each one, register them on the machine that can push and let it drive them over ssh:

```bash
slinky fleet add devbox me@devbox          # once per follower
slinky fleet sync                          # sync + push here, then each follower pulls and restores
slinky fleet upgrade                       # bring each follower to this machine's slinky release
```

The [guide](docs/guide.md#fleet) covers the details.

## The TUI

One catalog tree on the left, the selected skill's documentation on the right.

![The Slinky TUI: a folded catalog tree beside a skill's documentation](docs/images/tui.png)

| key             | does                                                                                  |
| --------------- | ------------------------------------------------------------------------------------- |
| `j/k` `h/l`     | move; fold or unfold a group                                                          |
| `space`         | toggle a skill, or every skill in a group from its heading                            |
| `A`             | cycle this machine's invocation: manual, automatic, inherit                           |
| `z` / `Z`       | fold one group / fold all                                                             |
| `/`             | filter the catalog, or search the document                                            |
| `enter` `i`     | open the document / show details                                                      |
| `d` `u`         | diff a drifting vendor skill / check upstream                                         |
| `e` `a` `L` `p` | edit, index/adopt a skill, link into a project, manage profiles                       |
| `1` `2` `3`     | available here, all skills, skills waiting to be adopted                              |
| `F`             | fork a vendor skill into `skills/` as your own copy                                   |
| `S`             | run `slinky sync` (on a leader, the whole fleet); the tab row shows `⇣ N to pull`     |
| `m`             | the fleet: add, edit, remove, and check the followers this machine leads              |
| `t`             | pick a theme (27 available, previewed live)                                           |
| `x` `v` `<` `>` | zoom, cycle layouts, resize                                                           |
| `?`             | everything else                                                                       |

## How it fits together

- **Local skills** in `skills/` are symlinked into `~/.agents/skills`. When invocation metadata is needed, the symlink points to a generated copy refreshed during reconciliation.
- **Vendor skills** in `vendor/` are committed baselines, copied into the store so `npx skills` can update them; `slinky update` shows you the diff before anything changes in the catalog.
- **Profiles** in the manifest are shared enabled sets; a machine following one gets its edits on sync, and can still enable or disable a skill for itself. **Machine state** (`.local/state.json`, gitignored) records what this machine follows or disables, and which projects have links.
- **Mirrors**: every enabled skill also gets a relative symlink in `~/.claude/skills` for Claude Code and, on machines with `~/.gemini`, in `~/.gemini/config/skills` for Antigravity. Disabling a skill removes it from all of them.
- **Project links** copy or symlink a catalog skill into another repository, excluded from that repo's git by default.

### Automatic invocation

Keep a skill installed but stop agents from loading it on their own, so it runs only when called by name:

```bash
slinky autoinvoke make-pr off --dry-run
slinky autoinvoke make-pr off
slinky autoinvoke make-pr on                    # explicitly allow automatic invocation
slinky autoinvoke make-pr inherit               # follow the skill's frontmatter again
slinky autoinvoke make-pr off --profile fleet   # for every machine following fleet
```

Each skill takes the first setting it has from this list:

1. **This machine's choice**, made without `--profile`. It lives in the catalog's gitignored `.local/state.json` and survives disable/re-enable and profile changes.
2. **The followed profile's choice**, made with `--profile`. It lives in `skills.manifest.json`, so the next save and sync share it. `slinky profile promote` moves this machine's choices into the profile.
3. The skill's own `metadata.opencode/autoinvoke`.
4. The skill's own `disable-model-invocation: true`, which means manual.
5. Otherwise, automatic.

`status` shows the effective setting and where it comes from: `host`, `profile`, `upstream`, `compatibility`, or `default`.

Slinky writes the result into global installations, never into catalog sources or upstream provenance. OpenCode gets `metadata.opencode/autoinvoke`. When the setting comes from this machine or a profile, Claude Code also gets `disable-model-invocation`, since `~/.claude/skills` links to the same installed copy; otherwise Claude Code keeps the skill author's own flag.

`off` keeps explicit activation available. It does not change slash-command visibility. These settings apply to global copies; project-local definitions and higher-priority sources can take precedence. See [OpenCode V2's skill documentation](https://opencode.ai/v2/docs/skills/) and [Claude Code's skill documentation](https://code.claude.com/docs/en/skills) for discovery rules.

Releases before profile choices refuse a manifest that has them, so upgrade every machine that pulls the catalog before setting one.

The catalog repo is yours; Slinky only owns the tooling. Save it with `slinky save`, share it with `slinky push`, and each machine's `slinky sync` keeps up.

## Documentation

- [Guide](docs/guide.md): every workflow in depth, TUI bindings, safety notes, and the full CLI reference.
- [Data contract](docs/data-contract.md): the manifest, state, lock, and config formats.
- [Slinky skill](skills/slinky/SKILL.md): what an agent reads to drive Slinky for you.

## Development

```bash
git clone https://github.com/gcavanunez/slinky.git
cd slinky
bun install
bun test
bun run typecheck
bun run build:bin          # dist/slinky for this platform
```

Bun 1.3 or newer. `bun run package:smoke` builds and installs the npm package the way a release does.

## Credits

This project draws inspiration from and utilities from:

- [ghui](https://github.com/kitlangton/ghui)
- [mail-control](https://github.com/kitlangton/mail-control)
