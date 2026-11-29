import { defineConfig, devices } from '@playwright/test';
import { BASE_URL } from './support/env.js';

/**
 * Pruebas end-to-end contra el stack ya levantado (`pnpm stack:up` + `pnpm stack:seed`): no
 * levantan servidores propios. La URL sale de `E2E_BASE_URL` o de `WEB_STACK_PORT` (3000).
 * `pnpm e2e` excluye las pruebas con el tag `@resiliencia` (detienen el judge); esas corren
 * con `pnpm e2e:resiliencia`.
 */
const ci = !!process.env.CI;

export default defineConfig({
  testDir: './tests',
  // Cada prueba crea sus propios usuarios y contests, así que pueden correr en paralelo; en el
  // CI (2 vCPU que también compilan en el judge) van de a una.
  fullyParallel: true,
  workers: ci ? 1 : 3,
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: ci
    ? [['list'], ['html', { open: 'never' }], ['github']]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    locale: 'es-CL',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
