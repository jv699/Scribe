import type { KeySource } from "@scribe/core/platform/keys.ts";

/** The terminal app's keys: a reference is an environment variable's name. */
export const envKeySource: KeySource = {
  get: (ref) => process.env[ref],
};
