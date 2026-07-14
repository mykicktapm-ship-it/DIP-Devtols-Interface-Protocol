const WebSocket = require('ws');
const http = require('http');

const GO_ACTIVE_TARGET = 'http://127.0.0.1:3000/api/cdp/active';
const GO_EVENT_BUS = 'http://127.0.0.1:3000/api/events';

class IntentTranslator {
    constructor() {
        this.ws = null;
        this.messageId = 1;
        this.callbacks = new Map();
        
        this.currentWsUrl = '';
        this.allowedDomain = '';
        this.isCollectingSnapshot = false;
        this.heapSnapshotChunks = [];
        this.eventBuffer = [];

        // Каждые 1.5 сек сбрасываем батчи
        setInterval(() => this.flushEvents(), 1500);
        // Каждую 1 сек синхронизируем выбранную в UI цель
        setInterval(() => this.syncActiveTarget(), 1000);

        this.startInternalHttpServer();
    }

    async init() {
        console.log('[*] Intent Translator запущен. Ожидание выбора цели из UI...');
    }

    async syncActiveTarget() {
        try {
            const res = await fetch(GO_ACTIVE_TARGET);
            const active = await res.json();
            
            if (active && active.wsUrl && active.wsUrl !== this.currentWsUrl) {
                console.log(`[+] Смена цели обнаружена: ${active.url}`);
                this.currentWsUrl = active.wsUrl;
                this.allowedDomain = this.getBaseDomain(active.url);
                
                if (this.ws) {
                    this.ws.close();
                }
                this.connect(active.wsUrl);
            }
        } catch (e) {
            // Ожидание старта Go-сервера
        }
    }

    // Выделение домена 2-го уровня для динамического Allowlist
    getBaseDomain(urlStr) {
        try {
            const parsed = new URL(urlStr);
            const host = parsed.hostname;
            if (host === 'localhost' || host === '127.0.0.1') return host;
            const parts = host.split('.');
            if (parts.length >= 2) {
                return parts.slice(-2).join('.'); // projectfnx.com или slotik.com
            }
            return host;
        } catch (e) {
            return '';
        }
    }

    startInternalHttpServer() {
        http.createServer(async (req, res) => {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

            if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

            if (req.url === '/trigger' && req.method === 'GET') {
                if (this.isCollectingSnapshot) {
                    res.writeHead(409, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: "Snapshot in progress" }));
                    return;
                }
                this.triggerHeapSnapshot();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
            } else {
                res.writeHead(404); res.end();
            }
        }).listen(3005, '127.0.0.1', () => {
            console.log('[+] Внутренний мост C++/Node API запущен на http://127.0.0.1:3005');
        });
    }

    connect(wsUrl) {
        console.log(`[+] Подключение к CDP-сокету: ${wsUrl}`);
        this.ws = new WebSocket(wsUrl);

        this.ws.on('open', async () => {
            await this.send('Page.enable');
            await this.send('Network.enable');
            await this.send('DOM.enable');
            await this.send('HeapProfiler.enable');
            await this.send('Fetch.enable', { patterns: [{ requestStage: 'Request' }] });
            console.log(`[+] Динамический Allowlist активирован для домена: [${this.allowedDomain}]`);
        });

        this.ws.on('message', (data) => this.handleMessage(data));
        this.ws.on('close', () => {
            this.currentWsUrl = '';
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
        if (msg.id && this.callbacks.has(msg.id)) {
            this.callbacks.get(msg.id).resolve(msg.result);
            this.callbacks.delete(msg.id);
        }
        if (msg.method === 'Fetch.requestPaused') {
            await this.handleFetchIntercept(msg.params);
        } else if (msg.method === 'HeapProfiler.addHeapSnapshotChunk') {
            this.heapSnapshotChunks.push(msg.params.chunk);
        } else if (msg.method === 'HeapProfiler.reportHeapSnapshotProgress') {
            if (msg.params.finished) this.processFullSnapshot();
        }
    }

    async handleFetchIntercept(params) {
        const reqId = params.requestId;
        const url = params.request.url;

        if (!this.allowedDomain) {
            await this.send('Fetch.continueRequest', { requestId: reqId });
            return;
        }

        // Блокируем весь сторонний мусор, пропускаем только цель, локалхосты и системные ассеты devtools
        if (!url.includes(this.allowedDomain) && 
            !url.includes('127.0.0.1') && 
            !url.includes('localhost') && 
            !url.startsWith('chrome-devtools://')) {
            await this.send('Fetch.failRequest', { requestId: reqId, errorReason: 'AccessDenied' });
            return;
        }

        if (url.includes(this.allowedDomain)) {
            this.eventBuffer.push({
                source: 'cdp',
                type: params.resourceType || 'fetch',
                ts: Date.now(),
                payload: { method: params.request.method, url: url.substring(0, 120) }
            });
        }

        await this.send('Fetch.continueRequest', { requestId: reqId });
    }

    async triggerHeapSnapshot() {
        if (this.isCollectingSnapshot || !this.ws) return;
        console.log('[*] Ручной съем Heap Snapshot сессии V8...');
        this.heapSnapshotChunks = [];
        this.isCollectingSnapshot = true;
        await this.send('HeapProfiler.takeHeapSnapshot', { reportProgress: true });
    }

    async processFullSnapshot() {
        const fullRawSnapshot = this.heapSnapshotChunks.join('');
        this.heapSnapshotChunks = [];
        this.isCollectingSnapshot = false;

        console.log('[+] Снапшот собран. Передача на Enterprise-профайлер (3006)...');
        
        try {
            const res = await fetch('http://127.0.0.1:3006/analyze-graph', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: fullRawSnapshot
            });
            const graphResult = await res.json();
            
            this.eventBuffer.push({
                source: 'live-cluster',
                type: 'heap-graph',
                ts: Date.now(),
                payload: {
                    success: graphResult.success,
                    parsed: graphResult.total_nodes_parsed || 0,
                    objects: graphResult.objects || [],
                    filename: 'Live Session'
                }
            });
        } catch (err) {
            console.error('[-] Ошибка связи с С++ сопроцессором (3006):', err.message);
        }
    }

    async flushEvents() {
        if (this.eventBuffer.length === 0) return;
        const batch = [...this.eventBuffer];
        this.eventBuffer = [];
        try {
            await fetch(GO_EVENT_BUS, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(batch)
            });
        } catch (e) { this.eventBuffer.unshift(...batch); }
    }
}

const translator = new IntentTranslator();
translator.init();
