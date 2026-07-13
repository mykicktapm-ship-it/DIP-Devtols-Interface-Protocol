const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(bodyParser.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const HISTORY_FILE = path.join(__dirname, 'storage', 'history', 'log.json');
const FILES_DIR = path.join(__dirname, 'storage', 'files');
let webhookClients = [];

function readHistory() {
    if (fs.existsSync(HISTORY_FILE)) {
        try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch(e) {}
    }
    return [];
}
function writeHistory(data) { fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2), 'utf8'); }

// Функция получения WebSocket URL от Chromium
function getChromiumWS() {
    return new Promise((resolve, reject) => {
        http.get('http://127.0.0.1:9222/json', (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const targets = JSON.parse(data);
                    const page = targets.find(t => t.type === 'page');
                    if (page) resolve(page.webSocketDebuggerUrl);
                    else reject(new Error("Вкладки не найдены"));
                } catch(e) { reject(e); }
            });
        }).on('error', (e) => reject(e));
    });
}

// --- API: ОТПРАВКА СЫРЫХ СЛУЖЕБНЫХ ПАКЕТОВ CDP ---
app.post('/api/cdp/dispatch', async (req, res) => {
    const { method, params } = req.body;
    try {
        const wsUrl = await getChromiumWS();
        const ws = new WebSocket(wsUrl);
        
        ws.on('open', () => {
            const frame = { id: Date.now(), method, params: params || {} };
            ws.send(JSON.stringify(frame));
        });

        ws.on('message', (message) => {
            const response = JSON.parse(message);
            ws.close();
            res.json({ success: true, response });
        });

        ws.on('error', (err) => {
            res.json({ success: false, error: err.message });
        });
    } catch (err) {
        res.json({ success: false, error: "Chromium CDP Offline (Проверьте старт-скрипт)" });
    }
});

app.get('/api/cdp/status', async (req, res) => {
    try {
        const wsUrl = await getChromiumWS();
        res.json({ active: true, wsUrl });
    } catch(e) {
        res.json({ active: false, error: e.message });
    }
});

// --- API: ИСТОРИЯ И ВЕБХУКИ ---
app.get('/api/history', (req, res) => res.json({ success: true, history: readHistory() }));
app.post('/api/history/save', (req, res) => {
    const history = readHistory();
    const entry = { id: 'SIM-' + Math.random().toString(36).substring(2,7).toUpperCase(), timestamp: new Date().toISOString(), ...req.body };
    history.unshift(entry); writeHistory(history); res.json({ success: true, entry });
});
app.delete('/api/history/clear', (req, res) => { writeHistory([]); res.json({ success: true }); });

app.get('/api/files', (req, res) => {
    const files = fs.readdirSync(FILES_DIR).map(name => ({ name, createdAt: fs.statSync(path.join(FILES_DIR, name)).birthtime }));
    res.json({ success: true, files });
});
app.post('/api/files/save', (req, res) => {
    fs.writeFileSync(path.join(FILES_DIR, req.body.filename), req.body.content, 'utf-8');
    res.json({ success: true });
});
app.get('/api/files/download/:name', (req, res) => res.download(path.join(FILES_DIR, req.params.name)));

app.get('/api/webhook/events/:sessionId', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    const client = { id: req.params.sessionId, res };
    webhookClients.push(client);
    req.on('close', () => { webhookClients = webhookClients.filter(c => c.res !== res); });
});

app.all('/webhook/:sessionId', (req, res) => {
    const log = { id: 'REQ-' + Math.random().toString(36).substring(2,7).toUpperCase(), timestamp: new Date().toISOString(), method: req.method, url: req.originalUrl, headers: req.headers, body: req.body || '', ip: req.ip };
    webhookClients.forEach(c => { if (c.id === req.params.sessionId) c.res.write(`data: ${JSON.stringify({ type: 'log', log })}\n\n`); });
    res.send('[+] Callback captured');
});

app.listen(PORT, () => console.log(`[+] Backend running on port ${PORT}`));
