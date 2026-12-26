/**
 * ScribeBench results: one folder per run under the bench dir, holding the
 * prompt and one markdown file per model. Written as each model finishes, so
 * a run that cost money is on disk even if the user leaves straight away.
 */
import { ConflictError, joinPath, type ScribeFs } from "../platform/fs.ts";
import { serializeFrontmatter } from "./frontmatter.ts";
import { createUniqueMarkdown, slugify, today } from "./naming.ts";

/** How much of the prompt names the run folder. */
const PROMPT_SLUG_LENGTH = 40;

export interface BenchResult {
  model: string;
  baseUrl: string;
  status: string;
  durationMs: number;
  promptTokens: number;
  completionTokens: number;
  /** Omitted when the provider doesn't publish pricing. */
  cost?: number;
  toolCalls: number;
  /** The final answer, or the error for a run that didn't finish. */
  body: string;
}

/**
 * Create `<date>-<prompt slug>/` with its `prompt.md`; returns the folder, a
 * logical path in the bench store. A name already in use (by anything) is
 * passed over, and creating `prompt.md` exclusively is what claims the folder,
 * so two runs started together each get their own.
 */
export async function createBenchRunFolder(fs: ScribeFs, prompt: string, models: number): Promise<string> {
  const slug = slugify(prompt.slice(0, PROMPT_SLUG_LENGTH)) || "run";
  const stem = `${today()}-${slug}`;
  const taken = new Set((await fs.list("")).map((entry) => entry.name));
  const content = serializeFrontmatter({ date: today(), models: String(models) }, `${prompt.trim()}\n`);
  for (let suffix = 1; ; suffix++) {
    const folder = suffix === 1 ? stem : `${stem}-${suffix}`;
    if (taken.has(folder)) continue;
    try {
      await fs.writeText(joinPath(folder, "prompt.md"), content, { expected: null });
      return folder;
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
    }
  }
}

/** Write one model's result beside the prompt; the same model twice gets `-2`. */
export async function writeBenchResult(fs: ScribeFs, folder: string, result: BenchResult): Promise<string> {
  const data: Record<string, string> = {
    model: result.model,
    baseUrl: result.baseUrl,
    status: result.status,
    durationMs: String(Math.round(result.durationMs)),
    promptTokens: String(result.promptTokens),
    completionTokens: String(result.completionTokens),
  };
  if (result.cost !== undefined) data["cost"] = result.cost.toFixed(6);
  data["toolCalls"] = String(result.toolCalls);
  const stem = slugify(result.model) || "model";
  // "prompt" is taken by the run's own prompt file.
  const { path } = await createUniqueMarkdown(
    fs,
    folder,
    stem === "prompt" ? "prompt-model" : stem,
    serializeFrontmatter(data, `${result.body.trim()}\n`),
  );
  return path;
}
