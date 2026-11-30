import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_GROQ_MODEL, loadConfig } from './config.js';

const base = { KAFKA_BROKERS: 'localhost:9092' };

describe('loadConfig', () => {
  it('valores por defecto y group id único por réplica', () => {
    const c = loadConfig(base, 'bff-7f9c');
    expect(c).toMatchObject({
      nodeEnv: 'development',
      port: 4000,
      corsOrigins: ['http://localhost:5173'],
      grpc: { users: 'localhost:50051', ranking: 'localhost:50054', timeoutMs: 3000 },
      kafka: { brokers: ['localhost:9092'], clientId: 'bff', groupId: 'bff-bff-7f9c' },
      jwt: { issuer: 'juez-users', audience: 'juez' },
      graphql: { maxDepth: 10, introspection: true },
      assistant: {
        mcpUrl: 'http://localhost:4100/mcp',
        setting: 'auto',
        provider: undefined,
        maxRounds: 5,
        timeoutMs: 30_000,
      },
    });
  });

  it('CORS y brokers aceptan listas separadas por coma', () => {
    const c = loadConfig(
      { ...base, KAFKA_BROKERS: 'a:1, b:2', BFF_CORS_ORIGIN: 'http://a.cl, http://b.cl' },
      'h',
    );
    expect(c.kafka.brokers).toEqual(['a:1', 'b:2']);
    expect(c.corsOrigins).toEqual(['http://a.cl', 'http://b.cl']);
  });

  it('producción desactiva la introspección', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'production' }, 'h').graphql.introspection).toBe(false);
  });

  it('Gemini con API key (AI Studio)', () => {
    const c = loadConfig({ ...base, GEMINI_API_KEY: 'k', GOOGLE_GENAI_USE_VERTEXAI: 'false' }, 'h');
    expect(c.assistant.provider).toEqual({
      name: 'gemini',
      auth: { mode: 'api-key', apiKey: 'k' },
      model: 'gemini-3.8-flash',
      fallbackModels: [],
    });
  });

  it('Gemini con Vertex AI', () => {
    const c = loadConfig(
      {
        ...base,
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        GOOGLE_CLOUD_PROJECT: 'p',
        GOOGLE_CLOUD_LOCATION: 'us-central1',
        GEMINI_API_KEY: 'ignorada',
      },
      'h',
    );
    expect(c.assistant.provider).toMatchObject({
      name: 'gemini',
      auth: { mode: 'vertex', project: 'p', location: 'us-central1' },
    });
  });

  it('sin configuración de Gemini el BFF arranca igual con el asistente deshabilitado', () => {
    const sinKey = loadConfig({ ...base, GEMINI_API_KEY: '' }, 'h');
    expect(sinKey.assistant.provider).toBeUndefined();
    expect(sinKey.assistant.disabledReason).toMatch(/GEMINI_API_KEY/);
    const vertexIncompleto = loadConfig(
      { ...base, GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_LOCATION: '' },
      'h',
    );
    expect(vertexIncompleto.assistant.provider).toBeUndefined();
    expect(vertexIncompleto.assistant.disabledReason).toMatch(/GOOGLE_CLOUD_PROJECT/);
  });

  it('modelos de respaldo y reintentos de Gemini', () => {
    const def = loadConfig(base, 'h');
    expect(def.assistant.provider).toBeUndefined();
    expect(def.assistant.retry).toEqual({ maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 8000 });

    const c = loadConfig(
      {
        ...base,
        GEMINI_API_KEY: 'k',
        GEMINI_MODEL: 'principal',
        GEMINI_FALLBACK_MODELS: ' respaldo-1, principal ,, respaldo-2,respaldo-1 ',
        BFF_ASSISTANT_GEMINI_MAX_RETRIES: '0',
        BFF_ASSISTANT_GEMINI_RETRY_BASE_MS: '200',
        BFF_ASSISTANT_GEMINI_RETRY_MAX_MS: '2000',
      },
      'h',
    );
    // Sin repetidos ni el principal, en el orden dado.
    expect(c.assistant.provider).toMatchObject({
      name: 'gemini',
      model: 'principal',
      fallbackModels: ['respaldo-1', 'respaldo-2'],
    });
    expect(c.assistant.retry).toEqual({ maxRetries: 0, baseDelayMs: 200, maxDelayMs: 2000 });

    expect(() =>
      loadConfig(
        {
          ...base,
          BFF_ASSISTANT_GEMINI_RETRY_BASE_MS: '5000',
          BFF_ASSISTANT_GEMINI_RETRY_MAX_MS: '1000',
        },
        'h',
      ),
    ).toThrow(/BFF_ASSISTANT_GEMINI_RETRY_MAX_MS/);
    expect(() => loadConfig({ ...base, BFF_ASSISTANT_GEMINI_MAX_RETRIES: '-1' }, 'h')).toThrow(
      ConfigError,
    );
  });

  describe('ASSISTANT_PROVIDER', () => {
    const gemini = { GEMINI_API_KEY: 'gk' };
    const groq = { GROQ_API_KEY: 'qk' };

    it('auto (por defecto): Groq si hay GROQ_API_KEY, aunque Gemini esté configurado', () => {
      const c = loadConfig({ ...base, ...gemini, ...groq }, 'h');
      expect(c.assistant.setting).toBe('auto');
      expect(c.assistant.provider).toEqual({
        name: 'groq',
        apiKey: 'qk',
        model: DEFAULT_GROQ_MODEL,
      });
      expect(c.assistant.disabledReason).toBeUndefined();
    });

    it('auto: sin GROQ_API_KEY usa Gemini si está configurado', () => {
      const c = loadConfig({ ...base, ...gemini, GROQ_API_KEY: '' }, 'h');
      expect(c.assistant.provider).toMatchObject({ name: 'gemini', model: 'gemini-3.8-flash' });
    });

    it('auto: sin ninguno queda deshabilitado y explica por qué', () => {
      const c = loadConfig({ ...base, ASSISTANT_PROVIDER: '' }, 'h');
      expect(c.assistant.setting).toBe('auto');
      expect(c.assistant.provider).toBeUndefined();
      expect(c.assistant.disabledReason).toMatch(/GROQ_API_KEY.*GEMINI_API_KEY/);
    });

    it('groq explícito: usa GROQ_MODEL; sin key queda deshabilitado (no cae a Gemini)', () => {
      const c = loadConfig(
        { ...base, ...groq, ASSISTANT_PROVIDER: 'groq', GROQ_MODEL: 'otro/modelo' },
        'h',
      );
      expect(c.assistant.provider).toEqual({ name: 'groq', apiKey: 'qk', model: 'otro/modelo' });
      const sinKey = loadConfig({ ...base, ...gemini, ASSISTANT_PROVIDER: 'groq' }, 'h');
      expect(sinKey.assistant.provider).toBeUndefined();
      expect(sinKey.assistant.disabledReason).toMatch(
        /ASSISTANT_PROVIDER=groq requiere GROQ_API_KEY/,
      );
    });

    it('gemini explícito: ignora GROQ_API_KEY; sin Gemini queda deshabilitado', () => {
      const c = loadConfig({ ...base, ...gemini, ...groq, ASSISTANT_PROVIDER: 'Gemini' }, 'h');
      expect(c.assistant.provider).toMatchObject({ name: 'gemini' });
      const sinGemini = loadConfig({ ...base, ...groq, ASSISTANT_PROVIDER: 'gemini' }, 'h');
      expect(sinGemini.assistant.provider).toBeUndefined();
      expect(sinGemini.assistant.disabledReason).toMatch(
        /ASSISTANT_PROVIDER=gemini.*GEMINI_API_KEY/,
      );
    });

    it('GROQ_MODEL vacía usa el modelo por defecto; un valor desconocido es inválido', () => {
      const c = loadConfig({ ...base, ...groq, GROQ_MODEL: '  ' }, 'h');
      expect(c.assistant.provider).toMatchObject({ model: DEFAULT_GROQ_MODEL });
      expect(() => loadConfig({ ...base, ASSISTANT_PROVIDER: 'openai' }, 'h')).toThrow(
        /ASSISTANT_PROVIDER/,
      );
    });
  });

  it('variables inválidas → ConfigError con el detalle', () => {
    expect(() => loadConfig({}, 'h')).toThrow(ConfigError);
    try {
      loadConfig({ ...base, BFF_PORT: 'abc', MCP_URL: 'no-url' }, 'h');
    } catch (err) {
      expect((err as ConfigError).issues.join('\n')).toMatch(/BFF_PORT/);
      expect((err as ConfigError).issues.join('\n')).toMatch(/MCP_URL/);
    }
  });
});
