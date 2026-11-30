import { ApiError } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { createMetrics } from '../metrics.js';
import { silentLogger } from '../test-utils/fixtures.js';
import {
  abortableSleep,
  classifyModelError,
  ModelChain,
  ModelsExhaustedError,
  parseRetryDelayMs,
} from './model-chain.js';
import type { ModelChainOptions } from './model-chain.js';
import type { ChatModel, GenerateParams, ModelTurn } from './provider.js';

const apiError = (status: number, body: unknown = { error: { code: status } }) =>
  new ApiError({ message: JSON.stringify(body), status });

const quota = (retryDelay: string) =>
  apiError(429, {
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        { '@type': 'type.googleapis.com/google.rpc.QuotaFailure' },
        { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
      ],
    },
  });

const networkError = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }),
  });

const turn = (t: string): ModelTurn => ({
  native: { provider: 'gemini', value: { role: 'model', parts: [{ text: t }] } },
  toolCalls: [],
  text: t,
  modelVersion: undefined,
});

type Step = ModelTurn | Error;

/** Modelo falso: cada llamada consume el siguiente paso (el último se repite). */
function fakeModel(name: string, steps: Step[]) {
  let i = 0;
  const generate = vi.fn(async (_p: GenerateParams) => {
    const step = steps[Math.min(i++, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    return step;
  });
  return { provider: 'gemini' as const, model: name, generate } satisfies ChatModel;
}

const params = (signal = new AbortController().signal): GenerateParams => ({
  messages: [],
  systemInstruction: 's',
  tools: [],
  forceText: false,
  signal,
});

function chainOf(models: ChatModel[], overrides: Partial<ModelChainOptions> = {}) {
  let now = 0;
  const sleep = vi.fn(async (ms: number) => {
    now += ms;
  });
  const metrics = createMetrics({ defaultMetrics: false });
  const chain = new ModelChain({
    models,
    policy: { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 8000 },
    deadline: 30_000,
    logger: silentLogger,
    metrics,
    now: () => now,
    random: () => 0.5,
    sleep,
    ...overrides,
  });
  return { chain, sleep, metrics, advance: (ms: number) => (now += ms) };
}

describe('classifyModelError', () => {
  it.each([408, 429, 500, 502, 503, 504])('HTTP %i es transitorio', (status) => {
    expect(classifyModelError(apiError(status))).toEqual({
      kind: 'transient',
      reason: String(status),
    });
  });

  it.each([400, 401, 403, 404, 422])('HTTP %i es permanente', (status) => {
    expect(classifyModelError(apiError(status))).toEqual({
      kind: 'permanent',
      reason: String(status),
    });
  });

  it('errores de red son transitorios', () => {
    expect(classifyModelError(networkError())).toEqual({ kind: 'transient', reason: 'network' });
    expect(classifyModelError(new TypeError('fetch failed'))).toEqual({
      kind: 'transient',
      reason: 'network',
    });
    expect(
      classifyModelError(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })),
    ).toEqual({ kind: 'transient', reason: 'network' });
  });

  it('lo desconocido es permanente', () => {
    expect(classifyModelError(new Error('boom'))).toEqual({
      kind: 'permanent',
      reason: 'unknown',
    });
    expect(classifyModelError('texto')).toEqual({ kind: 'permanent', reason: 'unknown' });
    expect(classifyModelError(null)).toEqual({ kind: 'permanent', reason: 'unknown' });
  });

  it('un 429 con RetryInfo trae la espera sugerida', () => {
    expect(classifyModelError(quota('2.5s'))).toEqual({
      kind: 'transient',
      reason: '429',
      retryAfterMs: 2500,
    });
  });

  it('parseRetryDelayMs tolera cuerpos inesperados', () => {
    expect(parseRetryDelayMs('no es json')).toBeUndefined();
    expect(parseRetryDelayMs('null')).toBeUndefined();
    expect(parseRetryDelayMs('{"error":{}}')).toBeUndefined();
    expect(parseRetryDelayMs('{"error":{"details":[null,{"retryDelay":"pronto"}]}}')).toBe(
      undefined,
    );
    expect(parseRetryDelayMs('{"error":{"details":[{"retryDelay":"37s"}]}}')).toBe(37_000);
  });
});

describe('ModelChain', () => {
  it('reintenta ante 503 con backoff exponencial y jitter', async () => {
    const primary = fakeModel('principal', [apiError(503), apiError(503), turn('ok')]);
    const { chain, sleep, metrics } = chainOf([primary]);
    await expect(chain.generate(params())).resolves.toEqual(turn('ok'));
    expect(primary.generate).toHaveBeenCalledTimes(3);
    // equal jitter con random = 0.5: 3/4 de base · 2^n
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([750, 1500]);
    expect(chain).toMatchObject({ retries: 2, fallbacks: 0, model: 'principal' });
    expect(
      await metrics.registry.getSingleMetricAsString('assistant_model_retries_total'),
    ).toContain('provider="gemini",model="principal",reason="503",service="bff"} 2');
  });

  it('reintenta ante 429 y ante errores de red', async () => {
    const primary = fakeModel('principal', [apiError(429), networkError(), turn('ok')]);
    const { chain, metrics } = chainOf([primary]);
    await expect(chain.generate(params())).resolves.toEqual(turn('ok'));
    expect(chain.retries).toBe(2);
    const text = await metrics.registry.getSingleMetricAsString('assistant_model_retries_total');
    expect(text).toContain('reason="429",service="bff"} 1');
    expect(text).toContain('reason="network",service="bff"} 1');
  });

  it.each([400, 401, 403, 404])('no reintenta ni cambia de modelo ante %i', async (status) => {
    const err = apiError(status);
    const primary = fakeModel('principal', [err, turn('no debería llegar')]);
    const backup = fakeModel('respaldo', [turn('tampoco')]);
    const { chain, sleep } = chainOf([primary, backup]);
    await expect(chain.generate(params())).rejects.toBe(err);
    expect(primary.generate).toHaveBeenCalledTimes(1);
    expect(backup.generate).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('agotados los reintentos pasa al respaldo y se queda en él', async () => {
    const primary = fakeModel('principal', [apiError(503)]);
    const backup = fakeModel('respaldo', [turn('uno'), turn('dos')]);
    const { chain, metrics } = chainOf([primary, backup]);
    await expect(chain.generate(params())).resolves.toEqual(turn('uno'));
    expect(primary.generate).toHaveBeenCalledTimes(3);
    expect(chain).toMatchObject({ retries: 2, fallbacks: 1, model: 'respaldo' });
    // La siguiente llamada del ciclo va directo al respaldo.
    await expect(chain.generate(params())).resolves.toEqual(turn('dos'));
    expect(primary.generate).toHaveBeenCalledTimes(3);
    expect(
      await metrics.registry.getSingleMetricAsString('assistant_model_fallbacks_total'),
    ).toContain('provider="gemini",from="principal",to="respaldo",service="bff"} 1');
  });

  it('el respaldo también reintenta y, si todos fallan, ModelsExhaustedError', async () => {
    const last = apiError(503);
    const primary = fakeModel('a', [apiError(429)]);
    const b = fakeModel('b', [networkError()]);
    const c = fakeModel('c', [last]);
    const { chain } = chainOf([primary, b, c]);
    const err = await chain.generate(params()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelsExhaustedError);
    expect(err).toMatchObject({ models: ['a', 'b', 'c'], lastReason: '503', cause: last });
    expect([primary, b, c].map((m) => m.generate.mock.calls.length)).toEqual([3, 3, 3]);
    expect(chain).toMatchObject({ retries: 6, fallbacks: 2 });
  });

  it('con maxRetries = 0 pasa directo al respaldo', async () => {
    const primary = fakeModel('principal', [apiError(503)]);
    const backup = fakeModel('respaldo', [turn('ok')]);
    const { chain, sleep } = chainOf([primary, backup], {
      policy: { maxRetries: 0, baseDelayMs: 1000, maxDelayMs: 8000 },
    });
    await expect(chain.generate(params())).resolves.toEqual(turn('ok'));
    expect(primary.generate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('no espera más allá del presupuesto: si no cabe, cambia de modelo sin esperar', async () => {
    const primary = fakeModel('principal', [apiError(503)]);
    const backup = fakeModel('respaldo', [turn('ok')]);
    const { chain, sleep, advance } = chainOf([primary, backup]);
    advance(29_500); // quedan 500 ms; el primer reintento esperaría 750
    await expect(chain.generate(params())).resolves.toEqual(turn('ok'));
    expect(primary.generate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(chain.fallbacks).toBe(1);
  });

  it('sin presupuesto ni respaldo se rinde de inmediato (no espera al timeout)', async () => {
    const primary = fakeModel('principal', [apiError(503)]);
    const { chain, sleep, advance } = chainOf([primary]);
    advance(29_500);
    await expect(chain.generate(params())).rejects.toBeInstanceOf(ModelsExhaustedError);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('respeta el RetryInfo de un 429 y cambia de modelo si pide esperar demasiado', async () => {
    const primary = fakeModel('principal', [quota('5s'), quota('60s')]);
    const backup = fakeModel('respaldo', [turn('ok')]);
    const { chain, sleep } = chainOf([primary, backup]);
    await expect(chain.generate(params())).resolves.toEqual(turn('ok'));
    // 5 s > 750 ms de backoff: se espera lo que pide Gemini; 60 s > tope de 8 s: respaldo.
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000]);
    expect(primary.generate).toHaveBeenCalledTimes(2);
  });

  it('delayFor: exponencial con tope y jitter entre la mitad y el total', () => {
    const at = (random: number) =>
      chainOf([fakeModel('m', [turn('x')])], { random: () => random }).chain;
    expect([0, 1, 2, 3, 4].map((n) => at(0).delayFor(n, undefined))).toEqual([
      500, 1000, 2000, 4000, 4000,
    ]);
    expect([0, 1, 2, 3, 4].map((n) => at(1).delayFor(n, undefined))).toEqual([
      1000, 2000, 4000, 8000, 8000,
    ]);
    expect(at(0).delayFor(0, 3000)).toBe(3000);
    expect(at(0).delayFor(0, 9000)).toBeUndefined();
  });

  it('si la señal se abortó, propaga el error sin reintentar', async () => {
    const controller = new AbortController();
    const primary = fakeModel('principal', [apiError(503)]);
    primary.generate.mockImplementationOnce(async () => {
      controller.abort(new Error('timeout'));
      throw apiError(503);
    });
    const { chain, sleep } = chainOf([primary]);
    await expect(chain.generate(params(controller.signal))).rejects.toMatchObject({
      status: 503,
    });
    expect(primary.generate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('exige al menos un modelo', () => {
    expect(() => chainOf([])).toThrow(/al menos un modelo/);
  });
});

describe('abortableSleep', () => {
  it('espera y se corta al abortar', async () => {
    vi.useFakeTimers();
    try {
      const ok = abortableSleep(100, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(100);
      await expect(ok).resolves.toBeUndefined();

      const controller = new AbortController();
      const cut = abortableSleep(10_000, controller.signal);
      controller.abort(new Error('timeout'));
      await expect(cut).rejects.toThrow('timeout');
      expect(vi.getTimerCount()).toBe(0);

      await expect(abortableSleep(10, controller.signal)).rejects.toThrow('timeout');
    } finally {
      vi.useRealTimers();
    }
  });
});
