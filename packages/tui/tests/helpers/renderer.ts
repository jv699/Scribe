/**
 * Shared headless-renderer scaffolding for the UI tests.
 *
 * Must live inside the project so `@opentui/core` resolves to a single module
 * instance (see the gotchas in this package's CLAUDE.md) — the same reason the tests themselves
 * can't sit outside the repo.
 *
 * Destructure it in `beforeEach` so existing tests keep referring to bare
 * `renderer` / `keys` / `captureCharFrame` / `renderOnce`:
 *
 *   beforeEach(async () => {
 *     ({ renderer, keys, captureCharFrame, renderOnce } = await setupRenderer({ width: 80, height: 24 }));
 *   });
 */
import type { RGBA } from "@opentui/core";
import { createMockKeys, createTestRenderer, type TestRenderer } from "@opentui/core/testing";

export interface RendererHarness {
  renderer: TestRenderer;
  keys: ReturnType<typeof createMockKeys>;
  captureCharFrame: () => string;
  /** Per-cell colors, for assertions a character frame can't make. */
  captureSpans: Awaited<ReturnType<typeof createTestRenderer>>["captureSpans"];
  renderOnce: () => Promise<void>;
  /**
   * The colors of the cell where `text` first starts on screen, searching
   * only the first `columns` columns of each row when given (e.g. a sidebar).
   */
  cellAt: (text: string, columns?: number) => { fg: RGBA; bg: RGBA };
  /**
   * Once the save just asked for is over, the frame it left. Saves are flushed
   * to the disk, which can take any time at all on a busy machine: after one,
   * wait with this, never for a fixed time.
   */
  saved: () => Promise<string>;
  /** The first frame with `text` in it: for a save that says nothing while it runs, as a create form's does. */
  shown: (text: string) => Promise<string>;
}

export interface SetupRendererOptions {
  width: number;
  height: number;
}

export async function setupRenderer(options: SetupRendererOptions): Promise<RendererHarness> {
  const setup = await createTestRenderer({
    width: options.width,
    height: options.height,
    // As the app starts it: what Ctrl+C does is the app's to decide.
    exitOnCtrlC: false,
  });
  const cellAt = (text: string, columns?: number): { fg: RGBA; bg: RGBA } => {
    const lines = setup.captureCharFrame().split("\n");
    const y = lines.findIndex((line) => line.slice(0, columns).includes(text));
    if (y < 0) throw new Error(`"${text}" is not on screen`);
    const x = lines[y]!.indexOf(text);
    let column = 0;
    for (const span of setup.captureSpans().lines[y]!.spans) {
      if (x < column + span.width) return { fg: span.fg, bg: span.bg };
      column += span.width;
    }
    throw new Error(`no span at ${x},${y}`);
  };
  const frameWhere = async (ready: (frame: string) => boolean, problem: string): Promise<string> => {
    // Under bun's own limit of five seconds a test, so this is the error that shows.
    const deadline = Date.now() + 4000;
    await wait(20);
    for (;;) {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      if (ready(frame)) return frame;
      if (Date.now() > deadline) throw new Error(`${problem}:\n${frame}`);
      await wait(10);
    }
  };
  const saved = (): Promise<string> => frameWhere((frame) => !/Saving(…|\.\.\.)/.test(frame), "still saving");
  const shown = (text: string): Promise<string> => frameWhere((frame) => frame.includes(text), `"${text}" never showed`);
  return {
    cellAt,
    saved,
    shown,
    renderer: setup.renderer,
    keys: createMockKeys(setup.renderer),
    captureCharFrame: setup.captureCharFrame,
    captureSpans: setup.captureSpans,
    renderOnce: setup.renderOnce,
  };
}

/** Let timers, streams, and animations advance before asserting on a frame. */
export const wait = (ms = 300): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, ms));
