import { collectDefaultMetrics, Counter, Registry } from '@prometheus-io/client';
import { SERVICE_NAME } from './logger.js';

export interface Metrics {
  registry: Registry;
  eventsProcessed: Counter<'topic' | 'status'>;
  assistantRequests: Counter<'outcome'>;
  assistantModelRetries: Counter<'provider' | 'model' | 'reason'>;
  assistantModelFallbacks: Counter<'provider' | 'from' | 'to'>;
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
    assistantModelRetries: new Counter({
      name: 'assistant_model_retries_total',
      help: 'Reintentos de llamadas al proveedor de IA por errores transitorios, por proveedor, modelo y motivo (código HTTP o network)',
      labelNames: ['provider', 'model', 'reason'],
      registers: [registry],
    }),
    assistantModelFallbacks: new Counter({
      name: 'assistant_model_fallbacks_total',
      help: 'Cambios a un modelo de respaldo del proveedor de IA tras agotar los reintentos',
      labelNames: ['provider', 'from', 'to'],
      registers: [registry],
    }),
  };
}
