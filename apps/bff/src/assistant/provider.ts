/**
 * Interfaz común de los proveedores de IA del asistente. El ciclo (`AssistantService`) trabaja
 * solo con estos tipos neutros; cada proveedor (`gemini.ts`, `groq.ts`) traduce las tools y los
 * mensajes a su formato y su respuesta de vuelta a un `ModelTurn`.
 */

export type ProviderName = 'gemini' | 'groq';

/** Nombre legible del proveedor (mensajes al usuario y logs). */
export const PROVIDER_LABELS: Record<ProviderName, string> = {
  gemini: 'Gemini',
  groq: 'Groq',
};

/** Una tool del MCP lista para declararla al modelo. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema de los argumentos (el `inputSchema` del MCP sin `$schema`). */
  parameters: Record<string, unknown>;
}

/** Una llamada a tool que pidió el modelo. */
export interface ToolCall {
  /** Id que asigna el proveedor (Groq siempre; Gemini a veces). */
  id?: string | undefined;
  name: string;
  args: Record<string, unknown>;
  /** Argumentos crudos cuando el modelo no generó un objeto JSON válido (no se ejecuta). */
  invalidArgs?: string | undefined;
}

/** Resultado de una tool, en el mismo orden que las `toolCalls` del turno anterior. */
export interface ToolResult {
  id?: string | undefined;
  name: string;
  isError: boolean;
  /** Salida de la tool o mensaje de error. */
  content: string;
}

/** Turno del modelo tal como lo entrega el proveedor que lo generó. */
export interface NativeTurn {
  provider: ProviderName;
  value: unknown;
}

export type ChatMessage =
  | { role: 'user'; text: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls: ToolCall[];
      /**
       * Turno nativo para devolvérselo tal cual al mismo proveedor (Gemini exige sus
       * _thought signatures_). Otro proveedor lo ignora y reconstruye desde `text`/`toolCalls`.
       */
      native?: NativeTurn | undefined;
    }
  | { role: 'tool'; results: ToolResult[] };

export interface GenerateParams {
  systemInstruction: string;
  messages: readonly ChatMessage[];
  tools: readonly ToolSpec[];
  /** Obliga a responder en texto (sin pedir más tools): se usa al llegar al tope de rondas. */
  forceText: boolean;
  signal: AbortSignal;
}

export interface ModelTurn {
  text: string;
  toolCalls: ToolCall[];
  native?: NativeTurn | undefined;
  /** Versión exacta del modelo que respondió, si el proveedor la informa. */
  modelVersion: string | undefined;
}

/** Clasificación de un error del proveedor para decidir si se reintenta. */
export type ModelFailure =
  | { kind: 'transient'; reason: string; retryAfterMs?: number }
  | { kind: 'permanent'; reason: string };

/** Lo mínimo que el asistente necesita de un proveedor (se mockea en los tests). */
export interface ChatModel {
  readonly provider: ProviderName;
  readonly model: string;
  generate(params: GenerateParams): Promise<ModelTurn>;
  /** Clasificación propia de los errores del SDK; sin ella se usa `classifyModelError`. */
  classifyError?(err: unknown): ModelFailure;
}

/** Tool del MCP → `ToolSpec` (JSON Schema tal cual, sin `$schema`). */
export function toToolSpec(tool: {
  name: string;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
}): ToolSpec {
  const { $schema: _ignored, ...parameters } = tool.inputSchema;
  return { name: tool.name, description: tool.description ?? '', parameters };
}
