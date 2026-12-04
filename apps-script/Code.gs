/**
 * 積讀 Tsundoku｜Google Apps Script 後端
 *
 * 這支程式把 Google 試算表當成資料庫，提供網站讀寫書目與借閱紀錄。
 * 安裝步驟請看 README.md，簡單說：
 *   1. 在 Google 試算表開啟「擴充功能 → Apps Script」，把這個檔案的內容整個貼上。
 *   2. 選擇 setup 函式並執行一次：會建立工作表，並在「執行記錄」顯示管理密碼。
 *   3. 部署為「網頁應用程式」（執行身分：我；誰可以存取：所有人），把網址填進網站的 config.js。
 *
 * 管理密碼存在「專案設定 → 指令碼屬性 → ADMIN_PASSWORD」，可以隨時在那裡修改。
 */

const LOAN_DAYS = 30;       // 預設借期（天）
const MAX_LOAN_DAYS = 365;  // 借期上限（天）

// 欄位定義：[程式用的代號, 試算表標題]。程式靠標題找欄位，所以欄位順序可以自由調整，但標題文字請勿修改。
const BOOK_COLUMNS = [
  ["id", "編號"], ["isbn", "ISBN"], ["title", "書名"], ["subtitle", "副標題"],
  ["authors", "作者"], ["publisher", "出版社"], ["published", "出版日期"], ["pages", "頁數"],
  ["language", "語言"], ["tags", "標籤"], ["location", "擺放位置"], ["lendable", "可外借"],
  ["cover", "封面網址"], ["description", "簡介"], ["notes", "備註"],
  ["created_at", "建檔時間"], ["updated_at", "更新時間"],
];
const LOAN_COLUMNS = [
  ["id", "編號"], ["book_id", "書籍編號"], ["book_title", "書名"], ["borrower", "借閱人"],
  ["contact", "聯絡方式"], ["note", "備註"], ["borrowed_at", "借出日"], ["due_date", "應還日"],
  ["returned_at", "歸還日"],
];
const TABLES = {
  books: { sheet: "書籍", columns: BOOK_COLUMNS },
  loans: { sheet: "借閱紀錄", columns: LOAN_COLUMNS },
};
const EDITABLE_BOOK_FIELDS = [
  "isbn", "title", "subtitle", "authors", "publisher", "published", "pages", "language",
  "tags", "location", "lendable", "cover", "description", "notes",
];
// 訪客看得到的欄位（擺放位置、備註只有管理者看得到）
const GUEST_BOOK_FIELDS = [
  "id", "isbn", "title", "subtitle", "authors", "publisher", "published", "pages",
  "language", "tags", "lendable", "cover", "created_at",
];
const FIELD_LIMITS = { description: 5000, notes: 1000, cover: 1000 };

// ───────────────────────── 入口 ─────────────────────────

function doGet() {
  return jsonOut_({ ok: true, app: "tsundoku", message: "Tsundoku API 運作中，請使用網站操作。" });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || "{}") || {};
  } catch (err) {
    return jsonOut_({ error: "請求格式錯誤" });
  }
  try {
    return jsonOut_(dispatch_(req));
  } catch (err) {
    return jsonOut_({ error: (err && err.message) || String(err) });
  }
}

const ACTIONS = {
  info:       { run: actionInfo_ },
  login:      { run: actionLogin_ },
  list:       { run: actionList_ },
  get:        { run: actionGet_ },
  borrow:     { run: actionBorrow_, write: true },
  add:        { run: actionAdd_, admin: true, write: true },
  update:     { run: actionUpdate_, admin: true, write: true },
  remove:     { run: actionRemove_, admin: true, write: true },
  loans:      { run: actionLoans_, admin: true },
  returnLoan: { run: actionReturnLoan_, admin: true, write: true },
  updateLoan: { run: actionUpdateLoan_, admin: true, write: true },
  removeLoan: { run: actionRemoveLoan_, admin: true, write: true },
};

let TODAY_CACHE_ = null;

function dispatch_(req) {
  TODAY_CACHE_ = null;
  const action = ACTIONS[req.action];
  if (!action) throw new Error("未知的操作：" + req.action);
  const admin = checkKey_(req.key);
  if (action.admin && !admin) throw new Error("需要管理員權限，請重新登入");
  if (!action.write) return action.run(req, admin);
  // 寫入時上鎖，避免兩個人同時借同一本書
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return action.run(req, admin);
  } finally {
    lock.releaseLock();
  }
}

function checkKey_(key) {
  if (!key) return false;
  const pw = PropertiesService.getScriptProperties().getProperty("ADMIN_PASSWORD");
  if (pw && String(key) === pw) return true;
  Utilities.sleep(1000); // 放慢猜密碼的速度
  return false;
}

// ───────────────────────── 操作 ─────────────────────────

function actionInfo_(req, admin) {
  return { admin: admin, loanDays: LOAN_DAYS, today: today_() };
}

function actionLogin_(req) {
  if (!checkKey_(req.password)) throw new Error("密碼不正確");
  return { ok: true };
}

function actionList_(req, admin) {
  const active = activeLoansByBook_();
  const books = readTable_("books").rows.map(function (b) {
    return bookOut_(b, admin, active[b.id], false);
  });
  books.reverse(); // 最新建檔的在前面
  return { books: books };
}

function actionGet_(req, admin) {
  const book = findRow_(readTable_("books"), req.id, "找不到這本書，可能已被刪除");
  const loans = readTable_("loans").rows.filter(function (l) { return l.book_id === book.id; });
  const active = loans.filter(function (l) { return !l.returned_at; })[0];
  const out = { book: bookOut_(book, admin, active, true) };
  if (admin) out.loans = loans.map(function (l) { return loanOut_(l, true); }).reverse();
  return out;
}

function actionBorrow_(req, admin) {
  const book = findRow_(readTable_("books"), req.id, "找不到這本書，可能已被刪除");
  if (!parseBool_(book.lendable)) throw new Error("這本書不開放外借");
  const loans = readTable_("loans");
  if (loans.rows.some(function (l) { return l.book_id === book.id && !l.returned_at; })) {
    throw new Error("這本書剛剛已經被借走了");
  }
  const borrower = clip_(req.borrower, 50);
  if (!borrower) throw new Error("請填寫借閱人名字");
  const today = today_();
  const due = clip_(req.due_date, 10) || addDays_(today, LOAN_DAYS);
  if (!isDate_(due) || due < today) throw new Error("預計歸還日不正確");
  if (due > addDays_(today, MAX_LOAN_DAYS)) throw new Error("借期最長一年");
  const loan = {
    id: nextId_(loans), book_id: book.id, book_title: book.title, borrower: borrower,
    contact: clip_(req.contact, 100), note: clip_(req.note, 200),
    borrowed_at: today, due_date: due, returned_at: "",
  };
  appendRow_(loans, loan);
  return { loan: loanOut_(loan, admin) };
}

function actionAdd_(req) {
  const books = readTable_("books");
  const data = cleanBook_(req.book || {}, false);
  const now = now_();
  const book = Object.assign({ lendable: "是" }, data, { id: nextId_(books), created_at: now, updated_at: now });
  appendRow_(books, book);
  return { book: bookOut_(book, true, null, true) };
}

function actionUpdate_(req) {
  const books = readTable_("books");
  const book = findRow_(books, req.id, "找不到這本書，可能已被刪除");
  const changes = cleanBook_(req.book || {}, true);
  changes.updated_at = now_();
  updateRow_(books, book, changes);
  const merged = Object.assign({}, book, changes);
  return { book: bookOut_(merged, true, activeLoansByBook_()[book.id], true) };
}

function actionRemove_(req) {
  const books = readTable_("books");
  const book = findRow_(books, req.id, "找不到這本書，可能已被刪除");
  books.sheet.deleteRow(book._row);
  return { ok: true };
}

function actionLoans_(req) {
  const books = {};
  readTable_("books").rows.forEach(function (b) { books[b.id] = b; });
  let loans = readTable_("loans").rows;
  if (req.status !== "all") loans = loans.filter(function (l) { return !l.returned_at; });
  return {
    loans: loans.map(function (l) {
      const o = loanOut_(l, true);
      const b = books[l.book_id];
      o.book_exists = !!b;
      o.cover = b ? b.cover : "";
      o.authors = b ? b.authors : "";
      if (b) o.book_title = b.title;
      return o;
    }).reverse(),
  };
}

function actionReturnLoan_(req) {
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  if (loan.returned_at) throw new Error("這筆借閱已經歸還了");
  const changes = { returned_at: today_() };
  updateRow_(loans, loan, changes);
  return { loan: loanOut_(Object.assign({}, loan, changes), true) };
}

function actionUpdateLoan_(req) {
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  const changes = {};
  if ("due_date" in req) {
    const d = clip_(req.due_date, 10);
    if (!isDate_(d)) throw new Error("日期格式不正確");
    changes.due_date = d;
  }
  if ("borrower" in req) {
    changes.borrower = clip_(req.borrower, 50);
    if (!changes.borrower) throw new Error("請填寫借閱人名字");
  }
  if ("contact" in req) changes.contact = clip_(req.contact, 100);
  if ("note" in req) changes.note = clip_(req.note, 200);
  updateRow_(loans, loan, changes);
  return { loan: loanOut_(Object.assign({}, loan, changes), true) };
}

function actionRemoveLoan_(req) {
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  loans.sheet.deleteRow(loan._row);
  return { ok: true };
}

// ───────────────────────── 輸出格式 ─────────────────────────

function bookOut_(b, admin, loan, full) {
  const o = {};
  GUEST_BOOK_FIELDS.forEach(function (k) { o[k] = b[k] === undefined ? "" : b[k]; });
  o.id = Number(b.id);
  o.isbn = String(b.isbn || "");
  o.pages = Number(b.pages) || "";
  o.lendable = parseBool_(b.lendable);
  if (admin) {
    o.location = b.location || "";
    o.notes = b.notes || "";
  }
  if (full) o.description = b.description || "";
  o.loan = loan ? loanOut_(loan, admin) : null;
  return o;
}

function loanOut_(l, admin) {
  const o = {
    id: Number(l.id), book_id: Number(l.book_id),
    borrowed_at: String(l.borrowed_at || ""), due_date: String(l.due_date || ""),
    returned_at: String(l.returned_at || ""),
  };
  o.overdue = !o.returned_at && !!o.due_date && o.due_date < today_();
  if (admin) {
    o.borrower = l.borrower || "";
    o.contact = String(l.contact || "");
    o.note = l.note || "";
    o.book_title = l.book_title || "";
  }
  return o;
}

function cleanBook_(src, partial) {
  const out = {};
  EDITABLE_BOOK_FIELDS.forEach(function (k) {
    if (!(k in src)) return;
    const v = src[k];
    if (k === "lendable") {
      out[k] = parseBool_(v) ? "是" : "否";
    } else if (k === "pages") {
      const n = parseInt(v, 10);
      out[k] = n > 0 ? n : "";
    } else if (k === "isbn") {
      out[k] = String(v == null ? "" : v).replace(/[^0-9Xx]/g, "").toUpperCase().slice(0, 13);
    } else if (k === "cover") {
      const url = clip_(v, FIELD_LIMITS.cover);
      out[k] = /^https?:\/\//i.test(url) ? url : "";
    } else {
      out[k] = clip_(v, FIELD_LIMITS[k] || 300);
    }
  });
  if ((!partial || "title" in out) && !out.title) throw new Error("書名必填");
  return out;
}

// ───────────────────────── 試算表存取 ─────────────────────────

function readTable_(name) {
  const def = TABLES[name];
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.sheet);
  if (!sheet) throw new Error("找不到工作表「" + def.sheet + "」，請先在 Apps Script 執行 setup");
  const values = sheet.getDataRange().getValues();
  const header = (values[0] || []).map(function (h) { return String(h).trim(); });
  const index = {};
  def.columns.forEach(function (col) {
    const i = header.indexOf(col[1]);
    if (i < 0) throw new Error("工作表「" + def.sheet + "」缺少欄位「" + col[1] + "」，請重新執行 setup");
    index[col[0]] = i;
  });
  const tz = tz_();
  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const row = { _row: r + 1 };
    def.columns.forEach(function (col) { row[col[0]] = cell_(values[r][index[col[0]]], tz); });
    row.id = Number(row.id) || 0;
    if ("book_id" in row) row.book_id = Number(row.book_id) || 0;
    if (row.id) rows.push(row);
  }
  return { name: name, sheet: sheet, index: index, width: header.length, rows: rows };
}

function cell_(v, tz) {
  if (v instanceof Date) {
    const hasTime = v.getHours() || v.getMinutes();
    return Utilities.formatDate(v, tz, hasTime ? "yyyy-MM-dd HH:mm" : "yyyy-MM-dd");
  }
  if (v === null || v === undefined) return "";
  return typeof v === "string" ? v.trim() : v;
}

function findRow_(table, id, message) {
  const n = Number(id);
  const row = table.rows.filter(function (r) { return r.id === n; })[0];
  if (!row) throw new Error(message);
  return row;
}

function appendRow_(table, obj) {
  const row = [];
  for (let i = 0; i < table.width; i++) row.push("");
  Object.keys(table.index).forEach(function (k) {
    if (k in obj) row[table.index[k]] = safeCell_(obj[k]);
  });
  table.sheet.appendRow(row);
}

function updateRow_(table, rowObj, changes) {
  Object.keys(changes).forEach(function (k) {
    if (k in table.index) {
      table.sheet.getRange(rowObj._row, table.index[k] + 1).setValue(safeCell_(changes[k]));
    }
  });
}

// 以 = + - @ 開頭的文字會被試算表當成公式，前面加 ' 讓它保持純文字
function safeCell_(v) {
  if (typeof v === "string" && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}

// 用遞增序號當編號，刪除後也不會重複使用
function nextId_(table) {
  const props = PropertiesService.getScriptProperties();
  const key = "SEQ_" + table.name;
  let max = Number(props.getProperty(key)) || 0;
  table.rows.forEach(function (r) { if (r.id > max) max = r.id; });
  props.setProperty(key, String(max + 1));
  return max + 1;
}

function activeLoansByBook_() {
  const map = {};
  readTable_("loans").rows.forEach(function (l) { if (!l.returned_at) map[l.book_id] = l; });
  return map;
}

// ───────────────────────── 小工具 ─────────────────────────

function tz_() {
  return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || Session.getScriptTimeZone();
}
function today_() {
  if (!TODAY_CACHE_) TODAY_CACHE_ = Utilities.formatDate(new Date(), tz_(), "yyyy-MM-dd");
  return TODAY_CACHE_;
}
function now_() {
  return Utilities.formatDate(new Date(), tz_(), "yyyy-MM-dd HH:mm");
}
function addDays_(iso, n) {
  const p = String(iso).split("-").map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
}
function isDate_(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
}
function clip_(v, n) {
  return String(v == null ? "" : v).trim().slice(0, n);
}
function parseBool_(v) {
  if (v === false) return false;
  const s = String(v == null ? "" : v).trim().toLowerCase();
  return ["否", "不", "no", "n", "false", "0", "x"].indexOf(s) < 0;
}
function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ───────────────────────── 第一次設定 ─────────────────────────

/**
 * 第一次使用時執行：建立「書籍」「借閱紀錄」兩個工作表，並產生管理密碼。
 * 重複執行也沒關係，不會清掉已有的資料。
 */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(TABLES).forEach(function (name) {
    const def = TABLES[name];
    const labels = def.columns.map(function (c) { return c[1]; });
    let sheet = ss.getSheetByName(def.sheet);
    if (!sheet) sheet = ss.insertSheet(def.sheet);
    const existing = (sheet.getDataRange().getValues()[0] || []).map(function (h) { return String(h).trim(); });
    if (existing.join("") === "") {
      sheet.getRange(1, 1, sheet.getMaxRows(), labels.length).setNumberFormat("@");
      sheet.getRange(1, 1, 1, labels.length).setValues([labels]).setFontWeight("bold");
      sheet.setFrozenRows(1);
    } else {
      const missing = labels.filter(function (l) { return existing.indexOf(l) < 0; });
      if (missing.length) {
        sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]).setFontWeight("bold");
      }
    }
  });
  const props = PropertiesService.getScriptProperties();
  let pw = props.getProperty("ADMIN_PASSWORD");
  if (!pw) {
    pw = Utilities.getUuid().replace(/-/g, "").slice(0, 10);
    props.setProperty("ADMIN_PASSWORD", pw);
  }
  Logger.log("✅ 設定完成！你的管理密碼是：" + pw);
  Logger.log("想改密碼：左側「專案設定」→ 指令碼屬性 → 修改 ADMIN_PASSWORD");
  return pw;
}
