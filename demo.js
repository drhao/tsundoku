/*
 * 示範模式：在瀏覽器裡模擬 Google 試算表與 Apps Script，
 * 直接執行真正的後端程式 apps-script/Code.gs，資料存在這個瀏覽器的 localStorage。
 * 還沒設定 config.js 的 apiUrl 時，網站會自動使用示範模式。
 */
(() => {
  "use strict";
  const STORE = "tsundoku_demo_v1";
  const DEMO_PASSWORD = "demo";
  let db = null;

  const load = () => {
    try { db = JSON.parse(localStorage.getItem(STORE)); } catch { db = null; }
    if (!db || !db.sheets) db = { sheets: {}, order: [], props: { ADMIN_PASSWORD: DEMO_PASSWORD } };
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
    window.ContentService = {
      MimeType: { JSON: "application/json" },
      createTextOutput(s) {
        const out = { setMimeType: () => out, getContent: () => s };
        return out;
      },
    };
  }

  const SAMPLE_BOOKS = [
    { title: "小王子", authors: "安東尼・聖修伯里", publisher: "示範出版社", tags: "經典, 童話", location: "客廳書櫃 A1",
      description: "這是示範用的書籍資料。正式使用時，掃描書背條碼就會自動帶入書名、作者與封面。" },
    { title: "人類大歷史", authors: "哈拉瑞", publisher: "示範出版社", tags: "歷史, 非小說", location: "客廳書櫃 A2" },
    { title: "The Little Prince", authors: "Antoine de Saint-Exupéry", language: "en", tags: "English", location: "書房 B1" },
  ];

  function rpc(body) {
    const out = window.doPost({ postData: { contents: JSON.stringify(body) } });
    return JSON.parse(out.getContent());
  }

  window.TsundokuDemo = {
    password: DEMO_PASSWORD,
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
        const today = new Date();
        const due = new Date(today.getTime() + 12 * 864e5).toISOString().slice(0, 10);
        rpc({ action: "borrow", id: list[list.length - 2].id, borrower: "示範借閱人", contact: "0912-000-000", due_date: due });
      }
    },
    async call(body) {
      await new Promise((r) => setTimeout(r, 120)); // 模擬網路延遲
      return rpc(body);
    },
    reset() { localStorage.removeItem(STORE); location.reload(); },
  };
})();
