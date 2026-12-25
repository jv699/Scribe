import { isConflict } from "../../platform/fs.ts";
import { writeSessionNotes } from "../../store/sessions.ts";
import { changedSinceRead, findSession, numberArg, stringArg } from "./shared.ts";
import type { ToolSpec } from "./types.ts";

export const updateSessionNotesTool: ToolSpec = {
  name: "update_session_notes",
  label: "Writing the session notes",
  pastLabel: "Wrote the session notes",
  definition: {
    type: "function",
    function: {
      name: "update_session_notes",
      description:
        "Replace the planning notes (markdown body) of a session by its number. Notes changed since you last read them are not replaced: read them again and keep what was changed. Use this to draft or refine the session plan the user will run at the table.",
      parameters: {
        type: "object",
        properties: {
          number: { type: "number", description: "Session number (e.g. 1)" },
          content: { type: "string", description: "The full new markdown body of the session notes" },
        },
        required: ["number", "content"],
      },
    },
  },
  create({ campaign, workspace, seenNotes }) {
    if (!campaign || !workspace || !seenNotes) return null;
    const { campaigns } = workspace;
    return {
      definition: updateSessionNotesTool.definition,
      execute: async (args) => {
        const content = stringArg(args, "content");
        if (content.trim() === "") return "(content cannot be empty)";
        const session = await findSession(campaigns, campaign.dir, numberArg(args, "number"));
        if (!session) return "(session not found)";
        const seen = seenNotes.get(session.path);
        if (seen === undefined) {
          return `(not written: read session ${session.number} with read_session_notes first, so nothing in its notes is lost)`;
        }
        try {
          seenNotes.set(session.path, await writeSessionNotes(campaigns, session, content, seen));
        } catch (error) {
          if (isConflict(error)) return changedSinceRead(`the notes of session ${session.number}`, "read_session_notes");
          throw error;
        }
        return `Updated notes for session ${session.number} ("${session.title}").`;
      },
    };
  },
};
