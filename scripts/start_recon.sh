#!/bin/bash

BASE_DIR="/home/chikagowap/firejail2"
CHROME_PATH="$BASE_DIR/bin/chrome-linux64/chrome"
PROFILE_DIR="$BASE_DIR/profiles/chrome_profile"
APP_DIR="$BASE_DIR/workspace/BountyArchitect"

mkdir -p "$PROFILE_DIR"

echo "[*] Запуск локального Node.js ядра Bounty Architect..."
fuser -k 3000/tcp > /dev/null 2>&1
cd "$APP_DIR"
node server.js > /dev/null 2>&1 &

echo "[*] Авторизация графической подсистемы X11..."
xhost +local: > /dev/null 2>&1

PROXY_ARG=""
if timeout 0.4 bash -c 'cat < /dev/null > /dev/tcp/127.0.0.1/8080' 2>/dev/null; then
    echo "[+] Внешний Burp Suite обнаружен на порту 8080. Трафик перехватывается."
    PROXY_ARG="--proxy-server=http://127.0.0.1:8080"
fi

echo "[*] Запуск Chromium CfT (Разрешение Cross-Origin CDP сокетов)..."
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
    --disable-features=IsolateOrigins,site-per-process \
    $PROXY_ARG \
    --remote-debugging-port=9222 \
    --remote-allow-origins=* \
    --no-first-run \
    --ignore-certificate-errors \
    --disable-blink-features=AutomationControlled \
    "http://localhost:3000"
