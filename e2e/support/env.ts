import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Raíz del monorepo (este archivo está en e2e/support/). */
export const ROOT_DIR = resolve(import.meta.dirname, '..', '..');

/**
 * Archivo de variables del stack, con la misma regla que infra/scripts/compose.sh:
 * `JUEZ_ENV_FILE`, si no `.env`, si no `.env.example`.
 */
function envFilePath(): string {
  if (process.env.JUEZ_ENV_FILE) return resolve(ROOT_DIR, process.env.JUEZ_ENV_FILE);
  const dotenv = resolve(ROOT_DIR, '.env');
  return existsSync(dotenv) ? dotenv : resolve(ROOT_DIR, '.env.example');
}

function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key = '', raw = ''] = match;
    values[key] = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

const fileValues = parseEnvFile(envFilePath());

/**
 * Valor de una variable como la ve el docker-compose: el shell primero, luego el archivo de
 * entorno, luego el valor por defecto.
 */
export function env(name: string, fallback = ''): string {
  const fromShell = process.env[name];
  if (fromShell !== undefined && fromShell !== '') return fromShell;
  const fromFile = fileValues[name];
  return fromFile !== undefined && fromFile !== '' ? fromFile : fallback;
}

export const BASE_URL = env('E2E_BASE_URL', `http://localhost:${env('WEB_STACK_PORT', '3000')}`);

export const ADMIN = {
  username: env('USERS_ADMIN_USERNAME', 'admin'),
  password: env('USERS_ADMIN_PASSWORD', 'admin_dev_password'),
};

/**
 * ¿El BFF del stack tiene Gemini configurado? `E2E_ASSISTANT=enabled|disabled` lo fuerza; si
 * no, se deduce de las mismas variables que recibe el contenedor del BFF.
 */
export function assistantEnabled(): boolean {
  const forced = env('E2E_ASSISTANT');
  if (forced === 'enabled') return true;
  if (forced === 'disabled') return false;
  const vertex = ['true', '1'].includes(env('GOOGLE_GENAI_USE_VERTEXAI', 'false'));
  if (vertex) return !!env('GOOGLE_CLOUD_PROJECT') && !!env('GOOGLE_CLOUD_LOCATION');
  return !!env('GEMINI_API_KEY');
}
