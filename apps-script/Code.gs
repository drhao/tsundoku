/**
 * 積讀 Tsundoku｜Google Apps Script 後端
 *
 * 這支程式把 Google 試算表當成資料庫，提供網站讀寫書目與借閱紀錄。
 * 安裝步驟請看 README.md，簡單說：
 *   1. 在 Google 試算表開啟「擴充功能 → Apps Script」，把這個檔案的內容整個貼上。
 *   2. 選擇 setup 函式並執行一次：會建立工作表，並在「執行記錄」顯示管理密碼。
 *   3. 部署為「網頁應用程式」（執行身分：我；誰可以存取：所有人），把網址填進網站的 config.js。
 *
 * 設定都放在「專案設定 → 指令碼屬性」：
 *   ADMIN_PASSWORD         管理密碼（setup 自動產生，可修改）
 *   GOOGLE_CLIENT_ID       Google 登入用的用戶端 ID；有填才會啟用「用 Google 帳號登入借書」
 *   ALLOWED_DOMAIN         允許登入的網域，例如 example.gov.tw（多個用逗號分隔）
 *   ADMIN_EMAILS           管理員 Email（多個用逗號分隔），用這些帳號登入就是管理員
 *   SELF_RETURN            借閱人能否自己按「歸還」：是／否（預設：是）
 *   BROWSE_REQUIRES_LOGIN  看書單也要先登入：是／否（預設：否）
 */

const LOAN_DAYS = 30;       // 預設借期（天）
const MAX_LOAN_DAYS = 365;  // 借期上限（天）

// 欄位定義：[程式用的代號, 試算表標題]。程式靠標題找欄位，欄位順序可以自由調整，但標題文字請勿修改。
// 缺少的欄位會自動加在最右邊。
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
  ["returned_at", "歸還日"], ["borrower_email", "借閱人Email"], ["returned_by", "歸還登記人"],
];
const TABLES = {
  books: { sheet: "書籍", columns: BOOK_COLUMNS },
  loans: { sheet: "借閱紀錄", columns: LOAN_COLUMNS },
  nicknames: { sheet: "暱稱", columns: [["id", "編號"], ["email", "Email"], ["nickname", "暱稱"], ["private", "不公開紀錄"], ["updated_at", "更新時間"]] },
};
const EDITABLE_BOOK_FIELDS = [
  "isbn", "title", "subtitle", "authors", "publisher", "published", "pages", "language",
  "tags", "location", "lendable", "cover", "description", "notes",
];
// 一般使用者看得到的欄位（擺放位置、備註只有管理者看得到）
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
    return jsonOut_({ error: (err && err.message) || String(err), code: (err && err.code) || "" });
  }
}

// admin：限管理員；member：限已登入者（或管理員）；browse：設定「看書單也要登入」時需登入
const ACTIONS = {
  info:       { run: actionInfo_ },
  login:      { run: actionLogin_ },
  list:       { run: actionList_, browse: true },
  get:        { run: actionGet_, browse: true },
  borrow:     { run: actionBorrow_, write: true },
  myLoans:    { run: actionMyLoans_, member: true },
  returnMine: { run: actionReturnMine_, member: true, write: true },
  setNickname: { run: actionSetNickname_, member: true, write: true },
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
  const ctx = { user: null, authError: "" };
  try {
    ctx.user = verifyUser_(req.idToken);
  } catch (err) {
    ctx.authError = err.message;
    ctx.authCode = err.code || "AUTH_EXPIRED";
  }
  ctx.admin = checkKey_(req.key) || !!(ctx.user && adminEmails_().indexOf(ctx.user.email) >= 0);
  ctx.member = !!ctx.user || ctx.admin;

  if (action.admin && !ctx.admin) throw err_("需要管理員權限，請重新登入", "ADMIN_REQUIRED");
  if ((action.member || (action.browse && browseRequiresLogin_())) && !ctx.member) {
    throw err_(ctx.authError || "請先用 Google 帳號登入", ctx.authCode || "LOGIN_REQUIRED");
  }
  if (!action.write) return action.run(req, ctx);
  // 寫入時上鎖，避免兩個人同時借同一本書
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return action.run(req, ctx);
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────── 身分驗證 ─────────────────────────

function checkKey_(key) {
  if (!key) return false;
  const pw = prop_("ADMIN_PASSWORD");
  if (pw && String(key) === pw) return true;
  Utilities.sleep(1000); // 放慢猜密碼的速度
  return false;
}

function googleMode_() { return !!prop_("GOOGLE_CLIENT_ID"); }
function allowedDomains_() { return listProp_("ALLOWED_DOMAIN"); }
function adminEmails_() { return listProp_("ADMIN_EMAILS"); }
function selfReturn_() { return parseBool_(prop_("SELF_RETURN") || "是"); }
function browseRequiresLogin_() { return googleMode_() && parseBool_(prop_("BROWSE_REQUIRES_LOGIN") || "否"); }

/**
 * 驗證網站送來的 Google 登入憑證（ID token），回傳 { email, name, picture }。
 * 沒有憑證或沒啟用 Google 登入時回傳 null；憑證無效時丟出錯誤。
 */
function verifyUser_(token) {
  if (!token) return null;
  const clientId = prop_("GOOGLE_CLIENT_ID");
  if (!clientId) return null;
  token = String(token);
  const cache = CacheService.getScriptCache();
  const cacheKey = "tok_" + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)
  );
  const hit = cache.get(cacheKey);
  if (hit) return JSON.parse(hit);

  const res = UrlFetchApp.fetch(
    "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(token),
    { muteHttpExceptions: true }
  );
  if (res.getResponseCode() !== 200) throw err_("登入已過期，請重新登入", "AUTH_EXPIRED");
  const info = JSON.parse(res.getContentText());
  const now = Math.floor(Date.now() / 1000);
  if (info.aud !== clientId) throw err_("登入資訊不正確，請重新登入", "AUTH_EXPIRED");
  if (["accounts.google.com", "https://accounts.google.com"].indexOf(info.iss) < 0) {
    throw err_("登入資訊不正確，請重新登入", "AUTH_EXPIRED");
  }
  if (!(Number(info.exp) > now)) throw err_("登入已過期，請重新登入", "AUTH_EXPIRED");
  if (String(info.email_verified) !== "true") throw err_("這個 Google 帳號的 Email 尚未驗證", "AUTH_DENIED");

  const domains = allowedDomains_();
  // 用 hd（Google Workspace 網域）判斷，不用 Email 後綴：個人 Google 帳號也可能掛著機關 Email
  if (domains.length && domains.indexOf(String(info.hd || "").toLowerCase()) < 0) {
    throw err_("只有 " + domains.join("、") + " 的帳號可以登入", "AUTH_DENIED");
  }
  const email = String(info.email).toLowerCase();
  const user = { email: email, name: info.name || email.split("@")[0], picture: info.picture || "" };
  const ttl = Math.min(Number(info.exp) - now, 21600);
  if (ttl > 30) cache.put(cacheKey, JSON.stringify(user), ttl);
  return user;
}

// ───────────────────────── 操作 ─────────────────────────

function actionInfo_(req, ctx) {
  const out = {
    admin: ctx.admin, loanDays: LOAN_DAYS, today: today_(),
    user: ctx.user, authError: ctx.authError || "",
    auth: { mode: "none" },
  };
  if (googleMode_()) {
    out.auth = {
      mode: "google", clientId: prop_("GOOGLE_CLIENT_ID"), domains: allowedDomains_(),
      selfReturn: selfReturn_(), browseRequiresLogin: browseRequiresLogin_(),
    };
  }
  return out;
}

function actionLogin_(req) {
  if (!checkKey_(req.password)) throw new Error("密碼不正確");
  return { ok: true };
}

function actionList_(req, ctx) {
  const active = {};
  const counts = {};
  readTable_("loans").rows.forEach(function (l) {
    counts[l.book_id] = (counts[l.book_id] || 0) + 1;
    if (!l.returned_at) active[l.book_id] = l;
  });
  const books = readTable_("books").rows.map(function (b) {
    const o = bookOut_(b, ctx, active[b.id], false);
    o.borrow_count = counts[b.id] || 0;
    return o;
  });
  books.reverse(); // 最新建檔的在前面
  return { books: books };
}

function actionGet_(req, ctx) {
  const book = findRow_(readTable_("books"), req.id, "找不到這本書，可能已被刪除");
  const loans = readTable_("loans").rows.filter(function (l) { return l.book_id === book.id; });
  const active = loans.filter(function (l) { return !l.returned_at; })[0];
  const out = { book: bookOut_(book, ctx, active, true) };
  out.book.borrow_count = loans.length;
  // 借書卡：大家都看得到借還日期；真實姓名只有管理員和借閱人本人看得到（loanOut_ 會過濾），
  // 其他人看到的是暱稱或化名
  const names = ctx.admin ? [] : cardNames_(book, loans);
  out.loans = loans.map(function (l, i) {
    const o = loanOut_(l, ctx);
    if (!ctx.admin && !o.mine && names[i]) o.borrower_alias = names[i];
    return o;
  }).reverse();
  return out;
}

function actionBorrow_(req, ctx) {
  let borrower, contact, email = "";
  if (googleMode_()) {
    if (!ctx.member) throw err_(ctx.authError || "請先用 Google 帳號登入再借書", ctx.authCode || "LOGIN_REQUIRED");
    if (ctx.admin && clip_(req.borrower, 50)) {
      // 管理員代為登記借給別人
      borrower = clip_(req.borrower, 50);
      contact = clip_(req.contact, 100);
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact)) email = contact.toLowerCase();
    } else if (ctx.user) {
      borrower = ctx.user.name;
      contact = ctx.user.email;
      email = ctx.user.email;
    } else {
      throw new Error("請填寫借閱人名字");
    }
  } else {
    borrower = clip_(req.borrower, 50);
    contact = clip_(req.contact, 100);
    if (!borrower) throw new Error("請填寫借閱人名字");
  }

  const book = findRow_(readTable_("books"), req.id, "找不到這本書，可能已被刪除");
  if (!parseBool_(book.lendable)) throw new Error("這本書不開放外借");
  const loans = readTable_("loans");
  if (loans.rows.some(function (l) { return l.book_id === book.id && !l.returned_at; })) {
    throw new Error("這本書剛剛已經被借走了");
  }
  const today = today_();
  const due = clip_(req.due_date, 10) || addDays_(today, LOAN_DAYS);
  if (!isDate_(due) || due < today) throw new Error("預計歸還日不正確");
  if (due > addDays_(today, MAX_LOAN_DAYS)) throw new Error("借期最長一年");
  const loan = {
    id: nextId_(loans), book_id: book.id, book_title: book.title, borrower: borrower,
    contact: contact, note: clip_(req.note, 200), borrowed_at: today, due_date: due,
    returned_at: "", borrower_email: email, returned_by: "",
  };
  appendRow_(loans, loan);
  return { loan: loanOut_(loan, ctx) };
}

function actionMyLoans_(req, ctx) {
  if (!ctx.user) return { loans: [] };
  const books = booksById_();
  const loans = readTable_("loans").rows
    .filter(function (l) { return l.borrower_email && l.borrower_email === ctx.user.email; })
    .map(function (l) { return withBook_(loanOut_(l, ctx), books[l.book_id]); })
    .reverse();
  return { loans: loans, selfReturn: selfReturn_(), card: myCardName_(ctx) };
}

function actionReturnMine_(req, ctx) {
  if (!selfReturn_()) throw new Error("請把書交給管理員登記歸還");
  if (!ctx.user) throw err_("請先用 Google 帳號登入", "LOGIN_REQUIRED");
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  if (loan.borrower_email !== ctx.user.email) throw new Error("只能歸還自己借的書");
  if (loan.returned_at) throw new Error("這本書已經歸還了");
  const changes = { returned_at: today_(), returned_by: ctx.user.email };
  updateRow_(loans, loan, changes);
  return { loan: loanOut_(Object.assign({}, loan, changes), ctx) };
}

function actionAdd_(req, ctx) {
  const books = readTable_("books");
  const data = cleanBook_(req.book || {}, false);
  const now = now_();
  const book = Object.assign({ lendable: "是" }, data, { id: nextId_(books), created_at: now, updated_at: now });
  appendRow_(books, book);
  return { book: bookOut_(book, ctx, null, true) };
}

function actionUpdate_(req, ctx) {
  const books = readTable_("books");
  const book = findRow_(books, req.id, "找不到這本書，可能已被刪除");
  const changes = cleanBook_(req.book || {}, true);
  changes.updated_at = now_();
  updateRow_(books, book, changes);
  const merged = Object.assign({}, book, changes);
  return { book: bookOut_(merged, ctx, activeLoansByBook_()[book.id], true) };
}

function actionRemove_(req) {
  const books = readTable_("books");
  const book = findRow_(books, req.id, "找不到這本書，可能已被刪除");
  books.sheet.deleteRow(book._row);
  return { ok: true };
}

function actionLoans_(req, ctx) {
  const books = booksById_();
  let loans = readTable_("loans").rows;
  if (req.status !== "all") loans = loans.filter(function (l) { return !l.returned_at; });
  return {
    loans: loans.map(function (l) { return withBook_(loanOut_(l, ctx), books[l.book_id]); }).reverse(),
  };
}

function actionReturnLoan_(req, ctx) {
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  if (loan.returned_at) throw new Error("這筆借閱已經歸還了");
  const changes = { returned_at: today_(), returned_by: ctx.user ? ctx.user.email : "管理員" };
  updateRow_(loans, loan, changes);
  return { loan: loanOut_(Object.assign({}, loan, changes), ctx) };
}

function actionUpdateLoan_(req, ctx) {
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
  return { loan: loanOut_(Object.assign({}, loan, changes), ctx) };
}

function actionRemoveLoan_(req) {
  const loans = readTable_("loans");
  const loan = findRow_(loans, req.id, "找不到這筆借閱紀錄");
  loans.sheet.deleteRow(loan._row);
  return { ok: true };
}

// ───────────────────────── 輸出格式 ─────────────────────────

function bookOut_(b, ctx, loan, full) {
  const o = {};
  GUEST_BOOK_FIELDS.forEach(function (k) { o[k] = b[k] === undefined ? "" : b[k]; });
  o.id = Number(b.id);
  o.isbn = String(b.isbn || "");
  o.pages = Number(b.pages) || "";
  o.lendable = parseBool_(b.lendable);
  if (ctx.admin) {
    o.location = b.location || "";
    o.notes = b.notes || "";
  }
  if (full) o.description = b.description || "";
  o.loan = loan ? loanOut_(loan, ctx) : null;
  return o;
}

function loanOut_(l, ctx) {
  const o = {
    id: Number(l.id), book_id: Number(l.book_id),
    borrowed_at: String(l.borrowed_at || ""), due_date: String(l.due_date || ""),
    returned_at: String(l.returned_at || ""),
  };
  o.overdue = !o.returned_at && !!o.due_date && o.due_date < today_();
  o.mine = !!(ctx.user && l.borrower_email && l.borrower_email === ctx.user.email);
  if (ctx.admin || o.mine) {
    o.borrower = l.borrower || "";
    o.contact = String(l.contact || "");
    o.note = l.note || "";
    o.book_title = l.book_title || "";
  }
  if (ctx.admin) {
    o.borrower_email = l.borrower_email || "";
    o.returned_by = l.returned_by || "";
  }
  return o;
}

// ───────────────────────── 借書卡化名與暱稱 ─────────────────────────
// 借書卡上給其他人看的名字（真實姓名只有管理員和本人看得到），每個人可以在「我的借閱」選：
//  - 固定化名（預設）：真實的姓＋隨機的名，例如 陳大文 → 陳小樹，每本書都一樣。
//  - 自訂名字：姓沿用真實姓氏，名自己取，不能跟別人重複。
//  - 不公開紀錄：每本書顯示不同的隨機化名，沒辦法靠名字串起這個人借過哪些書。
// 化名用 Script Properties 裡的隨機鹽算出來，別人拿名單也算不回真名。
const GIVEN_ALIASES_ = [
  "小明", "小華", "大文", "小美", "志明", "阿土", "阿花", "小強", "美玲", "大同",
  "大明", "小雲", "小芳", "小寶", "阿嬌", "小翠", "小涵", "小胖", "小蘭", "小魚",
  "小樹", "小書", "小葉", "單單", "小白", "小熊", "阿福", "小虎", "小兔", "阿寶",
  "小米", "小豆", "小橘", "小桃", "小松", "小鹿", "小貓", "小狗", "阿喵", "阿汪",
  "小星", "小月", "小風", "小雨", "小山", "小河", "小禾", "小麥",
];
const FALLBACK_SURNAMES_ = ["王", "李", "張", "陳", "林", "黃", "吳", "劉"];
const COMPOUND_SURNAMES_ = ["歐陽", "司馬", "諸葛", "上官", "司徒", "東方", "皇甫", "長孫", "慕容", "令狐", "夏侯", "張簡", "范姜", "鍾離", "公孫", "端木", "尉遲"];
const NICKNAME_MAX = 8; // 暱稱「名」的字數上限

// 從真實姓名取出中文姓氏；英文名字等取不出來時回傳空字串
function surnameOf_(name) {
  const chars = Array.from(String(name || "").trim());
  if (!chars.length || !/[\u3400-\u9fff\uf900-\ufaff]/.test(chars[0])) return "";
  if (chars.length > 2 && COMPOUND_SURNAMES_.indexOf(chars[0] + chars[1]) >= 0) return chars[0] + chars[1];
  return chars[0];
}
function aliasSalt_() {
  const props = PropertiesService.getScriptProperties();
  let salt = props.getProperty("ALIAS_SALT");
  if (!salt) {
    salt = Utilities.getUuid();
    props.setProperty("ALIAS_SALT", salt);
  }
  return salt;
}
function hashIndex_(text, n) {
  const d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text);
  return (((d[0] & 255) << 16) | ((d[1] & 255) << 8) | (d[2] & 255)) % n;
}

// 暱稱工作表是後來加的：舊的試算表沒有這張表時，讀取當作空的，寫入時再建立
function nicknameTable_(create) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(TABLES.nicknames.sheet)) {
    if (!create) return null;
    ensureSheet_("nicknames");
  }
  return readTable_("nicknames");
}
// email → { nickname, private }
function cardPrefs_() {
  const t = nicknameTable_(false);
  const map = {};
  if (t) t.rows.forEach(function (r) {
    if (r.email) map[String(r.email).toLowerCase()] = { nickname: String(r.nickname || ""), private: r.private === "是" };
  });
  return map;
}

// 真實姓氏＋雜湊挑出來的名；avoid 裡已經用掉的名字會往下一個找
function pickAlias_(seed, realName, avoid) {
  const sur = surnameOf_(realName) || FALLBACK_SURNAMES_[hashIndex_(seed + "|s", FALLBACK_SURNAMES_.length)];
  let i = hashIndex_(seed, GIVEN_ALIASES_.length);
  for (let n = 0; avoid && avoid[sur + GIVEN_ALIASES_[i]] && n < GIVEN_ALIASES_.length; n++) i = (i + 1) % GIVEN_ALIASES_.length;
  return sur + GIVEN_ALIASES_[i];
}
function fixedAlias_(who, realName, avoid) {
  return pickAlias_(aliasSalt_() + "|" + who, realName, avoid);
}

// 一本書的借書卡：替每筆借閱決定其他人看到的名字
function cardNames_(book, loans) {
  const prefs = cardPrefs_();
  const used = {}, given = {};
  Object.keys(prefs).forEach(function (k) { if (prefs[k].nickname) used[prefs[k].nickname] = true; });
  return loans.map(function (l) {
    const who = String(l.borrower_email || l.borrower || "").toLowerCase();
    if (!who) return "";
    if (given[who]) return given[who];
    const p = (l.borrower_email && prefs[l.borrower_email]) || {};
    let name;
    if (p.private) name = pickAlias_(aliasSalt_() + "|" + book.id + "|" + who, l.borrower, used);
    else if (p.nickname) name = p.nickname;
    else name = fixedAlias_(who, l.borrower, used);
    used[name] = true;
    given[who] = name;
    return name;
  });
}

function myCardName_(ctx) {
  const p = cardPrefs_()[ctx.user.email] || {};
  return {
    mode: p.private ? "private" : p.nickname ? "custom" : "alias",
    nickname: p.nickname || "",
    alias: fixedAlias_(ctx.user.email, ctx.user.name),
    surname: surnameOf_(ctx.user.name),
    max: NICKNAME_MAX,
  };
}

// 設定借書卡上的名字：mode = alias（固定化名）／custom（自訂，需 given）／private（不公開紀錄）
function actionSetNickname_(req, ctx) {
  if (!ctx.user) throw err_("請先用 Google 帳號登入", "LOGIN_REQUIRED");
  const mode = ["alias", "custom", "private"].indexOf(req.mode) >= 0 ? req.mode : (req.given ? "custom" : "alias");
  const t = nicknameTable_(true);
  const mine = t.rows.filter(function (r) { return String(r.email).toLowerCase() === ctx.user.email; });
  const changes = { private: mode === "private" ? "是" : "", updated_at: now_() };
  if (mode === "custom") {
    const name = String(req.given == null ? "" : req.given).replace(/[\s\u0000-\u001f]+/g, "");
    if (!name) throw new Error("請填寫想顯示的名字");
    if (Array.from(name).length > NICKNAME_MAX) throw new Error("名字最多 " + NICKNAME_MAX + " 個字");
    if (/[@<>\/\\]|https?:/i.test(name)) throw new Error("名字不能包含網址或特殊符號");
    const full = surnameOf_(ctx.user.name) + name;
    const taken = t.rows.some(function (r) {
      return String(r.email).toLowerCase() !== ctx.user.email && String(r.nickname) === full;
    });
    if (taken) throw new Error("「" + full + "」已經有人用了，換一個吧");
    changes.nickname = full;
  } else if (mode === "alias") {
    changes.nickname = "";
  } // private：保留原本的自訂名字，之後切回來還在
  if (mode === "alias" && !mine.length) return myCardName_(ctx);
  if (mine.length) {
    updateRow_(t, mine[0], changes);
    mine.slice(1).reverse().forEach(function (r) { t.sheet.deleteRow(r._row); });
  } else {
    appendRow_(t, Object.assign({ id: nextId_(t), email: ctx.user.email, nickname: "" }, changes));
  }
  return myCardName_(ctx);
}

function withBook_(o, b) {
  o.book_exists = !!b;
  o.cover = b ? b.cover : "";
  o.authors = b ? b.authors : "";
  if (b) o.book_title = b.title;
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
  while (header.length && header[header.length - 1] === "") header.pop();
  const index = {};
  def.columns.forEach(function (col) {
    let i = header.indexOf(col[1]);
    if (i < 0) {
      // 舊版試算表缺少的欄位：自動補在最右邊
      i = header.length;
      sheet.getRange(1, i + 1).setValue(col[1]);
      header.push(col[1]);
    }
    index[col[0]] = i;
  });
  const tz = tz_();
  const rows = [];
  for (let r = 1; r < values.length; r++) {
    const row = { _row: r + 1 };
    def.columns.forEach(function (col) { row[col[0]] = cell_(values[r][index[col[0]]], tz); });
    row.id = Number(row.id) || 0;
    if ("book_id" in row) row.book_id = Number(row.book_id) || 0;
    if ("borrower_email" in row) row.borrower_email = String(row.borrower_email || "").toLowerCase();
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

function booksById_() {
  const books = {};
  readTable_("books").rows.forEach(function (b) { books[b.id] = b; });
  return books;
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

function prop_(key) {
  return String(PropertiesService.getScriptProperties().getProperty(key) || "").trim();
}
function listProp_(key) {
  return prop_(key).split(/[,，\s]+/).map(function (s) { return s.trim().toLowerCase(); }).filter(String);
}
function err_(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}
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
 * 重複執行也沒關係，不會清掉已有的資料。更新程式後也請再執行一次，以取得新的授權。
 */
function ensureSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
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
    readTable_(name); // 補上缺少的欄位
  }
}

function setup() {
  Object.keys(TABLES).forEach(ensureSheet_);
  const props = PropertiesService.getScriptProperties();
  let pw = props.getProperty("ADMIN_PASSWORD");
  if (!pw) {
    pw = Utilities.getUuid().replace(/-/g, "").slice(0, 10);
    props.setProperty("ADMIN_PASSWORD", pw);
  }
  // 讓 Apps Script 要求「連線到外部服務」的授權（驗證 Google 登入需要）
  try {
    UrlFetchApp.fetch("https://oauth2.googleapis.com/tokeninfo", { muteHttpExceptions: true });
  } catch (e) { /* 示範模式或沒有網路時略過 */ }
  Logger.log("✅ 設定完成！你的管理密碼是：" + pw);
  Logger.log("Google 登入：" + (googleMode_()
    ? "已啟用（網域：" + (allowedDomains_().join("、") || "未限制") + "；管理員：" + (adminEmails_().join("、") || "未設定") + "）"
    : "未啟用（在指令碼屬性填入 GOOGLE_CLIENT_ID 即可啟用）"));
  return pw;
}
