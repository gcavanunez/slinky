import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { Manifest } from "./domain/model.ts";
import { stripAnsi } from "./cli/render.ts";
import { contentHash } from "./lib/hash.ts";
import { installationPaths } from "./lib/invocation.ts";

const roots: string[] = [];
setDefaultTimeout(30_000);

// Every spawned CLI asks this stand-in instead of GitHub. A request for <fixture>/github/repos/<owner>/<repo>/contents/<parent>
// answers with that path plus ".json", written by the test (see githubAnswers), or 404, which leaves a skill "unchecked".
// It runs in its own process: runCli blocks this one until the CLI exits.
const githubStub = Bun.spawn(
  [
    process.execPath,
    "-e",
    `const server = Bun.serve({ port: 0, async fetch(request) {
      const file = Bun.file(decodeURIComponent(new URL(request.url).pathname).replace(/\\/+$/, "") + ".json");
      return (await file.exists()) ? new Response(file) : new Response('{"message":"Not Found"}', { status: 404 });
    } });
    console.log(server.port);`,
  ],
  { stdout: "pipe" },
);
const githubPort = (await githubStub.stdout.getReader().read()).value;
const githubApi = `http://127.0.0.1:${new TextDecoder().decode(githubPort).trim()}`;
afterAll(() => githubStub.kill());

/** Answer the stand-in GitHub's listing of <repo>/<parent> for the fixture at `root`. */
function githubAnswers(root: string, repo: string, parent: string, entries: Record<string, string>): void {
  const file = join(root, "github", "repos", repo, "contents", `${parent}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(Object.entries(entries).map(([name, sha]) => ({ name, sha }))));
}
const decodeEncodedManifest = Schema.decodeUnknownSync(Schema.toEncoded(Manifest));
const gitIdentity = {
  GIT_AUTHOR_NAME: "Slinky Test",
  GIT_AUTHOR_EMAIL: "slinky@example.com",
  GIT_COMMITTER_NAME: "Slinky Test",
  GIT_COMMITTER_EMAIL: "slinky@example.com",
};
// Every spawned CLI inherits this, so pull's rebase can commit on a runner
// with no global git config, exactly as it does on a developer machine.
Object.assign(process.env, gitIdentity);

function fixture(disabledSkills: ReadonlyArray<string> = []) {
  const root = mkdtempSync(join(tmpdir(), "slinky-cli-actions-"));
  roots.push(root);
  const host = join(root, "host");
  const home = join(root, "home");
  mkdirSync(join(host, ".local"), { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const name of ["foo", "bar"]) {
    mkdirSync(join(host, "skills", name), { recursive: true });
    writeFileSync(join(host, "skills", name, "SKILL.md"), `# ${name}\n`);
  }
  writeFileSync(
    join(host, "skills.manifest.json"),
    `${JSON.stringify({
      version: 1,
      skills: {
        foo: { origin: "local", path: "skills/foo", contentHash: "a".repeat(64) },
        bar: { origin: "local", path: "skills/bar", contentHash: "b".repeat(64) },
      },
      profiles: { focus: ["foo"] },
    })}\n`,
  );
  const statePath = join(host, ".local", "state.json");
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        version: 1,
        disabledSkills,
        activeProfile: null,
        projectLinks: [],
        recentProjects: [],
      },
      null,
      2,
    )}\n`,
  );
  return { root, host, home, statePath };
}

function runCli(host: string, home: string, args: ReadonlyArray<string>, env: Record<string, string | undefined> = {}) {
  const cli = join(import.meta.dir, "cli.ts");
  return Bun.spawnSync([process.execPath, cli, ...args], {
    env: { ...process.env, HOME: home, SLINKY_REPO: host, SLINKY_GITHUB_API: `${githubApi}${join(dirname(host), "github")}`, ...env },
  });
}

function runGit(repo: string, args: ReadonlyArray<string>) {
  return Bun.spawnSync(["git", ...args], {
    cwd: repo,
    env: { ...process.env, ...gitIdentity },
  });
}

function initializeGitFixture(host: string, home: string): void {
  writeFileSync(join(host, ".gitignore"), ".local/\n");
  for (const name of ["foo", "bar"]) {
    const rehash = runCli(host, home, ["rehash", name]);
    if (rehash.exitCode !== 0) throw new Error(rehash.stderr.toString());
  }
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["commit", "-qm", "Initial catalog"],
  ]) {
    const result = runGit(host, args);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
}

function attachRemote(f: ReturnType<typeof fixture>): string {
  const saved = runCli(f.host, f.home, ["save"], gitIdentity);
  if (saved.exitCode !== 0) throw new Error(`${saved.stderr.toString()}\n${saved.stdout.toString()}`);
  const remote = join(f.root, "remote.git");
  for (const args of [
    ["init", "--bare", "-q", remote],
    ["-C", f.host, "branch", "-M", "main"],
    ["-C", f.host, "remote", "add", "origin", remote],
    ["-C", f.host, "push", "-qu", "origin", "main"],
    ["-C", remote, "symbolic-ref", "HEAD", "refs/heads/main"],
  ]) {
    const result = Bun.spawnSync(["git", ...args], { env: { ...process.env, ...gitIdentity } });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  return remote;
}

function removeBarAndPublish(f: ReturnType<typeof fixture>): void {
  const manifest = JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8"));
  delete manifest.skills.bar;
  writeFileSync(join(f.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
  rmSync(join(f.host, "skills", "bar"), { recursive: true });
  const saved = runCli(f.host, f.home, ["save"], gitIdentity);
  if (saved.exitCode !== 0) throw new Error(`${saved.stderr.toString()}\n${saved.stdout.toString()}`);
  const pushed = runGit(f.host, ["push"]);
  if (pushed.exitCode !== 0) throw new Error(pushed.stderr.toString());
}

function addDriftingVendor(f: ReturnType<typeof fixture>, name = "drifting"): void {
  const baseline = join(f.host, "vendor", "acme", name);
  const live = join(f.home, ".agents", "skills", name);
  mkdirSync(baseline, { recursive: true });
  mkdirSync(live, { recursive: true });
  writeFileSync(join(baseline, "SKILL.md"), `# baseline ${name}\n`);
  writeFileSync(join(live, "SKILL.md"), `# live ${name}\n`);
  const manifest = JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8"));
  manifest.skills[name] = {
    origin: "vendor",
    path: `vendor/acme/${name}`,
    contentHash: contentHash(baseline),
    upstream: { kind: "unknown", note: "test" },
    vendoredAt: null,
  };
  writeFileSync(join(f.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
}

/** A vendor skill with committed provenance (upstream tree "a"×40 in kitlangton/skills), ready for `slinky update`. */
function addUpdatableVendor(f: ReturnType<typeof fixture>, name: string): void {
  const baseline = join(f.host, "vendor", "kitlangton", name);
  const live = join(f.home, ".agents", "skills", name);
  mkdirSync(baseline, { recursive: true });
  mkdirSync(live, { recursive: true });
  writeFileSync(join(baseline, "SKILL.md"), `# ${name}\n`);
  writeFileSync(join(live, "SKILL.md"), `# ${name}\n`);
  const manifest = JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8"));
  manifest.skills[name] = {
    origin: "vendor",
    path: `vendor/kitlangton/${name}`,
    contentHash: contentHash(baseline),
    upstream: {
      kind: "github",
      repository: "kitlangton/skills",
      url: "https://github.com/kitlangton/skills.git",
      tracking: { kind: "tree", path: `skills/${name}/SKILL.md`, hash: "a".repeat(40) },
    },
    vendoredAt: null,
  };
  writeFileSync(join(f.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
  const lockPath = join(f.host, ".skill-lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : { version: 3, skills: {} };
  lock.skills[name] = {
    source: "kitlangton/skills",
    sourceType: "github",
    sourceUrl: "https://github.com/kitlangton/skills.git",
    skillPath: `skills/${name}/SKILL.md`,
    skillFolderHash: "a".repeat(40),
  };
  writeFileSync(lockPath, `${JSON.stringify(lock)}\n`);
}

/** An `npx` on PATH that runs `script` in place of skills.sh. */
function fakeNpx(root: string, script: string): string {
  const bin = join(root, "update-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npx"), `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/npx-args"\n${script}\n`);
  chmodSync(join(bin, "npx"), 0o755);
  return bin;
}

function recordingPager(root: string, name: "hunk" | "delta"): string {
  const bin = join(root, `bin-${name}`);
  mkdirSync(bin, { recursive: true });
  const executable = join(bin, name);
  writeFileSync(
    executable,
    `#!/bin/sh
printf '%s\n' "$@" > "$HOME/${name}-args"
printf 'x' >> "$HOME/${name}-invocations"
cat > "$HOME/${name}-input"
`,
  );
  chmodSync(executable, 0o755);
  return bin;
}

function stateAt(path: string): {
  selection: { kind: "custom"; disabledSkills: string[] } | { kind: "profile"; name: string; enabled?: string[]; disabled?: string[] };
  projectLinks: Array<{ skill: string; project: string }>;
} {
  return JSON.parse(readFileSync(path, "utf8"));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("invocation", () => {
  const command = (f: ReturnType<typeof fixture>, args: string[]) => {
    const result = runCli(f.host, f.home, args);
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    return result.stdout.toString();
  };
  const vendor = (f: ReturnType<typeof fixture>) => {
    addDriftingVendor(f);
    const baseline = join(f.host, "vendor/acme/drifting");
    const text = "---\nname: drifting\ndisable-model-invocation: true\n---\nBaseline body\n";
    writeFileSync(join(baseline, "SKILL.md"), text);
    writeFileSync(join(f.home, ".agents/skills/drifting/SKILL.md"), text);
    const path = join(f.host, "skills.manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.skills.drifting.contentHash = contentHash(baseline);
    writeFileSync(path, JSON.stringify(manifest));
    return { baseline, text, live: join(f.home, ".agents/skills/drifting") };
  };

  test("dry-run is read-only; manual local skills use a generated copy and inherit restores the source link", () => {
    const f = fixture();
    const source = join(f.host, "skills/foo");
    const before = contentHash(source);
    const stateBefore = readFileSync(f.statePath);
    expect(command(f, ["autoinvoke", "foo", "off", "--dry-run"])).toContain("configure-invocation foo");
    expect(readFileSync(f.statePath)).toEqual(stateBefore);
    expect(existsSync(join(f.home, ".agents"))).toBe(false);
    command(f, ["autoinvoke", "foo", "off"]);
    const live = join(f.home, ".agents/skills/foo");
    expect(realpathSync(live)).toBe(realpathSync(installationPaths(live).generated));
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
    expect(contentHash(source)).toBe(before);
    expect(command(f, ["status"])).toMatch(/foo[^\n]*manual \(host\)/);
    command(f, ["autoinvoke", "foo", "on"]);
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: true");
    command(f, ["autoinvoke", "foo", "inherit"]);
    expect(realpathSync(live)).toBe(realpathSync(source));
    expect(command(f, ["status"])).toMatch(/foo[^\n]*auto \(default\)/);
    expect(existsSync(installationPaths(live).receipt)).toBe(false);
  });

  test("source edits refresh a generated local installation and repeated reconciliation is quiet", () => {
    const f = fixture();
    command(f, ["autoinvoke", "foo", "off"]);
    writeFileSync(join(f.host, "skills/foo/reference.md"), "New reference\n");
    writeFileSync(join(f.host, "skills/foo/SKILL.md"), "# Updated source\n");
    expect(command(f, ["status"])).toMatch(/foo[^\n]*drift/);
    command(f, ["enable", "foo"]);
    const live = join(f.home, ".agents/skills/foo");
    expect(readFileSync(join(live, "reference.md"), "utf8")).toBe("New reference\n");
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("# Updated source");
    expect(command(f, ["enable", "foo", "--dry-run"])).not.toContain("configure-invocation");
  });

  test("a missing generated directory is rebuilt through its owned broken symlink", () => {
    const f = fixture();
    command(f, ["autoinvoke", "foo", "off"]);
    const live = join(f.home, ".agents/skills/foo");
    rmSync(installationPaths(live).generated, { recursive: true });
    command(f, ["enable", "foo"]);
    expect(realpathSync(live)).toBe(realpathSync(installationPaths(live).generated));
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
  });

  test("host preferences survive disable/re-enable and profile selection", () => {
    const f = fixture();
    command(f, ["autoinvoke", "foo", "off"]);
    command(f, ["disable", "foo"]);
    const live = join(f.home, ".agents/skills/foo");
    expect(existsSync(live)).toBe(false);
    command(f, ["autoinvoke", "foo", "on"]);
    expect(existsSync(live)).toBe(false);
    command(f, ["profile", "apply", "focus"]);
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: true");
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).opencode.autoinvoke.foo).toBe(true);
  });

  test("a profile's choice reaches the machines following it in OpenCode and Claude Code; this machine's own still wins", () => {
    const f = fixture();
    const shared = () => JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")).autoinvoke;
    const live = join(f.home, ".agents/skills/foo");
    command(f, ["profile", "apply", "focus"]);

    expect(command(f, ["autoinvoke", "foo", "off", "--profile", "focus", "--dry-run"])).toContain("configure-invocation foo");
    expect(shared()).toBeUndefined();
    command(f, ["autoinvoke", "foo", "off", "--profile", "focus"]);
    expect(shared()).toEqual({ focus: { foo: false } });
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
    expect(readFileSync(join(live, "SKILL.md"), "utf8")).toContain("disable-model-invocation: true");
    expect(command(f, ["status"])).toMatch(/foo[^\n]*manual \(profile\)/);
    expect(command(f, ["profile", "list"])).toContain("autoinvoke: foo off");

    command(f, ["autoinvoke", "foo", "on"]);
    expect(command(f, ["status"])).toMatch(/foo[^\n]*auto \(host\)/);
    expect(command(f, ["autoinvoke", "foo", "off", "--profile", "focus"])).toContain("this machine's own setting still wins");

    command(f, ["profile", "promote"]);
    expect(shared()).toEqual({ focus: { foo: true } });
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).opencode).toBeUndefined();
    expect(command(f, ["status"])).toMatch(/foo[^\n]*auto \(profile\)/);

    command(f, ["autoinvoke", "foo", "inherit", "--profile", "focus"]);
    expect(shared()).toBeUndefined();
    expect(realpathSync(live)).toBe(realpathSync(join(f.host, "skills/foo")));
    const missing = runCli(f.host, f.home, ["autoinvoke", "foo", "off", "--profile", "missing"]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString() + missing.stdout.toString()).toContain("unknown profile: missing");
  });

  test("vendor additions are clean in status/diff and never accepted into source", () => {
    const f = fixture();
    const v = vendor(f);
    command(f, ["enable", "drifting"]);
    expect(readFileSync(join(v.live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
    expect(command(f, ["diff", "drifting", "--patch"])).toContain("in sync");
    expect(command(f, ["vendor", "drifting"])).toContain("already in sync");
    const edited = readFileSync(join(v.live, "SKILL.md"), "utf8").replace("Baseline body", "Edited body");
    writeFileSync(join(v.live, "SKILL.md"), edited);
    expect(command(f, ["diff", "drifting", "--patch"])).toContain("Edited body");
    expect(command(f, ["diff", "drifting", "--patch"])).not.toContain("slinky:autoinvoke");
    command(f, ["vendor", "drifting"]);
    expect(readFileSync(join(v.baseline, "SKILL.md"), "utf8")).toBe(v.text.replace("Baseline body", "Edited body"));
    command(f, ["restore", "drifting"]);
    expect(readFileSync(join(v.live, "SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
    expect(command(f, ["diff", "drifting"])).toContain("in sync");
    command(f, ["disable", "drifting"]);
    expect(existsSync(v.live)).toBe(false);
  });

  test("generated edits and unowned global symlinks are preserved", () => {
    const f = fixture();
    command(f, ["autoinvoke", "foo", "off"]);
    const file = join(f.home, ".agents/skills/foo/SKILL.md");
    writeFileSync(file, readFileSync(file, "utf8") + "User edit\n");
    expect(command(f, ["status"])).toMatch(/foo[^\n]*drift/);
    const output = command(f, ["autoinvoke", "foo", "on"]);
    expect(output).toContain("generated local copy was edited");
    expect(readFileSync(file, "utf8")).toContain("User edit");
    rmSync(join(f.home, ".agents/skills/foo"));
    symlinkSync(join(f.host, "skills/bar"), join(f.home, ".agents/skills/foo"));
    const before = readFileSync(join(f.host, "skills/bar/SKILL.md"));
    expect(command(f, ["autoinvoke", "foo", "off"])).toContain("symlink points outside the catalog");
    expect(readFileSync(join(f.host, "skills/bar/SKILL.md"))).toEqual(before);
  });

  test("unknown names and malformed metadata fail before changing desired state", () => {
    const f = fixture();
    const before = readFileSync(f.statePath);
    expect(runCli(f.host, f.home, ["autoinvoke", "missing", "off"]).exitCode).toBe(1);
    writeFileSync(join(f.host, "skills/foo/SKILL.md"), "---\nmetadata: [broken\n---\n");
    expect(runCli(f.host, f.home, ["autoinvoke", "foo", "off"]).exitCode).toBe(1);
    expect(readFileSync(f.statePath)).toEqual(before);
  });
});

describe("CLI options", () => {
  test("reports the installed version as a command and a flag", () => {
    const f = fixture();

    const command = runCli(f.host, f.home, ["version"]);
    const flag = runCli(f.host, f.home, ["--version"]);

    expect(command.exitCode).toBe(0);
    expect(command.stdout.toString().trim()).toBe(`slinky ${packageJson.version}`);
    expect(flag.exitCode).toBe(0);
    expect(flag.stdout.toString()).toContain(packageJson.version);
  });

  test("rejects a misspelled dry-run option instead of syncing", () => {
    const host = mkdtempSync(join(tmpdir(), "slinky-cli-"));
    roots.push(host);
    writeFileSync(join(host, "skills.manifest.json"), `${JSON.stringify({ version: 1, skills: {}, profiles: {} })}\n`);

    const cli = join(import.meta.dir, "cli.ts");
    const result = Bun.spawnSync([process.execPath, cli, "sync", "--dryrun"], {
      env: { ...process.env, SLINKY_REPO: host },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Unrecognized flag: --dryrun");
  });

  test("rehashes an edited local skill", () => {
    const host = mkdtempSync(join(tmpdir(), "slinky-cli-"));
    roots.push(host);
    mkdirSync(join(host, "skills", "foo"), { recursive: true });
    writeFileSync(join(host, "skills", "foo", "SKILL.md"), "# Foo\n");
    writeFileSync(
      join(host, "skills.manifest.json"),
      `${JSON.stringify({
        version: 1,
        skills: {
          foo: {
            origin: "local",
            path: "skills/foo",
            contentHash: "0".repeat(64),
          },
        },
        profiles: {},
      })}\n`,
    );

    const cli = join(import.meta.dir, "cli.ts");
    const result = Bun.spawnSync([process.execPath, cli, "rehash", "foo"], {
      env: { ...process.env, SLINKY_REPO: host },
    });
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(host, "skills.manifest.json"), "utf8")));
    const foo = manifest.skills.foo;
    if (!foo) throw new Error("expected foo in manifest");

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("foo: refreshed manifest hash");
    expect(foo.contentHash).not.toBe("0".repeat(64));
    expect(foo.contentHash).toHaveLength(64);
  });

  test("rehashes every stale local skill when none are named", () => {
    const f = fixture();
    addDriftingVendor(f);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");

    const result = runCli(f.host, f.home, ["rehash"]);
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("foo: refreshed manifest hash");
    expect(result.stdout.toString()).toContain("bar: refreshed manifest hash");
    expect(manifest.skills.foo?.contentHash).toBe(contentHash(join(f.host, "skills", "foo")));
    expect(manifest.skills.bar?.contentHash).toBe(contentHash(join(f.host, "skills", "bar")));
  });

  test("leaves a drifting vendor baseline for the vendor command", () => {
    const f = fixture();
    addDriftingVendor(f);
    const before = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));
    writeFileSync(join(f.host, "vendor", "acme", "drifting", "SKILL.md"), "# hand edited\n");

    const sweep = runCli(f.host, f.home, ["rehash"]);
    const named = runCli(f.host, f.home, ["rehash", "drifting"]);
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    expect(sweep.exitCode).toBe(0);
    expect(sweep.stdout.toString()).not.toContain("drifting");
    expect(named.exitCode).toBe(1);
    expect(named.stderr.toString()).toContain("drifting is a vendor skill");
    expect(manifest.skills.drifting?.contentHash).toBe(before.skills.drifting?.contentHash);
  });

  test("reports when no local skill has drifted", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["rehash"]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["rehash"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("all local skills already current");
  });
});

describe("config", () => {
  const configAt = (home: string) => JSON.parse(readFileSync(join(home, ".config", "slinky", "config.json"), "utf8"));

  test("records a diff pager and keeps it across a re-init", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);

    const set = runCli(f.host, f.home, ["config", "diff-pager", "delta"]);

    expect(set.exitCode).toBe(0);
    expect(set.stdout.toString()).toContain("diff pager set to delta");
    expect(configAt(f.home).diffPager).toBe("delta");
    // Re-running init must not drop the pager: it rewrites the whole file.
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(configAt(f.home).diffPager).toBe("delta");
    expect(runCli(f.host, f.home, ["config"]).stdout.toString()).toContain("delta");
  });

  test("clears the diff pager with none", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "diff-pager", "hunk"]).exitCode).toBe(0);

    const cleared = runCli(f.host, f.home, ["config", "diff-pager", "none"]);

    expect(cleared.exitCode).toBe(0);
    expect(configAt(f.home)).not.toHaveProperty("diffPager");
    expect(runCli(f.host, f.home, ["config", "diff-pager"]).stdout.toString()).toContain("none");
  });

  test("rejects a pager it cannot drive", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["config", "diff-pager", "bat"]);

    expect(result.exitCode).toBe(1);
    expect(configAt(f.home)).not.toHaveProperty("diffPager");
  });

  test("records an editor and reports it alongside the pager", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);

    const set = runCli(f.host, f.home, ["config", "editor", "code -w"]);

    expect(set.exitCode).toBe(0);
    expect(configAt(f.home).editor).toBe("code -w");
    expect(runCli(f.host, f.home, ["config"]).stdout.toString()).toContain("code -w");
    // A recorded editor beats both environment variables.
    expect(runCli(f.host, f.home, ["config", "editor"], { VISUAL: "vim", EDITOR: "nano" }).stdout.toString().trim()).toBe("code -w");
  });

  test("falls back through $VISUAL, $EDITOR, then nvim", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    const read = (env: Record<string, string | undefined>) => runCli(f.host, f.home, ["config", "editor"], env).stdout.toString().trim();

    expect(read({ VISUAL: "vim", EDITOR: "nano" })).toBe("vim");
    expect(read({ VISUAL: undefined, EDITOR: "nano" })).toBe("nano");
    expect(read({ VISUAL: undefined, EDITOR: undefined })).toBe("nvim");
  });

  test("clears the editor back to the environment fallback", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "editor", "code -w"]).exitCode).toBe(0);

    const cleared = runCli(f.host, f.home, ["config", "editor", "none"]);

    expect(cleared.exitCode).toBe(0);
    expect(configAt(f.home)).not.toHaveProperty("editor");
    expect(runCli(f.host, f.home, ["config", "editor"], { VISUAL: "vim", EDITOR: undefined }).stdout.toString().trim()).toBe("vim");
  });

  test("keeps the pager and editor independent when setting either", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "diff-pager", "delta"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "editor", "code -w"]).exitCode).toBe(0);

    expect(configAt(f.home).diffPager).toBe("delta");
    expect(configAt(f.home).editor).toBe("code -w");
    expect(runCli(f.host, f.home, ["config", "diff-pager", "none"]).exitCode).toBe(0);
    expect(configAt(f.home).editor).toBe("code -w");
  });

  test("diff uses the configured pager without a flag, and --no-pager opts out", () => {
    const f = fixture();
    addDriftingVendor(f);
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "diff-pager", "delta"]).exitCode).toBe(0);
    const bin = recordingPager(f.root, "delta");
    const path = { PATH: `${bin}:${process.env.PATH ?? ""}` };

    const paged = runCli(f.host, f.home, ["diff", "drifting"], path);

    if (paged.exitCode !== 0) throw new Error(`${paged.stderr.toString()}\n${paged.stdout.toString()}`);
    expect(readFileSync(join(f.home, "delta-input"), "utf8")).toContain("+# live");
    rmSync(join(f.home, "delta-invocations"));

    const inline = runCli(f.host, f.home, ["diff", "drifting", "--no-pager"], path);

    expect(inline.exitCode).toBe(0);
    expect(existsSync(join(f.home, "delta-invocations"))).toBe(false);
    expect(inline.stdout.toString()).toContain("differs from repo baseline");
  });

  test("diff does not traverse an unowned vendor symlink", () => {
    const f = fixture();
    addDriftingVendor(f);
    const live = join(f.home, ".agents", "skills", "drifting");
    const external = join(f.root, "external-vendor");
    mkdirSync(external);
    writeFileSync(join(external, "SKILL.md"), "# external\n");
    rmSync(live, { recursive: true });
    symlinkSync(external, live);

    const result = runCli(f.host, f.home, ["diff", "drifting", "--no-pager"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("live path is not owned by this catalog");
  });

  test("refuses a pager flag combined with --no-pager", () => {
    const f = fixture();
    addDriftingVendor(f);

    const result = runCli(f.host, f.home, ["diff", "drifting", "--delta", "--no-pager"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("--no-pager cannot be combined");
  });
});

describe("save", () => {
  test("verifies and commits catalog paths without including unrelated staged files", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);
    writeFileSync(join(f.host, "notes.txt"), "keep staged\n");
    writeFileSync(join(f.host, "skills", "notes.txt"), "not a skill\n");
    expect(runGit(f.host, ["add", "notes.txt"]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["save", "--message", "Update foo"], gitIdentity);

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(result.stdout.toString()).toContain("saved catalog as");
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Update foo");
    const committed = runGit(f.host, ["show", "--pretty=", "--name-only", "HEAD"]).stdout.toString().trim().split("\n");
    expect(committed).toContain("skills.manifest.json");
    expect(committed).toContain(".skill-lock.json");
    expect(committed).toContain("skills/foo/SKILL.md");
    expect(committed).not.toContain("notes.txt");
    expect(runGit(f.host, ["diff", "--cached", "--name-only"]).stdout.toString().trim()).toBe("notes.txt");
    expect(runGit(f.host, ["status", "--short", "--", "skills/notes.txt"]).stdout.toString().trim()).toBe("?? skills/notes.txt");
  });

  test("refreshes stale local hashes itself and reports what it refreshed", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");

    const result = runCli(f.host, f.home, ["save", "--message", "Update foo"], gitIdentity);
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(result.stdout.toString()).toContain("foo: refreshed manifest hash");
    expect(result.stdout.toString()).toContain("saved catalog as");
    expect(manifest.skills.foo?.contentHash).toBe(contentHash(join(f.host, "skills", "foo")));
    const committed = runGit(f.host, ["show", "--pretty=", "--name-only", "HEAD"]).stdout.toString().trim().split("\n");
    expect(committed).toContain("skills.manifest.json");
    expect(committed).toContain("skills/foo/SKILL.md");
    expect(runGit(f.host, ["status", "--porcelain"]).stdout.toString().trim()).toBe("");
  });

  test("still refuses to commit a hand-edited vendor baseline", () => {
    const f = fixture();
    addDriftingVendor(f);
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    writeFileSync(join(f.host, "vendor", "acme", "drifting", "SKILL.md"), "# hand edited\n");

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain("drifting: repo copy hash mismatch");
    expect(result.stderr.toString()).toContain("catalog verification problem");
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Initial catalog");
  });

  test("uses the default message and succeeds without changes", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);

    const saved = runCli(f.host, f.home, ["save"], { ...gitIdentity, GIT_DIR: join(f.root, "not-the-host.git") });
    if (saved.exitCode !== 0) throw new Error(`${saved.stderr.toString()}\n${saved.stdout.toString()}`);
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Update skills catalog");

    const unchanged = runCli(f.host, f.home, ["save"], gitIdentity);
    expect(unchanged.exitCode).toBe(0);
    expect(unchanged.stdout.toString()).toContain("catalog already saved; nothing to commit");
  });

  test("commits verified catalog content without imposing a whitespace policy", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("saved catalog as");
  });

  test("stages catalog paths removed from the current manifest", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const manifest = JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8"));
    delete manifest.skills.foo;
    manifest.profiles = {};
    writeFileSync(join(f.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
    rmSync(join(f.host, "skills", "foo"), { recursive: true });

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(runGit(f.host, ["show", "--pretty=", "--name-status", "HEAD"]).stdout.toString()).toContain("D\tskills/foo/SKILL.md");
  });

  test("refuses to commit an unindexed catalog directory", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    mkdirSync(join(f.host, "vendor", "acme", "unknown"), { recursive: true });
    writeFileSync(join(f.host, "vendor", "acme", "unknown", "SKILL.md"), "# unknown\n");

    const result = runCli(f.host, f.home, ["save"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("unindexed catalog skill: vendor/acme/unknown");
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Initial catalog");
  });

  test("refuses a host nested inside another Git repository", () => {
    const f = fixture();
    writeFileSync(join(f.root, ".gitignore"), "host/.local/\n");
    for (const name of ["foo", "bar"]) expect(runCli(f.host, f.home, ["rehash", name]).exitCode).toBe(0);
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["commit", "-qm", "Outer repository"],
    ]) {
      const result = runGit(f.root, args);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    }
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("skills host must be a Git repository root");
    expect(runGit(f.root, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Outer repository");
  });

  test("restores the Git index when the commit fails", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);
    writeFileSync(join(f.host, "notes.txt"), "keep staged\n");
    expect(runGit(f.host, ["add", "notes.txt"]).exitCode).toBe(0);
    const hook = join(f.host, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    expect(result.exitCode).toBe(1);
    expect(runGit(f.host, ["diff", "--cached", "--name-only"]).stdout.toString().trim()).toBe("notes.txt");
    expect(runGit(f.host, ["diff", "--name-only"]).stdout.toString().trim().split("\n")).toEqual(["skills.manifest.json", "skills/foo/SKILL.md"]);
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Initial catalog");
  });

  test("refuses symlinks that are excluded from content verification", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    writeFileSync(join(f.host, "outside.txt"), "not hashed\n");
    symlinkSync(join(f.host, "outside.txt"), join(f.host, "skills", "foo", "outside.txt"));

    const result = runCli(f.host, f.home, ["save"], gitIdentity);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("catalog verification problem");
    expect(result.stdout.toString()).toContain("repo copy contains symlink(s): outside.txt");
    expect(runGit(f.host, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Initial catalog");
  });
});

describe("remote catalog sync", () => {
  test("push publishes the saved branch and refuses a dirty worktree", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const remote = attachRemote(f);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    expect(runCli(f.host, f.home, ["rehash", "foo"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["save"], gitIdentity).exitCode).toBe(0);
    expect(runGit(f.host, ["config", "remote.pushDefault", "not-the-upstream"]).exitCode).toBe(0);

    const pushed = runCli(f.host, f.home, ["push"]);

    if (pushed.exitCode !== 0) throw new Error(`${pushed.stderr.toString()}\n${pushed.stdout.toString()}`);
    expect(runGit(remote, ["rev-parse", "refs/heads/main"]).stdout.toString()).toEqual(runGit(f.host, ["rev-parse", "HEAD"]).stdout.toString());
    writeFileSync(join(f.host, "notes.txt"), "not saved\n");
    const dirty = runCli(f.host, f.home, ["push"]);
    expect(dirty.exitCode).toBe(1);
    expect(dirty.stderr.toString()).toContain("worktree must be clean");
  });

  test("pull fast-forwards, removes retired globals, and preserves local state", () => {
    const publisher = fixture();
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, "subscriber");
    const subscriberHome = join(publisher.root, "subscriber-home");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(join(subscriber, ".local"), { recursive: true });
    mkdirSync(subscriberHome, { recursive: true });
    writeFileSync(
      join(subscriber, ".local", "state.json"),
      `${JSON.stringify({ version: 1, disabledSkills: ["foo"], activeProfile: null, projectLinks: [], recentProjects: [] })}\n`,
    );
    expect(runCli(subscriber, subscriberHome, ["sync"]).exitCode).toBe(0);
    expect(lstatSync(join(subscriberHome, ".agents", "skills", "bar")).isSymbolicLink()).toBe(true);

    const manifest = JSON.parse(readFileSync(join(publisher.host, "skills.manifest.json"), "utf8"));
    delete manifest.skills.bar;
    mkdirSync(join(publisher.host, "skills", "baz"), { recursive: true });
    writeFileSync(join(publisher.host, "skills", "baz", "SKILL.md"), "# baz\n");
    manifest.skills.baz = { origin: "local", path: "skills/baz", contentHash: "0".repeat(64) };
    writeFileSync(join(publisher.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
    rmSync(join(publisher.host, "skills", "bar"), { recursive: true });
    expect(runCli(publisher.host, publisher.home, ["rehash", "baz"]).exitCode).toBe(0);
    expect(runCli(publisher.host, publisher.home, ["save"], gitIdentity).exitCode).toBe(0);
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);

    const preview = runCli(subscriber, subscriberHome, ["sync", "--dry-run"]);
    if (preview.exitCode !== 0) throw new Error(`${preview.stderr.toString()}\n${preview.stdout.toString()}`);
    expect(preview.stdout.toString()).toContain("would ensure-agents-symlink baz");

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    if (pulled.exitCode !== 0) throw new Error(`${pulled.stderr.toString()}\n${pulled.stdout.toString()}`);
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toEqual(runGit(publisher.host, ["rev-parse", "HEAD"]).stdout.toString());
    expect(() => lstatSync(join(subscriberHome, ".agents", "skills", "bar"))).toThrow();
    expect(lstatSync(join(subscriberHome, ".agents", "skills", "baz")).isSymbolicLink()).toBe(true);
    expect(stateAt(join(subscriber, ".local", "state.json")).selection).toEqual({ kind: "custom", disabledSkills: ["foo"] });
  }, 30_000);

  test("sync --dry-run previews the remote workflow without changing the catalog", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    attachRemote(f);

    const result = runCli(f.host, f.home, ["sync", "--dry-run"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("already up to date");
    expect(runGit(f.host, ["status", "--porcelain"]).stdout.toString()).toBe("");
  });

  test("sync --dry-run projects a missing host lock without writing it", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const lock = join(f.host, ".skill-lock.json");
    expect(existsSync(lock)).toBe(false);

    const result = runCli(f.host, f.home, ["sync", "--dry-run"]);

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(result.stdout.toString()).toContain("would verify and save catalog-managed changes");
    expect(existsSync(lock)).toBe(false);
  });

  test("sync previews and then restores all live vendor drift", () => {
    const f = fixture();
    addDriftingVendor(f);
    initializeGitFixture(f.host, f.home);
    attachRemote(f);
    const live = join(f.home, ".agents", "skills", "drifting", "SKILL.md");

    const preview = runCli(f.host, f.home, ["sync", "--dry-run"]);

    if (preview.exitCode !== 0) throw new Error(`${preview.stderr.toString()}\n${preview.stdout.toString()}`);
    expect(preview.stdout.toString()).toContain("would restore drifting live copy from repo baseline");
    expect(readFileSync(live, "utf8")).toBe("# live drifting\n");

    const synced = runCli(f.host, f.home, ["sync"]);

    if (synced.exitCode !== 0) throw new Error(`${synced.stderr.toString()}\n${synced.stdout.toString()}`);
    expect(synced.stdout.toString()).toContain("drifting: live copy restored from repo baseline");
    expect(readFileSync(live, "utf8")).toBe("# baseline drifting\n");
  }, 30_000);

  test("sync keeps working once an unknown-origin vendor matches its baseline", () => {
    const f = fixture();
    addDriftingVendor(f);
    initializeGitFixture(f.host, f.home);
    attachRemote(f);
    expect(runCli(f.host, f.home, ["sync"]).exitCode).toBe(0);

    const again = runCli(f.host, f.home, ["sync"]);

    if (again.exitCode !== 0) throw new Error(`${again.stderr.toString()}\n${again.stdout.toString()}`);
    expect(again.stdout.toString()).toContain("all live vendor skills already match the catalog");
  }, 30_000);

  test("sync mirrors skills into antigravity's ~/.gemini/config/skills only when ~/.gemini exists", () => {
    const f = fixture();
    const geminiFoo = join(f.home, ".gemini", "config", "skills", "foo");
    const synced = runCli(f.host, f.home, ["sync"]);
    if (synced.exitCode !== 0) throw new Error(`${synced.stderr.toString()}\n${synced.stdout.toString()}`);
    expect(existsSync(join(f.home, ".gemini"))).toBe(false);

    mkdirSync(join(f.home, ".gemini"));
    const mirrored = runCli(f.host, f.home, ["sync"]);

    if (mirrored.exitCode !== 0) throw new Error(`${mirrored.stderr.toString()}\n${mirrored.stdout.toString()}`);
    expect(mirrored.stdout.toString()).toContain("linked ~/.gemini/config/skills/foo");
    expect(readlinkSync(geminiFoo)).toBe(join("..", "..", "..", ".agents", "skills", "foo"));
    expect(realpathSync(geminiFoo)).toBe(realpathSync(join(f.host, "skills", "foo")));
    expect(lstatSync(join(f.home, ".claude", "skills", "foo")).isSymbolicLink()).toBe(true);
    expect(runCli(f.host, f.home, ["disable", "foo", "--dry-run"]).stdout.toString()).toContain("would remove-gemini foo");

    expect(runCli(f.host, f.home, ["disable", "foo"]).exitCode).toBe(0);
    expect(() => lstatSync(geminiFoo)).toThrow();
    expect(lstatSync(join(f.home, ".gemini", "config", "skills", "bar")).isSymbolicLink()).toBe(true);
  });

  test("sync removes a disabled vendor after restoring its drift", () => {
    const f = fixture();
    addDriftingVendor(f);
    const state = JSON.parse(readFileSync(f.statePath, "utf8"));
    state.disabledSkills.push("drifting");
    writeFileSync(f.statePath, `${JSON.stringify(state)}\n`);
    const live = join(f.home, ".agents", "skills", "drifting");

    const synced = runCli(f.host, f.home, ["sync"]);

    if (synced.exitCode !== 0) throw new Error(`${synced.stderr.toString()}\n${synced.stdout.toString()}`);
    expect(existsSync(live)).toBe(false);
  });

  test("sync retires a locally removed catalog skill while saving", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    expect(runCli(f.host, f.home, ["sync"], gitIdentity).exitCode).toBe(0);
    const live = join(f.home, ".agents", "skills", "bar");
    expect(lstatSync(live).isSymbolicLink()).toBe(true);
    const manifestPath = join(f.host, "skills.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.skills.bar;
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
    rmSync(join(f.host, "skills", "bar"), { recursive: true });

    const preview = runCli(f.host, f.home, ["sync", "--dry-run"]);
    if (preview.exitCode !== 0) throw new Error(`${preview.stderr.toString()}\n${preview.stdout.toString()}`);
    expect(preview.stdout.toString()).toContain("would remove-agents retired skill bar");
    expect(lstatSync(live).isSymbolicLink()).toBe(true);

    const synced = runCli(f.host, f.home, ["sync"], gitIdentity);
    if (synced.exitCode !== 0) throw new Error(`${synced.stderr.toString()}\n${synced.stdout.toString()}`);
    expect(existsSync(live)).toBe(false);
    expect(JSON.parse(readFileSync(f.statePath, "utf8")).selection.disabledSkills).not.toContain("bar");
  });

  function divergedSubscriber(label: string) {
    const publisher = fixture();
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, `${label}-subscriber`);
    const subscriberHome = join(publisher.root, `${label}-home`);
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(join(subscriber, ".local"), { recursive: true });
    mkdirSync(subscriberHome, { recursive: true });
    return { publisher, subscriber, subscriberHome };
  }

  function commitFile(repo: string, name: string, body: string, message: string): void {
    writeFileSync(join(repo, name), body);
    expect(runGit(repo, ["add", name]).exitCode).toBe(0);
    expect(runGit(repo, ["commit", "-qm", message]).exitCode).toBe(0);
  }

  test("pull replays diverged local commits onto the upstream tip", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("diverged");
    commitFile(publisher.host, "publisher-note.txt", "publisher\n", "Publisher commit");
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);
    const publisherHead = runGit(publisher.host, ["rev-parse", "HEAD"]).stdout.toString().trim();
    commitFile(subscriber, "subscriber-note.txt", "subscriber\n", "Subscriber commit");

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    if (pulled.exitCode !== 0) throw new Error(`${pulled.stderr.toString()}\n${pulled.stdout.toString()}`);
    expect(pulled.stdout.toString()).toContain("replaying 1 local commit(s)");
    // The local commit survives, on top of the upstream tip, with no merge commit.
    expect(runGit(subscriber, ["log", "-1", "--pretty=%s"]).stdout.toString().trim()).toBe("Subscriber commit");
    expect(runGit(subscriber, ["merge-base", "--is-ancestor", publisherHead, "HEAD"]).exitCode).toBe(0);
    expect(
      runGit(subscriber, ["rev-list", "--count", "--merges", `${publisherHead}..HEAD`])
        .stdout.toString()
        .trim(),
    ).toBe("0");
    expect(existsSync(join(subscriber, "publisher-note.txt"))).toBe(true);
    expect(existsSync(join(subscriber, "subscriber-note.txt"))).toBe(true);
    expect(runGit(subscriber, ["status", "--porcelain"]).stdout.toString().trim()).toBe("");
  }, 30_000);

  test("diverged pull preserves disabled intent when upstream retires the active profile", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("diverged-profile");
    const manifestPath = join(publisher.host, "skills.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.profiles = {};
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
    expect(runCli(publisher.host, publisher.home, ["save"], gitIdentity).exitCode).toBe(0);
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);
    writeFileSync(
      join(subscriber, ".local", "state.json"),
      `${JSON.stringify({ version: 2, selection: { kind: "profile", name: "focus" }, projectLinks: [], recentProjects: [] })}\n`,
    );
    commitFile(subscriber, "subscriber-note.txt", "subscriber\n", "Subscriber commit");

    const preview = runCli(subscriber, subscriberHome, ["pull", "--dry-run"]);
    if (preview.exitCode !== 0) throw new Error(`${preview.stderr.toString()}\n${preview.stdout.toString()}`);
    expect(preview.stdout.toString()).not.toContain("would ensure-agents-symlink bar");

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    if (pulled.exitCode !== 0) throw new Error(`${pulled.stderr.toString()}\n${pulled.stdout.toString()}`);
    expect(JSON.parse(readFileSync(join(subscriber, ".local", "state.json"), "utf8")).selection).toEqual({ kind: "custom", disabledSkills: ["bar"] });
  }, 30_000);

  test("pull refuses to replay commits that do not merge cleanly", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("conflicted");
    writeFileSync(join(publisher.host, "skills", "foo", "SKILL.md"), "# foo from publisher\n");
    expect(runCli(publisher.host, publisher.home, ["save"], gitIdentity).exitCode).toBe(0);
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);
    writeFileSync(join(subscriber, "skills", "foo", "SKILL.md"), "# foo from subscriber\n");
    expect(runCli(subscriber, subscriberHome, ["save"], gitIdentity).exitCode).toBe(0);
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    expect(pulled.exitCode).toBe(1);
    expect(pulled.stderr.toString()).toContain("do not merge cleanly");
    expect(pulled.stderr.toString()).toContain("skills/foo/SKILL.md");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
    expect(runGit(subscriber, ["status", "--porcelain"]).stdout.toString().trim()).toBe("");
  }, 30_000);

  test("pull refuses to replay commits when the merge retires a skill", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("retiring");
    removeBarAndPublish(publisher);
    commitFile(subscriber, "subscriber-note.txt", "subscriber\n", "Subscriber commit");
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    expect(pulled.exitCode).toBe(1);
    expect(pulled.stderr.toString()).toContain("retires bar");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
  }, 30_000);

  test("pull verifies a diverged merge before rewriting the branch", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("invalid-merge");
    writeFileSync(join(publisher.host, "skills", "foo", "SKILL.md"), "# unverified publisher edit\n");
    expect(runGit(publisher.host, ["add", "skills/foo/SKILL.md"]).exitCode).toBe(0);
    expect(runGit(publisher.host, ["commit", "-qm", "Invalid publisher catalog"]).exitCode).toBe(0);
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);
    commitFile(subscriber, "subscriber-note.txt", "subscriber\n", "Subscriber commit");
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    expect(pulled.exitCode).toBe(1);
    expect(pulled.stdout.toString()).toContain("hash mismatch");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
    expect(runGit(subscriber, ["status", "--porcelain"]).stdout.toString().trim()).toBe("");
  }, 30_000);

  test("pull --dry-run reports a replay without touching the branch", () => {
    const { publisher, subscriber, subscriberHome } = divergedSubscriber("dry-diverged");
    commitFile(publisher.host, "publisher-note.txt", "publisher\n", "Publisher commit");
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);
    commitFile(subscriber, "subscriber-note.txt", "subscriber\n", "Subscriber commit");
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull", "--dry-run"]);

    expect(pulled.exitCode).toBe(0);
    expect(pulled.stdout.toString()).toContain("would replay 1 local commit(s)");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
  }, 30_000);

  test("pull refuses a retired skill with a machine-local project link", () => {
    const publisher = fixture();
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, "linked-subscriber");
    const subscriberHome = join(publisher.root, "linked-home");
    const project = join(publisher.root, "linked-project");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(join(subscriber, ".local"), { recursive: true });
    mkdirSync(subscriberHome, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(subscriber, ".local", "state.json"),
      `${JSON.stringify({
        version: 1,
        disabledSkills: [],
        activeProfile: null,
        projectLinks: [{ mode: "symlink", project, skill: "bar", targets: [".agents/skills/bar"], excludedTargets: [], linkedAt: "2026-08-18T00:00:00.000Z" }],
        recentProjects: [],
      })}\n`,
    );
    removeBarAndPublish(publisher);
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    expect(pulled.exitCode).toBe(1);
    expect(pulled.stderr.toString()).toContain("incoming catalog removes linked skills");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
  });

  test("pull and sync refuse to retire a local skill replaced by a real directory", () => {
    const publisher = fixture();
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, "drift-subscriber");
    const subscriberHome = join(publisher.root, "drift-home");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(subscriberHome, { recursive: true });
    expect(runCli(subscriber, subscriberHome, ["sync"]).exitCode).toBe(0);
    rmSync(join(subscriberHome, ".agents", "skills", "bar"));
    mkdirSync(join(subscriberHome, ".agents", "skills", "bar"));
    writeFileSync(join(subscriberHome, ".agents", "skills", "bar", "SKILL.md"), "# unrelated bar\n");
    removeBarAndPublish(publisher);
    const before = runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString();

    const pulled = runCli(subscriber, subscriberHome, ["pull"]);

    expect(pulled.exitCode).toBe(1);
    expect(pulled.stderr.toString()).toContain("real directory replaced the catalog symlink");
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(before);
    expect(lstatSync(join(subscriberHome, ".claude", "skills", "bar")).isSymbolicLink()).toBe(true);

    const synced = runCli(subscriber, subscriberHome, ["sync"]);
    expect(synced.exitCode).toBe(1);
    expect(synced.stderr.toString()).toContain("real directory replaced the catalog symlink");
    expect(readFileSync(join(subscriberHome, ".agents", "skills", "bar", "SKILL.md"), "utf8")).toBe("# unrelated bar\n");
  }, 30_000);

  test("sync authorizes retiring a drifting vendor while pulling", () => {
    const publisher = fixture();
    addDriftingVendor(publisher);
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, "sync-drift-subscriber");
    const subscriberHome = join(publisher.root, "sync-drift-home");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(subscriberHome, { recursive: true });
    const live = join(subscriberHome, ".agents", "skills", "drifting");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "SKILL.md"), "# unrelated drifting vendor\n");
    const manifest = JSON.parse(readFileSync(join(publisher.host, "skills.manifest.json"), "utf8"));
    delete manifest.skills.drifting;
    writeFileSync(join(publisher.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
    rmSync(join(publisher.host, "vendor", "acme", "drifting"), { recursive: true });
    rmSync(join(publisher.home, ".agents", "skills", "drifting"), { recursive: true });
    expect(runCli(publisher.host, publisher.home, ["save"], gitIdentity).exitCode).toBe(0);
    expect(runGit(publisher.host, ["push"]).exitCode).toBe(0);

    const synced = runCli(subscriber, subscriberHome, ["sync"]);

    if (synced.exitCode !== 0) throw new Error(`${synced.stderr.toString()}\n${synced.stdout.toString()}`);
    expect(existsSync(live)).toBe(false);
    expect(runGit(subscriber, ["rev-parse", "HEAD"]).stdout.toString()).toBe(runGit(publisher.host, ["rev-parse", "HEAD"]).stdout.toString());
  }, 30_000);
});

describe("fleet", () => {
  const configAt = (home: string) => JSON.parse(readFileSync(join(home, ".config", "slinky", "config.json"), "utf8"));
  const headOf = (repo: string) => runGit(repo, ["rev-parse", "HEAD"]).stdout.toString().trim();
  const failed = (result: ReturnType<typeof runCli>) => `${result.stderr.toString()}\n${result.stdout.toString()}`;

  function leaderWithFollower(label: string) {
    const leader = fixture();
    addDriftingVendor(leader);
    initializeGitFixture(leader.host, leader.home);
    const remote = attachRemote(leader);
    const follower = join(leader.root, `${label}-follower`);
    const followerHome = join(leader.root, `${label}-follower-home`);
    expect(Bun.spawnSync(["git", "clone", "-q", remote, follower]).exitCode).toBe(0);
    mkdirSync(followerHome, { recursive: true });
    return { leader, follower, followerHome };
  }

  function publishNewSkill(leader: ReturnType<typeof fixture>, name: string): void {
    mkdirSync(join(leader.host, "skills", name), { recursive: true });
    writeFileSync(join(leader.host, "skills", name, "SKILL.md"), `# ${name}\n`);
    const manifest = JSON.parse(readFileSync(join(leader.host, "skills.manifest.json"), "utf8"));
    manifest.skills[name] = { origin: "local", path: `skills/${name}`, contentHash: "0".repeat(64) };
    writeFileSync(join(leader.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
    expect(runCli(leader.host, leader.home, ["rehash", name]).exitCode).toBe(0);
    expect(runCli(leader.host, leader.home, ["save"]).exitCode).toBe(0);
    expect(runGit(leader.host, ["push"]).exitCode).toBe(0);
  }

  /** An `ssh` that runs the remote command locally and logs each destination it was asked to reach. */
  function fakeSsh(root: string): string {
    const bin = join(root, "bin-ssh");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "ssh"),
      `#!/bin/sh
while [ "$1" = "-o" ]; do shift 2; done
printf '%s\\n' "$1" >> "${join(root, "ssh-destinations")}"
shift
exec sh -c "$1"
`,
    );
    chmodSync(join(bin, "ssh"), 0o755);
    return bin;
  }

  const remoteSlinky = (repo: string, home: string) => `HOME='${home}' SLINKY_REPO='${repo}' '${process.execPath}' '${join(import.meta.dir, "cli.ts")}'`;

  test("sync --follower pulls, reconciles, and restores vendor drift without saving", () => {
    const { leader, follower, followerHome } = leaderWithFollower("pull");
    const first = runCli(follower, followerHome, ["sync", "--follower"]);
    if (first.exitCode !== 0) throw new Error(failed(first));
    const live = join(followerHome, ".agents", "skills", "drifting", "SKILL.md");
    writeFileSync(live, "# edited on the follower\n");
    publishNewSkill(leader, "baz");

    const synced = runCli(follower, followerHome, ["sync", "--follower"]);

    if (synced.exitCode !== 0) throw new Error(failed(synced));
    expect(synced.stdout.toString()).not.toContain("save");
    expect(headOf(follower)).toBe(headOf(leader.host));
    expect(lstatSync(join(followerHome, ".agents", "skills", "baz")).isSymbolicLink()).toBe(true);
    expect(readFileSync(live, "utf8")).toBe("# baseline drifting\n");
  }, 30_000);

  test("sync --follower refuses local catalog edits rather than committing them", () => {
    const { follower, followerHome } = leaderWithFollower("dirty");
    const before = headOf(follower);
    writeFileSync(join(follower, "skills", "foo", "SKILL.md"), "# foo edited on the follower\n");

    const synced = runCli(follower, followerHome, ["sync", "--follower"]);

    expect(synced.exitCode).toBe(1);
    expect(synced.stderr.toString()).toContain("worktree must be clean");
    expect(headOf(follower)).toBe(before);
  }, 30_000);

  test("sync --follower needs an upstream to pull from", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);

    const synced = runCli(f.host, f.home, ["sync", "--follower"]);

    expect(synced.exitCode).toBe(1);
    expect(synced.stderr.toString()).toContain("follower sync needs a Git skills host with a configured upstream");
  });

  test("registers, updates, lists, and removes followers in the machine config", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["config", "editor", "code -w"]).exitCode).toBe(0);

    expect(runCli(f.host, f.home, ["fleet", "add", "devbox", "me@devbox"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["fleet", "add", "pi", "pi.local", "--command", "~/.bun/bin/slinky"]).exitCode).toBe(0);
    const updated = runCli(f.host, f.home, ["fleet", "add", "devbox", "devbox.tail.ts.net"]);

    expect(updated.stdout.toString()).toContain("updated follower");
    expect(configAt(f.home).fleet).toEqual([
      { name: "devbox", ssh: "devbox.tail.ts.net" },
      { name: "pi", ssh: "pi.local", command: "~/.bun/bin/slinky" },
    ]);
    // Adding a follower again keeps the options left out, and "" removes one.
    const upgrade = "cd ~/slinky && git pull --ff-only";
    expect(runCli(f.host, f.home, ["fleet", "add", "pi", "pi.local", "--upgrade", upgrade]).exitCode).toBe(0);
    expect(configAt(f.home).fleet[1]).toEqual({ name: "pi", ssh: "pi.local", command: "~/.bun/bin/slinky", upgrade });
    expect(stripAnsi(runCli(f.host, f.home, ["fleet"]).stdout.toString())).toContain(`upgrade: ${upgrade}`);
    expect(runCli(f.host, f.home, ["fleet", "add", "pi", "pi.local", "--command", "", "--upgrade", ""]).exitCode).toBe(0);
    expect(configAt(f.home).fleet[1]).toEqual({ name: "pi", ssh: "pi.local" });
    expect(runCli(f.host, f.home, ["fleet", "add", "pi", "pi.local", "--command", "~/.bun/bin/slinky"]).exitCode).toBe(0);
    expect(configAt(f.home).editor).toBe("code -w");
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(configAt(f.home).fleet).toHaveLength(2);
    expect(runCli(f.host, f.home, ["fleet"]).stdout.toString()).toContain("devbox.tail.ts.net");

    expect(runCli(f.host, f.home, ["fleet", "remove", "devbox"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["fleet", "remove", "pi"]).exitCode).toBe(0);
    expect(configAt(f.home)).not.toHaveProperty("fleet");
    expect(runCli(f.host, f.home, ["fleet", "remove", "pi"]).exitCode).toBe(1);
  });

  test("rejects an ssh destination that ssh would read as an option", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);

    const result = runCli(f.host, f.home, ["fleet", "add", "evil", "-oProxyCommand=touch"]);

    expect(result.exitCode).toBe(1);
    expect(configAt(f.home)).not.toHaveProperty("fleet");
  });

  test("fleet sync saves and pushes the leader, then every follower pulls, and one failure does not stop the rest", () => {
    const { leader, follower, followerHome } = leaderWithFollower("fan-out");
    expect(runCli(leader.host, leader.home, ["init", leader.host]).exitCode).toBe(0);
    expect(runCli(leader.host, leader.home, ["fleet", "add", "box", "box.local", "--command", remoteSlinky(follower, followerHome)]).exitCode).toBe(0);
    // ssh's own exit status when it cannot connect; `#` keeps the subcommand from reaching `exit`.
    expect(runCli(leader.host, leader.home, ["fleet", "add", "gone", "gone.local", "--command", "exit 255 #"]).exitCode).toBe(0);
    writeFileSync(join(leader.host, "skills", "foo", "SKILL.md"), "# foo v2 from the leader\n");
    const ssh = { PATH: `${fakeSsh(leader.root)}:${process.env.PATH ?? ""}` };

    const preview = runCli(leader.host, leader.home, ["fleet", "sync", "--dry-run", "box"], ssh);

    if (preview.exitCode !== 0) throw new Error(failed(preview));
    expect(preview.stdout.toString()).toContain("sync --follower --dry-run");
    expect(runGit(leader.host, ["status", "--porcelain"]).stdout.toString()).not.toBe("");

    const synced = runCli(leader.host, leader.home, ["fleet", "sync"], ssh);

    expect(synced.exitCode).toBe(1);
    expect(synced.stderr.toString()).toContain("1 of 2 follower(s) failed: gone");
    expect(synced.stdout.toString()).toContain("pushed catalog to origin/main");
    expect(headOf(follower)).toBe(headOf(leader.host));
    expect(readFileSync(join(followerHome, ".agents", "skills", "foo", "SKILL.md"), "utf8")).toBe("# foo v2 from the leader\n");
    // Each follower is asked its version, then pulls; the unreachable one is tried once, not twice.
    expect(readFileSync(join(leader.root, "ssh-destinations"), "utf8").trim().split("\n").sort()).toEqual(["box.local", "box.local", "box.local", "box.local", "gone.local"]);
  }, 60_000);

  test("fleet upgrade brings older followers to this machine's release and names the ones it could not", () => {
    const f = fixture();
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    const current = packageJson.version;
    const versionFile = join(f.root, "old-version");
    writeFileSync(versionFile, "slinky 0.0.1\n");
    const add = (...args: string[]) => expect(runCli(f.host, f.home, ["fleet", "add", ...args]).exitCode).toBe(0);
    // `version` reads the file, and the upgrade command rewrites it, {version} filled in.
    add("old", "old.local", "--command", `cat '${versionFile}' #`, "--upgrade", `printf 'slinky %s\\n' {version} > '${versionFile}'`);
    add("same", "same.local", "--command", `echo slinky ${current} #`);
    add("manual", "manual.local", "--command", "echo 0.0.1 #");
    add("gone", "gone.local", "--command", "exit 255 #", "--upgrade", "true");
    add("stuck", "stuck.local", "--command", "echo 0.0.1 #", "--upgrade", "echo 'npm error 404 Not Found' >&2; exit 3");
    const ssh = { PATH: `${fakeSsh(f.root)}:${process.env.PATH ?? ""}` };

    const preview = runCli(f.host, f.home, ["fleet", "upgrade", "--dry-run"], ssh);

    const previewOut = stripAnsi(preview.stdout.toString());
    expect(preview.exitCode).toBe(1);
    expect(previewOut).toContain(`old: slinky 0.0.1 -> ${current}, would run: printf 'slinky %s\\n' ${current} > '${versionFile}'`);
    expect(previewOut).toContain(`same: slinky ${current}, current`);
    expect(previewOut).toContain(`manual: slinky 0.0.1, the leader runs ${current}; set its upgrade command with \`slinky fleet add manual manual.local --upgrade <command>\``);
    expect(previewOut).toContain("gone: could not reach it over ssh");
    expect(preview.stderr.toString()).toContain(`2 of 5 follower(s) not on slinky ${current}: manual, gone`);
    expect(readFileSync(versionFile, "utf8")).toBe("slinky 0.0.1\n");

    const upgraded = runCli(f.host, f.home, ["fleet", "upgrade"], ssh);

    const out = stripAnsi(upgraded.stdout.toString());
    expect(upgraded.exitCode).toBe(1);
    expect(out).toContain(`old: slinky 0.0.1 -> ${current}, upgraded`);
    expect(out).toContain("stuck: still on slinky 0.0.1; the upgrade command exited with 3");
    expect(out).toContain("  npm error 404 Not Found");
    expect(upgraded.stderr.toString()).toContain(`3 of 5 follower(s) not on slinky ${current}: manual, gone, stuck`);
    expect(readFileSync(versionFile, "utf8")).toBe(`slinky ${current}\n`);

    const settled = runCli(f.host, f.home, ["fleet", "upgrade", "old", "same"], ssh);

    expect(settled.exitCode, failed(settled)).toBe(0);
    expect(stripAnsi(settled.stdout.toString())).toContain(`2 follower(s) on slinky ${current}`);
  });

  test("fleet sync reports a follower on an older slinky, and --upgrade brings it up to date before it pulls", () => {
    const { leader, follower, followerHome } = leaderWithFollower("versions");
    expect(runCli(leader.host, leader.home, ["init", leader.host]).exitCode).toBe(0);
    const current = packageJson.version;
    // A follower whose `slinky version` answers from a file; every other subcommand is the real CLI.
    const versionFile = join(leader.root, "follower-version");
    writeFileSync(versionFile, "slinky 0.0.1\n");
    const wrapper = join(leader.root, "follower-slinky");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ "$1" = version ]; then cat '${versionFile}'; exit 0; fi\nexec env HOME='${followerHome}' SLINKY_REPO='${follower}' '${process.execPath}' '${join(import.meta.dir, "cli.ts")}' "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    expect(runCli(leader.host, leader.home, ["fleet", "add", "box", "box.local", "--command", wrapper]).exitCode).toBe(0);
    const ssh = { PATH: `${fakeSsh(leader.root)}:${process.env.PATH ?? ""}` };

    const warned = runCli(leader.host, leader.home, ["fleet", "sync"], ssh);

    if (warned.exitCode !== 0) throw new Error(failed(warned));
    expect(stripAnsi(warned.stdout.toString())).toContain(`box: slinky 0.0.1, the leader runs ${current}; set its upgrade command with`);
    expect(headOf(follower)).toBe(headOf(leader.host));

    expect(runCli(leader.host, leader.home, ["fleet", "add", "box", "box.local", "--upgrade", `printf 'slinky %s\\n' {version} > '${versionFile}'`]).exitCode).toBe(0);
    expect(configAt(leader.home).fleet[0].command).toBe(wrapper);
    const preview = runCli(leader.host, leader.home, ["fleet", "sync", "--upgrade", "--dry-run"], ssh);
    expect(stripAnsi(preview.stdout.toString())).toContain(`box: slinky 0.0.1 -> ${current}, would run: printf`);
    expect(readFileSync(versionFile, "utf8")).toBe("slinky 0.0.1\n");

    const upgraded = runCli(leader.host, leader.home, ["fleet", "sync", "--upgrade"], ssh);

    if (upgraded.exitCode !== 0) throw new Error(failed(upgraded));
    expect(stripAnsi(upgraded.stdout.toString())).toContain(`box: slinky 0.0.1 -> ${current}, upgraded`);
    expect(readFileSync(versionFile, "utf8")).toBe(`slinky ${current}\n`);
    expect(stripAnsi(runCli(leader.host, leader.home, ["fleet", "sync"], ssh).stdout.toString())).not.toContain("box: slinky");
  }, 90_000);

  test("update --fleet saves what it accepted and syncs every follower", () => {
    const leader = fixture();
    addUpdatableVendor(leader, "alpha");
    initializeGitFixture(leader.host, leader.home);
    const remote = attachRemote(leader);
    const follower = join(leader.root, "update-follower");
    const followerHome = join(leader.root, "update-follower-home");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, follower]).exitCode).toBe(0);
    mkdirSync(followerHome, { recursive: true });
    expect(runCli(follower, followerHome, ["sync", "--follower"]).exitCode).toBe(0);
    expect(runCli(leader.host, leader.home, ["init", leader.host]).exitCode).toBe(0);
    expect(runCli(leader.host, leader.home, ["fleet", "add", "box", "box.local", "--command", remoteSlinky(follower, followerHome)]).exitCode).toBe(0);
    githubAnswers(leader.root, "kitlangton/skills", "skills", { alpha: "b".repeat(40) });
    const npx = fakeNpx(leader.root, `printf '# alpha upstream\\n' > "$HOME/.agents/skills/alpha/SKILL.md"`);

    const result = runCli(leader.host, leader.home, ["update", "--yes", "--fleet"], { PATH: `${fakeSsh(leader.root)}:${npx}:${process.env.PATH ?? ""}` });

    if (result.exitCode !== 0) throw new Error(failed(result));
    expect(runGit(leader.host, ["log", "-1", "--format=%s"]).stdout.toString().trim()).toBe("Update 1 skill(s) from upstream: alpha");
    expect(runGit(leader.host, ["status", "--porcelain"]).stdout.toString()).toBe("");
    expect(headOf(follower)).toBe(headOf(leader.host));
    expect(readFileSync(join(followerHome, ".agents", "skills", "alpha", "SKILL.md"), "utf8")).toBe("# alpha upstream\n");
    expect(result.stdout.toString()).toContain("1 follower(s) synced");
  }, 60_000);

  test("a shared profile edited on the leader reaches a follower that keeps its own change", () => {
    const { leader, follower, followerHome } = leaderWithFollower("profile");
    const ok = (result: ReturnType<typeof runCli>) => {
      if (result.exitCode !== 0) throw new Error(failed(result));
      return result.stdout.toString();
    };
    const live = (name: string) => existsSync(join(followerHome, ".agents", "skills", name));
    expect(ok(runCli(leader.host, leader.home, ["profile", "add", "fleet", "foo"]))).toContain("profile fleet (new): +foo");
    ok(runCli(leader.host, leader.home, ["sync"]));
    ok(runCli(leader.host, leader.home, ["push"]));

    ok(runCli(follower, followerHome, ["sync", "--follower"]));
    ok(runCli(follower, followerHome, ["profile", "apply", "fleet"]));
    ok(runCli(follower, followerHome, ["enable", "bar"]));
    expect(stateAt(join(follower, ".local", "state.json")).selection).toEqual({ kind: "profile", name: "fleet", enabled: ["bar"] });
    expect([live("foo"), live("bar"), live("drifting")]).toEqual([true, true, false]);

    ok(runCli(leader.host, leader.home, ["profile", "add", "fleet", "drifting"]));
    ok(runCli(leader.host, leader.home, ["profile", "remove", "fleet", "foo"]));
    ok(runCli(leader.host, leader.home, ["sync"]));
    ok(runCli(leader.host, leader.home, ["push"]));

    ok(runCli(follower, followerHome, ["sync", "--follower"]));

    expect([live("foo"), live("bar"), live("drifting")]).toEqual([false, true, true]);
    expect(ok(runCli(follower, followerHome, ["status"]))).toContain("selection: profile fleet (+bar on this machine)");
    expect(runGit(follower, ["status", "--porcelain"]).stdout.toString()).toBe("");
  }, 60_000);

  test("profile promote moves this machine's changes into the shared profile", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const manifestPath = join(f.host, "skills.manifest.json");
    expect(runCli(f.host, f.home, ["profile", "apply", "focus"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["enable", "bar"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["profile", "promote", "--dry-run"]).stdout.toString()).toContain("profile focus: +bar");
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).profiles.focus).toEqual(["foo"]);

    const promoted = runCli(f.host, f.home, ["profile", "promote"]);

    expect(promoted.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).profiles.focus).toEqual(["bar", "foo"]);
    expect(stateAt(f.statePath).selection).toEqual({ kind: "profile", name: "focus" });
    expect(runCli(f.host, f.home, ["profile", "remove", "focus", "foo", "bar"]).stderr.toString()).toContain("profile focus would be empty");
    expect(runCli(f.host, f.home, ["profile", "add", "focus", "ghost"]).stderr.toString()).toContain("unknown skill: ghost");
  });

  test("profile create, rename, and delete edit the manifest and keep a following machine attached", () => {
    const f = fixture(["bar"]);
    initializeGitFixture(f.host, f.home);
    const profiles = () => JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")).profiles;

    expect(runCli(f.host, f.home, ["profile", "create", "here"]).exitCode).toBe(0);
    expect(profiles().here).toEqual(["foo"]);
    expect(runCli(f.host, f.home, ["profile", "create", "here"]).stderr.toString()).toContain("profile here already exists");
    expect(runCli(f.host, f.home, ["profile", "create", "bad name"]).stderr.toString()).toContain("profile names use letters");

    expect(runCli(f.host, f.home, ["profile", "apply", "here"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["profile", "rename", "here", "there"]).exitCode).toBe(0);
    expect(Object.keys(profiles())).toEqual(["focus", "there"]);
    expect(stateAt(f.statePath).selection).toEqual({ kind: "profile", name: "there" });

    expect(runCli(f.host, f.home, ["profile", "delete", "there"]).stderr.toString()).toContain("this machine follows there");
    expect(runCli(f.host, f.home, ["profile", "delete", "focus"]).exitCode).toBe(0);
    expect(Object.keys(profiles())).toEqual(["there"]);
  });

  test("fleet sync refuses an unknown follower before touching the leader", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    attachRemote(f);
    expect(runCli(f.host, f.home, ["init", f.host]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["fleet", "add", "box", "box.local"]).exitCode).toBe(0);
    writeFileSync(join(f.host, "skills", "foo", "SKILL.md"), "# unsaved\n");

    const result = runCli(f.host, f.home, ["fleet", "sync", "nope"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("unknown follower(s): nope");
    expect(runGit(f.host, ["status", "--porcelain"]).stdout.toString()).not.toBe("");
  });
});

describe("diff pagers", () => {
  test.each([
    { flags: ["--hunk"], pager: "hunk" as const, args: ["patch", "-"] },
    { flags: ["--delta"], pager: "delta" as const, args: [] },
    { flags: ["--pager", "hunk"], pager: "hunk" as const, args: ["patch", "-"] },
    { flags: ["--pager", "delta"], pager: "delta" as const, args: [] },
  ])("streams a clean patch through $pager with $flags", ({ flags, pager, args }) => {
    const f = fixture();
    addDriftingVendor(f);
    const bin = recordingPager(f.root, pager);

    const result = runCli(f.host, f.home, ["diff", "drifting", ...flags], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(
      readFileSync(join(f.home, `${pager}-args`), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean),
    ).toEqual([...args]);
    const input = readFileSync(join(f.home, `${pager}-input`), "utf8");
    expect(input).toContain("diff -ruN");
    expect(input).toContain("-# baseline");
    expect(input).toContain("+# live");
    expect(result.stdout.toString()).not.toContain("differs from repo baseline");
  });

  test("opens one Hunk session containing every selected drifting skill", () => {
    const f = fixture();
    addDriftingVendor(f, "first");
    addDriftingVendor(f, "second");
    const bin = recordingPager(f.root, "hunk");

    const result = runCli(f.host, f.home, ["diff", "first", "second", "--hunk"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(readFileSync(join(f.home, "hunk-invocations"), "utf8")).toBe("x");
    const input = readFileSync(join(f.home, "hunk-input"), "utf8");
    expect(input).toContain("-# baseline first");
    expect(input).toContain("+# live first");
    expect(input).toContain("-# baseline second");
    expect(input).toContain("+# live second");
  });

  test("rejects conflicting pager flags", () => {
    const f = fixture();
    addDriftingVendor(f);

    const result = runCli(f.host, f.home, ["diff", "drifting", "--hunk", "--delta"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("choose only one diff pager");
  });

  test("reports a missing pager as an external tool failure", () => {
    const f = fixture();
    addDriftingVendor(f);
    const diff = Bun.which("diff");
    if (!diff) throw new Error("diff is required for this test");
    symlinkSync(diff, join(f.root, "diff"));

    const result = runCli(f.host, f.home, ["diff", "drifting", "--hunk"], { PATH: f.root });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain('Executable not found in $PATH: "hunk"');
  });

  test("does not open the pager when diff generation fails", () => {
    const f = fixture();
    addDriftingVendor(f);
    const bin = recordingPager(f.root, "hunk");
    const diff = join(bin, "diff");
    writeFileSync(diff, "#!/bin/sh\nprintf 'broken diff' >&2\nexit 2\n");
    chmodSync(diff, 0o755);

    const result = runCli(f.host, f.home, ["diff", "drifting", "--hunk"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("broken diff");
    expect(existsSync(join(f.home, "hunk-invocations"))).toBe(false);
  });
});

describe("CLI catalog actions", () => {
  /** Stub `npx` that installs into the repo staging inbox, as project-scoped skills.sh does. */
  function stagingNpx(root: string, names: ReadonlyArray<string>): string {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const npx = join(bin, "npx");
    const lock = JSON.stringify({
      version: 1,
      skills: Object.fromEntries(names.map((name) => [name, { source: "kitlangton/skills", sourceType: "github", computedHash: "c".repeat(64) }])),
    });
    writeFileSync(
      npx,
      `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/npx-args"
printf '%s\\n' "$PWD" > "$HOME/npx-cwd"
${names.map((name) => `mkdir -p "$PWD/.agents/skills/${name}"\nprintf '%s\\n' '# ${name}' > "$PWD/.agents/skills/${name}/SKILL.md"`).join("\n")}
mkdir -p "$PWD/.claude/skills"
${names.map((name) => `ln -sfn "../../.agents/skills/${name}" "$PWD/.claude/skills/${name}"`).join("\n")}
printf '%s\\n' '${lock}' > "$PWD/skills-lock.json"
`,
    );
    chmodSync(npx, 0o755);
    return bin;
  }

  test("restore all resets every drifting live vendor to the catalog baseline", () => {
    const f = fixture(["second"]);
    addDriftingVendor(f, "first");
    addDriftingVendor(f, "second");

    const result = runCli(f.host, f.home, ["restore", "all"]);

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(readFileSync(join(f.home, ".agents", "skills", "first", "SKILL.md"), "utf8")).toBe("# baseline first\n");
    expect(readFileSync(join(f.home, ".agents", "skills", "second", "SKILL.md"), "utf8")).toBe("# baseline second\n");
    expect(result.stdout.toString()).toContain("first: live copy restored from repo baseline");
    expect(result.stdout.toString()).toContain("second: live copy restored from repo baseline");
  });

  test("fork copies a vendor skill into skills/ and leaves the vendor entry alone", () => {
    const f = fixture();
    addDriftingVendor(f, "review");
    // A clean live copy: fork refuses drift by default.
    writeFileSync(join(f.home, ".agents", "skills", "review", "SKILL.md"), "# baseline review\n");

    const dry = runCli(f.host, f.home, ["fork", "review", "--dry-run"]);
    if (dry.exitCode !== 0) throw new Error(`${dry.stderr.toString()}\n${dry.stdout.toString()}`);
    expect(dry.stdout.toString()).toContain("would copy vendor/acme/review -> skills/my-review");
    expect(existsSync(join(f.host, "skills", "my-review"))).toBe(false);

    const result = runCli(f.host, f.home, ["fork", "review"]);
    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(result.stdout.toString()).toContain("-> skills/my-review");
    expect(result.stdout.toString()).toContain("linked ~/.agents/skills/my-review");

    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));
    const fork = manifest.skills["my-review"];
    expect(fork?.origin).toBe("local");
    expect(fork?.origin === "local" ? fork.forkedFrom?.skill : null).toBe("review");
    expect(manifest.skills.review?.origin).toBe("vendor");
    expect(readFileSync(join(f.host, "skills", "my-review", "SKILL.md"), "utf8")).toBe("# baseline review\n");
    expect(lstatSync(join(f.home, ".agents", "skills", "my-review")).isSymbolicLink()).toBe(true);

    const named = runCli(f.host, f.home, ["fork", "review", "--as", "review-strict"]);
    if (named.exitCode !== 0) throw new Error(`${named.stderr.toString()}\n${named.stdout.toString()}`);
    expect(existsSync(join(f.host, "skills", "review-strict", "SKILL.md"))).toBe(true);
  });

  test("fork refuses a drifting vendor without --force", () => {
    const f = fixture();
    addDriftingVendor(f, "review");

    const refused = runCli(f.host, f.home, ["fork", "review"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("live copy differs from the vendor baseline");
    expect(existsSync(join(f.host, "skills", "my-review"))).toBe(false);

    const forced = runCli(f.host, f.home, ["fork", "review", "--force"]);
    if (forced.exitCode !== 0) throw new Error(`${forced.stderr.toString()}\n${forced.stdout.toString()}`);
    expect(forced.stdout.toString()).toContain("warn: review: live copy differs from the vendor baseline; forked the committed baseline");
    expect(readFileSync(join(f.host, "skills", "my-review", "SKILL.md"), "utf8")).toBe("# baseline review\n");
  });

  test("restore leaves the live copy intact when the catalog baseline is missing", () => {
    const f = fixture();
    addDriftingVendor(f);
    rmSync(join(f.host, "vendor", "acme", "drifting"), { recursive: true });

    const result = runCli(f.host, f.home, ["restore", "drifting"]);

    expect(result.exitCode).toBe(1);
    expect(readFileSync(join(f.home, ".agents", "skills", "drifting", "SKILL.md"), "utf8")).toBe("# live drifting\n");
  });

  test("adopt all imports every unindexed global skill", () => {
    const f = fixture();
    for (const name of ["first", "second"]) {
      mkdirSync(join(f.home, ".agents", "skills", name), { recursive: true });
      writeFileSync(join(f.home, ".agents", "skills", name, "SKILL.md"), `# ${name}\n`);
    }

    const result = runCli(f.host, f.home, ["adopt", "all"]);
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    expect(manifest.skills.first?.path).toBe("vendor/_unknown/first");
    expect(manifest.skills.second?.path).toBe("vendor/_unknown/second");
  });

  test("installs project-scoped, vendors, indexes, and clears the staging inbox", () => {
    const f = fixture();
    const bin = stagingNpx(f.root, ["effect"]);

    const result = runCli(f.host, f.home, ["skills", "add", "kitlangton/skills", "--skill", "effect"], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    // Project scope, not --global: that is what keeps the install inside the repo.
    expect(readFileSync(join(f.home, "npx-args"), "utf8").trim().split("\n")).toEqual([
      "-y",
      "skills",
      "add",
      "kitlangton/skills",
      "--project",
      "-a",
      "universal",
      "--skill",
      "effect",
      "--yes",
    ]);
    expect(realpathSync(readFileSync(join(f.home, "npx-cwd"), "utf8").trim())).toBe(realpathSync(f.host));
    expect(manifest.skills.effect).toEqual({
      origin: "vendor",
      path: "vendor/kitlangton/effect",
      contentHash: expect.any(String),
      // No skillPath in the lock, so there is nothing to look up upstream.
      upstream: { kind: "github", repository: "kitlangton/skills", url: null, tracking: { kind: "untracked" } },
      vendoredAt: expect.any(String),
    });
    expect(readFileSync(join(f.host, "vendor", "kitlangton", "effect", "SKILL.md"), "utf8")).toBe("# effect\n");
    // Staging inbox and its residue are cleared.
    expect(existsSync(join(f.host, ".agents", "skills", "effect"))).toBe(false);
    expect(existsSync(join(f.host, ".claude", "skills", "effect"))).toBe(false);
    expect(existsSync(join(f.host, "skills-lock.json"))).toBe(false);
    const hostLock = JSON.parse(readFileSync(join(f.host, ".skill-lock.json"), "utf8"));
    expect(hostLock.skills.effect).toMatchObject({ source: "kitlangton/skills", sourceType: "github" });
  });

  test("without --skill it defers discovery to skills.sh and adopts everything staged", () => {
    const f = fixture();
    const bin = stagingNpx(f.root, ["effect", "cause"]);

    const result = runCli(f.host, f.home, ["skills", "add", "kitlangton/skills"], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    // No --yes: that would make skills.sh silently select every skill instead of asking.
    expect(readFileSync(join(f.home, "npx-args"), "utf8").trim().split("\n")).toEqual(["-y", "skills", "add", "kitlangton/skills", "--project", "-a", "universal"]);
    expect(manifest.skills.effect?.path).toBe("vendor/kitlangton/effect");
    expect(manifest.skills.cause?.path).toBe("vendor/kitlangton/cause");
    expect(existsSync(join(f.host, "skills-lock.json"))).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(join(f.host, ".skill-lock.json"), "utf8")).skills)).toEqual(["cause", "effect"]);
  });

  test("adopts only global skills installed by the interactive add flow", () => {
    const f = fixture();
    const bin = join(f.root, "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(f.home, ".agents", "skills", "preexisting"), { recursive: true });
    writeFileSync(join(f.home, ".agents", "skills", "preexisting", "SKILL.md"), "# preexisting\n");
    const lock = JSON.stringify({
      version: 1,
      skills: Object.fromEntries(["arena", "unslop"].map((name) => [name, { source: "cursor/plugins", sourceType: "github", computedHash: "c".repeat(64) }])),
    });
    writeFileSync(
      join(bin, "npx"),
      `#!/bin/sh
mkdir -p "$HOME/.agents/skills/arena" "$HOME/.agents/skills/unslop"
printf '%s\n' '# arena' > "$HOME/.agents/skills/arena/SKILL.md"
printf '%s\n' '# unslop' > "$HOME/.agents/skills/unslop/SKILL.md"
printf '%s\n' '${lock}' > "$HOME/.agents/.skill-lock.json"
`,
    );
    chmodSync(join(bin, "npx"), 0o755);

    const result = runCli(f.host, f.home, ["skills", "add", "cursor/plugins"], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    });
    const manifest = decodeEncodedManifest(JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")));

    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    expect(manifest.skills.arena?.path).toBe("vendor/cursor/arena");
    expect(manifest.skills.unslop?.path).toBe("vendor/cursor/unslop");
    expect(manifest.skills.preexisting).toBeUndefined();
    expect(existsSync(join(f.home, ".agents", "skills", "arena"))).toBe(true);
    expect(existsSync(join(f.home, ".agents", "skills", "unslop"))).toBe(true);
  });

  test("adopt absorbs global skills.sh provenance into the host lock", () => {
    const f = fixture();
    mkdirSync(join(f.home, ".agents", "skills", "effect"), { recursive: true });
    writeFileSync(join(f.home, ".agents", "skills", "effect", "SKILL.md"), "# effect\n");
    writeFileSync(
      join(f.home, ".agents", ".skill-lock.json"),
      `${JSON.stringify({
        version: 3,
        skills: {
          effect: {
            source: "kitlangton/skills",
            sourceType: "github",
            sourceUrl: "https://github.com/kitlangton/skills.git",
            skillPath: "skills/effect/SKILL.md",
            skillFolderHash: "a".repeat(40),
            ref: "main",
            installedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      })}\n`,
    );

    const result = runCli(f.host, f.home, ["adopt", "effect"]);

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    const hostLock = JSON.parse(readFileSync(join(f.host, ".skill-lock.json"), "utf8"));
    expect(hostLock.skills.effect).toMatchObject({
      source: "kitlangton/skills",
      sourceType: "github",
      skillPath: "skills/effect/SKILL.md",
      skillFolderHash: "a".repeat(40),
      ref: "main",
    });
  });

  test("update reviews every changed skill in one pager session", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    addUpdatableVendor(f, "beta");
    initializeGitFixture(f.host, f.home);
    const pagerBin = recordingPager(f.root, "delta");
    const npxBin = join(f.root, "update-bin");
    mkdirSync(npxBin);
    // skills.sh "updates" both live copies; the vendored baselines stay put.
    writeFileSync(
      join(npxBin, "npx"),
      `#!/bin/sh
printf '%s\\n' '# alpha upstream' > "$HOME/.agents/skills/alpha/SKILL.md"
printf '%s\\n' '# beta upstream' > "$HOME/.agents/skills/beta/SKILL.md"
`,
    );
    chmodSync(join(npxBin, "npx"), 0o755);

    const result = runCli(f.host, f.home, ["update", "--delta"], { PATH: `${pagerBin}:${npxBin}:${process.env.PATH ?? ""}` });

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    // One session, both skills in it.
    expect(readFileSync(join(f.home, "delta-invocations"), "utf8")).toBe("x");
    const input = readFileSync(join(f.home, "delta-input"), "utf8");
    expect(input).toContain("-# alpha");
    expect(input).toContain("+# alpha upstream");
    expect(input).toContain("-# beta");
    expect(input).toContain("+# beta upstream");
    expect(result.stdout.toString()).toContain("reviewing 2 changed skill(s) in delta");
  });

  test("OpenCode invocation survives an update and preserves newly supplied upstream metadata", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    initializeGitFixture(f.host, f.home);
    expect(runCli(f.host, f.home, ["autoinvoke", "alpha", "off"]).exitCode).toBe(0);
    const bin = join(f.root, "update-bin");
    mkdirSync(bin);
    const upstream = "---\nname: alpha\nmetadata:\n  opencode/autoinvoke: true\n  owner: upstream\n---\nUpdated body\n";
    writeFileSync(join(f.home, "upstream.md"), upstream);
    writeFileSync(join(bin, "npx"), '#!/bin/sh\ncp "$HOME/.agents/skills/alpha/SKILL.md" "$HOME/before-update.md"\ncp "$HOME/upstream.md" "$HOME/.agents/skills/alpha/SKILL.md"\n');
    chmodSync(join(bin, "npx"), 0o755);
    const result = runCli(f.host, f.home, ["update", "alpha", "--yes"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(readFileSync(join(f.home, "before-update.md"), "utf8")).toBe("# alpha\n");
    expect(readFileSync(join(f.host, "vendor/kitlangton/alpha/SKILL.md"), "utf8")).toBe(upstream);
    const liveFile = join(f.home, ".agents/skills/alpha/SKILL.md");
    expect(readFileSync(liveFile, "utf8")).toContain("opencode/autoinvoke: false");
    expect(runCli(f.host, f.home, ["status"]).stdout.toString()).toMatch(/alpha[^\n]*ok[^\n]*manual \(host\)/);
    expect(runCli(f.host, f.home, ["autoinvoke", "alpha", "inherit"]).exitCode).toBe(0);
    expect(readFileSync(liveFile, "utf8")).toBe(upstream);
  });

  test("a SKILL.md URL is vendored with its linked files and updated from that URL", async () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const site = new Map<string, string>([
      ["/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: Alpha.\n---\n\nSee [the reference](REF.md). Your project's [guide](AGENTS.md) is yours.\n"],
      ["/skills/alpha/REF.md", "# reference v1\n"],
    ]);
    const server = Bun.serve({
      port: 0,
      fetch: (request) => (site.has(new URL(request.url).pathname) ? new Response(site.get(new URL(request.url).pathname)) : new Response("missing", { status: 404 })),
    });
    const url = `http://127.0.0.1:${server.port}/skills/alpha/SKILL.md`;
    // The site runs in this process, so the CLI must not block it.
    const cli = async (args: ReadonlyArray<string>) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...args], {
        env: { ...process.env, HOME: f.home, SLINKY_REPO: f.host },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      if (code !== 0) throw new Error(`slinky ${args.join(" ")} exited ${code}\n${stderr}\n${stdout}`);
      return stdout;
    };
    const entry = () => JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8")).skills.alpha;
    const vendored = join(f.host, "vendor", "kit", "alpha");
    try {
      expect(await cli(["skills", "add", url, "--owner", "kit"])).toContain("-> vendor/kit/alpha");
      expect(entry().upstream).toEqual({ kind: "url", url, files: ["REF.md"] });
      expect(readFileSync(join(vendored, "REF.md"), "utf8")).toBe("# reference v1\n");
      expect(existsSync(join(vendored, "AGENTS.md"))).toBe(false);
      expect(existsSync(join(f.home, ".agents", "skills", "alpha", "REF.md"))).toBe(true);
      await cli(["save", "-m", "Vendor alpha"]);
      expect(await cli(["update", "--check"])).toContain("0 update(s)");

      site.set("/skills/alpha/SKILL.md", "---\nname: alpha\ndescription: Alpha.\n---\n\nSee [what is new](NEW.md).\n");
      site.set("/skills/alpha/NEW.md", "# new reference\n");
      site.delete("/skills/alpha/REF.md");
      expect(stripAnsi(await cli(["update", "--check"]))).toMatch(/alpha\s+update available/);

      await cli(["update", "--yes"]);
      expect(readFileSync(join(vendored, "NEW.md"), "utf8")).toBe("# new reference\n");
      expect(existsSync(join(vendored, "REF.md"))).toBe(false);
      expect(entry().upstream.files).toEqual(["NEW.md"]);
      await cli(["save", "-m", "Update alpha"]);
      expect(await cli(["verify"])).toContain("skills verified");

      site.delete("/skills/alpha/SKILL.md");
      expect(stripAnsi(await cli(["update", "--check"]))).toMatch(/alpha\s+gone upstream/);
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("update removes disabled skills that skills.sh installed globally", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    addUpdatableVendor(f, "beta");
    initializeGitFixture(f.host, f.home);
    expect(runCli(f.host, f.home, ["disable", "beta"]).exitCode).toBe(0);
    const betaLive = join(f.home, ".agents/skills/beta");
    expect(existsSync(betaLive)).toBe(false);
    const bin = join(f.root, "update-bin");
    mkdirSync(bin);
    // skills.sh installs every skill it is asked to update, enabled or not.
    writeFileSync(join(bin, "npx"), '#!/bin/sh\nmkdir -p "$HOME/.agents/skills/beta"\nprintf "# beta upstream\\n" > "$HOME/.agents/skills/beta/SKILL.md"\n');
    chmodSync(join(bin, "npx"), 0o755);

    const result = runCli(f.host, f.home, ["update", "--yes"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(readFileSync(join(f.host, "vendor/kitlangton/beta/SKILL.md"), "utf8")).toBe("# beta upstream\n");
    expect(existsSync(betaLive)).toBe(false);
    expect(existsSync(join(f.home, ".agents/skills/alpha"))).toBe(true);
  });

  test("a failed update reapplies OpenCode invocation before reporting the failure", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    initializeGitFixture(f.host, f.home);
    expect(runCli(f.host, f.home, ["autoinvoke", "alpha", "off"]).exitCode).toBe(0);
    const bin = join(f.root, "update-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npx"), "#!/bin/sh\nexit 7\n");
    chmodSync(join(bin, "npx"), 0o755);
    const result = runCli(f.host, f.home, ["update", "alpha"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("skills.sh exited with 7");
    expect(readFileSync(join(f.home, ".agents/skills/alpha/SKILL.md"), "utf8")).toContain("opencode/autoinvoke: false");
    expect(readFileSync(join(f.host, "vendor/kitlangton/alpha/SKILL.md"), "utf8")).toBe("# alpha\n");
  });

  test("update hands skills.sh only the skills that changed upstream", () => {
    const f = fixture();
    for (const name of ["current", "changed", "merged-away"]) addUpdatableVendor(f, name);
    initializeGitFixture(f.host, f.home);
    githubAnswers(f.root, "kitlangton/skills", "skills", { current: "a".repeat(40), changed: "b".repeat(40) });
    const bin = fakeNpx(f.root, `printf '# changed upstream\\n' > "$HOME/.agents/skills/changed/SKILL.md"`);

    const result = runCli(f.host, f.home, ["update", "--yes"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(readFileSync(join(f.home, "npx-args"), "utf8").trim().split("\n")).toEqual(["-y", "skills", "update", "changed", "-g", "-y"]);
    const out = stripAnsi(result.stdout.toString());
    expect(out).toContain("upstream: 1 changed, 1 current, 1 gone, 0 unchecked");
    expect(out).toContain("gone upstream (kept: vendored, not fetched): merged-away");
    expect(readFileSync(join(f.host, "vendor/kitlangton/changed/SKILL.md"), "utf8")).toBe("# changed upstream\n");
    expect(existsSync(join(f.host, "vendor/kitlangton/merged-away/SKILL.md"))).toBe(true);
  });

  test("update does not run skills.sh when every selected skill matches upstream", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    initializeGitFixture(f.host, f.home);
    githubAnswers(f.root, "kitlangton/skills", "skills", { alpha: "a".repeat(40) });
    const bin = fakeNpx(f.root, "exit 9");

    const result = runCli(f.host, f.home, ["update"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(existsSync(join(f.home, "npx-args"))).toBe(false);
    expect(result.stdout.toString()).toContain("nothing to fetch: every selected skill matches upstream");
  });

  test("a failed skills.sh run still keeps what it updated and removes what it installed that is off", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    addUpdatableVendor(f, "beta");
    initializeGitFixture(f.host, f.home);
    githubAnswers(f.root, "kitlangton/skills", "skills", { alpha: "b".repeat(40), beta: "b".repeat(40) });
    expect(runCli(f.host, f.home, ["disable", "beta"]).exitCode).toBe(0);
    // skills.sh updates alpha, installs beta (off here), then fails on another source.
    const bin = fakeNpx(
      f.root,
      `printf '# alpha upstream\\n' > "$HOME/.agents/skills/alpha/SKILL.md"
mkdir -p "$HOME/.agents/skills/beta"
printf '# beta upstream\\n' > "$HOME/.agents/skills/beta/SKILL.md"
exit 1`,
    );

    const result = runCli(f.host, f.home, ["update", "--yes"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("skills.sh exited with 1");
    expect(stripAnsi(result.stdout.toString())).toContain("summary: 2 accepted");
    expect(readFileSync(join(f.host, "vendor/kitlangton/alpha/SKILL.md"), "utf8")).toBe("# alpha upstream\n");
    expect(existsSync(join(f.home, ".agents/skills/beta"))).toBe(false);
  });

  test("a lock entry gone upstream is set aside while skills.sh runs, then kept", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    initializeGitFixture(f.host, f.home);
    githubAnswers(f.root, "kitlangton/skills", "skills", { alpha: "b".repeat(40) });
    const lockPath = join(f.home, ".agents", ".skill-lock.json");
    mkdirSync(dirname(lockPath), { recursive: true });
    // An old name from the same repository that skills.sh would refuse the whole source over.
    const dead = { source: "kitlangton/skills", sourceType: "github", skillPath: "skills/renamed/SKILL.md", skillFolderHash: "c".repeat(40) };
    writeFileSync(lockPath, `${JSON.stringify({ version: 3, skills: { renamed: dead } })}\n`);
    const bin = fakeNpx(f.root, `grep -q '"renamed"' "$HOME/.agents/.skill-lock.json" && exit 1\nprintf '# alpha upstream\\n' > "$HOME/.agents/skills/alpha/SKILL.md"`);

    const result = runCli(f.host, f.home, ["update", "--yes"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
    expect(readFileSync(join(f.host, "vendor/kitlangton/alpha/SKILL.md"), "utf8")).toBe("# alpha upstream\n");
    expect(JSON.parse(readFileSync(lockPath, "utf8")).skills.renamed).toEqual(dead);
  });

  test("update --fleet refuses --check and a machine with no followers", () => {
    const f = fixture();
    addUpdatableVendor(f, "alpha");
    initializeGitFixture(f.host, f.home);

    const withCheck = runCli(f.host, f.home, ["update", "--check", "--fleet"]);
    const alone = runCli(f.host, f.home, ["update", "--fleet"]);

    expect(withCheck.exitCode).toBe(1);
    expect(withCheck.stderr.toString()).toContain("--fleet cannot be combined with --check");
    expect(alone.exitCode).toBe(1);
    expect(alone.stderr.toString()).toContain("--fleet needs followers");
  });

  test("update shows skills.sh only the skills it updates, seeded from the committed host lock", () => {
    const f = fixture();
    const baseline = join(f.host, "vendor", "kitlangton", "effect");
    const live = join(f.home, ".agents", "skills", "effect");
    mkdirSync(baseline, { recursive: true });
    mkdirSync(live, { recursive: true });
    writeFileSync(join(baseline, "SKILL.md"), "# effect\n");
    writeFileSync(join(live, "SKILL.md"), "# effect\n");
    const manifest = JSON.parse(readFileSync(join(f.host, "skills.manifest.json"), "utf8"));
    manifest.skills.effect = {
      origin: "vendor",
      path: "vendor/kitlangton/effect",
      contentHash: contentHash(baseline),
      upstream: {
        kind: "github",
        repository: "kitlangton/skills",
        url: "https://github.com/kitlangton/skills.git",
        tracking: { kind: "tree", path: "skills/effect/SKILL.md", hash: "a".repeat(40) },
      },
      vendoredAt: null,
    };
    writeFileSync(join(f.host, "skills.manifest.json"), `${JSON.stringify(manifest)}\n`);
    writeFileSync(
      join(f.host, ".skill-lock.json"),
      `${JSON.stringify({
        version: 3,
        skills: {
          effect: {
            source: "kitlangton/skills",
            sourceType: "github",
            sourceUrl: "https://github.com/kitlangton/skills.git",
            skillPath: "skills/effect/SKILL.md",
            skillFolderHash: "a".repeat(40),
          },
        },
      })}\n`,
    );
    initializeGitFixture(f.host, f.home);
    writeFileSync(
      join(f.home, ".agents", ".skill-lock.json"),
      `${JSON.stringify({
        version: 3,
        skills: {
          effect: { source: "wrong/source", sourceType: "github" },
          foreign: { source: "/tmp/foreign", sourceType: "local" },
        },
        dismissed: { notice: true },
      })}\n`,
    );
    const bin = join(f.root, "update-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npx"), '#!/bin/sh\ncp "$HOME/.agents/.skill-lock.json" "$HOME/seen-skill-lock.json"\n');
    chmodSync(join(bin, "npx"), 0o755);

    const result = runCli(f.host, f.home, ["update", "effect"], { PATH: `${bin}:${process.env.PATH ?? ""}` });

    if (result.exitCode !== 0) throw new Error(`${result.stderr.toString()}\n${result.stdout.toString()}`);
    const seen = JSON.parse(readFileSync(join(f.home, "seen-skill-lock.json"), "utf8"));
    expect(Object.keys(seen.skills)).toEqual(["effect"]);
    expect(seen.skills.effect.source).toBe("kitlangton/skills");
    expect(seen.dismissed.notice).toBe(true);
    // The entries set aside for the run are back afterwards.
    const after = JSON.parse(readFileSync(join(f.home, ".agents", ".skill-lock.json"), "utf8"));
    expect(after.skills.foreign.sourceType).toBe("local");
    expect(after.skills.effect.source).toBe("kitlangton/skills");
    expect(after.dismissed.notice).toBe(true);
    expect(result.stdout.toString()).toContain("no changes: all live copies still match the vendored baselines");
  });

  test("update reports and refuses a catalog store that is behind its upstream", () => {
    const publisher = fixture();
    addUpdatableVendor(publisher, "alpha");
    initializeGitFixture(publisher.host, publisher.home);
    const remote = attachRemote(publisher);
    const subscriber = join(publisher.root, "subscriber");
    const subscriberHome = join(publisher.root, "subscriber-home");
    expect(Bun.spawnSync(["git", "clone", "-q", remote, subscriber]).exitCode).toBe(0);
    mkdirSync(join(subscriber, ".local"), { recursive: true });
    mkdirSync(subscriberHome, { recursive: true });

    // In step with the store: the check says so and update proceeds to its next guard.
    const current = runCli(subscriber, subscriberHome, ["update", "--check"]);
    expect(current.exitCode).toBe(0);
    expect(current.stdout.toString()).toContain("catalog store is up to date with origin/main");

    // A teammate saves and publishes; this machine has not pulled yet.
    writeFileSync(join(publisher.host, "skills", "foo", "SKILL.md"), "# foo v2\n");
    const rehash = runCli(publisher.host, publisher.home, ["rehash", "foo"]);
    if (rehash.exitCode !== 0) throw new Error(rehash.stderr.toString());
    const saved = runCli(publisher.host, publisher.home, ["save"], gitIdentity);
    if (saved.exitCode !== 0) throw new Error(`${saved.stderr.toString()}\n${saved.stdout.toString()}`);
    expect(runGit(publisher.host, ["push", "-q"]).exitCode).toBe(0);

    const behind = runCli(subscriber, subscriberHome, ["update", "--check"]);
    expect(behind.exitCode).toBe(0);
    expect(behind.stdout.toString()).toContain("catalog store is 1 commit(s) behind origin/main; run `slinky sync`");

    const refused = runCli(subscriber, subscriberHome, ["update"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("catalog store is 1 commit(s) behind origin/main; run `slinky sync` first (--force to override)");
    // Nothing was fetched into the working branch: the guard only compares.
    expect(runGit(subscriber, ["rev-list", "--count", "HEAD..origin/main"]).stdout.toString().trim()).toBe("1");
  });

  test("adopt discards a staging copy that duplicates an indexed baseline", () => {
    const f = fixture();
    // `foo` is already indexed as skills/foo with the same content.
    mkdirSync(join(f.host, ".agents", "skills", "foo"), { recursive: true });
    writeFileSync(join(f.host, ".agents", "skills", "foo", "SKILL.md"), "# foo\n");
    const rehash = runCli(f.host, f.home, ["rehash", "foo"]);
    expect(rehash.exitCode).toBe(0);

    const listing = runCli(f.host, f.home, ["adopt"]);
    expect(listing.stdout.toString()).toContain("staging copy is redundant");
    expect(existsSync(join(f.host, ".agents", "skills", "foo"))).toBe(true);

    const applied = runCli(f.host, f.home, ["adopt", "--all"]);
    expect(applied.exitCode).toBe(0);
    expect(applied.stdout.toString()).toContain("removed the redundant staging copy");
    expect(existsSync(join(f.host, ".agents", "skills", "foo"))).toBe(false);
  });

  test("status reports host skill directories missing from the manifest", () => {
    const f = fixture();
    for (const path of ["skills/draft", "vendor/acme/effect", ".agents/skills/manual"]) {
      mkdirSync(join(f.host, path), { recursive: true });
      writeFileSync(join(f.host, path, "SKILL.md"), `# ${path}\n`);
    }

    const result = runCli(f.host, f.home, ["status"]);
    const output = result.stdout.toString();

    expect(result.exitCode).toBe(0);
    expect(output).toContain("unindexed skills in host:");
    expect(output).toContain("skills/draft");
    expect(output).toContain("vendor/acme/effect");
    expect(output).toContain(".agents/skills/manual");
  });

  test("status does not call a local symlink to the wrong target healthy", () => {
    const f = fixture();
    const agentsSkills = join(f.home, ".agents", "skills");
    mkdirSync(agentsSkills, { recursive: true });
    symlinkSync(join(f.host, "skills", "bar"), join(agentsSkills, "foo"));

    const result = runCli(f.host, f.home, ["status"]);
    const foo = result.stdout
      .toString()
      .split("\n")
      .find((line) => line.startsWith("foo"));

    expect(result.exitCode).toBe(0);
    expect(foo).toContain("\x1b[33munowned\x1b[0m");
    expect(foo).not.toContain("\x1b[32mok\x1b[0m");
  });

  test("enable and profile dry runs preserve state bytes and global stores", () => {
    const f = fixture(["foo"]);
    const before = readFileSync(f.statePath);

    const enable = runCli(f.host, f.home, ["enable", "foo", "--dry-run"]);
    const profile = runCli(f.host, f.home, ["profile", "apply", "focus", "--dry-run"]);

    expect(enable.exitCode).toBe(0);
    expect(enable.stdout.toString()).toContain("would ensure-agents-symlink foo");
    expect(profile.exitCode).toBe(0);
    expect(profile.stdout.toString()).toContain("would ensure-agents-symlink foo");
    expect(readFileSync(f.statePath)).toEqual(before);
    expect(() => lstatSync(join(f.home, ".agents"))).toThrow();
    expect(() => lstatSync(join(f.home, ".claude"))).toThrow();
  });

  test("applied enable and disable update state and global stores", () => {
    const f = fixture(["foo", "bar"]);

    const enable = runCli(f.host, f.home, ["enable", "foo", "bar"]);
    expect(enable.exitCode).toBe(0);
    expect(stateAt(f.statePath).selection).toEqual({ kind: "custom", disabledSkills: [] });
    for (const name of ["foo", "bar"]) {
      expect(lstatSync(join(f.home, ".agents", "skills", name)).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(f.home, ".claude", "skills", name)).isSymbolicLink()).toBe(true);
    }

    const disable = runCli(f.host, f.home, ["disable", "foo", "bar"]);
    expect(disable.exitCode).toBe(0);
    expect(stateAt(f.statePath).selection).toEqual({ kind: "custom", disabledSkills: ["bar", "foo"] });
    expect(() => lstatSync(join(f.home, ".agents", "skills", "foo"))).toThrow();
    expect(() => lstatSync(join(f.home, ".agents", "skills", "bar"))).toThrow();
  });

  test("link followed by unlink updates both project targets and state", () => {
    const f = fixture();
    const project = join(f.root, "project");
    mkdirSync(join(project, ".claude"), { recursive: true });

    const link = runCli(f.host, f.home, ["link", "foo", project, "--symlink", "--no-exclude"]);
    expect(link.exitCode).toBe(0);
    expect(link.stdout.toString()).toContain(`linked \u001b[1mfoo\u001b[0m (symlink) into ${project}`);
    expect(stateAt(f.statePath).projectLinks).toHaveLength(1);
    expect(lstatSync(join(project, ".agents", "skills", "foo")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(project, ".claude", "skills", "foo")).isSymbolicLink()).toBe(true);

    const unlink = runCli(f.host, f.home, ["unlink", "foo", project]);
    expect(unlink.exitCode).toBe(0);
    expect(unlink.stdout.toString()).toContain(`unlinked \u001b[1mfoo\u001b[0m from ${project}`);
    expect(stateAt(f.statePath).projectLinks).toEqual([]);
    expect(() => lstatSync(join(project, ".agents", "skills", "foo"))).toThrow();
    expect(() => lstatSync(join(project, ".claude", "skills", "foo"))).toThrow();
  });

  /** Two linked projects: `gone` deleted afterwards (a removed worktree), `moved` left with a symlink to a folder the catalog no longer has. */
  function brokenLinks(f: ReturnType<typeof fixture>) {
    const gone = join(f.root, "removed-worktree");
    const moved = join(f.root, "app");
    mkdirSync(gone, { recursive: true });
    mkdirSync(moved, { recursive: true });
    expect(runCli(f.host, f.home, ["link", "foo", gone, "--symlink", "--no-exclude"]).exitCode).toBe(0);
    expect(runCli(f.host, f.home, ["link", "bar", moved, "--symlink", "--no-exclude"]).exitCode).toBe(0);
    rmSync(gone, { recursive: true });
    const barLink = join(moved, ".agents", "skills", "bar");
    rmSync(barLink);
    symlinkSync(join(f.host, "vendor", "someone", "bar"), barLink);
    return { gone, moved, barLink };
  }

  test("links --check names a deleted project and a stale symlink, and --prune forgets only the deleted project", () => {
    const f = fixture();
    const { gone, moved } = brokenLinks(f);

    const checked = stripAnsi(runCli(f.host, f.home, ["links", "--check"]).stdout.toString());
    expect(checked).toContain(`foo -> ${gone} (symlink) [project-gone]`);
    expect(checked).toContain(`bar -> ${moved} (symlink) [stale-link]`);
    expect(checked).toContain("run `slinky links --prune`");

    const preview = runCli(f.host, f.home, ["links", "--prune", "--dry-run"]);
    expect(stripAnsi(preview.stdout.toString())).toContain(`would forget foo -> ${gone} (project no longer exists)`);
    expect(stateAt(f.statePath).projectLinks).toHaveLength(2);

    const pruned = runCli(f.host, f.home, ["links", "--prune"]);
    expect(pruned.exitCode).toBe(0);
    expect(stripAnsi(pruned.stdout.toString())).toContain(`forgot foo -> ${gone}`);
    expect(stateAt(f.statePath).projectLinks.map((link) => link.skill)).toEqual(["bar"]);
    expect(runCli(f.host, f.home, ["links", "--dry-run"]).exitCode).toBe(1);
  });

  test("sync points a symlink left by a catalog move at the skill's new folder and mentions deleted projects", () => {
    const f = fixture();
    initializeGitFixture(f.host, f.home);
    const { moved, barLink } = brokenLinks(f);

    const preview = stripAnsi(runCli(f.host, f.home, ["sync", "--dry-run"]).stdout.toString());
    expect(preview).toContain(`would point the stale bar symlink in ${moved} at skills/bar`);
    expect(readlinkSync(barLink)).toBe(join(f.host, "vendor", "someone", "bar"));

    const synced = runCli(f.host, f.home, ["sync"]);

    expect(synced.exitCode, synced.stderr.toString() + synced.stdout.toString()).toBe(0);
    const out = stripAnsi(synced.stdout.toString());
    expect(out).toContain(`bar: pointed the stale symlink in ${moved} at skills/bar`);
    expect(out).toContain("1 link(s) point at projects that no longer exist; `slinky links --prune` forgets them");
    expect(readlinkSync(barLink)).toBe(join(f.host, "skills", "bar"));
    expect(stripAnsi(runCli(f.host, f.home, ["links", "--check"]).stdout.toString())).toContain(`bar -> ${moved} (symlink) [ok]`);
  });
});
