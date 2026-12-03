import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect, Match } from "effect";
import type { LiveEntry } from "../domain/catalog-inspection.ts";
import { mirrorLabel, mirrorRelTarget, planSync } from "../domain/reconcile-plan.ts";
import type { Action, Observation, Plan, SkillMirror } from "../domain/reconcile-plan.ts";
import type { Manifest, State } from "../domain/model.ts";
import { invocationPreference, isSkillEnabled } from "../domain/model.ts";
import { contentHash } from "./hash.ts";
import {
  decorateInstalled,
  forgetInvocation,
  generateLocal,
  installationPaths,
  installedContentHash,
  localInstallationTarget,
  readInstalledFile,
  readReceipt,
  renderInvocation,
} from "./invocation.ts";
import { HostRepo, Paths } from "./paths.ts";

export function observeEntry(path: string): LiveEntry {
  if (!existsSync(path)) {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return { kind: "broken-symlink", resolved: resolve(dirname(path), readlinkSync(path)) };
    } catch {
      return { kind: "missing" };
    }
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    const resolved = resolve(dirname(path), readlinkSync(path));
    realpathSync(path);
    return { kind: "symlink", resolved };
  }
  return stat.isDirectory() ? { kind: "dir" } : { kind: "file" };
}

function observeDir(dir: string): Record<string, LiveEntry> {
  const out: Record<string, LiveEntry> = Object.create(null);
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) out[name] = observeEntry(join(dir, name));
  return out;
}

/** Observe the live global skill dirs. */
export const observe = Effect.fn("Reconcile.observe")(function* () {
  const paths = yield* Paths;
  const observation: Observation = { agents: observeDir(paths.agentsSkills), claude: observeDir(paths.claudeSkills) };
  for (const mirror of paths.skillMirrors) observation[mirror.id] = observeDir(mirror.dir);
  return observation;
});

export interface ApplyResult {
  done: string[];
  skipped: string[];
}

function applySync(agentsSkills: string, mirrors: ReadonlyArray<SkillMirror>, plan: Plan, opts: { force?: boolean }): ApplyResult {
  const done: string[] = [];
  const skipped: string[] = [];
  mkdirSync(agentsSkills, { recursive: true });
  for (const mirror of mirrors) mkdirSync(mirror.dir, { recursive: true });
  const mirrorDir = (id: SkillMirror["id"]) => mirrors.find((mirror) => mirror.id === id)?.dir;

  // force: true tolerates missing paths; real removal failures surface as defects.
  const rmIfExists = (p: string) => rmSync(p, { recursive: true, force: true });
  const stillExpectedSymlink = (path: string, target: string): boolean => {
    try {
      return lstatSync(path).isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === target;
    } catch {
      return false;
    }
  };
  const canReplace = (path: string, target: string): boolean => {
    if (opts.force) return true;
    const current = observeEntry(path);
    return current.kind === "missing" || ((current.kind === "symlink" || current.kind === "broken-symlink") && current.resolved === target);
  };
  const hideOwnedMirrorLinks = (skill: string): void => {
    for (const mirror of mirrors) {
      const path = join(mirror.dir, skill);
      if (!stillExpectedSymlink(path, resolve(mirror.dir, mirrorRelTarget(mirror.id, skill)))) continue;
      rmIfExists(path);
      done.push(`removed ${mirrorLabel(mirror.id)}/${skill} after canonical replacement was refused`);
    }
  };

  const applyAction = Match.type<Action>().pipe(
    Match.discriminator("type")("configure-invocation", (a) => {
      if (skipped.some((message) => message.startsWith(`${a.skill}:`))) return;
      const live = join(agentsSkills, a.skill);
      if (a.origin === "vendor") {
        if (observeEntry(live).kind !== "dir") {
          skipped.push(`${a.skill}: invocation path is not an owned vendor directory`);
          return;
        }
        decorateInstalled(live, a.source, a.preference);
      } else {
        const entry = observeEntry(live);
        const receipt = readReceipt(live);
        const generated = installationPaths(live).generated;
        if (entry.kind !== "symlink" || (entry.resolved !== a.source && !(entry.resolved === generated && receipt?.source === a.source))) {
          skipped.push(`${a.skill}: local invocation symlink changed after preflight`);
          return;
        }
        if (entry.resolved === generated && receipt?.generatedHash && contentHash(generated) !== receipt.generatedHash) {
          skipped.push(`${a.skill}: generated local copy was edited; move edits to the catalog source first`);
          return;
        }
        const target = generateLocal(a.source, live, a.preference);
        rmIfExists(live);
        symlinkSync(target, live);
      }
      done.push(`configured invocation for ${a.skill}`);
    }),
    Match.discriminator("type")("remove-mirror", (a) => {
      const dir = mirrorDir(a.mirror);
      if (dir === undefined) {
        skipped.push(`${a.skill}: ${a.mirror} mirror is not active on this machine`);
        return;
      }
      const mirrorPath = join(dir, a.skill);
      if (skipped.some((message) => message.startsWith(`${a.skill}:`))) {
        skipped.push(`${a.skill}: skipped ${a.mirror} removal after canonical removal was refused`);
        return;
      }
      if (a.expectedTarget && !stillExpectedSymlink(mirrorPath, a.expectedTarget) && !opts.force) {
        skipped.push(`${a.skill}: ${a.mirror} symlink changed after preflight; not removing`);
        return;
      }
      rmIfExists(mirrorPath);
      done.push(`removed ${mirrorLabel(a.mirror)}/${a.skill}`);
    }),
    Match.discriminator("type")("remove-agents", (a) => {
      const agentsPath = join(agentsSkills, a.skill);
      if (a.expectedTarget && !stillExpectedSymlink(agentsPath, a.expectedTarget) && !opts.force) {
        skipped.push(`${a.skill}: agents symlink changed after preflight; not removing`);
        return;
      }
      if (a.verifyHash && !opts.force) {
        if (!existsSync(agentsPath)) return;
        const stat = lstatSync(agentsPath);
        if (!stat.isDirectory() || stat.isSymbolicLink() || installedContentHash(agentsPath) !== a.verifyHash) {
          skipped.push(`${a.skill}: live dir drifted from repo copy; run \`diff ${a.skill}\` then \`vendor ${a.skill}\` or use --force`);
          return;
        }
      }
      rmIfExists(agentsPath);
      done.push(`removed ~/.agents/skills/${a.skill}`);
    }),
    Match.discriminator("type")("ensure-agents-symlink", (a) => {
      const agentsPath = join(agentsSkills, a.skill);
      if (!canReplace(agentsPath, a.expectedTarget ?? a.target)) {
        skipped.push(`${a.skill}: agents path changed after preflight; not replacing`);
        hideOwnedMirrorLinks(a.skill);
        return;
      }
      rmIfExists(agentsPath);
      symlinkSync(a.target, agentsPath);
      done.push(`linked ~/.agents/skills/${a.skill} -> ${a.target}`);
    }),
    Match.discriminator("type")("restore-agents-dir", (a) => {
      const agentsPath = join(agentsSkills, a.skill);
      if (skipped.some((message) => message.startsWith(`${a.skill}:`))) {
        skipped.push(`${a.skill}: skipped restore after canonical removal was refused`);
        return;
      }
      if (!canReplace(agentsPath, a.from)) {
        skipped.push(`${a.skill}: agents path changed after preflight; not replacing`);
        hideOwnedMirrorLinks(a.skill);
        return;
      }
      rmIfExists(agentsPath);
      cpSync(a.from, agentsPath, { recursive: true });
      forgetInvocation(agentsPath);
      done.push(`restored ~/.agents/skills/${a.skill} from repo`);
    }),
    Match.discriminator("type")("ensure-mirror-symlink", (a) => {
      const dir = mirrorDir(a.mirror);
      if (dir === undefined) {
        skipped.push(`${a.skill}: ${a.mirror} mirror is not active on this machine`);
        return;
      }
      // Skip if canonical entry was skipped (avoid creating broken links).
      if (skipped.some((message) => message.startsWith(`${a.skill}:`))) {
        skipped.push(`${a.skill}: skipped ${a.mirror} symlink after canonical replacement was refused`);
        return;
      }
      if (!existsSync(join(agentsSkills, a.skill))) {
        skipped.push(`${a.skill}: skipped ${a.mirror} symlink (no canonical entry)`);
        return;
      }
      const mirrorPath = join(dir, a.skill);
      const relTarget = mirrorRelTarget(a.mirror, a.skill);
      if (!canReplace(mirrorPath, resolve(dir, relTarget))) {
        skipped.push(`${a.skill}: ${a.mirror} path changed after preflight; not replacing`);
        return;
      }
      rmIfExists(mirrorPath);
      symlinkSync(relTarget, mirrorPath);
      done.push(`linked ${mirrorLabel(a.mirror)}/${a.skill}`);
    }),
    Match.exhaustive,
  );

  for (const a of plan.actions) applyAction(a);
  return { done, skipped };
}

/** Execute a plan against the live global dirs. */
export const apply = Effect.fn("Reconcile.apply")(function* (plan: Plan, opts: { force?: boolean } = {}) {
  const paths = yield* Paths;
  return yield* Effect.sync(() => applySync(paths.agentsSkills, paths.skillMirrors, plan, opts));
});

/** Observe the live dirs and plan a sync without applying it. */
export const observeAndPlan = Effect.fn("Reconcile.observeAndPlan")(function* (manifest: Manifest, state: State, opts: { force?: boolean } = {}) {
  const paths = yield* Paths;
  const host = yield* HostRepo;
  const obs = yield* observe();
  return planInstallation(manifest, state, obs, host.repo, paths.agentsSkills, paths.skillMirrors, opts);
});

/** Present Slinky-generated local symlinks to the existing placement planner as owned. */
export function planInstallation(
  manifest: Manifest,
  state: State,
  observed: Observation,
  repo: string,
  agentsSkills: string,
  mirrors: ReadonlyArray<SkillMirror>,
  opts: { force?: boolean } = {},
): Plan {
  const obs: Observation = { ...observed, agents: { ...observed.agents } };
  for (const [name, meta] of Object.entries(manifest.skills)) {
    if (meta.origin !== "local") continue;
    const live = join(agentsSkills, name);
    const entry = obs.agents[name];
    if (
      (entry?.kind === "symlink" || entry?.kind === "broken-symlink") &&
      entry.resolved === installationPaths(live).generated &&
      readReceipt(live)?.source === resolve(repo, meta.path)
    ) {
      obs.agents[name] = { ...entry, resolved: resolve(repo, meta.path) };
    }
  }
  const plan = planSync(manifest, state, obs, { repo, mirrors, ...opts });
  plan.actions = plan.actions.map((a) => {
    const actual = observed.agents[a.skill];
    if (
      a.type === "ensure-agents-symlink" &&
      actual?.kind === "broken-symlink" &&
      obs.agents[a.skill]?.kind === "broken-symlink" &&
      readReceipt(join(agentsSkills, a.skill))?.source === a.target
    )
      return { ...a, expectedTarget: actual.resolved };
    return a.type === "remove-agents" && a.expectedTarget && (actual?.kind === "symlink" || actual?.kind === "broken-symlink") ? { ...a, expectedTarget: actual.resolved } : a;
  });
  for (const [name, meta] of Object.entries(manifest.skills)) {
    if (!isSkillEnabled(manifest, state, name)) continue;
    const source = resolve(repo, meta.path);
    const live = join(agentsSkills, name);
    const entry = obs.agents[name];
    const owned =
      !entry ||
      entry.kind === "missing" ||
      (entry.kind === "broken-symlink" && entry.resolved === source) ||
      (entry.kind === "symlink" && entry.resolved === source) ||
      (meta.origin === "vendor" && entry.kind === "dir");
    if (!owned && !opts.force) continue;
    if (!existsSync(join(source, "SKILL.md"))) continue;
    const preference = invocationPreference(manifest, state, name);
    const sourceText = readFileSync(join(source, "SKILL.md"), "utf8");
    if (meta.origin === "local") {
      const target = localInstallationTarget(source, live, preference);
      const actual = observed.agents[name];
      const rendered = renderInvocation(sourceText, preference);
      if (
        actual?.kind === "symlink" &&
        actual.resolved === target &&
        (target === source ||
          (existsSync(target) && contentHash(target) === contentHash(source, (file) => (file === "SKILL.md" ? Buffer.from(rendered.text) : readFileSync(join(source, file))))))
      )
        continue;
      if (target === source && (!actual || actual.kind === "missing")) continue;
    } else {
      const raw = entry?.kind === "dir" && existsSync(join(live, "SKILL.md")) ? readFileSync(join(live, "SKILL.md"), "utf8") : sourceText;
      const base = entry?.kind === "dir" && existsSync(join(live, "SKILL.md")) ? readInstalledFile(live, "SKILL.md").toString("utf8") : sourceText;
      if (renderInvocation(base, preference).text === raw) continue;
    }
    const action: Action = { type: "configure-invocation", skill: name, source, origin: meta.origin };
    if (preference !== undefined) action.preference = preference;
    plan.actions.push(action);
  }
  return plan;
}

export interface ReconcileOptions {
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

/** Plan and, unless dry-running, apply one catalog reconciliation. */
export const reconcileCatalog = Effect.fn("Reconcile.catalog")(function* (manifest: Manifest, state: State, options: ReconcileOptions = {}) {
  const plan = yield* observeAndPlan(manifest, state, { force: options.force ?? false });
  const applied = options.dryRun ? null : yield* apply(plan, { force: options.force ?? false });
  return { plan, applied };
});
