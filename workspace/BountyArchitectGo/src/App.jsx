import React, { useState, useEffect } from 'react';

export default function App() {
  const [targets, setTargets] = useState([]);
  const [selectedIdx, setSelectedIdx] = useState('');
  const [activeFrameUrl, setActiveFrameUrl] = useState('');
  const [localFiles, setLocalFiles] = useState([]);
  const [events, setEvents] = useState([]);
  const [queue, setQueue] = useState([]);
  const [log, setLog] = useState([]);
  const [isCapturingLive, setIsCapturingLive] = useState(false);

  const reloadData = async () => {
    try {
      const resT = await fetch('http://127.0.0.1:3000/api/cdp/targets').catch(() => null);
      if (resT && resT.ok) {
        const dataT = await resT.json().catch(() => []);
        if (Array.isArray(dataT)) setTargets(dataT);
      }
      const resF = await fetch('http://127.0.0.1:3000/api/files/list').catch(() => null);
      if (resF && resF.ok) {
        const dataF = await resF.json().catch(() => ({}));
        if (dataF && dataF.files) setLocalFiles(dataF.files);
      }
      const resE = await fetch('http://127.0.0.1:3000/api/events').catch(() => null);
      if (resE && resE.ok) {
        const dataE = await resE.json().catch(() => []);
        if (Array.isArray(dataE)) setEvents(dataE);
      }
      const resQ = await fetch('http://127.0.0.1:3000/api/actions/queue').catch(() => null);
      if (resQ && resQ.ok) {
        const dataQ = await resQ.json().catch(() => []);
        if (Array.isArray(dataQ)) setQueue(dataQ);
      }
      const resL = await fetch('http://127.0.0.1:3000/api/actions/log').catch(() => null);
      if (resL && resL.ok) {
        const dataL = await resL.json().catch(() => []);
        if (Array.isArray(dataL)) setLog(dataL);
      }
    } catch (e) { console.error(e); }
  };

  useEffect(() => {
    reloadData();
    const interval = setInterval(reloadData, 2000);
    return () => clearInterval(interval);
  }, []);

  const triggerLiveSnapshot = async () => {
    setIsCapturingLive(true);
    await fetch('http://127.0.0.1:3000/api/heap/trigger');
    setTimeout(() => { setIsCapturingLive(false); reloadData(); }, 5000);
  };

  const analyzeStaticFile = async (filename) => {
    await fetch(`http://127.0.0.1:3000/api/heap/analyze-file?name=${encodeURIComponent(filename)}`, { method: 'POST' });
    reloadData();
  };

  const handleApprove = async (id, type) => {
    if (!id) return;
    await fetch(`http://127.0.0.1:3000/api/actions/approve?id=${id}&type=${type}`, { method: 'POST' });
    reloadData();
  };

  const handleTargetChange = async (e) => {
    const idx = e.target.value;
    setSelectedIdx(idx);
    if (idx === '') {
      setActiveFrameUrl('');
      await fetch('http://127.0.0.1:3000/api/cdp/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: '', wsUrl: '' })
      });
      return;
    }
    const target = targets[idx];
    if (target) {
      let rawUrl = target.devtoolsFrontendUrl;
      if (rawUrl.startsWith('/devtools/')) rawUrl = `http://127.0.0.1:9222${rawUrl}`;
      setActiveFrameUrl(rawUrl);

      // Синхронизируем выбор цели с бэкендом
      await fetch('http://127.0.0.1:3000/api/cdp/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: target.url,
          wsUrl: target.webSocketDebuggerUrl
        })
      });
    }
  };

  const burpEvents = events.filter(e => e.source === 'burp');
  const observations = events.filter(e => e.type !== 'heap-graph' && e.source !== 'burp');
  const heapGraphs = events.filter(e => e.type === 'heap-graph');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', backgroundColor: '#06060e', color: '#cbd5e1', fontFamily: 'monospace', padding: '6px', boxSizing: 'border-box' }}>
      
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#0d0e1a', padding: '8px 16px', borderRadius: '4px', border: '1px solid #2d3748', marginBottom: '6px' }}>
        <div>
          <div style={{ fontSize: '12px', fontWeight: 'bold', color: '#38bdf8' }}>DIP WORKBENCH (ENTERPRISE PROFILER MOD)</div>
          <div style={{ fontSize: '9px', color: '#64748b' }}>Allowlist Enforced: Target Domain [Dynamic]</div>
        </div>
        <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
          <button onClick={triggerLiveSnapshot} disabled={isCapturingLive} style={{ backgroundColor: isCapturingLive ? '#1e1b4b' : '#c084fc', color: '#fff', border: 'none', padding: '6px 12px', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', fontWeight: 'bold' }}>
            {isCapturingLive ? '⏳ СЪЕМ СЛЕСКА...' : '📸 SNAPSHOT (LIVE)'}
          </button>
          <select value={selectedIdx} onChange={handleTargetChange} style={{ backgroundColor: '#000', color: '#fff', border: '1px solid #38bdf844', fontSize: '11px', padding: '4px', borderRadius: '4px', outline: 'none' }}>
            <option value="">-- Выберите контекст V8 --</option>
            {targets.map((t, i) => <option key={i} value={i}>[{t?.type || 'unknown'}] {(t?.title || t?.url || 'Untitled').substring(0,35)}</option>)}
          </select>
        </div>
      </header>

      <div style={{ display: 'flex', flexGrow: 1, gap: '6px', height: 'calc(100vh - 70px)', minHeight: '0' }}>
        
        <div style={{ width: '450px', display: 'flex', flexDirection: 'column', gap: '6px', shrink: 0 }}>
          
          <div style={{ height: '15%', backgroundColor: '#0d0e1a', border: '1px solid #2d3748', borderRadius: '4px', padding: '8px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#38bdf8', marginBottom: '4px', borderBottom: '1px solid #2d3748', paddingBottom: '2px' }}>📂 LOCAL COLD STORAGE (.HEAPSNAPSHOT)</div>
            <div style={{ flexGrow: 1, overflowY: 'auto', fontSize: '11px' }}>
              {localFiles.map((f, i) => (
                <div key={i} style={{ color: '#94a3b8', padding: '2px 0', borderBottom: '1px solid #1a202c', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap', maxWidth: '280px' }}>📄 {f}</span>
                  <button onClick={() => analyzeStaticFile(f)} style={{ backgroundColor: '#0284c7', border: 'none', color: '#fff', fontSize: '9px', padding: '1px 6px', borderRadius: '2px', cursor: 'pointer' }}>ГРАФ C++</button>
                </div>
              ))}
            </div>
          </div>

          <div style={{ height: '22%', backgroundColor: '#0d0e1a', border: '1px solid #2d3748', borderRadius: '4px', padding: '8px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#10b981', marginBottom: '4px', borderBottom: '1px solid #2d3748', paddingBottom: '2px' }}>🌐 CDP LIVE OBSERVATIONS (TRAFFIC)</div>
            <div style={{ flexGrow: 1, backgroundColor: '#000', borderRadius: '4px', padding: '4px', overflowY: 'auto', fontSize: '10px' }}>
              {observations.length === 0 && <div style={{ color: '#475569' }}>// Ожидание трафика цели...</div>}
              {observations.map((e, i) => (
                <div key={i} style={{ marginBottom: '3px', color: '#10b981', borderBottom: '1px solid #1a202c', paddingBottom: '2px', wordBreak: 'break-all' }}>
                  [{e?.type?.toUpperCase()}] <span style={{ color: '#fff' }}>{e?.payload?.method} {e?.payload?.url}</span>
                </div>
              ))}
            </div>
          </div>

          <div style={{ height: '18%', backgroundColor: '#0d0e1a', border: '1px solid #7c2d12', borderRadius: '4px', padding: '8px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#fb923c', marginBottom: '4px', borderBottom: '1px solid #2d3748', paddingBottom: '2px' }}>🧪 BURP SUITE OBSERVATIONS</div>
            <div style={{ flexGrow: 1, backgroundColor: '#000', borderRadius: '4px', padding: '4px', overflowY: 'auto', fontSize: '10px' }}>
              {burpEvents.length === 0 && <div style={{ color: '#475569' }}>// Ждем webhook /api/burp/events или импорт /api/burp/import...</div>}
              {burpEvents.map((e, i) => (
                <div key={i} style={{ marginBottom: '4px', color: '#fb923c', borderBottom: '1px solid #1a202c', paddingBottom: '3px', wordBreak: 'break-all' }}>
                  [{e?.type?.toUpperCase()}] <span style={{ color: '#fff' }}>{e?.payload?.method} {e?.payload?.status || ''} {e?.payload?.url}</span>
                  {e?.payload?.issue_severity && <div style={{ color: '#f43f5e', fontSize: '9px' }}>severity={e.payload.issue_severity} confidence={e.payload.issue_confidence}</div>}
                  <div style={{ color: '#64748b', fontSize: '8px' }}>corr={e?.payload?.correlation_key}</div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ height: '30%', backgroundColor: '#0d0e1a', border: '1px solid #2d3748', borderRadius: '4px', padding: '8px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#c084fc', marginBottom: '4px', borderBottom: '1px solid #2d3748', paddingBottom: '2px' }}>🔬 GRAPH OBJECT ANALYSIS (RETAINER TREE)</div>
            <div style={{ flexGrow: 1, backgroundColor: '#000', borderRadius: '4px', padding: '4px', overflowY: 'auto', fontSize: '10px' }}>
              {heapGraphs.length === 0 && <div style={{ color: '#475569' }}>// Снимки кучи отсутствуют. Нажмите SNAPSHOT (LIVE) или ПАРСИТЬ C++</div>}
              {heapGraphs.map((e, i) => (
                <div key={i} style={{ marginBottom: '6px', backgroundColor: '#121324', padding: '6px', borderRadius: '4px', border: '1px solid #c084fc44' }}>
                  <div style={{ color: '#38bdf8', fontWeight: 'bold' }}>Источник: {e?.payload?.filename || 'Live Stream'}</div>
                  <div style={{ color: '#64748b', fontSize: '9px' }}>Узлов V8: {e?.payload?.parsed}</div>
                  <div style={{ marginTop: '4px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    {e?.payload?.objects?.map((obj, oIdx) => (
                      <details key={oIdx} style={{ backgroundColor: '#000', padding: '3px', borderRadius: '2px' }}>
                        <summary style={{ color: '#4ade80', cursor: 'pointer' }}>
                          🔑 [{obj.size} B] {obj.name.substring(0, 35)}
                        </summary>
                        <div style={{ paddingLeft: '8px', marginTop: '2px', borderLeft: '1px dashed #4a5568', color: '#e2e8f0' }}>
                          <div style={{ color: '#eab308', fontSize: '8px', fontWeight: 'bold' }}>RETAINERS:</div>
                          {obj.retainer_path?.map((step, sIdx) => (
                            <div key={sIdx} style={{ fontSize: '9px', padding: '1px 0' }}>
                              ⚡ {step.parent_object} <span style={{ color: '#f43f5e' }}>.{step.via_property}</span>
                            </div>
                          ))}
                        </div>
                      </details>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ height: '15%', backgroundColor: '#0d0e1a', border: '1px solid #2d3748', borderRadius: '4px', padding: '8px', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#f59e0b', marginBottom: '4px', borderBottom: '1px solid #2d3748' }}>⏳ ACTIONS QUEUE</div>
            <div style={{ flexGrow: 1, overflowY: 'auto', gap: '2px', display: 'flex', flexDirection: 'column' }}>
              {queue.length === 0 && <div style={{ color: '#475569', fontSize: '9px' }}>// Очередь пуста.</div>}
              {queue.map((act, i) => (
                <div key={i} style={{ backgroundColor: '#000', padding: '4px', borderRadius: '2px', border: '1px solid #f59e0b33', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '9px', color: '#f59e0b' }}>{act?.cdp_method}</span>
                  <div style={{ display: 'flex', gap: '2px' }}>
                    <button onClick={() => handleApprove(act?.id, 'approve')} style={{ backgroundColor: '#16a34a', border: 'none', color: '#fff', fontSize: '8px', padding: '1px 4px', borderRadius: '2px', cursor: 'pointer' }}>OK</button>
                    <button onClick={() => handleApprove(act?.id, 'reject')} style={{ backgroundColor: '#dc2626', border: 'none', color: '#fff', fontSize: '8px', padding: '1px 4px', borderRadius: '2px', cursor: 'pointer' }}>X</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div style={{ flexGrow: 1, display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ flexGrow: 1, backgroundColor: '#14151f', border: '1px solid #2d3748', borderRadius: '4px', overflow: 'hidden' }}>
            {activeFrameUrl && <iframe src={activeFrameUrl} style={{ width: '100%', height: '100%', border: 'none' }} />}
          </div>
          <div style={{ height: '100px', backgroundColor: '#0d0e1a', border: '1px solid #2d3748', borderRadius: '4px', padding: '8px', shrink: 0 }}>
            <div style={{ fontSize: '10px', fontWeight: 'bold', color: '#ef4444', marginBottom: '4px', borderBottom: '1px solid #2d3748' }}>📜 ACTIONS AUDIT LOG</div>
            <div style={{ flexGrow: 1, overflowY: 'auto' }}>
              {log.map((l, i) => <div key={i} style={{ color: '#ef4444', fontSize: '9px' }}>✓ [EXECUTED] {l?.ts} | {l?.cdp_method}</div>)}
            </div>
          </div>
        </div>

      </div>
    </div>
  );
}
