import { hostname } from 'node:os';
import { z } from 'zod';

const port = z.coerce.number().int().min(0).max(65535);
const positiveInt = z.coerce.number().int().positive();
const nonNegativeInt = z.coerce.number().int().min(0);
const nonEmpty = z.string().trim().min(1);
/** Variable opcional: vacía (`GEMINI_API_KEY=` en .env.example) equivale a no definida. */
const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));
const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

/**
 * Modelo de Groq por defecto: production en https://console.groq.com/docs/models y con tool use
 * según https://console.groq.com/docs/tool-use (verificado el 2026-11-30).
 */
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  BFF_PORT: port.default(4000),
  BFF_CORS_ORIGIN: nonEmpty.default('http://localhost:5173'),

  USERS_GRPC_ADDR: nonEmpty.default('localhost:50051'),
  PROBLEMS_GRPC_ADDR: nonEmpty.default('localhost:50052'),
  SUBMISSIONS_GRPC_ADDR: nonEmpty.default('localhost:50053'),
  RANKING_GRPC_ADDR: nonEmpty.default('localhost:50054'),

  KAFKA_BROKERS: nonEmpty,
  BFF_KAFKA_CLIENT_ID: nonEmpty.default('bff'),
  BFF_KAFKA_GROUP_ID: nonEmpty.default('bff'),

  JWT_ISSUER: nonEmpty.default('juez-users'),
  JWT_AUDIENCE: nonEmpty.default('juez'),

  MCP_URL: z.url().default('http://localhost:4100/mcp'),

  /** `auto`: Groq si hay GROQ_API_KEY; si no, Gemini si está configurado; si no, deshabilitado. */
  ASSISTANT_PROVIDER: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => v || 'auto')
    .pipe(z.enum(['auto', 'gemini', 'groq']))
    .default('auto'),
  GROQ_API_KEY: optionalText,
  GROQ_MODEL: optionalText.transform((v) => v ?? DEFAULT_GROQ_MODEL),

  GOOGLE_GENAI_USE_VERTEXAI: bool,
  GEMINI_API_KEY: optionalText,
  GOOGLE_CLOUD_PROJECT: optionalText,
  GOOGLE_CLOUD_LOCATION: optionalText,
  GEMINI_MODEL: nonEmpty.default('gemini-3.8-flash'),
  /** Modelos de respaldo separados por coma, en orden; vacía = sin respaldo. */
  GEMINI_FALLBACK_MODELS: z.string().default(''),

  // Opcionales propias del BFF (no están en .env.example; ver la ficha).
  BFF_GRPC_TIMEOUT_MS: positiveInt.default(3000),
  BFF_GRAPHQL_MAX_DEPTH: positiveInt.default(10),
  BFF_ASSISTANT_RATE_LIMIT_PER_MINUTE: positiveInt.default(10),
  BFF_ASSISTANT_TIMEOUT_MS: positiveInt.default(30_000),
  BFF_ASSISTANT_MAX_ROUNDS: positiveInt.max(20).default(5),
  BFF_ASSISTANT_GEMINI_MAX_RETRIES: nonNegativeInt.max(10).default(2),
  BFF_ASSISTANT_GEMINI_RETRY_BASE_MS: positiveInt.default(1_000),
  BFF_ASSISTANT_GEMINI_RETRY_MAX_MS: positiveInt.default(8_000),
});

/** Cómo se autentica el BFF contra Gemini. */
export type GeminiAuth =
  { mode: 'api-key'; apiKey: string } | { mode: 'vertex'; project: string; location: string };

export type AssistantProviderSetting = 'auto' | 'gemini' | 'groq';

/** Proveedor activo del asistente con su modelo (y respaldos, solo Gemini). */
export type AssistantProviderConfig =
  | { name: 'gemini'; auth: GeminiAuth; model: string; fallbackModels: string[] }
  | { name: 'groq'; apiKey: string; model: string };

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  logLevel: string;
  port: number;
  corsOrigins: string[];
  grpc: {
    users: string;
    problems: string;
    submissions: string;
    ranking: string;
    timeoutMs: number;
  };
  kafka: {
    brokers: string[];
    clientId: string;
    /** Group id efectivo: prefijo + hostname (único por réplica). */
    groupId: string;
  };
  jwt: { issuer: string; audience: string };
  graphql: { maxDepth: number; introspection: boolean };
  assistant: {
    mcpUrl: string;
    /** Valor de `ASSISTANT_PROVIDER`. */
    setting: AssistantProviderSetting;
    /** Proveedor elegido; `undefined` = asistente deshabilitado. */
    provider: AssistantProviderConfig | undefined;
    /** Reintentos ante errores transitorios del proveedor, por modelo. */
    retry: { maxRetries: number; baseDelayMs: number; maxDelayMs: number };
    /** Por qué está deshabilitado (para el log de arranque). */
    disabledReason: string | undefined;
    rateLimitPerMinute: number;
    timeoutMs: number;
    maxRounds: number;
  };
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Configuración inválida:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

type Env = z.infer<typeof envSchema>;

function geminiAuth(e: Env): { auth: GeminiAuth } | { disabledReason: string } {
  if (e.GOOGLE_GENAI_USE_VERTEXAI) {
    if (!e.GOOGLE_CLOUD_PROJECT || !e.GOOGLE_CLOUD_LOCATION) {
      return {
        disabledReason:
          'GOOGLE_GENAI_USE_VERTEXAI=true requiere GOOGLE_CLOUD_PROJECT y GOOGLE_CLOUD_LOCATION',
      };
    }
    return {
      auth: { mode: 'vertex', project: e.GOOGLE_CLOUD_PROJECT, location: e.GOOGLE_CLOUD_LOCATION },
    };
  }
  if (!e.GEMINI_API_KEY) {
    return {
      disabledReason: 'falta GEMINI_API_KEY (o GOOGLE_GENAI_USE_VERTEXAI=true con Vertex AI)',
    };
  }
  return { auth: { mode: 'api-key', apiKey: e.GEMINI_API_KEY } };
}

/**
 * Elige el proveedor según `ASSISTANT_PROVIDER`. Con un proveedor explícito no se cae al otro:
 * si falta su configuración, el asistente queda deshabilitado (y el log dice por qué).
 */
export function selectProvider(e: Env): {
  provider: AssistantProviderConfig | undefined;
  disabledReason: string | undefined;
} {
  const groq = (apiKey: string): AssistantProviderConfig => ({
    name: 'groq',
    apiKey,
    model: e.GROQ_MODEL,
  });
  const gemini = (auth: GeminiAuth): AssistantProviderConfig => ({
    name: 'gemini',
    auth,
    model: e.GEMINI_MODEL,
    fallbackModels: [...new Set(splitList(e.GEMINI_FALLBACK_MODELS))].filter(
      (m) => m !== e.GEMINI_MODEL,
    ),
  });
  switch (e.ASSISTANT_PROVIDER) {
    case 'groq':
      return e.GROQ_API_KEY
        ? { provider: groq(e.GROQ_API_KEY), disabledReason: undefined }
        : { provider: undefined, disabledReason: 'ASSISTANT_PROVIDER=groq requiere GROQ_API_KEY' };
    case 'gemini': {
      const g = geminiAuth(e);
      return 'auth' in g
        ? { provider: gemini(g.auth), disabledReason: undefined }
        : { provider: undefined, disabledReason: `ASSISTANT_PROVIDER=gemini: ${g.disabledReason}` };
    }
    case 'auto': {
      if (e.GROQ_API_KEY) return { provider: groq(e.GROQ_API_KEY), disabledReason: undefined };
      const g = geminiAuth(e);
      return 'auth' in g
        ? { provider: gemini(g.auth), disabledReason: undefined }
        : {
            provider: undefined,
            disabledReason: `ASSISTANT_PROVIDER=auto sin proveedor configurado: falta GROQ_API_KEY y ${g.disabledReason}`,
          };
    }
  }
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  host: string = hostname(),
): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`),
    );
  }
  const e = parsed.data;
  if (e.BFF_ASSISTANT_GEMINI_RETRY_MAX_MS < e.BFF_ASSISTANT_GEMINI_RETRY_BASE_MS) {
    throw new ConfigError([
      'BFF_ASSISTANT_GEMINI_RETRY_MAX_MS: debe ser mayor o igual que BFF_ASSISTANT_GEMINI_RETRY_BASE_MS',
    ]);
  }
  return {
    nodeEnv: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    port: e.BFF_PORT,
    corsOrigins: splitList(e.BFF_CORS_ORIGIN),
    grpc: {
      users: e.USERS_GRPC_ADDR,
      problems: e.PROBLEMS_GRPC_ADDR,
      submissions: e.SUBMISSIONS_GRPC_ADDR,
      ranking: e.RANKING_GRPC_ADDR,
      timeoutMs: e.BFF_GRPC_TIMEOUT_MS,
    },
    kafka: {
      brokers: splitList(e.KAFKA_BROKERS),
      clientId: e.BFF_KAFKA_CLIENT_ID,
      groupId: `${e.BFF_KAFKA_GROUP_ID}-${host}`,
    },
    jwt: { issuer: e.JWT_ISSUER, audience: e.JWT_AUDIENCE },
    graphql: { maxDepth: e.BFF_GRAPHQL_MAX_DEPTH, introspection: e.NODE_ENV !== 'production' },
    assistant: {
      mcpUrl: e.MCP_URL,
      setting: e.ASSISTANT_PROVIDER,
      ...selectProvider(e),
      retry: {
        maxRetries: e.BFF_ASSISTANT_GEMINI_MAX_RETRIES,
        baseDelayMs: e.BFF_ASSISTANT_GEMINI_RETRY_BASE_MS,
        maxDelayMs: e.BFF_ASSISTANT_GEMINI_RETRY_MAX_MS,
      },
      rateLimitPerMinute: e.BFF_ASSISTANT_RATE_LIMIT_PER_MINUTE,
      timeoutMs: e.BFF_ASSISTANT_TIMEOUT_MS,
      maxRounds: e.BFF_ASSISTANT_MAX_ROUNDS,
    },
  };
}
