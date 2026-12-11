import { baseName, dirName, joinPath, type ScribeFs } from "../platform/fs.ts";
import type { Campaign } from "./campaigns.ts";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter.ts";
import { slugify, uniqueName } from "./naming.ts";

export interface Character {
  name: string;
  className: string;
  description: string;
  /** Logical path in the campaigns store. The filename remains stable when the character is renamed. */
  path: string;
  /** The file's version when it was read, for edit conflict detection. */
  revision: string;
}

export interface CharacterInput {
  name: string;
  className: string;
  description: string;
}

const CHARACTERS_DIR = "characters";

function characterFromMarkdown(path: string, content: string, version: string): Character {
  const { data, body } = parseFrontmatter(content);
  return {
    name: data["name"] ?? baseName(path, ".md"),
    className: data["class"] ?? "",
    description: body.trim(),
    path,
    revision: version,
  };
}

/** The campaign folder must still be a real folder: a character never recreates a deleted campaign. */
async function assertCampaignFolder(fs: ScribeFs, campaign: Campaign): Promise<void> {
  const entries = await fs.list(dirName(campaign.dir)).catch(() => []);
  if (!entries.some((entry) => entry.name === baseName(campaign.dir) && entry.kind === "dir")) {
    throw new Error("Campaign folder is unavailable.");
  }
}

async function assertCharacterPath(fs: ScribeFs, campaign: Campaign, path: string): Promise<void> {
  if (dirName(path) !== joinPath(campaign.dir, CHARACTERS_DIR)) {
    throw new Error("Character does not belong to this campaign.");
  }
  await assertCampaignFolder(fs, campaign);
}

/** The file as it is now, refusing one that changed since `character` was read. */
async function readUnchanged(fs: ScribeFs, character: Character, action: string): Promise<{ text: string; version: string }> {
  const current = await fs.readText(character.path);
  if (current?.version !== character.revision) throw new Error(`Character changed on disk; reload before ${action}.`);
  return current;
}

export async function listCharacters(fs: ScribeFs, campaign: Campaign): Promise<Character[]> {
  const charactersDir = joinPath(campaign.dir, CHARACTERS_DIR);
  let entries;
  try {
    entries = await fs.list(charactersDir);
  } catch {
    return [];
  }
  const characters: Character[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
    const path = joinPath(charactersDir, entry.name);
    try {
      const read = await fs.readText(path);
      if (read) characters.push(characterFromMarkdown(path, read.text, read.version));
    } catch {
      // Keep readable characters when one entry fails.
    }
  }
  return characters.sort(
    (a, b) => a.name.localeCompare(b.name) || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
}

export async function createCharacter(fs: ScribeFs, campaign: Campaign, input: CharacterInput): Promise<Character> {
  await assertCampaignFolder(fs, campaign);
  const charactersDir = joinPath(campaign.dir, CHARACTERS_DIR);
  await fs.makeDir(charactersDir);
  const existing = (await fs.list(charactersDir)).map((entry) => entry.name);
  const base = slugify(input.name) || "character";
  const fileName = uniqueName(base, existing, { ext: ".md", separator: "-" });
  const path = joinPath(charactersDir, fileName);
  const content = serializeFrontmatter({ name: input.name, class: input.className }, `${input.description.trim()}\n`);
  const version = await fs.writeText(path, content, { expected: null });
  return characterFromMarkdown(path, content, version);
}

export async function updateCharacter(
  fs: ScribeFs,
  campaign: Campaign,
  character: Character,
  input: CharacterInput,
): Promise<Character> {
  await assertCharacterPath(fs, campaign, character.path);
  const current = await readUnchanged(fs, character, "saving");
  const { data } = parseFrontmatter(current.text);
  const content = serializeFrontmatter(
    { ...data, name: input.name, class: input.className },
    `${input.description.trim()}\n`,
  );
  const version = await fs.writeText(character.path, content, { expected: current.version });
  return characterFromMarkdown(character.path, content, version);
}

export async function trashCharacter(fs: ScribeFs, campaign: Campaign, character: Character): Promise<void> {
  await assertCharacterPath(fs, campaign, character.path);
  await readUnchanged(fs, character, "removing");
  const trashDir = joinPath(campaign.dir, ".scribe", "trash", CHARACTERS_DIR);
  await fs.makeDir(trashDir);
  const existing = (await fs.list(trashDir)).map((entry) => entry.name);
  const original = baseName(character.path);
  const stem = original.endsWith(".md") ? original.slice(0, -3) : original;
  const target = uniqueName(stem, existing, { ext: ".md", separator: "-" });
  await fs.move(character.path, joinPath(trashDir, target));
}
