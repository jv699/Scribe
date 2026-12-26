/**
 * The web app's side of core's model client: what the user can change here
 * (the Model page) when a provider refuses, and the model a chat runs on.
 */
import type { ChatController, ChatModel } from "@scribe/core/chat/controller.ts";
import { setProviderAdvice, type ProviderAdvice } from "@scribe/core/platform/advice.ts";
import { modelInfoFor } from "@scribe/core/provider/model-info.ts";
import { createProvider } from "@scribe/core/provider/openai.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { OPENROUTER_KEY_REF } from "./keys.ts";
import type { AccountSettings } from "./settings.ts";

const WEB_ADVICE: ProviderAdvice = {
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

/** Make core explain a provider's failures in the web app's words. Call once at startup. */
export function installWebAdvice(): void {
  setProviderAdvice(WEB_ADVICE);
}

/**
 * What a chat runs on under these settings. Before a provider and a model are
 * chosen no model is named, and nobody is asked about one: blank means OpenAI
 * in core.
 */
export function webChatModel(settings: Settings): ChatModel {
  const model = settings.model?.trim();
  const chosen = settings.baseUrl?.trim() && model;
  return {
    provider: createProvider(settings),
    ...(chosen && { model, modelInfo: modelInfoFor(settings) }),
  };
}

/**
 * Keep an open chat on the model the settings name: they can change under it,
 * since a save here (`/effort`) picks up what another device chose. Returns
 * what stops it.
 */
export function followModel(chat: Pick<ChatController, "setModel">, settings: AccountSettings): () => void {
  const named = ({ baseUrl, model, apiKeyEnv }: Settings) => JSON.stringify([baseUrl, model, apiKeyEnv]);
  let using = named(settings.get());
  return settings.subscribe(() => {
    const now = named(settings.get());
    if (now === using) return;
    using = now;
    chat.setModel(webChatModel(settings.get()));
  });
}
