import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIUserAbortError,
  BadRequestError,
  InternalServerError,
  RateLimitError,
} from 'groq-sdk';
import type { ChatCompletion } from 'groq-sdk/resources/chat/completions';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyGroqError,
  GroqChatModel,
  parseToolCall,
  toGroqMessages,
  toGroqTool,
} from './groq.js';
import type { GroqCreate } from './groq.js';
import type { ChatMessage, ToolSpec } from './provider.js';

const TOOL: ToolSpec = {
  name: 'ver_submission',
  description: 'Detalle de una submission',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
};

function completion(message: Partial<ChatCompletion.Choice['message']>): ChatCompletion {
  return {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'openai/gpt-oss-120b',
    choices: [
      {
        index: 0,
        finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
        logprobs: null,
        message: { role: 'assistant', content: null, ...message },
      },
    ],
  };
}

const rateLimit = (headers: Record<string, string> = {}) =>
  new RateLimitError(
    429,
    { error: { message: 'Rate limit reached', type: 'requests' } },
    undefined,
    new Headers(headers),
  );

describe('traducción a chat completions de Groq', () => {
  it('tool del MCP → tool `function` con el JSON Schema como `parameters`', () => {
    expect(toGroqTool(TOOL)).toEqual({
      type: 'function',
      function: {
        name: 'ver_submission',
        description: 'Detalle de una submission',
        parameters: TOOL.parameters,
      },
    });
  });

  it('mensajes: system primero, tool_calls con su id y resultados como mensajes `tool`', () => {
    const messages: ChatMessage[] = [
      { role: 'user', text: 'hola' },
      { role: 'assistant', text: 'hola!', toolCalls: [] },
      { role: 'user', text: '¿y mi submission s1?' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [
          { id: 'call_a', name: 'ver_submission', args: { id: 's1' } },
          { id: 'call_b', name: 'ver_problema', args: {} },
        ],
        // Un turno nativo de otro proveedor se ignora.
        native: { provider: 'gemini', value: { role: 'model', parts: [] } },
      },
      {
        role: 'tool',
        results: [
          { id: 'call_a', name: 'ver_submission', isError: false, content: 'WRONG_ANSWER' },
          { id: 'call_b', name: 'ver_problema', isError: true, content: 'no existe' },
        ],
      },
    ];
    expect(toGroqMessages('sys', messages)).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hola' },
      { role: 'assistant', content: 'hola!' },
      { role: 'user', content: '¿y mi submission s1?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_a',
            type: 'function',
            function: { name: 'ver_submission', arguments: '{"id":"s1"}' },
          },
          { id: 'call_b', type: 'function', function: { name: 'ver_problema', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'WRONG_ANSWER' },
      { role: 'tool', tool_call_id: 'call_b', content: '{"error":"no existe"}' },
    ]);
  });

  it('sin ids genera uno estable y el resultado usa el mismo; argumentos inválidos se devuelven tal cual', () => {
    const out = toGroqMessages('s', [
      {
        role: 'assistant',
        text: 'reviso',
        toolCalls: [{ name: 'x', args: {}, invalidArgs: '{roto' }],
      },
      { role: 'tool', results: [{ name: 'x', isError: true, content: 'mal' }] },
    ]);
    expect(out[1]).toEqual({
      role: 'assistant',
      content: 'reviso',
      tool_calls: [
        { id: 'call_0_0', type: 'function', function: { name: 'x', arguments: '{roto' } },
      ],
    });
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'call_0_0', content: '{"error":"mal"}' });
  });

  it('parseToolCall valida que los argumentos sean un objeto JSON', () => {
    const tc = (args: string) => ({
      id: 'c',
      type: 'function' as const,
      function: { name: 'f', arguments: args },
    });
    expect(parseToolCall(tc('{"id":"s1"}'))).toEqual({ id: 'c', name: 'f', args: { id: 's1' } });
    expect(parseToolCall(tc(''))).toEqual({ id: 'c', name: 'f', args: {} });
    expect(parseToolCall(tc('{roto'))).toEqual({
      id: 'c',
      name: 'f',
      args: {},
      invalidArgs: '{roto',
    });
    expect(parseToolCall(tc('[1]'))).toMatchObject({ invalidArgs: '[1]' });
    expect(parseToolCall(tc('null'))).toMatchObject({ invalidArgs: 'null' });
  });
});

describe('GroqChatModel', () => {
  function modelWith(...responses: ChatCompletion[]) {
    const create = vi.fn<GroqCreate>();
    for (const r of responses) create.mockResolvedValueOnce(r);
    return { model: new GroqChatModel('openai/gpt-oss-120b', create), create };
  }

  it('declara las tools con tool_choice auto, pasa la señal y traduce la respuesta', async () => {
    const { model, create } = modelWith(
      completion({
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'ver_submission', arguments: '{"id":"s1"}' },
          },
        ],
      }),
    );
    const signal = new AbortController().signal;
    const turn = await model.generate({
      systemInstruction: 'sys',
      messages: [{ role: 'user', text: 'hola' }],
      tools: [TOOL],
      forceText: false,
      signal,
    });
    expect(create).toHaveBeenCalledWith(
      {
        model: 'openai/gpt-oss-120b',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hola' },
        ],
        tools: [toGroqTool(TOOL)],
        tool_choice: 'auto',
      },
      signal,
    );
    expect(turn).toEqual({
      text: '',
      toolCalls: [{ id: 'call_1', name: 'ver_submission', args: { id: 's1' } }],
      modelVersion: 'openai/gpt-oss-120b',
    });
    expect(model.provider).toBe('groq');
  });

  it('en la ronda final usa tool_choice none; sin tools no las declara', async () => {
    const { model, create } = modelWith(completion({ content: 'Respuesta final.' }), {
      ...completion({}),
      choices: [],
    });
    const signal = new AbortController().signal;
    const turn = await model.generate({
      systemInstruction: 's',
      messages: [],
      tools: [TOOL],
      forceText: true,
      signal,
    });
    expect(create.mock.calls[0]![0]).toMatchObject({ tool_choice: 'none' });
    expect(turn.text).toBe('Respuesta final.');
    const empty = await model.generate({
      systemInstruction: 's',
      messages: [],
      tools: [],
      forceText: false,
      signal,
    });
    expect(create.mock.calls[1]![0]).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'system', content: 's' }],
    });
    expect(empty).toEqual({ text: '', toolCalls: [], modelVersion: 'openai/gpt-oss-120b' });
  });

  it('fromApiKey arma el cliente del SDK sin hacer requests', () => {
    const model = GroqChatModel.fromApiKey('gsk_falsa', 'openai/gpt-oss-120b', 30_000);
    expect(model).toMatchObject({ provider: 'groq', model: 'openai/gpt-oss-120b' });
  });
});

describe('classifyGroqError', () => {
  it('429 es transitorio y respeta retry-after (segundos o ms)', () => {
    expect(classifyGroqError(rateLimit({ 'retry-after': '2' }))).toEqual({
      kind: 'transient',
      reason: '429',
      retryAfterMs: 2000,
    });
    expect(classifyGroqError(rateLimit({ 'retry-after-ms': '350' }))).toMatchObject({
      retryAfterMs: 350,
    });
    expect(classifyGroqError(rateLimit())).toEqual({ kind: 'transient', reason: '429' });
  });

  it('503 y 500 son transitorios; 400 es permanente', () => {
    const unavailable = new InternalServerError(503, undefined, 'over capacity', new Headers());
    expect(classifyGroqError(unavailable)).toEqual({ kind: 'transient', reason: '503' });
    expect(
      classifyGroqError(new InternalServerError(500, undefined, 'x', new Headers())),
    ).toMatchObject({ kind: 'transient', reason: '500' });
    expect(
      classifyGroqError(new BadRequestError(400, undefined, 'tool_use_failed', new Headers())),
    ).toEqual({ kind: 'permanent', reason: '400' });
  });

  it('errores de conexión del SDK son transitorios (red); el aborto no', () => {
    expect(classifyGroqError(new APIConnectionError({ message: 'Connection error.' }))).toEqual({
      kind: 'transient',
      reason: 'network',
    });
    expect(classifyGroqError(new APIConnectionTimeoutError())).toEqual({
      kind: 'transient',
      reason: 'network',
    });
    expect(classifyGroqError(new APIUserAbortError())).toEqual({
      kind: 'permanent',
      reason: 'unknown',
    });
  });
});
