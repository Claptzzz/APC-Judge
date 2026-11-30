import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics.js';
import type { ChatModel, GenerateParams, ModelFailure, ModelTurn } from './provider.js';
import { PROVIDER_LABELS } from './provider.js';

/** Reintentos ante errores transitorios del proveedor de IA (por modelo). */
export interface RetryPolicy {
  /** Reintentos por modelo, sin contar el primer intento (0 = pasar directo al respaldo). */
  maxRetries: number;
  /** Base del backoff exponencial: el reintento `n` espera alrededor de `base · 2^n`. */
  baseDelayMs: number;
  /**
   * Tope de una espera. Si el proveedor pide esperar más (`RetryInfo` de Gemini, `retry-after`
   * de Groq), se pasa al siguiente modelo.
   */
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
};

/** 408 y 429 (cuota / saturación) y los 5xx que Google y Groq documentan como reintentables. */
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Códigos de error de red de Node / undici (fetch). */
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
]);

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * `retryDelay` del detalle `google.rpc.RetryInfo` que trae el cuerpo de un 429 (el `ApiError`
 * de `@google/genai` guarda el cuerpo JSON en `message`).
 */
export function parseRetryDelayMs(message: string): number | undefined {
  let body: unknown;
  try {
    body = JSON.parse(message);
  } catch {
    return undefined;
  }
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  if (!Array.isArray(details)) return undefined;
  for (const d of details) {
    const delay = (d as { retryDelay?: unknown } | null)?.retryDelay;
    const match = typeof delay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(delay) : null;
    if (match) return Math.round(Number(match[1]) * 1000);
  }
  return undefined;
}

/**
 * Header `retry-after-ms` o `retry-after` (segundos o fecha HTTP) de un error con `headers`
 * (`groq-sdk` guarda los headers de la respuesta en el `APIError`).
 */
export function retryAfterFromHeaders(
  headers: unknown,
  now: number = Date.now(),
): number | undefined {
  if (typeof (headers as { get?: unknown } | null)?.get !== 'function') return undefined;
  const get = (name: string): string | null => (headers as Headers).get(name);
  const ms = Number(get('retry-after-ms') ?? NaN);
  if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  const value = get('retry-after');
  if (value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Clasifica un error del SDK del proveedor. `@google/genai` y `groq-sdk` lanzan un error con
 * `status` ante una respuesta HTTP de error; ante un problema de red, `@google/genai` deja pasar
 * el error de `fetch` (`TypeError: fetch failed` con el código en `cause`). El tiempo de espera
 * pedido por el proveedor sale del `RetryInfo` de Gemini (en el cuerpo) o del header
 * `retry-after` (Groq). Lo desconocido es permanente: no se reintenta algo que no sabemos si
 * sirve repetir.
 */
export function classifyModelError(err: unknown): ModelFailure {
  const status =
    typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
  if (typeof status === 'number') {
    if (!TRANSIENT_STATUS.has(status)) return { kind: 'permanent', reason: String(status) };
    const message = err instanceof Error ? err.message : '';
    const retryAfterMs =
      status === 429 || status === 503
        ? (retryAfterFromHeaders((err as { headers?: unknown }).headers) ??
          (status === 429 ? parseRetryDelayMs(message) : undefined))
        : undefined;
    return {
      kind: 'transient',
      reason: String(status),
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    };
  }
  const cause = err instanceof Error ? err.cause : undefined;
  const code = errorCode(err) ?? errorCode(cause);
  if (code && NETWORK_CODES.has(code)) return { kind: 'transient', reason: 'network' };
  if (err instanceof TypeError && err.message === 'fetch failed') {
    return { kind: 'transient', reason: 'network' };
  }
  return { kind: 'permanent', reason: 'unknown' };
}

/** Todos los modelos agotaron sus reintentos con errores transitorios. */
export class ModelsExhaustedError extends Error {
  override name = 'ModelsExhaustedError';

  constructor(
    readonly models: readonly string[],
    readonly lastReason: string,
    options?: ErrorOptions,
  ) {
    super(`El proveedor de IA no respondió con ningún modelo (${models.join(', ')})`, options);
  }
}

/** Espera que se corta (rechaza con el motivo) si se aborta la señal. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ModelChainOptions {
  /** Principal primero, luego los de respaldo en orden. */
  models: readonly ChatModel[];
  policy: RetryPolicy;
  /** Instante (ms epoch) en que vence el presupuesto total de la pregunta. */
  deadline: number;
  logger: Logger;
  metrics?: Pick<Metrics, 'assistantModelRetries' | 'assistantModelFallbacks'>;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Los modelos de una pregunta: cada llamada del ciclo de function calling pasa por aquí.
 * Ante un error transitorio reintenta con backoff exponencial y jitter; si el modelo sigue
 * fallando, pasa al siguiente de la lista y se queda en él el resto de la pregunta (no vuelve
 * a gastar presupuesto en el principal saturado). Nunca espera más allá de `deadline`: si la
 * espera no cabe, pasa al siguiente modelo sin esperar o, si no quedan, se rinde con
 * `ModelsExhaustedError`. Los errores permanentes (400, 401, 403, 404…) se propagan tal cual.
 * Se crea uno por pregunta: guarda el modelo actual y los contadores para el log.
 */
export class ModelChain implements ChatModel {
  private index = 0;
  /** Reintentos hechos en toda la pregunta (todas las llamadas, todos los modelos). */
  retries = 0;
  /** Cambios de modelo en toda la pregunta. */
  fallbacks = 0;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly opts: ModelChainOptions) {
    if (opts.models.length === 0) throw new Error('ModelChain necesita al menos un modelo');
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.sleep = opts.sleep ?? abortableSleep;
  }

  /** Modelo actual: después de una respuesta, el que respondió. */
  get model(): string {
    return this.opts.models[this.index]!.model;
  }

  /** Proveedor del modelo actual. */
  get provider(): ChatModel['provider'] {
    return this.opts.models[this.index]!.provider;
  }

  /** Espera antes del reintento `attempt` (0 = primer reintento); `undefined` = no esperar. */
  delayFor(attempt: number, retryAfterMs: number | undefined): number | undefined {
    const { baseDelayMs, maxDelayMs } = this.opts.policy;
    if (retryAfterMs !== undefined && retryAfterMs > maxDelayMs) return undefined;
    // Exponencial con "equal jitter": la mitad fija y la otra mitad al azar.
    const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    const delay = Math.round(exp / 2 + this.random() * (exp / 2));
    return Math.max(delay, retryAfterMs ?? 0);
  }

  async generate(params: GenerateParams): Promise<ModelTurn> {
    const { models, metrics, logger } = this.opts;
    for (;;) {
      const current = models[this.index]!;
      const result = await this.tryModel(current, params);
      if ('turn' in result) return result.turn;

      const { reason, error } = result;
      const next = models[this.index + 1];
      if (!next) {
        throw new ModelsExhaustedError(
          models.map((m) => m.model),
          reason,
          { cause: error },
        );
      }
      this.index++;
      this.fallbacks++;
      metrics?.assistantModelFallbacks.inc({
        provider: current.provider,
        from: current.model,
        to: next.model,
      });
      logger.warn(
        { provider: current.provider, from: current.model, to: next.model, reason },
        `${PROVIDER_LABELS[current.provider]} sigue fallando; se pasa al modelo de respaldo`,
      );
    }
  }

  /**
   * Un modelo con sus reintentos. Devuelve el turno o el último error transitorio cuando se
   * agotan los reintentos (o la siguiente espera no cabe); los permanentes y los abortos se
   * propagan.
   */
  private async tryModel(
    current: ChatModel,
    params: GenerateParams,
  ): Promise<{ turn: ModelTurn } | { reason: string; error: unknown }> {
    const { policy, logger, metrics } = this.opts;
    for (let attempt = 0; ; attempt++) {
      try {
        return { turn: await current.generate(params) };
      } catch (err) {
        if (params.signal.aborted) throw err;
        const failure = current.classifyError
          ? current.classifyError(err)
          : classifyModelError(err);
        if (failure.kind === 'permanent') throw err;
        const { reason } = failure;
        if (attempt >= policy.maxRetries) return { reason, error: err };
        const delayMs = this.delayFor(attempt, failure.retryAfterMs);
        if (delayMs === undefined || this.now() + delayMs >= this.opts.deadline) {
          return { reason, error: err };
        }
        this.retries++;
        metrics?.assistantModelRetries.inc({
          provider: current.provider,
          model: current.model,
          reason,
        });
        logger.warn(
          {
            provider: current.provider,
            model: current.model,
            reason,
            attempt: attempt + 1,
            delayMs,
          },
          `error transitorio de ${PROVIDER_LABELS[current.provider]}; se reintenta`,
        );
        await this.sleep(delayMs, params.signal);
      }
    }
  }
}
