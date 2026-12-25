import { readSessionNotes } from "../../store/sessions.ts";
import { findSession, numberArg } from "./shared.ts";
import type { ToolSpec } from "./types.ts";

export const readSessionNotesTool: ToolSpec = {
  name: "read_session_notes",
  label: "Reading the session notes",
  pastLabel: "Read the session notes",
  definition: {
    type: "function",
    function: {
      name: "read_session_notes",
      description: "Read the planning notes (markdown body) of a session by its number.",
      parameters: {
        type: "object",
        properties: { number: { type: "number", description: "Session number (e.g. 1)" } },
        required: ["number"],
      },
    },
  },
  create({ campaign, workspace, seenNotes }) {
    if (!campaign || !workspace) return null;
    const { campaigns } = workspace;
    return {
      definition: readSessionNotesTool.definition,
      execute: async (args) => {
        const session = await findSession(campaigns, campaign.dir, numberArg(args, "number"));
        if (!session) return "(session not found)";
        const notes = await readSessionNotes(campaigns, session);
        seenNotes?.set(session.path, notes);
        return notes;
      },
    };
  },
};
