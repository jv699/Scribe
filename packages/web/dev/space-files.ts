/**
 * Development-only, read-only view of the signed-in account's Space: every
 * file in the five stores, and a file's text when picked. For checking by eye
 * (or from a test browser) what the web app wrote. Served by `dev-server.ts`
 * at /space-files, never built.
 */
import { joinPath, type ScribeFs, type Workspace } from "@scribe/core/platform/fs.ts";
import { makeOAuthClient, resumeSession } from "../src/auth.ts";
import { openWorkspace } from "../src/storage.ts";
import { applyTheme } from "../src/theme.ts";

applyTheme();
const status = document.getElementById("status")!;
const files = document.getElementById("files")!;
const pathHeading = document.getElementById("path")!;
const text = document.getElementById("text")!;

const STORES = ["campaigns", "oneshots", "sources", "bench", "config"] as const satisfies readonly (keyof Workspace)[];

async function walk(fs: ScribeFs, dir: string, out: string[]): Promise<void> {
  for (const entry of await fs.list(dir)) {
    const path = joinPath(dir, entry.name);
    if (entry.kind === "dir") await walk(fs, path, out);
    else if (entry.kind === "file") out.push(path);
  }
}

const client = await makeOAuthClient(() => (status.textContent = "Sign-in was lost."));
const session = await resumeSession(client);
if (!session) {
  status.textContent = "Not signed in: sign in on the app's home page, then come back.";
} else {
  const { workspace } = await openWorkspace(session);
  let count = 0;
  for (const store of STORES) {
    const fs = workspace[store];
    const paths: string[] = [];
    await walk(fs, "", paths);
    for (const path of paths.sort()) {
      count++;
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost";
      button.textContent = `${store}/${path}`;
      button.addEventListener("click", async () => {
        pathHeading.textContent = `${store}/${path}`;
        const file = await fs.readText(path);
        text.textContent = file ? file.text : "(gone)";
      });
      item.append(button);
      files.append(item);
    }
  }
  status.textContent = `${count} files, as ${session.did}.`;
}
