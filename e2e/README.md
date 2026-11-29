# e2e — pruebas end-to-end

|             |                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------- |
| **Paquete** | `@juez/e2e`                                                                                         |
| **Qué es**  | Pruebas de Playwright (Chromium) que recorren el sistema completo desde el navegador.               |
| **Contra**  | El stack de docker ya levantado: `http://localhost:3000` (`WEB_STACK_PORT`, o `E2E_BASE_URL`).      |
| **No hace** | No levanta servidores ni infraestructura, y no corre en `pnpm test` (el CI de servicios no la usa). |

## Uso

```sh
pnpm stack:up && pnpm stack:seed                         # el stack arriba y con los problemas sembrados
pnpm --filter @juez/e2e exec playwright install chromium # una vez (en Linux sin dependencias: --with-deps)
pnpm e2e                    # todo salvo @resiliencia
pnpm e2e:resiliencia        # solo @resiliencia (detiene y vuelve a levantar el judge)
pnpm e2e:ui                 # modo interactivo
pnpm --filter @juez/e2e report   # abre el último reporte HTML
```

Los reportes quedan en `e2e/playwright-report/` y, para las pruebas que fallan, el trace, el
video y la captura en `e2e/test-results/` (ignorados por git y por prettier).

Cada prueba crea sus usuarios (`e2e_<prueba>_<sufijo único>`) y su contest, así que se pueden
repetir sin `infra:reset` y corren en paralelo (3 workers en local, 1 en el CI).

## Pruebas

| Archivo                         | Qué verifica                                                                                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/flujo-principal.spec.ts` | Registro → cerrar sesión → login → catálogo → A + B → solución correcta en C++ → **Aceptado** en vivo → solución incorrecta en Python → **Respuesta incorrecta** en vivo. Todo por la UI.                                                                                                |
| `tests/contest-en-vivo.spec.ts` | El admin crea un contest con A + B en `/admin/contests/new`. Un espectador (otro contexto del navegador, otro usuario) abre el scoreboard vacío. Un participante (tercer contexto) envía dentro del contest y el scoreboard del espectador muestra su fila con 1 resuelto, sin recargar. |
| `tests/asistente.spec.ts`       | Con Gemini en el BFF: crea una submission con WRONG_ANSWER, pregunta por ella y espera una respuesta con al menos un chip de tool (MCP). Sin Gemini: el aviso "Asistente deshabilitado" (`ASSISTANT_DISABLED`), sin botón de reintento.                                                  |
| `tests/resiliencia.spec.ts`     | `@resiliencia`. `docker compose stop judge`, envía una solución y verifica que sigue **En cola** 10 s; `docker compose start judge` y el veredicto **Aceptado** llega solo a la página abierta. El `afterAll` vuelve a levantar el judge aunque la prueba falle.                         |

El envío correcto del flujo principal usa una solución que espera 300 ms por caso (≥ 1,5 s en
total, lejos del límite de 1000 ms por caso): sin esa espera el judge puede terminar (~400 ms)
antes de que la página de la submission consulte su estado, el front recibe el veredicto final
en la consulta inicial y, con razón, no se suscribe. El envío incorrecto (el judge corta en el
primer caso) exige el push solo si la página alcanzó a mostrar "En cola…".

**"En vivo, sin recargar"** se comprueba de dos formas (`support/ui.ts`, `LiveWatcher`): la
página lleva una marca en `window` que una recarga borraría, y Playwright escucha el WebSocket
de `/graphql` y exige un mensaje `next` de graphql-ws con `submissionUpdated` (y el veredicto)
o `scoreboardUpdated`. Así no pasa la prueba si el veredicto llegó por el polling de respaldo
del front.

Lo que no es el objetivo de una prueba se prepara por GraphQL (`support/api.ts`, a través del
mismo `/graphql` de nginx): usuarios extra con su sesión cargada en `localStorage`
(`juez.session`) y la submission con WA del asistente.

## Variables

Se leen como las lee el docker-compose: el shell, luego `JUEZ_ENV_FILE` / `.env` /
`.env.example` de la raíz (`support/env.ts`).

| Variable                                        | Uso                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `E2E_BASE_URL`                                  | URL del front. Por defecto `http://localhost:<WEB_STACK_PORT>` (3000).                |
| `USERS_ADMIN_USERNAME` · `USERS_ADMIN_PASSWORD` | Admin que crea el contest.                                                            |
| `E2E_ASSISTANT`                                 | `enabled` o `disabled` fuerza el modo de la prueba del asistente.                     |
| `GEMINI_API_KEY` · `GOOGLE_GENAI_USE_VERTEXAI`… | Sin `E2E_ASSISTANT`, deciden si el asistente está habilitado (las mismas que el BFF). |
| `COMPOSE_PROJECT_NAME`                          | Proyecto de compose que detiene la prueba de resiliencia (por defecto `juez`).        |
| `CI`                                            | 1 worker, 1 reintento, `forbidOnly` y reporter de GitHub.                             |

## CI

[`.github/workflows/e2e.yml`](../.github/workflows/e2e.yml), solo con `workflow_dispatch`:
llaves → `stack:up` → `stack:seed` → `stack:smoke` → `pnpm e2e` con `E2E_ASSISTANT=disabled`
(sin Gemini ni resiliencia). Si falla, sube `e2e/playwright-report/`, `e2e/test-results/` y
los logs del compose como artefacto.
