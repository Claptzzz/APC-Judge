import type { BrowserContext, Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';
import type { Session } from './api.js';

/** Tiempo máximo para que llegue un veredicto (compilar C++ en el judge puede tardar). */
export const VERDICT_TIMEOUT_MS = 90_000;

/**
 * Deja la sesión en `localStorage` (clave `juez.session`, como `apps/web/src/lib/session.ts`)
 * antes de que cargue la página: la prueba entra ya autenticada sin pasar por el formulario.
 */
export async function useSession(context: BrowserContext, session: Session): Promise<void> {
  await context.addInitScript((value) => {
    if (!window.localStorage.getItem('juez.session')) {
      window.localStorage.setItem('juez.session', value);
    }
  }, JSON.stringify(session));
}

/** Reemplaza el contenido del editor CodeMirror de la página por `code`. */
export async function fillCodeEditor(page: Page, code: string, label = 'Código fuente') {
  const editor = page.getByRole('textbox', { name: label });
  await editor.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  // insertText no simula teclas: CodeMirror no autoindenta ni cierra llaves por su cuenta.
  await page.keyboard.insertText(code);
  await expect
    .poll(() => editor.evaluate((el) => (el as HTMLElement).innerText.replace(/\s+/g, '')))
    .toBe(code.replace(/\s+/g, ''));
}

/**
 * Panel del veredicto final de `/submissions/:id`. Regex para distinguir mayúsculas: el panel
 * de espera dice "El veredicto aparecerá aquí…" y un string en `hasText` no las distingue.
 */
export function finalVerdict(page: Page): Locator {
  return page.getByRole('status').filter({ hasText: /Veredicto/ });
}

/** Panel de espera ("En cola…" / "Evaluando…") de `/submissions/:id`. */
export function pendingVerdict(page: Page): Locator {
  return page.getByRole('status').filter({ hasText: /En cola…|Evaluando…/ });
}

/**
 * Tras enviar: espera a estar en `/submissions/:id` y dice si la página alcanzó a mostrar el
 * estado de espera (si el judge fue más rápido que la carga, ya muestra el veredicto final).
 */
export async function openedWhilePending(page: Page): Promise<boolean> {
  await expect(page).toHaveURL(/\/submissions\/[0-9a-f-]+$/);
  await expect(pendingVerdict(page).or(finalVerdict(page)).first()).toBeVisible();
  return pendingVerdict(page).isVisible();
}

/**
 * Observa la página para demostrar que un cambio llegó "en vivo": registra los mensajes de
 * graphql-ws recibidos y deja una marca en `window` que una recarga borraría.
 * Hay que crearlo antes de navegar, para no perder el WebSocket.
 */
export class LiveWatcher {
  private readonly frames: string[] = [];

  constructor(private readonly page: Page) {
    page.on('websocket', (ws) => {
      if (!ws.url().includes('/graphql')) return;
      this.frames.push(`[abierto ${ws.url()}]`);
      ws.on('framereceived', (frame) => {
        if (typeof frame.payload === 'string') this.frames.push(frame.payload);
      });
      ws.on('framesent', (frame) => {
        if (typeof frame.payload === 'string') this.frames.push(`> ${frame.payload}`);
      });
      ws.on('close', () => this.frames.push('[cerrado]'));
    });
  }

  /** Marca la página actual; `expectNoReload` falla si después hubo una recarga completa. */
  async mark(): Promise<void> {
    await this.page.evaluate(() => {
      (window as unknown as { __e2eSinRecarga?: boolean }).__e2eSinRecarga = true;
    });
  }

  async expectNoReload(): Promise<void> {
    const marked = await this.page.evaluate(
      () => (window as unknown as { __e2eSinRecarga?: boolean }).__e2eSinRecarga === true,
    );
    expect(marked, 'la página se recargó (se perdió la marca en window)').toBe(true);
  }

  /** Algún mensaje `next` de graphql-ws contiene todos los fragmentos dados. */
  async expectPushed(...fragments: string[]): Promise<void> {
    try {
      await expect
        .poll(() =>
          this.frames.some(
            (f) => f.includes('"type":"next"') && fragments.every((part) => f.includes(part)),
          ),
        )
        .toBe(true);
    } catch (error) {
      const last = this.frames.slice(-8).map((f) => f.slice(0, 300));
      throw new Error(
        `Ningún mensaje de graphql-ws con ${fragments.join(' + ')}. ` +
          `Eventos del WebSocket (${this.frames.length}, últimos 8):\n${last.join('\n')}`,
        { cause: error },
      );
    }
  }
}
