// 網站設定：部署好 Apps Script 之後，把「網頁應用程式網址」貼到 apiUrl。
// apiUrl 留空時，網站會以「示範模式」運作（資料只存在瀏覽器裡）。
window.TSUNDOKU_CONFIG = {
  apiUrl: "https://script.google.com/macros/s/AKfycbzeFj4pjyI9sgMO8HgKqdx_rCwB_soh0znlLYTbXxFmyON4-ctek9NxDwacTwXYuY6dvg/exec",
  libraryName: "花間集",   // 顯示在網站上方的名稱
  googleBooksApiKey: "AIzaSyCvvtUu6Z4VXUYWZL1oLupJeR2LhBaTFcQ", // Google Books API 金鑰（建議設定，查中文書比較準；申請方式見 README）
  // 借書時提醒大家去哪裡拿書（借書表單、借閱完成畫面、使用說明都會顯示；留空就不顯示）
  pickupNote: "網站登記完成後，請自行到 EIC 書架上找書；找不到的話，請問鄭醫師把書塞到哪裡了。",
};
