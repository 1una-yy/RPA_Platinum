(() => {
  if (window.__RPA_RECORDER_ACTIVE__) {
    alert('RPA Recorder 已經啟動囉！');
    return;
  }
  window.__RPA_RECORDER_ACTIVE__ = true;

  // ---- utils ----
  const LS_KEY = '__rpa_recorder';
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function loadSteps() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch { return []; }
  }
  function saveSteps(steps) {
    localStorage.setItem(LS_KEY, JSON.stringify(steps));
  }

  // 產生穩定的 CSS 選擇器
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    // id 直接用
    if (el.id) return `#${CSS.escape(el.id)}`;
    // 有 data-testid 或 name 可優先
    for (const attr of ['data-testid','name','aria-label','data-qa','data-test']) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v) {
        const sel = `${el.tagName.toLowerCase()}[${attr}="${CSS.escape(v)}"]`;
        try { if (document.querySelector(sel) === el) return sel; } catch {}
      }
    }
    // class 限縮
    const classPart = (el.classList && el.classList.length)
      ? '.' + [...el.classList].map(c => CSS.escape(c)).join('.') : '';
    let sel = el.tagName.toLowerCase() + classPart;
    try { if (document.querySelectorAll(sel).length === 1) return sel; } catch {}
    // 退回 nth-child 逐層往上
    let path = '';
    let node = el;
    while (node && node.nodeType === 1 && node !== document) {
      let part = node.tagName.toLowerCase();
      const id = node.id ? `#${CSS.escape(node.id)}` : '';
      if (id) { part += id; path = part + (path ? '>' + path : ''); break; }
      const siblingTagSiblings = Array.from(node.parentNode ? node.parentNode.children : [])
        .filter(n => n.tagName === node.tagName);
      if (siblingTagSiblings.length > 1) {
        const idx = siblingTagSiblings.indexOf(node) + 1;
        part += `:nth-of-type(${idx})`;
      }
      path = part + (path ? '>' + path : '');
      node = node.parentNode;
    }
    return path;
  }

  // ---- steps store ----
  const steps = loadSteps();
  // 如果是第一次或 domain 改變，補一個 goto
  if (!steps.length || (steps[steps.length-1]?.type !== 'goto' && steps[0]?.url !== location.href)) {
    steps.push({ type: 'goto', url: location.href });
    saveSteps(steps);
  }

  // ---- overlay panel ----
  const panel = document.createElement('div');
  panel.style.cssText = `
    position:fixed; z-index:2147483647; left:16px; top:16px;
    background:#111; color:#fff; border-radius:12px; padding:10px 12px;
    font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    box-shadow:0 10px 30px rgba(0,0,0,.35); width: 280px;
  `;
  panel.innerHTML = `
  <div id="rpa-drag" style="display:flex;justify-content:space-between;align-items:center;cursor:move;">      <strong>RPA Recorder</strong>
      <button id="rpa-close" style="background:transparent;color:#fff;border:0;font-size:16px;cursor:pointer">✕</button>
    </div>
    <div style="margin-top:6px;opacity:.8">狀態：<span id="rpa-status">待機</span></div>
    <div id="rpa-hint" style="margin-top:6px;color:#8ef">提示：點擊/輸入會被記錄</div>
    <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
      <button id="rpa-start"  style="flex:1;padding:6px 10px;border:0;border-radius:8px;cursor:pointer;background:#16a34a;color:#fff">開始</button>
      <button id="rpa-stop"   style="flex:1;padding:6px 10px;border:0;border-radius:8px;cursor:pointer;background:#ef4444;color:#fff" disabled>停止</button>
      <button id="rpa-export" style="flex:1;padding:6px 10px;border:0;border-radius:8px;cursor:pointer;background:#2563eb;color:#fff">匯出</button>
      <button id="rpa-clear"  style="flex:1;padding:6px 10px;border:0;border-radius:8px;cursor:pointer;background:#6b7280;color:#fff">清空</button>
    </div>
    <div style="margin-top:8px;max-height:120px;overflow:auto;background:#0a0a0a;border-radius:8px;padding:6px">
      <pre id="rpa-preview" style="white-space:pre-wrap;margin:0;color:#9ef"></pre>
    </div>
  `;
  document.documentElement.appendChild(panel);
  
    const POS_KEY = '__rpa_rec_pos';
    function clamp(v, min, max){ return Math.max(min, Math.min(max, v)); }

    function restorePosition() {
    try {
        const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
        if (p && typeof p.left==='number' && typeof p.top==='number') {
        panel.style.left = p.left + 'px';
        panel.style.top  = p.top  + 'px';
        return;
        }
    } catch {}
    // 預設放在右下角
    requestAnimationFrame(() => {
        const left = window.innerWidth  - panel.offsetWidth  - 16;
        const top  = window.innerHeight - panel.offsetHeight - 16;
        panel.style.left = left + 'px';
        panel.style.top  = top  + 'px';
    });
    }

    function makeDraggable(el, handle) {
    let dragging = false, sx=0, sy=0, sl=0, st=0;

    function start(e){
        dragging = true;
        const pt = ('touches' in e) ? e.touches[0] : e;
        sx = pt.clientX; sy = pt.clientY;
        sl = parseFloat(getComputedStyle(el).left) || 0;
        st = parseFloat(getComputedStyle(el).top)  || 0;
        document.addEventListener('mousemove', move, true);
        document.addEventListener('touchmove', move, {passive:false, capture:true});
        document.addEventListener('mouseup', end, true);
        document.addEventListener('touchend', end, true);
        e.preventDefault();
    }
    function move(e){
        if (!dragging) return;
        const pt = ('touches' in e) ? e.touches[0] : e;
        let nl = sl + (pt.clientX - sx);
        let nt = st + (pt.clientY - sy);
        nl = clamp(nl, 0, window.innerWidth  - el.offsetWidth  - 4);
        nt = clamp(nt, 0, window.innerHeight - el.offsetHeight - 4);
        el.style.left = nl + 'px';
        el.style.top  = nt + 'px';
        e.preventDefault();
    }
    function end(){
        if (!dragging) return;
        dragging = false;
        document.removeEventListener('mousemove', move, true);
        document.removeEventListener('touchmove', move, true);
        document.removeEventListener('mouseup', end, true);
        document.removeEventListener('touchend', end, true);
        try {
        localStorage.setItem(POS_KEY, JSON.stringify({
            left: parseFloat(el.style.left)||0,
            top:  parseFloat(el.style.top)||0
        }));
        } catch {}
    }
    handle.addEventListener('mousedown', start);
    handle.addEventListener('touchstart', start, {passive:false});
    }

    restorePosition();
    makeDraggable(panel, panel.querySelector('#rpa-drag'));

  const statusEl = panel.querySelector('#rpa-status');
  const previewEl = panel.querySelector('#rpa-preview');

  function refreshPreview() {
    const s = loadSteps();
    previewEl.textContent = JSON.stringify(s, null, 2);
  }
  refreshPreview();

  let recording = false;
  let lastActionTime = Date.now();

  function pushWaitIfNeeded() {
    const now = Date.now();
    const delta = now - lastActionTime;
    if (delta >= 700) { // >0.7s 算一次顯著等待
      steps.push({ type: 'wait', ms: delta });
    }
    lastActionTime = now;
  }

  // ---- handlers ----
  function onClick(e) {
    if (!recording) return;
    if (panel.contains(e.target)) return; // 點到面板不記
    pushWaitIfNeeded();
    const sel = cssPath(e.target);
    steps.push({ type: 'click', selector: sel });
    saveSteps(steps);
    refreshPreview();
    highlight(e.target);
  }

  let typingBuffer = null;
  function onInput(e) {
    if (!recording) return;
    const t = e.target;
    if (!(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable)) return;
    const sel = cssPath(t);
    // 合併同一元素的連續輸入
    if (!typingBuffer || typingBuffer.selector !== sel) {
      pushWaitIfNeeded();
      typingBuffer = { type: 'type', selector: sel, value: '' };
      steps.push(typingBuffer);
    }
    typingBuffer.value = (t.value ?? t.textContent ?? '');
    saveSteps(steps);
    refreshPreview();
  }

  function onChange(e) {
    if (!recording) return;
    const t = e.target;
    if (!(t instanceof HTMLSelectElement)) return;
    pushWaitIfNeeded();
    const sel = cssPath(t);
    steps.push({ type: 'select', selector: sel, value: t.value });
    saveSteps(steps);
    refreshPreview();
  }

  // 高亮被記錄的元素
  function highlight(el) {
    const box = el.getBoundingClientRect();
    const hl = document.createElement('div');
    hl.style.cssText = `
      position:fixed; left:${box.left + window.scrollX}px; top:${box.top + window.scrollY}px;
      width:${box.width}px; height:${box.height}px; border:2px solid #22d3ee; border-radius:6px;
      pointer-events:none; z-index:2147483646; box-shadow:0 0 0 2px rgba(34,211,238,.2) inset;
      transition: opacity .4s ease; opacity:1;
    `;
    document.body.appendChild(hl);
    setTimeout(()=>{ hl.style.opacity='0'; setTimeout(()=>hl.remove(), 400); }, 400);
  }

  // ---- wire buttons ----
  panel.querySelector('#rpa-start').addEventListener('click', () => {
    recording = true;
    statusEl.textContent = '錄製中';
    panel.querySelector('#rpa-start').disabled = true;
    panel.querySelector('#rpa-stop').disabled = false;
  });
  panel.querySelector('#rpa-stop').addEventListener('click', () => {
    recording = false;
    statusEl.textContent = '已停止';
    panel.querySelector('#rpa-start').disabled = false;
    panel.querySelector('#rpa-stop').disabled = true;
    typingBuffer = null;
  });
  panel.querySelector('#rpa-clear').addEventListener('click', () => {
    localStorage.removeItem(LS_KEY);
    steps.length = 0;
    steps.push({ type: 'goto', url: location.href });
    saveSteps(steps);
    refreshPreview();
  });
  panel.querySelector('#rpa-export').addEventListener('click', async () => {
    // 將簡化步驟序列轉成你後端可用的 JSON DSL（已經是）
    const payload = JSON.stringify(loadSteps(), null, 2);

    // 顯示到可複製的視窗
    const w = window.open('', '_blank', 'width=640,height=720');
    w.document.write(`
      <pre style="white-space:pre-wrap;font:12px/1.4 ui-monospace, Menlo, Consolas, monospace;">${payload
        .replace(/[&<>]/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[s]))}</pre>
      <button onclick="navigator.clipboard.writeText(${JSON.stringify(payload)});this.textContent='已複製';"
              style="position:fixed;right:16px;top:16px;padding:8px 12px;border:0;border-radius:8px;background:#111;color:#fff;cursor:pointer;">複製</button>
      <button id="send" style="position:fixed;right:100px;top:16px;padding:8px 12px;border:0;border-radius:8px;background:#2563eb;color:#fff;cursor:pointer;">送到 RPA 後端</button>
      <script>
        document.getElementById('send').onclick = async () => {
          const name = prompt('請輸入要在 RPA 儲存的 Script 名稱：','recorded-' + Date.now());
          if (!name) return;
          const res = await fetch('http://localhost:3230/api/scripts', {
            method: 'POST',
            headers: {'Content-Type':'application/json'},
            body: JSON.stringify({ name, type: 'json', content: ${JSON.stringify(payload)} })
          }).then(r=>r.text());
          alert('後端回應：' + res);
        };
      <\/script>
    `);
    w.document.close();
  });
  panel.querySelector('#rpa-close').addEventListener('click', () => {
    panel.remove();
    window.__RPA_RECORDER_ACTIVE__ = false;
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('input', onInput, true);
    document.removeEventListener('change', onChange, true);
  });

  // ---- bind global listeners (capture phase) ----
  document.addEventListener('click', onClick, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('change', onChange, true);

  // 對 SPA 的路由變更做個心跳偵測（URL 改變就補一個 goto）
  (function watchUrl() {
    let href = location.href;
    setInterval(() => {
      if (href !== location.href) {
        href = location.href;
        steps.push({ type: 'goto', url: href });
        saveSteps(steps);
        refreshPreview();
      }
    }, 500);
  })();

  // 初始高亮提示
  (async () => { await sleep(300); panel.style.outline='2px solid #22d3ee'; await sleep(400);
                 panel.style.outline='none'; })();
})();