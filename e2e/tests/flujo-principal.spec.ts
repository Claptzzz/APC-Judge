import { expect, test } from '@playwright/test';
import {
  A_MAS_B,
  CPP_ACCEPTED_SLOW,
  PYTHON_WRONG_ANSWER,
  uniqueUser,
  VERDICT_TEXT,
} from '../support/data.js';
import {
  fillCodeEditor,
  finalVerdict,
  LiveWatcher,
  openedWhilePending,
  VERDICT_TIMEOUT_MS,
} from '../support/ui.js';

/**
 * Flujo principal: registro → login → catálogo → A + B → envío correcto (ACCEPTED en vivo) →
 * envío incorrecto (WRONG_ANSWER en vivo). Todo por la UI.
 */
test('registro, login y veredictos en vivo de A + B', async ({ page }) => {
  const user = uniqueUser('e2e_flujo');
  const live = new LiveWatcher(page);

  await test.step('registro', async () => {
    await page.goto('/register');
    await page.getByLabel('Nombre de usuario').fill(user.username);
    await page.getByLabel('Email').fill(user.email);
    await page.getByLabel('Contraseña', { exact: true }).fill(user.password);
    await page.getByLabel('Repite la contraseña').fill(user.password);
    await page.getByRole('button', { name: 'Crear cuenta' }).click();
    await expect(page).toHaveURL(/\/problems$/);
    await expect(page.getByRole('link', { name: user.username })).toBeVisible();
  });

  await test.step('cerrar sesión y volver a entrar con login', async () => {
    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Usuario o email').fill(user.username);
    await page.getByLabel('Contraseña').fill(user.password);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page).toHaveURL(/\/problems$/);
    await expect(page.getByRole('link', { name: user.username })).toBeVisible();
  });

  await test.step('listado de problemas y enunciado de A + B', async () => {
    await expect(page.getByRole('heading', { name: 'Problemas', level: 1 })).toBeVisible();
    await page.getByRole('link', { name: A_MAS_B.title, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/problems/${A_MAS_B.slug}$`));
    await expect(page.getByRole('heading', { name: A_MAS_B.title, level: 1 })).toBeVisible();
    // Desde aquí la navegación es dentro de la SPA: la marca debe sobrevivir hasta el final.
    await live.mark();
  });

  await test.step('solución correcta en C++ → ACCEPTED en vivo', async () => {
    await expect(page.locator('#language')).toHaveValue('CPP17');
    // Solución que tarda ≥ 1,5 s: la página alcanza a suscribirse antes del veredicto.
    await fillCodeEditor(page, CPP_ACCEPTED_SLOW);
    await page.getByRole('button', { name: 'Enviar solución' }).click();
    expect(
      await openedWhilePending(page),
      'la página debía abrir la submission todavía en cola o evaluándose',
    ).toBe(true);
    await expect(finalVerdict(page)).toContainText(VERDICT_TEXT.ACCEPTED, {
      timeout: VERDICT_TIMEOUT_MS,
    });
    await live.expectPushed('submissionUpdated', '"ACCEPTED"');
    await live.expectNoReload();
  });

  await test.step('solución incorrecta en Python → WRONG_ANSWER en vivo', async () => {
    await page.getByRole('link', { name: A_MAS_B.title, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/problems/${A_MAS_B.slug}$`));
    await page.locator('#language').selectOption('PYTHON3');
    await fillCodeEditor(page, PYTHON_WRONG_ANSWER);
    await page.getByRole('button', { name: 'Enviar solución' }).click();
    // El judge corta en el primer caso incorrecto (~0,5 s): si ya terminó cuando carga la página,
    // el veredicto llega en la consulta inicial y no hay push que exigir.
    const pending = await openedWhilePending(page);
    await expect(finalVerdict(page)).toContainText(VERDICT_TEXT.WRONG_ANSWER, {
      timeout: VERDICT_TIMEOUT_MS,
    });
    if (pending) await live.expectPushed('submissionUpdated', '"WRONG_ANSWER"');
    await live.expectNoReload();
  });
});
