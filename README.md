# juez-online

Juez online de programación competitiva construido con microservicios en TypeScript.
Taller de **Arquitectura de Software (UCN)**.

- Arquitectura: [`docs/architecture.md`](docs/architecture.md)
- Decisiones: [`docs/adr/`](docs/adr/)
- Guía para agentes y convenciones: [`CLAUDE.md`](CLAUDE.md)
- Ficha de cada componente: `apps/*/README.md` y `services/*/README.md`
- API GraphQL del frontend: [`packages/contracts/graphql/schema.graphql`](packages/contracts/graphql/schema.graphql)

## Requisitos

- **Node 26 LTS** (ver `.nvmrc`; con nvm: `nvm use`).
- **pnpm 12.18.0**, fijado en el campo `packageManager` del `package.json` raíz. No se usa
  corepack (Node 26 ya no lo incluye). Instálalo con npm:

  ```sh
  npm install -g pnpm@12.18.0 --allow-scripts=pnpm
  ```

  `--allow-scripts=pnpm` hace falta con npm ≥ 12, que bloquea los scripts de instalación de
  los paquetes globales; sin él no se instala el binario nativo de pnpm. Con cualquier pnpm
  reciente instalado, pnpm cambia solo a la versión de `packageManager`.

- **Docker** con Compose v2.
- `openssl` (para las llaves JWT de desarrollo).

## Primeros pasos

```sh
pnpm install
cp .env.example .env        # opcional: sin .env, infra usa .env.example
pnpm jwt:keys               # llaves RS256 de desarrollo en .secrets/
pnpm proto:gen              # genera el código de @juez/contracts
pnpm infra:up               # Kafka, Kafka UI, Postgres, Redis y MinIO (espera a healthy)
pnpm test
```

| Script                                             | Qué hace                                                     |
| -------------------------------------------------- | ------------------------------------------------------------ |
| `pnpm proto:lint` / `proto:breaking` / `proto:gen` | buf lint · buf breaking contra `main` · generación de código |
| `pnpm build` / `test` / `lint` / `typecheck`       | Tareas de turbo en todo el monorepo                          |
| `pnpm infra:up` / `infra:down` / `infra:reset`     | Infraestructura local (`infra/docker-compose.yml`)           |
| `pnpm stack:up` / `stack:down` / `stack:logs`      | Sistema completo en Docker (profile `apps`)                  |
| `pnpm stack:seed` / `stack:smoke`                  | Seed de problems en el stack · prueba de humo del backend    |
| `pnpm e2e` / `e2e:resiliencia` / `e2e:ui`          | Pruebas end-to-end con Playwright contra el stack            |
| `pnpm jwt:keys`                                    | Par de llaves RS256 de desarrollo                            |
| `pnpm format` / `format:check`                     | Prettier                                                     |

Postgres se publica en el host en el puerto **55432** (no 5432, que suele ocupar un Postgres
del sistema); las `*_DATABASE_URL` de `.env.example` ya apuntan a `localhost:55432`. Para usar
otro puerto: `POSTGRES_PORT=55433` en tu `.env` y el mismo puerto en todas las
`*_DATABASE_URL`.

Para el asistente (BFF) hace falta Gemini: una API key de Google AI Studio
(`GEMINI_API_KEY`) o un proyecto de Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`,
`GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`). Ver la sección Gemini de `.env.example`.

## Levantar todo

El sistema completo (infraestructura, los 6 servicios del backend, el BFF y el front) corre en
Docker con el profile `apps` de [`infra/docker-compose.yml`](infra/docker-compose.yml):

```sh
pnpm install
pnpm jwt:keys               # llaves RS256 de desarrollo en .secrets/ (stack:up también las crea si faltan)
pnpm stack:up               # construye las imágenes juez-<servicio> y espera a que todo quede healthy
pnpm stack:seed             # problemas de ejemplo: A + B, Suma de un arreglo, Suma en rangos (idempotente)
pnpm stack:smoke            # opcional: prueba de humo por gRPC (registro → veredictos → scoreboard)
```

> **Linux:** el contenedor de users corre como `node` (uid 1000) y `pnpm jwt:keys` deja la llave
> privada con permisos 600. Si tu usuario no tiene uid 1000 (`id -u`), users no puede leerla y
> no arranca. La solución en local es `chmod 644 .secrets/jwt-private.pem`, aceptable porque son
> llaves de desarrollo.

Después abre **<http://localhost:3000>**: el front (nginx) sirve la SPA y hace proxy de
`/graphql` (HTTP y WebSocket) al BFF. Crea una cuenta o entra con el **admin inicial**, que
puede crear problemas y contests:

| Usuario | Contraseña           | Variables                                       |
| ------- | -------------------- | ----------------------------------------------- |
| `admin` | `admin_dev_password` | `USERS_ADMIN_USERNAME` / `USERS_ADMIN_PASSWORD` |

(Los valores son los de `.env.example`; si tienes un `.env`, valen los tuyos. users crea el
admin solo si no existe: si el volumen de Postgres ya tenía otro admin, su contraseña no
cambia; `pnpm infra:reset` borra los volúmenes.)

| URL                                   | Qué es                                                       |
| ------------------------------------- | ------------------------------------------------------------ |
| <http://localhost:3000>               | Front (SPA)                                                  |
| <http://localhost:4000/graphql>       | BFF directo (GraphQL; para el front de Vite o un cliente)    |
| <http://localhost:8080>               | Kafka UI: topics, DLQ y consumer groups                      |
| <http://localhost:9001>               | Consola de MinIO (`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`) |
| `localhost:50051` … `localhost:50054` | gRPC de users, problems, submissions y ranking (`buf curl`)  |

El **asistente** necesita Gemini: pon `GEMINI_API_KEY` (Google AI Studio) en tu `.env` (o
`GOOGLE_GENAI_USE_VERTEXAI=true` con Vertex AI) y vuelve a correr `pnpm stack:up`. Sin key, el
chat muestra "Asistente deshabilitado" y el resto funciona igual.

```sh
pnpm stack:logs bff         # logs en vivo (sin argumento, de todo el stack)
pnpm stack:down             # baja todo; los volúmenes se conservan
pnpm kafka:clean-bff-groups # borra los consumer groups vacíos que dejan los BFF recreados
```

Los servicios publican en el host los puertos de
[`docs/architecture.md`](docs/architecture.md#puertos); el judge no publica puertos (2
réplicas). `pnpm infra:up` levanta solo la infraestructura; `infra:down` e `infra:reset`
bajan también los servicios. Para un segundo stack en paralelo (otro worktree), usa
`COMPOSE_PROJECT_NAME=<nombre>` y, si el otro sigue arriba, `JUEZ_ENV_FILE` con otros puertos.

## Pruebas end-to-end

Las pruebas de [`e2e/`](e2e/README.md) (Playwright + Chromium) recorren la aplicación en el
navegador contra el stack levantado (`http://localhost:3000`):

```sh
pnpm stack:up && pnpm stack:seed                    # el stack tiene que estar arriba y sembrado
pnpm --filter @juez/e2e exec playwright install chromium   # una vez
pnpm e2e                    # flujo principal, contest en vivo y asistente
pnpm e2e:resiliencia        # detiene el judge, envía y verifica que el veredicto llega al volver
pnpm e2e:ui                 # modo interactivo de Playwright
```

Cada corrida usa usuarios y contests nuevos, así que se pueden repetir sin `infra:reset`. El
workflow [`e2e.yml`](.github/workflows/e2e.yml) hace lo mismo en GitHub Actions (solo a mano,
con _Run workflow_): levanta el stack, siembra, corre `stack:smoke` y `pnpm e2e` y, si falla,
sube el reporte de Playwright y los logs del compose como artefactos.

La guía de la presentación está en [`docs/demo.md`](docs/demo.md).
