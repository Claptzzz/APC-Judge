# Guion de la demo

Presentación de juez-online en unos 15 minutos. Cada paso dice **qué se hace**, **qué se ve** y
**qué decisión de arquitectura demuestra**. Los comandos asumen el proyecto de compose `juez`
(el de `pnpm stack:*`); si usas otro, cambia `-p juez` por tu `COMPOSE_PROJECT_NAME`.

## 0. Antes de empezar (no se muestra)

```sh
pnpm stack:up               # ~3 min la primera vez (construye las imágenes)
pnpm stack:seed
pnpm stack:smoke            # confirma que el backend juzga (termina en "SMOKE OK")
pnpm e2e                    # opcional: si pasa, todo lo de abajo funciona
```

Deja abiertos:

| Ventana                                | Para                                                             |
| -------------------------------------- | ---------------------------------------------------------------- |
| Navegador normal: `localhost:3000`     | El **participante**: crea una cuenta nueva (p. ej. `demo_ana`).  |
| Ventana de incógnito: `localhost:3000` | El **admin** (`admin` / `admin_dev_password`), luego espectador. |
| `localhost:8080` (Kafka UI)            | Topics, mensajes, consumer groups y DLQ.                         |
| Terminal                               | `pnpm stack:logs judge` y los comandos de los pasos 3, 5 y 6.    |

Ten a mano las soluciones de A + B:

```cpp
#include <iostream>
int main() { long long a, b; std::cin >> a >> b; std::cout << a + b << "\n"; }
```

```python
a, b = map(int, input().split())
print(a + b + 1)
```

Para el paso 4, la clave de Gemini tiene que estar en `.env` (`GEMINI_API_KEY=…`) **antes** de
`pnpm stack:up`. Sin ella el asistente muestra "Asistente deshabilitado" (también vale como
demostración de degradación, pero no de las tools).

## 1. Veredicto en vivo — Kafka + subscriptions

1. Participante: **Problemas → A + B**. Muestra el enunciado (Markdown), los ejemplos y los límites.
2. Pega la solución en C++ y **Enviar solución**. La página pasa a `/submissions/<id>`: aparece
   **En cola…** y, uno o dos segundos después, **Aceptado** con tiempo, memoria y casos, sin
   recargar.
3. Vuelve al problema, cambia a **Python 3**, pega la solución incorrecta y envía:
   **Respuesta incorrecta**.
4. En Kafka UI → Topics → `submission.created` y `submission.judged`: los dos mensajes, con key
   = id de la submission (valor en protobuf binario).

**Qué demuestra.** El envío es asíncrono: `submit` solo guarda la submission `PENDING` y el
evento en el **outbox** de submissions en la misma transacción, y responde de inmediato. El
judge consume `submission.created`, publica `submission.judged`, y tres consumer groups
independientes reaccionan: submissions guarda el veredicto, ranking actualiza el scoreboard y
el **bff** lo empuja al navegador por la subscription `submissionUpdated` (graphql-ws). Nadie
hace polling ([ADR 0003](adr/0003-kafka-protobuf-eventos.md),
[ADR 0004](adr/0004-outbox-consumidores-idempotentes.md)).

## 2. Scoreboard en vivo — proyección en Redis

1. Admin (incógnito): **Contests → Nuevo contest** (`/admin/contests/new`). Título "Demo",
   inicio hace un par de minutos, término en una hora, **Agregar A + B**, **Crear contest**.
   Queda en `/contests/<id>` con estado **En curso**: esa ventana hace de **espectador**.
2. Participante: **Contests → Demo → A + B** (el enlace lleva `?contest=`; aparece "Envío
   dentro del contest") y envía la solución incorrecta y después la correcta.
3. En la ventana del espectador, sin tocarla, aparece la fila del participante: primero `−1` en
   A y luego `+1` con el minuto, 1 resuelto y la penalización ICPC.

**Qué demuestra.** ranking es la fuente de verdad en **Postgres** y mantiene en **Redis** solo
una **proyección** del scoreboard, recalculada por cada `submission.judged`; las lecturas del
scoreboard no tocan las tablas de submissions. El bff emite `scoreboardUpdated` por cada
veredicto de un contest y el front vuelve a pedir el scoreboard (con debounce). Si Redis cae,
ranking lo calcula desde Postgres (`/ready` = `degraded`) y la proyección se reconstruye con
`exec ranking node dist/scripts/rebuild.js` ([ADR 0005](adr/0005-bd-por-servicio.md)).

## 3. Resiliencia del judge — desacople asíncrono

1. Terminal:

   ```sh
   docker compose -p juez stop judge          # detiene las 2 réplicas
   ```

2. Participante: envía de nuevo A + B. La página queda en **En cola…**; el resto de la app
   (catálogo, scoreboard, mis envíos) sigue funcionando.
3. Kafka UI → Consumers → `judge`: sin miembros y con **lag** 1 en `submission.created`.
4. Terminal:

   ```sh
   docker compose -p juez start judge
   ```

   En unos segundos el judge vuelve a unirse al grupo, consume el mensaje pendiente y la página del
   participante pasa sola a **Aceptado**.

**Qué demuestra.** El judge no está en el camino síncrono de nadie: submissions acepta envíos
aunque no haya judge, el evento espera en Kafka (offsets confirmados solo después de procesar)
y el sistema se pone al día solo al volver. La subscription sigue abierta todo el tiempo:
cuando llega el veredicto, el bff lo empuja. Es lo que verifica `pnpm e2e:resiliencia`.

## 4. Asistente con tools — MCP

1. Participante: **Asistente**. Pregunta: _"¿Por qué falló mi último envío de A + B?"_.
2. La respuesta explica el error (sin dar la solución) y debajo aparecen los **chips** de las
   tools usadas, p. ej. `mis_submissions` y `ver_submission`.
3. Pregunta: _"¿Cómo voy en el contest Demo?"_ → chip `ver_scoreboard`.
4. Opcional: desde la cuenta del admin pregunta por "mis envíos": ve los suyos, no los de
   `demo_ana`.

**Qué demuestra.** El bff es **cliente MCP**: pide `tools/list` al MCP server, se las declara a
Gemini como funciones y ejecuta las que el modelo pide con `tools/call`. El MCP server es un
servicio aparte, sin estado, con tools de **solo lectura**, que llama a los servicios por gRPC
**con el JWT del usuario**: el asistente solo ve lo que el usuario puede ver. En el compose el
bff lo llama como `http://mcp:4100/mcp` y el MCP valida el `Host` (`MCP_ALLOWED_HOSTS` incluye
`mcp`) ([ADR 0006](adr/0006-mcp-server-consumido-por-bff.md)).

## 5. Kafka UI — topics y DLQ

1. Kafka UI → **Topics**: `user.registered` (compactado), `submission.created`,
   `submission.judged`, cada uno con 3 particiones y su `<topic>.dlq`.
2. **Consumers**: `judge`, `submissions`, `ranking` y un `bff-<id del contenedor>` por réplica
   del bff.
3. Terminal: publica un mensaje que no es protobuf en `submission.judged`:

   ```sh
   echo '?esto-no-es-protobuf' | docker compose -p juez exec -T kafka \
     /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server localhost:29092 \
     --topic submission.judged
   ```

4. Kafka UI → `submission.judged.dlq` → Messages: **dos** copias (una de submissions y una de
   ranking, cada consumidor manda la suya). Los consumidores siguen procesando; el bff solo lo
   registra y lo salta. `pnpm stack:logs submissions` muestra el warning
   `illegal tag: field no 7 wire type 7`.

**Qué demuestra.** Eventos con **contrato protobuf** versionado en `proto/`, key = id del
agregado (orden por submission dentro de una partición), consumidores idempotentes por
`event_id` y una **DLQ** por topic para lo que no se puede deserializar: un mensaje venenoso no
bloquea la partición ([ADR 0003](adr/0003-kafka-protobuf-eventos.md),
[ADR 0004](adr/0004-outbox-consumidores-idempotentes.md)). Los groups `bff-<id>` muestran el
group por réplica que necesita el fan-out a los WebSocket (los viejos se limpian con
`pnpm kafka:clean-bff-groups`).

## 6. Escalar el judge — `--scale judge=3`

1. Terminal:

   ```sh
   sh infra/scripts/compose.sh --profile apps up -d --no-deps --wait --scale judge=3 judge
   ```

2. Kafka UI → Consumers → `judge`: **3 miembros**, una partición de `submission.created` cada
   uno (el rebalance lo hace Kafka).
3. Genera carga: `pnpm stack:smoke` en dos terminales a la vez (o varios envíos desde la UI).
   En `pnpm stack:logs judge` se ve a `judge-1`, `judge-2` y `judge-3` juzgando en paralelo.
4. Vuelve a 2: el mismo comando con `--scale judge=2`.

**Qué demuestra.** El judge escala horizontalmente sin coordinación propia: todas las réplicas
están en el mismo consumer group y Kafka les reparte las particiones; cada una procesa un
mensaje a la vez. El tope útil es el número de particiones (3): una cuarta réplica quedaría
ociosa. Como los eventos se procesan por `submission_id` con un `event_id` determinista, un
rebalance a mitad de camino solo puede repetir un juzgamiento, nunca duplicar su efecto.

## Si algo falla en vivo

| Síntoma                                 | Qué hacer                                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| Login del admin: credenciales inválidas | El volumen tiene otro admin: `pnpm infra:reset` (borra datos) y `stack:up` + `stack:seed`.   |
| El veredicto no llega                   | `docker compose -p juez ps judge` y `pnpm stack:logs judge`; `start judge` si está detenido. |
| "Asistente deshabilitado"               | Falta `GEMINI_API_KEY` en `.env`; agrégala y `pnpm stack:up` (recrea el bff).                |
| Scoreboard sin cambios                  | Recarga una vez; revisa que el contest esté **En curso** (inicio en el pasado).              |
