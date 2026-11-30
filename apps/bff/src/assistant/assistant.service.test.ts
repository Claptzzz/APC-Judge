import { ApiError } from '@google/genai';
import type { Content } from '@google/genai';
import { GraphQLError } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMetrics } from '../metrics.js';
import { silentLogger } from '../test-utils/fixtures.js';
import { AssistantService, SATURATED_MESSAGE, toMessages } from './assistant.service.js';
import type { AssistantOptions, AskInput } from './assistant.service.js';
import { toContents, toFunctionDeclaration } from './gemini.js';
import type { McpConnector, McpSession, McpTool } from './mcp.js';
import { toToolSpec } from './provider.js';
import type { ChatModel, GenerateParams, ModelTurn } from './provider.js';
import { SYSTEM_PROMPT } from './prompt.js';
import { SlidingWindowRateLimiter } from './rate-limiter.js';

const TOOLS: McpTool[] = [
  {
    name: 'ver_submission',
    description: 'Detalle de una submission',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'ver_problema',
    description: 'Problema',
    inputSchema: { type: 'object', properties: {} },
  },
];

const text = (t: string): ModelTurn => ({
  native: { provider: 'gemini', value: { role: 'model', parts: [{ text: t }] } },
  toolCalls: [],
  text: t,
  modelVersion: 'gemini-test-001',
});

const call = (name: string, args: Record<string, unknown>, id?: string): ModelTurn => ({
  native: {
    provider: 'gemini',
    value: {
      role: 'model',
      parts: [{ functionCall: { name, args, ...(id && { id }) }, thoughtSignature: 'sig' }],
    },
  },
  toolCalls: [{ name, args, ...(id && { id }) }],
  text: '',
  modelVersion: 'gemini-test-001',
});

/** Lo que recibiría Gemini con los mensajes de una llamada (traducción del proveedor). */
const geminiContents = (p: GenerateParams): Content[] => toContents(p.messages);

function fakeSession(overrides: Partial<McpSession> = {}) {
  return {
    listTools: vi.fn(async () => TOOLS),
    callTool: vi.fn(async (name: string) => ({
      isError: false,
      text: `resultado de ${name}: WRONG_ANSWER en el caso 2`,
    })),
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

function setup(
  turns: Array<ModelTurn | ((p: GenerateParams) => Promise<ModelTurn>)>,
  opts: Partial<AssistantOptions> & { session?: ReturnType<typeof fakeSession> } = {},
) {
  const session = opts.session ?? fakeSession();
  const mcp: McpConnector & { connect: ReturnType<typeof vi.fn> } = {
    connect: vi.fn(async () => session),
  };
  // Copia de los mensajes en cada llamada (el arreglo se sigue modificando después).
  const seen: GenerateParams[] = [];
  let i = 0;
  const model: ChatModel & { generate: ReturnType<typeof vi.fn> } = {
    provider: 'gemini',
    model: 'gemini-test',
    generate: vi.fn(async (p: GenerateParams) => {
      seen.push({ ...p, messages: structuredClone(p.messages) });
      const t = turns[Math.min(i++, turns.length - 1)]!;
      return typeof t === 'function' ? t(p) : t;
    }),
  };
  const metrics = createMetrics({ defaultMetrics: false });
  const service = new AssistantService({
    model,
    mcp,
    logger: silentLogger,
    metrics,
    maxRounds: 5,
    timeoutMs: 2000,
    rateLimitPerMinute: 10,
    ...opts,
  });
  return { service, model, mcp, session, seen, metrics };
}

const input = (overrides: Partial<AskInput> = {}): AskInput => ({
  userId: 'u1',
  token: 'jwt-crudo',
  requestId: 'req-1',
  message: '¿Por qué mi submission s1 dio WA?',
  history: [],
  ...overrides,
});

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    expect(err).toBeInstanceOf(GraphQLError);
    return (err as GraphQLError).extensions.code as string;
  }
}

describe('AssistantService', () => {
  it('responde sin tools cuando el modelo no las pide', async () => {
    const { service, mcp, seen, session } = setup([text('Hola, ¿en qué te ayudo?')]);
    const answer = await service.ask(input({ message: 'hola' }));
    expect(answer).toEqual({ message: 'Hola, ¿en qué te ayudo?', toolCalls: [] });
    expect(mcp.connect).toHaveBeenCalledWith({
      token: 'jwt-crudo',
      requestId: 'req-1',
      signal: expect.any(AbortSignal),
    });
    expect(seen[0]!.systemInstruction).toBe(SYSTEM_PROMPT);
    expect(seen[0]!.forceText).toBe(false);
    expect(seen[0]!.tools.map((d) => d.name)).toEqual(['ver_submission', 'ver_problema']);
    expect(session.close).toHaveBeenCalled();
  });

  it('ciclo de function calling: ejecuta la tool en el MCP y devuelve el resultado a Gemini', async () => {
    const { service, session, seen } = setup([
      call('ver_submission', { id: 's1' }, 'call-1'),
      text('Tu submission falló en el caso 2: revisa los casos borde.'),
    ]);
    const answer = await service.ask(
      input({
        history: [
          { role: 'USER', content: 'hola' },
          { role: 'ASSISTANT', content: 'hola!' },
        ],
      }),
    );
    expect(answer).toEqual({
      message: 'Tu submission falló en el caso 2: revisa los casos borde.',
      toolCalls: [{ name: 'ver_submission', arguments: '{"id":"s1"}', isError: false }],
    });
    expect(session.callTool).toHaveBeenCalledWith('ver_submission', { id: 's1' });
    const second = geminiContents(seen[1]!);
    expect(second.map((c) => c.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
    // Se devuelve el contenido del modelo tal cual (con la thought signature).
    expect(second[3]!.parts![0]).toMatchObject({ thoughtSignature: 'sig' });
    expect(second[4]!.parts![0]).toEqual({
      functionResponse: {
        id: 'call-1',
        name: 'ver_submission',
        response: { output: 'resultado de ver_submission: WRONG_ANSWER en el caso 2' },
      },
    });
  });

  it('errores de la tool vuelven a Gemini como `error` y se marcan isError', async () => {
    const session = fakeSession({
      callTool: vi
        .fn()
        .mockResolvedValueOnce({ isError: true, text: 'La submission s9 no existe.' })
        .mockRejectedValueOnce(new Error('socket hang up')),
    });
    const { service, seen } = setup(
      [
        {
          ...call('ver_submission', { id: 's9' }),
          toolCalls: [
            { name: 'ver_submission', args: { id: 's9' } },
            { name: 'ver_problema', args: {} },
            { name: 'borrar_todo', args: {} },
          ],
        },
        text('No encontré esa submission.'),
      ],
      { session },
    );
    const answer = await service.ask(input());
    expect(answer.toolCalls).toEqual([
      { name: 'ver_submission', arguments: '{"id":"s9"}', isError: true },
      { name: 'ver_problema', arguments: '{}', isError: true },
      { name: 'borrar_todo', arguments: '{}', isError: true },
    ]);
    const responses = geminiContents(seen[1]!)
      .at(-1)!
      .parts!.map((p) => p.functionResponse?.response);
    expect(responses).toEqual([
      { error: 'La submission s9 no existe.' },
      { error: 'No se pudo consultar la herramienta en este momento.' },
      { error: 'La herramienta borrar_todo no existe.' },
    ]);
    // Una tool que no está en tools/list nunca se llama.
    expect(session.callTool).toHaveBeenCalledTimes(2);
  });

  it('tope de rondas: tras 5 rondas de tools pide una respuesta final sin tools', async () => {
    const { service, model, session, seen } = setup([
      ...Array.from({ length: 5 }, (_, i) => call('ver_problema', { n: i })),
      async (p) => (p.forceText ? text('Respuesta con lo que tengo.') : call('ver_problema', {})),
    ]);
    const answer = await service.ask(input());
    expect(session.callTool).toHaveBeenCalledTimes(5);
    expect(model.generate).toHaveBeenCalledTimes(6);
    expect(seen.map((p) => p.forceText)).toEqual([false, false, false, false, false, true]);
    expect(answer.toolCalls).toHaveLength(5);
    expect(answer.message).toBe('Respuesta con lo que tengo.');
  });

  it('si el modelo insiste en tools en la ronda final, usa un mensaje de respaldo', async () => {
    const { service } = setup([call('ver_problema', {})], { maxRounds: 1 });
    const answer = await service.ask(input());
    expect(answer.toolCalls).toHaveLength(1);
    expect(answer.message).toMatch(/No pude armar una respuesta/);
  });

  it('rate limit por usuario: 10 por minuto', async () => {
    const { service, model, metrics } = setup([text('ok')], { rateLimitPerMinute: 10 });
    for (let i = 0; i < 10; i++) await service.ask(input());
    const err = await service.ask(input()).catch((e: GraphQLError) => e);
    expect(err).toBeInstanceOf(GraphQLError);
    expect((err as GraphQLError).extensions).toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterSeconds: expect.any(Number),
    });
    // Otro usuario no se ve afectado.
    await expect(service.ask(input({ userId: 'u2' }))).resolves.toBeDefined();
    expect(model.generate).toHaveBeenCalledTimes(11);
    expect(await metrics.registry.getSingleMetricAsString('assistant_requests_total')).toContain(
      'outcome="rate_limited"',
    );
  });

  it('sin Gemini → ASSISTANT_DISABLED (sin tocar el MCP)', async () => {
    const { service, mcp } = setup([text('x')], { model: undefined });
    expect(await codeOf(service.ask(input()))).toBe('ASSISTANT_DISABLED');
    expect(mcp.connect).not.toHaveBeenCalled();
  });

  it('valida la entrada', async () => {
    const { service } = setup([text('x')], { maxMessageChars: 10 });
    expect(await codeOf(service.ask(input({ message: '   ' })))).toBe('BAD_USER_INPUT');
    expect(await codeOf(service.ask(input({ message: 'x'.repeat(11) })))).toBe('BAD_USER_INPUT');
    expect(
      await codeOf(
        service.ask(
          input({ message: 'hola', history: [{ role: 'USER', content: 'y'.repeat(11) }] }),
        ),
      ),
    ).toBe('BAD_USER_INPUT');
  });

  it('recorta el historial a los últimos mensajes', async () => {
    const { service, seen } = setup([text('ok')], { maxHistoryMessages: 2 });
    await service.ask(
      input({
        message: 'm',
        history: ['a', 'b', 'c'].map((content) => ({ role: 'USER' as const, content })),
      }),
    );
    expect(seen[0]!.messages.map((m) => (m.role === 'user' ? m.text : m.role))).toEqual([
      'b',
      'c',
      'm',
    ]);
  });

  it('MCP caído → UNAVAILABLE', async () => {
    const { service, mcp, model } = setup([text('x')]);
    mcp.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await codeOf(service.ask(input()))).toBe('UNAVAILABLE');
    expect(model.generate).not.toHaveBeenCalled();
  });

  it('error de Gemini → UNAVAILABLE y cierra la sesión MCP', async () => {
    const { service, session } = setup([
      async () => {
        throw Object.assign(new Error('forbidden'), { status: 403 });
      },
    ]);
    const err = await service.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toMatch(/no está disponible/);
    expect(session.close).toHaveBeenCalled();
  });

  it('timeout total → UNAVAILABLE con mensaje claro y aborta la llamada en curso', async () => {
    let aborted = false;
    const { service } = setup(
      [
        (p) =>
          new Promise<ModelTurn>((_resolve, reject) => {
            p.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      ],
      { timeoutMs: 50 },
    );
    const err = await service.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toMatch(/tardó más de/);
    expect(aborted).toBe(true);
  });
});

describe('conversiones', () => {
  it('tool del MCP → function declaration sin $schema', () => {
    expect(toFunctionDeclaration(toToolSpec(TOOLS[0]!))).toEqual({
      name: 'ver_submission',
      description: 'Detalle de una submission',
      parametersJsonSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    });
    expect(
      toFunctionDeclaration(toToolSpec({ name: 'x', inputSchema: { type: 'object' } })).description,
    ).toBe('');
  });

  it('historial → contenidos de Gemini', () => {
    expect(toContents(toMessages([{ role: 'ASSISTANT', content: 'a' }], 'b'))).toEqual([
      { role: 'model', parts: [{ text: 'a' }] },
      { role: 'user', parts: [{ text: 'b' }] },
    ]);
  });
});

describe('SlidingWindowRateLimiter', () => {
  it('libera cupo cuando pasa la ventana', () => {
    let now = 0;
    const limiter = new SlidingWindowRateLimiter(2, 1000, () => now);
    expect(limiter.tryAcquire('a').allowed).toBe(true);
    now = 100;
    expect(limiter.tryAcquire('a').allowed).toBe(true);
    expect(limiter.tryAcquire('a')).toEqual({ allowed: false, retryAfterMs: 900 });
    now = 1001;
    expect(limiter.tryAcquire('a').allowed).toBe(true);
  });
});

describe('AssistantService: resiliencia ante errores de Gemini', () => {
  const apiError = (status: number) =>
    new ApiError({ message: JSON.stringify({ error: { code: status } }), status });

  type Step = ModelTurn | Error | ((p: GenerateParams) => Promise<ModelTurn>);

  function scripted(name: string, steps: Step[]) {
    let i = 0;
    /** Copia de los contenidos de cada llamada (el arreglo se sigue modificando después). */
    const seen: Content[][] = [];
    const model = {
      provider: 'gemini' as const,
      model: name,
      generate: vi.fn(async (p: GenerateParams): Promise<ModelTurn> => {
        seen.push(structuredClone(toContents(p.messages)));
        const step = steps[Math.min(i++, steps.length - 1)]!;
        if (step instanceof Error) throw step;
        return typeof step === 'function' ? step(p) : step;
      }),
    } satisfies ChatModel;
    return Object.assign(model, { seen });
  }

  function resilient(
    primary: ChatModel,
    fallbackModels: ChatModel[] = [],
    opts: Partial<AssistantOptions> = {},
  ) {
    const session = fakeSession();
    const metrics = createMetrics({ defaultMetrics: false });
    const service = new AssistantService({
      model: primary,
      fallbackModels,
      mcp: { connect: vi.fn(async () => session) },
      logger: silentLogger,
      metrics,
      maxRounds: 5,
      timeoutMs: 30_000,
      rateLimitPerMinute: 10,
      retry: { baseDelayMs: 1, maxDelayMs: 4 },
      random: () => 0.5,
      ...opts,
    });
    return { service, session, metrics };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reintenta ante 503 y responde', async () => {
    const primary = scripted('principal', [apiError(503), text('listo')]);
    const { service, metrics } = resilient(primary);
    await expect(service.ask(input())).resolves.toEqual({ message: 'listo', toolCalls: [] });
    expect(primary.generate).toHaveBeenCalledTimes(2);
    expect(
      await metrics.registry.getSingleMetricAsString('assistant_model_retries_total'),
    ).toContain('provider="gemini",model="principal",reason="503",service="bff"} 1');
  });

  it('reintenta ante 429 y responde', async () => {
    const primary = scripted('principal', [apiError(429), apiError(429), text('listo')]);
    const { service } = resilient(primary);
    await expect(service.ask(input())).resolves.toMatchObject({ message: 'listo' });
    expect(primary.generate).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 404])('no reintenta ante %i (ni usa el respaldo)', async (status) => {
    const primary = scripted('principal', [apiError(status), text('no')]);
    const backup = scripted('respaldo', [text('no')]);
    const { service, metrics } = resilient(primary, [backup]);
    const err = await service.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).not.toBe(SATURATED_MESSAGE);
    expect(primary.generate).toHaveBeenCalledTimes(1);
    expect(backup.generate).not.toHaveBeenCalled();
    expect(await metrics.registry.getSingleMetricAsString('assistant_requests_total')).toContain(
      'outcome="error",service="bff"} 1',
    );
  });

  it('pasa al modelo de respaldo en cualquier llamada del ciclo, no solo en la primera', async () => {
    // Ronda 0: el principal pide una tool. Ronda 1: el principal está saturado → respaldo.
    const primary = scripted('principal', [call('ver_submission', { id: 's1' }), apiError(503)]);
    const backup = scripted('respaldo', [call('ver_problema', {}), text('Falla en el caso 2.')]);
    const { service, session, metrics } = resilient(primary, [backup]);
    const answer = await service.ask(input());
    expect(answer.message).toBe('Falla en el caso 2.');
    expect(answer.toolCalls.map((t) => t.name)).toEqual(['ver_submission', 'ver_problema']);
    expect(session.callTool).toHaveBeenCalledTimes(2);
    // 1 éxito + 3 intentos fallidos (2 reintentos); después se queda en el respaldo.
    expect(primary.generate).toHaveBeenCalledTimes(4);
    expect(backup.generate).toHaveBeenCalledTimes(2);
    // El respaldo recibe la conversación completa (con el resultado de la primera tool).
    const sent = backup.seen[0]!;
    expect(sent.at(-1)!.parts![0]!.functionResponse!.name).toBe('ver_submission');
    expect(
      await metrics.registry.getSingleMetricAsString('assistant_model_fallbacks_total'),
    ).toContain('provider="gemini",from="principal",to="respaldo",service="bff"} 1');
  });

  it('si todos los modelos fallan: UNAVAILABLE con el mensaje de proveedor saturado', async () => {
    const primary = scripted('principal', [apiError(503)]);
    const backup = scripted('respaldo', [apiError(429)]);
    const { service, session, metrics } = resilient(primary, [backup]);
    const err = await service.ask(input()).catch((e: GraphQLError) => e);
    expect(err).toBeInstanceOf(GraphQLError);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toBe(SATURATED_MESSAGE);
    expect((err as GraphQLError).message).toMatch(/proveedor de IA.*saturado/);
    expect(primary.generate).toHaveBeenCalledTimes(3);
    expect(backup.generate).toHaveBeenCalledTimes(3);
    expect(session.close).toHaveBeenCalled();
    expect(await metrics.registry.getSingleMetricAsString('assistant_requests_total')).toContain(
      'outcome="saturated",service="bff"} 1',
    );
  });

  /** Un intento que tarda `ms` (con timers falsos) y luego responde 503; se corta al abortar. */
  const slow503 =
    (ms: number) =>
    (p: GenerateParams): Promise<ModelTurn> =>
      new Promise((_resolve, reject) => {
        const t = setTimeout(() => reject(apiError(503)), ms);
        p.signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });

  it('presupuesto de 30 s: los reintentos nunca lo exceden', async () => {
    vi.useFakeTimers();
    // Cada intento tarda 12 s: 12 s + espera + 12 s + espera → el tercero se corta a los 30 s.
    const primary = scripted('principal', [slow503(12_000)]);
    const { service } = resilient(primary, [], { retry: {} }); // política por defecto
    const start = Date.now();
    let settledAt: number | undefined;
    const result = service.ask(input()).catch((e: GraphQLError) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await result;
    expect(settledAt! - start).toBe(30_000);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toMatch(/tardó más de 30 s/);
    expect(primary.generate).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('presupuesto de 30 s: si la espera no cabe, no espera y responde saturado antes', async () => {
    vi.useFakeTimers();
    const primary = scripted('principal', [slow503(29_600)]);
    const { service } = resilient(primary, [], { retry: {} });
    const start = Date.now();
    let settledAt: number | undefined;
    const result = service.ask(input()).catch((e: GraphQLError) => {
      settledAt = Date.now();
      return e;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await result;
    expect(settledAt! - start).toBe(29_600);
    expect((err as GraphQLError).message).toBe(SATURATED_MESSAGE);
    expect(primary.generate).toHaveBeenCalledTimes(1);
  });
});
