import type { Renderable } from "@opentui/core";

/** Screen swaps run remove → dispose → destroy → add. */
export interface Screen {
  node: Renderable;
  /** Focus the screen's primary control. */
  focus?: () => void;
  /**
   * Handle Ctrl+C before the app falls back to its normal immediate quit.
   * A screen that asks first returns "handled" and calls `quit` once confirmed.
   */
  handleInterrupt?: (quit: () => void) => "handled" | "quit";
  /**
   * Detach listeners / remove dialog layers before the node is destroyed. The
   * promise, if any, is a save still on its way: only quitting waits for it.
   */
  dispose?: () => void | Promise<void>;
}
