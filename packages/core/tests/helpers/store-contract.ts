/**
 * The store's behavior, written against `ScribeFs` alone so it runs on any
 * backend: core runs it on the memory backend, the terminal app on its
 * filesystem backend. Raw reads and writes (an edit made outside Scribe, a
 * file the user dropped in) go through the same store the code under test
 * uses. Backend-specific cases (symlinks, FIFOs) live beside each backend.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConflictError, type ScribeFs, type Workspace } from "../../src/platform/fs.ts";
import { parseFrontmatter, serializeFrontmatter, updateFrontmatterFile } from "../../src/store/frontmatter.ts";
import {
  appendStorySoFar,
  claimSessionNumber,
  createCampaign,
  listCampaigns,
  loadCampaign,
  replaceStorySoFar,
  rereadCampaign,
  trashCampaign,
  updateCampaignDetails,
} from "../../src/store/campaigns.ts";
import { loadInstructions, loadOneshotInstructions, loadPromptOverride } from "../../src/store/instructions.ts";
import { createCharacter, listCharacters, trashCharacter, updateCharacter } from "../../src/store/characters.ts";
import { createSession, latestSession, listSessions, readSessionNotes, setSessionStatus, trashSession } from "../../src/store/sessions.ts";
import { chatLogPath, openChatLog } from "../../src/store/chat-log.ts";
import {
  findOneshot,
  listOneshots,
  readOneshotMap,
  saveOneshot,
  trashOneshot,
  unslugOneshot,
  writeOneshot,
  writeOneshotMap,
  writeOneshotPdf,
} from "../../src/store/oneshots.ts";
import { renderPlanPdf } from "../../src/pdf.ts";
import { bunMarkdown } from "./platform.ts";

export interface StoreFixture {
  workspace: Workspace;
  /** Put a prompt-override file where the workspace can read it; returns its reference. */
  placeOverride: (text: string) => Promise<string>;
  cleanup?: () => Promise<void>;
}

/** The file's text, failing the test when it isn't there. */
export async function textOf(fs: ScribeFs, path: string): Promise<string> {
  const read = await fs.readText(path);
  if (!read) throw new Error(`${path} doesn't exist`);
  return read.text;
}

/** Names in a folder, sorted. */
export async function namesIn(fs: ScribeFs, dir: string): Promise<string[]> {
  return (await fs.list(dir)).map((entry) => entry.name).sort();
}

export function describeStoreContract(backend: string, make: () => Promise<StoreFixture>): void {
  describe(`store on ${backend}`, () => {
    let workspace: Workspace;
    let placeOverride: StoreFixture["placeOverride"];
    let cleanup: (() => Promise<void>) | undefined;
    /** The campaigns store. */
    let fs: ScribeFs;
    let oneshots: ScribeFs;

    beforeEach(async () => {
      ({ workspace, placeOverride, cleanup } = await make());
      fs = workspace.campaigns;
      oneshots = workspace.oneshots;
    });

    afterEach(async () => {
      await cleanup?.();
    });

    describe("names already taken", () => {
      test("a campaign whose name differs only in letter case gets a folder of its own", async () => {
        await createCampaign(fs, { name: "Strahd", system: "", description: "first" });
        const second = await createCampaign(fs, { name: "strahd", system: "", description: "second" });
        expect([second.name, second.dir]).toEqual(["strahd", "strahd 2"]);
        expect((await listCampaigns(fs)).map((c) => c.description).sort()).toEqual(["first", "second"]);
      });

      test("campaigns and characters made at the same moment under one name are all kept", async () => {
        const made = await Promise.all(
          ["a", "b", "c"].map((description) => createCampaign(fs, { name: "Vale", system: "", description })),
        );
        expect(made.map((c) => c.dir).sort()).toEqual(["Vale", "Vale 2", "Vale 3"]);
        expect((await listCampaigns(fs)).map((c) => c.description).sort()).toEqual(["a", "b", "c"]);

        const campaign = made[0]!;
        const heroes = await Promise.all(
          ["a", "b", "c"].map((description) => createCharacter(fs, campaign, { name: "Mara", className: "", description })),
        );
        expect((await listCharacters(fs, campaign)).map((c) => c.description).sort()).toEqual(["a", "b", "c"]);
        // Each comes back with its own file's version, so it can be edited at once.
        for (const hero of heroes) await updateCharacter(fs, campaign, hero, { name: "Mara", className: "Bard", description: "" });
      });
    });

    describe("frontmatter", () => {
      test("updateFrontmatterFile reads, transforms, and writes back", async () => {
        const path = "doc.md";
        await fs.writeText(path, serializeFrontmatter({ name: "Strahd", status: "planning" }, "## Body\n\nhi\n"));

        const result = await updateFrontmatterFile(fs, path, (data, body) => ({
          data: { ...data, status: "ready" },
          body: body + "more\n",
        }));
        expect(result.data["status"]).toBe("ready");
        expect(result.data["name"]).toBe("Strahd");
        expect(result.body).toBe("## Body\n\nhi\nmore\n");
        expect(result.version).toBe((await fs.readText(path))!.version);

        const reparsed = parseFrontmatter(await textOf(fs, path));
        expect(reparsed.data["status"]).toBe("ready");
        expect(reparsed.data["name"]).toBe("Strahd");
        expect(reparsed.body).toBe("## Body\n\nhi\nmore\n");
      });

      test("updateFrontmatterFile on a missing file fails and creates nothing", async () => {
        await expect(updateFrontmatterFile(fs, "gone.md", (data, body) => ({ data, body }))).rejects.toThrow(
          "gone.md doesn't exist",
        );
        expect(await fs.readText("gone.md")).toBeNull();
      });
    });

    describe("user instructions", () => {
      test("missing instructions read as empty and are never created", async () => {
        expect(await loadInstructions(workspace.config)).toBe("");
        expect(await loadOneshotInstructions(workspace.config)).toBe("");
        // The whole point of the rework: no file is written, so nothing can go stale.
        expect(await workspace.config.list("")).toEqual([]);
      });

      test("reads existing instruction files verbatim, each mode its own", async () => {
        await workspace.config.writeText("instructions.md", "Always speak like a pirate.\n");
        await workspace.config.writeText("oneshot-instructions.md", "Prefer four-hour adventures.\n");
        expect(await loadInstructions(workspace.config)).toBe("Always speak like a pirate.\n");
        expect(await loadOneshotInstructions(workspace.config)).toBe("Prefer four-hour adventures.\n");
      });

      test("prompt override reads the file, or null when unset/missing/blank", async () => {
        const ref = await placeOverride("You are a minimal assistant.\n");
        expect(await loadPromptOverride(workspace, ref)).toBe("You are a minimal assistant.\n");

        expect(await loadPromptOverride(workspace, undefined)).toBeNull();
        expect(await loadPromptOverride(workspace, `${ref}.missing`)).toBeNull();
        expect(await loadPromptOverride(workspace, await placeOverride("   \n"))).toBeNull();
      });
    });

    describe("campaigns", () => {
      const input = { name: "Curse of Strahd", system: "D&D 5e", description: "Gothic horror." };

      test("createCampaign writes campaign.md with frontmatter and body", async () => {
        const campaign = await createCampaign(fs, input);
        expect(campaign.dir).toBe("Curse of Strahd");
        const raw = await textOf(fs, "Curse of Strahd/campaign.md");

        expect(raw).toContain("name: Curse of Strahd");
        expect(raw).toContain("system: D&D 5e");
        expect(raw).toContain("nextSession: 1");
        expect(raw).toContain("## Background");
        expect(raw).toContain("Gothic horror.");
        expect(raw).toContain("## The Story So Far");
        expect(campaign.nextSession).toBe(1);
        expect(await namesIn(fs, campaign.dir)).toEqual([".scribe", "campaign.md", "sessions"]);
      });

      test("duplicate names get a unique folder", async () => {
        await createCampaign(fs, input);
        const second = await createCampaign(fs, input);
        expect(second.dir).toBe("Curse of Strahd 2");
      });

      test("listCampaigns round-trips data and sections", async () => {
        await createCampaign(fs, input);
        await createCampaign(fs, { name: "ToA", system: "D&D 5e", description: "Dinosaurs." });

        const campaigns = await listCampaigns(fs);
        expect(campaigns).toHaveLength(2);
        const strahd = campaigns.find((c) => c.name === "Curse of Strahd")!;
        expect(strahd.system).toBe("D&D 5e");
        expect(strahd.description).toBe("Gothic horror.");
        expect(strahd.storySoFar).toBe("");
        expect(strahd.shortDescription).toBe("");
        expect(strahd.planningPreferences).toBe("");
        expect(strahd.nextSession).toBe(1);
      });

      test("loads legacy campaign files without the new optional sections", async () => {
        await fs.writeText(
          "Legacy/campaign.md",
          serializeFrontmatter(
            { name: "Legacy", system: "B/X", created: "2025-01-01", nextSession: "2" },
            "## Background\n\nAn old campaign.\n\n## The Story So Far\n\nThey entered the dungeon.\n",
          ),
        );

        const campaign = (await loadCampaign(fs, "Legacy"))!;
        expect(campaign.shortDescription).toBe("");
        expect(campaign.description).toBe("An old campaign.");
        expect(campaign.storySoFar).toBe("They entered the dungeon.");
        expect(campaign.planningPreferences).toBe("");
      });

      test("folders without campaign.md are ignored", async () => {
        await createCampaign(fs, input);
        await fs.writeText("random-file.txt", "hi");
        await fs.writeText("random-folder/x.txt", "hi");
        await fs.writeText(".hidden/campaign.md", serializeFrontmatter({ name: "Hidden" }, ""));
        expect(await listCampaigns(fs)).toHaveLength(1);
        expect(await loadCampaign(fs, "random-folder")).toBeNull();
      });

      test("claimSessionNumber moves the counter past the number, and touches nothing else", async () => {
        const campaign = await createCampaign(fs, input);
        expect(await claimSessionNumber(fs, campaign, 1)).toBe(1);
        expect(await claimSessionNumber(fs, campaign, 7)).toBe(7);
        expect(campaign.nextSession).toBe(8);
        const reloaded = await loadCampaign(fs, campaign.dir);
        expect(reloaded?.nextSession).toBe(8);
        expect(reloaded?.description).toBe("Gothic horror.");
      });

      test("appendStorySoFar appends to the summary and updates in-memory state", async () => {
        const campaign = await createCampaign(fs, input);
        await appendStorySoFar(fs, campaign, "The party met Strahd at the gates.");
        await appendStorySoFar(fs, campaign, "They escaped the manor alive.");

        const reloaded = (await loadCampaign(fs, campaign.dir))!;
        expect(reloaded.storySoFar).toContain("The party met Strahd at the gates.");
        expect(reloaded.storySoFar).toContain("They escaped the manor alive.");
        // both entries present in order, section preserved
        const idx1 = reloaded.storySoFar.indexOf("Strahd");
        const idx2 = reloaded.storySoFar.indexOf("escaped");
        expect(idx1).toBeGreaterThanOrEqual(0);
        expect(idx2).toBeGreaterThan(idx1);
        // background section untouched
        expect(reloaded.description).toBe("Gothic horror.");
        expect(campaign.storySoFar).toBe(reloaded.storySoFar);
      });

      test("appendStorySoFar inserts before a later H2 section", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        const { data } = parseFrontmatter(await textOf(fs, path));
        await fs.writeText(
          path,
          serializeFrontmatter(data, "## Background\n\nGothic horror.\n\n## The Story So Far\n\nOld event.\n\n## NPCs\n\nIreena.\n"),
        );

        await appendStorySoFar(fs, campaign, "New event.");

        const raw = await textOf(fs, path);
        expect(raw.indexOf("New event.")).toBeLessThan(raw.indexOf("## NPCs"));
        expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe("Old event.\n\nNew event.");
        expect(campaign.storySoFar).toBe("Old event.\n\nNew event.");
      });

      test("section headings match exactly while allowing trailing whitespace", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        const { data } = parseFrontmatter(await textOf(fs, path));
        await fs.writeText(
          path,
          serializeFrontmatter(
            data,
            "## The Story So Far Extended\n\nNot the story.\n\n## The Story So Far \t\n\nOld event.\n\n## Notes\n\nKeep me.\n",
          ),
        );

        expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe("Old event.");
        await appendStorySoFar(fs, campaign, "New event.");

        const raw = await textOf(fs, path);
        expect(raw).toContain("## The Story So Far Extended\n\nNot the story.");
        expect(raw).toContain("Old event.\n\nNew event.\n\n## Notes\n\nKeep me.");
      });

      test("appendStorySoFar synchronizes memory when it creates a missing section", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        const { data } = parseFrontmatter(await textOf(fs, path));
        await fs.writeText(path, serializeFrontmatter(data, "## Background\n\nGothic horror.\n"));

        await appendStorySoFar(fs, campaign, "The story begins.");

        expect(campaign.storySoFar).toBe("The story begins.");
        expect((await loadCampaign(fs, campaign.dir))?.storySoFar).toBe("The story begins.");
      });

      test("updates editable details and story while preserving unrelated sections", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        await fs.writeText(path, (await textOf(fs, path)).trimEnd() + "\n\n## Notes\n\nKeep me.\n");
        const expected = {
          name: campaign.name,
          system: campaign.system,
          shortDescription: campaign.shortDescription,
          description: campaign.description,
          planningPreferences: campaign.planningPreferences,
        };
        await updateCampaignDetails(
          fs,
          campaign,
          {
            name: "Barovia After Dark",
            system: "D&D 5e 2024",
            shortDescription: "Heroes trapped in the mists.",
            description: "### Premise\n\nGothic horror with doomed allies.",
            planningPreferences: "Favor difficult bargains.",
          },
          expected,
        );
        await replaceStorySoFar(fs, campaign, "### Arrival\n\nThe party reached Vallaki.", "");

        const reloaded = (await loadCampaign(fs, campaign.dir))!;
        expect(reloaded.name).toBe("Barovia After Dark");
        expect(reloaded.shortDescription).toBe("Heroes trapped in the mists.");
        expect(reloaded.description).toContain("### Premise");
        expect(reloaded.planningPreferences).toBe("Favor difficult bargains.");
        expect(reloaded.storySoFar).toContain("### Arrival");
        expect(await textOf(fs, path)).toContain("## Notes\n\nKeep me.");
      });

      test("refuses to overwrite campaign sections changed since editing began", async () => {
        const campaign = await createCampaign(fs, input);
        const stale = { name: campaign.name, system: campaign.system, shortDescription: "", description: campaign.description, planningPreferences: "" };
        await replaceStorySoFar(fs, campaign, "A newer event.", "");
        await expect(replaceStorySoFar(fs, campaign, "Stale replacement.", "")).rejects.toBeInstanceOf(ConflictError);
        await updateCampaignDetails(fs, campaign, { ...stale, description: "A newer background." }, stale);
        await expect(updateCampaignDetails(fs, campaign, stale, stale)).rejects.toBeInstanceOf(ConflictError);
      });

      test("an open campaign is read again into the same object, and a missing one says so", async () => {
        const campaign = await createCampaign(fs, input);
        const elsewhere = (await loadCampaign(fs, campaign.dir))!;
        await replaceStorySoFar(fs, elsewhere, "They reached Vallaki.", "");
        expect(campaign.storySoFar).toBe("");
        expect(await rereadCampaign(fs, campaign)).toBe(true);
        expect(campaign.storySoFar).toBe("They reached Vallaki.");
        await fs.remove(`${campaign.dir}/campaign.md`);
        expect(await rereadCampaign(fs, campaign)).toBe(false);
        expect(campaign.storySoFar).toBe("They reached Vallaki.");
      });

      test("a cover is kept in the frontmatter, and left alone by an edit that doesn't mention it", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        const { name, system, shortDescription, description, planningPreferences } = campaign;
        const details = { name, system, shortDescription, description, planningPreferences };
        expect(campaign.cover).toBe("");
        expect(await textOf(fs, path)).not.toContain("cover:");

        await updateCampaignDetails(fs, campaign, { ...details, cover: "sea dusk" }, { ...details, cover: "" });
        expect(campaign.cover).toBe("sea dusk");
        expect(await textOf(fs, path)).toContain("\ncover: sea dusk\n");

        await updateCampaignDetails(fs, campaign, { ...details, system: "OSE" }, details);
        expect((await loadCampaign(fs, campaign.dir))!).toMatchObject({ system: "OSE", cover: "sea dusk" });

        const now = { ...details, system: "OSE" };
        await expect(
          updateCampaignDetails(fs, campaign, { ...now, cover: "city moss" }, { ...now, cover: "" }),
        ).rejects.toBeInstanceOf(ConflictError);
        await updateCampaignDetails(fs, campaign, { ...now, cover: "" }, { ...now, cover: "sea dusk" });
        expect(await textOf(fs, path)).not.toContain("cover:");
      });

      test("rejects section-separator headings before changing files or in-memory campaign data", async () => {
        const campaign = await createCampaign(fs, input);
        const path = `${campaign.dir}/campaign.md`;
        const original = await textOf(fs, path);
        const baseline = { ...campaign };
        const content = "Opening\n\n## Session 1\n\nThe party arrived.";
        for (const invalid of [content, "  ## Session 1\n\nThe party arrived."]) {
          await expect(replaceStorySoFar(fs, campaign, invalid, "")).rejects.toThrow("Use ###");
          await expect(appendStorySoFar(fs, campaign, invalid)).rejects.toThrow("Use ###");
          for (const field of ["description", "shortDescription", "planningPreferences"] as const) {
            await expect(updateCampaignDetails(fs, campaign, { ...campaign, [field]: invalid }, campaign)).rejects.toThrow("Use ###");
          }
        }
        expect(await textOf(fs, path)).toBe(original);
        expect(campaign).toEqual(baseline);

        const accepted = content.replace("## Session", "### Session");
        await replaceStorySoFar(fs, campaign, accepted, "");
        await appendStorySoFar(fs, campaign, "### Session 2\n\nThey returned.");
        const details = { ...campaign, description: accepted, planningPreferences: accepted };
        await updateCampaignDetails(fs, campaign, details, campaign);
        await updateCampaignDetails(fs, campaign, { ...details, name: "Renamed" }, details);
        const reloaded = (await loadCampaign(fs, campaign.dir))!;
        expect(reloaded.description).toBe(accepted);
        expect(reloaded.planningPreferences).toBe(accepted);
        expect(reloaded.storySoFar).toBe(`${accepted}\n\n### Session 2\n\nThey returned.`);
        expect(reloaded.name).toBe("Renamed");
      });

      test("rejects ambiguous campaign backgrounds before creating a campaign folder", async () => {
        await expect(createCampaign(fs, { ...input, description: "## Premise\n\nA campaign." })).rejects.toThrow("Use ###");
        expect(await fs.list("")).toEqual([]);
      });

      test("a campaign named '..' stays inside the campaigns folder", async () => {
        const campaign = await createCampaign(fs, { name: "..", system: "5e", description: "" });
        expect(campaign.dir).toBe("Campaign");
        expect(await namesIn(fs, "")).toEqual(["Campaign"]);
      });

      test("trashCampaign takes everything in the campaign out of the list, and leaves the others", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        await createCampaign(fs, { name: "ToA", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "One");
        await openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "first plan" }]);
        await createCharacter(fs, campaign, { name: "Mara", className: "", description: "" });

        await trashCampaign(fs, campaign);
        expect((await listCampaigns(fs)).map((left) => left.name)).toEqual(["ToA"]);
        expect(await rereadCampaign(fs, campaign)).toBe(false);
        expect(await namesIn(fs, "")).toEqual([".scribe", "ToA"]);
        const trashed = ".scribe/trash/CoS";
        expect(await namesIn(fs, trashed)).toEqual([".scribe", "campaign.md", "characters", "sessions"]);
        expect(await textOf(fs, `.scribe/trash/${session.path}`)).toContain("One");
        expect(await textOf(fs, `${trashed}/.scribe/plan-session-001.jsonl`)).toContain("first plan");

        // Nothing still open can bring it back.
        await expect(createSession(fs, campaign, "Late")).rejects.toThrow();
        expect(await namesIn(fs, "")).toEqual([".scribe", "ToA"]);
      });

      test("a deleted campaign's name is free, and the trash keeps each one", async () => {
        for (const description of ["first", "second"]) {
          const campaign = await createCampaign(fs, { name: "CoS", system: "", description });
          expect(campaign.dir).toBe("CoS");
          await trashCampaign(fs, campaign);
        }
        expect(await textOf(fs, ".scribe/trash/CoS/campaign.md")).toContain("first");
        expect(await textOf(fs, ".scribe/trash/CoS-2/campaign.md")).toContain("second");
      });

      test("trashing a campaign that has gone is refused", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "", description: "" });
        await trashCampaign(fs, campaign);
        await expect(trashCampaign(fs, campaign)).rejects.toBeInstanceOf(ConflictError);
        expect(await namesIn(fs, ".scribe/trash")).toEqual(["CoS"]);
      });
    });

    describe("characters", () => {
      test("creates, lists, updates, and trashes markdown character records", async () => {
        const campaign = await createCampaign(fs, { name: "Company", system: "Shadowdark", description: "" });
        const first = await createCharacter(fs, campaign, {
          name: "Mara",
          className: "Fighter",
          description: "Carries the broken crown.",
        });
        const duplicate = await createCharacter(fs, campaign, {
          name: "Mara",
          className: "Wizard",
          description: "Knows the old road.",
        });
        expect(first.path).toBe("Company/characters/mara.md");
        expect(duplicate.path).toBe("Company/characters/mara-2.md");
        expect((await listCharacters(fs, campaign)).map((character) => character.className)).toEqual(["Fighter", "Wizard"]);

        const renamed = await updateCharacter(fs, campaign, first, {
          name: "Mara Voss",
          className: "Knight",
          description: "### Bond\n\nProtects the heir.",
        });
        expect(renamed.path).toBe(first.path);
        expect(renamed.description).toContain("### Bond");
        expect(renamed.revision).toBe((await fs.readText(first.path))!.version);
        await trashCharacter(fs, campaign, renamed);
        expect((await listCharacters(fs, campaign)).map((character) => character.className)).toEqual(["Wizard"]);
        expect(await namesIn(fs, "Company/.scribe/trash/characters")).toEqual(["mara.md"]);
      });

      test("trash keeps earlier trashed characters, numbering the newcomer", async () => {
        const campaign = await createCampaign(fs, { name: "Company", system: "5e", description: "" });
        await trashCharacter(fs, campaign, await createCharacter(fs, campaign, { name: "Mara", className: "", description: "" }));
        await trashCharacter(fs, campaign, await createCharacter(fs, campaign, { name: "Mara", className: "", description: "" }));
        expect(await namesIn(fs, "Company/.scribe/trash/characters")).toEqual(["mara-2.md", "mara.md"]);
      });

      test("detects character conflicts before saving or removing", async () => {
        const campaign = await createCampaign(fs, { name: "Company", system: "5e", description: "" });
        const character = await createCharacter(fs, campaign, { name: "Mara", className: "Rogue", description: "Old" });
        await fs.writeText(character.path, serializeFrontmatter({ name: "Mara", class: "Rogue" }, "External edit\n"));
        await expect(updateCharacter(fs, campaign, character, { name: "Mara", className: "Rogue", description: "Mine" })).rejects.toBeInstanceOf(
          ConflictError,
        );
        await expect(trashCharacter(fs, campaign, character)).rejects.toBeInstanceOf(ConflictError);
        expect(await textOf(fs, character.path)).toContain("External edit");
      });

      test("refuses a character from another campaign, and a campaign folder that is gone", async () => {
        const campaign = await createCampaign(fs, { name: "Company", system: "5e", description: "" });
        const other = await createCampaign(fs, { name: "Other", system: "5e", description: "" });
        const theirs = await createCharacter(fs, other, { name: "Mara", className: "", description: "" });
        await expect(updateCharacter(fs, campaign, theirs, { name: "Stolen", className: "", description: "" })).rejects.toThrow(
          "Character does not belong to this campaign.",
        );
        await expect(trashCharacter(fs, campaign, theirs)).rejects.toThrow("Character does not belong to this campaign.");

        const ghost = { ...campaign, dir: "Deleted Campaign" };
        await expect(createCharacter(fs, ghost, { name: "Mara", className: "", description: "" })).rejects.toThrow(
          "Campaign folder is unavailable.",
        );
        expect(await fs.list("Deleted Campaign")).toEqual([]);
        expect(await listCharacters(fs, ghost)).toEqual([]);
      });

      test("a characters entry that isn't a folder is refused", async () => {
        const campaign = await createCampaign(fs, { name: "Company", system: "5e", description: "" });
        await fs.writeText("Company/characters", "not a folder");
        await expect(createCharacter(fs, campaign, { name: "Mara", className: "", description: "" })).rejects.toThrow(
          "characters is not a safe directory.",
        );
        expect(await listCharacters(fs, campaign)).toEqual([]);
      });
    });

    describe("sessions", () => {
      test("a colliding session file keeps its .md extension and stays listable", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        // A file that isn't a numbered session, but has the name the first one would take.
        await fs.makeDir("CoS/sessions/001-death-house.md");
        const dup = await createSession(fs, campaign, "Death House");

        expect(dup.path).toBe("CoS/sessions/001-death-house-2.md");
        const sessions = await listSessions(fs, campaign);
        expect(sessions.map((s) => s.path)).toContain(dup.path);
      });

      test("createSession writes 001-slug.md and bumps nextSession", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "Death House");

        expect(session.number).toBe(1);
        expect(session.status).toBe("planning");
        expect(session.path).toBe("CoS/sessions/001-death-house.md");

        const raw = await textOf(fs, session.path);
        expect(raw).toContain("title: Death House");
        expect(raw).toContain("status: planning");
        expect(raw).toContain("## Plan");
        expect(raw).toContain("## Outcome");

        expect((await loadCampaign(fs, campaign.dir))?.nextSession).toBe(2);
      });

      test("two windows with the same campaign open never give two sessions one number", async () => {
        const mine = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const theirs = (await loadCampaign(fs, mine.dir))!;
        expect((await createSession(fs, mine, "One")).number).toBe(1);
        // This copy was read before the first session was made.
        expect(theirs.nextSession).toBe(1);
        expect((await createSession(fs, theirs, "Two")).number).toBe(2);
        expect((await createSession(fs, mine, "Three")).number).toBe(3);
        expect(mine.nextSession).toBe(4);
      });

      test("a session whose file couldn't be written doesn't cost the next one its own number", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const failing = {
          ...fs,
          writeText: (...args: Parameters<ScribeFs["writeText"]>) =>
            args[0].includes("/sessions/") ? Promise.reject(new Error("network down")) : fs.writeText(...args),
        };
        await expect(createSession(failing, campaign, "One")).rejects.toThrow("network down");
        const [one, two] = [await createSession(fs, campaign, "One"), await createSession(fs, campaign, "Two")];
        expect(new Set([one.number, two.number]).size).toBe(2);
        expect((await listSessions(fs, campaign)).map((session) => session.number)).toEqual([one.number, two.number]);
      });

      test("a counter left behind the sessions already there is passed over", async () => {
        // What a create that stopped before moving the counter on used to leave.
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        await fs.writeText("CoS/sessions/001-one.md", serializeFrontmatter({ number: "1", title: "One" }, ""));
        expect((await createSession(fs, campaign, "Two")).number).toBe(2);
        expect((await loadCampaign(fs, campaign.dir))?.nextSession).toBe(3);
      });

      test("latestSession is the last session by number, or null", async () => {
        const campaign = await createCampaign(fs, { name: "Curse of Strahd", system: "5e", description: "" });
        expect(await latestSession(fs, campaign)).toBeNull();
        await fs.writeText(`${campaign.dir}/sessions/notes.md`, "Loose notes.");
        await createSession(fs, campaign, "Arrival");
        await fs.writeText(`${campaign.dir}/sessions/1000-finale.md`, "---\nnumber: 1000\ntitle: Finale\n---\n");
        await fs.writeText(`${campaign.dir}/sessions/999-eve.md`, "---\nnumber: 999\ntitle: Eve\n---\n");
        expect(await latestSession(fs, campaign)).toEqual((await listSessions(fs, campaign)).at(-1)!);
        expect((await latestSession(fs, campaign))!.title).toBe("Finale");
      });

      test("listSessions sorts by number and skips what isn't a session file", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        await createSession(fs, campaign, "One");
        await createSession(fs, campaign, "Two");
        await fs.writeText("CoS/sessions/notes.txt", "not a session");
        await fs.makeDir("CoS/sessions/folder.md");
        const sessions = await listSessions(fs, campaign);
        expect(sessions.map((s) => s.title)).toEqual(["One", "Two"]);
        expect(sessions.map((s) => s.number)).toEqual([1, 2]);
      });

      test("a session file without a title is named after its file", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        await fs.writeText("CoS/sessions/004-the-crypt.md", "---\nnumber: 4\n---\nNotes.\n");
        const [session] = await listSessions(fs, campaign);
        expect(session).toMatchObject({ number: 4, title: "004-the-crypt", status: "planning", path: "CoS/sessions/004-the-crypt.md" });
        expect(await readSessionNotes(fs, session!)).toBe("Notes.\n");
      });

      test("setSessionStatus updates frontmatter and stamps dates", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "One");

        await setSessionStatus(fs, session, "ready");
        let raw = await textOf(fs, session.path);
        expect(raw).toContain("status: ready");
        expect(parseFrontmatter(raw).data["ready"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

        await setSessionStatus(fs, session, "played");
        raw = await textOf(fs, session.path);
        expect(raw).toContain("status: played");
        expect(parseFrontmatter(raw).data["played"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(session.status).toBe("played");
      });

      test("trashSession moves the file into .scribe/trash", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "One");

        await trashSession(fs, campaign, session);
        expect(await listSessions(fs, campaign)).toHaveLength(0);
        expect(await namesIn(fs, "CoS/.scribe/trash")).toEqual(["001-one.md"]);
        await expect(trashSession(fs, campaign, session)).rejects.toThrow("001-one.md doesn't exist");
      });

      test("trashSession takes the session's conversations along, and leaves other sessions'", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const first = await createSession(fs, campaign, "One");
        await createSession(fs, campaign, "Two");
        await openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "first plan" }]);
        await openChatLog(fs, campaign.dir, 1, "report").save([{ role: "user", content: "first report" }]);
        await openChatLog(fs, campaign.dir, 2, "plan").save([{ role: "user", content: "second plan" }]);

        await trashSession(fs, campaign, first);
        expect((await listSessions(fs, campaign)).map((session) => session.number)).toEqual([2]);
        expect(await namesIn(fs, "CoS/.scribe")).toEqual(["plan-session-002.jsonl", "trash"]);
        expect(await namesIn(fs, "CoS/.scribe/trash")).toEqual(["001-one.md", "plan-session-001.jsonl", "report-session-001.jsonl"]);
        expect(await textOf(fs, "CoS/.scribe/trash/plan-session-001.jsonl")).toContain("first plan");
        // The number isn't given out again.
        expect((await createSession(fs, campaign, "Three")).number).toBe(3);
      });

      test("trashSession never replaces what is in the trash, and a shared conversation stays with the other session", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "One");
        await fs.writeText("CoS/.scribe/trash/001-one.md", "older");
        // Hand-edited to the same number, so both sessions open the same conversation.
        await fs.writeText("CoS/sessions/001-copy.md", serializeFrontmatter({ number: "1", title: "Copy" }, "x"));
        await openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "shared" }]);

        await trashSession(fs, campaign, session);
        expect(await namesIn(fs, "CoS/.scribe/trash")).toEqual(["001-one-2.md", "001-one.md"]);
        expect(await textOf(fs, "CoS/.scribe/trash/001-one.md")).toBe("older");
        expect(await openChatLog(fs, campaign.dir, 1, "plan").load()).toHaveLength(1);
      });

      test("createSession writes nothing when the campaign folder has gone", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        // Deleted while the app had it open: the in-memory campaign still names it.
        const ghost = { ...campaign, dir: "Deleted Campaign" };
        await expect(createSession(fs, ghost, "One")).rejects.toThrow("Campaign folder is unavailable.");
        expect(await namesIn(fs, "")).toEqual(["CoS"]);
        expect(await fs.list("Deleted Campaign")).toEqual([]);
        expect(ghost.nextSession).toBe(1);
      });

      test("createSession writes nothing when campaign.md has gone", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        await fs.remove("CoS/campaign.md");
        await expect(createSession(fs, campaign, "One")).rejects.toThrow("campaign.md doesn't exist");
        expect(await fs.list("CoS/sessions")).toEqual([]);
        expect(await fs.readText("CoS/campaign.md")).toBeNull();
      });

      test("reading a session that has gone says so", async () => {
        const campaign = await createCampaign(fs, { name: "CoS", system: "5e", description: "" });
        const session = await createSession(fs, campaign, "One");
        await fs.remove(session.path);
        await expect(readSessionNotes(fs, session)).rejects.toThrow("001-one.md doesn't exist");
      });
    });

    describe("chat log", () => {
      async function setup() {
        return createCampaign(fs, { name: "CoS", system: "5e", description: "" });
      }

      test("save/load round-trips messages; subsequent saves replace the log and clear deletes it", async () => {
        const campaign = await setup();
        const log = openChatLog(fs, campaign.dir, 1, "plan");
        await log.save([
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ]);

        const loaded = await openChatLog(fs, campaign.dir, 1, "plan").load();
        expect(loaded).toEqual([
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ]);

        await log.save([{ role: "user", content: "replacement" }]);
        expect(await openChatLog(fs, campaign.dir, 1, "plan").load()).toEqual([{ role: "user", content: "replacement" }]);
        await fs.remove(chatLogPath(campaign.dir, 1, "plan"));
        expect(await openChatLog(fs, campaign.dir, 1, "plan").load()).toEqual([]);
      });

      test("a log another chat has written to since is refused, and left as it is, until it is loaded again", async () => {
        const campaign = await setup();
        const [mine, theirs] = [openChatLog(fs, campaign.dir, 1, "plan"), openChatLog(fs, campaign.dir, 1, "plan")];
        await mine.save([{ role: "user", content: "mine" }]);
        const both = [...(await theirs.load()), { role: "user" as const, content: "theirs" }];
        await theirs.save(both);
        for (let i = 0; i < 2; i++) {
          await expect(mine.save([{ role: "user", content: "mine again" }])).rejects.toBeInstanceOf(ConflictError);
        }
        expect(await mine.load()).toEqual(both);
        await mine.save(both.slice(1));
        expect(await theirs.load()).toEqual(both.slice(1));
      });

      test("loads empty when no log exists", async () => {
        const campaign = await setup();
        expect(await openChatLog(fs, campaign.dir, 1, "report").load()).toEqual([]);
      });

      test("a log that can't be read is an error, not an empty conversation", async () => {
        const campaign = await setup();
        await openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "hi" }]);
        const failing = { ...fs, readText: () => Promise.reject(new Error("network down")) };
        await expect(openChatLog(failing, campaign.dir, 1, "plan").load()).rejects.toThrow("network down");
      });

      test("skips corrupt lines", async () => {
        const campaign = await setup();
        const path = chatLogPath(campaign.dir, 1, "plan");
        expect(path).toBe("CoS/.scribe/plan-session-001.jsonl");
        await fs.writeText(path, '{"role":"user","content":"ok"}\nnot json\n');
        const loaded = await openChatLog(fs, campaign.dir, 1, "plan").load();
        expect(loaded).toEqual([{ role: "user", content: "ok" }]);
      });

      test("logs are separate per session and mode", async () => {
        const campaign = await setup();
        await openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "plan msg" }]);
        await openChatLog(fs, campaign.dir, 1, "report").save([{ role: "user", content: "same session report" }]);
        await openChatLog(fs, campaign.dir, 2, "report").save([{ role: "user", content: "report msg" }]);

        expect(await openChatLog(fs, campaign.dir, 1, "plan").load()).toEqual([{ role: "user", content: "plan msg" }]);
        expect(await openChatLog(fs, campaign.dir, 1, "report").load()).toEqual([{ role: "user", content: "same session report" }]);
        expect(await openChatLog(fs, campaign.dir, 2, "plan").load()).toEqual([]);
        expect(await openChatLog(fs, campaign.dir, 2, "report").load()).toHaveLength(1);
      });

      test("a save never brings back a campaign folder that has gone", async () => {
        await setup();
        await expect(openChatLog(fs, "Deleted Campaign", 1, "plan").save([{ role: "user", content: "hi" }])).rejects.toThrow(
          "Campaign folder is unavailable.",
        );
        expect(await namesIn(fs, "")).toEqual(["CoS"]);
        expect(await fs.list("Deleted Campaign")).toEqual([]);
      });

      test("a save refuses, and changes nothing, when the log's name isn't a regular file", async () => {
        const campaign = await setup();
        const path = chatLogPath(campaign.dir, 1, "plan");
        await fs.writeText(`${path}/inside.txt`, "kept");
        await expect(openChatLog(fs, campaign.dir, 1, "plan").save([{ role: "user", content: "hi" }])).rejects.toThrow(
          "isn't a regular file, so Scribe won't replace it",
        );
        expect(await textOf(fs, `${path}/inside.txt`)).toBe("kept");
      });

      test("an empty conversation is saved as an empty file", async () => {
        const campaign = await setup();
        await openChatLog(fs, campaign.dir, 3, "plan").save([]);
        expect(await textOf(fs, chatLogPath(campaign.dir, 3, "plan"))).toBe("");
      });
    });

    describe("saveOneshot", () => {
      test("writes a markdown file with frontmatter and body", async () => {
        const path = await saveOneshot(oneshots, {
          title: "Lighthouse Siege",
          system: "D&D 5e",
          content: "## Plan\n\nThe keep burns at dawn.",
        });

        expect(path).toBe("lighthouse-siege.md");
        const raw = await textOf(oneshots, path);
        expect(raw).toContain("title: Lighthouse Siege");
        expect(raw).toContain("system: D&D 5e");
        expect(raw).toContain("created: ");
        expect(raw).toContain("## Plan");
        expect(raw).toContain("The keep burns at dawn.");
      });

      test("slugifies the filename", async () => {
        const path = await saveOneshot(oneshots, { title: "Lighthouse Siege!", content: "boom" });
        expect(path).toBe("lighthouse-siege.md");
      });

      test("a second save with the same title writes to -2, leaving the original untouched", async () => {
        const first = await saveOneshot(oneshots, { title: "Lighthouse Siege", content: "original plan" });
        const second = await saveOneshot(oneshots, { title: "Lighthouse Siege", content: "second plan" });

        expect(first).toBe("lighthouse-siege.md");
        expect(second).toBe("lighthouse-siege-2.md");
        expect(await textOf(oneshots, first)).toContain("original plan");
        expect(await textOf(oneshots, second)).toContain("second plan");
      });

      test("concurrent saves with the same title create distinct files without losing content", async () => {
        const contents = Array.from({ length: 8 }, (_, index) => `plan ${index + 1}`);
        const paths = await Promise.all(contents.map((content) => saveOneshot(oneshots, { title: "Lighthouse Siege", content })));

        expect(new Set(paths).size).toBe(contents.length);
        expect(paths.toSorted()).toEqual(
          Array.from({ length: contents.length }, (_, index) =>
            index === 0 ? "lighthouse-siege.md" : `lighthouse-siege-${index + 1}.md`,
          ).toSorted(),
        );

        const saved = await Promise.all(paths.map((path) => textOf(oneshots, path)));
        for (const content of contents) {
          expect(saved.filter((document) => document.endsWith(content))).toHaveLength(1);
        }
      });

      test("a name already taken by something else is left alone and the next suffix is used", async () => {
        await oneshots.makeDir("ritual.md");
        const path = await saveOneshot(oneshots, { title: "Ritual", content: "new plan" });
        expect(path).toBe("ritual-2.md");
        expect(await textOf(oneshots, path)).toContain("new plan");
      });

      test("punctuation-only title falls back to oneshot.md", async () => {
        const path = await saveOneshot(oneshots, { title: "!!!", content: "x" });
        expect(path).toBe("oneshot.md");
      });

      test("lists regular markdown files in display-name order and unslugs their names", async () => {
        await saveOneshot(oneshots, { title: "Ziggurat Run", content: "z" });
        await saveOneshot(oneshots, { title: "Ash Vault", content: "a" });
        await oneshots.writeText("notes.txt", "ignore me");
        await oneshots.makeDir("nested.md");

        const listed = await listOneshots(oneshots);
        expect(listed.map(({ slug, displayName, path }) => ({ slug, displayName, path }))).toEqual([
          { slug: "ash-vault", displayName: "Ash Vault", path: "ash-vault.md" },
          { slug: "ziggurat-run", displayName: "Ziggurat Run", path: "ziggurat-run.md" },
        ]);
        expect(unslugOneshot("lighthouse-siege-2.md")).toBe("Lighthouse Siege 2");
      });

      test("resolves exact slugs or display names without treating input as a path", async () => {
        await saveOneshot(oneshots, { title: "Lighthouse Siege", content: "plan" });
        expect((await findOneshot(oneshots, "lighthouse-siege"))?.displayName).toBe("Lighthouse Siege");
        expect((await findOneshot(oneshots, "Lighthouse Siege"))?.slug).toBe("lighthouse-siege");
        expect(await findOneshot(oneshots, "../../etc/passwd")).toBeNull();
        expect(await findOneshot(oneshots, "")).toBeNull();
      });

      test("rejects an ambiguous unslugged display name", async () => {
        await oneshots.writeText("foo-bar.md", "one");
        await oneshots.writeText("foo--bar.md", "two");
        expect(await findOneshot(oneshots, "Foo Bar")).toBeNull();
        expect((await findOneshot(oneshots, "foo--bar"))?.body).toBe("two");
      });

      test("replaces the body while preserving every frontmatter field", async () => {
        const path = await saveOneshot(oneshots, { title: "Ritual", system: "Shadowdark", content: "old" });
        const saved = await findOneshot(oneshots, "ritual");
        expect(saved).not.toBeNull();
        await writeOneshot(oneshots, saved!, "## Revised\n\nNew plan.");

        const { data, body } = parseFrontmatter(await textOf(oneshots, path));
        expect(data["title"]).toBe("Ritual");
        expect(data["system"]).toBe("Shadowdark");
        expect(data["created"]).not.toBe("");
        expect(body).toBe("## Revised\n\nNew plan.");
      });
    });

    describe("one-shot map files", () => {
      test("write beside the plan as <slug>.map.md, and redraws replace them", async () => {
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        const saved = (await findOneshot(oneshots, "sunken-abbey"))!;

        const path = await writeOneshotMap(oneshots, saved, "Sunken Abbey", "+--+\n|  |\n+--+");
        expect(path).toBe("sunken-abbey.map.md");
        const { data, body } = parseFrontmatter(await textOf(oneshots, path));
        expect(data).toMatchObject({ title: "Sunken Abbey", plan: "sunken-abbey" });
        expect(body).toBe("```text\n+--+\n|  |\n+--+\n```\n");

        await writeOneshotMap(oneshots, saved, "Sunken Abbey", "redrawn");
        expect(await textOf(oneshots, path)).toContain("```text\nredrawn\n```");
        // The plan itself is untouched.
        expect((await findOneshot(oneshots, "sunken-abbey"))!.body).toBe("## Map");
      });

      test("are not listed or resolvable as plans", async () => {
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        await writeOneshotMap(oneshots, (await findOneshot(oneshots, "sunken-abbey"))!, "Sunken Abbey", "map");

        expect((await listOneshots(oneshots)).map((oneshot) => oneshot.slug)).toEqual(["sunken-abbey"]);
        expect(await findOneshot(oneshots, "sunken-abbey.map")).toBeNull();
      });

      test("a .map.md file the user wrote stays a plan and is never overwritten", async () => {
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        await oneshots.writeText("sunken-abbey.map.md", "My own hand-drawn map notes.");

        expect((await listOneshots(oneshots)).map((oneshot) => oneshot.slug)).toEqual(["sunken-abbey", "sunken-abbey.map"]);
        await expect(
          writeOneshotMap(oneshots, (await findOneshot(oneshots, "sunken-abbey"))!, "Sunken Abbey", "map"),
        ).rejects.toThrow("sunken-abbey.map.md already exists and isn't this plan's map");
        expect(await textOf(oneshots, "sunken-abbey.map.md")).toBe("My own hand-drawn map notes.");
      });

      test("a map or PDF is not written for a plan that has gone", async () => {
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        const saved = (await findOneshot(oneshots, "sunken-abbey"))!;
        await oneshots.remove(saved.path);
        await expect(writeOneshotMap(oneshots, saved, "Sunken Abbey", "map")).rejects.toThrow(
          "sunken-abbey.md is no longer in the one-shots folder",
        );
        await expect(writeOneshotPdf(oneshots, saved, new TextEncoder().encode("%PDF-1.4"))).rejects.toThrow(
          "sunken-abbey.md is no longer in the one-shots folder",
        );
        expect(await oneshots.list("")).toEqual([]);
      });

      test("a folder at the map's name is never replaced", async () => {
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        await oneshots.makeDir("sunken-abbey.map.md");
        await expect(
          writeOneshotMap(oneshots, (await findOneshot(oneshots, "sunken-abbey"))!, "Sunken Abbey", "map"),
        ).rejects.toThrow("isn't this plan's map");
      });
    });

    describe("trashOneshot", () => {
      test("moves the plan with its map and Scribe's PDF, leaving other plans alone", async () => {
        await saveOneshot(oneshots, { title: "Ash Vault", content: "other" });
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "## Map" });
        const saved = (await findOneshot(oneshots, "sunken-abbey"))!;
        await writeOneshotMap(oneshots, saved, "Sunken Abbey", "+--+");
        await writeOneshotPdf(oneshots, saved, renderPlanPdf({ title: "Sunken Abbey", body: "x", slug: saved.slug }, bunMarkdown).bytes);

        await trashOneshot(oneshots, saved);
        expect((await listOneshots(oneshots)).map((oneshot) => oneshot.slug)).toEqual(["ash-vault"]);
        expect(await namesIn(oneshots, "")).toEqual([".scribe", "ash-vault.md"]);
        expect(await namesIn(oneshots, ".scribe/trash/sunken-abbey")).toEqual([
          "sunken-abbey.map.md",
          "sunken-abbey.md",
          "sunken-abbey.pdf",
        ]);

        // A new plan under the old name starts without the old one's map.
        await saveOneshot(oneshots, { title: "Sunken Abbey", content: "again" });
        expect(await readOneshotMap(oneshots, (await findOneshot(oneshots, "sunken-abbey"))!)).toBeNull();
      });

      test("a second plan of the same name doesn't replace the first in the trash", async () => {
        for (const content of ["first", "second"]) {
          await saveOneshot(oneshots, { title: "Ritual", content });
          await trashOneshot(oneshots, (await findOneshot(oneshots, "ritual"))!);
        }
        expect(await textOf(oneshots, ".scribe/trash/ritual/ritual.md")).toContain("first");
        expect(await textOf(oneshots, ".scribe/trash/ritual-2/ritual.md")).toContain("second");
      });

      test("files beside the plan that Scribe didn't make stay", async () => {
        await saveOneshot(oneshots, { title: "Ritual", content: "x" });
        await oneshots.writeText("ritual.map.md", "My own map notes.");
        await oneshots.writeText("ritual.pdf", "%PDF-1.4 mine");
        await trashOneshot(oneshots, (await findOneshot(oneshots, "ritual"))!);
        expect(await namesIn(oneshots, "")).toEqual([".scribe", "ritual.map.md", "ritual.pdf"]);
      });

      test("a plan that has already gone is an error, and its map stays put", async () => {
        await saveOneshot(oneshots, { title: "Ritual", content: "x" });
        const saved = (await findOneshot(oneshots, "ritual"))!;
        await writeOneshotMap(oneshots, saved, "Ritual", "map");
        await oneshots.remove(saved.path);
        await expect(trashOneshot(oneshots, saved)).rejects.toThrow("ritual.md is no longer in the one-shots folder");
        expect(await namesIn(oneshots, "")).toEqual(["ritual.map.md"]);
      });
    });
  });
}
