/* 2048 — 无依赖、无构建，直接运行在 C6 sandbox iframe 里。
 *
 * v2：通过 C6 SDK（window.zhishi，由宿主注入）调用本插件自己的 /score 接口：
 * - 打开时 zhishi.call("/score") 读最高分；
 * - 分数变化 / 结束时 zhishi.call("/score", {method:"POST", body:{score}})
 *   （合并 + 节流，避免超过宿主 30 次/分钟的 RPC 限流）；
 * - 破纪录用 zhishi.toast 让宿主弹提示。
 * SDK 不可用（老宿主 / 直接打开 HTML）时退化为纯单机游戏，不报错。
 */
(function () {
  "use strict";

  var SIZE = 4;
  var boardEl = document.getElementById("board");
  var scoreEl = document.getElementById("score");
  var bestEl = document.getElementById("best");
  var overEl = document.getElementById("over");
  var overText = document.getElementById("over-text");
  var sdk = window.zhishi || null;

  var grid = [];
  var score = 0;
  var best = 0;
  var won = false;
  var over = false;

  /* ---- 最高分（C6 SDK RPC）---- */
  var saveTimer = null;
  var saveInFlight = false;
  var pendingScore = null;

  function applyBest(value) {
    if (typeof value !== "number" || !isFinite(value) || value <= best) return;
    best = Math.floor(value);
    if (bestEl) bestEl.textContent = String(best);
  }

  function queueScoreSave(immediate) {
    if (!sdk) return;
    pendingScore = score;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (immediate) {
      flushScoreSave();
      return;
    }
    /* 合并 2.5s 内的多次得分变化：既满足「每次变化都尝试保存」，又把 RPC 频率
     * 控制在宿主 30 次/分钟限流以下 */
    saveTimer = setTimeout(function () {
      saveTimer = null;
      flushScoreSave();
    }, 2500);
  }

  function flushScoreSave() {
    if (!sdk || saveInFlight || pendingScore === null) return;
    /* 只有可能刷新纪录时才写；普通得分变化交给下一次合并保存 */
    if (pendingScore <= best) {
      pendingScore = null;
      return;
    }
    var value = pendingScore;
    pendingScore = null;
    saveInFlight = true;
    sdk.call("/score", { method: "POST", body: { score: value } }).then(function (data) {
      if (data && data.ok) {
        applyBest(data.best);
        if (data.new_record) sdk.toast("新纪录：" + data.best + " 分");
      }
    }).catch(function () {
      /* 429 限流 / 网络失败 / 未登录：保留分数稍后重试，不打断游戏 */
      if (pendingScore === null) pendingScore = value;
      if (!saveTimer) {
        saveTimer = setTimeout(function () {
          saveTimer = null;
          flushScoreSave();
        }, 3000);
      }
    }).then(function () {
      saveInFlight = false;
      if (pendingScore !== null && !saveTimer) flushScoreSave();
    });
  }

  function loadBest() {
    if (!sdk) return;
    sdk.call("/score").then(function (data) {
      if (data && data.ok && typeof data.best === "number") applyBest(data.best);
    }).catch(function () {
      /* 未登录/接口暂不可用：保持 0，游戏照常可玩 */
    });
  }

  function empty() {
    var out = [];
    for (var r = 0; r < SIZE; r++) {
      out.push([0, 0, 0, 0]);
    }
    return out;
  }

  function cells() {
    var list = [];
    for (var r = 0; r < SIZE; r++) {
      for (var c = 0; c < SIZE; c++) {
        list.push({ r: r, c: c, v: grid[r][c] });
      }
    }
    return list;
  }

  function freeCells() {
    return cells().filter(function (x) { return x.v === 0; });
  }

  function spawn() {
    var free = freeCells();
    if (!free.length) return;
    var pick = free[Math.floor(Math.random() * free.length)];
    grid[pick.r][pick.c] = Math.random() < 0.9 ? 2 : 4;
  }

  function render() {
    boardEl.innerHTML = "";
    cells().forEach(function (x) {
      var el = document.createElement("div");
      el.className = "cell";
      if (x.v) {
        el.dataset.v = String(x.v);
        el.textContent = String(x.v);
      }
      boardEl.appendChild(el);
    });
    scoreEl.textContent = String(score);
    if (bestEl) bestEl.textContent = String(best);
  }

  function reset() {
    grid = empty();
    score = 0;
    won = false;
    over = false;
    overEl.hidden = true;
    spawn();
    spawn();
    render();
  }

  function slideLine(line) {
    var nums = line.filter(function (v) { return v !== 0; });
    var out = [];
    var gained = 0;
    for (var i = 0; i < nums.length; i++) {
      if (i + 1 < nums.length && nums[i] === nums[i + 1]) {
        out.push(nums[i] * 2);
        gained += nums[i] * 2;
        if (nums[i] * 2 >= 2048) won = true;
        i++;
      } else {
        out.push(nums[i]);
      }
    }
    while (out.length < SIZE) out.push(0);
    return { line: out, gained: gained };
  }

  function transpose(g) {
    var out = empty();
    for (var r = 0; r < SIZE; r++) {
      for (var c = 0; c < SIZE; c++) out[c][r] = g[r][c];
    }
    return out;
  }

  function reverseRows(g) {
    return g.map(function (row) { return row.slice().reverse(); });
  }

  function move(dir) {
    if (over) return;
    var before = JSON.stringify(grid);
    var g = grid;
    var gained = 0;

    if (dir === "left" || dir === "right") {
      g = dir === "right" ? reverseRows(g) : g;
      g = g.map(function (row) {
        var res = slideLine(row);
        gained += res.gained;
        return res.line;
      });
      g = dir === "right" ? reverseRows(g) : g;
    } else {
      g = transpose(g);
      if (dir === "down") g = reverseRows(g);
      g = g.map(function (row) {
        var res = slideLine(row);
        gained += res.gained;
        return res.line;
      });
      if (dir === "down") g = reverseRows(g);
      g = transpose(g);
    }

    grid = g;
    score += gained;
    if (gained > 0) queueScoreSave(false);
    if (JSON.stringify(grid) !== before) {
      spawn();
      render();
      if (won) {
        showOver("你拼出了 2048！", "继续挑战");
        won = false;
      }
    } else {
      render();
    }

    if (!canMove()) showOver("游戏结束", "再来一局");
  }
  function canMove() {
    if (freeCells().length) return true;
    for (var r = 0; r < SIZE; r++) {
      for (var c = 0; c < SIZE; c++) {
        var v = grid[r][c];
        if (r + 1 < SIZE && grid[r + 1][c] === v) return true;
        if (c + 1 < SIZE && grid[r][c + 1] === v) return true;
      }
    }
    return false;
  }

  function showOver(text, action) {
    over = true;
    overText.textContent = text;
    overEl.hidden = false;
    document.getElementById("over-restart").textContent = action;
    /* 一局结束：立刻把最终分数落库（不等 2.5s 合并窗口） */
    queueScoreSave(true);
  }

  document.addEventListener("keydown", function (e) {
    var key = e.key.toLowerCase();
    var map = {
      arrowleft: "left", a: "left",
      arrowright: "right", d: "right",
      arrowup: "up", w: "up",
      arrowdown: "down", s: "down",
    };
    var dir = map[key];
    if (!dir) return;
    e.preventDefault();
    move(dir);
  });

  var touch = null;
  document.addEventListener("touchstart", function (e) {
    if (e.touches.length !== 1) return;
    touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });

  document.addEventListener("touchend", function (e) {
    if (!touch || !e.changedTouches.length) { touch = null; return; }
    var dx = e.changedTouches[0].clientX - touch.x;
    var dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    if (Math.abs(dx) < 24 && Math.abs(dy) < 24) return;
    if (Math.abs(dx) > Math.abs(dy)) {
      move(dx > 0 ? "right" : "left");
    } else {
      move(dy > 0 ? "down" : "up");
    }
  }, { passive: true });

  function newGame() { reset(); }

  document.getElementById("new-game").addEventListener("click", newGame);
  document.getElementById("over-restart").addEventListener("click", newGame);

  /* 握手：优先由 C6 SDK 处理（它收到 c6.init 后会自动回 c6.ready / c6.resize）。
   * 没有 SDK（老宿主 / 直接打开 HTML）时退化为手写 postMessage。 */
  if (sdk) {
    loadBest();
  } else {
    function post(type, payload) {
      try {
        parent.postMessage(Object.assign({ type: type }, payload || {}), "*");
      } catch (e) {
        /* ignore */
      }
    }
    post("c6.ready", { height: 600 });
    window.addEventListener("resize", function () {
      post("c6.resize", { height: document.documentElement.scrollHeight });
    });
  }

  reset();
})();
