#!/bin/bash

BASE_DIR="/home/chikagowap/firejail2"
CHROME_PATH="$BASE_DIR/bin/chrome-linux64/chrome"
PROFILE_DIR="$BASE_DIR/profiles/chrome_profile"
GO_APP_DIR="$BASE_DIR/workspace/BountyArchitectGo"
GO_BINARY="/usr/local/go/bin/go"
DIP_CONSOLE_BRIDGE="${DIP_CONSOLE_BRIDGE:-0}"
DIP_CONSOLE_BRIDGE_BINDING="${DIP_CONSOLE_BRIDGE_BINDING:-0}"

for arg in "$@"; do
  case "$arg" in
    --console-bridge)
      DIP_CONSOLE_BRIDGE=1
      ;;
    --console-bridge-binding)
      DIP_CONSOLE_BRIDGE=1
      DIP_CONSOLE_BRIDGE_BINDING=1
      ;;
    --no-console-bridge)
      DIP_CONSOLE_BRIDGE=0
      DIP_CONSOLE_BRIDGE_BINDING=0
      ;;
  esac
done

mkdir -p "$PROFILE_DIR"

echo "[*] Запуск Go-бэкенда..."
fuser -k 3000/tcp > /dev/null 2>&1
cd "$GO_APP_DIR"
$GO_BINARY run main.go > go_server.log 2>&1 &

echo "[*] Запуск CDP translator..."
fuser -k 3005/tcp > /dev/null 2>&1
DIP_CONSOLE_BRIDGE="$DIP_CONSOLE_BRIDGE" \
DIP_CONSOLE_BRIDGE_BINDING="$DIP_CONSOLE_BRIDGE_BINDING" \
  node translator/index.js > translator.log 2>&1 &
echo "[*] DIP_CONSOLE_BRIDGE=$DIP_CONSOLE_BRIDGE DIP_CONSOLE_BRIDGE_BINDING=$DIP_CONSOLE_BRIDGE_BINDING"

echo "[*] Авторизация графической подсистемы X11..."
xhost +local: > /dev/null 2>&1

echo "[+] Маршрутизация трафика в Burp Suite..."
PROXY_ARG="--proxy-server=http://127.0.0.1:8080"

echo "[*] Запуск Chromium CfT (Защита фонового рантайма)..."
firejail --noprofile \
  --caps.drop=all \
  --seccomp \
  --env=DISPLAY=$DISPLAY \
  --env=GTK_IM_MODULE=xim \
  --env=QT_IM_MODULE=xim \
  --env=XMODIFIERS=@im=none \
  "$CHROME_PATH" \
    --user-data-dir="$PROFILE_DIR" \
    --no-sandbox \
    --test-type \
    --disable-web-security \
    --disable-site-isolation-trials \
    --disable-features=IsolateOrigins,site-per-process,CalculateNativeWinOcclusion \
    $PROXY_ARG \
    --remote-debugging-port=9222 \
    --remote-allow-origins=* \
    --no-first-run \
    --ignore-certificate-errors \
    --disable-blink-features=AutomationControlled \
    --disable-background-timer-throttling \
    --disable-backgrounding-occluded-windows \
    --disable-renderer-backgrounding \
    --no-lifecycle-state-changes \
    "http://127.0.0.1:3000"
