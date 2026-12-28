import { spawn } from "node:child_process";
import { Effect, Schema } from "effect";
import packageJson from "../../package.json" with { type: "json" };
import { errorDetail, FleetMember, OperationFailed } from "../domain/model.ts";
import { pushCatalog, emitConvergenceEvent, syncCatalog } from "./convergence.ts";
import type { ConvergenceEventSink, ConvergenceTone } from "./convergence.ts";
import { compareWithUpstream, requireUpstream } from "./git.ts";
import { HostRepo, Paths } from "./paths.ts";

export interface FleetSyncOptions {
  readonly dryRun?: boolean;
  readonly onEvent?: ConvergenceEventSink;
}

export interface FleetRunOptions extends FleetSyncOptions {
  /** Follower names to sync; empty or absent means the whole fleet. */
  readonly only?: ReadonlyArray<string>;
  /** Before a follower pulls, upgrade its slinky when it is older than the leader's (see upgradeFleet). */
  readonly upgrade?: boolean;
}

export interface FleetUpgradeOptions {
  readonly dryRun?: boolean;
  /** Follower names to upgrade; empty or absent means the whole fleet. */
  readonly only?: ReadonlyArray<string>;
  readonly onEvent?: ConvergenceEventSink;
}

export interface FollowerResult {
  readonly member: FleetMember;
  /** Exit status of ssh (the remote command's status when the connection succeeded); null if ssh never ran. */
  readonly status: number | null;
  /** stdout and stderr interleaved in arrival order. */
  readonly output: string;
}

export interface FollowerFields {
  readonly name: string;
  readonly ssh: string;
  /** Blank means `slinky` on the remote PATH. Absent keeps a stored follower's command. */
  readonly command?: string | undefined;
  /** Blank removes the upgrade command. Absent keeps a stored follower's. */
  readonly upgrade?: string | undefined;
}

const bail = (message: string) => Effect.fail(new OperationFailed({ message }));

const decodeMember = Schema.decodeUnknownSync(FleetMember);

/** Typed-in follower fields, trimmed and not yet validated; blank optional fields are left out. */
interface TrimmedFollower {
  name: string;
  ssh: string;
  command?: string;
  upgrade?: string;
}

/** Validate typed-in follower fields; a blank command falls back to `slinky`, a blank upgrade to none. */
export const followerFromFields = (fields: FollowerFields) =>
  Effect.try({
    try: () => {
      const member: TrimmedFollower = { name: fields.name.trim(), ssh: fields.ssh.trim() };
      const command = fields.command?.trim();
      const upgrade = fields.upgrade?.trim();
      if (command) member.command = command;
      if (upgrade) member.upgrade = upgrade;
      return decodeMember(member);
    },
    catch: (error) => new OperationFailed({ message: `invalid follower: ${errorDetail(error)}` }),
  });

/**
 * Add a follower, or replace the one named `previous` (a rename when the names
 * differ). Refuses to overwrite a different follower that already has the name.
 * A field left out keeps the stored follower's value: the TUI form has no upgrade
 * field, and `fleet add` again with only `--upgrade` keeps the command.
 */
export const saveFollower = Effect.fn("Fleet.saveFollower")(function* (fields: FollowerFields, previous?: string) {
  const paths = yield* Paths;
  const current = yield* paths.readFleet();
  const replacing = previous ?? fields.name.trim();
  const stored = current.find((candidate) => candidate.name === replacing);
  const member = yield* followerFromFields({ ...fields, command: fields.command ?? stored?.command, upgrade: fields.upgrade ?? stored?.upgrade });
  const taken = current.some((candidate) => candidate.name === member.name && candidate.name !== previous);
  if (taken && previous !== undefined) return yield* bail(`another follower is already named ${member.name}`);
  const exists = stored !== undefined;
  const fleet = yield* paths.updateFleet((latest) =>
    exists ? latest.map((candidate) => (candidate.name === replacing ? member : candidate)) : [...latest.filter((candidate) => candidate.name !== member.name), member],
  );
  return { member, fleet, replaced: exists };
});

export const removeFollower = Effect.fn("Fleet.removeFollower")(function* (name: string) {
  const paths = yield* Paths;
  const current = yield* paths.readFleet();
  if (!current.some((member) => member.name === name)) return yield* bail(`no follower named ${name}`);
  return yield* paths.updateFleet((latest) => latest.filter((member) => member.name !== name));
});

/** Pick members by name, keeping registration order; no names means the whole fleet. */
export function selectFleetMembers(fleet: ReadonlyArray<FleetMember>, names: ReadonlyArray<string>): ReadonlyArray<FleetMember> | { readonly unknown: ReadonlyArray<string> } {
  if (names.length === 0) return fleet;
  const known = new Set(fleet.map((member) => member.name));
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length > 0) return { unknown };
  const wanted = new Set(names);
  return fleet.filter((member) => wanted.has(member.name));
}

/** The ssh argv that runs one shell command on a follower. */
function sshArgv(member: FleetMember, remoteCommand: string): ReadonlyArray<string> {
  // BatchMode: a password or host-key prompt would hang a parallel run instead of failing it.
  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", member.ssh, remoteCommand];
}

/** The ssh argv that runs one slinky subcommand on a follower. */
function remoteArgv(member: FleetMember, subcommand: string): ReadonlyArray<string> {
  return sshArgv(member, `${member.command ?? "slinky"} ${subcommand}`);
}

/** The follower's upgrade command for `version`, or undefined when it has none. */
export function upgradeCommand(member: FleetMember, version: string): string | undefined {
  return member.upgrade?.replaceAll("{version}", version);
}

/**
 * The ssh invocation that makes one follower take the leader's catalog. The
 * remote command is a shell string by nature of ssh; the member's command is
 * the user's own configuration, so it is passed through verbatim.
 */
export function followerArgv(member: FleetMember, dryRun: boolean): ReadonlyArray<string> {
  return remoteArgv(member, `sync --follower${dryRun ? " --dry-run" : ""}`);
}

const runRemote = (member: FleetMember, argv: ReadonlyArray<string>) =>
  Effect.callback<FollowerResult>((resume) => {
    const [command = "ssh", ...args] = argv;
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.on("error", (error) => resume(Effect.succeed({ member, status: null, output: `${output}could not run ssh: ${error.message}\n` })));
    child.on("close", (status) => resume(Effect.succeed({ member, status, output })));
    return Effect.sync(() => child.kill());
  });

/** Check that a follower is reachable and its slinky runs, without changing anything there. */
export const checkFollower = (member: FleetMember) => runRemote(member, remoteArgv(member, "version"));

/** The release this machine runs; followers are brought to it, never past it. */
export const leaderVersion: string = packageJson.version;

/** The version in `slinky version` output: `0.9.0` from a release build, `slinky 0.9.0` from a checkout. */
export function parseSlinkyVersion(output: string): string | undefined {
  const last = output.trim().split("\n").at(-1)?.trim() ?? "";
  return /^(?:slinky\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(last)?.[1];
}

/** Order two release versions (major.minor.patch); a pre-release comes before its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => {
    const dash = value.indexOf("-");
    const core = dash < 0 ? value : value.slice(0, dash);
    return { parts: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre: dash < 0 ? "" : value.slice(dash + 1) };
  };
  const left = parse(a);
  const right = parse(b);
  for (let index = 0; index < 3; index++) {
    const difference = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === "") return 1;
  if (right.pre === "") return -1;
  return left.pre < right.pre ? -1 : 1;
}

/** Where a follower's slinky stands against the leader's, and what an upgrade did about it. */
export type VersionOutcome =
  /** ssh could not connect (or never ran); the result carries its output. */
  | { readonly kind: "unreachable"; readonly result: FollowerResult }
  | { readonly kind: "unknown"; readonly output: string }
  | { readonly kind: "current"; readonly version: string }
  | { readonly kind: "ahead"; readonly version: string }
  /** Older than the leader and not upgraded: not asked to, or no upgrade command. */
  | { readonly kind: "behind"; readonly version: string }
  | { readonly kind: "would-upgrade"; readonly from: string; readonly command: string }
  | { readonly kind: "upgraded"; readonly from: string; readonly version: string }
  | { readonly kind: "upgrade-failed"; readonly from: string; readonly detail: string; readonly output: string };

/** On the leader's release once the run is over; a dry run counts what it would upgrade. */
export const onLeaderVersion = (outcome: VersionOutcome): boolean => outcome.kind === "current" || outcome.kind === "upgraded" || outcome.kind === "would-upgrade";

// ssh exits with 255 when it cannot connect, and with the remote command's status otherwise.
const unreachable = (result: FollowerResult) => result.status === null || result.status === 255;

/**
 * Read a follower's slinky version. With `upgrade`, an older one runs its upgrade command and is
 * read again, so "upgraded" means the follower now reports the target version.
 */
const tendFollowerVersion = (member: FleetMember, target: string, options: { readonly upgrade: boolean; readonly dryRun: boolean }) =>
  Effect.gen(function* () {
    const probe = yield* runRemote(member, remoteArgv(member, "version"));
    if (unreachable(probe)) return { kind: "unreachable", result: probe } satisfies VersionOutcome;
    const from = probe.status === 0 ? parseSlinkyVersion(probe.output) : undefined;
    if (from === undefined) return { kind: "unknown", output: probe.output } satisfies VersionOutcome;
    const order = compareVersions(from, target);
    if (order === 0) return { kind: "current", version: from } satisfies VersionOutcome;
    if (order > 0) return { kind: "ahead", version: from } satisfies VersionOutcome;
    const command = upgradeCommand(member, target);
    if (!options.upgrade || command === undefined) return { kind: "behind", version: from } satisfies VersionOutcome;
    if (options.dryRun) return { kind: "would-upgrade", from, command } satisfies VersionOutcome;
    const ran = yield* runRemote(member, sshArgv(member, command));
    if (ran.status !== 0) {
      return { kind: "upgrade-failed", from, detail: `the upgrade command exited with ${ran.status ?? "no status"}`, output: ran.output } satisfies VersionOutcome;
    }
    const check = yield* runRemote(member, remoteArgv(member, "version"));
    const now = check.status === 0 ? parseSlinkyVersion(check.output) : undefined;
    if (now !== undefined && compareVersions(now, target) === 0) return { kind: "upgraded", from, version: now } satisfies VersionOutcome;
    return { kind: "upgrade-failed", from, detail: `it reports ${now ?? "no version"} after upgrading`, output: `${ran.output}${check.output}` } satisfies VersionOutcome;
  });

/** One line about a follower's version, plus the remote output worth showing with it. */
export interface VersionReport {
  readonly message: string;
  readonly tone?: ConvergenceTone;
  readonly output?: string;
}

export function describeVersion(member: FleetMember, outcome: VersionOutcome, target: string): VersionReport {
  const name = member.name;
  switch (outcome.kind) {
    case "unreachable":
      return { message: `${name}: could not reach it over ssh`, tone: "error", output: outcome.result.output };
    case "unknown":
      return { message: `${name}: slinky there did not report a version`, tone: "error", output: outcome.output };
    case "current":
      return { message: `${name}: slinky ${outcome.version}, current`, tone: "dim" };
    case "ahead":
      return { message: `${name}: slinky ${outcome.version} is newer than this machine's ${target}; upgrade the leader first`, tone: "warning" };
    case "behind":
      return member.upgrade === undefined
        ? {
            message: `${name}: slinky ${outcome.version}, the leader runs ${target}; set its upgrade command with \`slinky fleet add ${name} ${member.ssh} --upgrade <command>\``,
            tone: "warning",
          }
        : { message: `${name}: slinky ${outcome.version}, the leader runs ${target}; \`slinky fleet upgrade\` brings it up to date`, tone: "warning" };
    case "would-upgrade":
      return { message: `${name}: slinky ${outcome.from} -> ${target}, would run: ${outcome.command}` };
    case "upgraded":
      return { message: `${name}: slinky ${outcome.from} -> ${outcome.version}, upgraded`, tone: "success" };
    case "upgrade-failed":
      return { message: `${name}: still on slinky ${outcome.from}; ${outcome.detail}`, tone: "error", output: outcome.output };
  }
}

const reportVersion = (sink: ConvergenceEventSink | undefined, member: FleetMember, outcome: VersionOutcome, target: string) =>
  Effect.gen(function* () {
    const { message, tone, output } = describeVersion(member, outcome, target);
    yield* emitConvergenceEvent(sink, tone === undefined ? { type: "message", message } : { type: "message", message, tone });
    // The end of a failed install says why; the rest is usually progress noise.
    const tail = (output ?? "").trimEnd().split("\n").filter(Boolean).slice(-12);
    if (tail.length > 0) yield* emitConvergenceEvent(sink, { type: "message", message: tail.map((line) => `  ${line}`).join("\n"), tone: "dim" });
  });

/** The followers a fleet command acts on: the named ones, or every registered follower. */
const selectedFollowers = Effect.fn("Fleet.selectedFollowers")(function* (only: ReadonlyArray<string> = []) {
  const paths = yield* Paths;
  const fleet = yield* paths.readFleet();
  if (fleet.length === 0) return yield* bail("no followers registered; add one with `slinky fleet add <name> <ssh-target>`");
  const selected = selectFleetMembers(fleet, only);
  if ("unknown" in selected) return yield* bail(`unknown follower(s): ${selected.unknown.join(", ")}`);
  return selected;
});

/**
 * `fleet upgrade`: bring every selected follower's slinky to this machine's release with its
 * upgrade command, all at once, then read each version again. Fails naming every follower that
 * does not end on the leader's version; one unreachable follower never stops the others.
 */
export const upgradeFleet = Effect.fn("Fleet.upgradeFleet")(function* (options: FleetUpgradeOptions = {}) {
  const selected = yield* selectedFollowers(options.only);
  const dryRun = options.dryRun ?? false;
  yield* emitConvergenceEvent(options.onEvent, { type: "message", message: `this machine runs slinky ${leaderVersion}`, tone: "dim" });
  const outcomes = yield* Effect.forEach(
    selected,
    (member) =>
      tendFollowerVersion(member, leaderVersion, { upgrade: true, dryRun }).pipe(
        Effect.tap((outcome) => reportVersion(options.onEvent, member, outcome, leaderVersion)),
        Effect.map((outcome) => ({ member, outcome })),
      ),
    { concurrency: "unbounded" },
  );
  const off = outcomes.filter(({ outcome }) => !onLeaderVersion(outcome)).map(({ member }) => member.name);
  if (off.length > 0) return yield* bail(`${off.length} of ${outcomes.length} follower(s) not on slinky ${leaderVersion}: ${off.join(", ")}`);
  yield* emitConvergenceEvent(options.onEvent, {
    type: "message",
    message: dryRun ? `${outcomes.length} follower(s) checked; nothing changed` : `${outcomes.length} follower(s) on slinky ${leaderVersion}`,
    tone: "success",
  });
  return outcomes;
});

/**
 * One follower's part of a fleet sync: read its slinky version (upgrading an older one first when
 * asked), then pull. A follower ssh cannot reach is reported once rather than timing out twice.
 */
const followerStep = (member: FleetMember, options: { readonly dryRun: boolean; readonly upgrade: boolean; readonly onEvent: ConvergenceEventSink | undefined }) =>
  Effect.gen(function* () {
    const version = yield* tendFollowerVersion(member, leaderVersion, options);
    const result = version.kind === "unreachable" ? version.result : yield* runRemote(member, followerArgv(member, options.dryRun));
    yield* emitConvergenceEvent(options.onEvent, { type: "follower", name: member.name, target: member.ssh, status: result.status, output: result.output });
    // Only a version worth acting on gets a line: the follower block above already shows ssh failures.
    if (version.kind !== "unreachable" && version.kind !== "unknown" && version.kind !== "current") yield* reportVersion(options.onEvent, member, version, leaderVersion);
    return { result, version };
  });

/**
 * Converge the leader and publish it: full sync (save, pull, reconcile,
 * restore), then push whatever the upstream does not have yet, so followers
 * pulling from that upstream see exactly this catalog.
 */
export const syncLeader = Effect.fn("Fleet.syncLeader")(function* (options: FleetSyncOptions) {
  const { repo } = yield* HostRepo;
  const { upstream } = yield* requireUpstream(repo).pipe(
    Effect.mapError((error) => new OperationFailed({ message: `fleet sync publishes through the leader's upstream: ${error.message}` })),
  );
  yield* syncCatalog({ dryRun: options.dryRun ?? false, onEvent: options.onEvent });
  const say = (text: string) => emitConvergenceEvent(options.onEvent, { type: "message", message: text });
  yield* emitConvergenceEvent(options.onEvent, { type: "section", title: "publish", leadingBlank: true });
  const comparison = yield* compareWithUpstream(repo);
  if (comparison.kind !== "compared") return yield* bail(`could not compare the leader with ${upstream} before publishing`);
  if (comparison.behind > 0) return yield* bail(`leader is ${comparison.behind} commit(s) behind ${upstream} after syncing; run the fleet sync again`);
  if (options.dryRun) {
    yield* say(comparison.ahead > 0 ? `would push ${comparison.ahead} commit(s) to ${upstream}` : `would push anything the save above commits to ${upstream}`);
    return;
  }
  if (comparison.ahead === 0) {
    yield* say(`${upstream} already has the leader's catalog`);
    return;
  }
  yield* pushCatalog({ onEvent: options.onEvent });
});

/**
 * The whole fleet sync: converge and publish the leader, then have every
 * selected follower pull, reporting each one as it finishes. Before pulling,
 * each follower's slinky version is read: an older one is reported, or with
 * `upgrade` brought to the leader's release. Reads the followers from the
 * config file at call time.
 */
export const syncFleet = Effect.fn("Fleet.syncFleet")(function* (options: FleetRunOptions = {}) {
  const selected = yield* selectedFollowers(options.only);
  const dryRun = options.dryRun ?? false;
  const upgrade = options.upgrade ?? false;
  yield* syncLeader(options);
  yield* emitConvergenceEvent(options.onEvent, { type: "section", title: "followers", leadingBlank: true });
  for (const member of selected) yield* emitConvergenceEvent(options.onEvent, { type: "message", message: `$ ${followerArgv(member, dryRun).join(" ")}`, tone: "dim" });
  const steps = yield* Effect.forEach(selected, (member) => followerStep(member, { dryRun, upgrade, onEvent: options.onEvent }), { concurrency: "unbounded" });
  const failed = steps.filter(({ result }) => result.status !== 0).map(({ result }) => result.member.name);
  // Asked to upgrade, a follower that synced but is not on the leader's release still counts against the run.
  const off = upgrade ? steps.filter(({ result, version }) => result.status === 0 && !onLeaderVersion(version)).map(({ result }) => result.member.name) : [];
  const problems = [
    ...(failed.length > 0 ? [`${failed.length} of ${steps.length} follower(s) failed: ${failed.join(", ")}`] : []),
    ...(off.length > 0 ? [`${off.length} follower(s) not on slinky ${leaderVersion}: ${off.join(", ")}`] : []),
  ];
  if (problems.length > 0) return yield* bail(problems.join("; "));
  yield* emitConvergenceEvent(options.onEvent, { type: "message", message: `${steps.length} follower(s) ${dryRun ? "previewed" : "synced"}`, tone: "success" });
  return steps.map(({ result }) => result);
});
