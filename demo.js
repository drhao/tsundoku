/*
 * 示範模式：在瀏覽器裡模擬 Google 試算表與 Apps Script，
 * 直接執行真正的後端程式 apps-script/Code.gs，資料存在這個瀏覽器的 localStorage。
 * 還沒設定 config.js 的 apiUrl 時，網站會自動使用示範模式。
 */
(() => {
  "use strict";
  const STORE = "tsundoku_demo_v1";
  const DEMO_PASSWORD = "demo";
  const DEMO_CLIENT_ID = "demo-client-id";
  const DEMO_DOMAIN = "example.gov.tw";

  // 假的 Google 登入憑證：格式跟真的 ID token 一樣是三段，中間是 base64url 的 JSON
  const b64url = (str) => btoa(unescape(encodeURIComponent(str))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64url = (str) => decodeURIComponent(escape(atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4))));
  function makeToken(email, name) {
    email = String(email).trim().toLowerCase();
    const payload = {
      iss: "accounts.google.com", aud: DEMO_CLIENT_ID, email, email_verified: "true",
      name: name || email.split("@")[0], exp: Math.floor(Date.now() / 1000) + 3600,
    };
    if (email.endsWith("@" + DEMO_DOMAIN)) payload.hd = DEMO_DOMAIN; // 只有「機關帳號」才有 hd
    return "demo." + b64url(JSON.stringify(payload)) + ".sig";
  }
  let db = null;

  const load = () => {
    try { db = JSON.parse(localStorage.getItem(STORE)); } catch { db = null; }
    if (!db || !db.sheets) db = { sheets: {}, order: [], props: { ADMIN_PASSWORD: DEMO_PASSWORD } };
    // 示範模式預設開啟「Google 帳號登入」，用假的網域與管理員帳號模擬
    if (!db.props.DEMO_AUTH_INIT) {
      Object.assign(db.props, {
        DEMO_AUTH_INIT: "1",
        GOOGLE_CLIENT_ID: DEMO_CLIENT_ID,
        ALLOWED_DOMAIN: DEMO_DOMAIN,
        ADMIN_EMAILS: "admin@" + DEMO_DOMAIN,
      });
    }
  };
  const save = () => localStorage.setItem(STORE, JSON.stringify(db));
  // 試算表會把開頭的 ' 當成「純文字」記號，讀取時不會出現
  const norm = (v) => (typeof v === "string" && v.startsWith("'") ? v.slice(1) : v);

  function makeSheet(name) {
    const data = () => db.sheets[name];
    const width = () => Math.max(0, ...data().map((r) => r.length));
    const set = (r, c, v) => {
      const d = data();
      while (d.length < r) d.push([]);
      const row = d[r - 1];
      while (row.length < c) row.push("");
      row[c - 1] = norm(v);
    };
    const range = (r, c, nr = 1, nc = 1) => {
      const self = {
        setValue(v) { set(r, c, v); save(); return self; },
        setValues(vals) { vals.forEach((row, i) => row.forEach((v, j) => set(r + i, c + j, v))); save(); return self; },
        getValues() {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const row = data()[r - 1 + i] || [];
            out.push(Array.from({ length: nc }, (_, j) => (row[c - 1 + j] ?? "")));
          }
          return out;
        },
        setNumberFormat() { return self; },
        setFontWeight() { return self; },
      };
      return self;
    };
    return {
      getName: () => name,
      getDataRange: () => ({
        getValues() {
          const w = width();
          if (!data().length || !w) return [[""]];
          return data().map((row) => Array.from({ length: w }, (_, j) => (row[j] ?? "")));
        },
      }),
      getRange: range,
      getMaxRows: () => Math.max(1000, data().length),
      appendRow(row) { data().push(row.map(norm)); save(); },
      deleteRow(r) { data().splice(r - 1, 1); save(); },
      setFrozenRows() {},
    };
  }

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const spreadsheet = {
    getSheetByName: (n) => (db.sheets[n] ? makeSheet(n) : null),
    insertSheet: (n) => { db.sheets[n] = []; save(); return makeSheet(n); },
    getSpreadsheetTimeZone: () => timeZone,
  };

  function installStubs() {
    window.SpreadsheetApp = { getActiveSpreadsheet: () => spreadsheet, getActive: () => spreadsheet };
    window.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => (k in db.props ? db.props[k] : null),
        setProperty: (k, v) => { db.props[k] = String(v); save(); },
      }),
    };
    window.LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
    window.Session = { getScriptTimeZone: () => timeZone };
    window.Logger = { log: (...a) => console.info("[Apps Script]", ...a) };
    window.Utilities = {
      sleep() {},
      getUuid: () => crypto.randomUUID(),
      formatDate(d, tz, fmt) {
        const p = Object.fromEntries(
          new Intl.DateTimeFormat("en-CA", {
            timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23",
          }).formatToParts(d).map((x) => [x.type, x.value])
        );
        return fmt.replace("yyyy", p.year).replace("MM", p.month).replace("dd", p.day)
          .replace("HH", p.hour).replace("mm", p.minute);
      },
    };
    window.Utilities.DigestAlgorithm = { SHA_256: "SHA_256" };
    window.Utilities.computeDigest = (alg, text) => {
      let h = 2166136261; // 示範用的簡單雜湊（真的 Apps Script 用 SHA-256）
      for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
      return [h & 255, (h >> 8) & 255, (h >> 16) & 255, h >>> 24];
    };
    window.Utilities.base64EncodeWebSafe = (bytes) => btoa(String.fromCharCode(...bytes.map((b) => b & 255)));
    const memCache = {};
    window.CacheService = {
      getScriptCache: () => ({
        get: (k) => (memCache[k] && memCache[k].until > Date.now() ? memCache[k].v : null),
        put: (k, v, ttl) => { memCache[k] = { v, until: Date.now() + ttl * 1000 }; },
      }),
    };
    window.UrlFetchApp = {
      fetch(url) {
        const m = /id_token=([^&]+)/.exec(url);
        const token = m ? decodeURIComponent(m[1]) : "";
        let code = 400, body = { error: "invalid_token" };
        if (token.startsWith("demo.")) {
          try {
            const info = JSON.parse(unb64url(token.split(".")[1]));
            if (info.exp > Date.now() / 1000) { code = 200; body = info; }
          } catch { /* 無效 */ }
        }
        return { getResponseCode: () => code, getContentText: () => JSON.stringify(body) };
      },
    };
    window.ContentService = {
      MimeType: { JSON: "application/json" },
      createTextOutput(s) {
        const out = { setMimeType: () => out, getContent: () => s };
        return out;
      },
    };
  }

  const olCover = (isbn) => `https://covers.openlibrary.org/b/isbn/${isbn}-M.jpg`;
  const SAMPLE_BOOKS = [
    { title: "小王子", authors: "安東尼・聖修伯里", tags: "經典, 童話", location: "A1",
      description: "這是示範用的書籍資料。正式使用時，掃描書背條碼就會自動帶入書名、作者與封面。" },
    { title: "人類大歷史", authors: "哈拉瑞", tags: "歷史, 非小說", location: "A2" },
    { title: "The Little Prince", authors: "Antoine de Saint-Exupéry", language: "en", tags: "English, 經典", location: "B1" },
    { title: "被討厭的勇氣", authors: "岸見一郎、古賀史健", isbn: "9789861371955", cover: olCover("9789861371955"), tags: "心理, 非小說", location: "A3" },
    { title: "挪威的森林", authors: "村上春樹", isbn: "9789571340043", cover: olCover("9789571340043"), tags: "小說, 日本文學", location: "A1" },
    { title: "哈利波特：神秘的魔法石", authors: "J. K. Rowling", isbn: "9789573317241", cover: olCover("9789573317241"), tags: "小說, 奇幻", location: "B2" },
    { title: "公衛的十堂課", authors: "示範作者", tags: "公共衛生, 非小說", location: "C1" },
    { title: "流行病學入門", authors: "示範作者", tags: "公共衛生, 教科書", location: "C1" },
    { title: "原子習慣", authors: "詹姆斯・克利爾", tags: "自我成長, 非小說", location: "A3" },
    { title: "三體", authors: "劉慈欣", tags: "小說, 科幻", location: "B2" },
  ];

  function rpc(body) {
    const out = window.doPost({ postData: { contents: JSON.stringify(body) } });
    return JSON.parse(out.getContent());
  }

  window.TsundokuDemo = {
    password: DEMO_PASSWORD,
    domain: DEMO_DOMAIN,
    makeToken,
    boot(code) {
      load();
      installStubs();
      const s = document.createElement("script");
      s.textContent = code;
      document.head.appendChild(s);
      if (!db.sheets["書籍"]) {
        window.setup();
        SAMPLE_BOOKS.forEach((book) => rpc({ action: "add", key: DEMO_PASSWORD, book }));
        const list = rpc({ action: "list" }).books;
        const byTitle = (t) => list.find((b) => b.title === t).id;
        const dueIn = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
        const lend = (title, who, email, days) =>
          rpc({ action: "borrow", key: DEMO_PASSWORD, id: byTitle(title), borrower: who, contact: email, due_date: dueIn(days) });
        // 幾筆借閱紀錄，讓「熱門借閱」有東西可以顯示
        // 過去的借閱分散在前幾個月，借書卡上才有真實的日期
        const people = ["林怡君", "張志豪", "黃淑芬", "李建宏", "吳佩珊"];
        [["被討厭的勇氣", 5], ["原子習慣", 4], ["三體", 3]].forEach(([t, n], k) => {
          for (let i = 0; i < n; i++) {
            const who = people[(i + k) % people.length];
            const r = lend(t, who, `user${(i + k) % people.length + 1}@${DEMO_DOMAIN}`, 14);
            rpc({ action: "returnLoan", key: DEMO_PASSWORD, id: r.loan.id });
            const start = 40 + (n - i) * 35 + k * 7, len = 8 + ((i * 7 + k * 5) % 20);
            const t2 = window.readTable_("loans");
            window.updateRow_(t2, window.findRow_(t2, r.loan.id, ""), {
              borrowed_at: dueIn(-start), due_date: dueIn(-start + 14), returned_at: dueIn(-start + len),
            });
          }
        });
        // 目前借出中的書：把借出日往前調，才看得出「已借出幾天」和逾期
        const backdate = (r, borrowedDaysAgo, dueInDays) => {
          const t = window.readTable_("loans");
          window.updateRow_(t, window.findRow_(t, r.loan.id, ""), { borrowed_at: dueIn(-borrowedDaysAgo), due_date: dueIn(dueInDays) });
        };
        backdate(lend("人類大歷史", "王小明", "wang@" + DEMO_DOMAIN, 14), 9, 5);
        backdate(lend("三體", "陳大文", "chen@" + DEMO_DOMAIN, 14), 23, -9);
        // 一位同仁自己取了借書卡上的名字、一位選了不公開紀錄
        const nt = window.nicknameTable_(true);
        window.appendRow_(nt, { id: window.nextId_(nt), email: "user1@" + DEMO_DOMAIN, nickname: "林愛看書", updated_at: window.now_() });
        window.appendRow_(nt, { id: window.nextId_(nt), email: "user2@" + DEMO_DOMAIN, nickname: "", private: "是", updated_at: window.now_() });
      }
    },
    async call(body) {
      await new Promise((r) => setTimeout(r, 120)); // 模擬網路延遲
      return rpc(body);
    },
    reset() { localStorage.removeItem(STORE); location.reload(); },
  };
})();
