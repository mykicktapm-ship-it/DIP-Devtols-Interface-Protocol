const WebSocket = require('ws');
const http = require('http');

// Правило П.1: Жесткая фиксация цели (Target)
const TARGET_DOMAIN = 'slotik'; 
const CDP_JSON_URL = 'http://127.0.0.1:9222/json';

class IntentTranslator {
    constructor() {
        this.ws = null;
        this.messageId = 1;
        this.callbacks = new Map();
        this.isConnected = false;
    }

    async init() {
        console.log('[*] Intent Translator запущен. Поиск целевого V8-контекста...');
        this.pollTarget();
    }

    async pollTarget() {
        try {
            const res = await fetch(CDP_JSON_URL);
            const targets = await res.json();
            
            // Ищем вкладку, соответствующую целевому домену
            const page = targets.find(t => t.type === 'page' && t.url.includes(TARGET_DOMAIN));

            if (!page) {
                setTimeout(() => this.pollTarget(), 2000);
                return;
            }

            if (!this.isConnected) {
                this.connect(page.webSocketDebuggerUrl, page.title);
            }
        } catch (e) {
            setTimeout(() => this.pollTarget(), 2000);
        }
    }

    connect(wsUrl, title) {
        console.log(`[+] Подключение к CDP-сокету: ${title}`);
        this.ws = new WebSocket(wsUrl);
        this.isConnected = true;

        this.ws.on('open', async () => {
            console.log('[+] CDP-туннель установлен. Активация доменов перехвата...');
            
            // Активация доменов для Observation (Раздел 3 ТЗ)
            await this.send('Page.enable');
            await this.send('Network.enable');
            await this.send('DOM.enable');
            
            // Включаем паузу на каждый сетевой запрос для фильтрации трафика
            await this.send('Fetch.enable', {
                patterns: [{ requestStage: 'Request' }]
            });
            console.log('[+] Блокирующий Allowlist (Правило П.2) активирован.');
        });

        this.ws.on('message', (data) => this.handleMessage(data));
        
        this.ws.on('close', () => {
            console.log('[-] Сокет закрыт. Реконнект...');
            this.isConnected = false;
            this.pollTarget();
        });
    }

    async send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = this.messageId++;
            this.callbacks.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async handleMessage(rawData) {
        const msg = JSON.parse(rawData);
        
        // Разрешение Promise для отправленных команд
        if (msg.id && this.callbacks.has(msg.id)) {
            this.callbacks.get(msg.id).resolve(msg.result);
            this.callbacks.delete(msg.id);
        }

        // Обработка входящих событий от V8
        if (msg.method === 'Fetch.requestPaused') {
            await this.handleFetchIntercept(msg.params);
        } else if (msg.method === 'Network.requestWillBeSent') {
            this.handleObservation(msg.params);
        }
    }

    // Обработчик события: Пауза сетевого запроса
    async handleFetchIntercept(params) {
        const reqId = params.requestId;
        const url = params.request.url;

        // П.2 и П.6: Фильтрация сторонних доменов до записи в шину
        if (!url.includes(TARGET_DOMAIN) && !url.includes('127.0.0.1')) {
            console.log(`[BLOCKED] Отброшен сторонний трафик: ${url.substring(0, 50)}...`);
            // Физически убиваем запрос на уровне движка
            await this.send('Fetch.failRequest', { 
                requestId: reqId, 
                errorReason: 'AccessDenied' 
            });
            return;
        }

        // Пропускаем легитимный целевой трафик
        await this.send('Fetch.continueRequest', { requestId: reqId });
    }

    // Обработчик события: Формирование Observation для LLM
    handleObservation(params) {
        const url = params.request.url;
        if (url.includes(TARGET_DOMAIN)) {
            console.log(`[OBSERVATION] Активность: ${params.request.method} ${url.substring(0, 60)}...`);
            // TODO: Отправка JSON-пакета в событийную шину Go-сервера (Event Bus)
        }
    }
}

const translator = new IntentTranslator();
translator.init();
