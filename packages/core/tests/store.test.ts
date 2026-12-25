import { describe, expect, setSystemTime, test } from "bun:test";

import { parseFrontmatter, serializeFrontmatter } from "../src/store/frontmatter.ts";
import { localDate, sanitizeFolderName, today, uniqueName } from "../src/store/naming.ts";
import { createCampaign, listCampaigns } from "../src/store/campaigns.ts";
import { createSession, listSessions } from "../src/store/sessions.ts";
import { makeMemoryFs, makeMemoryWorkspace } from "./helpers/memory-fs.ts";
import { describeStoreContract } from "./helpers/store-contract.ts";

describe("frontmatter", () => {
  test("round-trips flat key:value data", () => {
    const doc = serializeFrontmatter({ name: "Strahd", system: "D&D 5e" }, "## Background\n\nhi\n");
    const { data, body } = parseFrontmatter(doc);
    expect(data["name"]).toBe("Strahd");
    expect(data["system"]).toBe("D&D 5e");
    expect(body).toBe("## Background\n\nhi\n");
  });

  test("parses values containing colons", () => {
    const { data } = parseFrontmatter("---\nurl: http://x:8080/y\n---\nbody");
    expect(data["url"]).toBe("http://x:8080/y");
  });

  test("serializing collapses multiline values so they cannot escape frontmatter", () => {
    const raw = serializeFrontmatter(
      { title: "First line\n---\n## Injected", created: "2026-08-14" },
      "## Real body\n",
    );
    const { data, body } = parseFrontmatter(raw);

    expect(data["title"]).toBe("First line --- ## Injected");
    expect(data["created"]).toBe("2026-08-14");
    expect(body).toBe("## Real body\n");
  });

  test("no frontmatter returns empty data and full body", () => {
    const { data, body } = parseFrontmatter("just text\nmore");
    expect(data).toEqual({});
    expect(body).toBe("just text\nmore");
  });

  test("unclosed frontmatter treated as body", () => {
    const { data, body } = parseFrontmatter("---\nname: x\nno fence");
    expect(data).toEqual({});
    expect(body).toBe("---\nname: x\nno fence");
  });
});

describe("naming", () => {
  test("sanitizeFolderName replaces dot-only names that would escape the folder", () => {
    expect(sanitizeFolderName(".")).toBe("Campaign");
    expect(sanitizeFolderName("..")).toBe("Campaign");
    expect(sanitizeFolderName("  ..  ")).toBe("Campaign");
    expect(sanitizeFolderName("")).toBe("Campaign");
    // ordinary names, including ones merely containing dots, are untouched
    expect(sanitizeFolderName("Curse of Strahd")).toBe("Curse of Strahd");
    expect(sanitizeFolderName("Vol. 2")).toBe("Vol. 2");
  });

  test("uniqueName keeps the extension last when disambiguating", () => {
    expect(uniqueName("001-a", ["001-a.md"], { ext: ".md", separator: "-" })).toBe("001-a-2.md");
    expect(uniqueName("Strahd", ["Strahd"])).toBe("Strahd 2");
  });

  test("uniqueName returns the desired name untouched when there is no collision", () => {
    expect(uniqueName("rules", [])).toBe("rules");
    expect(uniqueName("rules", ["other.md"], { ext: ".md" })).toBe("rules.md");
  });

  test("uniqueName walks past multiple collisions to find a free slot", () => {
    expect(
      uniqueName("rules", ["rules", "rules-2", "rules-3"], { separator: "-" }),
    ).toBe("rules-4");
  });
});

describe("dates are the user's calendar day", () => {
  test("localDate reads the local day, zero-padded", () => {
    expect(localDate(new Date(2026, 0, 5, 0, 1))).toBe("2026-01-05");
    expect(localDate(new Date(2026, 11, 15, 23, 59))).toBe("2026-12-15");
  });

  test("a session made late in the evening keeps that evening's date", async () => {
    // 23:59 local is the next day in UTC anywhere west of Greenwich.
    setSystemTime(new Date(2026, 11, 15, 23, 59));
    try {
      expect(today()).toBe("2026-12-15");
      const fs = makeMemoryFs();
      const campaign = await createCampaign(fs, { name: "Late", system: "", description: "" });
      expect(campaign.created).toBe("2026-12-15");
      expect((await createSession(fs, campaign, "Night")).created).toBe("2026-12-15");
    } finally {
      setSystemTime();
    }
  });
});

describe("a campaign whose folders couldn't be made", () => {
  test("is created all the same, so nobody tries again and gets two, and takes a session", async () => {
    const memory = makeMemoryFs();
    // A store whose folder writes fail, as a network request can on the web.
    const fs = { ...memory, makeDir: async () => Promise.reject(new Error("network down")) };
    const input = { name: "Sunken Abbey", system: "Shadowdark", description: "" };

    expect((await createCampaign(fs, input)).dir).toBe("Sunken Abbey");
    const [campaign] = await listCampaigns(memory);
    expect(campaign?.name).toBe("Sunken Abbey");
    expect(campaign?.dir).toBe("Sunken Abbey");

    const session = await createSession(memory, campaign!, "Into the Abbey");
    expect((await listSessions(memory, campaign!)).map((s) => s.number)).toEqual([session.number]);
  });
});

describeStoreContract("memory", async () => {
  const workspace = makeMemoryWorkspace();
  let count = 0;
  return {
    workspace,
    // The memory workspace reads overrides from its config store.
    placeOverride: async (text) => {
      const ref = `overrides/core-${++count}.md`;
      await workspace.config.writeText(ref, text);
      return ref;
    },
  };
});
