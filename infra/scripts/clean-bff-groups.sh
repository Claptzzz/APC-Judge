#!/bin/sh
# Borra de Kafka los consumer groups huérfanos del BFF.
#
# Cada réplica del BFF consume `submission.judged` con su propio group,
# `<BFF_KAFKA_GROUP_ID>-<hostname>` (en docker el hostname es el id del contenedor), porque
# cada una tiene que recibir todos los veredictos para sus clientes WebSocket. Al recrear el
# contenedor (`stack:up` con una imagen nueva, `--force-recreate`, `--scale`) el group anterior
# queda vacío en Kafka hasta que vencen sus offsets (`offsets.retention.minutes`, 7 días por
# defecto). Este script lista los groups con ese prefijo y borra los que no tienen miembros;
# Kafka rechaza borrar un group activo, así que los de las réplicas vivas se conservan.
#
# Uso: pnpm kafka:clean-bff-groups [--dry-run]
# Prefijo: BFF_KAFKA_GROUP_ID del shell, si no del .env (o JUEZ_ENV_FILE), si no `bff`.
set -eu

ROOT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
if [ -n "${JUEZ_ENV_FILE:-}" ]; then
  ENV_FILE="$JUEZ_ENV_FILE"
else
  ENV_FILE="$ROOT_DIR/.env"
  [ -f "$ENV_FILE" ] || ENV_FILE="$ROOT_DIR/.env.example"
fi
PREFIX="${BFF_KAFKA_GROUP_ID:-}"
[ -n "$PREFIX" ] || PREFIX=$(sed -n 's/^BFF_KAFKA_GROUP_ID=//p' "$ENV_FILE" 2>/dev/null | tail -n 1)
PREFIX="${PREFIX:-bff}"

DRY_RUN=false
if [ "${1:-}" = "--dry-run" ]; then DRY_RUN=true; fi

kafka_groups() {
  sh "$ROOT_DIR/infra/scripts/compose.sh" exec -T kafka \
    /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:29092 "$@"
}

BFF_GROUPS=$(kafka_groups --list | grep "^$PREFIX-" || true)
if [ -z "$BFF_GROUPS" ]; then
  echo "No hay consumer groups con el prefijo $PREFIX-."
  exit 0
fi

# Estado de cada group (Stable = con miembros, Empty = huérfano).
EMPTY=""
for group in $BFF_GROUPS; do
  state=$(kafka_groups --describe --state --group "$group" 2>/dev/null |
    awk -v g="$group" '$1 == g { print $(NF - 1) }')
  echo "$group: ${state:-desconocido}"
  if [ "$state" = "Empty" ]; then EMPTY="$EMPTY $group"; fi
done

if [ -z "$EMPTY" ]; then
  echo "Ningún group vacío que borrar."
  exit 0
fi
if [ "$DRY_RUN" = true ]; then
  echo "--dry-run: se borrarían:$EMPTY"
  exit 0
fi

# shellcheck disable=SC2086
set -- $EMPTY
ARGS=""
for group in "$@"; do ARGS="$ARGS --group $group"; done
# shellcheck disable=SC2086
kafka_groups --delete $ARGS
