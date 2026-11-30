import { GraphQLError } from 'graphql';
import type { AssistantAnswer, AssistantMessageInput, AssistantToolCall } from '../gen/graphql.js';
import { ErrorCode, gqlError } from '../grpc/errors.js';
import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics.js';
import type { McpConnector, McpSession, McpTool } from './mcp.js';
import { DEFAULT_RETRY_POLICY, ModelChain, ModelsExhaustedError } from './model-chain.js';
import type { RetryPolicy } from './model-chain.js';
import { PROVIDER_LABELS, toToolSpec } from './provider.js';
import type { ChatMessage, ChatModel, ProviderName, ToolResult } from './provider.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';

export interface AssistantOptions {
  /**
   * Modelo del proveedor activo (Gemini o Groq). `undefined` = ningún proveedor configurado:
   * `askAssistant` responde ASSISTANT_DISABLED.
   */
  model: ChatModel | undefined;
  /**
   * Modelos de respaldo del mismo proveedor, en orden, para cuando el principal sigue saturado
   * tras los reintentos.
   */
  fallbackModels?: readonly ChatModel[];
  /** Reintentos ante errores transitorios del proveedor (por modelo). */
  retry?: Partial<RetryPolicy>;
  /** Para tests deterministas del jitter. */
  random?: () => number;
  mcp: McpConnector;
  logger: Logger;
  metrics?: Pick<
    Metrics,
    'assistantRequests' | 'assistantModelRetries' | 'assistantModelFallbacks'
  >;
  maxRounds: number;
  timeoutMs: number;
  rateLimitPerMinute: number;
  /** Límites de entrada (protegen la cuota del proveedor). */
  maxMessageChars?: number;
  maxHistoryMessages?: number;
}

export interface AskInput {
  userId: string;
  token: string;
  requestId: string;
  message: string;
  history: readonly AssistantMessageInput[];
}

class AssistantTimeoutError extends Error {
  override name = 'AssistantTimeoutError';
}

/** Mensaje de `UNAVAILABLE` cuando el proveedor sigue saturado tras reintentos y respaldos. */
export function saturatedMessage(provider: ProviderName): string {
  return `El proveedor de IA (${PROVIDER_LABELS[provider]}) está saturado en este momento y no respondió tras varios intentos; reintenta en unos minutos.`;
}

/** Mensaje de saturación de Gemini (se conserva por compatibilidad). */
export const SATURATED_MESSAGE = saturatedMessage('gemini');

const FALLBACK_MESSAGE =
  'No pude armar una respuesta con la información disponible. Intenta con una pregunta más específica (por ejemplo, indicando el id de la submission o el problema).';

/** Historial del cliente + pregunta → mensajes neutros (USER → user, ASSISTANT → assistant). */
export function toMessages(
  history: readonly AssistantMessageInput[],
  message: string,
): ChatMessage[] {
  return [
    ...history.map((m): ChatMessage =>
      m.role === 'ASSISTANT'
        ? { role: 'assistant', text: m.content, toolCalls: [] }
        : { role: 'user', text: m.content },
    ),
    { role: 'user', text: message },
  ];
}

/**
 * Asistente: un modelo con tool calling (Gemini o Groq, detrás de `ChatModel`) sobre las tools
 * del MCP server, ejecutadas con la identidad del usuario. El ciclo es uno solo para todos los
 * proveedores: tools del MCP → modelo → ejecución de tools → respuesta, con hasta `maxRounds`
 * rondas de tools; al llegar al tope se pide una última respuesta sin tools. Todo dentro de un
 * timeout total (`timeoutMs`). Cada llamada al modelo pasa por un `ModelChain` (reintentos con
 * backoff y modelos de respaldo) que respeta ese mismo presupuesto.
 */
export class AssistantService {
  private readonly limiter: SlidingWindowRateLimiter;
  private readonly maxMessageChars: number;
  private readonly maxHistoryMessages: number;
  private readonly retryPolicy: RetryPolicy;

  constructor(private readonly opts: AssistantOptions) {
    this.limiter = new SlidingWindowRateLimiter(opts.rateLimitPerMinute, 60_000);
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...opts.retry };
    this.maxMessageChars = opts.maxMessageChars ?? 4_000;
    this.maxHistoryMessages = opts.maxHistoryMessages ?? 20;
  }

  get enabled(): boolean {
    return this.opts.model !== undefined;
  }

  /** Proveedor activo (`undefined` = deshabilitado). */
  get provider(): ProviderName | undefined {
    return this.opts.model?.provider;
  }

  async ask(input: AskInput): Promise<AssistantAnswer> {
    const model = this.opts.model;
    if (!model) {
      this.count('disabled');
      throw gqlError(
        ErrorCode.ASSISTANT_DISABLED,
        'El asistente no está habilitado en este servidor (falta configurar un proveedor de IA: Groq o Gemini).',
      );
    }
    const message = input.message.trim();
    if (!message) throw gqlError(ErrorCode.BAD_USER_INPUT, 'La pregunta no puede estar vacía.');
    if (
      message.length > this.maxMessageChars ||
      input.history.some((m) => m.content.length > this.maxMessageChars)
    ) {
      throw gqlError(
        ErrorCode.BAD_USER_INPUT,
        `Cada mensaje puede tener como máximo ${this.maxMessageChars} caracteres.`,
      );
    }

    const limit = this.limiter.tryAcquire(input.userId);
    if (!limit.allowed) {
      this.count('rate_limited');
      const retryAfterSeconds = Math.ceil(limit.retryAfterMs / 1000);
      throw gqlError(
        ErrorCode.RATE_LIMITED,
        `Hiciste demasiadas preguntas seguidas al asistente; espera ${retryAfterSeconds} s.`,
        { retryAfterSeconds },
      );
    }

    const log = this.opts.logger.child({ requestId: input.requestId, userId: input.userId });
    const controller = new AbortController();
    const chain = new ModelChain({
      models: [model, ...(this.opts.fallbackModels ?? [])],
      policy: this.retryPolicy,
      deadline: Date.now() + this.opts.timeoutMs,
      logger: log,
      ...(this.opts.metrics && { metrics: this.opts.metrics }),
      ...(this.opts.random && { random: this.opts.random }),
    });
    const timer = setTimeout(
      () => controller.abort(new AssistantTimeoutError('timeout del asistente')),
      this.opts.timeoutMs,
    );
    let session: McpSession | undefined;
    try {
      const signal = controller.signal;
      try {
        session = await this.opts.mcp.connect({
          token: input.token,
          requestId: input.requestId,
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw err;
        log.warn({ err }, 'no se pudo conectar con el MCP server');
        throw gqlError(
          ErrorCode.UNAVAILABLE,
          'El asistente no puede consultar los datos del juez en este momento; reintenta más tarde.',
        );
      }
      const tools = await session.listTools();
      const answer = await this.loop(chain, session, tools, input, message, signal, log);
      this.count('ok');
      return answer;
    } catch (err) {
      if (err instanceof ModelsExhaustedError) {
        this.count('saturated');
        log.warn(
          {
            provider: model.provider,
            models: err.models,
            reason: err.lastReason,
            retries: chain.retries,
            fallbacks: chain.fallbacks,
            err: err.cause,
          },
          `${PROVIDER_LABELS[model.provider]} no respondió con ningún modelo tras los reintentos`,
        );
        throw gqlError(ErrorCode.UNAVAILABLE, saturatedMessage(model.provider));
      }
      if (controller.signal.aborted) {
        this.count('timeout');
        log.warn(
          {
            timeoutMs: this.opts.timeoutMs,
            provider: chain.provider,
            model: chain.model,
            retries: chain.retries,
            fallbacks: chain.fallbacks,
          },
          'el asistente superó el tiempo máximo',
        );
        throw gqlError(
          ErrorCode.UNAVAILABLE,
          `El asistente tardó más de ${Math.round(this.opts.timeoutMs / 1000)} s en responder; reintenta más tarde.`,
        );
      }
      if (err instanceof GraphQLError) {
        this.count('error');
        throw err;
      }
      this.count('error');
      log.error(
        {
          err,
          provider: chain.provider,
          model: chain.model,
          retries: chain.retries,
          fallbacks: chain.fallbacks,
        },
        'error del asistente',
      );
      throw gqlError(
        ErrorCode.UNAVAILABLE,
        'El asistente no está disponible en este momento; reintenta más tarde.',
      );
    } finally {
      clearTimeout(timer);
      await session?.close().catch(() => {});
    }
  }

  private async loop(
    model: ModelChain,
    session: McpSession,
    mcpTools: McpTool[],
    input: AskInput,
    message: string,
    signal: AbortSignal,
    log: Logger,
  ): Promise<AssistantAnswer> {
    const tools = mcpTools.map(toToolSpec);
    const toolNames = new Set(tools.map((t) => t.name));
    const messages = toMessages(input.history.slice(-this.maxHistoryMessages), message);
    const toolCalls: AssistantToolCall[] = [];
    const started = Date.now();

    for (let round = 0; ; round++) {
      const forceText = round >= this.opts.maxRounds;
      const turn = await model.generate({
        messages,
        systemInstruction: SYSTEM_PROMPT,
        tools,
        forceText,
        signal,
      });

      if (forceText || turn.toolCalls.length === 0) {
        log.info(
          {
            provider: model.provider,
            model: model.model,
            modelVersion: turn.modelVersion,
            rounds: round,
            toolCalls: toolCalls.length,
            tools: toolCalls.map((t) => t.name),
            retries: model.retries,
            fallbacks: model.fallbacks,
            durationMs: Date.now() - started,
          },
          'respuesta del asistente',
        );
        return { message: turn.text.trim() || FALLBACK_MESSAGE, toolCalls };
      }

      messages.push({
        role: 'assistant',
        text: turn.text,
        toolCalls: turn.toolCalls,
        native: turn.native,
      });
      const results: ToolResult[] = [];
      for (const call of turn.toolCalls) {
        const { name, args } = call;
        let isError: boolean;
        let content: string;
        if (!toolNames.has(name)) {
          isError = true;
          content = `La herramienta ${name} no existe.`;
        } else if (call.invalidArgs !== undefined) {
          isError = true;
          content = 'Los argumentos no son un objeto JSON válido.';
        } else {
          try {
            const result = await session.callTool(name, args);
            isError = result.isError;
            content = result.text;
          } catch (err) {
            if (signal.aborted) throw err;
            log.warn({ err, tool: name }, 'falló la llamada a la tool del MCP');
            isError = true;
            content = 'No se pudo consultar la herramienta en este momento.';
          }
        }
        toolCalls.push({
          name,
          arguments: call.invalidArgs ?? JSON.stringify(args),
          isError,
        });
        results.push({ ...(call.id ? { id: call.id } : {}), name, isError, content });
      }
      messages.push({ role: 'tool', results });
    }
  }

  private count(outcome: string): void {
    this.opts.metrics?.assistantRequests.inc({ outcome });
  }
}
