import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/unstable/cli";
import { classifyPlacement } from "../domain/catalog-inspection.ts";
import { compareWithUpstream } from "../lib/git.ts";
import { getSkill, usesSkillsSh } from "../domain/model.ts";
import type { Manifest } from "../domain/model.ts";
import { acceptVendorDrifts, restoreVendorDrift } from "../lib/catalog-actions.ts";
import { diffInstalled, isClean } from "../lib/diff.ts";
import type { DiffPager } from "../lib/diff.ts";
import { forkSkill } from "../lib/fork.ts";
import { HostRepo, Paths } from "../lib/paths.ts";
import { observeEntry } from "../lib/reconcile.ts";
import { refreshLocalHashes } from "../lib/rehash.ts";
import { ensureHostSkillLock, seedGlobalSkillLock } from "../lib/skill-lock.ts";
import { assertVendorUpdatePlacements, findDriftingVendors, vendorRestore } from "../lib/vendor-ops.ts";
import { baselineDirty, checkUpstream, detectChanges, runSkillsUpdate, runUrlUpdate } from "../lib/update.ts";
import type { UpstreamState } from "../lib/update.ts";
import { saveCatalog } from "../lib/convergence.ts";
import { syncFleet } from "../lib/fleet.ts";
import { c, pad, renderConvergenceEvent } from "./render.ts";
import {
  bail,
  dryRunFlag,
  forceFlag,
  loadHostState,
  openPager,
  optionalSkillsArg,
  pagerFlags,
  renderPatch,
  selectPager,
  skillsArg,
  runSyncCmd,
  withRepo,
  switchFlag,
} from "./shared.ts";

interface DiffOptions {
  readonly patch: boolean;
  readonly pager?: DiffPager;
}

const cmdDiff = Effect.fn("Cli.diff")(function* (manifest: Manifest, names: ReadonlyArray<string>, options: DiffOptions) {
  const paths = yield* Paths;
  const { repo } = yield* HostRepo;
  const pager = options.pager;
  const patches: string[] = [];
  const targets =
    names.length > 0
      ? names
      : Object.entries(manifest.skills)
          .filter(([, m]) => m.origin === "vendor")
          .map(([n]) => n);
  let dirty = 0;
  for (const name of targets) {
    const meta = getSkill(manifest, name);
    if (!meta) return yield* bail(`unknown skill: ${name}`);
    const repoPath = join(repo, meta.path);
    const live = join(paths.agentsSkills, name);
    if (meta.origin === "local") {
      console.log(`${name}: ${c.dim("local skill (symlinked; nothing to diff)")}`);
      continue;
    }
    const placement = classifyPlacement(observeEntry(live), resolve(repo, meta.path));
    if (placement === "wrong-symlink" || placement === "file") {
      console.log(`${name}: ${c.yellow("live path is not owned by this catalog")}`);
      continue;
    }
    if (!existsSync(live)) {
      console.log(`${name}: ${c.dim("not installed globally (disabled?)")}`);
      continue;
    }
    const d = diffInstalled(repoPath, live);
    if (isClean(d)) {
      if (names.length > 0) console.log(`${name}: ${c.green("in sync")}`);
      continue;
    }
    dirty++;
    const rendered = options.patch || pager ? yield* renderPatch(repoPath, live) : "";
    if (pager) {
      patches.push(rendered);
    } else {
      console.log(c.bold(`${name}: ${c.yellow("differs from repo baseline")}`));
      for (const f of d.added) console.log(c.green(`  + ${f}`));
      for (const f of d.removed) console.log(c.red(`  - ${f}`));
      for (const f of d.modified) console.log(c.yellow(`  ~ ${f}`));
      if (options.patch) console.log(rendered);
    }
  }
  if (pager && patches.length > 0) {
    yield* openPager(patches.join("\n"), pager);
  } else if (names.length === 0) {
    console.log(dirty === 0 ? c.green("\nall vendored skills in sync") : c.yellow(`\n${dirty} skill(s) differ`));
  }
});

export const diffCommand = Command.make(
  "diff",
  {
    names: Argument.string("skill").pipe(Argument.variadic()),
    patch: switchFlag("patch", "Print the full unified diff"),
    ...pagerFlags,
  },
  ({ names, patch, ...choice }) =>
    withRepo(
      Effect.gen(function* () {
        const pager = yield* selectPager(choice);
        const { manifest } = yield* loadHostState;
        yield* cmdDiff(manifest, names, { patch, pager });
      }),
    ),
).pipe(Command.withDescription("Repo baseline vs live global copy (vendor skills)"));

export const vendorCommand = Command.make("vendor", { names: skillsArg }, ({ names }) =>
  withRepo(
    Effect.gen(function* () {
      const result = yield* acceptVendorDrifts(names);
      for (const accepted of result.accepted) {
        console.log(accepted.changed ? `${accepted.name}: vendored live copy into repo` : `${accepted.name}: already in sync`);
        if (accepted.warning) console.log(c.yellow(`warn: ${accepted.warning.message}`));
      }
      for (const warning of result.warnings) {
        console.log(c.yellow(`warn: ${warning}`));
      }
      console.log(c.dim("review with `git diff` and commit to lock the new baseline"));
    }),
  ),
).pipe(Command.withDescription("Accept live copy into repo (after skills.sh update)"));

export const restoreCommand = Command.make("restore", { names: skillsArg }, ({ names }) =>
  withRepo(
    Effect.gen(function* () {
      const restoreAll = names.length === 1 && names[0] === "all";
      if (!restoreAll && names.includes("all")) return yield* bail("restore all cannot be combined with skill names");
      const { manifest } = yield* loadHostState;
      const targets = restoreAll ? yield* findDriftingVendors(manifest) : names;
      for (const name of targets) {
        yield* restoreVendorDrift(name);
        console.log(`${name}: live copy restored from repo baseline`);
      }
      if (restoreAll && targets.length === 0) console.log("all live vendor skills already match the catalog");
    }),
  ),
).pipe(Command.withDescription("Reset selected live copies, or all drift with `restore all`, from the repo baseline"));

export const forkCommand = Command.make(
  "fork",
  {
    skill: Argument.string("skill"),
    as: Flag.string("as").pipe(Flag.optional, Flag.withDescription("Name for the fork (default: my-<skill>)")),
    dryRun: dryRunFlag,
    force: forceFlag,
  },
  ({ skill, as, dryRun, force }) =>
    withRepo(
      Effect.gen(function* () {
        const result = yield* forkSkill(skill, Option.isSome(as) ? { name: as.value, dryRun, force } : { dryRun, force });
        for (const warning of result.warnings) console.log(c.yellow(`warn: ${warning}`));
        if (result.dryRun) {
          for (const message of result.messages) console.log(`would ${message}`);
          return;
        }
        console.log(`forked ${c.bold(skill)} -> ${result.path}`);
        for (const message of result.messages) console.log(`  ${message}`);
        console.log(c.dim(`edit it under ${result.path}, then \`slinky save\`; ${skill} stays vendored (\`slinky disable ${skill}\` to hide it)`));
      }),
    ),
).pipe(Command.withDescription("Copy a vendor skill into skills/ as your own local skill (default name my-<skill>)"));

export const rehashCommand = Command.make("rehash", { names: optionalSkillsArg }, ({ names }) =>
  withRepo(
    Effect.gen(function* () {
      const { store, manifest: initial } = yield* loadHostState;
      const { repo } = yield* HostRepo;
      // Named skills are validated up front so a typo or a vendor skill still fails loudly; with no
      // names the command sweeps every local skill and stays quiet about the ones already current.
      for (const name of names) {
        const meta = getSkill(initial, name);
        if (!meta) return yield* bail(`unknown skill: ${name}`);
        if (meta.origin !== "local") return yield* bail(`${name} is a vendor skill; use vendor after reviewing live drift`);
        if (!existsSync(join(repo, meta.path))) return yield* bail(`${name}: repo copy missing at ${meta.path}`);
      }
      const { manifest, refreshed } = refreshLocalHashes(initial, repo, names.length > 0 ? names : undefined);
      if (names.length > 0) {
        for (const name of names) console.log(refreshed.includes(name) ? `${name}: refreshed manifest hash` : `${name}: already current`);
      } else {
        for (const name of refreshed) console.log(`${name}: refreshed manifest hash`);
        if (refreshed.length === 0) console.log("all local skills already current");
      }
      if (refreshed.length > 0) yield* store.saveManifest(manifest);
    }),
  ),
).pipe(Command.withDescription("Refresh manifest hashes after editing local skills (every stale local skill when none are named)"));

export const updateCommand = Command.make(
  "update",
  {
    names: Argument.string("skill").pipe(Argument.variadic()),
    check: switchFlag("check", "Compare installed skills against upstream (no changes)"),
    yes: switchFlag("yes", "Accept every changed skill without prompting").pipe(Flag.withAlias("y")),
    fleet: switchFlag("fleet", "Afterwards, save what was accepted and run `slinky fleet sync`"),
    force: forceFlag,
    ...pagerFlags,
  },
  (input) =>
    withRepo(
      Effect.gen(function* () {
        const paths = yield* Paths;
        const { repo } = yield* HostRepo;
        const { manifest: initial, state } = yield* loadHostState;
        let manifest = initial;
        if (input.fleet && input.check) return yield* bail("--fleet cannot be combined with --check");
        if (input.fleet && (yield* paths.readFleet()).length === 0) {
          return yield* bail("--fleet needs followers; add one with `slinky fleet add <name> <ssh-target>`");
        }

        // The store itself may have moved: a teammate's save that this machine
        // has not pulled yet. Say so before touching vendor skills on a stale base.
        const store = yield* compareWithUpstream(repo);
        const storeBehind = store.kind === "compared" && store.behind > 0;
        if (store.kind === "unreachable") console.log(c.yellow(`could not reach ${store.upstream} to check for catalog changes: ${store.detail}`));

        if (input.check) {
          if (storeBehind) console.log(c.yellow(`catalog store is ${store.behind} commit(s) behind ${store.upstream}; run \`slinky sync\` to bring them down`));
          else if (store.kind === "compared") console.log(c.dim(`catalog store is up to date with ${store.upstream}`));
          console.log(c.dim("comparing persisted upstream hashes against GitHub…"));
          const statuses = yield* checkUpstream(manifest);
          const label = {
            current: c.green("up to date"),
            update: c.yellow("update available"),
            gone: c.red("gone upstream (kept: vendored)"),
            unchecked: c.dim("unchecked"),
          } satisfies Record<(typeof statuses)[number]["state"], string>;
          for (const s of statuses.filter((x) => x.state !== "current")) {
            console.log(`  ${pad(s.name, 32)}${label[s.state]}${s.detail ? c.dim(`  ${s.detail}`) : ""}`);
          }
          const counts = statuses.reduce<Record<string, number>>((acc, s) => {
            acc[s.state] = (acc[s.state] ?? 0) + 1;
            return acc;
          }, {});
          console.log(`\n${counts["update"] ?? 0} update(s), ${counts["current"] ?? 0} current, ` + `${counts["gone"] ?? 0} gone upstream, ${counts["unchecked"] ?? 0} unchecked`);
          return;
        }

        // Updatable: skills.sh-managed vendors, plus vendors downloaded from a URL (fetched by Slinky).
        const updatable = (name: string) => {
          const meta = getSkill(manifest, name);
          return usesSkillsSh(meta) || (meta?.origin === "vendor" && meta.upstream.kind === "url");
        };
        const vendorNames = Object.keys(manifest.skills).filter(updatable);
        const selectedNames = input.names.length > 0 ? input.names : vendorNames;
        for (const name of selectedNames) {
          const meta = getSkill(manifest, name);
          if (!meta) return yield* bail(`unknown skill: ${name}`);
          if (meta.origin !== "vendor") return yield* bail(`${name} is a local skill; it cannot be updated through skills.sh`);
          if (!updatable(name)) return yield* bail(`${name} has no recorded upstream to update from`);
        }
        if (selectedNames.length === 0) {
          console.log(c.dim("no vendor skills to update"));
          return;
        }

        // 1. preflight: the committed baseline is the snapshot we diff against
        if (storeBehind && !input.force) {
          return yield* bail(`catalog store is ${store.behind} commit(s) behind ${store.upstream}; run \`slinky sync\` first (--force to override)`);
        }
        const hostLock = yield* ensureHostSkillLock(manifest);
        if (hostLock.changed && !input.force) {
          return yield* bail("created or refreshed .skill-lock.json; review it and run `slinky save` before updating (--force to override)");
        }
        if ((yield* baselineDirty()) && !input.force) {
          return yield* bail("catalog baseline has uncommitted changes; commit or stash first (--force to override)");
        }

        // 2. ask upstream first, and fetch only what changed. skills.sh installs every skill it is
        // handed, and one skill deleted upstream makes it refuse that skill's whole repository.
        const statuses = new Map((yield* checkUpstream(manifest, selectedNames)).map((status) => [status.name, status.state]));
        const stateOf = (name: string) => statuses.get(name) ?? "unchecked";
        const named = (wanted: UpstreamState) => selectedNames.filter((name) => stateOf(name) === wanted);
        const goneNames = named("gone");
        // Unchecked skills (no tree provenance, or GitHub unreachable) are fetched as before.
        const fetchNames = [...named("update"), ...named("unchecked")];
        console.log(c.dim(`upstream: ${named("update").length} changed, ${named("current").length} current, ${goneNames.length} gone, ${named("unchecked").length} unchecked`));
        if (goneNames.length > 0) console.log(c.yellow(`gone upstream (kept: vendored, not fetched): ${goneNames.join(", ")}`));
        const skillsShNames = fetchNames.filter((name) => usesSkillsSh(getSkill(manifest, name)));
        const urlNames = fetchNames.filter((name) => !skillsShNames.includes(name));

        // 3. fetch into the live copies (skills.sh, or Slinky for URL sources); baselines untouched
        yield* assertVendorUpdatePlacements(manifest, fetchNames, input.force);
        let skillsShExit = 0;
        if (skillsShNames.length > 0) {
          console.log(c.bold(`running npx skills update for ${skillsShNames.length} skill(s)…\n`));
          skillsShExit = yield* runSkillsUpdate(manifest, skillsShNames);
          if (skillsShExit !== 0) console.log(c.yellow(`\nskills.sh exited with ${skillsShExit}; reviewing the skills it did update`));
        }
        if (urlNames.length > 0) {
          console.log(c.bold(`fetching ${urlNames.length} skill(s) from their URLs…`));
          const gone = yield* runUrlUpdate(manifest, urlNames);
          if (gone.length > 0) console.log(c.yellow(`gone upstream (kept: vendored): ${gone.join(", ")}`));
        }

        // A skills.sh failure is reported last, after its partial work is reviewed and cleaned up.
        const finish = Effect.fn("Cli.updateFinish")(function* (accepted: ReadonlyArray<string>) {
          if (input.fleet) yield* publishToFleet(accepted);
          if (skillsShExit === 0) return;
          const stuck = skillsShNames.filter((name) => stateOf(name) === "update" && !accepted.includes(name));
          return yield* bail(`skills.sh exited with ${skillsShExit}${stuck.length > 0 ? `; not updated: ${stuck.join(", ")}` : ""}`);
        });

        if (fetchNames.length === 0) {
          console.log(c.green("\nnothing to fetch: every selected skill matches upstream"));
          return yield* finish([]);
        }

        // 4. detect what actually changed vs our baselines
        const outcome = yield* detectChanges(manifest, state, fetchNames);
        if (outcome.unowned.length > 0) console.log(c.yellow(`\nunowned live placements left untouched: ${outcome.unowned.join(", ")}`));
        if (outcome.changed.length === 0 && outcome.missing.length === 0) {
          if (outcome.unowned.length === 0) console.log(c.green("\nno changes: all live copies still match the vendored baselines"));
          // The fetch installs every selected skill, including ones that are off here.
          yield* runSyncCmd(manifest, state, {});
          return yield* finish([]);
        }

        // 5. review: one aggregate session over every change, then decide per skill
        const pager = yield* selectPager(input);
        const pathsFor = (name: string) => {
          const meta = getSkill(manifest, name);
          const live = join(paths.agentsSkills, name);
          return meta && observeEntry(live).kind === "dir" ? { repoPath: join(repo, meta.path), live } : undefined;
        };
        if (pager && !input.yes) {
          const patches: string[] = [];
          for (const name of outcome.changed) {
            const target = pathsFor(name);
            if (target) patches.push(yield* renderPatch(target.repoPath, target.live));
          }
          if (patches.length > 0) {
            console.log(c.dim(`\nreviewing ${outcome.changed.length} changed skill(s) in ${pager}…`));
            yield* openPager(patches.join("\n"), pager);
          }
        }

        const accepted: string[] = [];
        const rejected: string[] = [];
        for (const name of outcome.changed) {
          const target = pathsFor(name);
          if (!target) {
            console.log(c.yellow(`\n${name}: live path changed after update; left untouched`));
            continue;
          }
          const { repoPath, live } = target;
          const d = diffInstalled(repoPath, live);
          console.log(c.bold(`\n── ${name} ──`));
          for (const f of d.added) console.log(c.green(`  + ${f}`));
          for (const f of d.removed) console.log(c.red(`  - ${f}`));
          for (const f of d.modified) console.log(c.yellow(`  ~ ${f}`));

          let decision = input.yes ? "a" : "";
          while (!["a", "r", "s"].includes(decision)) {
            decision = (prompt(`accept [a] / reject [r] / skip [s] / show diff [d] >`) ?? "s").trim().toLowerCase();
            if (decision === "d") {
              if (!pathsFor(name)) {
                console.log(c.yellow(`${name}: live path changed; refusing to read it`));
                decision = "s";
                continue;
              }
              const rendered = yield* renderPatch(repoPath, live);
              if (pager) yield* openPager(rendered, pager);
              else console.log(rendered);
              decision = "";
            }
          }
          if (decision === "a") {
            accepted.push(name);
            console.log(c.green(`  accepted: new baseline for ${name}`));
          } else if (decision === "r") {
            yield* vendorRestore(manifest, name);
            rejected.push(name);
            console.log(c.yellow(`  rejected: live copy restored from baseline`));
          } else {
            console.log(c.dim("  skipped (live copy stays changed; status will show drift)"));
          }
        }
        if (accepted.length > 0) {
          const acceptance = yield* acceptVendorDrifts(accepted, { refreshProvenance: true, absorbProvenance: true });
          manifest = acceptance.manifest;
          for (const result of acceptance.accepted) if (result.warning) console.log(c.yellow(`  warn: ${result.warning.message}`));
          for (const warning of acceptance.warnings) console.log(c.yellow(`  warn: ${warning}`));
        }
        yield* seedGlobalSkillLock(
          manifest,
          skillsShNames.filter((name) => !outcome.unowned.includes(name)),
        );

        // 6. reconcile: skills.sh installs every named skill globally, so disabled skills
        // must come back out, and enabled skills that upstream deleted come back from baseline.
        if (outcome.missing.length > 0) console.log(c.yellow(`\ngone upstream, restoring from vendored baseline: ${outcome.missing.join(", ")}`));
        console.log(c.bold("\nreconcile"));
        yield* runSyncCmd(manifest, state, {});

        console.log(
          `\n${c.bold("summary:")} ${accepted.length} accepted, ${rejected.length} rejected, ` +
            `${outcome.changed.length - accepted.length - rejected.length} skipped, ${outcome.missing.length} restored, ${outcome.unowned.length} unowned`,
        );
        if (accepted.length > 0 && !input.fleet) {
          console.log(c.dim(`review with \`git diff\` then commit to lock the new baseline`));
        }
        yield* finish(accepted);
      }),
    ),
).pipe(Command.withDescription("Check upstream (--check) or fetch updates via skills.sh and review each diff (--fleet: then save and sync the fleet)"));

/** Name the updated skills in the commit, keeping the subject readable for a large batch. */
export function updateCommitMessage(accepted: ReadonlyArray<string>): string {
  const shown = accepted.slice(0, 8).join(", ");
  const more = accepted.length > 8 ? ` and ${accepted.length - 8} more` : "";
  return `Update ${accepted.length} skill(s) from upstream: ${shown}${more}`;
}

/** `update --fleet`: commit the accepted baselines, then publish and sync every follower. */
const publishToFleet = Effect.fn("Cli.publishToFleet")(function* (accepted: ReadonlyArray<string>) {
  if (accepted.length > 0) {
    console.log(c.bold("\nsave"));
    yield* saveCatalog({ message: updateCommitMessage(accepted), onEvent: renderConvergenceEvent });
  }
  console.log(c.bold("\nFLEET"));
  yield* syncFleet({ onEvent: renderConvergenceEvent });
});
