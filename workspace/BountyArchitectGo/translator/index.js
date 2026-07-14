const WebSocket = require('ws');
const http = require('http');

const GO_ACTIVE_TARGET = 'http://127.0.0.1:3000/api/cdp/active';
const GO_EVENT_BUS = 'http://127.0.0.1:3000/api/events';
const DIP_CONSOLE_MARKER = '__DIP_EVENT__';
const DIP_BINDING_NAME = '__DIP_SEND__';

function isEnabledFlag(value) {
    return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());
}

function readCliFlag(name) {
    const arg = process.argv.find((item) => item === `--${name}` || item.startsWith(`--${name}=`));
    if (!arg) return '';
    if (arg.includes('=')) return arg.split('=').slice(1).join('=');
    return '1';
}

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
        this.consoleBridgeEnabled = isEnabledFlag(process.env.DIP_CONSOLE_BRIDGE) || isEnabledFlag(readCliFlag('console-bridge'));
        this.consoleBridgeBindingEnabled = isEnabledFlag(process.env.DIP_CONSOLE_BRIDGE_BINDING) || isEnabledFlag(readCliFlag('console-bridge-binding'));

        // Каждые 1.5 сек сбрасываем батчи
        setInterval(() => this.flushEvents(), 1500);
        // Каждую 1 сек синхронизируем выбранную в UI цель
        setInterval(() => this.syncActiveTarget(), 1000);

        this.startInternalHttpServer();
    }

    async init() {
        console.log('[*] Intent Translator запущен. Ожидание выбора цели из UI...');
        console.log(`[*] DIP console bridge: ${this.consoleBridgeEnabled ? 'enabled' : 'disabled'}${this.consoleBridgeBindingEnabled ? ' (Runtime.addBinding)' : ''}`);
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
            await this.send('Runtime.enable');
            if (this.consoleBridgeEnabled) {
                await this.installConsoleBridge();
            }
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

    async installConsoleBridge() {
        if (this.consoleBridgeBindingEnabled) {
            await this.send('Runtime.addBinding', { name: DIP_BINDING_NAME });
        }
        await this.send('Page.addScriptToEvaluateOnNewDocument', {
            source: this.buildConsoleBridgeScript()
        });
        await this.send('Runtime.evaluate', {
            expression: this.buildConsoleBridgeScript(),
            includeCommandLineAPI: false,
            silent: true
        });
        console.log('[+] DIP console bridge injected');
    }

    buildConsoleBridgeScript() {
        return `(() => {
    if (window.DIP && window.DIP.__version === 1) return;

    const marker = ${JSON.stringify(DIP_CONSOLE_MARKER)};
    const bindingName = ${JSON.stringify(this.consoleBridgeBindingEnabled ? DIP_BINDING_NAME : '')};
    const allowedTypes = new Set(['inspect', 'heap', 'network', 'flags', 'custom']);
    const safeJson = (value) => {
        try { return JSON.stringify(value); } catch (error) { return JSON.stringify({ error: String(error && error.message || error) }); }
    };
    const emit = (type, payload) => {
        const event = {
            schema: 'dip.console.v1',
            type,
            ts: Date.now(),
            href: String(location.href),
            payload: payload == null ? {} : payload
        };
        const raw = safeJson(event);
        if (bindingName && typeof window[bindingName] === 'function') {
            window[bindingName](raw);
        } else {
            console.debug(marker, raw);
        }
        return event;
    };
    const inspect = (selector) => {
        if (typeof selector !== 'string' || selector.length > 512) {
            return emit('inspect', { ok: false, error: 'selector must be a string <= 512 chars' });
        }
        let node = null;
        try { node = document.querySelector(selector); } catch (error) {
            return emit('inspect', { ok: false, selector, error: String(error && error.message || error) });
        }
        if (!node) return emit('inspect', { ok: false, selector, found: false });
        const rect = node.getBoundingClientRect();
        return emit('inspect', {
            ok: true,
            selector,
            found: true,
            tag: node.tagName,
            id: node.id || '',
            classes: String(node.className || '').slice(0, 256),
            text: String(node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500),
            rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            attributes: Array.from(node.attributes || []).slice(0, 25).map((attr) => ({ name: attr.name, value: String(attr.value).slice(0, 300) }))
        });
    };
    const heap = () => emit('heap', {
        memory: performance && performance.memory ? {
            jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
            totalJSHeapSize: performance.memory.totalJSHeapSize,
            usedJSHeapSize: performance.memory.usedJSHeapSize
        } : null
    });
    const network = () => emit('network', {
        entries: performance.getEntriesByType('resource').slice(-100).map((entry) => ({
            name: String(entry.name).slice(0, 500),
            initiatorType: entry.initiatorType,
            duration: entry.duration,
            transferSize: entry.transferSize || 0,
            encodedBodySize: entry.encodedBodySize || 0,
            decodedBodySize: entry.decodedBodySize || 0
        }))
    });
    const flags = () => emit('flags', {
        bridge: true,
        version: 1,
        binding: Boolean(bindingName),
        allowedTypes: Array.from(allowedTypes),
        commands: ['DIP.inspect(selector)', 'DIP.heap()', 'DIP.network()', 'DIP.flags()', 'DIP.send(type, payload)']
    });
    const send = (type, payload) => {
        const normalizedType = String(type || '').slice(0, 64);
        if (!allowedTypes.has(normalizedType)) {
            return emit('custom', { ok: false, error: 'type is not allowlisted', requestedType: normalizedType });
        }
        return emit(normalizedType, payload && typeof payload === 'object' ? payload : { value: payload });
    };

    Object.defineProperty(window, 'DIP', {
        configurable: false,
        enumerable: false,
        writable: false,
        value: Object.freeze({ __version: 1, inspect, heap, network, flags, send })
    });
})();`;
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
        } else if (msg.method === 'Runtime.consoleAPICalled') {
            this.handleConsoleApiCalled(msg.params);
        } else if (msg.method === 'Runtime.bindingCalled') {
            this.handleBindingCalled(msg.params);
        }
    }

    handleConsoleApiCalled(params) {
        if (!this.consoleBridgeEnabled || params.type !== 'debug' || !Array.isArray(params.args) || params.args.length < 2) return;
        const marker = params.args[0] && params.args[0].value;
        const raw = params.args[1] && params.args[1].value;
        if (marker !== DIP_CONSOLE_MARKER || typeof raw !== 'string') return;
        this.forwardDipConsoleEvent(raw, 'console.debug');
    }

    handleBindingCalled(params) {
        if (!this.consoleBridgeEnabled || params.name !== DIP_BINDING_NAME || typeof params.payload !== 'string') return;
        this.forwardDipConsoleEvent(params.payload, 'Runtime.bindingCalled');
    }

    forwardDipConsoleEvent(raw, transport) {
        let event;
        try {
            event = JSON.parse(raw);
        } catch (error) {
            return;
        }
        if (!event || event.schema !== 'dip.console.v1' || typeof event.type !== 'string') return;

        this.eventBuffer.push({
            source: 'dip-console',
            type: event.type,
            ts: Number(event.ts) || Date.now(),
            payload: {
                transport,
                href: String(event.href || '').slice(0, 1000),
                data: event.payload && typeof event.payload === 'object' ? event.payload : {}
            }
        });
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
