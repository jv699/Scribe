import { homedir } from "node:os";
import { join } from "node:path";

/** `~` and `~/…` as the home folder. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** A path under the home folder as `~/…`, for showing. */
export function abbreviateHome(path: string): string {
  if (path === homedir()) return "~";
  if (path.startsWith(homedir() + "/")) return "~" + path.slice(homedir().length);
  return path;
}
