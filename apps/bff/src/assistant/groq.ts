import Groq, { APIConnectionError, APIUserAbortError } from 'groq-sdk';
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
} from 'groq-sdk/resources/chat/completions';
import { classifyModelError } from './model-chain.js';
import type {
  ChatMessage,
  ChatModel,
  GenerateParams,
  ModelFailure,
  ModelTurn,
  ToolCall,
  ToolSpec,
} from './provider.js';

/** Llamada a `chat.completions.create` (se inyecta para mockearla en los tests). */
export type GroqCreate = (
  body: ChatCompletionCreateParamsNonStreaming,
  signal: AbortSignal,
) => Promise<ChatCompletion>;

/** `ToolSpec` → tool de chat completions (formato compatible con OpenAI). */
export function toGroqTool(tool: ToolSpec): ChatCompletionTool {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

/**
 * Mensajes neutros → mensajes de chat completions. El prompt va como mensaje `system`; un turno
 * del asistente con tools lleva sus `tool_calls` y cada resultado va en un mensaje `tool` con el
 * `tool_call_id` de la llamada. Si una llamada no trae id (p. ej. venía de otro proveedor) se
 * genera uno estable y el resultado, que va en el mismo orden, usa el mismo.
 */
export function toGroqMessages(
  systemInstruction: string,
  messages: readonly ChatMessage[],
): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [{ role: 'system', content: systemInstruction }];
  let lastIds: string[] = [];
  messages.forEach((m, mi) => {
    switch (m.role) {
      case 'user':
        out.push({ role: 'user', content: m.text });
        break;
      case 'assistant': {
        if (m.toolCalls.length === 0) {
          out.push({ role: 'assistant', content: m.text });
          break;
        }
        lastIds = m.toolCalls.map((c, ci) => c.id ?? `call_${mi}_${ci}`);
        out.push({
          role: 'assistant',
          content: m.text || null,
          tool_calls: m.toolCalls.map((c, ci): ChatCompletionMessageToolCall => ({
            id: lastIds[ci]!,
            type: 'function',
            function: { name: c.name, arguments: c.invalidArgs ?? JSON.stringify(c.args) },
          })),
        });
        break;
      }
      case 'tool':
        m.results.forEach((r, ri) => {
          out.push({
            role: 'tool',
            tool_call_id: r.id ?? lastIds[ri] ?? `call_${mi}_${ri}`,
            content: r.isError ? JSON.stringify({ error: r.content }) : r.content,
          });
        });
        break;
    }
  });
  return out;
}

/** `function.arguments` es un string JSON que el modelo puede generar mal: se valida aquí. */
export function parseToolCall(call: ChatCompletionMessageToolCall): ToolCall {
  const raw = call.function.arguments;
  let parsed: unknown;
  try {
    parsed = raw.trim() === '' ? {} : JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const valid = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  return {
    id: call.id,
    name: call.function.name,
    args: valid ? (parsed as Record<string, unknown>) : {},
    ...(!valid && { invalidArgs: raw }),
  };
}

/**
 * Errores de `groq-sdk`: `APIError` con `status` y `headers` ante una respuesta HTTP de error
 * (429 trae `retry-after`), `APIConnectionError` / `APIConnectionTimeoutError` ante un problema
 * de red. La parte HTTP es la misma que la de Gemini (`classifyModelError`).
 */
export function classifyGroqError(err: unknown): ModelFailure {
  if (err instanceof APIConnectionError && !(err instanceof APIUserAbortError)) {
    return { kind: 'transient', reason: 'network' };
  }
  return classifyModelError(err);
}

/**
 * Groq con su SDK oficial `groq-sdk` (API compatible con OpenAI, `chat.completions` con tools).
 * Los reintentos propios del SDK se desactivan (`maxRetries: 0`): los hace `ModelChain` dentro
 * del presupuesto de la pregunta.
 */
export class GroqChatModel implements ChatModel {
  readonly provider = 'groq' as const;

  constructor(
    readonly model: string,
    private readonly create: GroqCreate,
  ) {}

  static fromApiKey(apiKey: string, model: string, timeoutMs: number): GroqChatModel {
    const client = new Groq({ apiKey, maxRetries: 0, timeout: timeoutMs });
    return new GroqChatModel(model, (body, signal) =>
      client.chat.completions.create(body, { signal }),
    );
  }

  classifyError(err: unknown): ModelFailure {
    return classifyGroqError(err);
  }

  async generate(params: GenerateParams): Promise<ModelTurn> {
    const hasTools = params.tools.length > 0;
    const res = await this.create(
      {
        model: this.model,
        messages: toGroqMessages(params.systemInstruction, params.messages),
        ...(hasTools && {
          tools: params.tools.map(toGroqTool),
          tool_choice: params.forceText ? 'none' : 'auto',
        }),
      },
      params.signal,
    );
    const message = res.choices[0]?.message;
    return {
      text: message?.content ?? '',
      toolCalls: (message?.tool_calls ?? [])
        .filter((c) => c.type === 'function')
        .map(parseToolCall),
      modelVersion: res.model,
    };
  }
}
