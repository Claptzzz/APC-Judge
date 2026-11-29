import { collectDefaultMetrics, Counter, Registry } from '@prometheus-io/client';
import { SERVICE_NAME } from './logger.js';

export interface Metrics {
  registry: Registry;
  eventsProcessed: Counter<'topic' | 'status'>;
  assistantRequests: Counter<'outcome'>;
  assistantGeminiRetries: Counter<'model' | 'reason'>;
  assistantGeminiFallbacks: Counter<'from' | 'to'>;
}

export function createMetrics(opts: { defaultMetrics?: boolean } = {}): Metrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: SERVICE_NAME });
  if (opts.defaultMetrics ?? true) collectDefaultMetrics({ register: registry });
  return {
    registry,
    eventsProcessed: new Counter({
      name: 'events_processed_total',
      help: 'Eventos Kafka procesados',
      labelNames: ['topic', 'status'],
      registers: [registry],
    }),
    assistantRequests: new Counter({
      name: 'assistant_requests_total',
      help: 'Preguntas al asistente, por resultado',
      labelNames: ['outcome'],
      registers: [registry],
    }),
    assistantGeminiRetries: new Counter({
      name: 'assistant_gemini_retries_total',
      help: 'Reintentos de llamadas a Gemini por errores transitorios, por modelo y motivo (código HTTP o network)',
      labelNames: ['model', 'reason'],
      registers: [registry],
    }),
    assistantGeminiFallbacks: new Counter({
      name: 'assistant_gemini_fallbacks_total',
      help: 'Cambios a un modelo de respaldo de Gemini tras agotar los reintentos',
      labelNames: ['from', 'to'],
      registers: [registry],
    }),
  };
}
