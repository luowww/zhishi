(function () {
  var native = window.ZhishiAndroidNative;
  if (!native) return;

  // Desktop (Electron) preload already provides the real bridge; never override it.
  if (window.zhishi && window.zhishi.isElectron) return;

  var listeners = [];

  function parse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return {
        supported: true,
        platform: "android",
        status: "error",
        error: "更新状态解析失败",
      };
    }
  }

  function emit(state) {
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](state);
      } catch (e) {}
    }
  }

  // Called from Kotlin (MainActivity.pushUpdateState) on every state change.
  window.__zhishiAndroidPush = function (state) {
    emit(state);
  };

  window.zhishi = Object.assign({}, window.zhishi || {}, {
    isElectron: false,
    isAndroid: true,
    platform: "android",
    getUpdateState: function () {
      return Promise.resolve(parse(native.getState()));
    },
    checkForUpdates: function () {
      native.check();
      // Native check is async; poll until it leaves "checking" so the Promise
      // resolves with the real result like the Electron IPC bridge does.
      return new Promise(function (resolve) {
        var tries = 0;
        var timer = setInterval(function () {
          var state = parse(native.getState());
          tries += 1;
          if (state.status !== "checking" || tries > 120) {
            clearInterval(timer);
            resolve(state);
          }
        }, 500);
      });
    },
    restartToUpdate: function () {
      return Promise.resolve(parse(native.install()));
    },
    onUpdateStatus: function (handler) {
      listeners.push(handler);
      return function () {
        var idx = listeners.indexOf(handler);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
  });

  // UpdateCard may have mounted before onPageFinished injected this shim.
  window.dispatchEvent(new Event("zhishi-bridge-ready"));
})();
