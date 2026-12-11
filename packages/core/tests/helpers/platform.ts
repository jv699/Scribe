/**
 * Host pieces core's tests stand in for. Core never reads the environment or
 * calls Bun itself; its tests do, the way the terminal app's platform does.
 */
import type { MarkdownRenderer } from "../../src/pdf.ts";
import { setKeySource } from "../../src/platform/keys.ts";

/** Bun's markdown parser, as the terminal app hands it to core. */
export const bunMarkdown: MarkdownRenderer = (source, callbacks) => Bun.markdown.render(source, callbacks);

/** Read keys from the environment, as the terminal app does. */
export function useEnvKeys(): void {
  setKeySource({ get: (ref) => process.env[ref] });
}
