import { InternalServerError, RateLimitError } from 'groq-sdk';
import type { ChatCompletion } from 'groq-sdk/resources/chat/completions';
import type { GraphQLError } from 'graphql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config.js';
import { createMetrics } from '../metrics.js';
import { silentLogger } from '../test-utils/fixtures.js';
import { AssistantService, saturatedMessage } from './assistant.service.js';
import type { AssistantOptions, AskInput } from './assistant.service.js';
import { createChatModels, describeProvider } from './factory.js';
import { GeminiChatModel } from './gemini.js';
import { GroqChatModel } from './groq.js';
import type { GroqCreate } from './groq.js';
import type { McpSession, McpTool } from './mcp.js';
import { retryAfterFromHeaders } from './model-chain.js';
import { SYSTEM_PROMPT } from './prompt.js';
import type { ChatModel, GenerateParams, ModelTurn } from './provider.js';

const TOOLS: McpTool[] = [
  {
    name: 'listar_problemas',
    description: 'Lista problemas',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { dificultad: { type: 'string' } },
    },
  },
  { name: 'ver_submission', inputSchema: { type: 'object' } },
];

function fakeSession(): McpSession & { callTool: ReturnType<typeof vi.fn> } {
  return {
    listTools: vi.fn(async () => TOOLS),
    callTool: vi.fn(async (name: string) => ({ isError: false, text: `datos de ${name}` })),
    close: vi.fn(async () => {}),
  };
}

const input = (overrides: Partial<AskInput> = {}): AskInput => ({
  userId: 'u1',
  token: 'jwt',
  requestId: 'req-1',
  message: '¿Qué problemas fáciles hay?',
  history: [],
  ...overrides,
});

function service(model: ChatModel, opts: Partial<AssistantOptions> = {}) {
  const session = fakeSession();
  const metrics = createMetrics({ defaultMetrics: false });
  const svc = new AssistantService({
    model,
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
  return { svc, session, metrics };
}

describe('ciclo del asistente con un proveedor mockeado (neutro)', () => {
  it('tools del MCP → modelo → ejecución → respuesta, con mensajes neutros', async () => {
    const seen: GenerateParams[] = [];
    const turns: ModelTurn[] = [
      {
        text: '',
        toolCalls: [{ id: 'c1', name: 'listar_problemas', args: { dificultad: 'EASY' } }],
        modelVersion: 'm-1',
      },
      {
        text: '',
        toolCalls: [{ id: 'c2', name: 'ver_submission', args: {}, invalidArgs: '{roto' }],
        modelVersion: 'm-1',
      },
      { text: '  Hay 2 problemas fáciles.  ', toolCalls: [], modelVersion: 'm-1' },
    ];
    const model: ChatModel = {
      provider: 'groq',
      model: 'm',
      generate: vi.fn(async (p: GenerateParams) => {
        seen.push(structuredClone({ ...p, signal: undefined }) as unknown as GenerateParams);
        return turns[seen.length - 1]!;
      }),
    };
    const { svc, session } = service(model);
    const answer = await svc.ask(input({ history: [{ role: 'ASSISTANT', content: 'hola' }] }));

    expect(answer).toEqual({
      message: 'Hay 2 problemas fáciles.',
      toolCalls: [
        { name: 'listar_problemas', arguments: '{"dificultad":"EASY"}', isError: false },
        { name: 'ver_submission', arguments: '{roto', isError: true },
      ],
    });
    // Argumentos inválidos: no se ejecuta la tool.
    expect(session.callTool).toHaveBeenCalledTimes(1);
    expect(seen[0]!.systemInstruction).toBe(SYSTEM_PROMPT);
    expect(seen[0]!.tools).toEqual([
      {
        name: 'listar_problemas',
        description: 'Lista problemas',
        parameters: { type: 'object', properties: { dificultad: { type: 'string' } } },
      },
      { name: 'ver_submission', description: '', parameters: { type: 'object' } },
    ]);
    expect(seen[2]!.messages).toEqual([
      { role: 'assistant', text: 'hola', toolCalls: [] },
      { role: 'user', text: '¿Qué problemas fáciles hay?' },
      { role: 'assistant', text: '', toolCalls: turns[0]!.toolCalls },
      {
        role: 'tool',
        results: [
          {
            id: 'c1',
            name: 'listar_problemas',
            isError: false,
            content: 'datos de listar_problemas',
          },
        ],
      },
      { role: 'assistant', text: '', toolCalls: turns[1]!.toolCalls },
      {
        role: 'tool',
        results: [
          {
            id: 'c2',
            name: 'ver_submission',
            isError: true,
            content: 'Los argumentos no son un objeto JSON válido.',
          },
        ],
      },
    ]);
    expect(svc.provider).toBe('groq');
  });
});

describe('ciclo del asistente con Groq (SDK mockeado)', () => {
  const completion = (message: Partial<ChatCompletion.Choice['message']>): ChatCompletion => ({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'openai/gpt-oss-120b',
    choices: [
      {
        index: 0,
        finish_reason: 'stop',
        logprobs: null,
        message: { role: 'assistant', content: null, ...message },
      },
    ],
  });
  const toolCall = completion({
    tool_calls: [
      {
        id: 'call_9',
        type: 'function',
        function: { name: 'listar_problemas', arguments: '{"dificultad":"EASY"}' },
      },
    ],
  });
  const final = completion({ content: 'Hay 2 problemas fáciles: A y B.' });
  const rateLimit = (retryAfter?: string) =>
    new RateLimitError(
      429,
      { error: { message: 'rate limit' } },
      undefined,
      new Headers(retryAfter ? { 'retry-after': retryAfter } : {}),
    );
  const unavailable = () => new InternalServerError(503, undefined, 'over capacity', new Headers());

  function groq(steps: Array<ChatCompletion | Error>) {
    let i = 0;
    const create = vi.fn<GroqCreate>(async () => {
      const step = steps[Math.min(i++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      return step;
    });
    return { model: new GroqChatModel('openai/gpt-oss-120b', create), create };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('devuelve los resultados de la tool con el tool_call_id de la llamada', async () => {
    const { model, create } = groq([toolCall, final]);
    const { svc } = service(model);
    const answer = await svc.ask(input());
    expect(answer).toEqual({
      message: 'Hay 2 problemas fáciles: A y B.',
      toolCalls: [{ name: 'listar_problemas', arguments: '{"dificultad":"EASY"}', isError: false }],
    });
    const second = create.mock.calls[1]![0];
    expect(second.messages.slice(1)).toEqual([
      { role: 'user', content: '¿Qué problemas fáciles hay?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_9',
            type: 'function',
            function: { name: 'listar_problemas', arguments: '{"dificultad":"EASY"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_9', content: 'datos de listar_problemas' },
    ]);
    expect(second.tool_choice).toBe('auto');
  });

  it('reintenta ante 429 y 503 con backoff y responde', async () => {
    const { model, create } = groq([rateLimit(), unavailable(), final]);
    const { svc, metrics } = service(model);
    await expect(svc.ask(input())).resolves.toMatchObject({
      message: final.choices[0]!.message.content,
    });
    expect(create).toHaveBeenCalledTimes(3);
    const retries = await metrics.registry.getSingleMetricAsString('assistant_model_retries_total');
    expect(retries).toContain('provider="groq",model="openai/gpt-oss-120b",reason="429"');
    expect(retries).toContain('provider="groq",model="openai/gpt-oss-120b",reason="503"');
  });

  it('respeta el retry-after de un 429 dentro del presupuesto de 30 s', async () => {
    vi.useFakeTimers();
    const { model, create } = groq([rateLimit('3'), final]);
    const { svc } = service(model, { retry: {} }); // política por defecto (tope 8 s)
    const start = Date.now();
    let doneAt: number | undefined;
    const result = svc.ask(input()).then((a) => {
      doneAt = Date.now();
      return a;
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toMatchObject({ message: 'Hay 2 problemas fáciles: A y B.' });
    expect(doneAt! - start).toBe(3_000);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('si Groq pide esperar más que el tope, no espera: UNAVAILABLE con el mensaje de Groq saturado', async () => {
    const { model, create } = groq([rateLimit('60')]);
    const { svc, metrics } = service(model, { retry: {} });
    const err = await svc.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toBe(saturatedMessage('groq'));
    expect((err as GraphQLError).message).toMatch(/\(Groq\) está saturado/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(await metrics.registry.getSingleMetricAsString('assistant_requests_total')).toContain(
      'outcome="saturated"',
    );
  });

  it('agotados los reintentos ante 503 → UNAVAILABLE saturado', async () => {
    const { model, create } = groq([unavailable()]);
    const { svc } = service(model);
    const err = await svc.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).message).toBe(saturatedMessage('groq'));
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('timeout total de 30 s aborta la llamada en curso a Groq', async () => {
    vi.useFakeTimers();
    const create = vi.fn<GroqCreate>(
      (_body, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const { svc } = service(new GroqChatModel('openai/gpt-oss-120b', create));
    const result = svc.ask(input()).catch((e: GraphQLError) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await result;
    expect((err as GraphQLError).extensions.code).toBe('UNAVAILABLE');
    expect((err as GraphQLError).message).toMatch(/tardó más de 30 s/);
  });
});

describe('selección del proveedor (auto) y fábrica de modelos', () => {
  const base = { KAFKA_BROKERS: 'k:9092' };

  it('auto con GROQ_API_KEY crea un GroqChatModel con GROQ_MODEL', () => {
    const { provider } = loadConfig(
      { ...base, GROQ_API_KEY: 'gsk_falsa', GROQ_MODEL: 'openai/gpt-oss-20b', GEMINI_API_KEY: 'g' },
      'h',
    ).assistant;
    const models = createChatModels(provider, 30_000)!;
    expect(models.model).toBeInstanceOf(GroqChatModel);
    expect(models.model).toMatchObject({ provider: 'groq', model: 'openai/gpt-oss-20b' });
    expect(models.fallbackModels).toEqual([]);
    expect(describeProvider(provider!)).toEqual({ provider: 'groq', model: 'openai/gpt-oss-20b' });
  });

  it('auto sin Groq crea Gemini con sus modelos de respaldo', () => {
    const { provider } = loadConfig(
      { ...base, GEMINI_API_KEY: 'g', GEMINI_FALLBACK_MODELS: 'respaldo' },
      'h',
    ).assistant;
    const models = createChatModels(provider, 30_000)!;
    expect(models.model).toBeInstanceOf(GeminiChatModel);
    expect(models.fallbackModels.map((m) => m.model)).toEqual(['respaldo']);
    expect(describeProvider(provider!)).toEqual({
      provider: 'gemini',
      mode: 'api-key',
      model: 'gemini-3.8-flash',
      fallbackModels: ['respaldo'],
    });
  });

  it('sin proveedor no crea modelos y el asistente queda deshabilitado', async () => {
    const { provider } = loadConfig(base, 'h').assistant;
    expect(createChatModels(provider, 30_000)).toBeUndefined();
    const svc = new AssistantService({
      model: undefined,
      mcp: { connect: vi.fn() },
      logger: silentLogger,
      maxRounds: 5,
      timeoutMs: 30_000,
      rateLimitPerMinute: 10,
    });
    expect(svc.enabled).toBe(false);
    const err = await svc.ask(input()).catch((e: GraphQLError) => e);
    expect((err as GraphQLError).extensions.code).toBe('ASSISTANT_DISABLED');
  });
});

describe('retryAfterFromHeaders', () => {
  it('lee retry-after-ms, retry-after en segundos o como fecha HTTP', () => {
    expect(retryAfterFromHeaders(new Headers({ 'retry-after-ms': '120' }))).toBe(120);
    expect(retryAfterFromHeaders(new Headers({ 'retry-after': '1.5' }))).toBe(1500);
    const now = Date.parse('2026-11-30T12:00:00Z');
    expect(
      retryAfterFromHeaders(new Headers({ 'retry-after': 'Mon, 30 Nov 2026 12:00:04 GMT' }), now),
    ).toBe(4000);
    expect(retryAfterFromHeaders(new Headers({ 'retry-after': 'pronto' }))).toBeUndefined();
    expect(retryAfterFromHeaders(new Headers())).toBeUndefined();
    expect(retryAfterFromHeaders(undefined)).toBeUndefined();
    expect(retryAfterFromHeaders({ 'retry-after': '2' })).toBeUndefined();
  });
});
