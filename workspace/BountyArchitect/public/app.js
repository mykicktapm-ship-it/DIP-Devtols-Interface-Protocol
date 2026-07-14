window.app = (function() {
    let currentContext = 'sql';
    let allLogs = [];
    let activeTargets = [];
    let sessionId = localStorage.getItem('bounty_session_id') || Math.random().toString(36).substring(2, 10).toUpperCase();
    localStorage.setItem('bounty_session_id', sessionId);

    let globalVars = {
        TARGET_URL: 'https://api.target.com',
        PARAM: 'id',
        WEBHOOK: `${window.location.origin}/webhook/${sessionId}`,
        ATTACKER_IP: '10.10.10.10'
    };

    const db = {
        sql: {
            title: "SQL Injection (Взлом Баз Данных)", 
            desc: "Склейка пользовательского ввода с SQL запросом. Позволяет выполнить произвольные команды в контексте СУБД.",
            impact: "Полный дамп БД (учетки, пароли, токены). Чтение локальных файлов сервера.",
            logic: "Union-Based: Склейка таблиц. Blind/Time-Based: Использование задержек (SLEEP/WAITFOR).",
            tags: ['rce', 'data'], tools: "Burp Suite, SQLMap, Ghauri", result_loc: "HTTP Ответ / Live Webhook",
            interpreter: "SQL Parser Engine", template: "SELECT * FROM users WHERE [PARAM] = '[INPUT]'", trigger: ["'", '"', 'UNION', 'SLEEP', ';'],
            scenarios: [
                { name: "Auth Bypass", poc: "admin' OR 1=1 --", desc: "Обход логики (Всегда ИСТИНА)", res: "[УСПЕХ] Возвращено 1024 строки. Вход выполнен." },
                { name: "Time-Based Blind", poc: "admin' AND (SELECT SLEEP(10)) --", desc: "Усыпить сервер (MySQL)", res: "[ТАЙМАУТ] Сервер задержал ответ на 10 секунд." }
            ],
            views: {
                terminal: `curl -i -s -X GET "[TARGET_URL]?[PARAM]=[INPUT_ENC]"`,
                burp: `GET /?[PARAM]=[INPUT_RAW] HTTP/1.1\nHost: [TARGET_HOST]\nUser-Agent: BountyArchitect/1.0\nConnection: close`,
                devtools: `fetch("[TARGET_URL]?[PARAM]=[INPUT_ENC]")`
            }
        },
        nosql: {
            title: "NoSQL Injection (MongoDB)", 
            desc: "Вместо SQL используются JSON объекты. Отправка операторов запроса ($ne, $gt) ломает логику фильтрации.",
            impact: "Обход экранов авторизации. Массовая утечка документов из коллекций.",
            logic: "Type Juggling: Вместо строки передается объект {\"$ne\": null}.",
            tags: ['data'], tools: "NoSQLMap, Burp Suite", result_loc: "HTTP Ответ",
            interpreter: "MongoDB Engine", template: 'db.users.find({ username: "[INPUT]" })', trigger: ['{', '$'],
            scenarios: [
                { name: "Auth Bypass ($ne)", poc: '{"$ne": "non_existent"}', desc: "Выбрать пользователя, чье имя НЕ 'non_existent'", res: "[УСПЕХ] База пропустила запрос." }
            ],
            views: {
                terminal: `curl -i -s -X POST "[TARGET_URL]" -H "Content-Type: application/json" -d '{"[PARAM]": [INPUT_RAW]}'`,
                burp: `POST / HTTP/1.1\nHost: [TARGET_HOST]\nContent-Type: application/json\n\n{"[PARAM]": [INPUT_RAW]}`,
                devtools: `fetch("[TARGET_URL]", { method: "POST", body: JSON.stringify({ "[PARAM]": [INPUT_RAW] }) })`
            }
        }
    };

    function escapeHTML(str) { return str ? str.replace(/[&<>'"]/g, t => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[t] || t)) : ""; }
    function replaceVars(str) {
        let host = 'api.target.com'; try { host = new URL(globalVars.TARGET_URL).host; } catch(e) {}
        const input = document.getElementById('user-input') ? document.getElementById('user-input').value : "";
        return str ? str.replace(/\[TARGET_URL\]/g, globalVars.TARGET_URL)
                      .replace(/\[PARAM\]/g, globalVars.PARAM)
                      .replace(/\[WEBHOOK\]/g, globalVars.WEBHOOK)
                      .replace(/\[ATTACKER_IP\]/g, globalVars.ATTACKER_IP)
                      .replace(/\[TARGET_HOST\]/g, host)
                      .replace(/\[INPUT_RAW\]/g, input)
                      .replace(/\[INPUT_ENC\]/g, encodeURIComponent(input)) : "";
    }

    function updateVars() {
        globalVars.TARGET_URL = document.getElementById('var-target-url').value || 'https://api.target.com';
        globalVars.PARAM = document.getElementById('var-param').value || 'id';
        document.getElementById('var-webhook').value = globalVars.WEBHOOK;
        processArchitecture();
    }

    function loadContext(ctx) {
        currentContext = ctx;
        const data = db[ctx] || db['sql'];
        document.getElementById('view-title').innerText = data.title;
        document.getElementById('view-desc').innerText = data.desc;
        document.getElementById('view-interpreter').innerText = data.interpreter;
        document.getElementById('view-impact').innerHTML = data.impact;
        document.getElementById('view-logic').innerHTML = data.logic;
        document.getElementById('view-tools').innerText = data.tools;
        document.getElementById('view-result-loc').innerText = data.result_loc;

        const scContainer = document.getElementById('scenarios-container');
        if (scContainer) {
            scContainer.innerHTML = data.scenarios.map((sc, idx) => `
                <div onclick="window.app.loadPoC(${idx})" class="scenario-btn p-2 text-center text-xs h-full flex flex-col justify-center">
                    <span class="font-bold text-white">${sc.name}</span>
                    <span class="text-[9px] text-gray-400">${sc.desc}</span>
                </div>
            `).join('');
        }
        document.getElementById('user-input').value = "";
        processArchitecture();
    }

    function loadPoC(idx) {
        const data = db[currentContext] || db['sql'];
        document.getElementById('user-input').value = data.scenarios[idx].poc;
        processArchitecture();
    }

    function processArchitecture() {
        const input = document.getElementById('user-input').value;
        const data = db[currentContext] || db['sql'];
        const view = document.getElementById('interpreter-view');
        if (view) view.innerText = replaceVars(data.template).replace('[INPUT]', input || '...');

        const execResult = document.getElementById('execution-result');
        if (execResult && data.views) {
            execResult.innerHTML = `
                <div class="flex flex-col gap-2 font-mono text-[11px] text-left">
                    <div class="text-cyan-400 font-bold">> Terminal Layer:</div>
                    <pre class="bg-black/50 p-1.5 rounded text-green-400 select-all">${escapeHTML(replaceVars(data.views.terminal))}</pre>
                    <div class="text-purple-400 font-bold">> Burp Raw Layer:</div>
                    <pre class="bg-black/50 p-1.5 rounded text-purple-300 select-all whitespace-pre">${escapeHTML(replaceVars(data.views.burp))}</pre>
                </div>
            `;
        }
    }

    async function executePayload() {
        const input = document.getElementById('user-input').value;
        const data = db[currentContext] || db['sql'];
        const resBox = document.getElementById('execution-result');
        resBox.innerHTML = `<div class="text-xs text-cyan-400 animate-pulse">> Маршрутизация пакета на серверный интерпретатор...</div>`;

        setTimeout(async () => {
            let matched = data.scenarios.find(s => s.poc === input);
            let responseText = matched ? matched.res : "[SAFE] Сервер обработал ввод как безопасную строку.";
            resBox.innerHTML = `<pre class="text-green-400 font-mono">${escapeHTML(responseText)}</pre>`;

            await fetch('/api/history/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    eventType: `Simulation: ${data.title}`,
                    target: globalVars.TARGET_URL,
                    payload: input,
                    status: matched ? 'Triggered' : 'Failed',
                    response: responseText,
                    rawRequest: replaceVars(data.views.burp),
                    rawResponse: responseText
                })
            });
        }, 400);
    }

    async function scanTargets() {
        const selector = document.getElementById('cdp-target-selector');
        if (!selector) return;
        try {
            const res = await fetch('/api/cdp/targets');
            const data = await res.json();
            if (data.success && data.targets) {
                activeTargets = data.targets;
                selector.innerHTML = '<option value="">-- Выберите целевую страницу --</option>' + 
                    data.targets.map((t, idx) => `<option value="${idx}">[Вкладка] ${t.title.substring(0,25)}</option>`).join('');
            }
        } catch(e) { selector.innerHTML = '<option value="">Ошибка CDP сокета</option>'; }
    }

    function loadSelectedDevTools() {
        const idx = document.getElementById('cdp-target-selector').value;
        const frame = document.getElementById('cdp-native-frontend-frame');
        const overlay = document.getElementById('cdp-loading-overlay');
        if (idx === "" || !frame) return;

        overlay.classList.remove('hidden');
        const target = activeTargets[idx];
        if (target && target.devtoolsFrontendUrl) {
            let url = target.devtoolsFrontendUrl;
            if (url.startsWith('/devtools/')) url = `http://127.0.0.1:9222${url}`;
            frame.src = url;
            frame.onload = () => overlay.classList.add('hidden');
        }
    }

    let sseSource = null;
    function initWebhookSSE() {
        if (sseSource) sseSource.close();
        sseSource = new EventSource(`/api/webhook/events/${sessionId}`);
        sseSource.onmessage = (event) => {
            const data = JSON.parse(event.data);
            if (data.type === 'log') {
                allLogs.unshift(data.log);
                renderLogsList();
            } else if (data.type === 'clear') {
                allLogs = []; renderLogsList();
            }
        };
    }

    function renderLogsList() {
        const list = document.getElementById('webhook-requests-list');
        if (!list) return;
        if (allLogs.length === 0) { list.innerHTML = `<div class="text-gray-600 py-4 text-center">// Ожидание OOB запросов...</div>`; return; }
        list.innerHTML = allLogs.map(l => `
            <div onclick="window.app.viewLogDetails('${l.id}')" class="log-item p-2 text-xs font-mono cursor-pointer">
                <span class="log-method-badge method-get">${l.method}</span> ${escapeHTML(l.url.substring(0,40))}
            </div>
        `).join('');
    }

    function switchMainTab(tabId) {
        ['matrix', 'cdp-monitor', 'webhook'].forEach(t => {
            const view = document.getElementById('view-' + t);
            if (view) view.classList.add('hidden');
        });
        document.getElementById('view-' + tabId).classList.remove('hidden');
        if (tabId === 'cdp-monitor') scanTargets();
    }

    return {
        updateVars, switchMainTab, scanTargets, loadSelectedDevTools, loadContext, loadPoC, processArchitecture, executePayload,
        viewLogDetails(id) {
            const log = allLogs.find(l => l.id === id);
            if (log) document.getElementById('webhook-request-details').innerText = JSON.stringify(log.headers, null, 2);
        },
        clearWebhookLogs() { fetch(`/api/webhook/clear/${sessionId}`, { method: 'DELETE' }).then(() => { allLogs = []; renderLogsList(); }); },
        copyAllVars() { navigator.clipboard.writeText(JSON.stringify(globalVars)); },
        init() {
            document.getElementById('var-target-url').value = globalVars.TARGET_URL;
            document.getElementById('var-param').value = globalVars.PARAM;
            updateVars();
            loadContext('sql');
            initWebhookSSE();
        }
    };
})();
document.addEventListener('DOMContentLoaded', () => window.app.init());
