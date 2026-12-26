import type { ProviderAdvice } from "@scribe/core/platform/advice.ts";

/** The terminal app's advice: its Settings screen, and keys in environment variables. */
export const SETTINGS_ADVICE: ProviderAdvice = {
  keyRefused: ({ ref, set }) => {
    if (!ref) return "No API key is configured. Open Settings and set the API key environment variable.";
    if (!set) return `The environment variable ${ref} is not set. Export it before starting Scribe, or change it in Settings.`;
    return `The provider rejected the API key from ${ref}. Check the key, or change it in Settings.`;
  },
  unreachable: "Check the base URL in Settings and that the provider is running.",
};
