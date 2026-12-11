import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { Effect, Schema } from "effect";
import { errorDetail, OperationFailed, PortableRelativePath } from "../domain/model.ts";

/**
 * Skills published as plain files on a website rather than in a repository:
 * a SKILL.md at a URL, plus the files it links to beside it (`[schema](SCHEMA.md)`).
 * Slinky fetches these itself, because skills.sh only downloads the SKILL.md.
 */

export type UrlSkillFetch =
  /** Every file of the skill, keyed by path relative to the SKILL.md directory (SKILL.md included). */
  { readonly kind: "found"; readonly files: ReadonlyMap<string, Buffer> } | { readonly kind: "gone"; readonly status: number };

interface Response {
  readonly status: number;
  readonly body: Buffer;
}

const isPortable = Schema.is(PortableRelativePath);

/** A SKILL.md URL is how Slinky recognizes this kind of source. */
export function isSkillUrl(source: string): boolean {
  try {
    const url = new URL(source);
    return (url.protocol === "https:" || url.protocol === "http:") && /\/SKILL\.md$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** Relative files a SKILL.md links to with Markdown links, e.g. `[schema](SCHEMA.md)`. */
export function linkedFiles(markdown: string): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const match of markdown.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const raw = (match[1] ?? "").split("#")[0]!.split("?")[0]!;
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("/")) continue;
    let target: string;
    try {
      target = posix.normalize(decodeURIComponent(raw).replace(/^\.\//, ""));
    } catch {
      continue;
    }
    if (target === "SKILL.md" || !/\.[A-Za-z0-9]+$/.test(target) || !isPortable(target)) continue;
    found.add(target);
  }
  return [...found].sort();
}

/** The frontmatter `name`, which becomes the catalog name. */
export function skillNameOf(markdown: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  const name = frontmatter === undefined ? undefined : /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(frontmatter)?.[1];
  return name !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : undefined;
}

/** Vendor directory owner for a site: `skills.kitlangton.com` -> `kitlangton`. */
export function ownerFromUrl(url: string): string {
  const labels = new URL(url).hostname.split(".").filter(Boolean);
  const label = labels.length >= 2 ? labels[labels.length - 2]! : (labels[0] ?? "web");
  return label.toLowerCase().replace(/[^a-z0-9-]/g, "-") || "web";
}

const looksLikeHtml = (body: Buffer): boolean => /^\s*<(?:!doctype html|html)/i.test(body.subarray(0, 256).toString("utf8"));

const get = (url: string) =>
  Effect.tryPromise({
    try: async (): Promise<Response> => {
      const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000), headers: { "user-agent": "slinky-skill-manager" } });
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    },
    catch: (error) => new OperationFailed({ message: `${url}: ${errorDetail(error)}` }),
  });

const ok = (response: Response, path: string): boolean => response.status >= 200 && response.status < 300 && !(looksLikeHtml(response.body) && !/\.html?$/i.test(path));
const missing = (response: Response): boolean => response.status === 404 || response.status === 410;

/**
 * Download a skill: its SKILL.md, the files recorded from the last vendoring,
 * and any new file the SKILL.md now links to. A recorded file that is gone
 * upstream is dropped; a linked file that does not exist is ignored, since
 * links can also point at the reader's own project.
 */
export const fetchUrlSkill = Effect.fn("UrlSource.fetch")(function* (url: string, recorded: ReadonlyArray<string> = []) {
  const main = yield* get(url);
  if (missing(main)) return { kind: "gone", status: main.status } satisfies UrlSkillFetch;
  if (!ok(main, "SKILL.md")) return yield* Effect.fail(new OperationFailed({ message: `${url}: HTTP ${main.status}` }));
  const text = main.body.toString("utf8");
  if (skillNameOf(text) === undefined) return yield* Effect.fail(new OperationFailed({ message: `${url}: not a SKILL.md (no frontmatter name)` }));

  const files = new Map<string, Buffer>([["SKILL.md", main.body]]);
  const known = new Set(recorded.filter((path) => path !== "SKILL.md"));
  const candidates = [...new Set([...known, ...linkedFiles(text)])].sort();
  const responses = yield* Effect.forEach(candidates, (path) => get(new URL(path, url).href).pipe(Effect.map((response) => [path, response] as const)), { concurrency: 4 });
  for (const [path, response] of responses) {
    if (ok(response, path)) files.set(path, response.body);
    else if (known.has(path) && !missing(response)) {
      return yield* Effect.fail(new OperationFailed({ message: `${new URL(path, url).href}: HTTP ${response.status}` }));
    }
  }
  return { kind: "found", files } satisfies UrlSkillFetch;
});

/** Replace a directory's contents with exactly these files. */
export function writeSkillFiles(dir: string, files: ReadonlyMap<string, Buffer>): void {
  rmSync(dir, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

/** Upstream `files` for a manifest entry: everything beside SKILL.md, sorted. */
export function companionFiles(files: Iterable<string>): ReadonlyArray<string> {
  return [...files].filter((path) => path !== "SKILL.md").sort();
}
