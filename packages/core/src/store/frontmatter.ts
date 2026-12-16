/** Flat `key: value` frontmatter; deliberately not YAML. */
import { baseName, type ScribeFs } from "../platform/fs.ts";

export interface FrontmatterDoc {
  data: Record<string, string>;
  body: string;
}

const FENCE = "---";

export function parseFrontmatter(content: string): FrontmatterDoc {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== FENCE) {
    return { data: {}, body: content };
  }

  const data: Record<string, string> = {};
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === FENCE) {
      end = i;
      break;
    }
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (key !== "") data[key] = value;
    }
  }

  // Preserve malformed content as body when the closing fence is missing.
  if (end === -1) {
    return { data: {}, body: content };
  }

  return { data, body: lines.slice(end + 1).join("\n") };
}

export function serializeFrontmatter(data: Record<string, string>, body: string): string {
  const lines = [FENCE];
  for (const [key, value] of Object.entries(data)) {
    // Flat frontmatter has no multiline syntax. Collapse line breaks so a
    // model/user value cannot inject fields or an early closing fence.
    const flatValue = value.replace(/\r\n?|\n/g, " ").trim();
    lines.push(`${key}: ${flatValue}`);
  }
  lines.push(FENCE, "");
  return lines.join("\n") + body.replace(/^\n+/, "");
}

/**
 * Read a file, transform its frontmatter and body, and write it back — only
 * if nothing changed it in between (a `ConflictError` otherwise). Returns
 * what was written and its new version.
 */
export async function updateFrontmatterFile(
  fs: ScribeFs,
  path: string,
  update: (data: Record<string, string>, body: string) => FrontmatterDoc,
): Promise<FrontmatterDoc & { version: string }> {
  const current = await fs.readText(path);
  if (!current) throw new Error(`${baseName(path)} doesn't exist`);
  const { data, body } = parseFrontmatter(current.text);
  const next = update(data, body);
  const version = await fs.writeText(path, serializeFrontmatter(next.data, next.body), { expected: current.version });
  return { ...next, version };
}
