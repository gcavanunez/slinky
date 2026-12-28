/** @jsxImportSource @opentui/react */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppProps } from "./app.tsx";
import type { SlinkyConfig } from "../domain/model.ts";
import type { UpstreamStatus } from "../lib/update.ts";
import type { RunResult } from "./runtime.ts";

// Paths/HostRepo read these while the Effect layer builds, which happens on the
// first runSync inside App. Set them before importing anything that touches the
// module-level TUI runtime.
const root = mkdtempSync(join(tmpdir(), "slinky-tui-"));
const host = join(root, "host");
const home = join(root, "home");
const project = join(root, "project");

mkdirSync(join(host, ".local"), { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
for (const name of ["alpha", "beta"]) {
  mkdirSync(join(host, "skills", name), { recursive: true });
  writeFileSync(join(host, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} fixture skill.\n---\n\n# ${name}\n\n## Usage\n\nRun it.\n`);
}
writeFileSync(
  join(host, "skills.manifest.json"),
  `${JSON.stringify({
    version: 1,
    skills: {
      alpha: { origin: "local", path: "skills/alpha", contentHash: "a".repeat(64) },
      beta: { origin: "local", path: "skills/beta", contentHash: "b".repeat(64) },
    },
    profiles: { focus: ["alpha"] },
  })}\n`,
);
writeFileSync(join(host, ".local", "state.json"), `${JSON.stringify({ version: 1, disabledSkills: [], activeProfile: null, projectLinks: [], recentProjects: [] }, null, 2)}\n`);

// The host tracks a bare remote that is one commit ahead, so the launch-time
// store check has something to report and S has something to pull.
// The App's own sync commits through git too, so the identity goes on the process.
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });
const gitEnv = { ...process.env };
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
};
const remote = join(root, "remote.git");
const publisher = join(root, "publisher");
writeFileSync(join(host, ".gitignore"), ".local/\n");
git(host, "init", "-q", "-b", "main");
git(host, "add", ".");
git(host, "commit", "-qm", "init");
git(root, "init", "-q", "--bare", "-b", "main", remote);
git(host, "remote", "add", "origin", remote);
git(host, "push", "-qu", "origin", "main");
git(root, "clone", "-q", remote, publisher);
writeFileSync(join(publisher, "README.md"), "# catalog\n");
git(publisher, "add", ".");
git(publisher, "commit", "-qm", "add readme");
git(publisher, "push", "-q");

process.env.HOME = home;
process.env.SLINKY_REPO = host;

const { act } = await import("react");
const { createTestRenderer } = await import("@opentui/core/testing");
const { createDefaultOpenTuiKeymap } = await import("@opentui/keymap/opentui");
const { KeymapProvider } = await import("@opentui/keymap/react");
const { createRoot } = await import("@opentui/react");
const { App } = await import("./app.tsx");
const { rendererOptions } = await import("./index.tsx");
const { runtime } = await import("./runtime.ts");

/** Stand in for the real service so tests never touch the host clipboard. */
const clipboard = {
  writeText: async () => ({ host: { status: "written" }, terminal: { status: "not-attempted", capability: "unknown" } }) as const,
};

/**
 * mockInput drives the real parser, so the resulting KeyEvent lands outside
 * React's act scope. Flush the state update it triggers before asserting.
 */
async function input(drive: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await drive();
  });
}

/**
 * Mount and let the post-mount work settle. App verifies vendor hashes from a
 * zero-delay timer, so that state update also has to land inside act.
 */
async function mount(props: Omit<AppProps, "clipboard"> = {}) {
  let root: ReturnType<typeof createRoot> | null = null;
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: true, configurable: true, writable: true });
  const setup = await createTestRenderer({
    ...rendererOptions,
    ...size,
    onDestroy() {
      root = null;
      Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { value: false, configurable: true, writable: true });
    },
  });
  const keymap = createDefaultOpenTuiKeymap(setup.renderer);
  root = createRoot(setup.renderer);
  act(() => {
    root?.render(
      <KeymapProvider keymap={keymap}>
        <App clipboard={clipboard} {...props} />
      </KeymapProvider>,
    );
  });
  await act(async () => {
    await Bun.sleep(10);
  });
  return setup;
}

let cwd: string;
beforeAll(() => {
  cwd = process.cwd();
  process.chdir(project);
});
afterAll(async () => {
  process.chdir(cwd);
  await runtime.dispose();
  rmSync(root, { recursive: true, force: true });
});

const size = { width: 120, height: 30 } as const;

async function closeOverlay(setup: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await input(async () => {
    setup.mockInput.pressEscape();
    await Bun.sleep(60);
  });
}

function destroy(setup: Awaited<ReturnType<typeof mount>>): void {
  act(() => setup.renderer.destroy());
}

function deferredUpstream() {
  return Promise.withResolvers<RunResult<ReadonlyArray<UpstreamStatus>>>();
}

test("mounts and renders the catalog chrome", async () => {
  const setup = await mount();
  try {
    const frame = await setup.waitForFrame((value) => value.includes("slinky"));
    expect(frame).toContain("slinky");
    expect(frame).toContain("AVAILABLE HERE");
    expect(frame).toContain("ALL SKILLS");
  } finally {
    destroy(setup);
  }
});

test("the all-skills view lists every indexed skill and previews its document", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));

    await input(() => setup.mockInput.pressKey("2"));
    const listed = await setup.waitForFrame((value) => value.includes("alpha") && value.includes("beta"));
    expect(listed).toContain("alpha");
    expect(listed).toContain("beta");

    // The preview pane renders the selected skill's SKILL.md through <markdown>.
    const preview = await setup.waitForFrame((value) => value.includes("Usage"));
    expect(preview).toContain("Usage");
  } finally {
    destroy(setup);
  }
});

test("the to-adopt view surfaces foreign global skills and their adoption action", async () => {
  const foreign = join(home, ".claude", "skills", "foreign-skill");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "SKILL.md"), "---\nname: foreign-skill\ndescription: A foreign fixture skill.\n---\n\n# Foreign\n");
  const setup = await mount();
  try {
    const chrome = await setup.waitForFrame((value) => value.includes("TO ADOPT"));
    expect(chrome).toContain("TO ADOPT");

    await input(() => setup.mockInput.pressKey("3"));
    const listed = await setup.waitForFrame((value) => value.includes("foreign-skill") && value.includes("~/.claude"));
    expect(listed).toContain("foreign-skill");

    await input(() => setup.mockInput.pressKey("i"));
    const detail = await setup.waitForFrame((value) => value.includes("outside the catalog"));
    expect(detail).toContain("unknown source");
    await closeOverlay(setup);

    await input(() => setup.mockInput.pressKey("a"));
    const adopt = await setup.waitForFrame((value) => value.includes("Adopt foreign-skill"));
    expect(adopt).toContain("vendor/_unknown/foreign-skill");

    await input(() => setup.mockInput.pressKey("j"));
    const local = await setup.waitForFrame((value) => value.includes("skills/foreign-skill") && !value.includes("vendor/_unknown/foreign-skill"));
    expect(local).toContain("treat this as a skill you maintain");
  } finally {
    destroy(setup);
    rmSync(foreign, { recursive: true, force: true });
  }
});

test("? opens help and esc closes it", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));

    await input(() => setup.mockInput.pressKey("?"));
    const help = await setup.waitForFrame((value) => value.includes("focus the previous or next panel"));
    expect(help).toContain("Help");

    await input(async () => {
      setup.mockInput.pressEscape();
      // A lone ESC is a sequence prefix; the parser holds it until it can rule
      // out a longer escape sequence.
      await Bun.sleep(60);
    });
    const closed = await setup.waitForFrame((value) => !value.includes("focus the previous or next panel"));
    expect(closed).not.toContain("focus the previous or next panel");
  } finally {
    destroy(setup);
  }
});

test("overlays are exclusive and render the payload captured when opened", async () => {
  const gamma = join(host, "skills", "gamma");
  mkdirSync(gamma, { recursive: true });
  writeFileSync(join(gamma, "SKILL.md"), "---\nname: gamma\ndescription: gamma unindexed fixture skill.\n---\n\n# gamma\n");
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));

    await input(() => setup.mockInput.pressKey("i"));
    const detail = await setup.waitForFrame((value) => value.includes("gamma unindexed fixture skill."));
    expect(detail).toContain("gamma");
    expect(detail).toContain("unindexed");

    // List bindings are inactive while an overlay owns the interaction state.
    await input(() => setup.mockInput.pressKey("p"));
    expect(await setup.waitForFrame((value) => value.includes("gamma unindexed fixture skill."))).not.toContain("Applying follows it exactly");
    await closeOverlay(setup);

    await input(() => setup.mockInput.pressKey("a"));
    const index = await setup.waitForFrame((value) => value.includes("Index gamma"));
    expect(index).toContain("source: skills/gamma");
    await closeOverlay(setup);

    // gamma -> "local" heading -> alpha
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressKey("j"));

    await input(() => setup.mockInput.pressKey("d"));
    const diff = await setup.waitForFrame((value) => value.includes("Diff alpha"));
    expect(diff).toContain("local skill: lives in the repo, nothing to diff");
    await closeOverlay(setup);

    await input(() => setup.mockInput.pressKey("l", { shift: true }));
    const link = await setup.waitForFrame((value) => value.includes("Link alpha"));
    expect(link).toContain("[x] hide from git");
    await closeOverlay(setup);

    await input(() => setup.mockInput.pressKey("p"));
    const profiles = await setup.waitForFrame((value) => value.includes("Applying follows it exactly"));
    expect(profiles).toContain("focus");
    await closeOverlay(setup);
    expect(await setup.waitForFrame((value) => !value.includes("Applying follows it exactly"))).toContain("alpha");
  } finally {
    destroy(setup);
    rmSync(gamma, { recursive: true, force: true });
  }
});

test("an open modal dims the view behind it", async () => {
  const setup = await mount();
  // The header sits above every modal, so its colour shows the backdrop alone.
  const header = () => {
    const span = setup.captureSpans().lines[0]?.spans.find((candidate) => candidate.text.includes("slinky"));
    if (!span) throw new Error("header span not found");
    return span;
  };
  const distance = (span: ReturnType<typeof header>) => Math.hypot(span.fg.r - span.bg.r, span.fg.g - span.bg.g, span.fg.b - span.bg.b);
  try {
    await setup.renderOnce();
    const open = distance(header());

    await input(() => setup.mockInput.pressKey("p"));
    await setup.waitForFrame((value) => value.includes("Applying follows it exactly"));
    const dimmed = distance(header());
    await closeOverlay(setup);
    await setup.renderOnce();

    expect(dimmed).toBeLessThan(open * 0.6);
    expect(distance(header())).toBeCloseTo(open, 5);
  } finally {
    destroy(setup);
  }
});

test("profiles can be created, edited, renamed, and deleted from the profiles modal", async () => {
  const manifestPath = join(host, "skills.manifest.json");
  const original = readFileSync(manifestPath);
  const profiles = () => JSON.parse(readFileSync(manifestPath, "utf8")).profiles;
  const setup = await mount();
  const press = async (key: string) => {
    await input(async () => {
      setup.mockInput.pressKey(key);
      await Bun.sleep(30);
    });
  };
  try {
    await press("p");
    await setup.waitForFrame((value) => value.includes("Applying follows it exactly"));

    await press("n");
    await setup.waitForFrame((value) => value.includes("New profile"));
    await input(async () => {
      await setup.mockInput.typeText("work");
      setup.mockInput.pressEnter();
      await Bun.sleep(30);
    });
    expect(await setup.waitForFrame((value) => value.includes("Applying follows it exactly") && value.includes("work"))).toContain("2/2");
    expect(profiles().work).toEqual(["alpha", "beta"]);

    await press("e");
    await setup.waitForFrame((value) => value.includes("Edit work"));
    await press(" ");
    await input(async () => {
      setup.mockInput.pressEnter();
      await Bun.sleep(30);
    });
    await setup.waitForFrame((value) => value.includes("Applying follows it exactly"));
    expect(profiles().work).toEqual(["beta"]);

    await press("r");
    await setup.waitForFrame((value) => value.includes("Rename work"));
    await input(async () => {
      await setup.mockInput.typeText("-2");
      setup.mockInput.pressEnter();
      await Bun.sleep(30);
    });
    await setup.waitForFrame((value) => value.includes("work-2"));
    expect(Object.keys(profiles())).toEqual(["focus", "work-2"]);

    await press("d");
    await setup.waitForFrame((value) => value.includes("Delete work-2?"));
    await press("y");
    expect(Object.keys(profiles())).toEqual(["focus"]);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("profile work-2 deleted");
    expect(frame).toMatch(/Profiles +1\/1/);
  } finally {
    destroy(setup);
    writeFileSync(manifestPath, original);
  }
});

test("a stale upstream check cannot overwrite a newer result", async () => {
  const requests = [deferredUpstream(), deferredUpstream()];
  const signals: AbortSignal[] = [];
  let requestIndex = 0;
  const setup = await mount({
    checkForUpstream: (_manifest, signal) => {
      signals.push(signal);
      return requests[requestIndex++]!.promise;
    },
  });
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await input(() => setup.mockInput.pressKey("u"));
    await input(() => setup.mockInput.pressKey("u"));
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      requests[1]!.resolve({ ok: true, value: [{ name: "alpha", state: "update" }] });
      await Bun.sleep(0);
    });
    const updated = await setup.waitForFrame((value) => value.includes("upstream: 1 update(s), 0 gone"));
    expect(updated).not.toContain("upstream: 0 update(s), 1 gone");

    await act(async () => {
      requests[0]!.resolve({ ok: true, value: [{ name: "alpha", state: "gone" }] });
      await Bun.sleep(10);
    });
    expect(setup.captureCharFrame()).toContain("upstream: 1 update(s), 0 gone");
  } finally {
    destroy(setup);
  }
});

test("unmount aborts an in-flight upstream check", async () => {
  const request = deferredUpstream();
  let signal: AbortSignal | undefined;
  const setup = await mount({
    checkForUpstream: (_manifest, currentSignal) => {
      signal = currentSignal;
      return request.promise;
    },
  });
  await setup.waitForFrame((value) => value.includes("slinky"));
  await input(() => setup.mockInput.pressKey("u"));
  expect(signal?.aborted).toBe(false);

  destroy(setup);
  expect(signal?.aborted).toBe(true);
  request.resolve({ ok: true, value: [{ name: "alpha", state: "gone" }] });
  await Bun.sleep(10);
  expect(setup.renderer.isDestroyed).toBe(true);
});

test("catalog refresh aborts and invalidates an in-flight upstream check", async () => {
  const request = deferredUpstream();
  let signal: AbortSignal | undefined;
  const setup = await mount({
    checkForUpstream: (_manifest, currentSignal) => {
      signal = currentSignal;
      return request.promise;
    },
  });
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("u"));
    expect(signal?.aborted).toBe(false);

    await input(() => setup.mockInput.pressKey("r"));
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      request.resolve({ ok: true, value: [{ name: "alpha", state: "gone" }] });
      await Bun.sleep(10);
    });
    expect(setup.captureCharFrame()).not.toContain("upstream: 0 update(s), 1 gone");
  } finally {
    destroy(setup);
  }
});

test("clicking a pane does not hand key bindings to a focused renderable", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await setup.waitForFrame((value) => value.includes("alpha"));

    // Inside the document pane, whose ScrollBox is focusable by default.
    await input(() => setup.mockMouse.click(90, 10));

    // With autofocus on, the ScrollBox would take focus here and then apply its
    // own arrow/page/home bindings on top of App's, scrolling twice per press.
    expect(setup.renderer.currentFocusedRenderable).toBeNull();
  } finally {
    destroy(setup);
  }
});

test("A cycles this machine's invocation for the selected skill", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await input(() => setup.mockInput.pressKey("/"));
    await input(() => setup.mockInput.typeText("alpha"));
    await input(() => setup.mockInput.pressEnter());
    await input(() => setup.mockInput.pressKey("a", { shift: true }));
    expect(await setup.waitForFrame((value) => value.includes("autoinvoke off for this machine"))).toContain("autoinvoke off for this machine");
    expect(JSON.parse(readFileSync(join(host, ".local/state.json"), "utf8")).opencode.autoinvoke.alpha).toBe(false);
    await input(() => setup.mockInput.pressKey("a", { shift: true }));
    expect(await setup.waitForFrame((value) => value.includes("autoinvoke on for this machine"))).toContain("autoinvoke on for this machine");
    expect(JSON.parse(readFileSync(join(host, ".local/state.json"), "utf8")).opencode.autoinvoke.alpha).toBe(true);
    await input(() => setup.mockInput.pressKey("a", { shift: true }));
    await setup.waitForFrame((value) => value.includes("autoinvoke inherit for this machine"));
    expect(JSON.parse(readFileSync(join(host, ".local/state.json"), "utf8")).opencode.autoinvoke.alpha).toBeUndefined();
    expect(readFileSync(join(host, "skills/alpha/SKILL.md"), "utf8")).not.toContain("opencode/autoinvoke");
  } finally {
    destroy(setup);
  }
});

async function openLinkForm(setup: Awaited<ReturnType<typeof mount>>, skill: string, prepare?: () => Promise<void>) {
  await setup.waitForFrame((value) => value.includes("slinky"));
  await input(() => setup.mockInput.pressKey("2"));
  await input(() => setup.mockInput.pressKey("/"));
  await input(() => setup.mockInput.typeText(skill));
  await input(() => setup.mockInput.pressEnter());
  await prepare?.();
  await input(() => setup.mockInput.pressKey("l", { shift: true }));
  return setup.waitForFrame((value) => value.includes(`Link ${skill}`));
}

test("L links a skill into the working directory's git project from one form", async () => {
  const statePath = join(host, ".local", "state.json");
  const savedState = readFileSync(statePath, "utf8");
  mkdirSync(join(project, ".git", "info"), { recursive: true });
  const setup = await mount();
  try {
    const form = await openLinkForm(setup, "alpha");
    // The git project around cwd, truncated from the left so its name stays visible.
    expect(form).toMatch(/\(\*\) this project +\S*\/project +│/);
    // alpha is already on, so the global target is shown but unavailable.
    expect(form).toContain("( ) global          already on");
    expect(form).toContain("(*) copy");
    expect(form).toContain("[x] hide from git");

    // tab skips the unavailable global row: project -> copy -> symlink.
    await input(() => setup.mockInput.pressTab());
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressKey(" "));
    expect(await setup.waitForFrame((value) => value.includes("(*) symlink"))).toContain("( ) copy");

    // symlink -> hide from git -> .claude/skills, then back up and untick hide from git.
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressTab({ shift: true }));
    await input(() => setup.mockInput.pressKey(" "));
    const ready = await setup.waitForFrame((value) => value.includes("[ ] hide from git"));
    expect(ready).toContain("[x] .claude/skills");

    await input(() => setup.mockInput.pressEnter());
    await setup.waitForFrame((value) => value.includes("linked alpha (symlink) into"));
    expect(lstatSync(join(project, ".agents", "skills", "alpha")).isSymbolicLink()).toBe(true);
    const links = JSON.parse(readFileSync(statePath, "utf8")).projectLinks;
    expect(links).toEqual([expect.objectContaining({ skill: "alpha", mode: "symlink", excludedTargets: [] })]);
  } finally {
    destroy(setup);
    rmSync(join(project, ".agents"), { recursive: true, force: true });
    rmSync(join(project, ".git"), { recursive: true, force: true });
    writeFileSync(statePath, savedState);
  }
});

test("L turns a skill on globally when there is no git project here", async () => {
  const statePath = join(host, ".local", "state.json");
  const savedState = readFileSync(statePath, "utf8");
  const setup = await mount();
  try {
    const form = await openLinkForm(setup, "beta", async () => {
      await input(() => setup.mockInput.pressKey(" "));
      await setup.waitForFrame((value) => value.includes("disabled beta"));
    });
    expect(form).toContain("( ) this project    not inside a git repository");
    expect(form).toContain("(*) global");
    // Mode and options only apply to a project link.
    expect(form).toContain("mode  project only");
    expect(form).toContain("enter turn on");

    await input(() => setup.mockInput.pressEnter());
    await setup.waitForFrame((value) => value.includes("enabled beta globally"));
    expect(JSON.parse(readFileSync(statePath, "utf8")).selection.disabledSkills).not.toContain("beta");
    expect(lstatSync(join(home, ".agents", "skills", "beta")).isSymbolicLink()).toBe(true);
  } finally {
    destroy(setup);
    writeFileSync(statePath, savedState);
  }
});

test("/ filters the catalog down to matching skills", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await setup.waitForFrame((value) => value.includes("beta"));

    await input(() => setup.mockInput.pressKey("/"));
    await input(() => setup.mockInput.typeText("alph"));

    const filtered = await setup.waitForFrame((value) => value.includes("1 match"));
    expect(filtered).toContain("alpha");
    expect(filtered).not.toContain("beta");
  } finally {
    destroy(setup);
  }
});

test("Ctrl+C does not quit while filter input is active", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await input(() => setup.mockInput.pressKey("/"));
    await input(() => setup.mockInput.typeText("alph"));
    await setup.waitForFrame((value) => value.includes("1 match"));

    await input(() => setup.mockInput.pressCtrlC());

    expect(setup.renderer.isDestroyed).toBe(false);
    expect(await setup.waitForFrame((value) => value.includes("1 match"))).toContain("alpha");
  } finally {
    destroy(setup);
  }
});

test("keymap routes list movement and the gg sequence", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressKey("i"));
    expect(await setup.waitForFrame((value) => value.includes("beta fixture skill."))).toContain("beta fixture skill.");

    await input(async () => {
      setup.mockInput.pressEscape();
      await Bun.sleep(60);
    });
    await setup.waitForFrame((value) => !value.includes("beta fixture skill."));
    await input(async () => {
      setup.mockInput.pressKey("g");
      await Bun.sleep(550);
    });
    await input(() => setup.mockInput.pressKey("i"));
    expect(await setup.waitForFrame((value) => value.includes("beta fixture skill."))).toContain("beta fixture skill.");
    await input(async () => {
      setup.mockInput.pressEscape();
      await Bun.sleep(60);
    });
    await setup.waitForFrame((value) => !value.includes("beta fixture skill."));
    await input(() => {
      setup.mockInput.pressKey("g");
      setup.mockInput.pressKey("j");
    });
    await input(() => setup.mockInput.pressKey("i"));
    expect(await setup.waitForFrame((value) => value.includes("beta fixture skill."))).toContain("beta fixture skill.");
    await input(async () => {
      setup.mockInput.pressEscape();
      await Bun.sleep(60);
    });
    await setup.waitForFrame((value) => !value.includes("beta fixture skill."));
    // gg lands on the group heading; the first skill is one row below.
    await input(() => {
      setup.mockInput.pressKey("g");
      setup.mockInput.pressKey("g");
    });
    await input(() => setup.mockInput.pressKey("j"));
    await input(() => setup.mockInput.pressKey("i"));
    expect(await setup.waitForFrame((value) => value.includes("alpha fixture skill."))).toContain("alpha fixture skill.");
  } finally {
    destroy(setup);
  }
});

test("groups fold from their heading and space toggles the whole set", async () => {
  const setup = await mount();
  try {
    await setup.waitForFrame((value) => value.includes("slinky"));
    await input(() => setup.mockInput.pressKey("2"));
    await setup.waitForFrame((value) => value.includes("▾ local"));

    // h from a skill jumps to its heading; z folds it and the skills disappear.
    await input(() => setup.mockInput.pressKey("h"));
    await input(() => setup.mockInput.pressKey("z"));
    const folded = await setup.waitForFrame((value) => value.includes("▸ local"));
    expect(folded).not.toContain("alpha");

    // l on a folded heading opens it again without leaving the pane.
    await input(() => setup.mockInput.pressKey("l"));
    expect(await setup.waitForFrame((value) => value.includes("▾ local"))).toContain("alpha");

    // space on the heading disables every skill in the group.
    await input(() => setup.mockInput.pressKey(" "));
    const off = await setup.waitForFrame((value) => value.includes("disabled local"));
    expect(off).toContain("0/2");
    await input(() => setup.mockInput.pressKey(" "));
    expect(await setup.waitForFrame((value) => value.includes("enabled local"))).toContain("2/2");
  } finally {
    destroy(setup);
  }
});

test("launch reports unpulled store commits and S syncs them down", async () => {
  const setup = await mount();
  try {
    // The store check and the sync resolve outside act; poll inside act so
    // their state updates are flushed, however long git takes under load.
    const settleUntil = async (predicate: (frame: string) => boolean) => {
      const deadline = Date.now() + 4_000; // under bun's 5s test timeout, so a failure shows the frame
      while (!predicate(setup.captureCharFrame())) {
        if (Date.now() > deadline) throw new Error(`timed out; last frame:\n${setup.captureCharFrame()}`);
        await act(() => Bun.sleep(50));
      }
      return setup.captureCharFrame();
    };
    const behind = await settleUntil((value) => value.includes("⇣ 1 to pull"));
    expect(behind).toContain("S sync");

    await input(() => setup.mockInput.pressKey("S"));
    const done = await settleUntil((value) => value.includes("Sync") && (value.includes("done") || value.includes("failed")));
    expect(done).not.toContain("failed");
    expect(done).toContain("esc close");

    // The log is longer than the modal: g jumps to the top, G back to the tail.
    await input(() => setup.mockInput.pressKey("g"));
    expect(await setup.waitForFrame((value) => value.includes("done · 1-"))).toContain("SAVE");
    await input(() => setup.mockInput.pressKey("G"));
    expect(await setup.waitForFrame((value) => !value.includes("done · 1-"))).toContain("RESTORE");
    await closeOverlay(setup);

    expect(await settleUntil((value) => !value.includes("to pull"))).not.toContain("⇣");
    expect(Bun.spawnSync(["git", "rev-list", "--count", "HEAD..origin/main"], { cwd: host }).stdout.toString().trim()).toBe("0");
  } finally {
    destroy(setup);
  }
});

/** A leader config plus an `ssh` that runs the remote command locally, for the fleet tests. */
function fleetHarness(fleet: ReadonlyArray<{ name: string; ssh: string; command?: string }>) {
  const configPath = join(home, ".config", "slinky", "config.json");
  mkdirSync(join(home, ".config", "slinky"), { recursive: true });
  const config = fleet.length > 0 ? { version: 1, host, fleet } : { version: 1, host };
  writeFileSync(configPath, `${JSON.stringify(config)}\n`);
  const bin = join(root, "bin-ssh");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec sh -c "$1"\n`, { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  return {
    config: () => JSON.parse(readFileSync(configPath, "utf8")),
    writeConfig: (next: SlinkyConfig) => writeFileSync(configPath, `${JSON.stringify(next)}\n`),
    restore: () => {
      process.env.PATH = originalPath;
      rmSync(configPath, { force: true });
    },
  };
}

test("m registers, checks, edits, and removes followers", async () => {
  const harness = fleetHarness([]);
  const setup = await mount();
  const press = async (key: string) => {
    await input(async () => {
      setup.mockInput.pressKey(key);
      await Bun.sleep(30);
    });
  };
  const type = async (text: string) => {
    await input(async () => {
      await setup.mockInput.typeText(text);
      await Bun.sleep(30);
    });
  };
  try {
    await press("m");
    await setup.waitForFrame((value) => value.includes("no followers yet"));

    await press("n");
    await setup.waitForFrame((value) => value.includes("Add follower"));
    await type("box");
    await input(async () => {
      setup.mockInput.pressTab();
      await Bun.sleep(30);
    });
    await type("box.local");
    await input(async () => {
      setup.mockInput.pressTab();
      await Bun.sleep(30);
    });
    await type("echo slinky 1.2.3 #");
    await input(async () => {
      setup.mockInput.pressEnter();
      await Bun.sleep(30);
    });
    expect(await setup.waitForFrame((value) => value.includes("Fleet") && value.includes("box.local"))).toContain("added follower box");
    expect(harness.config().fleet).toEqual([{ name: "box", ssh: "box.local", command: "echo slinky 1.2.3 #" }]);

    await press("c");
    const deadline = Date.now() + 4_000;
    while (!setup.captureCharFrame().includes("ok 1.2.3")) {
      if (Date.now() > deadline) throw new Error(`check never finished:\n${setup.captureCharFrame()}`);
      await act(() => Bun.sleep(50));
    }

    // The form has no upgrade field, so saving it must keep the one set with `fleet add --upgrade`.
    const upgrade = "npm install -g @gcavanunez/slinky@{version}";
    harness.writeConfig({ ...harness.config(), fleet: [{ ...harness.config().fleet[0], upgrade }] });
    await press("e");
    await setup.waitForFrame((value) => value.includes("Edit box"));
    await input(async () => {
      setup.mockInput.pressTab();
      await Bun.sleep(30);
    });
    await type("x");
    await input(async () => {
      setup.mockInput.pressEnter();
      await Bun.sleep(30);
    });
    await setup.waitForFrame((value) => value.includes("box.localx"));
    expect(harness.config().fleet).toEqual([{ name: "box", ssh: "box.localx", command: "echo slinky 1.2.3 #", upgrade }]);

    await press("d");
    await setup.waitForFrame((value) => value.includes("Remove box?"));
    await press("y");
    await setup.waitForFrame((value) => value.includes("no followers yet"));
    expect(harness.config()).not.toHaveProperty("fleet");
  } finally {
    destroy(setup);
    harness.restore();
  }
});

test("on a leader, S syncs this machine and then every follower", async () => {
  const harness = fleetHarness([{ name: "box", ssh: "box.local", command: "echo follower-reached #" }]);
  const setup = await mount();
  try {
    await input(() => setup.mockInput.pressKey("S"));
    const deadline = Date.now() + 4_000;
    while (!/Fleet sync.*(done|failed)/.test(setup.captureCharFrame())) {
      if (Date.now() > deadline) throw new Error(`fleet sync never finished:\n${setup.captureCharFrame()}`);
      await act(() => Bun.sleep(50));
    }
    const frame = setup.captureCharFrame();
    expect(frame).toContain("done");
    expect(frame).toContain("box  ok  box.local");
    expect(frame).toContain("follower-reached");
    expect(frame).toContain("1 follower(s) synced");
  } finally {
    destroy(setup);
    harness.restore();
  }
});
