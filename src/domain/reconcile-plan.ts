import { join, resolve } from "node:path";
import { classifyPlacement } from "./catalog-inspection.ts";
import type { LiveEntry } from "./catalog-inspection.ts";
import { isSkillEnabled } from "./model.ts";
import type { Manifest, State } from "./model.ts";

/**
 * Another agent's global skill directory that mirrors the canonical store with
 * relative symlinks: Claude Code reads `~/.claude/skills`, Antigravity reads
 * `~/.gemini/config/skills`.
 */
export type MirrorId = "claude" | "gemini";

export interface SkillMirror {
  readonly id: MirrorId;
  readonly dir: string;
}

const mirrorLayouts = {
  claude: { label: "~/.claude/skills", toAgents: ["..", ".."] },
  gemini: { label: "~/.gemini/config/skills", toAgents: ["..", "..", ".."] },
} satisfies Record<MirrorId, { readonly label: string; readonly toAgents: ReadonlyArray<string> }>;

export const mirrorLabel = (id: MirrorId): string => mirrorLayouts[id].label;

/** Relative target for a `<mirror>/<name>` visibility symlink into `~/.agents/skills`. */
export const mirrorRelTarget = (id: MirrorId, name: string) => join(...mirrorLayouts[id].toAgents, ".agents", "skills", name);

/** Relative target for a `~/.claude/skills/<name>` visibility symlink. */
export const claudeRelTarget = (name: string) => mirrorRelTarget("claude", name);

export interface Observation {
  agents: Record<string, LiveEntry>;
  claude: Record<string, LiveEntry>;
  /** Present only when the Antigravity mirror is active on this machine. */
  gemini?: Record<string, LiveEntry>;
}

export type Action =
  | { type: "configure-invocation"; skill: string; source: string; origin: "local" | "vendor"; preference?: boolean }
  | { type: "ensure-agents-symlink"; skill: string; target: string; expectedTarget?: string }
  | { type: "restore-agents-dir"; skill: string; from: string }
  | { type: "remove-agents"; skill: string; verifyHash?: string; expectedTarget?: string }
  | { type: "ensure-mirror-symlink"; mirror: MirrorId; skill: string }
  | { type: "remove-mirror"; mirror: MirrorId; skill: string; expectedTarget?: string };

/** The action's name in previews; mirror actions name their mirror, e.g. `ensure-gemini-symlink`. */
export function actionVerb(action: Action): string {
  if (action.type === "ensure-mirror-symlink") return `ensure-${action.mirror}-symlink`;
  if (action.type === "remove-mirror") return `remove-${action.mirror}`;
  return action.type;
}

/** One line for previews, e.g. `ensure-claude-symlink foo`. */
export const describeAction = (action: Action): string => `${actionVerb(action)} ${action.skill}`;

export interface Plan {
  actions: Action[];
  warnings: string[];
}

export interface PlanOptions {
  /** Repo root the plan should link against. */
  readonly repo: string;
  /** ~/.claude/skills dir used to resolve expected claude symlink targets. */
  readonly claudeSkills?: string;
  /** Mirror directories to keep in step; defaults to the claude mirror alone. */
  readonly mirrors?: ReadonlyArray<SkillMirror>;
  readonly force?: boolean;
}

/**
 * Pure planner: given manifest + enabled state + observed filesystem, compute
 * the actions needed to reconcile the global dirs.
 *
 * Desired state:
 * - enabled local skill:  ~/.agents/skills/<n> is a symlink -> <repo>/skills/<n>
 * - enabled vendor skill: ~/.agents/skills/<n> is a real dir (skills.sh compatible)
 * - any enabled skill:    each mirror (~/.claude/skills, ~/.gemini/config/skills) holds
 *                         a relative symlink <mirror>/<n> -> ~/.agents/skills/<n>
 * - disabled skill:       absent from the store and every mirror (repo retains the content)
 */
function mirrorEntry(obs: Observation, id: MirrorId, name: string): LiveEntry {
  const entries = obs[id] ?? {};
  return Object.hasOwn(entries, name) ? entries[name]! : { kind: "missing" };
}

export function planSync(manifest: Manifest, state: State, obs: Observation, opts: PlanOptions): Plan {
  const repo = opts.repo;
  const mirrors = opts.mirrors ?? [{ id: "claude", dir: opts.claudeSkills ?? "" }];
  const force = opts.force ?? false;
  const actions: Action[] = [];
  const warnings: string[] = [];

  for (const [name, meta] of Object.entries(manifest.skills)) {
    const enabled = isSkillEnabled(manifest, state, name);
    const live: LiveEntry = Object.hasOwn(obs.agents, name) ? obs.agents[name]! : { kind: "missing" };
    const repoPath = resolve(repo, meta.path);
    const placement = classifyPlacement(live, repoPath);

    if (enabled) {
      // canonical store
      if (meta.origin === "local") {
        if (placement === "missing" || placement === "broken-symlink") {
          actions.push({ type: "ensure-agents-symlink", skill: name, target: repoPath });
        } else if (placement === "wrong-symlink") {
          if (force) actions.push({ type: "ensure-agents-symlink", skill: name, target: repoPath });
          else {
            warnings.push(`${name}: symlink points outside the catalog (use --force to replace)`);
            continue;
          }
        } else if (placement === "dir" || placement === "file") {
          if (force) {
            actions.push({ type: "remove-agents", skill: name, verifyHash: meta.contentHash });
            actions.push({ type: "ensure-agents-symlink", skill: name, target: repoPath });
          } else {
            warnings.push(`${name}: real ${live.kind} where symlink to repo expected (use --force to replace)`);
            continue;
          }
        }
      } else {
        if (placement === "missing" || placement === "broken-symlink") {
          actions.push({ type: "restore-agents-dir", skill: name, from: repoPath });
        } else if (placement === "expected-symlink") {
          // normalize to a real dir so skills.sh can update in place
          actions.push({ type: "remove-agents", skill: name, expectedTarget: live.kind === "symlink" ? live.resolved : repoPath });
          actions.push({ type: "restore-agents-dir", skill: name, from: repoPath });
        } else if (placement === "wrong-symlink") {
          if (force) {
            actions.push({ type: "remove-agents", skill: name });
            actions.push({ type: "restore-agents-dir", skill: name, from: repoPath });
          } else {
            warnings.push(`${name}: symlink points outside the catalog (use --force to replace)`);
            continue;
          }
        } else if (placement === "file") {
          if (force) {
            actions.push({ type: "remove-agents", skill: name });
            actions.push({ type: "restore-agents-dir", skill: name, from: repoPath });
          } else {
            warnings.push(`${name}: plain file where vendor directory expected (use --force to replace)`);
            continue;
          }
        }
        // dir: leave as-is; drift is surfaced by `status`/`diff`, not sync
      }
      // mirror visibility
      for (const mirror of mirrors) {
        const entry = mirrorEntry(obs, mirror.id, name);
        const at = { mirror: mirror.id, skill: name };
        const mirrorPlacement = classifyPlacement(entry, resolve(mirror.dir, mirrorRelTarget(mirror.id, name)));
        if (mirrorPlacement === "missing" || mirrorPlacement === "broken-symlink") {
          actions.push({ type: "ensure-mirror-symlink", ...at });
        } else if (mirrorPlacement === "wrong-symlink") {
          if (force) actions.push({ type: "ensure-mirror-symlink", ...at });
          else warnings.push(`${name}: ${mirror.id} symlink points outside the catalog (use --force to replace)`);
        } else if (mirrorPlacement === "dir" || mirrorPlacement === "file") {
          if (force) {
            actions.push({ type: "remove-mirror", ...at });
            actions.push({ type: "ensure-mirror-symlink", ...at });
          } else {
            warnings.push(`${name}: real ${entry.kind} in ${mirrorLabel(mirror.id)} (use --force to replace with symlink)`);
          }
        }
      }
    } else {
      for (const mirror of mirrors) {
        const entry = mirrorEntry(obs, mirror.id, name);
        const at = { mirror: mirror.id, skill: name };
        const target = resolve(mirror.dir, mirrorRelTarget(mirror.id, name));
        const mirrorPlacement = classifyPlacement(entry, target);
        if (mirrorPlacement === "expected-symlink" || mirrorPlacement === "broken-symlink") {
          actions.push({ type: "remove-mirror", ...at, expectedTarget: entry.kind === "symlink" || entry.kind === "broken-symlink" ? entry.resolved : target });
        } else if (mirrorPlacement === "wrong-symlink") {
          if (force) actions.push({ type: "remove-mirror", ...at });
          else warnings.push(`${name}: ${mirror.id} symlink points outside the catalog; not removing without --force`);
        } else if (mirrorPlacement === "dir" || mirrorPlacement === "file") {
          if (force) actions.push({ type: "remove-mirror", ...at });
          else warnings.push(`${name}: real ${entry.kind} in ${mirrorLabel(mirror.id)}; not removing without --force`);
        }
      }
      if (placement === "expected-symlink" || placement === "broken-symlink") {
        actions.push({ type: "remove-agents", skill: name, expectedTarget: live.kind === "symlink" || live.kind === "broken-symlink" ? live.resolved : repoPath });
      } else if (placement === "wrong-symlink") {
        if (force) actions.push({ type: "remove-agents", skill: name });
        else warnings.push(`${name}: symlink points outside the catalog; not removing without --force`);
      } else if (placement === "dir") {
        if (meta.origin === "vendor") actions.push({ type: "remove-agents", skill: name, verifyHash: meta.contentHash });
        else if (force) actions.push({ type: "remove-agents", skill: name });
        else warnings.push(`${name}: real directory replaced the catalog symlink; not removing without --force`);
      } else if (placement === "file") {
        if (force) actions.push({ type: "remove-agents", skill: name });
        else warnings.push(`${name}: unexpected plain file in ~/.agents/skills; not touching it without --force`);
      }
    }
  }

  for (const name of Object.keys(obs.agents)) {
    if (!Object.hasOwn(manifest.skills, name)) {
      warnings.push(`${name}: present in ~/.agents/skills but not in manifest (foreign; ignored)`);
    }
  }

  const order = {
    "configure-invocation": 5,
    "remove-mirror": 0,
    "remove-agents": 1,
    "ensure-agents-symlink": 2,
    "restore-agents-dir": 3,
    "ensure-mirror-symlink": 4,
  } satisfies Record<Action["type"], number>;
  actions.sort((a, b) => order[a.type] - order[b.type]);
  return { actions, warnings };
}
