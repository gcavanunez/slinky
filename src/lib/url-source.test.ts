import { describe, expect, test } from "bun:test";
import { isSkillUrl, linkedFiles, ownerFromUrl, skillNameOf } from "./url-source.ts";

describe("url sources", () => {
  test("recognize SKILL.md URLs and leave repository sources to skills.sh", () => {
    expect(isSkillUrl("https://skills.kitlangton.com/skills/effect/SKILL.md")).toBe(true);
    expect(isSkillUrl("https://github.com/kitlangton/skills")).toBe(false);
    expect(isSkillUrl("kitlangton/skills")).toBe(false);
    expect(isSkillUrl("file:///tmp/SKILL.md")).toBe(false);
  });

  test("find the relative files a SKILL.md links to, and nothing else", () => {
    const markdown = [
      "Read [Schema](SCHEMA.md) and [caching](./refs/CACHING.md#top).",
      "Docs: [site](https://effect.website), [root](/abs.md), [up](../secret.md), [self](SKILL.md), [dir](refs/).",
      "Project files are named in code spans, not linked: `AGENTS.md`.",
    ].join("\n");
    expect(linkedFiles(markdown)).toEqual(["SCHEMA.md", "refs/CACHING.md"]);
  });

  test("name a site's vendor directory after its domain", () => {
    expect(ownerFromUrl("https://skills.kitlangton.com/skills/swarm/SKILL.md")).toBe("kitlangton");
    expect(ownerFromUrl("https://example.org/SKILL.md")).toBe("example");
  });

  test("read the catalog name from frontmatter", () => {
    expect(skillNameOf('---\nname: "pr-brief"\ndescription: x\n---\n# body')).toBe("pr-brief");
    expect(skillNameOf("# no frontmatter")).toBeUndefined();
    expect(skillNameOf("---\nname: ../escape\n---\n")).toBeUndefined();
  });
});
