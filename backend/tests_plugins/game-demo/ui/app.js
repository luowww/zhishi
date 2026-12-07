/* 2048 — 无依赖、无构建，直接运行在 C6 sandbox iframe 里。 */
(function () {
  "use strict";

  var SIZE = 4;
  var boardEl = document.getElementById("board");
  var scoreEl = document.getElementById("score");
  var overEl = document.getElementById("over");
  var overText = document.getElementById("over-text");

  var grid = [];
  var score = 0;
  var won = false;
  var over = false;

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

  /* 告诉宿主已就绪（C6 握手协议） */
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

  reset();
})();
