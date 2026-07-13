window.app = (function() {
    let activeTargets = [];

    function switchMainTab(tabId) {
        ['matrix', 'cdp-monitor'].forEach(t => {
            const view = document.getElementById('view-' + t);
            if (view) view.classList.add('hidden');
        });
        const targetView = document.getElementById('view-' + tabId);
        if (targetView) targetView.classList.remove('hidden');
        
        if (tabId === 'cdp-monitor') {
            scanTargets();
        }
    }

    // Сканирование открытых страниц в браузере
    async function scanTargets() {
        const selector = document.getElementById('cdp-target-selector');
        if (!selector) return;

        try {
            const res = await fetch('/api/cdp/targets');
            const data = await res.json();
            
            if (data.success && data.targets) {
                activeTargets = data.targets;
                selector.innerHTML = '<option value="">-- Выберите целевую страницу --</option>' + 
                    data.targets.map((t, idx) => `<option value="${idx}">[Вкладка] ${t.title.substring(0,30)}</option>`).join('');
            } else {
                selector.innerHTML = '<option value="">Вкладки не найдены</option>';
            }
        } catch(e) {
            selector.innerHTML = '<option value="">Ошибка подключения к CDP</option>';
        }
    }

    // Полноценная трансляция DevTools 1 в 1 без ручного F12 и перезагрузок
    function loadSelectedDevTools() {
        const selector = document.getElementById('cdp-target-selector');
        const frame = document.getElementById('cdp-native-frontend-frame');
        const overlay = document.getElementById('cdp-loading-overlay');
        
        if (!selector || !frame || !overlay || selector.value === "") return;

        overlay.classList.remove('hidden');
        const target = activeTargets[selector.value];
        
        if (target && target.devtoolsFrontendUrl) {
            let wsUrl = target.devtoolsFrontendUrl;
            // Корректируем относительный путь веб-сервера Chrome
            if (wsUrl.startsWith('/devtools/')) {
                wsUrl = `http://127.0.0.1:9222${wsUrl}`;
            }
            
            // Загружаем оригинальный инспектор (Elements/Network/Sources) во фрейм
            frame.src = wsUrl;
            frame.onload = () => { overlay.classList.add('hidden'); };
        }
    }

    return {
        switchMainTab, scanTargets, loadSelectedDevTools,
        updateVars() {}, processArchitecture() {}, executePayload() {}
    };
})();
document.addEventListener('DOMContentLoaded', () => { window.app.scanTargets(); });
