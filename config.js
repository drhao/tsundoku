// 網站設定：部署好 Apps Script 之後，把「網頁應用程式網址」貼到 apiUrl。
// apiUrl 留空時，網站會以「示範模式」運作（資料只存在瀏覽器裡）。
window.TSUNDOKU_CONFIG = {
  apiUrl: "https://script.google.com/macros/s/AKfycbzeFj4pjyI9sgMO8HgKqdx_rCwB_soh0znlLYTbXxFmyON4-ctek9NxDwacTwXYuY6dvg/exec",
  libraryName: "我的藏書庫",   // 顯示在網站上方的名稱
  googleBooksApiKey: "AIzaSyCvvtUu6Z4VXUYWZL1oLupJeR2LhBaTFcQ", // Google Books API 金鑰（建議設定，查中文書比較準；申請方式見 README）
};
