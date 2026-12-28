import { Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/unstable/cli";
import { removeFollower, saveFollower, syncFleet, upgradeFleet } from "../lib/fleet.ts";
import { Paths } from "../lib/paths.ts";
import { c, pad, renderConvergenceEvent } from "./render.ts";
import { dryRunFlag, switchFlag, withRepo } from "./shared.ts";

const fleetList = Effect.gen(function* () {
  const paths = yield* Paths;
  const fleet = yield* paths.readFleet();
  if (fleet.length === 0) {
    console.log(c.dim("no followers registered; add one with `slinky fleet add <name> <ssh-target>`"));
    return;
  }
  const width = Math.max(...fleet.map((member) => member.name.length)) + 2;
  for (const member of fleet) {
    const command = member.command === undefined ? "" : c.dim(`  (runs ${member.command})`);
    console.log(`${pad(member.name, width)}${member.ssh}${command}`);
    if (member.upgrade !== undefined) console.log(c.dim(`${pad("", width)}upgrade: ${member.upgrade}`));
  }
});

const fleetAddCommand = Command.make(
  "add",
  {
    name: Argument.string("name"),
    ssh: Argument.string("ssh-target"),
    command: Flag.string("command").pipe(
      Flag.optional,
      Flag.withDescription('Remote command that runs slinky when it is not on the non-interactive ssh PATH (e.g. "~/.bun/bin/slinky"); "" goes back to `slinky`'),
    ),
    upgrade: Flag.string("upgrade").pipe(
      Flag.optional,
      Flag.withDescription(
        'Remote command that installs this machine\'s slinky release for `fleet upgrade`, {version} standing for it (e.g. "npm install -g @gcavanunez/slinky@{version}"); "" removes it',
      ),
    ),
  },
  ({ name, ssh, command, upgrade }) =>
    Effect.gen(function* () {
      const saved = yield* saveFollower({ name, ssh, command: Option.getOrUndefined(command), upgrade: Option.getOrUndefined(upgrade) });
      console.log(`${saved.replaced ? "updated" : "added"} follower ${c.bold(saved.member.name)} -> ${saved.member.ssh}`);
    }),
).pipe(Command.withDescription("Register a follower this machine syncs over ssh, or update one (options left out keep their stored values)"));

const fleetUpgradeCommand = Command.make(
  "upgrade",
  {
    dryRun: dryRunFlag,
    only: Argument.string("follower").pipe(Argument.variadic({ min: 0 })),
  },
  ({ dryRun, only }) => upgradeFleet({ dryRun, only, onEvent: renderConvergenceEvent }).pipe(Effect.asVoid),
).pipe(Command.withDescription("Bring every follower's slinky to this machine's release with its upgrade command, then confirm each version"));

const fleetRemoveCommand = Command.make("remove", { name: Argument.string("name") }, ({ name }) =>
  Effect.gen(function* () {
    yield* removeFollower(name);
    console.log(`removed follower ${name}`);
  }),
).pipe(Command.withDescription("Stop syncing a follower"));

const fleetSyncCommand = Command.make(
  "sync",
  {
    dryRun: dryRunFlag,
    upgrade: switchFlag("upgrade", "Before a follower pulls, upgrade its slinky when it is older than this machine's (see `fleet upgrade`)"),
    only: Argument.string("follower").pipe(Argument.variadic({ min: 0 })),
  },
  ({ dryRun, upgrade, only }) =>
    withRepo(
      Effect.gen(function* () {
        console.log(c.bold("LEADER"));
        yield* syncFleet({ dryRun, only, upgrade, onEvent: renderConvergenceEvent });
      }),
    ),
).pipe(Command.withDescription("Sync and push this machine, then have every follower pull, reconcile, and restore over ssh"));

export const fleetCommand = Command.make("fleet", {}, () => fleetList).pipe(
  Command.withDescription("List the followers this machine leads, or register, remove, sync, and upgrade them"),
  Command.withSubcommands([fleetAddCommand, fleetRemoveCommand, fleetSyncCommand, fleetUpgradeCommand]),
);
