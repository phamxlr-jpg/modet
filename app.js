/* ==========================================================================
   TRIẾT HỌC MÁC - LÊNIN • 370 CÂU (CLIENT ĐỒNG BỘ THỜI GIAN THỰC + PHÂN QUYỀN)
   ========================================================================== */
(() => {
  const BASE_QUESTIONS = window.BASE_QUESTIONS || [];
  const LOCAL_STORAGE_KEY = 'triet_hoc_370_personal_v4';
  const OPT_LABELS = ['A', 'B', 'C', 'D'];
  const PAGE_SIZE = 40;
  const BASE_MAP = new Map(BASE_QUESTIONS.map((item, idx) => [item.id, { item, idx }]));

  const state = {
    tab: 'bank',
    theme: 'brown',
    ctrlOpen: false,
    bankFilter: 'all',
    bankSearch: '',
    bankShowAnswers: true,
    bankMode: 'list',
    bankPage: 1,
    bankSlideIdx: 0,
    slideDir: 'next',

    // Dữ liệu ĐỒNG BỘ TỪ MÁY CHỦ (mọi thiết bị nhìn thấy giống nhau)
    edits: {},
    version: 0,
    onlineCount: 1,
    connected: false,
    user: null,
    pendingRequestsCount: 0,

    // Dữ liệu CÁ NHÂN lưu cục bộ riêng trên từng thiết bị
    seenIds: [],
    examCount: 0,
    activeExam: null,
    lastResult: null,
    examScope: 'valid'
  };

  let timerInterval = null;
  let editingId = null;
  let confirmCallback = null;
  let toastTimer = null;
  let eventSource = null;
  let resetPassTarget = null;
  let adminUsersCache = [];
  let adminRequestsCache = [];
  let swRegistration = null;
  let handledOpenRequestsParam = false;

  /* ==========================================================================
     TIỆN ÍCH CHUNG & API
     ========================================================================== */
  function canEdit() {
    return Boolean(state.user && (state.user.role === 'admin' || state.user.role === 'editor'));
  }

  function isAdmin() {
    return Boolean(state.user && state.user.role === 'admin');
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(ts) {
    if (!ts) return '—';
    try {
      return new Date(ts).toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit'
      });
    } catch {
      return '';
    }
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function showFormError(id, msg) {
    const el = document.getElementById(id);
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.classList.add('show');
    } else {
      el.textContent = '';
      el.classList.remove('show');
    }
  }

  async function apiFetch(url, options = {}) {
    const opts = {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    };
    const res = await fetch(url, opts);
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      if (res.status === 401 && state.user) {
        state.user = null;
        updateAuthUI();
        renderCurrentTab();
      }
      const err = new Error(data.error || `Lỗi máy chủ (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function applyTheme(theme) {
    const valid = ['brown', 'white', 'black'].includes(theme) ? theme : 'brown';
    state.theme = valid;
    document.body.setAttribute('data-theme', valid);
    document.querySelectorAll('#themeSeg .theme-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themePick === valid);
    });
  }

  function loadPersonalState() {
    try {
      const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved.theme) state.theme = saved.theme;
      if (Array.isArray(saved.seenIds)) state.seenIds = saved.seenIds;
      if (typeof saved.examCount === 'number') state.examCount = saved.examCount;
      if (saved.activeExam) state.activeExam = saved.activeExam;
      if (saved.lastResult) state.lastResult = saved.lastResult;
      if (saved.examScope) state.examScope = saved.examScope;
    } catch (e) {
      console.error('Lỗi đọc trạng thái cá nhân:', e);
    }
  }

  function savePersonalState() {
    const payload = {
      theme: state.theme,
      seenIds: state.seenIds,
      examCount: state.examCount,
      activeExam: state.activeExam,
      lastResult: state.lastResult,
      examScope: state.examScope,
      updatedAt: Date.now()
    };
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {
      console.error('Lỗi lưu cục bộ:', e);
    }
  }

  /* ==========================================================================
     ĐỒNG BỘ MÁY CHỦ & SSE THỜI GIAN THỰC
     ========================================================================== */
  function updateConnectionUI() {
    const dot = document.getElementById('liveDot');
    const txt = document.getElementById('liveStatusText');
    const online = document.getElementById('onlineBadge');
    const ver = document.getElementById('syncVersionLabel');

    dot.classList.toggle('online', state.connected);
    txt.textContent = state.connected ? 'Đồng bộ trực tuyến' : 'Đang kết nối lại...';
    online.textContent = `${state.onlineCount} trực tuyến`;
    ver.textContent = `Bản đồng bộ #${state.version}`;
  }

  function updateAuthUI() {
    const roleBadge = document.getElementById('roleBadge');
    const btnOpenLogin = document.getElementById('btnOpenLogin');
    const btnOpenAdmin = document.getElementById('btnOpenAdmin');
    const btnQuickLogout = document.getElementById('btnQuickLogout');
    const btnDrawerLogin = document.getElementById('btnDrawerLogin');
    const btnDrawerAdmin = document.getElementById('btnDrawerAdmin');
    const btnDrawerChangePass = document.getElementById('btnDrawerChangePass');
    const btnDrawerLogout = document.getElementById('btnDrawerLogout');
    const warnBanner = document.getElementById('defaultPassWarn');
    const errHint = document.getElementById('errPermHint');

    if (!state.user) {
      roleBadge.textContent = 'Người xem';
      roleBadge.classList.remove('solid');
      btnOpenLogin.classList.remove('hidden');
      btnOpenAdmin.classList.add('hidden');
      btnQuickLogout.classList.add('hidden');
      btnDrawerLogin.classList.remove('hidden');
      btnDrawerAdmin.classList.add('hidden');
      btnDrawerChangePass.classList.add('hidden');
      btnDrawerLogout.classList.add('hidden');
      warnBanner.classList.remove('show');
      if (errHint) errHint.textContent = 'Chế độ chỉ xem';
    } else {
      const roleLabel = state.user.role === 'admin' ? 'Admin' : 'Biên tập';
      roleBadge.textContent = `${roleLabel}: ${state.user.displayName}`;
      roleBadge.classList.add('solid');
      btnOpenLogin.classList.add('hidden');
      btnOpenAdmin.classList.toggle('hidden', !isAdmin());
      btnQuickLogout.classList.remove('hidden');
      btnDrawerLogin.classList.add('hidden');
      btnDrawerAdmin.classList.toggle('hidden', !isAdmin());
      btnDrawerChangePass.classList.remove('hidden');
      btnDrawerLogout.classList.remove('hidden');
      warnBanner.classList.toggle('show', Boolean(state.user.mustChangePassword));
      if (errHint) errHint.textContent = 'Bấm chọn đáp án đúng để đồng bộ ngay';

      const pending = state.pendingRequestsCount || 0;
      btnOpenAdmin.textContent = pending > 0 ? `Quản trị (${pending})` : 'Quản trị';
      btnDrawerAdmin.textContent = pending > 0 ? `Quản lý tài khoản & Yêu cầu (${pending})` : 'Quản lý tài khoản & Yêu cầu';
      const reqTabBtn = document.getElementById('adminTabBtnRequests');
      if (reqTabBtn) reqTabBtn.textContent = `Yêu cầu (${pending})`;
    }

    document.querySelectorAll('.editor-only').forEach((el) => {
      el.classList.toggle('hidden', !canEdit());
    });
    document.querySelectorAll('.admin-only').forEach((el) => {
      el.classList.toggle('hidden', !isAdmin());
    });
  }

  async function syncFromServer(showNotify = false) {
    try {
      const data = await apiFetch('/api/state', { method: 'GET' });
      state.edits = data.edits || {};
      state.version = data.version || 1;
      state.onlineCount = data.onlineCount || 1;
      state.user = data.user || null;
      state.pendingRequestsCount = typeof data.pendingRequestsCount === 'number' ? data.pendingRequestsCount : 0;
      updateConnectionUI();
      updateAuthUI();
      renderCurrentTab();

      if (!handledOpenRequestsParam && isAdmin()) {
        const params = new URLSearchParams(window.location.search);
        if (params.get('open') === 'requests') {
          handledOpenRequestsParam = true;
          try {
            window.history.replaceState({}, '', window.location.pathname);
          } catch {}
          openAdminModal('requests');
        }
      }

      if (showNotify) showToast('✓ Đã tải đáp án mới nhất từ máy chủ.');
    } catch (e) {
      console.error('Lỗi đồng bộ máy chủ:', e);
      if (showNotify) showToast('Không thể kết nối máy chủ.');
    }
  }

  function connectSSE() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    eventSource = new EventSource('/api/events');

    eventSource.addEventListener('connected', (e) => {
      state.connected = true;
      try {
        const info = JSON.parse(e.data);
        if (typeof info.onlineCount === 'number') state.onlineCount = info.onlineCount;
        if (typeof info.version === 'number' && info.version !== state.version) {
          syncFromServer(false);
        }
      } catch {}
      updateConnectionUI();
    });

    eventSource.addEventListener('online', (e) => {
      try {
        const info = JSON.parse(e.data);
        if (typeof info.onlineCount === 'number') {
          state.onlineCount = info.onlineCount;
          updateConnectionUI();
        }
      } catch {}
    });

    eventSource.addEventListener('edit_update', (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (payload.edit) {
          state.edits[payload.id] = payload.edit;
        } else {
          delete state.edits[payload.id];
        }
        if (typeof payload.version === 'number') state.version = payload.version;
        updateConnectionUI();
        renderCurrentTab();

        const isSelf = state.user && payload.actorUsername === state.user.username;
        if (!isSelf) {
          const actor = payload.actorName || 'Admin';
          showToast(`🔄 Câu ${payload.id} vừa được cập nhật (${actor})`);
        }
      } catch (err) {
        console.error('Lỗi xử lý edit_update:', err);
      }
    });

    eventSource.addEventListener('edits_full', (e) => {
      try {
        const payload = JSON.parse(e.data);
        state.edits = payload.edits || {};
        if (typeof payload.version === 'number') state.version = payload.version;
        updateConnectionUI();
        renderCurrentTab();
        const actor = payload.actorName || 'Admin';
        if (payload.reset) {
          showToast(`🔄 ${actor} đã khôi phục 370 câu về mặc định.`);
        } else {
          showToast(`🔄 ${actor} đã đồng bộ hàng loạt đáp án mới.`);
        }
      } catch (err) {
        console.error('Lỗi xử lý edits_full:', err);
      }
    });

    eventSource.addEventListener('access_request_update', (e) => {
      try {
        const payload = JSON.parse(e.data);
        if (!isAdmin()) return;
        const prevCount = state.pendingRequestsCount || 0;
        const nextCount = typeof payload.pendingCount === 'number' ? payload.pendingCount : prevCount;
        state.pendingRequestsCount = nextCount;
        updateAuthUI();
        if (nextCount > prevCount) {
          showToast('🔔 Có yêu cầu xin cấp quyền mới!');
        }
        if (document.getElementById('adminModal').classList.contains('open')) {
          loadAdminRequests();
        }
      } catch (err) {
        console.error('Lỗi xử lý access_request_update:', err);
      }
    });

    eventSource.onerror = () => {
      state.connected = false;
      updateConnectionUI();
    };
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncFromServer(false);
    }
  });

  window.addEventListener('online', () => {
    syncFromServer(false);
    connectSSE();
  });

  /* ==========================================================================
     QUẢN LÝ CÂU HỎI & GIAO DIỆN CHÍNH
     ========================================================================== */
  function getQuestionById(id) {
    const entry = BASE_MAP.get(id);
    if (!entry) return null;
    const base = entry.item;
    const ed = state.edits[id];
    if (!ed) return { ...base, edited: false, updatedBy: null, updatedAt: null };
    return {
      ...base,
      q: ed.q !== undefined ? ed.q : base.q,
      opts: Array.isArray(ed.opts) && ed.opts.length === 4 ? ed.opts : base.opts,
      ans: typeof ed.ans === 'number' ? ed.ans : base.ans,
      err: typeof ed.err === 'boolean' ? ed.err : base.err,
      edited: true,
      updatedBy: ed.updatedBy || null,
      updatedAt: ed.updatedAt || null
    };
  }

  function getAllQuestions() {
    return BASE_QUESTIONS.map((b) => getQuestionById(b.id));
  }

  function updateCounters() {
    const all = getAllQuestions();
    const errCount = all.filter((x) => x.err).length;
    const editedCount = Object.keys(state.edits).length;
    document.getElementById('tabBtnErrors').textContent = `Lỗi (${errCount})`;
    document.getElementById('chipEdited').textContent = `Đã sửa (${editedCount})`;
    document.getElementById('errSummaryText').textContent = `CÂU LỖI: ${errCount} CÂU`;
    document.getElementById('historyInfoLine').textContent = `Đã thi: ${state.examCount} đề • Đã gặp: ${state.seenIds.length}/370`;
  }

  function switchTab(tabName) {
    if (state.tab === 'exam' && tabName !== 'exam') stopExamTimer();
    state.tab = tabName;
    document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    const target = document.getElementById(`panel-${tabName}`);
    if (target) {
      void target.offsetWidth;
      target.classList.add('active');
    }
    renderCurrentTab();
  }

  function renderCurrentTab() {
    updateCounters();
    if (state.tab === 'bank') renderBank();
    else if (state.tab === 'errors') renderErrors();
    else if (state.tab === 'exam') renderExam();
  }

  /* ==========================================================================
     TAB 1: HỌC 370 CÂU (PHÂN TRANG 40 CÂU + SLIDE 3D)
     ========================================================================== */
  function getFilteredBank() {
    const all = getAllQuestions();
    const kw = state.bankSearch.trim().toLowerCase();
    return all.filter((item) => {
      if (state.bankFilter === 'edited' && !item.edited) return false;
      if (['1', '2', '3'].includes(state.bankFilter) && item.c !== Number(state.bankFilter)) return false;
      if (!kw) return true;
      return (
        item.id.includes(kw) ||
        item.q.toLowerCase().includes(kw) ||
        item.opts.some((o) => o.toLowerCase().includes(kw))
      );
    });
  }

  function buildBankCardHtml(item, extraClass = '') {
    const optsHtml = item.opts.map((opt, idx) => {
      const isCorrect = state.bankShowAnswers && item.ans === idx;
      return `
        <div class="opt-item ${isCorrect ? 'is-marked' : ''}">
          <div class="opt-main">
            <span class="opt-key">${OPT_LABELS[idx]}.</span>
            <span class="opt-text">${escHtml(opt)}</span>
          </div>
          <span class="opt-check">${isCorrect ? '✓' : ''}</span>
        </div>
      `;
    }).join('');

    const editedBadge = item.edited
      ? `<span class="badge" title="${item.updatedAt ? escHtml(formatTime(item.updatedAt)) : ''}">ĐÃ SỬA${item.updatedBy ? ' • ' + escHtml(item.updatedBy) : ''}</span>`
      : '';

    const editBtnHtml = canEdit()
      ? `<button type="button" class="sm" data-edit-id="${item.id}">Sửa</button>`
      : '';

    return `
      <article class="q-card ${extraClass}">
        <div class="q-head">
          <div class="q-meta">
            <span class="badge solid">C${item.c} • Câu ${item.n}</span>
            ${item.err ? '<span class="badge">LỖI</span>' : ''}
            ${editedBadge}
          </div>
          ${editBtnHtml}
        </div>
        <div class="q-title">${escHtml(item.q)}</div>
        <div class="options-grid">${optsHtml}</div>
      </article>
    `;
  }

  function renderBank() {
    const list = getFilteredBank();
    const container = document.getElementById('bankContainer');
    document.getElementById('bankCountLabel').textContent = `${list.length} câu`;

    if (list.length === 0) {
      container.innerHTML = '<div class="q-card"><div class="q-title">Không tìm thấy câu hỏi phù hợp.</div></div>';
      return;
    }

    if (state.bankMode === 'slide') {
      if (state.bankSlideIdx >= list.length) state.bankSlideIdx = list.length - 1;
      if (state.bankSlideIdx < 0) state.bankSlideIdx = 0;
      const item = list[state.bankSlideIdx];
      const anim = state.slideDir === 'prev' ? 'slide-prev' : 'slide-next';
      container.innerHTML = `
        ${buildBankCardHtml(item, anim)}
        <div class="slide-controls">
          <button type="button" id="btnSlidePrev" ${state.bankSlideIdx === 0 ? 'disabled' : ''}>← Trước</button>
          <span>${state.bankSlideIdx + 1} / ${list.length}</span>
          <button type="button" id="btnSlideNext" class="solid" ${state.bankSlideIdx >= list.length - 1 ? 'disabled' : ''}>Sau →</button>
        </div>
      `;
      document.getElementById('btnSlidePrev').onclick = () => {
        state.slideDir = 'prev';
        state.bankSlideIdx--;
        renderBank();
      };
      document.getElementById('btnSlideNext').onclick = () => {
        state.slideDir = 'next';
        state.bankSlideIdx++;
        renderBank();
      };
      return;
    }

    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (state.bankPage > totalPages) state.bankPage = totalPages;
    if (state.bankPage < 1) state.bankPage = 1;
    const start = (state.bankPage - 1) * PAGE_SIZE;
    const slice = list.slice(start, start + PAGE_SIZE);

    container.innerHTML = `
      <div class="q-list">${slice.map((item) => buildBankCardHtml(item)).join('')}</div>
      <div class="pager">
        <button type="button" id="btnPagePrev" ${state.bankPage <= 1 ? 'disabled' : ''}>← Trang trước</button>
        <span>Trang ${state.bankPage} / ${totalPages}</span>
        <button type="button" id="btnPageNext" class="solid" ${state.bankPage >= totalPages ? 'disabled' : ''}>Trang sau →</button>
      </div>
    `;
    document.getElementById('btnPagePrev').onclick = () => {
      state.bankPage--;
      renderBank();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
    document.getElementById('btnPageNext').onclick = () => {
      state.bankPage++;
      renderBank();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };
  }

  /* ==========================================================================
     TAB 2: CÂU LỖI
     ========================================================================== */
  function renderErrors() {
    const errList = getAllQuestions().filter((x) => x.err);
    const container = document.getElementById('errorsContainer');
    const editable = canEdit();

    if (errList.length === 0) {
      container.innerHTML = '<div class="q-card"><div class="q-title">Không có câu lỗi nào. Toàn bộ 370 câu đã chuẩn.</div></div>';
      return;
    }

    container.innerHTML = errList.map((item) => {
      const optsHtml = item.opts.map((opt, idx) => {
        const inner = `
          <div class="opt-main">
            <span class="opt-key">${OPT_LABELS[idx]}.</span>
            <span class="opt-text">${escHtml(opt)}</span>
          </div>
          <span class="opt-check">${item.ans === idx ? '✓' : ''}</span>
        `;
        if (editable) {
          return `<button type="button" class="opt-item ${item.ans === idx ? 'is-marked' : ''}" data-quick-ans="${item.id}|${idx}">${inner}</button>`;
        }
        return `<div class="opt-item ${item.ans === idx ? 'is-marked' : ''}">${inner}</div>`;
      }).join('');

      const actionsHtml = editable
        ? `<div style="display:flex;gap:6px;">
             <button type="button" class="sm" data-edit-id="${item.id}">Sửa</button>
             <button type="button" class="sm solid" data-mark-ok="${item.id}">Xong</button>
           </div>`
        : '';

      return `
        <article class="q-card">
          <div class="q-head">
            <div class="q-meta">
              <span class="badge solid">C${item.c} • Câu ${item.n}</span>
              <span class="badge">Đáp án: ${OPT_LABELS[item.ans] || '?'}</span>
            </div>
            ${actionsHtml}
          </div>
          <div class="q-title">${escHtml(item.q)}</div>
          <div class="options-grid">${optsHtml}</div>
        </article>
      `;
    }).join('');
  }

  /* ==========================================================================
     TAB 3: THI THỬ (CÁ NHÂN HÓA TRÊN TỪNG MÁY, ĐÁP ÁN CẬP NHẬT LIVE)
     ========================================================================== */
  function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function createShuffledOptionOrder() {
    let order = [0, 1, 2, 3];
    for (let t = 0; t < 12; t++) {
      order = shuffleArray([0, 1, 2, 3]);
      if (order[0] !== 0 || order[1] !== 1 || order[2] !== 2 || order[3] !== 3) return order;
    }
    return [1, 2, 3, 0];
  }

  function getPoolByScope(scope) {
    const all = getAllQuestions();
    if (scope === 'valid') return all.filter((x) => !x.err && x.ans >= 0);
    if (scope === 'all') return all;
    return all.filter((x) => x.c === Number(scope));
  }

  function startNewExam() {
    const pool = getPoolByScope(state.examScope);
    const totalNeeded = Math.min(30, pool.length);
    const poolIds = pool.map((x) => x.id);
    const seenSet = new Set(state.seenIds);

    const seenInPool = poolIds.filter((id) => seenSet.has(id));
    const unseenInPool = poolIds.filter((id) => !seenSet.has(id));

    const repeatTarget = Math.floor(Math.random() * 3) + 3;
    const actualRepeat = Math.min(repeatTarget, seenInPool.length);

    let pickedRepeat = shuffleArray(seenInPool).slice(0, actualRepeat);
    let targetNew = totalNeeded - pickedRepeat.length;
    let pickedNew = [];
    let cycleReset = false;

    if (unseenInPool.length >= targetNew) {
      pickedNew = shuffleArray(unseenInPool).slice(0, targetNew);
    } else {
      pickedNew = shuffleArray(unseenInPool);
      const stillNeed = targetNew - pickedNew.length;
      const remainingSeen = seenInPool.filter((id) => !pickedRepeat.includes(id));
      pickedRepeat = pickedRepeat.concat(shuffleArray(remainingSeen).slice(0, stillNeed));
      cycleReset = true;
    }

    const finalIds = shuffleArray([...pickedRepeat, ...pickedNew]);
    const optionOrders = {};
    finalIds.forEach((id) => {
      optionOrders[id] = createShuffledOptionOrder();
    });

    if (cycleReset) {
      state.seenIds = [...finalIds];
    } else {
      const merged = new Set(state.seenIds);
      finalIds.forEach((id) => merged.add(id));
      state.seenIds = Array.from(merged);
    }

    state.examCount += 1;
    const now = Date.now();
    state.activeExam = {
      examNo: state.examCount,
      scope: state.examScope,
      ids: finalIds,
      optionOrders,
      answers: {},
      startedAt: now,
      endTime: now + 20 * 60 * 1000,
      repeatedCount: pickedRepeat.length,
      newCount: pickedNew.length,
      currentIdx: 0
    };
    state.lastResult = null;
    savePersonalState();
    renderExam();
    startExamTimer();
  }

  function formatClock(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const s = String(totalSec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  function stopExamTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startExamTimer() {
    stopExamTimer();
    if (!state.activeExam) return;
    const tick = () => {
      if (!state.activeExam) {
        stopExamTimer();
        return;
      }
      const remain = state.activeExam.endTime - Date.now();
      const el = document.getElementById('examTimerClock');
      if (el) el.textContent = formatClock(remain);
      if (remain <= 0) submitExam(true);
    };
    tick();
    timerInterval = setInterval(tick, 1000);
  }

  function submitExam(auto = false) {
    if (!state.activeExam) return;
    stopExamTimer();
    const ex = state.activeExam;
    const durationSec = Math.max(1, Math.floor((Date.now() - ex.startedAt) / 1000));
    let correct = 0;
    ex.ids.forEach((id) => {
      const q = getQuestionById(id);
      if (q && ex.answers[id] === q.ans) correct++;
    });

    state.lastResult = {
      examNo: ex.examNo,
      correct,
      total: ex.ids.length,
      durationSec,
      ids: [...ex.ids],
      optionOrders: { ...ex.optionOrders },
      answers: { ...ex.answers },
      repeatedCount: ex.repeatedCount,
      newCount: ex.newCount,
      filter: 'all'
    };
    state.activeExam = null;
    savePersonalState();
    showToast(auto ? 'Hết giờ! Đã tự động nộp bài.' : 'Đã nộp bài thi thử.');
    renderExam();
  }

  function renderExam() {
    const root = document.getElementById('examRoot');

    if (state.activeExam) {
      const ex = state.activeExam;
      const curId = ex.ids[ex.currentIdx];
      const item = getQuestionById(curId);
      const order = (ex.optionOrders && ex.optionOrders[curId]) || [0, 1, 2, 3];
      const pickedOrigIdx = ex.answers[curId];
      const answeredCount = Object.keys(ex.answers).length;
      const anim = state.slideDir === 'prev' ? 'slide-prev' : 'slide-next';

      const optsHtml = order.map((origIdx, dispIdx) => {
        const isPicked = pickedOrigIdx === origIdx;
        return `
          <button type="button" class="opt-item ${isPicked ? 'is-marked' : ''}" data-exam-pick="${origIdx}">
            <div class="opt-main">
              <span class="opt-key">${OPT_LABELS[dispIdx]}.</span>
              <span class="opt-text">${escHtml(item.opts[origIdx])}</span>
            </div>
            <span class="opt-check">${isPicked ? '✓' : ''}</span>
          </button>
        `;
      }).join('');

      const gridHtml = ex.ids.map((id, i) => {
        const isAns = ex.answers[id] !== undefined;
        const isCur = i === ex.currentIdx;
        return `<button type="button" class="grid-cell ${isAns ? 'answered' : ''} ${isCur ? 'current' : ''}" data-exam-jump="${i}">${i + 1}</button>`;
      }).join('');

      root.innerHTML = `
        <div class="exam-header">
          <div>Đề #${ex.examNo} • ${ex.repeatedCount} lặp • ${ex.newCount} mới</div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span>${answeredCount}/${ex.ids.length}</span>
            <span id="examTimerClock" class="timer-pill">${formatClock(ex.endTime - Date.now())}</span>
          </div>
        </div>

        <article class="q-card ${anim}">
          <div class="q-head">
            <div class="q-meta">
              <span class="badge solid">Câu ${ex.currentIdx + 1}/${ex.ids.length}</span>
              <span class="badge">C${item.c}.${item.n}</span>
            </div>
            <button type="button" id="btnExamSubmit" class="solid">Nộp bài</button>
          </div>
          <div class="q-title">${escHtml(item.q)}</div>
          <div class="options-grid">${optsHtml}</div>
        </article>

        <div class="slide-controls">
          <button type="button" id="btnExamPrev" ${ex.currentIdx === 0 ? 'disabled' : ''}>← Trước</button>
          <button type="button" id="btnExamCancel" class="dashed">Hủy bài</button>
          <button type="button" id="btnExamNext" class="solid" ${ex.currentIdx >= ex.ids.length - 1 ? 'disabled' : ''}>Sau →</button>
        </div>

        <div class="exam-grid-30">${gridHtml}</div>
      `;

      startExamTimer();
      document.getElementById('btnExamPrev').onclick = () => {
        state.slideDir = 'prev';
        ex.currentIdx--;
        savePersonalState();
        renderExam();
      };
      document.getElementById('btnExamNext').onclick = () => {
        state.slideDir = 'next';
        ex.currentIdx++;
        savePersonalState();
        renderExam();
      };
      document.getElementById('btnExamSubmit').onclick = () => {
        openConfirm('Nộp bài thi', `Bạn đã làm ${answeredCount}/${ex.ids.length} câu. Xác nhận nộp bài?`, () => submitExam(false));
      };
      document.getElementById('btnExamCancel').onclick = () => {
        openConfirm('Hủy bài thi', 'Hủy bài đang làm dở?', () => {
          stopExamTimer();
          state.activeExam = null;
          savePersonalState();
          renderExam();
        });
      };
      return;
    }

    if (state.lastResult) {
      const res = state.lastResult;
      let liveCorrect = 0;
      res.ids.forEach((id) => {
        const q = getQuestionById(id);
        if (q && res.answers[id] === q.ans) liveCorrect++;
      });
      const score = ((liveCorrect / res.total) * 10).toFixed(2);
      const mins = Math.floor(res.durationSec / 60);
      const secs = res.durationSec % 60;

      const filteredIds = res.ids.filter((id) => {
        const q = getQuestionById(id);
        const uAns = res.answers[id];
        if (res.filter === 'wrong') return uAns !== undefined && q && uAns !== q.ans;
        if (res.filter === 'unanswered') return uAns === undefined;
        return true;
      });

      const reviewHtml = filteredIds.map((id) => {
        const idxInExam = res.ids.indexOf(id) + 1;
        const q = getQuestionById(id);
        const order = (res.optionOrders && res.optionOrders[id]) || [0, 1, 2, 3];
        const uAns = res.answers[id];
        const isRight = uAns === q.ans;
        const status = uAns === undefined ? 'CHƯA LÀM' : (isRight ? 'ĐÚNG' : 'SAI');

        const optsHtml = order.map((origIdx, dispIdx) => {
          const isCorrectOpt = q.ans === origIdx;
          const isUserWrong = uAns === origIdx && !isCorrectOpt;
          const cls = isCorrectOpt ? 'is-marked' : (isUserWrong ? 'is-wrong' : '');
          const sym = isCorrectOpt ? '✓' : (isUserWrong ? '✗' : '');
          return `
            <div class="opt-item ${cls}">
              <div class="opt-main">
                <span class="opt-key">${OPT_LABELS[dispIdx]}.</span>
                <span class="opt-text">${escHtml(q.opts[origIdx])}</span>
              </div>
              <span class="opt-check">${sym}</span>
            </div>
          `;
        }).join('');

        const editBtnHtml = canEdit()
          ? `<button type="button" class="sm" data-edit-id="${q.id}">Sửa</button>`
          : '';

        return `
          <article class="q-card">
            <div class="q-head">
              <div class="q-meta">
                <span class="badge solid">Câu ${idxInExam} • C${q.c}.${q.n}</span>
                <span class="badge">${status}</span>
              </div>
              ${editBtnHtml}
            </div>
            <div class="q-title">${escHtml(q.q)}</div>
            <div class="options-grid">${optsHtml}</div>
          </article>
        `;
      }).join('');

      root.innerHTML = `
        <div class="exam-box">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;">
            <h2 style="font-size:19px;">KẾT QUẢ ĐỀ #${res.examNo}</h2>
            <div style="display:flex;gap:8px;">
              <button type="button" id="btnBackExamSetup">Chọn phạm vi</button>
              <button type="button" id="btnNextExamNow" class="solid">Thi đề mới</button>
            </div>
          </div>
          <div class="exam-stats-row">
            <div class="stat-tile">
              <div class="stat-num">${score}</div>
              <div class="stat-label">Điểm / 10</div>
            </div>
            <div class="stat-tile">
              <div class="stat-num">${liveCorrect}/${res.total}</div>
              <div class="stat-label">Câu đúng</div>
            </div>
            <div class="stat-tile">
              <div class="stat-num">${mins}p ${secs}s</div>
              <div class="stat-label">Thời gian</div>
            </div>
          </div>
          <div class="ctrl-row">
            <button type="button" class="chip ${res.filter === 'all' ? 'active' : ''}" data-res-filter="all">Tất cả (${res.total})</button>
            <button type="button" class="chip ${res.filter === 'wrong' ? 'active' : ''}" data-res-filter="wrong">Câu sai</button>
            <button type="button" class="chip ${res.filter === 'unanswered' ? 'active' : ''}" data-res-filter="unanswered">Chưa làm</button>
          </div>
        </div>
        <div class="q-list">${reviewHtml || '<div class="q-card"><div class="q-title">Không có câu nào trong mục lọc này.</div></div>'}</div>
      `;

      document.getElementById('btnBackExamSetup').onclick = () => {
        state.lastResult = null;
        savePersonalState();
        renderExam();
      };
      document.getElementById('btnNextExamNow').onclick = startNewExam;
      return;
    }

    const poolCount = getPoolByScope(state.examScope).length;
    root.innerHTML = `
      <div class="exam-box">
        <h2 style="font-size:19px;margin-bottom:10px;">THI THỬ TRẮC NGHIỆM</h2>
        <div class="exam-stats-row">
          <div class="stat-tile">
            <div class="stat-num">30</div>
            <div class="stat-label">Câu đảo đáp án</div>
          </div>
          <div class="stat-tile">
            <div class="stat-num">20p</div>
            <div class="stat-label">Thời gian</div>
          </div>
          <div class="stat-tile">
            <div class="stat-num">3–5</div>
            <div class="stat-label">Câu lặp lại</div>
          </div>
        </div>
        <div class="field-group" style="margin-top:12px;">
          <label class="field-label" for="examScopeSelect">Phạm vi (${poolCount} câu)</label>
          <select id="examScopeSelect">
            <option value="valid" ${state.examScope === 'valid' ? 'selected' : ''}>Tất cả câu chuẩn</option>
            <option value="all" ${state.examScope === 'all' ? 'selected' : ''}>Cả 370 câu</option>
            <option value="1" ${state.examScope === '1' ? 'selected' : ''}>Chương 1 (50 câu)</option>
            <option value="2" ${state.examScope === '2' ? 'selected' : ''}>Chương 2 (160 câu)</option>
            <option value="3" ${state.examScope === '3' ? 'selected' : ''}>Chương 3 (160 câu)</option>
          </select>
        </div>
        <button id="btnStartExam" class="solid" type="button" style="width:100%;font-size:16px;padding:12px;margin-top:6px;">
          BẮT ĐẦU THI THỬ (ĐỀ #${state.examCount + 1})
        </button>
      </div>
    `;

    document.getElementById('examScopeSelect').onchange = (e) => {
      state.examScope = e.target.value;
      savePersonalState();
      renderExam();
    };
    document.getElementById('btnStartExam').onclick = startNewExam;
  }

  /* ==========================================================================
     LƯU CHỈNH SỬA LÊN MÁY CHỦ (ĐỒNG BỘ NGAY TỚI MỌI THIẾT BỊ)
     ========================================================================== */
  async function saveQuestionEditToServer(id, payload) {
    const data = await apiFetch(`/api/edits/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    if (data.edit) state.edits[id] = data.edit;
    else delete state.edits[id];
    if (typeof data.version === 'number') state.version = data.version;
    updateConnectionUI();
    renderCurrentTab();
  }

  async function revertQuestionOnServer(id) {
    const data = await apiFetch(`/api/edits/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    delete state.edits[id];
    if (typeof data.version === 'number') state.version = data.version;
    updateConnectionUI();
    renderCurrentTab();
  }

  /* ==========================================================================
     CÁC MODAL: SỬA CÂU HỎI, ĐĂNG NHẬP, ĐỔI MẬT KHẨU, QUẢN TRỊ ADMIN
     ========================================================================== */
  function openEditModal(id) {
    if (!canEdit()) {
      openLoginModal();
      return;
    }
    const item = getQuestionById(id);
    if (!item) return;
    editingId = id;
    showFormError('editError', '');
    document.getElementById('editModalTitle').textContent = `Sửa C${item.c} • Câu ${item.n} (Đồng bộ ngay)`;
    document.getElementById('editQ').value = item.q;
    for (let i = 0; i < 4; i++) {
      document.getElementById(`editOpt${i}`).value = item.opts[i] || '';
    }
    document.getElementById('editAns').value = String(item.ans >= 0 ? item.ans : 0);
    document.getElementById('editErr').checked = Boolean(item.err);
    document.getElementById('editModal').classList.add('open');
  }

  function closeEditModal() {
    editingId = null;
    document.getElementById('editModal').classList.remove('open');
  }

  function setAuthTab(tab) {
    document.querySelectorAll('[data-auth-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.authTab === tab);
    });
    document.getElementById('authTabLogin').classList.toggle('hidden', tab !== 'login');
    document.getElementById('authTabRegister').classList.toggle('hidden', tab !== 'register');
    document.getElementById('authModalTitle').textContent =
      tab === 'register' ? 'Đăng ký xin cấp quyền sửa' : 'Đăng nhập tài khoản chỉnh sửa';
    showFormError('loginError', '');
    showFormError('reqAccessMsg', '');
  }

  function openLoginModal(tab = 'login') {
    showFormError('loginError', '');
    showFormError('reqAccessMsg', '');
    document.getElementById('loginForm').reset();
    document.getElementById('requestAccessForm').reset();
    setAuthTab(tab === 'register' ? 'register' : 'login');
    document.getElementById('loginModal').classList.add('open');
    setTimeout(() => {
      const target = document.getElementById(tab === 'register' ? 'reqUsername' : 'loginUsername');
      if (target) target.focus();
    }, 60);
  }

  function closeLoginModal() {
    document.getElementById('loginModal').classList.remove('open');
  }

  function openChangePassModal() {
    showFormError('changePassError', '');
    document.getElementById('changePassForm').reset();
    document.getElementById('changePassModal').classList.add('open');
  }

  function closeChangePassModal() {
    document.getElementById('changePassModal').classList.remove('open');
  }

  function openResetPassModal(user) {
    resetPassTarget = user;
    showFormError('resetPassError', '');
    document.getElementById('resetPassTitle').textContent = `Đặt lại mật khẩu cho @${user.username}`;
    document.getElementById('rpNewPassword').value = '';
    document.getElementById('resetPassModal').classList.add('open');
  }

  function closeResetPassModal() {
    resetPassTarget = null;
    document.getElementById('resetPassModal').classList.remove('open');
  }

  function openConfirm(title, msg, cb) {
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmMsg').textContent = msg;
    confirmCallback = cb;
    document.getElementById('confirmModal').classList.add('open');
  }

  function closeConfirm() {
    confirmCallback = null;
    document.getElementById('confirmModal').classList.remove('open');
  }

  async function openAdminModal(defaultTab = 'requests') {
    if (!isAdmin()) return;
    showFormError('createUserError', '');
    document.getElementById('adminModal').classList.add('open');
    setAdminTab(defaultTab);
    await Promise.all([loadAdminRequests(), loadAdminUsers(), loadAdminAudit(), refreshPushUI()]);
  }

  function closeAdminModal() {
    document.getElementById('adminModal').classList.remove('open');
  }

  function setAdminTab(tab) {
    document.querySelectorAll('[data-admin-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.adminTab === tab);
    });
    document.getElementById('adminTabRequests').classList.toggle('hidden', tab !== 'requests');
    document.getElementById('adminTabUsers').classList.toggle('hidden', tab !== 'users');
    document.getElementById('adminTabAudit').classList.toggle('hidden', tab !== 'audit');
    if (tab === 'requests') {
      loadAdminRequests();
      refreshPushUI();
    } else if (tab === 'audit') {
      loadAdminAudit();
    }
  }

  async function loadAdminRequests() {
    const box = document.getElementById('adminRequestsList');
    if (!box) return;
    box.textContent = 'Đang tải danh sách yêu cầu...';
    try {
      const data = await apiFetch('/api/admin/requests', { method: 'GET' });
      adminRequestsCache = data.requests || [];
      state.pendingRequestsCount = adminRequestsCache.length;
      updateAuthUI();

      if (adminRequestsCache.length === 0) {
        box.innerHTML = '<div class="user-row">Không có yêu cầu nào đang chờ duyệt.</div>';
        return;
      }
      box.innerHTML = adminRequestsCache.map((r) => `
        <div class="user-row">
          <div class="user-row-top">
            <div>
              <strong>${escHtml(r.displayName)}</strong>
              <span style="opacity:0.8;">(@${escHtml(r.username)})</span>
            </div>
            <span class="badge">${escHtml(formatTime(r.createdAt))}</span>
          </div>
          <div class="user-row-meta">
            ${r.note ? `Lời nhắn: "${escHtml(r.note)}"` : 'Không có lời nhắn kèm theo'}
          </div>
          <div class="user-row-actions">
            <button type="button" class="sm solid" data-req-approve-editor="${r.id}">Duyệt (Biên tập)</button>
            <button type="button" class="sm" data-req-approve-admin="${r.id}">Duyệt (Admin)</button>
            <button type="button" class="sm dashed" data-req-reject="${r.id}">Từ chối</button>
          </div>
        </div>
      `).join('');
    } catch (e) {
      box.innerHTML = `<div class="user-row">${escHtml(e.message)}</div>`;
    }
  }

  /* ==========================================================================
     THÔNG BÁO ĐẨY WEB PUSH CHO ADMIN (ANDROID / CHROME PWA / DESKTOP)
     ========================================================================== */
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function getDeviceLabel() {
    const ua = navigator.userAgent || '';
    if (/Android/i.test(ua)) return 'Điện thoại Android (Chrome/App)';
    if (/iPhone|iPad/i.test(ua)) return 'iPhone / iPad';
    if (/Windows/i.test(ua)) return 'Máy tính Windows';
    if (/Mac/i.test(ua)) return 'Máy tính Mac';
    return 'Trình duyệt Web';
  }

  async function ensureServiceWorker() {
    if (!('serviceWorker' in navigator)) return null;
    if (swRegistration) return swRegistration;
    try {
      swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      return swRegistration;
    } catch (e) {
      console.error('Lỗi đăng ký Service Worker:', e);
      return null;
    }
  }

  async function refreshPushUI() {
    const line = document.getElementById('pushStatusLine');
    const btnEnable = document.getElementById('btnPushEnable');
    const btnDisable = document.getElementById('btnPushDisable');
    const btnDrawer = document.getElementById('btnDrawerPushEnable');
    if (!line || !btnEnable || !btnDisable) return;

    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      line.textContent = 'Trình duyệt này chưa hỗ trợ thông báo đẩy (iPhone cần bấm Chia sẻ → Thêm vào Màn hình chính trước).';
      btnEnable.classList.add('hidden');
      btnDisable.classList.add('hidden');
      if (btnDrawer) btnDrawer.textContent = 'Thiết bị không hỗ trợ Push';
      return;
    }

    if (Notification.permission === 'denied') {
      line.textContent = 'Bạn đã chặn thông báo trong cài đặt Chrome/Android. Hãy vào Cài đặt trang web → Thông báo → Cho phép.';
      btnEnable.classList.remove('hidden');
      btnDisable.classList.add('hidden');
      if (btnDrawer) btnDrawer.textContent = 'Thông báo đang bị chặn';
      return;
    }

    const reg = await ensureServiceWorker();
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      line.textContent = '✓ Đã bật nhận thông báo nổi trên thiết bị này. Khi có người xin quyền, điện thoại sẽ báo như tin nhắn.';
      btnEnable.classList.add('hidden');
      btnDisable.classList.remove('hidden');
      if (btnDrawer) btnDrawer.textContent = '✓ Đã bật thông báo điện thoại';
    } else {
      line.textContent = 'Chưa bật thông báo đẩy trên thiết bị này. Bấm nút bên dưới để nhận tin nhắn nổi khi có người xin quyền.';
      btnEnable.classList.remove('hidden');
      btnDisable.classList.add('hidden');
      if (btnDrawer) btnDrawer.textContent = 'Bật thông báo điện thoại';
    }
  }

  async function enableAdminPush() {
    if (!isAdmin()) return;
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      showToast('Trình duyệt này chưa hỗ trợ Push Notification.');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        showToast('Bạn chưa cấp quyền Thông báo cho trang web.');
        await refreshPushUI();
        return;
      }
      const reg = await ensureServiceWorker();
      if (!reg) {
        showToast('Không thể khởi tạo Service Worker.');
        return;
      }
      const keyData = await apiFetch('/api/admin/push/vapid-public-key', { method: 'GET' });
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
        });
      }
      await apiFetch('/api/admin/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: sub.toJSON(),
          deviceLabel: getDeviceLabel()
        })
      });
      await refreshPushUI();
      showToast('✓ Đã bật thông báo nổi trên thiết bị này!');
    } catch (err) {
      console.error('Lỗi bật push:', err);
      showToast('Không thể bật thông báo: ' + (err.message || 'Lỗi không xác định'));
    }
  }

  async function disableAdminPush() {
    try {
      const reg = await ensureServiceWorker();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) {
        await apiFetch('/api/admin/push/unsubscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint: sub.endpoint })
        });
        await sub.unsubscribe();
      }
      await refreshPushUI();
      showToast('Đã tắt thông báo đẩy trên thiết bị này.');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function testAdminPush() {
    try {
      const res = await apiFetch('/api/admin/push/test', { method: 'POST' });
      if (res.total === 0) {
        showToast('Chưa có thiết bị nào bật thông báo. Hãy bấm "Bật thông báo máy này" trước!');
      } else if (res.sent > 0) {
        showToast(`✓ Đã gửi tin nhắn thử tới ${res.sent} thiết bị!`);
      } else {
        showToast(`Không gửi được (${res.lastError || 'thiết bị hết hạn'}). Hãy bật lại thông báo.`);
      }
      await refreshPushUI();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function loadAdminUsers() {
    const box = document.getElementById('adminUsersList');
    box.textContent = 'Đang tải danh sách tài khoản...';
    try {
      const data = await apiFetch('/api/admin/users', { method: 'GET' });
      adminUsersCache = data.users || [];
      if (adminUsersCache.length === 0) {
        box.innerHTML = '<div class="user-row">Chưa có tài khoản nào.</div>';
        return;
      }
      box.innerHTML = adminUsersCache.map((u) => {
        const isSelf = state.user && u.id === state.user.id;
        const roleTxt = u.role === 'admin' ? 'Admin' : 'Biên tập viên';
        const statusTxt = u.active ? 'Đang hoạt động' : 'Đã khóa';
        return `
          <div class="user-row">
            <div class="user-row-top">
              <div>
                <strong>${escHtml(u.displayName)}</strong>
                <span style="opacity:0.8;">(@${escHtml(u.username)})</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <span class="badge ${u.role === 'admin' ? 'solid' : ''}">${roleTxt}</span>
                <span class="badge">${statusTxt}</span>
                ${isSelf ? '<span class="badge">Bạn</span>' : ''}
              </div>
            </div>
            <div class="user-row-meta">
              Tạo lúc: ${escHtml(formatTime(u.createdAt))} • Đăng nhập cuối: ${escHtml(formatTime(u.lastLoginAt))}
            </div>
            <div class="user-row-actions">
              <button type="button" class="sm" data-user-reset-pass="${u.id}">Đặt lại MK</button>
              ${!isSelf ? `
                <button type="button" class="sm" data-user-toggle-role="${u.id}">
                  ${u.role === 'admin' ? 'Hạ xuống Biên tập' : 'Nâng lên Admin'}
                </button>
                <button type="button" class="sm" data-user-toggle-active="${u.id}">
                  ${u.active ? 'Khóa tài khoản' : 'Mở khóa'}
                </button>
                <button type="button" class="sm dashed" data-user-delete="${u.id}">Xóa</button>
              ` : ''}
            </div>
          </div>
        `;
      }).join('');
    } catch (e) {
      box.innerHTML = `<div class="user-row">${escHtml(e.message)}</div>`;
    }
  }

  async function loadAdminAudit() {
    const box = document.getElementById('adminAuditList');
    box.textContent = 'Đang tải lịch sử...';
    try {
      const data = await apiFetch('/api/admin/audit', { method: 'GET' });
      const list = data.audit || [];
      if (list.length === 0) {
        box.innerHTML = '<div class="audit-row">Chưa có lịch sử chỉnh sửa nào.</div>';
        return;
      }
      box.innerHTML = list.map((item) => `
        <div class="audit-row">
          <div class="user-row-top" style="margin-bottom:4px;">
            <strong>${escHtml(item.actorName || item.actor)} (@${escHtml(item.actor)})</strong>
            <span class="badge">${escHtml(formatTime(item.at))}</span>
          </div>
          <div style="font-size:14px;">
            ${item.questionId ? `<span class="badge solid" style="margin-right:6px;">Câu ${escHtml(item.questionId)}</span>` : ''}
            ${escHtml(item.detail || item.action)}
          </div>
        </div>
      `).join('');
    } catch (e) {
      box.innerHTML = `<div class="audit-row">${escHtml(e.message)}</div>`;
    }
  }

  /* ==========================================================================
     MÃ SAO LƯU TH3 & XUẤT/NHẬP JSON
     ========================================================================== */
  function toBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(str) {
    const pad = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    const bin = atob(pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function encUtf8(str) {
    return toBase64Url(new TextEncoder().encode(str));
  }

  function decUtf8(str) {
    return new TextDecoder().decode(fromBase64Url(str));
  }

  function buildSyncCodeTH3() {
    const diffs = [];
    Object.keys(state.edits).forEach((id) => {
      const entry = BASE_MAP.get(id);
      const ed = state.edits[id];
      if (!entry || !ed) return;
      const base = entry.item;
      const textSame =
        ed.q === base.q &&
        Array.isArray(ed.opts) &&
        ed.opts.length === 4 &&
        ed.opts.every((o, i) => o === base.opts[i]);
      const ansSame = ed.ans === base.ans && Boolean(ed.err) === Boolean(base.err);
      if (textSame && ansSame) return;
      if (textSame) {
        diffs.push(`${id}:${ed.ans}:${ed.err ? 1 : 0}`);
      } else {
        diffs.push(`${id}=${encUtf8(JSON.stringify({ q: ed.q, o: ed.opts, a: ed.ans, e: ed.err ? 1 : 0 }))}`);
      }
    });
    return `TH3:${diffs.join(',')}`;
  }

  function parseSyncDataToEdits(rawText) {
    const str = String(rawText || '').trim();
    if (str.startsWith('TH3:')) {
      const body = str.slice(4);
      const diffPart = body.split('|')[0] || '';
      const newEdits = {};
      if (diffPart) {
        diffPart.split(',').forEach((tok) => {
          if (!tok) return;
          if (tok.includes('=')) {
            const i = tok.indexOf('=');
            const id = tok.slice(0, i);
            const obj = JSON.parse(decUtf8(tok.slice(i + 1)));
            newEdits[id] = { q: obj.q, opts: obj.o, ans: Number(obj.a), err: obj.e === 1 };
          } else {
            const [id, ansStr, errStr] = tok.split(':');
            const entry = BASE_MAP.get(id);
            if (entry) {
              newEdits[id] = {
                q: entry.item.q,
                opts: [...entry.item.opts],
                ans: Number(ansStr),
                err: errStr === '1'
              };
            }
          }
        });
      }
      return newEdits;
    }

    const data = JSON.parse(str);
    if (data && data.edits && typeof data.edits === 'object') {
      return data.edits;
    }
    throw new Error('Định dạng không hợp lệ.');
  }

  async function applySyncDataToServer(rawText) {
    if (!canEdit()) {
      showToast('Chỉ tài khoản được cấp quyền mới được nhập dữ liệu lên máy chủ.');
      return;
    }
    try {
      const edits = parseSyncDataToEdits(rawText);
      const count = Object.keys(edits).length;
      openConfirm(
        'Đồng bộ hàng loạt lên máy chủ',
        `Sẽ cập nhật ${count} câu đã chỉnh sửa lên máy chủ và đồng bộ tới tất cả người xem. Tiếp tục?`,
        async () => {
          try {
            const data = await apiFetch('/api/edits/bulk', {
              method: 'POST',
              body: JSON.stringify({ edits, replaceAll: false })
            });
            state.edits = data.edits || {};
            state.version = data.version || state.version;
            updateConnectionUI();
            renderCurrentTab();
            showToast(`✓ Đã đồng bộ ${data.count} câu lên máy chủ!`);
          } catch (err) {
            showToast(err.message);
          }
        }
      );
    } catch {
      showToast('Mã TH3 hoặc file JSON không hợp lệ.');
    }
  }

  function copyTextSafe(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(`✓ Đã sao chép (${text.length} ký tự)`),
        () => fallbackCopy(text)
      );
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
      showToast(`✓ Đã sao chép (${text.length} ký tự)`);
    } catch {
      showToast('Đã tạo mã trong ô, hãy sao chép thủ công.');
    }
    document.body.removeChild(ta);
  }

  /* ==========================================================================
     GẮN SỰ KIỆN GIAO DIỆN
     ========================================================================== */
  document.getElementById('btnToggleCtrl').onclick = () => {
    state.ctrlOpen = !state.ctrlOpen;
    document.getElementById('ctrlDrawer').classList.toggle('open', state.ctrlOpen);
    document.getElementById('btnToggleCtrl').classList.toggle('active', state.ctrlOpen);
  };

  document.querySelectorAll('.nav-tab[data-tab]').forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });

  document.getElementById('themeSeg').onclick = (e) => {
    const btn = e.target.closest('.theme-btn');
    if (!btn) return;
    applyTheme(btn.dataset.themePick);
    savePersonalState();
  };

  document.getElementById('bankFilters').onclick = (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.bankFilter = btn.dataset.filter;
    state.bankPage = 1;
    state.bankSlideIdx = 0;
    document.querySelectorAll('#bankFilters .chip').forEach((c) => {
      c.classList.toggle('active', c === btn);
    });
    renderBank();
  };

  document.getElementById('bankSearch').oninput = (e) => {
    state.bankSearch = e.target.value;
    state.bankPage = 1;
    state.bankSlideIdx = 0;
    renderBank();
  };

  document.getElementById('btnToggleAnswers').onclick = (e) => {
    state.bankShowAnswers = !state.bankShowAnswers;
    e.target.textContent = state.bankShowAnswers ? 'Đáp án: Hiện' : 'Đáp án: Ẩn';
    e.target.classList.toggle('solid', state.bankShowAnswers);
    renderBank();
  };

  document.getElementById('btnBankMode').onclick = (e) => {
    state.bankMode = state.bankMode === 'list' ? 'slide' : 'list';
    e.target.textContent = state.bankMode === 'list' ? 'Danh sách' : 'Slide 3D';
    renderBank();
  };

  // Nút đăng nhập / đăng xuất / đổi mật khẩu / quản trị / thông báo đẩy
  document.getElementById('btnOpenLogin').onclick = () => openLoginModal('login');
  document.getElementById('btnDrawerLogin').onclick = () => openLoginModal('login');
  document.getElementById('btnCloseLogin').onclick = closeLoginModal;
  document.getElementById('btnCancelLogin').onclick = closeLoginModal;
  document.getElementById('btnCancelReq').onclick = closeLoginModal;

  document.getElementById('btnOpenAdmin').onclick = () => openAdminModal('requests');
  document.getElementById('btnDrawerAdmin').onclick = () => openAdminModal('requests');
  document.getElementById('btnCloseAdmin').onclick = closeAdminModal;

  document.getElementById('btnPushEnable').onclick = enableAdminPush;
  document.getElementById('btnDrawerPushEnable').onclick = enableAdminPush;
  document.getElementById('btnPushDisable').onclick = disableAdminPush;
  document.getElementById('btnPushTest').onclick = testAdminPush;

  document.getElementById('btnDrawerChangePass').onclick = openChangePassModal;
  document.getElementById('btnWarnChangePass').onclick = openChangePassModal;
  document.getElementById('btnCloseChangePass').onclick = closeChangePassModal;
  document.getElementById('btnCancelChangePass').onclick = closeChangePassModal;

  document.getElementById('btnCloseResetPass').onclick = closeResetPassModal;
  document.getElementById('btnCancelResetPass').onclick = closeResetPassModal;

  document.getElementById('btnForceRefresh').onclick = () => syncFromServer(true);

  async function doLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {}
    state.user = null;
    state.pendingRequestsCount = 0;
    updateAuthUI();
    renderCurrentTab();
    showToast('Đã đăng xuất về chế độ Người xem.');
  }

  document.getElementById('btnQuickLogout').onclick = doLogout;
  document.getElementById('btnDrawerLogout').onclick = doLogout;

  // Form đăng nhập
  document.getElementById('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    showFormError('loginError', '');
    const username = document.getElementById('loginUsername').value.trim();
    const password = document.getElementById('loginPassword').value;
    const submitBtn = document.getElementById('btnSubmitLogin');
    submitBtn.disabled = true;
    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      state.user = data.user;
      closeLoginModal();
      await syncFromServer(false);
      await refreshPushUI();
      showToast(`✓ Xin chào ${state.user.displayName}!`);
    } catch (err) {
      showFormError('loginError', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  };

  // Form gửi yêu cầu đăng ký xin quyền sửa đáp án
  document.getElementById('requestAccessForm').onsubmit = async (e) => {
    e.preventDefault();
    showFormError('reqAccessMsg', '');
    const username = document.getElementById('reqUsername').value.trim();
    const displayName = document.getElementById('reqDisplayName').value.trim();
    const password = document.getElementById('reqPassword').value;
    const note = document.getElementById('reqNote').value.trim();
    const submitBtn = document.getElementById('btnSubmitReq');
    submitBtn.disabled = true;
    try {
      const data = await apiFetch('/api/auth/request-access', {
        method: 'POST',
        body: JSON.stringify({ username, displayName, password, note })
      });
      document.getElementById('requestAccessForm').reset();
      showFormError('reqAccessMsg', '✓ ' + (data.message || 'Đã gửi yêu cầu tới Admin!'));
      showToast('✓ Đã gửi yêu cầu tới Admin!');
    } catch (err) {
      showFormError('reqAccessMsg', err.message);
    } finally {
      submitBtn.disabled = false;
    }
  };

  // Form đổi mật khẩu cá nhân
  document.getElementById('changePassForm').onsubmit = async (e) => {
    e.preventDefault();
    showFormError('changePassError', '');
    const currentPassword = document.getElementById('cpCurrent').value;
    const newPassword = document.getElementById('cpNew').value;
    const confirmPassword = document.getElementById('cpConfirm').value;

    if (newPassword !== confirmPassword) {
      showFormError('changePassError', 'Mật khẩu nhập lại không khớp.');
      return;
    }

    try {
      const data = await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword })
      });
      if (data.user) state.user = data.user;
      closeChangePassModal();
      updateAuthUI();
      showToast('✓ Đã đổi mật khẩu thành công.');
    } catch (err) {
      showFormError('changePassError', err.message);
    }
  };

  // Form tạo tài khoản mới (Admin)
  document.getElementById('createUserForm').onsubmit = async (e) => {
    e.preventDefault();
    showFormError('createUserError', '');
    const username = document.getElementById('newUsername').value.trim();
    const displayName = document.getElementById('newDisplayName').value.trim();
    const password = document.getElementById('newPassword').value;
    const role = document.getElementById('newRole').value;

    try {
      await apiFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({ username, displayName, password, role })
      });
      document.getElementById('createUserForm').reset();
      showToast(`✓ Đã cấp tài khoản @${username}`);
      await loadAdminUsers();
    } catch (err) {
      showFormError('createUserError', err.message);
    }
  };

  // Form đặt lại mật khẩu user (Admin)
  document.getElementById('resetPassForm').onsubmit = async (e) => {
    e.preventDefault();
    if (!resetPassTarget) return;
    showFormError('resetPassError', '');
    const password = document.getElementById('rpNewPassword').value;
    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(resetPassTarget.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ password })
      });
      const uname = resetPassTarget.username;
      closeResetPassModal();
      showToast(`✓ Đã đặt lại mật khẩu cho @${uname}`);
      await loadAdminUsers();
    } catch (err) {
      showFormError('resetPassError', err.message);
    }
  };

  // Sao lưu TH3 / JSON
  document.getElementById('btnCopySyncCode').onclick = () => {
    const code = buildSyncCodeTH3();
    document.getElementById('syncCodeBox').value = code;
    copyTextSafe(code);
  };

  document.getElementById('btnApplySyncCode').onclick = () => {
    const val = document.getElementById('syncCodeBox').value.trim();
    if (!val) {
      showToast('Hãy dán mã TH3 hoặc JSON vào ô trước.');
      return;
    }
    applySyncDataToServer(val);
  };

  document.getElementById('btnExportJson').onclick = () => {
    const payload = JSON.stringify({
      v: 1,
      exportedAt: new Date().toISOString(),
      edits: state.edits
    }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `triet-hoc-370-server-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('✓ Đã xuất file JSON đáp án.');
  };

  document.getElementById('btnImportJson').onclick = () => {
    document.getElementById('fileImportInput').click();
  };

  document.getElementById('fileImportInput').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => applySyncDataToServer(reader.result);
    reader.readAsText(file);
    e.target.value = '';
  };

  document.getElementById('btnResetSeen').onclick = () => {
    openConfirm('Xóa tiến độ thi cá nhân', 'Đặt lại danh sách câu đã thi trên thiết bị này về 0?', () => {
      state.seenIds = [];
      state.examCount = 0;
      savePersonalState();
      renderCurrentTab();
      showToast('Đã xóa tiến độ thi cá nhân.');
    });
  };

  document.getElementById('btnResetAll').onclick = () => {
    if (!isAdmin()) return;
    openConfirm(
      'Khôi phục mặc định toàn hệ thống',
      'Xóa toàn bộ chỉnh sửa trên máy chủ và đưa 370 câu về dữ liệu gốc cho TẤT CẢ mọi người?',
      async () => {
        try {
          const data = await apiFetch('/api/edits', { method: 'DELETE' });
          state.edits = data.edits || {};
          state.version = data.version || state.version;
          updateConnectionUI();
          renderCurrentTab();
          showToast('✓ Đã khôi phục mặc định trên máy chủ.');
        } catch (err) {
          showToast(err.message);
        }
      }
    );
  };

  // Modal sửa câu hỏi
  document.getElementById('btnCloseEdit').onclick = closeEditModal;

  document.getElementById('btnSaveEdit').onclick = async () => {
    if (!editingId) return;
    showFormError('editError', '');
    const saveBtn = document.getElementById('btnSaveEdit');
    saveBtn.disabled = true;
    try {
      await saveQuestionEditToServer(editingId, {
        q: document.getElementById('editQ').value.trim(),
        opts: [0, 1, 2, 3].map((i) => document.getElementById(`editOpt${i}`).value.trim()),
        ans: Number(document.getElementById('editAns').value),
        err: document.getElementById('editErr').checked
      });
      closeEditModal();
      showToast('✓ Đã lưu & đồng bộ tới mọi thiết bị!');
    } catch (err) {
      showFormError('editError', err.message);
    } finally {
      saveBtn.disabled = false;
    }
  };

  document.getElementById('btnRevertOne').onclick = async () => {
    if (!editingId) return;
    try {
      await revertQuestionOnServer(editingId);
      closeEditModal();
      showToast('✓ Đã hoàn tác câu hỏi về bản gốc.');
    } catch (err) {
      showFormError('editError', err.message);
    }
  };

  document.getElementById('btnConfirmCancel').onclick = closeConfirm;
  document.getElementById('btnConfirmOk').onclick = () => {
    const fn = confirmCallback;
    closeConfirm();
    if (fn) fn();
  };

  // Event delegation toàn cục
  document.addEventListener('click', async (e) => {
    const authTabBtn = e.target.closest('[data-auth-tab]');
    if (authTabBtn) {
      setAuthTab(authTabBtn.dataset.authTab);
      return;
    }

    const adminTabBtn = e.target.closest('[data-admin-tab]');
    if (adminTabBtn) {
      setAdminTab(adminTabBtn.dataset.adminTab);
      return;
    }

    const approveEdBtn = e.target.closest('[data-req-approve-editor]');
    if (approveEdBtn) {
      const reqId = approveEdBtn.dataset.reqApproveEditor;
      try {
        const res = await apiFetch(`/api/admin/requests/${encodeURIComponent(reqId)}/approve`, {
          method: 'POST',
          body: JSON.stringify({ role: 'editor' })
        });
        state.pendingRequestsCount = res.pendingCount || 0;
        updateAuthUI();
        showToast(`✓ Đã duyệt @${res.user.username} làm Biên tập viên!`);
        await Promise.all([loadAdminRequests(), loadAdminUsers()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const approveAdBtn = e.target.closest('[data-req-approve-admin]');
    if (approveAdBtn) {
      const reqId = approveAdBtn.dataset.reqApproveAdmin;
      try {
        const res = await apiFetch(`/api/admin/requests/${encodeURIComponent(reqId)}/approve`, {
          method: 'POST',
          body: JSON.stringify({ role: 'admin' })
        });
        state.pendingRequestsCount = res.pendingCount || 0;
        updateAuthUI();
        showToast(`✓ Đã duyệt @${res.user.username} làm Admin!`);
        await Promise.all([loadAdminRequests(), loadAdminUsers()]);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const rejectReqBtn = e.target.closest('[data-req-reject]');
    if (rejectReqBtn) {
      const reqId = rejectReqBtn.dataset.reqReject;
      try {
        const res = await apiFetch(`/api/admin/requests/${encodeURIComponent(reqId)}`, {
          method: 'DELETE'
        });
        state.pendingRequestsCount = res.pendingCount || 0;
        updateAuthUI();
        showToast('Đã từ chối yêu cầu.');
        await loadAdminRequests();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const editBtn = e.target.closest('[data-edit-id]');
    if (editBtn) {
      openEditModal(editBtn.dataset.editId);
      return;
    }

    const quickBtn = e.target.closest('[data-quick-ans]');
    if (quickBtn && canEdit()) {
      const [id, ansStr] = quickBtn.dataset.quickAns.split('|');
      const q = getQuestionById(id);
      if (!q) return;
      try {
        await saveQuestionEditToServer(id, {
          q: q.q,
          opts: [...q.opts],
          ans: Number(ansStr),
          err: q.err
        });
        showToast(`✓ Đã đồng bộ đáp án ${OPT_LABELS[Number(ansStr)]} cho câu ${id}`);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const markOkBtn = e.target.closest('[data-mark-ok]');
    if (markOkBtn && canEdit()) {
      const id = markOkBtn.dataset.markOk;
      const q = getQuestionById(id);
      if (!q) return;
      try {
        await saveQuestionEditToServer(id, {
          q: q.q,
          opts: [...q.opts],
          ans: q.ans,
          err: false
        });
        showToast(`✓ Đã đánh dấu câu ${id} chuẩn & đồng bộ.`);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const pickBtn = e.target.closest('[data-exam-pick]');
    if (pickBtn && state.activeExam) {
      const curId = state.activeExam.ids[state.activeExam.currentIdx];
      state.activeExam.answers[curId] = Number(pickBtn.dataset.examPick);
      savePersonalState();
      renderExam();
      return;
    }

    const jumpBtn = e.target.closest('[data-exam-jump]');
    if (jumpBtn && state.activeExam) {
      const idx = Number(jumpBtn.dataset.examJump);
      state.slideDir = idx < state.activeExam.currentIdx ? 'prev' : 'next';
      state.activeExam.currentIdx = idx;
      savePersonalState();
      renderExam();
      return;
    }

    const resFilterBtn = e.target.closest('[data-res-filter]');
    if (resFilterBtn && state.lastResult) {
      state.lastResult.filter = resFilterBtn.dataset.resFilter;
      renderExam();
      return;
    }

    // Các nút quản trị tài khoản (Admin)
    const rpBtn = e.target.closest('[data-user-reset-pass]');
    if (rpBtn) {
      const u = adminUsersCache.find((x) => x.id === rpBtn.dataset.userResetPass);
      if (u) openResetPassModal(u);
      return;
    }

    const roleBtn = e.target.closest('[data-user-toggle-role]');
    if (roleBtn) {
      const u = adminUsersCache.find((x) => x.id === roleBtn.dataset.userToggleRole);
      if (!u) return;
      const nextRole = u.role === 'admin' ? 'editor' : 'admin';
      try {
        await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ role: nextRole })
        });
        showToast(`✓ Đã đổi quyền @${u.username} thành ${nextRole === 'admin' ? 'Admin' : 'Biên tập viên'}`);
        await loadAdminUsers();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const activeBtn = e.target.closest('[data-user-toggle-active]');
    if (activeBtn) {
      const u = adminUsersCache.find((x) => x.id === activeBtn.dataset.userToggleActive);
      if (!u) return;
      try {
        await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ active: !u.active })
        });
        showToast(u.active ? `Đã khóa tài khoản @${u.username}` : `Đã mở khóa @${u.username}`);
        await loadAdminUsers();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    const delBtn = e.target.closest('[data-user-delete]');
    if (delBtn) {
      const u = adminUsersCache.find((x) => x.id === delBtn.dataset.userDelete);
      if (!u) return;
      openConfirm('Xóa tài khoản', `Xóa vĩnh viễn tài khoản @${u.username} (${u.displayName})?`, async () => {
        try {
          await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' });
          showToast(`Đã xóa tài khoản @${u.username}`);
          await loadAdminUsers();
        } catch (err) {
          showToast(err.message);
        }
      });
    }
  });

  /* ==========================================================================
     KHỞI TẠO
     ========================================================================== */
  loadPersonalState();
  applyTheme(state.theme);
  updateAuthUI();
  updateConnectionUI();
  renderCurrentTab();

  if (state.activeExam && state.activeExam.endTime <= Date.now()) {
    submitExam(true);
  }

  syncFromServer(false);
  connectSSE();
  ensureServiceWorker().then(() => refreshPushUI());

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'OPEN_REQUESTS' && isAdmin()) {
        openAdminModal('requests');
      }
    });
  }
})();
