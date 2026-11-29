import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { ROOT_DIR } from './env.js';

/**
 * `docker compose` del stack a través de infra/scripts/compose.sh (mismo proyecto, mismo
 * archivo de variables y mismo profile que `pnpm stack:*`).
 */
export function compose(...args: string[]): string {
  return execFileSync(
    'sh',
    [resolve(ROOT_DIR, 'infra/scripts/compose.sh'), '--profile', 'apps', ...args],
    { cwd: ROOT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 },
  );
}

/** Estado (`running`, `exited`…) de cada contenedor de un servicio. */
export function serviceStates(service: string): string[] {
  const out = compose('ps', '--all', '--format', '{{.State}}', service);
  return out.split('\n').filter(Boolean);
}
