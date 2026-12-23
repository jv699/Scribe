/**
 * The web app's model client: core's, with failures explained by what the user
 * can change here (the Model page) rather than the terminal app's Settings
 * screen and environment variables.
 */
import { createOpenAIProvider, resolveProvider, type ProviderAdvice } from "@scribe/core/provider/openai.ts";
import type { ChatProvider } from "@scribe/core/provider/types.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { OPENROUTER_KEY_REF } from "./keys.ts";

export const WEB_ADVICE: ProviderAdvice = {
  keyRefused: ({ ref, status }) => {
    if (status === 403) {
      const fix = ref === OPENROUTER_KEY_REF ? "connect OpenRouter again" : ref ? "enter it again" : "add one";
      return `The provider refused this request; its reason follows. Only if that is about the API key, ${fix} on the Model page.`;
    }
    if (ref === OPENROUTER_KEY_REF) {
      return "OpenRouter refused this tab's key, which may have expired or reached its limit. On the Model page, disconnect and connect OpenRouter again.";
    }
    return ref
      ? "The provider refused the API key. Enter it again on the Model page."
      : "The provider refused the request, and no API key is set. Add one on the Model page.";
  },
  unreachable:
    "Check your connection and the provider's address on the Model page. The provider must be running and accept requests from web pages (CORS).",
};

export function createWebProvider(settings: Settings): ChatProvider {
  return createOpenAIProvider({ ...resolveProvider(settings), advice: WEB_ADVICE });
}
