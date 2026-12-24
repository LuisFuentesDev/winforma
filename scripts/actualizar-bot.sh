#!/bin/bash
# Sube a Supabase la versión del bot que hay en esta carpeta.
# Uso, desde la carpeta del proyecto:  bash scripts/actualizar-bot.sh
set -euo pipefail
cd "$(dirname "$0")/.."

REF="rogafinwshzgornhrxap"

alto() { echo; echo "✗ $1"; echo "  No seguí con los pasos siguientes."; exit 1; }
if command -v supabase >/dev/null; then SB=(supabase); else SB=(npx --yes supabase); fi

echo "1/3 Revisando…"
[ "$(cat supabase/.temp/project-ref 2>/dev/null)" = "$REF" ] || alto "La carpeta no está enlazada a $REF."
SALIDA=$("${SB[@]}" db push --dry-run 2>&1) || { echo "$SALIDA"; alto "Supabase no respondió bien. Si pide iniciar sesión, corre: supabase login"; }
PENDIENTES=$(echo "$SALIDA" | grep -oE '[0-9]{14}_[A-Za-z0-9_-]+\.sql' | sort -u || true)
# Solo se aceptan las del bot, que se llaman FECHA_bot_algo.sql.
OTRAS=$(echo "$PENDIENTES" | grep -vE '^[0-9]{14}_bot_[a-z_]+\.sql$' | grep . || true)
if [ -n "$OTRAS" ]; then
  echo "$OTRAS"; alto "Hay otras migraciones pendientes además de las del bot."
fi
if [ -z "$PENDIENTES" ] && ! echo "$SALIDA" | grep -qi "up to date"; then
  echo "$SALIDA"; alto "No entendí la respuesta de Supabase."
fi

echo
echo "Esto cambiará producción:"
[ -n "$PENDIENTES" ] && echo "$PENDIENTES" | sed 's/^/  - Cambiar tablas del bot: /'
echo "  - Desplegar whatsapp-bot (no toca la web ni instagram-sync)"
read -r -p "¿Seguimos? Escribe si y Enter: " RESPUESTA
case "$RESPUESTA" in si|SI|Si|sí|Sí) ;; *) alto "Cancelado." ;; esac

echo; echo "2/3 Subiendo…"
if [ -n "$PENDIENTES" ]; then "${SB[@]}" db push --yes || alto "No se pudieron cambiar las tablas."; fi
"${SB[@]}" functions deploy whatsapp-bot --project-ref "$REF" || alto "Falló el despliegue."

echo; echo "3/3 Comprobando…"
sleep 3
# Sin firma de Meta el bot debe rechazar con 403.
BOT=$(curl -s -o /dev/null -w '%{http_code}' "https://$REF.supabase.co/functions/v1/whatsapp-bot" || true)
[ "$BOT" = "403" ] || alto "El bot respondió $BOT y esperaba 403."
echo; echo "✓ Bot actualizado."
