import { FunctionCallingConfigMode, GoogleGenAI } from '@google/genai';
import type { Content, FunctionDeclaration, Part } from '@google/genai';
import type { GeminiAuth } from '../config.js';
import type {
  ChatMessage,
  ChatModel,
  GenerateParams,
  ModelTurn,
  ToolCall,
  ToolSpec,
} from './provider.js';

/** `ToolSpec` → function declaration de Gemini (el JSON Schema va en `parametersJsonSchema`). */
export function toFunctionDeclaration(tool: ToolSpec): FunctionDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  };
}

function isContent(value: unknown): value is Content {
  return typeof value === 'object' && value !== null && Array.isArray((value as Content).parts);
}

/**
 * Mensajes neutros → contenidos de Gemini. `user` → `user`; `assistant` → `model` (el contenido
 * nativo tal cual si lo generó Gemini, para conservar las _thought signatures_); los resultados
 * de tools → un turno `user` con un `functionResponse` por tool.
 */
export function toContents(messages: readonly ChatMessage[]): Content[] {
  return messages.map((m): Content => {
    switch (m.role) {
      case 'user':
        return { role: 'user', parts: [{ text: m.text }] };
      case 'assistant': {
        if (m.native?.provider === 'gemini' && isContent(m.native.value)) return m.native.value;
        const parts: Part[] = [
          ...(m.text ? [{ text: m.text }] : []),
          ...m.toolCalls.map((c) => ({
            functionCall: { ...(c.id ? { id: c.id } : {}), name: c.name, args: c.args },
          })),
        ];
        return { role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] };
      }
      case 'tool':
        return {
          role: 'user',
          parts: m.results.map((r) => ({
            functionResponse: {
              ...(r.id ? { id: r.id } : {}),
              name: r.name,
              response: r.isError ? { error: r.content } : { output: r.content },
            },
          })),
        };
    }
  });
}

/** Gemini con `@google/genai`: API key (AI Studio) o Vertex AI según la configuración. */
export class GeminiChatModel implements ChatModel {
  readonly provider = 'gemini' as const;
  private readonly ai: GoogleGenAI;

  constructor(
    auth: GeminiAuth,
    readonly model: string,
  ) {
    this.ai =
      auth.mode === 'vertex'
        ? new GoogleGenAI({ vertexai: true, project: auth.project, location: auth.location })
        : new GoogleGenAI({ vertexai: false, apiKey: auth.apiKey });
  }

  async generate(params: GenerateParams): Promise<ModelTurn> {
    const hasTools = params.tools.length > 0;
    const res = await this.ai.models.generateContent({
      model: this.model,
      contents: toContents(params.messages),
      config: {
        systemInstruction: params.systemInstruction,
        abortSignal: params.signal,
        ...(hasTools && {
          tools: [{ functionDeclarations: params.tools.map(toFunctionDeclaration) }],
          toolConfig: {
            functionCallingConfig: {
              mode: params.forceText
                ? FunctionCallingConfigMode.NONE
                : FunctionCallingConfigMode.AUTO,
            },
          },
        }),
      },
    });
    const content = res.candidates?.[0]?.content;
    const parts = content?.parts ?? [];
    return {
      toolCalls: parts.flatMap((p): ToolCall[] =>
        p.functionCall
          ? [
              {
                ...(p.functionCall.id ? { id: p.functionCall.id } : {}),
                name: p.functionCall.name ?? '',
                args: p.functionCall.args ?? {},
              },
            ]
          : [],
      ),
      // Se arma a mano en vez de `res.text` (que avisa por consola si hay functionCall).
      text: parts
        .filter((p) => typeof p.text === 'string' && !p.thought)
        .map((p) => p.text)
        .join(''),
      native: content ? { provider: 'gemini', value: content } : undefined,
      modelVersion: res.modelVersion,
    };
  }
}
