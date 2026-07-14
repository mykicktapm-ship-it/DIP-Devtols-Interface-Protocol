const http = require('http');
const path = require('path');
// Подключаем наш обновленный бинарный анализатор топологии V8
const heapAnalyzer = require(path.join(__dirname, 'build', 'Release', 'heap_analyzer.node'));

const PORT = 3006;

http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204); res.end(); return;
    }

    if (req.url === '/analyze-graph' && req.method === 'POST') {
        let rawData = '';
        // Потоковое чтение гигабайтного слепка памяти V8
        req.on('data', chunk => { rawData += chunk.toString(); });
        req.on('end', () => {
            try {
                console.log(`[*] Profile Сервер [3006]: Принят дамп кучи. Длина строки: ${rawData.length}. Нарезка графа C++...`);
                
                // Вызов С++ графового парсера
                const graphResult = heapAnalyzer.analyze(rawData);
                
                console.log(`[+] С++ Успешно выделил объекты. Найдено целей: ${graphResult.objects ? graphResult.objects.length : 0}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(graphResult));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message }));
            }
        });
    } else {
        res.writeHead(404); res.end();
    }
}).listen(PORT, '127.0.0.1', () => {
    console.log(`[⚡] Выделенный ENTERPRISE-профайлер кучи запущен на http://127.0.0.1:${PORT}`);
});
