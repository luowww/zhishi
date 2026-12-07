/* C6 demo 的 bundle 脚本：只做展示 + 上报 resize，不访问宿主 API、不发网络请求。 */
(function () {
  "use strict"

  var card = document.createElement("div")
  card.id = "c6-card"
  card.textContent = "这段文字来自 ui/app.js（同源静态资源，经短期 token 鉴权加载）。"
  document.body.appendChild(card)

  var hint = document.getElementById("c6-hint")
  if (hint) {
    hint.textContent = "postMessage 协议：c6.init / c6.ready / c6.resize / c6.toast"
  }

  // 内容高度变化后主动上报；宿主会夹到 [120, 2000]
  parent.postMessage({ type: "c6.resize", height: document.documentElement.scrollHeight }, "*")
})()
