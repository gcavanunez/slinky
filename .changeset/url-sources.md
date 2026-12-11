---
"@gcavanunez/slinky": minor
---

Vendor skills published on a website: `slinky skills add <url-to-SKILL.md>` downloads the skill and the files its `SKILL.md` links to, and records a new `url` upstream (`--owner` picks the vendor directory, defaulting to the site's name). `update --check` compares the downloaded files with the baseline, and `update` fetches new versions for the usual review. `update` also reconciles when nothing changed, so skills it installed that are off on this machine are removed. A manifest containing a `url` upstream needs this release; upgrade every machine before syncing one.
