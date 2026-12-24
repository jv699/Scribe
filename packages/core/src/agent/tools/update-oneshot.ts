import { isConflict } from "../../platform/fs.ts";
import { writeOneshot } from "../../store/oneshots.ts";
import { changedSinceRead, stringArg } from "./shared.ts";
import type { ToolSpec } from "./types.ts";

export const updateOneshotTool: ToolSpec = {
  name: "update_oneshot",
  label: "Writing the saved one-shot",
  pastLabel: "Wrote the saved one-shot",
  definition: {
    type: "function",
    function: {
      name: "update_oneshot",
      description:
        "Replace the complete markdown body of the saved one-shot most recently selected by read_oneshot. Preserve the whole runnable plan in the replacement content. A plan changed since you last read it is not replaced: read it again and keep what was changed.",
      parameters: {
        type: "object",
        properties: {
          content: { type: "string", description: "The complete new markdown body for the active one-shot" },
        },
        required: ["content"],
      },
    },
  },
  create({ workspace, activeOneshot }) {
    if (!workspace || !activeOneshot) return null;
    const { oneshots } = workspace;
    return {
      definition: updateOneshotTool.definition,
      execute: async (args) => {
        if (!activeOneshot.current) return "(read a one-shot before updating it)";
        const content = stringArg(args, "content");
        if (content.trim() === "") return "(content cannot be empty)";
        try {
          activeOneshot.current = await writeOneshot(oneshots, activeOneshot.current, content);
        } catch (error) {
          if (isConflict(error)) return changedSinceRead(`"${activeOneshot.current.displayName}"`, "read_oneshot");
          throw error;
        }
        return `Updated saved one-shot "${activeOneshot.current.displayName}".`;
      },
    };
  },
};
