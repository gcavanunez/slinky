import { describe, expect, test } from "bun:test";
import { compareVersions, parseSlinkyVersion, upgradeCommand } from "./fleet.ts";

describe("follower versions", () => {
  test("reads the version a release build or a checkout prints", () => {
    expect(parseSlinkyVersion("0.9.0\n")).toBe("0.9.0");
    expect(parseSlinkyVersion("slinky 0.9.0\n")).toBe("0.9.0");
    expect(parseSlinkyVersion("Reshimming mise...\nslinky 1.2.3-next.1\n")).toBe("1.2.3-next.1");
    expect(parseSlinkyVersion("zsh: command not found: slinky\n")).toBeUndefined();
    expect(parseSlinkyVersion("")).toBeUndefined();
  });

  test("orders versions by number, a pre-release before its release", () => {
    expect(compareVersions("0.9.0", "0.9.0")).toBe(0);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("0.8.9", "0.9.0")).toBe(-1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
  });

  test("fills the leader's version into a follower's upgrade command", () => {
    const member = { name: "box", ssh: "box.local", upgrade: "npm install -g --prefix ~/.local @gcavanunez/slinky@{version}" };
    expect(upgradeCommand(member, "0.10.0")).toBe("npm install -g --prefix ~/.local @gcavanunez/slinky@0.10.0");
    expect(upgradeCommand({ name: "box", ssh: "box.local" }, "0.10.0")).toBeUndefined();
  });
});
