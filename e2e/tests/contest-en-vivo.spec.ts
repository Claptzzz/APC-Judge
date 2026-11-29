import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { registerViaApi } from '../support/api.js';
import { A_MAS_B, CPP_ACCEPTED, uniqueUser, VERDICT_TEXT } from '../support/data.js';
import { ADMIN } from '../support/env.js';
import {
  fillCodeEditor,
  finalVerdict,
  LiveWatcher,
  useSession,
  VERDICT_TIMEOUT_MS,
} from '../support/ui.js';

/** Fecha para un `<input type="datetime-local">` en la hora local del navegador. */
async function localDateTime(page: Page, offsetMinutes: number): Promise<string> {
  return page.evaluate((offset) => {
    const d = new Date(Date.now() + offset * 60_000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }, offsetMinutes);
}

/**
 * Contest en vivo: el admin crea un contest con A + B por la UI; un espectador (otro contexto
 * del navegador, otro usuario) abre el scoreboard; un participante (tercer contexto) envía una
 * solución dentro del contest y el scoreboard del espectador se actualiza sin recargar
 * (`scoreboardUpdated` por graphql-ws → nueva consulta del scoreboard, proyectado en Redis).
 */
test('el scoreboard del espectador se actualiza solo', async ({ browser, request }) => {
  const title = `E2E contest ${Date.now().toString(36)}`;
  let contestUrl = '';

  await test.step('el admin crea el contest con A + B', async () => {
    const adminContext = await browser.newContext();
    const admin = await adminContext.newPage();
    await admin.goto('/login');
    await admin.getByLabel('Usuario o email').fill(ADMIN.username);
    await admin.getByLabel('Contraseña').fill(ADMIN.password);
    await admin.getByRole('button', { name: 'Entrar' }).click();
    await expect(admin).toHaveURL(/\/problems$/);

    await admin.goto('/admin/contests/new');
    await admin.getByLabel('Título').fill(title);
    // Empieza hace 2 minutos (en curso) y dura una hora.
    await admin.getByLabel('Inicio').fill(await localDateTime(admin, -2));
    await admin.getByLabel('Término').fill(await localDateTime(admin, 60));
    await admin
      .getByLabel('Descripción (Markdown, opcional)')
      .fill('Creado por las pruebas end-to-end.');
    await admin.getByRole('button', { name: `Agregar ${A_MAS_B.title}`, exact: true }).click();
    await expect(admin.getByRole('list', { name: 'Problemas seleccionados' })).toContainText(
      A_MAS_B.title,
    );
    await admin.getByRole('button', { name: 'Crear contest' }).click();
    await expect(admin).toHaveURL(/\/contests\/[0-9a-f-]+$/);
    await expect(admin.getByRole('heading', { name: title })).toBeVisible();
    await expect(admin.getByText('En curso', { exact: true })).toBeVisible();
    contestUrl = new URL(admin.url()).pathname;
    await adminContext.close();
  });

  // Espectador y participante: usuarios nuevos, con la sesión ya cargada en su contexto.
  const spectatorSession = await registerViaApi(request, uniqueUser('e2e_espect'));
  const participantUser = uniqueUser('e2e_part');
  const participantSession = await registerViaApi(request, participantUser);

  const spectatorContext = await browser.newContext();
  await useSession(spectatorContext, spectatorSession);
  const spectator = await spectatorContext.newPage();
  const live = new LiveWatcher(spectator);

  const participantContext = await browser.newContext();
  await useSession(participantContext, participantSession);
  const participant = await participantContext.newPage();

  await test.step('el espectador abre el scoreboard vacío', async () => {
    await spectator.goto(contestUrl);
    await expect(spectator.getByRole('heading', { name: title })).toBeVisible();
    const scoreboard = spectator.getByRole('region', { name: 'Scoreboard' });
    await expect(scoreboard.getByText('Todavía no hay participantes')).toBeVisible();
    await live.mark();
  });

  await test.step('el participante envía una solución correcta dentro del contest', async () => {
    await participant.goto(contestUrl);
    await participant
      .getByRole('region', { name: 'Problemas del contest' })
      .getByRole('link', { name: A_MAS_B.title, exact: true })
      .click();
    await expect(participant).toHaveURL(new RegExp(`/problems/${A_MAS_B.slug}\\?contest=`));
    await expect(participant.getByText('Envío dentro del contest.')).toBeVisible();
    await fillCodeEditor(participant, CPP_ACCEPTED);
    await participant.getByRole('button', { name: 'Enviar solución' }).click();
    await expect(participant).toHaveURL(/\/submissions\/[0-9a-f-]+$/);
    await expect(finalVerdict(participant)).toContainText(VERDICT_TEXT.ACCEPTED, {
      timeout: VERDICT_TIMEOUT_MS,
    });
  });

  await test.step('el scoreboard del espectador muestra al participante sin recargar', async () => {
    const row = spectator
      .getByRole('region', { name: 'Scoreboard' })
      .getByRole('row')
      .filter({ hasText: participantUser.username });
    await expect(row).toBeVisible({ timeout: 30_000 });
    // Columnas: #, participante, resueltos, penalización, A.
    await expect(row.getByRole('cell').nth(2)).toHaveText('1');
    await live.expectPushed('scoreboardUpdated');
    await live.expectNoReload();
  });

  await spectatorContext.close();
  await participantContext.close();
});
