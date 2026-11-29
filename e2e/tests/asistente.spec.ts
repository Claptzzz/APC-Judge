import { expect, test } from '@playwright/test';
import { problemIdBySlug, registerViaApi, submitViaApi, waitForVerdict } from '../support/api.js';
import { A_MAS_B, CPP_WRONG_ANSWER, uniqueUser } from '../support/data.js';
import { assistantEnabled } from '../support/env.js';
import { useSession } from '../support/ui.js';

/**
 * Asistente (Gemini + tools del MCP server). Con Gemini configurado en el BFF (`GEMINI_API_KEY`
 * o Vertex AI; ver support/env.ts) pregunta por una submission con WRONG_ANSWER y espera una
 * respuesta con al menos un chip de tool. Sin Gemini verifica el aviso de asistente
 * deshabilitado (`ASSISTANT_DISABLED`). `E2E_ASSISTANT=enabled|disabled` fuerza el modo.
 */
const enabled = assistantEnabled();

test(`asistente ${enabled ? 'con tools del MCP' : 'deshabilitado sin Gemini'}`, async ({
  page,
  context,
  request,
}) => {
  const session = await registerViaApi(request, uniqueUser('e2e_asist'));
  await useSession(context, session);

  let question = '¿Qué problemas fáciles hay?';
  if (enabled) {
    // Submission con WA hecha por la API: lo que se prueba aquí es el asistente.
    const problemId = await problemIdBySlug(request, A_MAS_B.slug, session.token);
    const submissionId = await submitViaApi(request, session.token, {
      problemId,
      language: 'CPP17',
      sourceCode: CPP_WRONG_ANSWER,
    });
    expect(await waitForVerdict(request, session.token, submissionId)).toBe('WRONG_ANSWER');
    question = `¿Por qué mi envío ${submissionId} tiene respuesta incorrecta? No me des la solución.`;
  }

  await page.goto('/assistant');
  await expect(page.getByRole('heading', { name: 'Asistente', level: 1 })).toBeVisible();
  await page.getByLabel('Mensaje para el asistente').fill(question);
  await page.getByRole('button', { name: 'Enviar', exact: true }).click();

  const disabledAlert = page.getByRole('status').filter({ hasText: 'Asistente deshabilitado' });
  if (enabled) {
    const answer = page.getByRole('listitem').filter({ hasText: 'Asistente:' });
    const errorAlert = page.getByRole('alert');
    // Lo primero que aparezca: la respuesta, el aviso de deshabilitado o un error.
    await expect(answer.or(disabledAlert).or(errorAlert).first()).toBeVisible({ timeout: 60_000 });
    // Sin reintentos: lo que apareció primero ya está en pantalla.
    expect(
      await disabledAlert.count(),
      'el BFF responde ASSISTANT_DISABLED: revisa GEMINI_API_KEY en el .env del stack o usa E2E_ASSISTANT=disabled',
    ).toBe(0);
    expect(await errorAlert.count(), 'el asistente respondió con un error').toBe(0);
    await expect(answer.getByRole('paragraph').first()).not.toBeEmpty();
    const chips = answer.getByRole('list', { name: 'Herramientas usadas' }).getByRole('listitem');
    await expect(chips.first()).toBeVisible();
    expect(await chips.count()).toBeGreaterThanOrEqual(1);
  } else {
    const alert = disabledAlert;
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('El asistente está deshabilitado');
    // Sin botón de reintento: no es un error transitorio.
    await expect(alert.getByRole('button', { name: /Reintentar/ })).toHaveCount(0);
  }
});
