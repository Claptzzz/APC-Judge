import type { AssistantProviderConfig } from '../config.js';
import { GeminiChatModel } from './gemini.js';
import { GroqChatModel } from './groq.js';
import type { ChatModel } from './provider.js';

/** Modelos del proveedor elegido en la configuración (`undefined` = asistente deshabilitado). */
export function createChatModels(
  provider: AssistantProviderConfig | undefined,
  timeoutMs: number,
): { model: ChatModel; fallbackModels: ChatModel[] } | undefined {
  if (!provider) return undefined;
  if (provider.name === 'groq') {
    return {
      model: GroqChatModel.fromApiKey(provider.apiKey, provider.model, timeoutMs),
      fallbackModels: [],
    };
  }
  return {
    model: new GeminiChatModel(provider.auth, provider.model),
    fallbackModels: provider.fallbackModels.map((m) => new GeminiChatModel(provider.auth, m)),
  };
}

/** Datos del proveedor para el log de arranque (sin secretos). */
export function describeProvider(provider: AssistantProviderConfig): Record<string, unknown> {
  return provider.name === 'groq'
    ? { provider: 'groq', model: provider.model }
    : {
        provider: 'gemini',
        mode: provider.auth.mode,
        model: provider.model,
        fallbackModels: provider.fallbackModels,
      };
}
