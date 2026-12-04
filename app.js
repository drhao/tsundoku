/* 積讀 Tsundoku｜個人藏書庫前端 */
(() => {
  "use strict";

  const CFG = Object.assign({ apiUrl: "", libraryName: "我的藏書庫", googleBooksApiKey: "" }, window.TSUNDOKU_CONFIG || {});
  const DEMO = !CFG.apiUrl || new URLSearchParams(location.search).has("demo");
  const LS = { key: "tsundoku_admin_key", me: "tsundoku_me", prefs: "tsundoku_scan_prefs" };

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const view = $("#view");
  const dlg = $("#modal");

  const state = {
    info: { admin: false, loanDays: 30 },
    books: [],
    booksLoaded: false,
    q: "",
    filter: "all",
    sort: "new",
    current: "",
    loansTab: "active",
    scanItems: [],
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
        await loadScript("demo.js");
        const code = await (await fetch("apps-script/Code.gs", { cache: "no-cache" })).text();
        window.TsundokuDemo.boot(code);
      })();
    }
    return demoReady;
  }

  async function call(action, payload = {}) {
    const body = { action, ...payload };
    const key = localStorage.getItem(LS.key);
    if (key) body.key = key;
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
    if (data && data.error) throw new Error(data.error);
    return data;
  }

  async function loadBooks() {
    const r = await call("list");
    state.books = r.books;
    state.booksLoaded = true;
  }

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

  function coverHTML(b) {
    const title = b.title || "（未命名）";
    const author = String(b.authors || "").split(/[、,]/)[0];
    const img = b.cover
      ? `<img src="${esc(b.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
      : "";
    return `<div class="cover" style="--h:${hue(title)}"><div class="cover-ph"><span>${esc(title)}</span><small>${esc(author)}</small></div>${img}</div>`;
  }

  function statusOf(b) {
    if (b.loan) {
      if (state.info.admin && b.loan.overdue) return { cls: "overdue", text: "逾期未還" };
      return { cls: "out", text: "借出中" };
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
    if (fn) fn();
    if (location.hash.startsWith("#/book/")) history.replaceState(null, "", "#/");
  });
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg || e.target.closest("[data-close]")) closeModal();
  });

  // ───────────────────────── 導覽 ─────────────────────────

  function renderNav() {
    const a = state.info.admin;
    const cur = state.current;
    const link = (href, label, key) => `<a href="${href}" class="${cur === key ? "active" : ""}">${label}</a>`;
    $("#nav").innerHTML =
      link("#/", "書庫", "library") +
      (a
        ? link("#/add", "掃碼建檔", "add") + link("#/loans", "借閱管理", "loans") + `<button type="button" class="link" id="logout">登出</button>`
        : link("#/login", "管理", "login"));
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
    if (page === "book") {
      if (state.current !== "library") showLibrary();
      openBook(Number(arg));
    } else {
      if (dlg.open) closeModal();
      if (page === "add") showAdd();
      else if (page === "loans") showLoans();
      else if (page === "login") showLogin();
      else showLibrary();
    }
    renderNav();
  }

  // ───────────────────────── 書庫 ─────────────────────────

  function showLibrary() {
    state.current = "library";
    view.innerHTML = `
      <section class="hero">
        <h1>${esc(CFG.libraryName)}</h1>
        <p class="muted" id="lib-sub">&nbsp;</p>
      </section>
      <div class="toolbar">
        <input id="q" type="search" placeholder="搜尋書名、作者、ISBN、標籤" value="${esc(state.q)}" enterkeyhint="search" autocomplete="off">
        <select id="sort" aria-label="排序">
          <option value="new">最新加入</option>
          <option value="title">依書名</option>
          <option value="author">依作者</option>
        </select>
      </div>
      <div class="chips" id="chips"></div>
      <div id="grid" class="grid"></div>`;
    $("#q").addEventListener("input", (e) => {
      state.q = e.target.value;
      renderGrid();
    });
    $("#sort").value = state.sort;
    $("#sort").addEventListener("change", (e) => {
      state.sort = e.target.value;
      renderGrid();
    });
    $("#chips").addEventListener("click", (e) => {
      const b = e.target.closest("[data-f]");
      if (b) {
        state.filter = b.dataset.f;
        renderGrid();
      }
    });
    if (state.booksLoaded) renderGrid();
    else {
      $("#grid").innerHTML = Array.from({ length: 8 }, () => `<div class="card skeleton"><div class="cover"></div><div class="card-body"><div class="bar"></div><div class="bar short"></div></div></div>`).join("");
      refreshBooks();
    }
  }

  async function refreshBooks() {
    try {
      await loadBooks();
    } catch (e) {
      const g = $("#grid");
      if (g) g.innerHTML = `<p class="error">載入失敗：${esc(e.message)}</p>`;
      return;
    }
    if (state.current === "library") renderGrid();
  }

  function renderGrid() {
    const grid = $("#grid");
    if (!grid) return;
    const admin = state.info.admin;
    const terms = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const searched = state.books.filter((b) => {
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

    const total = state.books.length;
    const out = state.books.filter((b) => b.loan).length;
    $("#lib-sub").textContent = total ? `共 ${total} 本書・${out} 本借出中` : "";

    const list = groups[state.filter][1].slice();
    const coll = new Intl.Collator("zh-Hant-TW-u-co-stroke");
    if (state.sort === "title") list.sort((a, b) => coll.compare(a.title, b.title));
    else if (state.sort === "author") list.sort((a, b) => coll.compare(a.authors || "￿", b.authors || "￿"));

    if (!list.length) {
      let msg = "沒有符合的書。";
      if (!total) msg = admin ? `書庫還是空的，到 <a href="#/add">掃碼建檔</a> 開始加書吧！` : "書庫還是空的。";
      grid.innerHTML = `<p class="empty">${msg}</p>`;
      return;
    }
    grid.innerHTML = list
      .map((b) => {
        const st = statusOf(b);
        return `<a class="card" href="#/book/${b.id}">${coverHTML(b)}<div class="card-body"><div class="card-title">${esc(b.title)}</div><div class="card-author">${esc(b.authors || "")}</div><span class="badge ${st.cls}">${st.text}</span></div></a>`;
      })
      .join("");
  }

  // ───────────────────────── 單本書 ─────────────────────────

  let openSeq = 0;
  async function openBook(id) {
    const seq = ++openSeq;
    const cached = state.books.find((b) => b.id === id);
    openModal(cached ? bookHTML(cached, null, true) : `<p class="muted pad">載入中…</p>`, { wide: true });
    try {
      const r = await call("get", { id });
      if (seq !== openSeq || !dlg.open) return;
      renderBook(r.book, r.loans || []);
    } catch (e) {
      if (seq !== openSeq) return;
      openModal(`<p class="error pad">${esc(e.message)}</p><div class="form-actions"><button type="button" data-close>關閉</button></div>`);
    }
  }

  function bookHTML(b, loans, loading) {
    const admin = state.info.admin;
    const st = statusOf(b);
    const rows = [
      ["作者", b.authors], ["出版社", b.publisher], ["出版日期", b.published], ["頁數", b.pages],
      ["ISBN", b.isbn], ["語言", b.language], ["標籤", b.tags],
    ];
    if (admin) rows.push(["擺放位置", b.location], ["備註", b.notes]);
    const meta = rows.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("");
    return `
      <button type="button" class="modal-x" data-close aria-label="關閉">×</button>
      <div class="detail">
        <div class="detail-cover">${coverHTML(b)}</div>
        <div class="detail-info">
          <h2>${esc(b.title)}</h2>
          ${b.subtitle ? `<p class="subtitle">${esc(b.subtitle)}</p>` : ""}
          <span class="badge ${st.cls}">${st.text}</span>
          <dl class="meta">${meta}</dl>
        </div>
      </div>
      ${b.description ? `<details class="desc"><summary>內容簡介</summary><p>${esc(b.description)}</p></details>` : ""}
      <div class="loan-box" id="loan-box">${loading ? `<p class="muted">載入中…</p>` : loanBoxHTML(b)}</div>
      ${admin && !loading ? adminBoxHTML(b, loans) : ""}`;
  }

  function loanBoxHTML(b) {
    const admin = state.info.admin;
    if (b.loan) {
      const l = b.loan;
      if (admin) {
        return `<div class="loan-current ${l.overdue ? "overdue" : ""}">
            <div><strong>借給 ${esc(l.borrower)}</strong>${l.contact ? `<span class="muted">・${esc(l.contact)}</span>` : ""}</div>
            <div class="muted">${esc(l.borrowed_at)} 借出・應還 ${esc(l.due_date)}${l.overdue ? `<b class="warn-text">（已逾期）</b>` : ""}</div>
            ${l.note ? `<div class="muted">備註：${esc(l.note)}</div>` : ""}
          </div>
          <div class="row">
            <button type="button" class="primary" data-act="return" data-id="${l.id}">登記歸還</button>
            <button type="button" data-act="extend" data-id="${l.id}" data-due="${esc(l.due_date)}">延後 14 天</button>
          </div>`;
      }
      return `<p class="notice">這本書目前借出中，預計 <b>${esc(b.loan.due_date)}</b> 歸還。</p>`;
    }
    if (!b.lendable) return `<p class="notice">這本書不開放外借。</p>`;
    let me = {};
    if (!admin) {
      try { me = JSON.parse(localStorage.getItem(LS.me)) || {}; } catch { me = {}; }
    }
    return `<form class="borrow-form" id="borrow-form">
        <h3>${admin ? "登記借出" : "我想借這本書"}</h3>
        <div class="form-grid">
          <label>${admin ? "借閱人" : "你的名字"} *<input name="borrower" required maxlength="50" autocomplete="name" value="${esc(me.borrower || "")}"></label>
          <label>聯絡方式<input name="contact" maxlength="100" placeholder="電話、LINE ID 或 Email" value="${esc(me.contact || "")}"></label>
          <label>預計歸還日<input name="due_date" type="date" min="${today()}" max="${isoDate(365)}" value="${isoDate(state.info.loanDays || 30)}"></label>
          <label>備註<input name="note" maxlength="200" placeholder="選填"></label>
        </div>
        <button type="submit" class="primary">確認借閱</button>
      </form>`;
  }

  function adminBoxHTML(b, loans) {
    const history = (loans || []).length
      ? `<ul class="history">${loans
          .map((l) => `<li><span>${esc(l.borrower)}</span><span class="muted">${esc(l.borrowed_at)} → ${l.returned_at ? esc(l.returned_at) : `<b>${l.overdue ? "逾期中" : "借出中"}</b>`}</span></li>`)
          .join("")}</ul>`
      : `<p class="muted">還沒有借閱紀錄。</p>`;
    return `<div class="admin-box">
        <h3>借閱紀錄</h3>${history}
        <div class="row">
          <button type="button" data-act="edit">編輯資料</button>
          <button type="button" class="danger" data-act="delete">刪除這本書</button>
        </div>
      </div>`;
  }

  function renderBook(b, loans) {
    const body = openModal(bookHTML(b, loans, false), { wide: true });
    const form = $("#borrow-form", body);
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = Object.fromEntries(new FormData(form));
        const btn = form.querySelector("button[type=submit]");
        btn.disabled = true;
        btn.textContent = "登記中…";
        try {
          const r = await call("borrow", { id: b.id, ...fd });
          if (!state.info.admin) localStorage.setItem(LS.me, JSON.stringify({ borrower: fd.borrower, contact: fd.contact }));
          await loadBooks().catch(() => {});
          renderGrid();
          if (state.info.admin) {
            toast("已登記借出");
            openBook(b.id);
          } else {
            const badge = $(".detail-info .badge", body);
            if (badge) { badge.className = "badge out"; badge.textContent = "借出中"; }
            $("#loan-box", body).innerHTML = `<div class="success-box"><div class="big-check">✓</div><p><b>借閱登記完成！</b></p><p>請在 <b>${esc(r.loan.due_date)}</b> 前歸還《${esc(b.title)}》。</p></div>`;
          }
        } catch (err) {
          toast(err.message, "error");
          btn.disabled = false;
          btn.textContent = "確認借閱";
        }
      });
    }
    body.onclick = async (e) => {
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
          renderGrid();
          toast("已刪除");
        });
      } else if (act === "return") {
        await withBusy(btn, async () => {
          await call("returnLoan", { id: Number(btn.dataset.id) });
          toast("已登記歸還");
          await loadBooks().catch(() => {});
          renderGrid();
          openBook(b.id);
        });
      } else if (act === "extend") {
        await withBusy(btn, async () => {
          const base = btn.dataset.due && btn.dataset.due > today() ? btn.dataset.due : today();
          await call("updateLoan", { id: Number(btn.dataset.id), due_date: isoDate(14, base) });
          toast("已延後 14 天");
          await loadBooks().catch(() => {});
          renderGrid();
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
          if (el && !el.value && val) {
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
        renderGrid();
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
      if (hit) return mapGoogle(hit.volumeInfo, isbn);
      if (q.startsWith("isbn:") && items.length === 1) return mapGoogle(items[0].volumeInfo, isbn);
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
  async function lookupMeta(isbn) {
    const results = await Promise.all([fromGoogle(isbn).catch(() => null), fromOpenLibrary(isbn).catch(() => null)]);
    const merged = {};
    for (const r of results) {
      if (!r) continue;
      for (const [k, v] of Object.entries(r)) if (v && !merged[k]) merged[k] = v;
    }
    return merged.title ? merged : null;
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
    if (!state.booksLoaded) loadBooks().catch(() => {});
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
      const thumb = b.title ? coverHTML(b) : `<div class="cover"><div class="cover-ph"><span>?</span></div></div>`;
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
    const box = $("#loans");
    let r;
    try {
      r = await call("loans", { status: state.loansTab });
    } catch (e) {
      box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    if (state.current !== "loans") return;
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
          <div class="muted small">${esc(l.borrowed_at)} 借出・應還 ${esc(l.due_date)}${l.note ? `・${esc(l.note)}` : ""}</div>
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
      state.booksLoaded = false;
      loadBooks().catch(() => {});
      await renderLoans();
    });
  }

  // ───────────────────────── 登入 ─────────────────────────

  function showLogin() {
    state.current = "login";
    if (state.info.admin) {
      location.hash = "#/";
      return;
    }
    view.innerHTML = `
      <section class="narrow">
        <h1>管理員登入</h1>
        <p class="muted">輸入管理密碼後就能建檔與管理借閱，這台裝置會記住登入狀態。${DEMO ? "<br>示範模式的密碼是 <b>demo</b>。" : ""}</p>
        <form id="login-form" class="login-form">
          <input type="password" name="pw" required autocomplete="current-password" placeholder="管理密碼">
          <button type="submit" class="primary">登入</button>
        </form>
      </section>`;
    const form = $("#login-form");
    form.pw.focus();
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = form.querySelector("button");
      btn.disabled = true;
      try {
        await call("login", { password: form.pw.value });
        localStorage.setItem(LS.key, form.pw.value);
        state.info.admin = true;
        state.booksLoaded = false;
        toast("已登入");
        location.hash = "#/add";
      } catch (err) {
        toast(err.message, "error");
        btn.disabled = false;
        form.pw.select();
      }
    });
  }

  function logout() {
    localStorage.removeItem(LS.key);
    state.info.admin = false;
    state.booksLoaded = false;
    state.scanItems = [];
    stopCamera();
    toast("已登出");
    if (location.hash === "#/" || location.hash === "") router();
    else location.hash = "#/";
  }

  // ───────────────────────── 啟動 ─────────────────────────

  async function init() {
    document.title = CFG.libraryName;
    $("#brand-name").textContent = CFG.libraryName;
    if (DEMO) {
      const banner = $("#demo-banner");
      banner.hidden = false;
      banner.innerHTML = `示範模式：資料只存在這個瀏覽器裡。<button type="button" class="link" id="demo-reset">重設示範資料</button>`;
      $("#demo-reset").addEventListener("click", async () => {
        if (!confirm("清除示範資料並重新開始？")) return;
        await ensureDemo();
        localStorage.removeItem(LS.key);
        window.TsundokuDemo.reset();
      });
    }
    try {
      const info = await call("info");
      state.info = { ...state.info, ...info };
      if (!info.admin && localStorage.getItem(LS.key)) localStorage.removeItem(LS.key);
    } catch (e) {
      view.innerHTML = `<section class="narrow"><h1>無法連線</h1><p class="error">${esc(e.message)}</p><p class="muted">請確認 config.js 中的 apiUrl 是否正確，以及 Apps Script 是否已部署。</p></section>`;
      return;
    }
    window.addEventListener("hashchange", router);
    router();
  }

  init();
})();
