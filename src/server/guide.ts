// The Deployer's own guide for the Deploy Assistant (the `guide` verb): Markdown files in docs/guide/<id>.md.
// Line 1 is `# <Title>`, then a blank line, then a one-sentence summary paragraph (the list shows it), then the body.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface GuideTopic { id: string; title: string; summary: string }

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** Splits a guide file; null when it does not follow the format. */
export function parseGuide(id: string, text: string): GuideTopic | null {
  const m = /^# (.+?)\r?\n\r?\n([^\r\n]+)/.exec(text);
  return m ? { id, title: m[1]!.trim(), summary: m[2]!.trim() } : null;
}

/** Every topic of the directory, by id; a file that does not follow the format is listed with what could be read. */
export function listGuide(dir: string): GuideTopic[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".md") && ID.test(f.slice(0, -3))).sort().map((f) => {
    const id = f.slice(0, -3);
    return parseGuide(id, readFileSync(join(dir, f), "utf8")) ?? { id, title: id, summary: "" };
  });
}

/** One topic's text; null for an id that is not a topic. */
export function readGuide(dir: string, topic: string): string | null {
  if (!ID.test(topic)) return null;
  const file = join(dir, `${topic}.md`);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}
