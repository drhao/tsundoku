/* 積讀 Tsundoku｜個人藏書庫前端 */
(() => {
  "use strict";

  const CFG = Object.assign(
    { apiUrl: "", libraryName: "我的藏書庫", tagline: "", googleBooksApiKey: "", pickupNote: "" },
    window.TSUNDOKU_CONFIG || {}
  );
  const DEMO = !CFG.apiUrl || new URLSearchParams(location.search).has("demo");
  const LS = {
    key: "tsundoku_admin_key", me: "tsundoku_me", prefs: "tsundoku_scan_prefs",
    token: "tsundoku_id_token", signedIn: "tsundoku_signed_in", view: "tsundoku_view",
    cache: "tsundoku_cache_v1",
  };

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const view = $("#view");
  const dlg = $("#modal");

  const state = {
    info: { admin: false, loanDays: 30, user: null, auth: { mode: "none" } },
    books: [],
    booksLoaded: false,
    booksStale: false,
    booksError: "",
    q: "",
    filter: "all",
    tag: "",
    sort: "new",
    view: localStorage.getItem(LS.view) === "list" ? "list" : "grid",
    current: "",
    loansTab: "active",
    scanItems: [],
    openBookId: null,
  };
  const googleMode = () => !!(state.info.auth && state.info.auth.mode === "google");
  const splitList = (s) => String(s || "").split(/[,，、;；]/).map((x) => x.trim()).filter(Boolean);
  const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
  const domainText = () => {
    const d = (state.info.auth && state.info.auth.domains) || [];
    return d.length ? ` ${d.map((x) => "@" + x).join("、")} ` : "";
  };

  // ───────────────────────── 後端呼叫 ─────────────────────────

  let demoReady = null;
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error("載入失敗：" + src));
      document.head.appendChild(s);
    });
  }
  function ensureDemo() {
    if (!demoReady) {
      demoReady = (async () => {
        await loadScript("demo.js?v=28");
        const code = await (await fetch("apps-script/Code.gs", { cache: "no-cache" })).text();
        window.TsundokuDemo.boot(code);
      })();
    }
    return demoReady;
  }

  // ── 加速：Apps Script 每次請求約 2～3 秒，所以讀取的結果先記在記憶體，
  //    下次先顯示記住的資料、背景再更新；任何寫入動作都會清掉記憶。
  const READ_ACTIONS = new Set(["info", "list", "get", "myLoans", "loans"]);
  const memo = new Map();
  async function cachedCall(action, payload, draw) {
    const k = action + JSON.stringify(payload || {});
    const hit = memo.get(k);
    if (hit) draw(hit, true);
    let fresh;
    try {
      fresh = await call(action, payload);
    } catch (e) {
      if (hit) { toast(e.message, "error"); return; }
      throw e;
    }
    memo.set(k, fresh);
    if (!hit || JSON.stringify(hit) !== JSON.stringify(fresh)) draw(fresh, false);
  }

  // 書單與基本資訊存在這台裝置，下次打開網站先顯示，背景再更新
  const whoAmI = () => (state.info.user ? state.info.user.email : state.info.admin ? "admin" : "guest");
  function saveCache() {
    try {
      localStorage.setItem(LS.cache, JSON.stringify({
        api: CFG.apiUrl, demo: DEMO, who: whoAmI(), at: Date.now(),
        info: state.info, books: state.books,
      }));
    } catch { /* 空間不足就算了 */ }
  }
  function readCache() {
    try {
      const c = JSON.parse(localStorage.getItem(LS.cache));
      if (!c || c.api !== CFG.apiUrl || c.demo !== DEMO || !Array.isArray(c.books)) return null;
      // 登入身分的快取，只在這台裝置還維持登入狀態時使用
      if (c.who !== "guest" && !localStorage.getItem(LS.signedIn) && !localStorage.getItem(LS.key)) return null;
      return c;
    } catch {
      return null;
    }
  }
  function forgetCache() {
    localStorage.removeItem(LS.cache);
    memo.clear();
  }

  async function call(action, payload = {}) {
    if (!READ_ACTIONS.has(action)) memo.clear();
    const body = { action, ...payload };
    const key = localStorage.getItem(LS.key);
    if (key) body.key = key;
    const idToken = getIdToken();
    if (idToken) body.idToken = idToken;
    let data;
    if (DEMO) {
      await ensureDemo();
      data = await window.TsundokuDemo.call(body);
    } else {
      let res;
      try {
        // 用 text/plain 送出，避免瀏覽器先送 OPTIONS 預檢（Apps Script 不支援）
        res = await fetch(CFG.apiUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(body),
        });
      } catch {
        throw new Error("連不上伺服器，請檢查網路");
      }
      try {
        data = await res.json();
      } catch {
        throw new Error("伺服器回應格式錯誤，請確認 Apps Script 已部署為「所有人」可存取");
      }
    }
    if (data && data.error) {
      const err = new Error(data.error);
      err.code = data.code || "";
      if (/^AUTH_/.test(err.code)) handleAuthFailure();
      throw err;
    }
    return data;
  }

  // 同時間只送一個書單請求，重複呼叫會共用同一個
  let booksInflight = null;
  function loadBooks() {
    if (!booksInflight) {
      booksInflight = call("list")
        .then((r) => {
          state.books = r.books;
          state.booksLoaded = true;
          state.booksStale = false;
          saveCache();
        })
        .finally(() => (booksInflight = null));
    }
    return booksInflight;
  }
  const markBooksStale = () => (state.booksStale = true);

  // ───────────────────────── 小工具 ─────────────────────────

  function toast(msg, kind = "") {
    const t = $("#toast");
    t.textContent = msg;
    t.className = "show " + kind;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.className = ""), kind === "error" ? 4200 : 2600);
  }

  function isoDate(offsetDays = 0, from) {
    const d = from ? new Date(from + "T00:00:00") : new Date();
    d.setDate(d.getDate() + offsetDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const today = () => isoDate(0);

  function hue(s) {
    let h = 0;
    for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }

  // 沒有封面圖片時的統一書封：燙金布面精裝書。布色（8 種）、版型（3 種）、燙金圖案（4 種）都由書名決定
  const COVER_ART = [
    // 五瓣花
    '<g><path d="M24 22C17 17 17 7 24 4c7 3 7 13 0 18z"/><path d="M24 22C17 17 17 7 24 4c7 3 7 13 0 18z" transform="rotate(72 24 24)"/><path d="M24 22C17 17 17 7 24 4c7 3 7 13 0 18z" transform="rotate(144 24 24)"/><path d="M24 22C17 17 17 7 24 4c7 3 7 13 0 18z" transform="rotate(216 24 24)"/><path d="M24 22C17 17 17 7 24 4c7 3 7 13 0 18z" transform="rotate(288 24 24)"/></g><circle cx="24" cy="24" r="2.6" fill="currentColor"/>',
    // 一枝葉
    '<path d="M24 45V8M24 14c-1-6 0-9 0-12 2 3 2 8 0 12M24 22c-9 0-12-5-13-10 7 0 12 4 13 10zM24 22c9 0 12-5 13-10-7 0-12 4-13 10zM24 34c-10 0-14-5-15-11 8 0 14 4 15 11zM24 34c10 0 14-5 15-11-8 0-14 4-15 11z"/>',
    // 翻開的書和一朵小花
    '<path d="M24 40c-5-4-12-5-20-4V18c8-1 15 0 20 4 5-4 12-5 20-4v18c-8-1-15 0-20 4zM24 22v18M9 24c4 0 7 1 10 2M9 29c4 0 7 1 10 2M39 24c-4 0-7 1-10 2M39 29c-4 0-7 1-10 2"/><path d="M24 16v-4"/><circle cx="24" cy="8" r="3.6"/>',
    // 鬱金香
    '<path d="M24 45V24M24 24c-8 0-11-7-9-18 4 2 6 4 9 8 3-4 5-6 9-8 2 11-1 18-9 18zM24 42c-2-8-7-11-13-11 1 7 6 11 13 11zM24 42c2-8 7-11 13-11-1 7-6 11-13 11z"/>',
  ];
  // 上架日期：建檔時間的日期部分；NEW_DAYS 天內的書掛「新」書籤
  const NEW_DAYS = 14;
  const shelvedOn = (b) => (/^\d{4}-\d{2}-\d{2}/.exec(String(b.created_at || "")) || [""])[0];
  function isNew(b) {
    const n = daysSince(shelvedOn(b));
    return n != null && n < NEW_DAYS;
  }
  function shortDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return (y === new Date().getFullYear() ? "" : y + "/") + m + "/" + d;
  }

  function coverHTML(b, { ribbon = false } = {}) {
    const title = b.title || "（未命名）";
    const author = String(b.authors || "").split(/[、,，]/)[0].trim();
    const img = b.cover
      ? `<img src="${esc(b.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()" onload="if(this.naturalWidth<20)this.remove()">`
      : "";
    const art = COVER_ART[hue("~" + title) % COVER_ART.length];
    return `<div class="cover" data-cloth="${hue(title) % 8}">
        <div class="cover-ph" data-style="${hue("#" + title) % 3}" aria-hidden="true">
          <span class="cp-title"><span>${esc(title)}</span></span>
          <svg class="cp-art" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${art}</svg>
          <span class="cp-author">${esc(author)}</span>
        </div>${img}${ribbon && isNew(b) ? `<span class="ribbon" title="新上架">新</span>` : ""}</div>`;
  }

  // 借出天數：借出當天算 0 天
  function daysSince(date) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(date || ""));
    if (!m) return null;
    const then = new Date(+m[1], +m[2] - 1, +m[3]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Math.max(0, Math.round((today - then) / 864e5));
  }
  function loanAge(l) {
    const n = daysSince(l && l.borrowed_at);
    return n == null ? "" : n === 0 ? "今天借出" : `已借出 ${n} 天`;
  }

  function statusOf(b) {
    if (b.loan) {
      const n = daysSince(b.loan.borrowed_at);
      const d = n == null ? "" : n === 0 ? "今天" : `${n} 天`;
      if (b.loan.mine) return { cls: b.loan.overdue ? "overdue" : "mine", text: `你借的${d ? "・" + d : ""}${b.loan.overdue ? "・逾期" : ""}` };
      if (state.info.admin && b.loan.overdue) return { cls: "overdue", text: `逾期・已借 ${d || "?"}` };
      return { cls: "out", text: loanAge(b.loan) || "借出中" };
    }
    if (!b.lendable) return { cls: "no", text: "不外借" };
    return { cls: "ok", text: "可借閱" };
  }

  function loadPrefs() {
    try {
      return Object.assign({ location: "", tags: "", autosave: true }, JSON.parse(localStorage.getItem(LS.prefs)) || {});
    } catch {
      return { location: "", tags: "", autosave: true };
    }
  }
  const savePrefs = (p) => localStorage.setItem(LS.prefs, JSON.stringify(p));

  // ───────────────────────── 對話框 ─────────────────────────

  let onModalClose = null;
  function openModal(html, { onClose, wide } = {}) {
    $("#modal-body").innerHTML = html;
    dlg.classList.toggle("wide", !!wide);
    onModalClose = onClose || null;
    if (!dlg.open) dlg.showModal();
    $("#modal-body").scrollTop = 0;
    return $("#modal-body");
  }
  function closeModal() {
    if (dlg.open) dlg.close();
  }
  dlg.addEventListener("close", () => {
    const fn = onModalClose;
    onModalClose = null;
    state.openBookId = null;
    if (fn) fn();
    if (location.hash.startsWith("#/book/")) history.replaceState(null, "", "#/");
  });
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-close]")) closeModal();
  });


  // ───────────────────────── 導覽 ─────────────────────────

  function avatarHTML(u) {
    const initial = esc(String(u.name || u.email || "?").trim().charAt(0).toUpperCase());
    const img = u.picture ? `<img src="${esc(u.picture)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
    return `<span class="avatar">${initial}${img}</span>`;
  }

  function renderNav() {
    const { admin, user } = state.info;
    const cur = state.current;
    const link = (href, label, key) => `<a href="${href}" class="${cur === key ? "active" : ""}">${label}</a>`;
    let html = link("#/", "書庫", "library");
    if (user) html += link("#/mine", "我的借閱", "mine");
    if (admin) html += link("#/add", "掃碼建檔", "add") + link("#/loans", "借閱管理", "loans");
    html += link("#/help", "說明", "help");
    if (user) {
      html += `<button type="button" class="user-chip" id="logout" title="${esc(user.email)}">${avatarHTML(user)}<span>登出</span></button>`;
    } else if (admin) {
      html += `<button type="button" class="link" id="logout">登出</button>`;
    } else if (googleMode()) {
      html += `<a href="#/login" class="nav-cta">登入</a>`;
    } else {
      html += link("#/login", "管理", "login");
    }
    $("#nav").innerHTML = html;
    const lo = $("#logout");
    if (lo) lo.addEventListener("click", logout);
  }

  function router() {
    const [page, arg] = location.hash.replace(/^#\/?/, "").split("/");
    if (page !== "add") stopCamera();
    if ((page === "add" || page === "loans") && !state.info.admin) {
      location.hash = "#/login";
      return;
    }
    if (page === "mine" && !state.info.user) {
      location.hash = "#/login";
      return;
    }
    if (page === "book") {
      if (state.current !== "library") showLibrary();
      openBook(Number(arg));
    } else {
      if (dlg.open) closeModal();
      if (page === "add") showAdd();
      else if (page === "loans") showLoans();
      else if (page === "mine") showMine();
      else if (page === "login") showLogin();
      else if (page === "help") { if (showHelp(arg)) { renderNav(); return; } }
      else showLibrary();
      window.scrollTo(0, 0);
    }
    renderNav();
  }

  // ───────────────────────── 書庫首頁 ─────────────────────────

  // 首頁的藏書房插畫：顏色都用 style.css 的 --r-* 變數，深色模式會變成夜晚點燈的樣子
  function roomSVG() {
    const spines = ["--r-cream", "--r-teal", "--r-rose", "--r-aqua", "--r-ochre", "--r-cream", "--r-deep", "--r-aqua"];
    // 一排書：從 x 開始排到 end，底部對齊 y；寬、高、顏色用固定的序列，每次畫出來都一樣
    const row = (x, end, y, seed) => {
      let out = "";
      for (let i = seed; ; i++) {
        const w = 9 + ((i * 7) % 5) * 2;
        const h = 50 + ((i * 11) % 7) * 4;
        if (x + w > end) return out;
        out += `<g><rect x="${x}" y="${y - h}" width="${w}" height="${h}" rx="1.5" fill="var(${spines[(i * 3 + seed) % spines.length]})"/>
          <path d="M${x + 1.5} ${y - h + 9}h${w - 3}M${x + 1.5} ${y - 10}h${w - 3}" stroke="var(--r-gilt)" stroke-width="1.5"/>
          <rect x="${x + w - 2.5}" y="${y - h}" width="2.5" height="${h}" fill="#000" opacity=".12"/></g>`;
        x += w + 1;
      }
    };
    const pile = (x, y, sizes) => sizes.map(([w, dx, c], i) =>
      `<rect x="${x + dx}" y="${y - 9 * (i + 1)}" width="${w}" height="8.5" rx="1.5" fill="var(${c})"/><path d="M${x + dx + 6} ${y - 9 * (i + 1)}v8.5" stroke="var(--r-gilt)" stroke-width="1.5"/>`).join("");
    const bloom = (x, y, r, c) => `<g transform="translate(${x} ${y})" fill="var(${c})">${[0, 72, 144, 216, 288].map((a) =>
      `<ellipse cy="${-r * 0.55}" rx="${r * 0.5}" ry="${r * 0.62}" transform="rotate(${a})"/>`).join("")}<circle r="${r * 0.3}" fill="var(--r-ochre)"/></g>`;
    const leaf = (x, y, a, l) => `<path d="M0 0Q${l * 0.35} ${-l * 0.5} 0 ${-l}Q${-l * 0.35} ${-l * 0.5} 0 0" transform="translate(${x} ${y}) rotate(${a})" fill="var(--r-leaf)"/>`;
    return `<svg class="room" viewBox="0 0 640 480" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="r-glow"><stop offset="0" stop-color="var(--r-glow)" stop-opacity=".85"/><stop offset=".45" stop-color="var(--r-glow)" stop-opacity=".3"/><stop offset="1" stop-color="var(--r-glow)" stop-opacity="0"/></radialGradient>
        <linearGradient id="r-sky" x2="0" y2="1"><stop stop-color="var(--r-sky1)"/><stop offset="1" stop-color="var(--r-sky2)"/></linearGradient>
        <clipPath id="r-pane"><path d="M36 290V110a70 70 0 0 1 140 0v180z"/></clipPath>
      </defs>
      <g clip-path="url(#r-pane)">
        <path d="M30 30h152v270H30z" fill="url(#r-sky)"/>
        <circle cx="136" cy="96" r="17" fill="var(--r-sun)"/>
        <path d="M30 236q44-40 84-14t70-18v100H30z" fill="var(--r-hill1)"/>
        <path d="M30 266q50-26 92-6t62-8v60H30z" fill="var(--r-hill2)"/>
      </g>
      <path d="M36 290V110a70 70 0 0 1 140 0v180zM106 40v250M36 120h140M36 205h140" fill="none" stroke="var(--r-frame)" stroke-width="7"/>
      <path d="M20 288h172v12H20z" fill="var(--r-frame)"/><path d="M26 300h160v5H26z" fill="#000" opacity=".12"/>
      <path d="M8 30h196" stroke="var(--r-brass)" stroke-width="5" stroke-linecap="round"/>
      <path d="M12 32h44q2 120-18 190q-4 60-2 102H12z" fill="var(--r-drape)"/><path d="M200 32h-44q-2 120 18 190q4 60 2 102h24z" fill="var(--r-drape)"/>
      <path d="M26 34v288M42 34q0 110-14 186M186 34v288M170 34q0 110 14 186" fill="none" stroke="#000" stroke-opacity=".09" stroke-width="4"/>
      <path d="M12 216h26v8H12zM174 216h26v8h-26z" fill="var(--r-rose)"/>

      <path d="M98 262L84 214M100 262L108 198M102 262L128 222" stroke="var(--r-leaf)" stroke-width="2.5" fill="none"/>
      ${leaf(94, 246, -58, 26)}${leaf(106, 240, 62, 28)}${leaf(104, 222, -30, 22)}
      ${bloom(82, 210, 17, "--r-rose")}${bloom(109, 192, 19, "--r-cream")}${bloom(131, 218, 16, "--r-rose")}${bloom(104, 228, 12, "--r-blush")}
      <path d="M90 250h22q-3 8 3 18q4 20-14 20t-14-20q6-10 3-18z" fill="var(--r-deep)"/><path d="M93 268q0 12 6 16" stroke="#fff" stroke-opacity=".35" stroke-width="2.5" fill="none"/>

      <g><path d="M228 62h74v96h-74z" fill="var(--r-wood)"/><path d="M235 69h60v82h-60z" fill="var(--r-paper)"/>
        <path d="M265 140V100" stroke="var(--r-leaf)" stroke-width="2.5"/>${leaf(265, 132, -48, 24)}${leaf(265, 124, 48, 24)}${bloom(265, 94, 17, "--r-rose")}
        <path d="M314 88h44v56h-44z" fill="var(--r-wood)"/><path d="M320 94h32v44h-32z" fill="var(--r-paper)"/><path d="M320 126q10-16 18-6t14-4v22h-32z" fill="var(--r-teal)"/><circle cx="342" cy="106" r="4.5" fill="var(--r-ochre)"/></g>

      <ellipse cx="262" cy="456" rx="178" ry="15" fill="var(--r-rug)"/><ellipse cx="262" cy="456" rx="160" ry="11" fill="none" stroke="var(--r-cream)" stroke-width="2" stroke-dasharray="5 5"/>

      <path d="M142 384l-8 62M190 384l8 62" stroke="var(--r-wood-d)" stroke-width="5" stroke-linecap="round"/><rect x="130" y="376" width="72" height="9" rx="4" fill="var(--r-wood)"/>
      ${pile(136, 376, [[42, 0, "--r-teal"], [38, 3, "--r-cream"]])}
      <path d="M140 342h22q0 16-11 16t-11-16z" fill="var(--r-frame)"/><path d="M162 345q8 0 4 6t-7 2" stroke="var(--r-frame)" stroke-width="2.5" fill="none"/>
      <path d="M147 336q-4-6 0-11t0-11M155 336q-4-6 0-11" stroke="var(--r-frame)" stroke-width="2" fill="none" stroke-linecap="round" opacity=".75"/>

      <path d="M232 410l-5 38M346 410l5 38" stroke="var(--r-wood-d)" stroke-width="7" stroke-linecap="round"/>
      <path d="M226 400V266q0-64 63-64t63 64v134z" fill="var(--r-chair)"/><path d="M242 350v-80q0-50 47-50t47 50v80z" fill="var(--r-chair-l)"/>
      <g fill="var(--r-chair-d)"><circle cx="270" cy="254" r="3"/><circle cx="308" cy="254" r="3"/><circle cx="289" cy="276" r="3"/><circle cx="270" cy="298" r="3"/><circle cx="308" cy="298" r="3"/></g>
      <rect x="218" y="368" width="142" height="46" rx="8" fill="var(--r-chair-d)"/><rect x="240" y="346" width="98" height="30" rx="12" fill="var(--r-chair-l)"/>
      <rect x="208" y="312" width="36" height="102" rx="17" fill="var(--r-chair)"/><rect x="334" y="312" width="36" height="102" rx="17" fill="var(--r-chair)"/>
      <path d="M214 334q0-16 12-16t12 16M340 334q0-16 12-16t12 16" fill="none" stroke="var(--r-chair-l)" stroke-width="3"/>

      <g><ellipse cx="294" cy="333" rx="35" ry="17" fill="var(--r-cat)"/><path d="M298 317q22 0 28 14q-14 4-28-14z" fill="var(--r-ochre)"/>
        <path d="M254 326l1-15 9 7h7l9-7 1 15z" fill="var(--r-cat)"/><circle cx="267" cy="331" r="13.5" fill="var(--r-cat)"/><path d="M254 326l1-15 10 7q-3 8-11 8z" fill="var(--r-ochre)"/>
        <path d="M258 332q3 3 6 0M270 332q3 3 6 0M266 337h2" stroke="var(--r-wood-d)" stroke-width="1.8" fill="none" stroke-linecap="round"/>
        <path d="M326 338q0 13-22 12t-30-3" stroke="var(--r-ochre)" stroke-width="7" fill="none" stroke-linecap="round"/></g>

      <path d="M430 50h208v12H430z" fill="var(--r-wood-l)"/><path d="M436 62h196v384H436z" fill="var(--r-wood)"/><path d="M448 74h172v354H448z" fill="var(--r-back)"/>
      ${row(451, 566, 156, 3)}${pile(570, 156, [[44, 2, "--r-rose"], [40, 3, "--r-deep"], [34, 5, "--r-cream"]])}
      <path d="M580 129q-3-14 11-14t11 14z" fill="var(--r-brass)"/><circle cx="591" cy="113" r="3" fill="var(--r-brass)"/>
      ${row(496, 619, 244, 10)}<path d="M456 226h30l-4 18h-22z" fill="var(--r-rose)"/>${leaf(470, 227, -42, 32)}${leaf(471, 227, -10, 40)}${leaf(472, 227, 24, 36)}${leaf(474, 227, 58, 26)}
      ${row(451, 619, 332, 5)}
      ${row(451, 556, 428, 8)}<path d="M564 388h50v40h-50z" fill="var(--r-wood-l)"/><path d="M564 388h50v8h-50z" fill="#fff" opacity=".2"/><path d="M581 406h16" stroke="var(--r-wood-d)" stroke-width="4" stroke-linecap="round"/>
      <path d="M448 156h172v8H448zM448 244h172v8H448zM448 332h172v8H448zM436 428h196v18H436z" fill="var(--r-wood-l)"/>
      <path d="M448 164h172v7H448zM448 252h172v7H448zM448 340h172v7H448zM448 74h172v7H448z" fill="#000" opacity=".16"/>
      ${pile(548, 50, [[62, 0, "--r-deep"], [54, 4, "--r-rose"]])}
      <path d="M458 26h34l-5 24h-24z" fill="var(--r-frame)"/><path d="M470 28q-30 4-28 40M482 28q26 8 18 60" stroke="var(--r-leaf)" stroke-width="2.5" fill="none"/>
      ${leaf(474, 28, -20, 24)}${leaf(477, 28, 16, 26)}${leaf(452, 36, -120, 18)}${leaf(443, 52, 110, 18)}${leaf(442, 66, 190, 18)}${leaf(498, 44, 110, 18)}${leaf(502, 62, -110, 18)}${leaf(500, 84, 175, 20)}

      <path d="M396 160v286" stroke="var(--r-brass)" stroke-width="5"/><ellipse cx="396" cy="447" rx="24" ry="5" fill="var(--r-brass)"/>
      <circle class="room-glow" cx="396" cy="168" r="190" fill="url(#r-glow)"/>
      <path d="M364 166l14-56h36l14 56z" fill="var(--r-shade)"/><path d="M364 166h64" stroke="var(--r-brass)" stroke-width="3"/><path d="M412 168v22" stroke="var(--r-brass)" stroke-width="2"/><circle cx="412" cy="192" r="3" fill="var(--r-brass)"/>
    </svg>`;
  }

  function showLibrary() {
    state.current = "library";
    view.innerHTML = `
      <section class="hero">
        <div class="hero-text">
          <h1>${esc(CFG.libraryName)}</h1>
          <p class="hero-sub">${esc(CFG.tagline || "看到想讀的書，登記一下就能借回去。")}</p>
          <label class="hero-search">
            <span class="search-icon" aria-hidden="true"></span>
            <input id="q" type="search" placeholder="搜尋書名、作者、ISBN、標籤" value="${esc(state.q)}" enterkeyhint="search" autocomplete="off" aria-label="搜尋">
          </label>
          <div class="stats" id="stats"></div>
        </div>
        ${roomSVG()}
      </section>
      <div id="home-rows"></div>
      <section class="all-books" id="all-books">
        <div class="section-head">
          <h2 id="all-title">全部藏書</h2>
          <div class="section-tools">
            <select id="sort" aria-label="排序">
              <option value="new">最新加入</option>
              <option value="title">依書名</option>
              <option value="author">依作者</option>
              <option value="popular">最常被借</option>
            </select>
            <div class="seg" id="view-toggle" role="group" aria-label="顯示方式">
              <button type="button" data-view="grid">書架</button>
              <button type="button" data-view="list">清單</button>
            </div>
          </div>
        </div>
        <div class="chips" id="chips"></div>
        <div class="tag-cloud" id="tags"></div>
        <div id="grid" class="grid"></div>
      </section>`;
    $("#q").addEventListener("input", (e) => {
      state.q = e.target.value;
      renderGrid();
    });
    $("#sort").value = state.sort;
    $("#sort").addEventListener("change", (e) => {
      state.sort = e.target.value;
      renderGrid();
    });
    $("#view-toggle").addEventListener("click", (e) => {
      const b = e.target.closest("[data-view]");
      if (!b) return;
      state.view = b.dataset.view;
      localStorage.setItem(LS.view, state.view);
      renderGrid();
    });
    $("#chips").addEventListener("click", (e) => {
      const b = e.target.closest("[data-f]");
      if (b) {
        state.filter = b.dataset.f;
        renderGrid();
      }
    });
    $("#tags").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tag]");
      if (!b) return;
      state.tag = state.tag === b.dataset.tag ? "" : b.dataset.tag;
      renderGrid();
    });
    if (state.booksLoaded) {
      renderAll();
      if (state.booksStale) refreshBooks();
    } else {
      renderHero();
      $("#grid").innerHTML = Array.from({ length: 10 }, () => `<div class="card skeleton"><div class="cover"></div><div class="card-body"><div class="bar"></div><div class="bar short"></div></div></div>`).join("");
      refreshBooks();
    }
  }

  async function refreshBooks() {
    try {
      await loadBooks();
      state.booksError = "";
    } catch (e) {
      state.booksError = /^(LOGIN_REQUIRED|AUTH_)/.test(e.code || "") ? "login" : e.message;
    }
    if (state.current === "library") renderAll();
  }

  function renderAll() {
    renderHero();
    renderGrid();
  }

  function renderHero() {
    const stats = $("#stats");
    if (!stats) return;
    const books = state.books;
    if (!state.booksLoaded) {
      stats.innerHTML = "";
      return;
    }
    const avail = books.filter((b) => !b.loan && b.lendable).length;
    const authors = new Set(books.flatMap((b) => splitList(b.authors)));
    const tags = new Set(books.flatMap((b) => splitList(b.tags)));
    stats.innerHTML = [[books.length, "本藏書"], [avail, "本可借"], [authors.size, "位作者"], [tags.size, "個主題"]]
      .map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join("");
  }

  function renderRows() {
    const box = $("#home-rows");
    if (!box) return;
    const browsing = !state.q.trim() && !state.tag && state.filter === "all";
    if (!browsing || state.books.length < 6) {
      box.innerHTML = "";
      return;
    }
    const latest = state.books.slice(0, 12);
    const day = state.books.map(shelvedOn).sort().pop();
    const added = state.books.filter((b) => shelvedOn(b) === day).length;
    const popular = state.books
      .filter((b) => b.borrow_count > 0)
      .sort((a, b) => b.borrow_count - a.borrow_count)
      .slice(0, 10);
    box.innerHTML =
      rowHTML("最新上架", day ? `最近一次上架：${day}，共 ${added} 本` : "剛加入書庫的書", latest, false, true) +
      (popular.length >= 3 ? rowHTML("熱門借閱", "大家最常借的書", popular, true) : "");
  }

  function rowHTML(title, sub, books, ranked, dated) {
    return `<section class="row-section">
        <div class="section-head"><div><h2>${title}</h2><p class="muted small">${sub}</p></div></div>
        <div class="h-scroll">${books.map((b, i) => miniCardHTML(b, ranked ? i + 1 : 0, dated)).join("")}</div>
      </section>`;
  }

  function miniCardHTML(b, rank, dated) {
    const st = statusOf(b);
    const meta = rank ? `借過 ${b.borrow_count} 次` : dated && shelvedOn(b) ? `${shortDate(shelvedOn(b))} 上架` : esc(splitList(b.authors)[0] || "");
    return `<a class="mini-card" href="#/book/${b.id}">
        <div class="mini-cover">${rank ? `<span class="rank">${rank}</span>` : ""}${coverHTML(b, { ribbon: true })}</div>
        <div class="mini-title">${esc(b.title)}</div>
        <div class="mini-meta">${meta}${st.cls !== "ok" ? ` <span class="badge ${st.cls}">${st.text}</span>` : ""}</div>
      </a>`;
  }

  function renderGrid() {
    const grid = $("#grid");
    if (!grid) return;
    $(".hero").classList.toggle("searching", !!state.q.trim());   // 手機搜尋時收起插畫，結果才看得到
    renderRows();
    if (state.booksError === "login") {
      grid.className = "";
      grid.innerHTML = `<div class="signin-box"><h3>請先登入</h3><p class="muted">這個書庫限${domainText()}的同仁瀏覽，請用 Google 帳號登入。</p>${signInSlotHTML()}</div>`;
      mountSignIn(grid);
      return;
    }
    if (state.booksError) {
      grid.className = "";
      grid.innerHTML = `<p class="error">載入失敗：${esc(state.booksError)}</p>`;
      return;
    }
    const admin = state.info.admin;
    const terms = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const searched = state.books.filter((b) => {
      if (state.tag && !splitList(b.tags).includes(state.tag)) return false;
      const hay = [b.title, b.subtitle, b.authors, b.publisher, b.isbn, b.tags, admin ? b.location : ""].join(" ").toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    const groups = {
      all: ["全部", searched],
      available: ["可借閱", searched.filter((b) => !b.loan && b.lendable)],
      out: ["借出中", searched.filter((b) => b.loan)],
    };
    if (admin) groups.overdue = ["逾期", searched.filter((b) => b.loan && b.loan.overdue)];
    if (!groups[state.filter]) state.filter = "all";
    $("#chips").innerHTML = Object.entries(groups)
      .map(([k, [label, list]]) => `<button type="button" data-f="${k}" class="chip ${state.filter === k ? "active" : ""} ${k === "overdue" && list.length ? "warn" : ""}">${label} <span>${list.length}</span></button>`)
      .join("");

    const tagCounts = {};
    state.books.forEach((b) => splitList(b.tags).forEach((t) => (tagCounts[t] = (tagCounts[t] || 0) + 1)));
    const tagList = Object.entries(tagCounts).sort((a, b) => b[1] - a[1] || coll.compare(a[0], b[0])).slice(0, 30);
    $("#tags").innerHTML = tagList
      .map(([t, n]) => `<button type="button" class="tag ${state.tag === t ? "active" : ""}" data-tag="${esc(t)}">#${esc(t)} <span>${n}</span></button>`)
      .join("");

    $("#all-title").textContent = state.tag ? `#${state.tag}` : terms.length ? "搜尋結果" : "全部藏書";
    document.querySelectorAll("#view-toggle button").forEach((b) => b.classList.toggle("active", b.dataset.view === state.view));
    const hasCounts = state.books.some((b) => b.borrow_count !== undefined);
    $("#sort").querySelector('[value="popular"]').hidden = !hasCounts;

    const list = groups[state.filter][1].slice();
    if (state.sort === "title") list.sort((a, b) => coll.compare(a.title, b.title));
    else if (state.sort === "author") list.sort((a, b) => coll.compare(a.authors || "\uffff", b.authors || "\uffff"));
    else if (state.sort === "popular") list.sort((a, b) => (b.borrow_count || 0) - (a.borrow_count || 0));

    if (!list.length) {
      let msg = "沒有符合的書。";
      if (!state.books.length) msg = admin ? `書庫還是空的，到 <a href="#/add">掃碼建檔</a> 開始加書吧！` : "書庫還是空的。";
      else if (state.tag || terms.length) msg += ` <button type="button" class="link" id="clear-filters">清除篩選</button>`;
      grid.className = "grid";
      grid.innerHTML = `<p class="empty">${msg}</p>`;
      const c = $("#clear-filters");
      if (c) c.addEventListener("click", () => {
        state.q = "";
        state.tag = "";
        state.filter = "all";
        $("#q").value = "";
        renderGrid();
      });
      return;
    }
    if (state.view === "list") {
      grid.className = "book-list";
      grid.innerHTML = list.map(listRowHTML).join("");
    } else {
      grid.className = "grid";
      grid.innerHTML = list.map(cardHTML).join("");
    }
  }

  function cardHTML(b) {
    const st = statusOf(b);
    return `<a class="card" href="#/book/${b.id}">${coverHTML(b, { ribbon: true })}<div class="card-body"><div class="card-title">${esc(b.title)}</div><div class="card-author">${esc(b.authors || "")}</div><span class="badge ${st.cls}">${st.text}</span></div></a>`;
  }

  function listRowHTML(b) {
    const st = statusOf(b);
    const meta = [b.authors, b.publisher, String(b.published || "").slice(0, 4)].filter(Boolean).join("・");
    const day = shelvedOn(b);
    const tags = splitList(b.tags);
    return `<a class="list-row" href="#/book/${b.id}">
        <div class="thumb">${coverHTML(b)}</div>
        <div class="list-main">
          <div class="list-title">${esc(b.title)}${isNew(b) ? ` <span class="new-tag">新上架</span>` : ""}</div>
          <div class="muted small">${esc(meta)}${day ? `<span class="list-date">${day} 上架</span>` : ""}</div>
          ${tags.length ? `<div class="list-tags">${tags.map((t) => `<span>#${esc(t)}</span>`).join("")}</div>` : ""}
        </div>
        <span class="badge ${st.cls}">${st.text}</span>
      </a>`;
  }

  // ───────────────────────── 單本書 ─────────────────────────

  let openSeq = 0;
  async function openBook(id) {
    const seq = ++openSeq;
    state.openBookId = id;
    const listed = state.books.find((b) => b.id === id);
    const key = "get" + JSON.stringify({ id });
    // 沒看過這本書：先用書單裡的資料畫出來（可以直接借），簡介和借書卡等後端回來再補
    let shown = false;
    if (!memo.has(key)) {
      if (listed) {
        renderBook(listed, undefined);
        shown = true;
      } else openModal(`<p class="muted pad">載入中…</p>`, { wide: true });
    }
    try {
      await cachedCall("get", { id }, (r) => {
        if (seq !== openSeq || !dlg.open) return;
        renderBook(r.book, r.loans, { update: shown });
        shown = true;
      });
    } catch (e) {
      if (seq !== openSeq) return;
      if (/^(LOGIN_REQUIRED|AUTH_)/.test(e.code || "")) {
        openModal(`<button type="button" class="modal-x" data-close aria-label="關閉">×</button><div class="signin-box"><h3>請先登入</h3><p class="muted">請用${domainText()}的 Google 帳號登入。</p>${signInSlotHTML()}</div>`);
        mountSignIn($("#modal-body"));
        return;
      }
      openModal(`<p class="error pad">${esc(e.message)}</p><div class="form-actions"><button type="button" data-close>關閉</button></div>`);
    }
  }

  const cssUrl = (u) => esc(String(u).replace(/["'\\()\s]/g, (c) => encodeURIComponent(c)));

  function bookHTML(b, loans, loading) {
    const admin = state.info.admin;
    const st = statusOf(b);
    const rows = [
      ["出版社", b.publisher], ["出版日期", b.published], ["頁數", b.pages],
      ["ISBN", b.isbn], ["語言", langLabel(b)], ["上架日期", shelvedOn(b)],
    ];
    if (b.borrow_count) rows.push(["借閱次數", `${b.borrow_count} 次`]);
    if (admin) rows.push(["擺放位置", b.location], ["備註", b.notes]);
    const meta = rows.filter(([, v]) => v).map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("");
    const tags = splitList(b.tags);
    const heroStyle = b.cover ? `--cover:url(&quot;${cssUrl(b.cover)}&quot;)` : `--h:${hue(b.title || "")}`;
    const desc = b.description || "";
    return `
      <button type="button" class="modal-x" data-close aria-label="關閉">×</button>
      <div class="detail-hero ${b.cover ? "has-cover" : ""}" style="${heroStyle}">
        <div class="detail">
          <div class="detail-cover">${coverHTML(b)}</div>
          <div class="detail-info">
            <h2>${esc(b.title)}</h2>
            ${b.subtitle ? `<p class="subtitle">${esc(b.subtitle)}</p>` : ""}
            ${b.authors ? `<p class="detail-author">${esc(b.authors)}</p>` : ""}
            <div class="detail-tags"><span class="badge ${st.cls}">${st.text}</span>${tags.map((t) => `<button type="button" class="tag" data-tag="${esc(t)}">#${esc(t)}</button>`).join("")}</div>
          </div>
        </div>
      </div>
      ${meta ? `<dl class="meta-grid">${meta}</dl>` : ""}
      ${desc ? `<details class="desc" ${desc.length < 280 ? "open" : ""}><summary>內容簡介</summary><p>${esc(desc)}</p></details>` : ""}
      <div class="loan-box" id="loan-box">${loading ? `<p class="muted">載入中…</p>` : loanBoxHTML(b)}</div>
      ${!loading && loans ? libraryCardHTML(b, loans) : !loading && loans === undefined ? `<p class="muted small card-loading">借書卡載入中…</p>` : ""}
      ${admin && !loading ? adminBoxHTML() : ""}
      ${relatedHTML(b)}`;
  }

  function relatedHTML(b) {
    const authors = splitList(b.authors);
    const tags = splitList(b.tags);
    const scored = state.books
      .filter((x) => x.id !== b.id)
      .map((x) => {
        let s = 0;
        splitList(x.authors).forEach((a) => { if (authors.includes(a)) s += 3; });
        splitList(x.tags).forEach((t) => { if (tags.includes(t)) s += 1; });
        return [s, x];
      })
      .filter(([s]) => s > 0)
      .sort((p, q) => q[0] - p[0])
      .slice(0, 10)
      .map(([, x]) => x);
    if (!scored.length) return "";
    return `<section class="related"><h3>你可能也會喜歡</h3><div class="h-scroll compact">${scored.map((x) => miniCardHTML(x, 0)).join("")}</div></section>`;
  }

  function borrowFormHTML(fields, title, note = "") {
    return `<form class="borrow-form" id="borrow-form">
        <h3>${title}</h3>${note}
        <div class="form-grid">${fields}
          <label>預計歸還日<input name="due_date" type="date" min="${today()}" max="${isoDate(365)}" value="${isoDate(state.info.loanDays || 30)}"></label>
          <label>備註<input name="note" maxlength="200" placeholder="選填"></label>
        </div>
        ${CFG.pickupNote ? `<p class="pickup-note">${esc(CFG.pickupNote)}</p>` : ""}
        <button type="submit" class="primary">確認借閱</button>
      </form>`;
  }

  function loanBoxHTML(b) {
    const { admin, user } = state.info;
    const g = googleMode();
    if (b.loan) {
      const l = b.loan;
      if (admin) {
        return `<div class="loan-current ${l.overdue ? "overdue" : ""}">
            <div><strong>借給 ${esc(l.borrower)}</strong>${l.contact ? `<span class="muted">・${esc(l.contact)}</span>` : ""}</div>
            <div class="muted">${loanAge(l) ? `<span class="loan-days">${loanAge(l)}</span>` : ""}${esc(l.borrowed_at)} 借出・應還 ${esc(l.due_date)}${l.overdue ? `<b class="warn-text">（已逾期）</b>` : ""}</div>
            ${l.note ? `<div class="muted">備註：${esc(l.note)}</div>` : ""}
          </div>
          <div class="row">
            <button type="button" class="primary" data-act="return" data-id="${l.id}">登記歸還</button>
            <button type="button" data-act="extend" data-id="${l.id}" data-due="${esc(l.due_date)}">延後 14 天</button>
          </div>`;
      }
      if (l.mine) {
        const selfReturn = !state.info.auth || state.info.auth.selfReturn !== false;
        return `<div class="loan-current mine ${l.overdue ? "overdue" : ""}">
            <div><strong>這本書在你手上</strong></div>
            <div class="muted">${loanAge(l) ? `<span class="loan-days">${loanAge(l)}</span>` : ""}${esc(l.borrowed_at)} 借出・請在 <b>${esc(l.due_date)}</b> 前歸還${l.overdue ? `<b class="warn-text">（已逾期）</b>` : ""}</div>
          </div>
          ${selfReturn ? `<div class="row"><button type="button" class="primary" data-act="return-mine" data-id="${l.id}">我已歸還</button></div>` : `<p class="muted small">還書時請把書交給管理員登記。</p>`}`;
      }
      const n = daysSince(l.borrowed_at);
      const when = n == null ? "目前借出中" : n === 0 ? "今天剛借出" : `已借出 <b>${n}</b> 天`;
      return `<p class="notice">這本書${when}，${l.overdue ? `原定 <b>${esc(l.due_date)}</b> 歸還，目前還沒還回來。` : `預計 <b>${esc(l.due_date)}</b> 歸還。`}</p>`;
    }
    if (!b.lendable) return `<p class="notice">這本書不開放外借。</p>`;
    if (g && !user && !admin) {
      return `<div class="signin-box"><h3>想借這本書？</h3><p class="muted">請先用${domainText()}的 Google 帳號登入，登入後就能直接借閱。</p>${signInSlotHTML()}</div>`;
    }
    if (g && !admin) {
      return borrowFormHTML("", "借這本書", `<p class="muted small">借閱人：<b>${esc(user.name)}</b>（${esc(user.email)}）</p>`);
    }
    if (admin) {
      const self = g && user;
      return borrowFormHTML(
        `<label>借閱人${self ? "" : " *"}<input name="borrower" maxlength="50" ${self ? `placeholder="留空＝借給自己（${esc(user.name)}）"` : "required"}></label>
         <label>聯絡方式<input name="contact" maxlength="100" placeholder="Email 或電話"></label>`,
        "登記借出"
      );
    }
    let me = {};
    try { me = JSON.parse(localStorage.getItem(LS.me)) || {}; } catch { me = {}; }
    return borrowFormHTML(
      `<label>你的名字 *<input name="borrower" required maxlength="50" autocomplete="name" value="${esc(me.borrower || "")}"></label>
       <label>聯絡方式<input name="contact" maxlength="100" placeholder="電話、LINE ID 或 Email" value="${esc(me.contact || "")}"></label>`,
      "我想借這本書"
    );
  }

  // 借書卡：像書後口袋裡的那張卡，由舊到新一行一行往下蓋章
  function libraryCardHTML(b, loans) {
    const admin = state.info.admin;
    const stamp = (d) => esc(String(d || "").slice(0, 10).replace(/-/g, "."));
    const kept = (l) => {
      if (!l.returned_at) {
        const n = daysSince(l.borrowed_at);
        return `<span class="${l.overdue ? "overdue-text" : "out-text"}">${l.overdue ? "逾期中" : "借出中"}${n ? `・${n} 天` : ""}</span>`;
      }
      const a = daysSince(l.borrowed_at), z = daysSince(l.returned_at);
      return a == null || z == null ? "" : `${Math.max(0, a - z)} 天`;
    };
    const rows = [...loans].sort((p, q) => String(p.borrowed_at).localeCompare(String(q.borrowed_at)) || p.id - q.id);
    const showWho = admin || rows.some((l) => l.borrower_alias || l.mine);
    const lines = rows.map((l) => `<tr class="${l.mine ? "me" : ""}">
        <td class="stamp">${stamp(l.borrowed_at)}${!admin && l.mine ? `<span class="card-me">你</span>` : ""}</td>
        ${showWho ? `<td class="who">${admin ? esc(l.borrower || "") : l.mine ? "" : esc(l.borrower_alias || "")}</td>` : ""}
        <td class="stamp ret">${l.returned_at ? stamp(l.returned_at) : ""}</td>
        <td class="kept">${kept(l)}</td>
      </tr>`);
    const blank = `<tr class="blank">${"<td></td>".repeat(showWho ? 4 : 3)}</tr>`;
    while (lines.length < Math.max(5, rows.length + 1)) lines.push(blank);
    return `<section class="lib-card" aria-label="借書卡">
        <header class="lib-card-head"><span class="lib-card-name">借書卡</span><span class="lib-card-no">No. ${String(b.id).padStart(4, "0")}</span></header>
        <div class="lib-card-title">${esc(b.title)}${b.authors ? `<span>${esc(splitList(b.authors)[0])}</span>` : ""}</div>
        <table>
          <thead><tr><th>借出</th>${showWho ? "<th>借閱人</th>" : ""}<th>歸還</th><th>借期</th></tr></thead>
          <tbody>${lines.join("")}</tbody>
        </table>
        <p class="lib-card-foot">${rows.length ? `共借出 ${rows.length} 次` : "還沒有人借過這本書，來當第一個吧。"}${admin || !rows.length ? "" : "・借閱人顯示的是化名，真實姓名只有管理員看得到"}</p>
      </section>`;
  }

  function adminBoxHTML() {
    return `<div class="admin-box">
        <div class="row">
          <button type="button" data-act="edit">編輯資料</button>
          <button type="button" class="danger" data-act="delete">刪除這本書</button>
        </div>
      </div>`;
  }

  // update：畫面上已經有這本書（例如先用書單資料畫的），更新時保留捲動位置；
  // 借閱狀態沒變的話，借書區塊整個保留，正在填的表單不會被清掉
  function renderBook(b, loans, { update = false } = {}) {
    const loanSig = JSON.stringify([b.id, b.loan, b.lendable]);
    const oldBox = update ? $("#loan-box") : null;
    const keepBox = oldBox && oldBox.dataset.sig === loanSig ? oldBox : null;
    const scroll = update ? $("#modal-body").scrollTop : 0;
    const body = openModal(bookHTML(b, loans, false), { wide: true });
    if (update) body.scrollTop = scroll;
    if (keepBox) {
      $("#loan-box", body).replaceWith(keepBox);
    }
    $("#loan-box", body).dataset.sig = loanSig;
    if (!keepBox) mountSignIn(body);
    const form = keepBox ? null : $("#borrow-form", body);
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = Object.fromEntries(new FormData(form));
        const btn = form.querySelector("button[type=submit]");
        btn.disabled = true;
        btn.textContent = "登記中…";
        try {
          const r = await call("borrow", { id: b.id, ...fd });
          if (!googleMode() && !state.info.admin) {
            localStorage.setItem(LS.me, JSON.stringify({ borrower: fd.borrower, contact: fd.contact }));
          }
          await loadBooks().catch(() => {});
          renderAll();
          if (state.info.admin) {
            toast("已登記借出");
            openBook(b.id);
          } else {
            const badge = $(".detail-info .badge", body);
            if (badge) { badge.className = state.info.user ? "badge mine" : "badge out"; badge.textContent = state.info.user ? "你借的・今天" : "今天借出"; }
            $("#loan-box", body).innerHTML = `<div class="success-box"><div class="big-check">✓</div><p><b>借閱登記完成！</b></p><p>請在 <b>${esc(r.loan.due_date)}</b> 前歸還《${esc(b.title)}》。</p>${CFG.pickupNote ? `<p class="pickup-note">${esc(CFG.pickupNote)}</p>` : ""}${state.info.user ? `<p class="small"><a href="#/mine">查看我的借閱</a></p>` : ""}</div>`;
          }
        } catch (err) {
          toast(err.message, "error");
          btn.disabled = false;
          btn.textContent = "確認借閱";
        }
      });
    }
    body.onclick = async (e) => {
      const tagBtn = e.target.closest("[data-tag]");
      if (tagBtn) {
        state.tag = tagBtn.dataset.tag;
        state.q = "";
        state.filter = "all";
        closeModal();
        if (state.current === "library") {
          $("#q").value = "";
          renderGrid();
          $("#all-books").scrollIntoView({ behavior: "smooth" });
        }
        return;
      }
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === "edit") {
        openBookForm(b, { onSaved: (saved) => openBook(saved.id) });
      } else if (act === "delete") {
        if (!confirm(`確定要刪除《${b.title}》嗎？\n（借閱紀錄會保留在試算表中）`)) return;
        await withBusy(btn, async () => {
          await call("remove", { id: b.id });
          state.books = state.books.filter((x) => x.id !== b.id);
          closeModal();
          renderAll();
          toast("已刪除");
        });
      } else if (act === "return" || act === "return-mine") {
        await withBusy(btn, async () => {
          await call(act === "return" ? "returnLoan" : "returnMine", { id: Number(btn.dataset.id) });
          toast("已登記歸還，謝謝！");
          await loadBooks().catch(() => {});
          renderAll();
          openBook(b.id);
        });
      } else if (act === "extend") {
        await withBusy(btn, async () => {
          const base = btn.dataset.due && btn.dataset.due > today() ? btn.dataset.due : today();
          await call("updateLoan", { id: Number(btn.dataset.id), due_date: isoDate(14, base) });
          toast("已延後 14 天");
          await loadBooks().catch(() => {});
          renderAll();
          openBook(b.id);
        });
      }
    };
  }

  async function withBusy(btn, fn) {
    btn.disabled = true;
    try {
      await fn();
    } catch (e) {
      toast(e.message, "error");
    } finally {
      btn.disabled = false;
    }
  }

  // ───────────────────────── 新增／編輯表單 ─────────────────────────

  const FORM_FIELDS = [
    ["title", "書名", { required: true, full: true }],
    ["subtitle", "副標題", { full: true }],
    ["authors", "作者", { placeholder: "多位作者用「、」分隔" }],
    ["publisher", "出版社"],
    ["published", "出版日期", { placeholder: "例如 2019-05" }],
    ["pages", "頁數", { type: "number", inputmode: "numeric" }],
    ["isbn", "ISBN", { inputmode: "numeric", lookup: true }],
    ["language", "語言", { placeholder: "例如 zh-TW、en、ja" }],
    ["tags", "標籤", { placeholder: "用逗號分隔，例如 小說, 日本文學" }],
    ["location", "擺放位置", { placeholder: "例如 客廳書櫃 A3" }],
    ["cover", "封面圖片網址", { full: true, type: "url", placeholder: "https://…" }],
  ];

  function openBookForm(initial, { onSaved, onCancel } = {}) {
    const editing = !!initial.id;
    const v = (k) => esc(initial[k] ?? "");
    const fields = FORM_FIELDS.map(([k, label, o = {}]) => {
      const input = `<input name="${k}" type="${o.type || "text"}" value="${v(k)}" ${o.required ? "required" : ""} ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ""} ${o.inputmode ? `inputmode="${o.inputmode}"` : ""} autocomplete="off">`;
      const control = o.lookup ? `<div class="input-row">${input}<button type="button" data-act="lookup">查書目</button></div>` : input;
      return `<label class="${o.full ? "full" : ""}">${label}${o.required ? " *" : ""}${control}</label>`;
    }).join("");
    const body = openModal(
      `<button type="button" class="modal-x" data-close aria-label="關閉">×</button>
      <form id="book-form" class="book-form">
        <h2>${editing ? "編輯書籍" : "新增書籍"}</h2>
        <div class="form-top">
          <div class="form-cover" id="form-cover">${coverHTML(initial)}</div>
          <div class="form-grid">${fields}</div>
        </div>
        <label class="full">內容簡介<textarea name="description" rows="4">${v("description")}</textarea></label>
        <label class="full">備註（只有你看得到）<textarea name="notes" rows="2">${v("notes")}</textarea></label>
        <label class="check"><input type="checkbox" name="lendable" ${initial.lendable === false ? "" : "checked"}> 開放外借</label>
        <div class="form-actions">
          <button type="button" data-close>取消</button>
          <button type="submit" class="primary">${editing ? "儲存變更" : "加入書庫"}</button>
        </div>
      </form>`,
      { wide: true, onClose: () => { if (!saved && onCancel) onCancel(); } }
    );
    let saved = false;
    const form = $("#book-form", body);
    const refreshCover = () => {
      $("#form-cover", body).innerHTML = coverHTML({ title: form.title.value, authors: form.authors.value, cover: form.cover.value });
    };
    form.cover.addEventListener("change", refreshCover);
    form.title.addEventListener("change", refreshCover);
    body.onclick = async (e) => {
      const btn = e.target.closest("[data-act=lookup]");
      if (!btn) return;
      const isbn = normalizeIsbn(form.isbn.value);
      if (!isbn) return toast("ISBN 格式不正確", "error");
      await withBusy(btn, async () => {
        const meta = await lookupMeta(isbn);
        if (!meta) return toast("查不到這個 ISBN 的書目", "error");
        let filled = 0;
        for (const [k, val] of Object.entries(meta)) {
          const el = form.elements[k];
          // 空白欄位補上；原本是英文簡介、查到中文簡介時也換掉
          if (el && val && (!el.value || (k === "description" && !hasCJK(el.value) && hasCJK(val)))) {
            el.value = val;
            filled++;
          }
        }
        form.isbn.value = isbn;
        refreshCover();
        toast(filled ? `已補上 ${filled} 個欄位` : "欄位都已經有資料了");
      });
    };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const book = {};
      [...FORM_FIELDS.map((f) => f[0]), "description", "notes"].forEach((k) => (book[k] = String(fd.get(k) || "").trim()));
      book.lendable = form.lendable.checked;
      const btn = form.querySelector("button[type=submit]");
      btn.disabled = true;
      try {
        const r = editing ? await call("update", { id: initial.id, book }) : await call("add", { book });
        saved = true;
        const i = state.books.findIndex((x) => x.id === r.book.id);
        if (i >= 0) state.books[i] = { ...state.books[i], ...r.book };
        else state.books.unshift(r.book);
        if (state.current === "library") renderAll();
        toast(editing ? "已儲存" : `已加入《${r.book.title}》`);
        if (onSaved) onSaved(r.book);
        else closeModal();
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
      }
    });
    setTimeout(() => (editing ? null : form.title.value ? null : form.title.focus()), 50);
  }

  // ───────────────────────── ISBN 與書目查詢 ─────────────────────────

  function ean13Check(d12) {
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(d12[i]) * (i % 2 ? 3 : 1);
    return String((10 - (sum % 10)) % 10);
  }
  function normalizeIsbn(raw) {
    const s = String(raw || "").replace(/[^0-9Xx]/g, "").toUpperCase();
    if (/^97[89]\d{10}$/.test(s) && ean13Check(s.slice(0, 12)) === s[12]) return s;
    if (/^\d{9}[\dX]$/.test(s)) {
      let sum = 0;
      for (let i = 0; i < 10; i++) sum += (10 - i) * (s[i] === "X" ? 10 : Number(s[i]));
      if (sum % 11 === 0) {
        const core = "978" + s.slice(0, 9);
        return core + ean13Check(core);
      }
    }
    return null;
  }
  const hasCJK = (s) => /[\u3400-\u9fff\uf900-\ufaff]/.test(String(s || ""));
  const isTaiwanIsbn = (isbn) => /^978(957|986|626)/.test(String(isbn || ""));
  const LANG_NAMES = { "zh-tw": "中文（繁體）", "zh-hant": "中文（繁體）", "zh-cn": "中文（簡體）", "zh-hans": "中文（簡體）", zh: "中文", en: "英文", ja: "日文", ko: "韓文", fr: "法文", de: "德文", es: "西班牙文" };
  // Google Books 常把台灣出版的書標成 zh-CN，台灣的 ISBN 一律當繁體中文
  function langLabel(b) {
    const l = String(b.language || "").trim();
    if (!l) return "";
    if (/^zh/i.test(l) && isTaiwanIsbn(b.isbn)) return "中文（繁體）";
    return LANG_NAMES[l.toLowerCase()] || l;
  }

  function isbn10to13(s) {
    s = String(s || "").replace(/[^0-9Xx]/g, "");
    if (s.length !== 10) return s;
    const core = "978" + s.slice(0, 9);
    return core + ean13Check(core);
  }

  async function fetchJSON(url, ms = 9000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  function mapGoogle(v, isbn) {
    const img = v.imageLinks || {};
    const cover = (img.thumbnail || img.smallThumbnail || "").replace(/^http:/, "https:").replace("&edge=curl", "");
    return {
      isbn, title: v.title || "", subtitle: v.subtitle || "", authors: (v.authors || []).join("、"),
      publisher: v.publisher || "", published: v.publishedDate || "", pages: v.pageCount || "",
      language: v.language || "", description: v.description || "", cover,
    };
  }
  let quotaWarned = false;
  async function fromGoogle(isbn) {
    const key = CFG.googleBooksApiKey ? `&key=${encodeURIComponent(CFG.googleBooksApiKey)}` : "";
    for (const q of [`isbn:${isbn}`, isbn]) {
      let r;
      try {
        r = await fetchJSON(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=10${key}`);
      } catch (e) {
        if (/HTTP (429|403)/.test(e.message) && !quotaWarned) {
          quotaWarned = true;
          toast(CFG.googleBooksApiKey ? "Google Books 金鑰無效或額度用完，只能用 Open Library 查詢" : "Google Books 需要 API 金鑰才能穩定查詢（設定方式見 README），目前只用 Open Library", "error");
        }
        throw e;
      }
      const items = r.items || [];
      const hit = items.find((it) =>
        ((it.volumeInfo && it.volumeInfo.industryIdentifiers) || []).some((x) => isbn10to13(x.identifier) === isbn)
      );
      const pick = hit || (q.startsWith("isbn:") && items.length === 1 ? items[0] : null);
      if (pick) return { ...mapGoogle(pick.volumeInfo, isbn), gid: pick.id };
    }
    return null;
  }
  async function fromOpenLibrary(isbn) {
    const r = await fetchJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
    const b = r[`ISBN:${isbn}`];
    if (!b) return null;
    return {
      isbn, title: b.title || "", subtitle: b.subtitle || "",
      authors: (b.authors || []).map((a) => a.name).join("、"),
      publisher: (b.publishers || []).map((p) => p.name).join("、"),
      published: b.publish_date || "", pages: b.number_of_pages || "",
      cover: (b.cover && (b.cover.medium || b.cover.large)) || "",
    };
  }
  // 書目以中文為優先：中文書的書名、作者、出版社優先採用有中文字的資料；
  // Open Library 給的拼音（例如 Jingyi Liu、Yuan zhao）寧可留白，不要填進去
  async function lookupMeta(isbn) {
    const [google, ol] = await Promise.all([fromGoogle(isbn).catch(() => null), fromOpenLibrary(isbn).catch(() => null)]);
    const results = [google, ol].filter(Boolean);
    if (!results.length) return null;
    const zh = /^978(957|986|626)|^9787/.test(isbn) || results.some((r) => hasCJK(r.title));
    const merged = {};
    const keys = new Set(results.flatMap((r) => Object.keys(r)));
    for (const k of keys) {
      const vals = results.map((r) => r[k]).filter((v) => v !== "" && v != null);
      if (!vals.length) continue;
      if (zh && ["title", "subtitle", "authors", "publisher"].includes(k)) {
        // 有中文的優先；都沒有中文時，只接受 Google 的（翻譯書的原文作者名），不用 Open Library 的拼音
        merged[k] = vals.find(hasCJK) || (google && google[k]) || (k === "title" ? vals[0] : "");
      } else {
        merged[k] = vals[0];
      }
    }
    if (zh && (!merged.language || /^zh/i.test(merged.language))) merged.language = isTaiwanIsbn(isbn) ? "zh-TW" : merged.language || "zh";
    merged.description = cleanDesc(merged.description);
    // 搜尋結果常常沒有簡介，或只有原文版的英文簡介：再查一次單本書的完整資料
    if (google && google.gid && (!merged.description || (zh && !hasCJK(merged.description)))) {
      try {
        const key = CFG.googleBooksApiKey ? `?key=${encodeURIComponent(CFG.googleBooksApiKey)}` : "";
        const v = await fetchJSON(`https://www.googleapis.com/books/v1/volumes/${encodeURIComponent(google.gid)}${key}`);
        const d = cleanDesc(v.volumeInfo && v.volumeInfo.description);
        if (d && (!merged.description || (zh && hasCJK(d)))) merged.description = d;
      } catch { /* 查不到就算了 */ }
    }
    // 台灣出版的書：Google 給的中文簡介常是簡體字，轉成台灣正體
    if (isTaiwanIsbn(isbn) && hasCJK(merged.description)) merged.description = await toTaiwanese(merged.description);
    delete merged.gid;
    return merged.title ? merged : null;
  }

  // Google 的簡介可能帶 HTML 標籤，轉成純文字
  function cleanDesc(s) {
    if (!s) return "";
    const html = String(s).replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>\s*/gi, "\n");
    const text = new DOMParser().parseFromString(html, "text/html").body.textContent || "";
    return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  // 簡體轉台灣正體（只轉字形，不改詞彙，避免把「類型」誤轉成「型別」），
  // 並把夾在中文之間的半形標點改成全形。字典約 1 MB，只在需要時才載入
  let openccPromise = null;
  async function toTaiwanese(text) {
    try {
      if (!openccPromise) {
        openccPromise = import("https://cdn.jsdelivr.net/npm/opencc-js@1.4.2/dist/esm/cn2t.js")
          .then((m) => m.Converter({ from: "cn", to: "tw" }));
        openccPromise.catch(() => (openccPromise = null));
      }
      text = (await openccPromise)(text);
    } catch { /* 載入失敗就保留原文 */ }
    const C = "[\\u3400-\\u9fff\\uff01-\\uff5e「」『』（）]";
    const full = { ",": "，", ".": "。", ";": "；", ":": "：", "?": "？", "!": "！" };
    return text.replace(new RegExp(`(${C})\\s*([,.;:?!])(?=\\s*(?:${C}|$))\\s*`, "gu"), (_, a, p) => a + full[p]);
  }

  // ───────────────────────── 掃碼建檔 ─────────────────────────

  let keySeq = 0;
  let scanQueue = Promise.resolve();

  function showAdd() {
    state.current = "add";
    const p = loadPrefs();
    const camOK = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext;
    view.innerHTML = `
      <section class="page-head">
        <h1>掃碼建檔</h1>
        <p class="muted">對準書背的 ISBN 條碼（978 或 979 開頭），查到書目會自動存進書庫，可以一本接一本連續掃。</p>
      </section>
      <div class="scanner" id="scanner">
        <video id="cam" playsinline muted></video>
        <div class="scan-frame" aria-hidden="true"></div>
        <div class="scan-flash" id="scan-flash"></div>
        <div class="scanner-idle" id="scanner-idle">
          ${camOK ? `<button type="button" class="primary big" id="cam-start">📷 開啟相機掃描</button>` : `<p class="muted">這個網址無法使用相機（需要 HTTPS）。</p>`}
          <label class="photo-btn">或拍一張條碼照片<input type="file" accept="image/*" capture="environment" id="photo" hidden></label>
        </div>
        <button type="button" class="cam-stop" id="cam-stop" hidden>停止掃描</button>
      </div>
      <form class="isbn-form" id="isbn-form">
        <input id="isbn-input" inputmode="numeric" placeholder="或手動輸入 ISBN 後按 Enter" autocomplete="off" enterkeyhint="go">
        <button type="submit">查詢</button>
      </form>
      <details class="scan-prefs" ${p.location || p.tags ? "open" : ""}>
        <summary>建檔設定</summary>
        <div class="form-grid">
          <label>預設擺放位置<input id="pref-location" value="${esc(p.location)}" placeholder="例如 客廳書櫃 A3"></label>
          <label>預設標籤<input id="pref-tags" value="${esc(p.tags)}" placeholder="例如 小說"></label>
        </div>
        <label class="check"><input type="checkbox" id="pref-autosave" ${p.autosave ? "checked" : ""}> 查到書目就直接存檔（取消勾選則每本先確認）</label>
      </details>
      <div class="row wrap">
        <button type="button" id="manual">＋ 手動新增（沒有條碼）</button>
        <button type="button" id="batch-toggle">批次貼上 ISBN</button>
      </div>
      <div id="batch" class="batch" hidden>
        <textarea id="batch-text" rows="5" placeholder="每行一個 ISBN，或用空白、逗號分隔"></textarea>
        <button type="button" class="primary" id="batch-go">開始匯入</button>
      </div>
      <h2 class="section-title">這次建檔 <span class="muted" id="scan-count"></span></h2>
      <ul class="scan-list" id="scan-list"></ul>`;

    const prefsFromForm = () => {
      const np = { location: $("#pref-location").value.trim(), tags: $("#pref-tags").value.trim(), autosave: $("#pref-autosave").checked };
      savePrefs(np);
    };
    ["#pref-location", "#pref-tags", "#pref-autosave"].forEach((s) => $(s).addEventListener("change", prefsFromForm));

    $("#isbn-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const input = $("#isbn-input");
      const raw = input.value.trim();
      if (!raw) return;
      if (enqueueIsbn(raw)) input.value = "";
    });
    const start = $("#cam-start");
    if (start) start.addEventListener("click", startCamera);
    $("#cam-stop").addEventListener("click", stopCamera);
    $("#photo").addEventListener("change", scanPhoto);
    $("#manual").addEventListener("click", () => {
      const pr = loadPrefs();
      openBookForm({ location: pr.location, tags: pr.tags }, { onSaved: (b) => { addScanItem({ status: "saved", isbn: b.isbn, book: b }); closeModal(); } });
    });
    $("#batch-toggle").addEventListener("click", () => {
      $("#batch").hidden = !$("#batch").hidden;
      if (!$("#batch").hidden) $("#batch-text").focus();
    });
    $("#batch-go").addEventListener("click", () => {
      const codes = $("#batch-text").value.split(/[\s,;，、]+/).filter(Boolean);
      if (!codes.length) return;
      let ok = 0;
      codes.forEach((c) => { if (enqueueIsbn(c, { quiet: true })) ok++; });
      $("#batch-text").value = "";
      toast(`已加入 ${ok} 筆到查詢佇列${codes.length - ok ? `，${codes.length - ok} 筆格式不正確` : ""}`);
    });
    $("#scan-list").addEventListener("click", onScanListClick);
    renderScanList();
    if (!state.booksLoaded || state.booksStale) loadBooks().catch(() => {});
  }

  function addScanItem(item) {
    item.key = ++keySeq;
    state.scanItems.unshift(item);
    renderScanList();
    return item;
  }

  function enqueueIsbn(raw, { quiet } = {}) {
    const isbn = normalizeIsbn(raw);
    if (!isbn) {
      if (!quiet) toast(`「${raw}」不是有效的 ISBN`, "error");
      return false;
    }
    const item = addScanItem({ isbn, status: "loading" });
    scanQueue = scanQueue.then(() => processItem(item)).catch(console.error);
    return true;
  }

  async function processItem(item, { force } = {}) {
    item.status = "loading";
    renderScanList();
    try {
      if (!state.booksLoaded) await loadBooks();
      const dup = state.books.find((b) => b.isbn === item.isbn);
      if (dup && !force) {
        item.status = "dup";
        item.dup = dup;
        return;
      }
      const meta = item.meta || (await lookupMeta(item.isbn));
      item.meta = meta;
      if (!meta) {
        item.status = "notfound";
        return;
      }
      if (loadPrefs().autosave) await saveItem(item);
      else item.status = "found";
    } catch (e) {
      item.status = "error";
      item.message = e.message;
    } finally {
      renderScanList();
    }
  }

  async function saveItem(item) {
    const p = loadPrefs();
    const book = { ...item.meta, location: p.location, tags: p.tags, lendable: true };
    const r = await call("add", { book });
    item.status = "saved";
    item.book = r.book;
    state.books.unshift(r.book);
  }

  function renderScanList() {
    const ul = $("#scan-list");
    if (!ul) return;
    const items = state.scanItems;
    const saved = items.filter((i) => i.status === "saved").length;
    $("#scan-count").textContent = items.length ? `已存 ${saved} 本／共 ${items.length} 筆` : "";
    if (!items.length) {
      ul.innerHTML = `<li class="empty">掃描或輸入的書會出現在這裡。</li>`;
      return;
    }
    ul.innerHTML = items.map((it) => {
      const b = it.book || it.meta || it.dup || { title: "" };
      const thumb = b.title ? coverHTML(b) : coverHTML({ title: "？" });
      let title = b.title ? esc(b.title) : `<span class="muted">ISBN ${esc(it.isbn)}</span>`;
      let msg = "";
      let actions = "";
      switch (it.status) {
        case "loading":
          title = `<span class="muted">ISBN ${esc(it.isbn)}</span>`;
          msg = `<span class="spinner"></span> 查詢書目中…`;
          break;
        case "saved":
          msg = `<span class="ok-text">✓ 已加入書庫</span>`;
          actions = `<button type="button" data-act="edit">編輯</button><button type="button" data-act="undo">復原</button>`;
          break;
        case "found":
          msg = "找到書目，尚未存檔";
          actions = `<button type="button" class="primary" data-act="save">存檔</button><button type="button" data-act="fill">編輯後存檔</button><button type="button" data-act="skip">略過</button>`;
          break;
        case "dup":
          msg = `<span class="warn-text">書庫裡已經有這本</span>`;
          actions = `<button type="button" data-act="force">再加一本</button><button type="button" data-act="skip">略過</button>`;
          break;
        case "notfound":
          msg = `<span class="warn-text">查不到書目，請手動填寫</span>`;
          actions = `<button type="button" class="primary" data-act="fill">手動填寫</button><button type="button" data-act="skip">略過</button>`;
          break;
        case "error":
          msg = `<span class="error-text">${esc(it.message || "發生錯誤")}</span>`;
          actions = `<button type="button" data-act="retry">重試</button><button type="button" data-act="skip">略過</button>`;
          break;
      }
      return `<li class="scan-item ${it.status}" data-key="${it.key}">
        <div class="thumb">${thumb}</div>
        <div class="scan-info">
          <div class="scan-title">${title}</div>
          ${b.authors ? `<div class="muted small">${esc(b.authors)}</div>` : ""}
          <div class="small">${msg}</div>
          ${actions ? `<div class="row small-buttons">${actions}</div>` : ""}
        </div>
      </li>`;
    }).join("");
  }

  async function onScanListClick(e) {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const li = btn.closest("[data-key]");
    const item = state.scanItems.find((i) => i.key === Number(li.dataset.key));
    if (!item) return;
    const act = btn.dataset.act;
    const removeItem = () => {
      state.scanItems = state.scanItems.filter((i) => i !== item);
      renderScanList();
    };
    if (act === "skip") removeItem();
    else if (act === "retry") processItem(item);
    else if (act === "force") processItem(item, { force: true });
    else if (act === "save") {
      await withBusy(btn, async () => { await saveItem(item); renderScanList(); });
    } else if (act === "fill") {
      const p = loadPrefs();
      openBookForm({ isbn: item.isbn, location: p.location, tags: p.tags, ...(item.meta || {}) }, {
        onSaved: (b) => { item.status = "saved"; item.book = b; renderScanList(); closeModal(); },
      });
    } else if (act === "edit") {
      openBookForm({ ...item.book }, {
        onSaved: (b) => { item.book = b; renderScanList(); closeModal(); },
      });
    } else if (act === "undo") {
      await withBusy(btn, async () => {
        await call("remove", { id: item.book.id });
        state.books = state.books.filter((x) => x.id !== item.book.id);
        removeItem();
        toast("已從書庫移除");
      });
    }
  }

  // ───────── 相機條碼辨識 ─────────

  let detectorPromise = null;
  function getDetector() {
    if (!detectorPromise) {
      detectorPromise = (async () => {
        const formats = ["ean_13", "ean_8", "upc_a", "upc_e"];
        if ("BarcodeDetector" in window) {
          try {
            const sup = await window.BarcodeDetector.getSupportedFormats();
            if (sup.includes("ean_13")) return new window.BarcodeDetector({ formats: formats.filter((f) => sup.includes(f)) });
          } catch { /* 改用備援 */ }
        }
        // iPhone Safari 等不支援內建辨識的瀏覽器，改載入 ZXing（WebAssembly）實作
        const mod = await import("https://cdn.jsdelivr.net/npm/barcode-detector@2/+esm");
        return new mod.BarcodeDetector({ formats });
      })();
      detectorPromise.catch(() => (detectorPromise = null));
    }
    return detectorPromise;
  }

  let cam = null;
  let audioCtx = null;

  function beep() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = 1320;
      g.gain.setValueAtTime(0.12, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.12);
      o.connect(g).connect(audioCtx.destination);
      o.start();
      o.stop(audioCtx.currentTime + 0.13);
    } catch { /* 沒聲音也沒關係 */ }
  }

  function flash(text, kind = "ok") {
    const f = $("#scan-flash");
    if (!f) return;
    f.textContent = text;
    f.className = "scan-flash show " + kind;
    clearTimeout(flash.t);
    flash.t = setTimeout(() => (f.className = "scan-flash"), 1300);
  }

  async function startCamera() {
    const btn = $("#cam-start");
    if (btn) { btn.disabled = true; btn.textContent = "啟動中…"; }
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); // iOS 需要在點擊時建立
    } catch { /* ignore */ }
    let stream;
    try {
      const det = await getDetector();
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      if (state.current !== "add") { stream.getTracks().forEach((t) => t.stop()); return; }
      const video = $("#cam");
      video.srcObject = stream;
      await video.play();
      cam = { stream, det, video, seen: {}, lastHit: 0, timer: null, stopped: false };
      $("#scanner").classList.add("live");
      $("#scanner-idle").hidden = true;
      $("#cam-stop").hidden = false;
      scanLoop();
    } catch (e) {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      const msg = e && e.name === "NotAllowedError" ? "相機權限被拒絕，請到瀏覽器設定允許使用相機" :
        e && e.name === "NotFoundError" ? "找不到相機" : "無法啟動相機：" + (e && e.message ? e.message : e);
      toast(msg, "error");
      if (btn) { btn.disabled = false; btn.textContent = "📷 開啟相機掃描"; }
    }
  }

  async function scanLoop() {
    if (!cam || cam.stopped) return;
    const c = cam;
    if (c.video.readyState >= 2) {
      try {
        const codes = await c.det.detect(c.video);
        for (const code of codes) handleCode(code.rawValue);
      } catch { /* 偶爾辨識失敗，繼續下一張 */ }
    }
    if (!c.stopped) c.timer = setTimeout(scanLoop, 150);
  }

  function handleCode(raw) {
    if (!cam) return;
    const now = Date.now();
    if (now - cam.lastHit < 1500) return;
    if (cam.seen[raw] && now - cam.seen[raw] < 6000) return;
    cam.seen[raw] = now;
    const isbn = normalizeIsbn(raw);
    if (!isbn) {
      flash("這不是 ISBN 條碼", "warn");
      return;
    }
    cam.lastHit = now;
    beep();
    if (navigator.vibrate) navigator.vibrate(60);
    flash("✓ " + isbn);
    enqueueIsbn(isbn);
  }

  function stopCamera() {
    if (!cam) return;
    cam.stopped = true;
    clearTimeout(cam.timer);
    cam.stream.getTracks().forEach((t) => t.stop());
    cam = null;
    const sc = $("#scanner");
    if (sc) {
      sc.classList.remove("live");
      $("#scanner-idle").hidden = false;
      $("#cam-stop").hidden = true;
      const btn = $("#cam-start");
      if (btn) { btn.disabled = false; btn.textContent = "📷 開啟相機掃描"; }
    }
  }

  async function scanPhoto(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const det = await getDetector();
      const bmp = await createImageBitmap(file);
      const codes = await det.detect(bmp);
      const isbns = [...new Set(codes.map((c) => normalizeIsbn(c.rawValue)).filter(Boolean))];
      if (!isbns.length) return toast("照片裡找不到 ISBN 條碼，請靠近一點、對準條碼再拍一次", "error");
      isbns.forEach((i) => enqueueIsbn(i));
      beep();
    } catch (err) {
      toast("辨識失敗：" + err.message, "error");
    }
  }

  // ───────────────────────── 借閱管理 ─────────────────────────

  async function showLoans() {
    state.current = "loans";
    view.innerHTML = `
      <section class="page-head"><h1>借閱管理</h1><p class="muted" id="loan-sum">&nbsp;</p></section>
      <div class="tabs" id="loan-tabs">
        <button type="button" data-tab="active">借出中</button>
        <button type="button" data-tab="all">全部紀錄</button>
      </div>
      <div id="loans" class="loans"><p class="muted">載入中…</p></div>`;
    $("#loan-tabs").addEventListener("click", (e) => {
      const b = e.target.closest("[data-tab]");
      if (!b) return;
      state.loansTab = b.dataset.tab;
      renderLoans();
    });
    $("#loans").addEventListener("click", onLoanClick);
    renderLoans();
  }

  let loansCache = [];
  async function renderLoans() {
    document.querySelectorAll("#loan-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === state.loansTab));
    const tab = state.loansTab;
    try {
      await cachedCall("loans", { status: tab }, (r) => {
        if (state.current === "loans" && state.loansTab === tab) drawLoans(r);
      });
    } catch (e) {
      $("#loans").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  }
  function drawLoans(r) {
    const box = $("#loans");
    loansCache = r.loans;
    const active = r.loans.filter((l) => !l.returned_at);
    const overdue = active.filter((l) => l.overdue).length;
    $("#loan-sum").textContent = state.loansTab === "active" ? `${active.length} 本借出中${overdue ? `，其中 ${overdue} 本逾期` : ""}` : `共 ${r.loans.length} 筆紀錄`;
    if (!r.loans.length) {
      box.innerHTML = `<p class="empty">${state.loansTab === "active" ? "目前沒有借出的書。" : "還沒有借閱紀錄。"}</p>`;
      return;
    }
    box.innerHTML = r.loans.map((l) => {
      const status = l.returned_at ? `<span class="badge ok">已歸還 ${esc(l.returned_at)}</span>` :
        l.overdue ? `<span class="badge overdue">逾期</span>` : `<span class="badge out">借出中</span>`;
      const title = l.book_exists ? `<a href="#/book/${l.book_id}">${esc(l.book_title)}</a>` : `${esc(l.book_title)} <span class="muted small">（已刪除）</span>`;
      return `<div class="loan-row ${l.overdue ? "overdue" : ""}" data-id="${l.id}">
        <div class="thumb">${coverHTML({ title: l.book_title, cover: l.cover, authors: l.authors })}</div>
        <div class="loan-info">
          <div class="loan-title">${title}</div>
          <div><b>${esc(l.borrower)}</b>${l.contact ? `<span class="muted">・${esc(l.contact)}</span>` : ""}</div>
          <div class="muted small">${!l.returned_at && loanAge(l) ? `<span class="loan-days">${loanAge(l)}</span>` : ""}${esc(l.borrowed_at)} 借出・${l.returned_at ? `${esc(l.returned_at)} 歸還` : `應還 ${esc(l.due_date)}`}${l.note ? `・${esc(l.note)}` : ""}</div>
          <div class="row small-buttons">${status}
            ${l.returned_at ? `<button type="button" data-act="del">刪除紀錄</button>` : `<button type="button" class="primary" data-act="return">登記歸還</button><button type="button" data-act="extend">延後 14 天</button>`}
          </div>
        </div>
      </div>`;
    }).join("");
  }

  async function onLoanClick(e) {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const id = Number(btn.closest("[data-id]").dataset.id);
    const loan = loansCache.find((l) => l.id === id);
    const act = btn.dataset.act;
    await withBusy(btn, async () => {
      if (act === "return") {
        await call("returnLoan", { id });
        toast(`《${loan.book_title}》已歸還`);
      } else if (act === "extend") {
        const base = loan.due_date > today() ? loan.due_date : today();
        await call("updateLoan", { id, due_date: isoDate(14, base) });
        toast("已延後 14 天");
      } else if (act === "del") {
        if (!confirm("確定刪除這筆借閱紀錄？")) return;
        await call("removeLoan", { id });
      }
      markBooksStale();
      loadBooks().catch(() => {});
      await renderLoans();
    });
  }


  // ───────────────────────── Google 登入 ─────────────────────────

  function decodeJwt(t) {
    try {
      const p = String(t).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(decodeURIComponent(escape(atob(p + "===".slice((p.length + 3) % 4)))));
    } catch {
      return {};
    }
  }
  function getIdToken() {
    try {
      const t = JSON.parse(localStorage.getItem(LS.token));
      if (t && t.exp * 1000 > Date.now() + 30000) return t.token;
    } catch { /* ignore */ }
    return null;
  }
  function setIdToken(token) {
    localStorage.setItem(LS.token, JSON.stringify({ token, exp: decodeJwt(token).exp || 0 }));
    localStorage.setItem(LS.signedIn, "1");
  }
  function clearIdToken() {
    localStorage.removeItem(LS.token);
  }
  function handleAuthFailure() {
    clearIdToken();
    memo.clear();
    if (state.info.user) {
      state.info.user = null;
      state.info.admin = false;
      renderNav();
    }
  }

  let gisPromise = null;
  function loadGis() {
    if (!gisPromise) {
      gisPromise = loadScript("https://accounts.google.com/gsi/client").then(() => {
        const a = state.info.auth;
        const opts = {
          client_id: a.clientId,
          callback: (r) => onCredential(r.credential),
          auto_select: true,
          cancel_on_tap_outside: true,
          use_fedcm_for_prompt: true,
          itp_support: true,
        };
        if (a.domains && a.domains.length === 1) opts.hd = a.domains[0];
        window.google.accounts.id.initialize(opts);
      });
      gisPromise.catch(() => (gisPromise = null));
    }
    return gisPromise;
  }

  const signInSlotHTML = () => `<div class="gsi-slot"></div>`;

  async function mountSignIn(root) {
    if (!googleMode()) return;
    const slots = [...(root || document).querySelectorAll(".gsi-slot:not([data-mounted])")];
    if (!slots.length) return;
    slots.forEach((s) => (s.dataset.mounted = "1"));
    if (DEMO) {
      await ensureDemo();   // 有快取時頁面會比 demo.js 先畫好
      const d = window.TsundokuDemo.domain;
      slots.forEach((s) => {
        s.innerHTML = `<form class="demo-login">
            <input name="email" type="email" required value="wang@${d}" aria-label="示範 Email">
            <input name="name" value="王小明" aria-label="示範名字">
            <button type="submit" class="primary">示範登入</button>
          </form>
          <p class="muted small">示範模式不會連到 Google。可以試 admin@${d}（管理員），或 someone@gmail.com（不是機關帳號，會被擋下）。</p>`;
        s.querySelector("form").addEventListener("submit", (e) => {
          e.preventDefault();
          onCredential(window.TsundokuDemo.makeToken(e.target.email.value, e.target.name.value));
        });
      });
      return;
    }
    try {
      await loadGis();
      slots.forEach((s) =>
        window.google.accounts.id.renderButton(s, {
          type: "standard", theme: "outline", size: "large", text: "signin_with",
          shape: "pill", locale: "zh-TW", logo_alignment: "left",
        })
      );
    } catch {
      slots.forEach((s) => (s.innerHTML = `<p class="error small">無法載入 Google 登入，請檢查網路後重新整理。</p>`));
    }
  }

  async function onCredential(credential) {
    setIdToken(credential);
    await refreshInfo();
    if (!state.info.user) return;
    toast(`歡迎，${state.info.user.name}`);
    if (state.current === "login") location.hash = "#/";
    else if (dlg.open && state.openBookId) openBook(state.openBookId);
  }

  async function refreshInfo() {
    try {
      const info = await call("info");
      state.info = { ...state.info, ...info };
    } catch (e) {
      toast(e.message, "error");
      return;
    }
    if (state.info.authError) {
      toast(state.info.authError, "error");
      clearIdToken();
      state.info.user = null;
    }
    memo.clear();
    markBooksStale();
    saveCache();
    renderNav();
    if (state.current === "library") refreshBooks();
  }

  function logout() {
    clearIdToken();
    localStorage.removeItem(LS.signedIn);
    localStorage.removeItem(LS.key);
    if (window.google && window.google.accounts && window.google.accounts.id) window.google.accounts.id.disableAutoSelect();
    state.info.admin = false;
    state.info.user = null;
    state.books = [];
    state.booksLoaded = false;
    forgetCache();
    state.scanItems = [];
    stopCamera();
    toast("已登出");
    if (location.hash === "#/" || location.hash === "") router();
    else location.hash = "#/";
  }

  // ───────────────────────── 我的借閱 ─────────────────────────

  let mineCache = [];
  let mineSelfReturn = true;

  function showMine() {
    state.current = "mine";
    const u = state.info.user;
    view.innerHTML = `
      <section class="page-head mine-head">${avatarHTML(u)}<div><h1>我的借閱</h1><p class="muted">${esc(u.name)}・${esc(u.email)}</p></div></section>
      <div id="mine"><p class="muted">載入中…</p></div>`;
    $("#mine").addEventListener("click", onMineClick);
    $("#mine").addEventListener("submit", (e) => {
      if (e.target.id !== "nick-form") return;
      e.preventDefault();
      saveNickname(e.target);
    });
    $("#mine").addEventListener("change", (e) => {
      if (e.target.name !== "mode") return;
      e.target.form.querySelectorAll(".nick-opt").forEach((o) => o.classList.toggle("on", o.contains(e.target)));
      if (e.target.value === "custom") e.target.form.given.focus();
    });
    $("#mine").addEventListener("focusin", (e) => {
      if (e.target.name === "given") {
        const r = e.target.form.querySelector("input[value=custom]");
        if (!r.checked) { r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); }
      }
    });
    renderMine();
  }

  async function renderMine() {
    try {
      await cachedCall("myLoans", {}, (r) => { if (state.current === "mine") drawMine(r); });
    } catch (e) {
      $("#mine").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  }
  function drawMine(r) {
    const box = $("#mine");
    mineCache = r.loans;
    mineSelfReturn = r.selfReturn !== false;
    const active = r.loans.filter((l) => !l.returned_at);
    const past = r.loans.filter((l) => l.returned_at);
    const card = (l) => `<div class="loan-row ${l.overdue ? "overdue" : ""}" data-id="${l.id}">
        <div class="thumb">${coverHTML({ title: l.book_title, cover: l.cover, authors: l.authors })}</div>
        <div class="loan-info">
          <div class="loan-title">${l.book_exists ? `<a href="#/book/${l.book_id}">${esc(l.book_title)}</a>` : esc(l.book_title)}</div>
          <div class="muted small">${!l.returned_at && loanAge(l) ? `<span class="loan-days">${loanAge(l)}</span>` : ""}${esc(l.borrowed_at)} 借出・${l.returned_at ? `${esc(l.returned_at)} 歸還` : `應還 ${esc(l.due_date)}`}</div>
          <div class="row small-buttons">${l.returned_at
            ? `<span class="badge ok">已歸還</span>`
            : `${l.overdue ? `<span class="badge overdue">逾期</span>` : `<span class="badge out">借閱中</span>`}${mineSelfReturn ? `<button type="button" class="primary" data-act="return-mine">我已歸還</button>` : ""}`}
          </div>
        </div>
      </div>`;
    box.innerHTML = `
      ${r.card ? `<section class="nick-box" id="nick-box">${nickBoxHTML(r.card)}</section>` : ""}
      <h2 class="section-title">借閱中 <span class="muted">${active.length} 本</span></h2>
      ${active.length ? `<div class="loans">${active.map(card).join("")}</div>` : `<p class="empty">目前沒有借書，<a href="#/">去書庫逛逛</a>吧！</p>`}
      ${!mineSelfReturn && active.length ? `<p class="muted small">還書時請把書交給管理員登記。</p>` : ""}
      ${past.length ? `<h2 class="section-title">借閱紀錄 <span class="muted">${past.length} 筆</span></h2><div class="loans">${past.map(card).join("")}</div>` : ""}`;
  }

  // 借書卡上的名字：固定化名／自訂名字／不公開紀錄
  function nickBoxHTML(c) {
    const sur = c.surname || "";
    const given = c.nickname && sur && c.nickname.startsWith(sur) ? c.nickname.slice(sur.length) : c.nickname;
    const now = c.mode === "private"
      ? "別人在借書卡上看到的是<b class=\"nick-now\">每本書都不一樣的隨機化名</b>。"
      : `別人在借書卡上看到你的名字是「<b class="nick-now">${esc(c.mode === "custom" ? c.nickname : c.alias)}</b>」。`;
    const opt = (mode, title, desc, extra = "") => `
      <label class="nick-opt ${c.mode === mode ? "on" : ""}">
        <input type="radio" name="mode" value="${mode}" ${c.mode === mode ? "checked" : ""}>
        <span class="nick-opt-body"><b>${title}</b><span class="muted small">${desc}</span>${extra}</span>
      </label>`;
    return `
      <div class="nick-head">
        <h2 class="section-title">借書卡上的名字</h2>
        <p class="muted small">${now}真實姓名只有管理員看得到。</p>
      </div>
      <form class="nick-form" id="nick-form">
        ${opt("alias", `固定化名：${esc(c.alias)}`, "系統幫你取的，每本書都用這個名字。")}
        ${opt("custom", "自訂名字", `${sur ? "姓沿用你的真實姓氏，名自己取。" : ""}每本書都用這個名字，不能跟別人重複。`,
          `<span class="nick-input">${sur ? `<span class="nick-prefix">${esc(sur)}</span>` : ""}<input name="given" maxlength="${c.max || 8}" value="${esc(given || "")}" placeholder="${sur ? "例如「書蟲」" : "例如「愛看書的熊」"}" aria-label="自訂名字" autocomplete="off"></span>`)}
        ${opt("private", "不公開紀錄", "每本書顯示不同的隨機化名，別人看不出哪些書是你借的。")}
        <div class="row"><button type="submit" class="primary">儲存</button></div>
      </form>`;
  }

  async function saveNickname(form) {
    const mode = form.mode.value;
    const given = form.given.value.trim();
    if (mode === "custom" && !given) {
      toast("請填寫想顯示的名字", "error");
      form.given.focus();
      return;
    }
    await withBusy(form.querySelector("button[type=submit]"), async () => {
      const c = await call("setNickname", { mode, given });
      $("#nick-box").innerHTML = nickBoxHTML(c);
      toast(c.mode === "private" ? "已設為不公開紀錄" : `借書卡上的名字改成「${c.mode === "custom" ? c.nickname : c.alias}」`);
    });
  }

  async function onMineClick(e) {
    const btn = e.target.closest("[data-act=return-mine]");
    if (!btn) return;
    const id = Number(btn.closest("[data-id]").dataset.id);
    const loan = mineCache.find((l) => l.id === id);
    await withBusy(btn, async () => {
      await call("returnMine", { id });
      toast(`已歸還《${loan ? loan.book_title : ""}》，謝謝！`);
      markBooksStale();
      await renderMine();
    });
  }

  // ───────────────────────── 使用說明 ─────────────────────────

  function showHelp(target) {
    state.current = "help";
    const g = googleMode();
    const { admin } = state.info;
    const auth = state.info.auth || {};
    const days = state.info.loanDays || 30;
    const selfReturn = auth.selfReturn !== false;
    const dom = domainText().trim() || "機關";
    const lib = esc(CFG.libraryName);
    const steps = (items) => `<ol class="help-steps">${items.map((x) => `<li>${x}</li>`).join("")}</ol>`;
    const list = (items) => `<ul class="help-list">${items.map((x) => `<li>${x}</li>`).join("")}</ul>`;
    const qa = (items) => items.map(([q, a]) => `<details class="help-qa"><summary>${q}</summary><div>${a}</div></details>`).join("");

    const sections = [
      ["start", "開始使用", `
        <p>${lib}是一座利用鄭醫師藏書打造的小型共享書庫，書目都放在這個網站上。${g
          ? `逛書單不用登入；想借書時用 <b>${esc(dom)}</b> 的 Google 帳號登入就能自己登記借閱與歸還。`
          : "逛書單不用登入，想借書時填上名字就能登記。"}${auth.browseRequiresLogin ? "（目前設定為先登入才能看書單。）" : ""}</p>
        ${list([
          "<b>不用安裝</b>：手機、電腦的瀏覽器打開網址就能用。手機可以用瀏覽器的「分享 → 加入主畫面」，之後點圖示就能開，像 App 一樣。",
          `<b>${g ? "借書要先登入" : "借書免登入"}</b>：${g ? "只接受" + esc(dom) + "的帳號，個人 Gmail 無法登入。" : "填名字與聯絡方式即可，管理員會看到這些資料。"}`,
          `<b>借期 ${days} 天</b>：借書時可以自己調整預計歸還日，最長一年。`,
        ])}`],

      ["browse", "找書", `
        ${list([
          "<b>搜尋</b>：首頁上方的搜尋框可以搜書名、作者、ISBN、標籤。",
          "<b>篩選</b>：「全部」「可借閱」「借出中」，快速找出現在能借的書。",
          "<b>標籤</b>：點一個標籤只看這個主題的書，再點一次取消。書籍詳情頁裡的標籤也可以點。",
          "<b>排序與顯示</b>：可以依最新加入、書名、作者、最常被借排序；「書架」看封面，「清單」看得比較多。",
          "<b>首頁推薦</b>：「最新上架」是最近加入的書，會寫出最近一次上架的日期和本數；「熱門借閱」是被借最多次的書。",
          "<b>新書</b>：封面右上角掛著「新」書籤的，是 " + NEW_DAYS + " 天內上架的書；詳情頁與「清單」會寫出上架日期。",
          "<b>詳情頁</b>：點任何一本書可以看出版資訊、簡介、借書卡，以及「你可能也會喜歡」的相關書籍。",
        ])}
        <h3>書的狀態</h3>
        <div class="help-legend">
          <span><span class="badge ok">可借閱</span>現在在書櫃上，可以借</span>
          <span><span class="badge out">已借出 12 天</span>有人借走了，顯示已經借出幾天</span>
          ${g ? `<span><span class="badge mine">你借的・5 天</span>在你手上的書</span>` : ""}
          <span><span class="badge no">不外借</span>只能在現場翻閱</span>
        </div>`],

      ["borrow", "借書", g ? `
        ${steps([
          `按右上角的 <b>登入</b>，選 ${esc(dom)} 的 Google 帳號。`,
          "點想借的書，打開詳情頁。",
          `確認 <b>預計歸還日</b>（預設 ${days} 天後，可以修改），需要的話填個備註，按 <b>確認借閱</b>。`,
          CFG.pickupNote ? `看到「借閱登記完成」後，<b>${esc(CFG.pickupNote.replace(/^網站登記完成後，?/, ""))}</b>` : "看到「借閱登記完成」就可以把書帶走了。",
        ])}
        ${list([
          "借書人的姓名與 Email 會從 Google 帳號自動帶入，不用自己填。",
          "書已經被借走時無法登記，詳情頁會顯示已借出幾天、預計什麼時候歸還。",
          "借了哪些書、什麼時候要還，都可以在 <b>我的借閱</b> 查到。",
        ])}` : `
        ${steps([
          "點想借的書，打開詳情頁。",
          `填上 <b>你的名字</b> 與聯絡方式，確認 <b>預計歸還日</b>（預設 ${days} 天後），按 <b>確認借閱</b>。`,
          CFG.pickupNote ? `看到「借閱登記完成」後，<b>${esc(CFG.pickupNote.replace(/^網站登記完成後，?/, ""))}</b>` : "看到「借閱登記完成」就可以把書帶走了。",
        ])}`],

      ["return", "還書與續借", `
        ${g && selfReturn ? steps([
          "把書放回書櫃（或交給管理員）。",
          "到 <b>我的借閱</b>，在那本書旁邊按 <b>我已歸還</b>。",
        ]) : `<p>請把書交給管理員，由管理員在系統登記歸還。</p>`}
        ${list([
          "<b>想延長借期</b>：請管理員幫你延後，每次可以延 14 天。",
          `<b>逾期</b>：超過預計歸還日還沒還，${g ? "「我的借閱」會標示逾期，" : ""}管理員也會看到，請儘快歸還。`,
          "<b>弄丟或弄壞了</b>：請直接跟管理員聯絡。",
        ])}`],

      ...(g ? [["card", "我的借閱與借書卡", `
        <p><b>我的借閱</b>（登入後在右上角）列出你目前借的書、已經借了幾天、應還日期，還有以前的借閱紀錄。</p>
        <h3>借書卡</h3>
        <p>每本書的詳情頁下方都有一張「借書卡」，就像以前圖書館書後口袋裡的那張卡，記錄這本書每次被借出、歸還的日期，以及借了幾天。你自己借的那一行會標示「你」。</p>
        <h3>借書卡上的名字</h3>
        <p>為了保護隱私，借書卡上不會出現真實姓名。你可以在 <b>我的借閱 → 借書卡上的名字</b> 選擇別人看到的名字：</p>
        <div class="help-table"><table>
          <thead><tr><th>選項</th><th>借書卡上顯示</th></tr></thead>
          <tbody>
            <tr><td><b>固定化名</b>（預設）</td><td>你的真實姓氏＋系統隨機取的名，例如王小明 → 王志明。每本書都一樣。</td></tr>
            <tr><td><b>自訂名字</b></td><td>姓沿用真實姓氏，名自己取（最多 8 個字），例如「王書蟲」。每本書都一樣，不能跟別人重複。</td></tr>
            <tr><td><b>不公開紀錄</b></td><td>每本書顯示不同的隨機化名，別人看不出哪些書是你借的。</td></tr>
          </tbody>
        </table></div>
        <p class="muted small">改設定後，以前借過的書也會跟著更新。</p>`]] : []),

      ["privacy", "隱私", `
        <div class="help-table"><table>
          <thead><tr><th>資料</th><th>所有人</th>${g ? "<th>借書的本人</th>" : ""}<th>管理員</th></tr></thead>
          <tbody>
            <tr><td>書目、借出狀態、已借出幾天</td><td>✓</td>${g ? "<td>✓</td>" : ""}<td>✓</td></tr>
            <tr><td>借書卡的借出、歸還日期</td><td>✓</td>${g ? "<td>✓</td>" : ""}<td>✓</td></tr>
            <tr><td>借閱人真實姓名、聯絡方式</td><td>—（只看到化名）</td>${g ? "<td>只看得到自己的</td>" : ""}<td>✓</td></tr>
            <tr><td>擺放位置、管理備註</td><td>—</td>${g ? "<td>—</td>" : ""}<td>✓</td></tr>
          </tbody>
        </table></div>
        ${list([
          "所有資料都存放在管理員的 Google 試算表，網站程式裡不含任何借閱資料。",
          g ? "登入只用來確認你的姓名與 Email，網站不會取得你的密碼，也不會讀取信件或雲端硬碟。" : "",
        ].filter(Boolean))}`],

      ...(admin ? [["admin", "管理員", `
        <h3>掃碼建檔</h3>
        ${steps([
          "手機登入後按 <b>掃碼建檔</b> → <b>開啟相機掃描</b>，允許使用相機。",
          "對準書背的 <b>ISBN 條碼</b>（978 或 979 開頭；不是旁邊的定價小條碼）。掃到會「嗶」一聲並自動查書目。",
          "一本接一本連續掃即可，下方「這次建檔」會列出每本的結果。",
        ])}
        ${list([
          "<b>建檔設定</b>：一次整理一整櫃時，先填好預設擺放位置與標籤，掃到的書都會套用。取消勾選「直接存檔」則每本先讓你確認。",
          "<b>其他輸入方式</b>：拍一張條碼照片、手動輸入 ISBN、批次貼上多個 ISBN，或「手動新增」沒有條碼的書。",
          "<b>書目來源</b>：Google Books 與 Open Library。中文書優先採用中文資料；查不到中文的作者、出版社會留白，不會填拼音，可以之後再補。簡體字的簡介會自動轉成繁體。",
          "<b>簡介</b>：不少台灣出版的書在這兩個資料庫裡沒有簡介，會是空白，可以自己補上。",
          "<b>封面</b>：只有這兩個來源有的封面才會自動帶入，台灣出版的書常常沒有，會顯示成統一設計的布面書封。要加封面可以在編輯時填封面圖片網址。",
          "<b>查不到書目</b>：按「手動填寫」，ISBN 已經幫你帶好。",
        ])}
        <h3>編輯與刪除</h3>
        <p>打開書的詳情頁，最下方有 <b>編輯資料</b>、<b>刪除這本書</b>。擺放位置與備註只有管理員看得到。</p>
        <p>編輯時按 ISBN 旁的 <b>查書目</b>，會重新查詢並補上空白的欄位（例如簡介）；原本是英文簡介、查到中文簡介時也會換掉。</p>
        <h3>借閱管理</h3>
        ${list([
          "<b>借閱管理</b> 頁可以看所有借出中（含逾期）的書與全部紀錄，並登記歸還、延後 14 天、刪除紀錄。",
          "<b>代為登記借出</b>：在書的詳情頁填借閱人姓名與聯絡方式；借閱人留空就是借給自己。",
          "借閱人與化名的對照、聯絡方式，只有管理員看得到。",
        ])}
        <h3>直接改試算表</h3>
        ${list([
          "資料都在 Google 試算表的「書籍」「借閱紀錄」「暱稱」三個工作表，可以直接修改大量資料。第一列的標題請不要改名。",
          "「暱稱」工作表記錄每位同仁的自訂名字與是否不公開；有不妥的名字可以直接修改或刪除那一列。",
          "備份：試算表的 <b>檔案 → 下載</b>，或使用版本記錄。",
        ])}
        ${g ? `<h3>進階設定（Apps Script 指令碼屬性）</h3>
        <div class="help-table"><table>
          <thead><tr><th>屬性</th><th>用途</th></tr></thead>
          <tbody>
            <tr><td><code>ADMIN_EMAILS</code></td><td>管理員帳號，多個用逗號分隔，可以加入其他管理員。</td></tr>
            <tr><td><code>SELF_RETURN</code></td><td>「是」：借閱人可以自己按「我已歸還」；「否」：只能由管理員登記。</td></tr>
            <tr><td><code>BROWSE_REQUIRES_LOGIN</code></td><td>「是」：連看書單都要先登入。</td></tr>
            <tr><td><code>ALIAS_SALT</code></td><td>產生化名用的隨機值，自動建立，請勿刪除或修改（否則所有化名都會改變）。</td></tr>
          </tbody>
        </table></div>
        <p class="muted small">修改指令碼屬性後立即生效，不用重新部署。</p>` : ""}`]] : []),

      ["faq", "常見問題", qa([
        ...(g ? [
          ["登入時顯示「只有 … 的帳號可以登入」", `請改用 ${esc(dom)} 的帳號，個人 Gmail 或其他單位的帳號無法借書。`],
          ["登入時顯示「已遭管理員封鎖」", "機關的 Google Workspace 限制了第三方網站登入，請管理員聯絡資訊室，將這個網站的用戶端 ID 設為信任。"],
          ["過一陣子又變成沒登入", "為了安全，登入狀態大約一小時會過期。網站通常會自動幫你重新登入，沒有的話再按一次「登入」即可。"],
          ["借書卡上那個名字是誰？", "借書卡上顯示的都是化名或借閱人自訂的名字。真實姓名只有管理員看得到。"],
        ] : []),
        ["為什麼有些書的封面是素色布面？", "沒有封面圖片的書，網站會用書名做成燙金布面書封。台灣出版的書常查不到封面圖片。"],
        ["書名、作者不太對", "書目是從公開書目資料庫自動抓的，偶爾會有缺漏或錯誤，請告訴管理員修正。"],
        ...(admin ? [
          ["手機打不開相機", "網址必須是 https:// 開頭。之前拒絕過相機權限的話，請到瀏覽器的網站設定重新允許；或改用「拍一張條碼照片」。"],
          ["一直掃不到條碼", "把書拿穩、讓條碼佔畫面大約一半、避免反光。還是不行就手動輸入 ISBN。"],
          ["查到的作者或出版社是空的", "公開資料庫沒有這本書的中文作者或出版社。可以打開詳情頁按「編輯資料」補上。"],
        ] : []),
      ])],
    ];

    view.innerHTML = `
      <section class="page-head">
        <h1>使用說明</h1>
        <p class="muted">${admin ? "你是管理員，下面也包含管理功能的說明。" : "怎麼找書、借書、還書，以及借書卡與隱私。"}</p>
      </section>
      <div class="help">
        <nav class="help-toc" aria-label="說明目錄">${sections.map(([id, t]) => `<a href="#/help/${id}" data-to="${id}">${t}</a>`).join("")}</nav>
        <div class="help-body">${sections.map(([id, t, h]) => `<section class="help-sec" id="help-${id}"><h2>${t}</h2>${h}</section>`).join("")}</div>
      </div>`;

    const toc = $(".help-toc");
    let lockUntil = 0; // 點目錄捲動時，暫時不讓捲動偵測改掉目前的章節
    const mark = (id, lock) => {
      if (lock) lockUntil = Date.now() + 1000;
      toc.querySelectorAll("a").forEach((a) => a.classList.toggle("active", a.dataset.to === id));
    };
    toc.addEventListener("click", (e) => {
      const a = e.target.closest("[data-to]");
      if (!a) return;
      e.preventDefault();
      history.replaceState(null, "", `#/help/${a.dataset.to}`);
      $(`#help-${a.dataset.to}`).scrollIntoView({ behavior: "smooth", block: "start" });
      mark(a.dataset.to, true);
    });
    if ("IntersectionObserver" in window) {
      const io = new IntersectionObserver((entries) => {
        const vis = entries.filter((x) => x.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (vis && state.current === "help" && Date.now() > lockUntil) mark(vis.target.id.replace("help-", ""));
      }, { rootMargin: "-80px 0px -60% 0px" });
      view.querySelectorAll(".help-sec").forEach((s) => io.observe(s));
    }
    const sec = target && $(`#help-${target}`);
    if (sec) requestAnimationFrame(() => { sec.scrollIntoView({ block: "start" }); mark(target, true); });
    else mark(sections[0][0]);
    return !!sec;
  }

  // ───────────────────────── 登入頁 ─────────────────────────

  function showLogin() {
    state.current = "login";
    const g = googleMode();
    if (state.info.user || (!g && state.info.admin)) {
      location.hash = "#/";
      return;
    }
    const pwForm = `<form id="login-form" class="login-form">
        <input type="password" name="pw" required autocomplete="current-password" placeholder="管理密碼">
        <button type="submit" class="${g ? "" : "primary"}">登入</button>
      </form>`;
    const demoHint = DEMO ? "示範模式的密碼是 <b>demo</b>。" : "";
    view.innerHTML = g
      ? `<section class="narrow login-card">
          <div class="login-icon" aria-hidden="true">${esc([...CFG.libraryName][0] || "書")}</div>
          <h1>登入${esc(CFG.libraryName)}</h1>
          <p class="muted">用${domainText()}的 Google 帳號登入，就能借書、還書，並查看自己的借閱紀錄。</p>
          ${signInSlotHTML()}
          <details class="pw-login"><summary>管理員密碼登入</summary><p class="muted small">${demoHint || "用 Apps Script 指令碼屬性中的 ADMIN_PASSWORD 登入。"}</p>${pwForm}</details>
        </section>`
      : `<section class="narrow">
          <h1>管理員登入</h1>
          <p class="muted">輸入管理密碼後就能建檔與管理借閱，這台裝置會記住登入狀態。${demoHint ? "<br>" + demoHint : ""}</p>
          ${pwForm}
        </section>`;
    mountSignIn(view);
    const form = $("#login-form");
    if (!g) form.pw.focus();
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector("button");
      btn.disabled = true;
      try {
        await call("login", { password: form.pw.value });
        localStorage.setItem(LS.key, form.pw.value);
        state.info.admin = true;
        memo.clear();
        markBooksStale();
        toast("已用管理密碼登入");
        location.hash = "#/add";
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
        form.pw.select();
      }
    });
  }

  // ───────────────────────── 啟動 ─────────────────────────

  async function init() {
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    document.title = CFG.libraryName;
    $("#brand-name").textContent = CFG.libraryName;
    $("#brand-mark").textContent = [...CFG.libraryName][0] || "書";
    if (DEMO) {
      const banner = $("#demo-banner");
      banner.hidden = false;
      banner.innerHTML = `示範模式：資料只存在這個瀏覽器裡。<button type="button" class="link" id="demo-reset">重設示範資料</button>`;
      $("#demo-reset").addEventListener("click", async () => {
        if (!confirm("清除示範資料並重新開始？")) return;
        await ensureDemo();
        [LS.key, LS.token, LS.signedIn].forEach((k) => localStorage.removeItem(k));
        window.TsundokuDemo.reset();
      });
    }
    // 書單和基本資訊同時要；有上次的快取就先顯示，不用等後端
    const cached = readCache();
    const infoP = call("info");
    const booksP = loadBooks();
    booksP.catch(() => {});
    if (cached) {
      state.info = { ...state.info, ...cached.info };
      state.books = cached.books;
      state.booksLoaded = true;
      state.booksStale = true;
      window.addEventListener("hashchange", router);
      router();
    }
    let info;
    try {
      info = await infoP;
    } catch (e) {
      if (cached) {
        toast(e.message, "error");
        return;
      }
      view.innerHTML = `<section class="narrow"><h1>無法連線</h1><p class="error">${esc(e.message)}</p><p class="muted">請確認 config.js 中的 apiUrl 是否正確，以及 Apps Script 是否已部署。</p></section>`;
      return;
    }
    const before = cached ? JSON.stringify([cached.info.admin, cached.info.user && cached.info.user.email]) : "";
    state.info = { ...state.info, ...info };
    if (!("user" in info)) state.info.user = null;
    if (info.authError) clearIdToken();
    if (!info.admin && localStorage.getItem(LS.key)) localStorage.removeItem(LS.key);
    // 之前登入過、憑證過期了：在背景試著自動重新登入
    if (googleMode() && !DEMO && !state.info.user && localStorage.getItem(LS.signedIn)) {
      loadGis().then(() => window.google.accounts.id.prompt()).catch(() => {});
    }
    if (!cached) {
      window.addEventListener("hashchange", router);
      router();
    } else if (before !== JSON.stringify([state.info.admin, state.info.user && state.info.user.email])) {
      // 身分變了（例如登入過期）：重畫目前頁面
      memo.clear();
      router();
    } else {
      renderNav();
    }
    booksP.then(() => { if (state.current === "library") renderAll(); }, () => {});
    saveCache();
  }

  init();
})();
