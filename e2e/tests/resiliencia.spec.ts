import { expect, test } from '@playwright/test';
import { registerViaApi } from '../support/api.js';
import { compose, serviceStates } from '../support/compose.js';
import { A_MAS_B, CPP_ACCEPTED, uniqueUser, VERDICT_TEXT } from '../support/data.js';
import {
  fillCodeEditor,
  finalVerdict,
  LiveWatcher,
  pendingVerdict,
  useSession,
} from '../support/ui.js';

/**
 * Resiliencia del judge (`pnpm e2e:resiliencia`): con el judge detenido la submission queda
 * PENDING (submissions la guardó y el evento espera en Kafka); al volver el judge, el veredicto
 * llega solo a la página abierta, sin recargar. Detiene contenedores del stack, por eso no
 * corre con `pnpm e2e`.
 */
const PENDING_WINDOW_MS = 10_000;

test.describe.configure({ mode: 'serial' });

test.afterAll(() => {
  // Pase lo que pase, el judge queda arriba para las pruebas siguientes.
  compose('start', 'judge');
});

test(
  'con el judge detenido la submission espera y el veredicto llega al volver',
  { tag: '@resiliencia' },
  async ({ page, context, request }) => {
    const session = await registerViaApi(request, uniqueUser('e2e_resil'));
    await useSession(context, session);
    const live = new LiveWatcher(page);

    await page.goto(`/problems/${A_MAS_B.slug}`);
    await fillCodeEditor(page, CPP_ACCEPTED);
    await live.mark();

    await test.step('detener el judge (docker compose stop judge)', async () => {
      compose('stop', 'judge');
      expect(serviceStates('judge').every((s) => s === 'exited')).toBe(true);
    });

    await test.step('la submission queda pendiente', async () => {
      await page.getByRole('button', { name: 'Enviar solución' }).click();
      await expect(page).toHaveURL(/\/submissions\/[0-9a-f-]+$/);
      await expect(pendingVerdict(page)).toContainText('En cola…');
      // Sigue en cola mientras no hay judge.
      await page.waitForTimeout(PENDING_WINDOW_MS);
      await expect(pendingVerdict(page)).toContainText('En cola…');
      await expect(finalVerdict(page)).toHaveCount(0);
    });

    await test.step('levantar el judge: el veredicto llega solo', async () => {
      compose('start', 'judge');
      await expect(finalVerdict(page)).toContainText(VERDICT_TEXT.ACCEPTED, { timeout: 150_000 });
      await live.expectPushed('submissionUpdated', '"ACCEPTED"');
      await live.expectNoReload();
    });
  },
);
