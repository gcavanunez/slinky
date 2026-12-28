import { Effect, Option } from "effect";
import { Argument, Command } from "effect/unstable/cli";
import { linkProjectSkill, pruneProjectLinks, unlinkProjectSkill } from "../lib/catalog-actions.ts";
import { checkLink } from "../lib/linker.ts";
import { HostRepo } from "../lib/paths.ts";
import { c } from "./render.ts";
import { bail, dryRunFlag, forceFlag, loadHostState, withRepo, switchFlag } from "./shared.ts";

export const linkCommand = Command.make(
  "link",
  {
    skill: Argument.string("skill"),
    project: Argument.string("project").pipe(Argument.optional),
    copy: switchFlag("copy", "Copy the skill into the project (default)"),
    symlink: switchFlag("symlink", "Symlink the skill into the project"),
    noExclude: switchFlag("no-exclude", "Do not add entries to .git/info/exclude"),
    noClaude: switchFlag("no-claude", "Do not create the .claude/skills symlink"),
  },
  (input) =>
    withRepo(
      Effect.gen(function* () {
        const project = Option.getOrElse(input.project, () => process.cwd());
        const mode = input.copy ? "copy" : input.symlink ? "symlink" : "copy";
        const result = yield* linkProjectSkill({
          skill: input.skill,
          project,
          mode,
          gitExclude: !input.noExclude,
          claude: !input.noClaude,
        });
        const link = result.link;
        console.log(`linked ${c.bold(input.skill)} (${mode}) into ${link.project}`);
        for (const t of link.targets) console.log(`  ${t}`);
        if (link.excludedTargets.length > 0) console.log(c.dim("  added to .git/info/exclude"));
      }),
    ),
).pipe(Command.withDescription("Link a skill into a project (project defaults to the current directory)"));

export const unlinkCommand = Command.make(
  "unlink",
  {
    skill: Argument.string("skill"),
    project: Argument.string("project").pipe(Argument.optional),
    force: forceFlag,
  },
  (input) =>
    withRepo(
      Effect.gen(function* () {
        const result = yield* unlinkProjectSkill(
          input.skill,
          Option.getOrElse(input.project, () => process.cwd()),
          {
            force: input.force,
          },
        );
        for (const warning of result.warnings) console.log(c.yellow(`warn: ${warning}`));
        console.log(`unlinked ${c.bold(input.skill)} from ${result.link.project}`);
      }),
    ),
).pipe(Command.withDescription("Remove a recorded project link"));

const pruneLinks = Effect.fn("Cli.pruneLinks")(function* (dryRun: boolean) {
  const pruned = yield* pruneProjectLinks({ dryRun });
  if (pruned.length === 0) {
    console.log(c.dim("every linked project still exists; nothing to prune"));
    return;
  }
  for (const { link, leftover } of pruned) {
    console.log(`${dryRun ? "would forget" : "forgot"} ${c.bold(link.skill)} -> ${link.project} (project no longer exists)`);
    if (leftover) console.log(c.yellow(`  ${leftover.file} may still hide ${leftover.lines.join(", ")}; remove those lines if they were this link's`));
  }
});

export const linksCommand = Command.make(
  "links",
  {
    check: switchFlag("check", "Verify each link's health"),
    prune: switchFlag("prune", "Forget links whose project folder no longer exists (a removed worktree, say)"),
    dryRun: dryRunFlag,
  },
  ({ check, prune, dryRun }) =>
    withRepo(
      Effect.gen(function* () {
        if (prune) return yield* pruneLinks(dryRun);
        if (dryRun) return yield* bail("--dry-run only applies to --prune");
        const { manifest, state } = yield* loadHostState;
        const { repo } = yield* HostRepo;
        if (state.projectLinks.length === 0) {
          console.log(c.dim("no project links recorded"));
          return;
        }
        const found = new Set<string>();
        for (const link of state.projectLinks) {
          const health = check ? checkLink(manifest, link, repo) : undefined;
          if (health) found.add(health);
          console.log(`${c.bold(link.skill)} -> ${link.project} (${link.mode})${health ? ` [${health}]` : ""}`);
        }
        if (found.has("project-gone")) console.log(c.dim("project-gone: run `slinky links --prune` to forget those links"));
        if (found.has("stale-link")) console.log(c.dim("stale-link: the skill moved in the catalog; `slinky sync` points the symlink at its new folder"));
      }),
    ),
).pipe(Command.withDescription("List recorded project links, check their health, or prune links to deleted projects"));
