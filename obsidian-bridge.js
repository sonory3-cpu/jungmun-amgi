(function () {
  "use strict";

  // Standalone browser / PWA guard: do nothing unless embedded inside an iframe
  if (typeof window === "undefined" || window.parent === window) return;

  var SOURCE_SELF = "jungmun-amgi";
  var SOURCE_HOST = "obsidian-hsk-hub";
  var SYNC_KEYS = [
    "zhlearn-v1",
    "zhlearn-sync",
    "zhlearn-patterns-v1",
    "zhlearn-speak-v1",
    "zhlearn-hw-v1",
    "zhlearn-mock-resume-v1",
    "zhlearn-obs-v1",
    "zhlearn-chat-pref-v1",
  ];
  var STUDY_ACTIVITY_KEYS = {
    "zhlearn-v1": true,
    "zhlearn-patterns-v1": true,
    "zhlearn-speak-v1": true,
    "zhlearn-hw-v1": true,
  };
  var LOCAL_TS_KEY = "__obsidian_last_local_ts";
  var DEVICE_ID_KEY = "__obsidian_device_id";
  var RESTORED_FLAG = "__obsidian_restored_once";

  var hostOrigin = null;
  var bridgeActive = false;
  var isRestoring = false;
  var pendingSaveTimer = null;
  var pendingStudyTimer = null;
  var hasDirtySave = false;
  var lastKnownDailyCount = 0;
  var fallbackTodayCount = 0;
  var reqSeq = 0;
  var pendingCallbacks = {};

  var origSetItem = Storage.prototype.setItem;
  var origRemoveItem = Storage.prototype.removeItem;

  function getKstTodayStr() {
    var kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
    var y = kst.getUTCFullYear();
    var m = String(kst.getUTCMonth() + 1).padStart(2, "0");
    var d = String(kst.getUTCDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }

  function getDeviceId() {
    try {
      var existing = localStorage.getItem(DEVICE_ID_KEY);
      if (existing) return existing;
      var generated = "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      origSetItem.call(localStorage, DEVICE_ID_KEY, generated);
      return generated;
    } catch (_) {
      return "dev_unknown";
    }
  }

  function safeJsonParse(raw) {
    if (!raw || typeof raw !== "string") return null;
    try {
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  function extractSyncCode() {
    try {
      var raw = localStorage.getItem("zhlearn-sync");
      var parsed = safeJsonParse(raw);
      if (parsed && typeof parsed.id === "string" && parsed.id.trim()) {
        return parsed.id.trim();
      }
    } catch (_) {}
    return "";
  }

  function readAppDailyStats(todayStr) {
    var studiedCount = 0;
    var wrongCount = 0;
    try {
      var parsed = safeJsonParse(localStorage.getItem("zhlearn-v1"));
      if (parsed && typeof parsed === "object") {
        if (parsed.stats && parsed.stats.daily && typeof parsed.stats.daily[todayStr] === "number") {
          studiedCount = Math.max(0, Math.round(parsed.stats.daily[todayStr]));
        }
        if (parsed.practice && parsed.practice.wrong && typeof parsed.practice.wrong === "object") {
          var keys = Object.keys(parsed.practice.wrong);
          for (var i = 0; i < keys.length; i++) {
            var rec = parsed.practice.wrong[keys[i]];
            if (rec && !rec.del) wrongCount++;
          }
        }
      }
    } catch (_) {}
    return { studiedCount: studiedCount, wrongCount: wrongCount };
  }

  function buildSnapshot() {
    var snap = {};
    for (var i = 0; i < SYNC_KEYS.length; i++) {
      var k = SYNC_KEYS[i];
      try {
        var val = localStorage.getItem(k);
        if (val !== null && val !== undefined && val !== "") {
          snap[k] = val;
        }
      } catch (_) {}
    }
    return snap;
  }

  function postToHost(type, payload, onReply) {
    var targetOrigin = hostOrigin || "*";
    var reqId = "req_" + (++reqSeq) + "_" + Date.now().toString(36);
    if (typeof onReply === "function") {
      pendingCallbacks[reqId] = onReply;
    }
    try {
      window.parent.postMessage(
        {
          source: SOURCE_SELF,
          type: type,
          requestId: reqId,
          payload: payload,
        },
        targetOrigin
      );
    } catch (_) {}
  }

  function flushSaveState() {
    if (!bridgeActive || !hostOrigin) return;
    if (pendingSaveTimer) {
      clearTimeout(pendingSaveTimer);
      pendingSaveTimer = null;
    }
    hasDirtySave = false;
    var now = Date.now();
    try {
      origSetItem.call(localStorage, LOCAL_TS_KEY, String(now));
    } catch (_) {}

    postToHost("SAVE_STATE", {
      updatedAt: now,
      deviceId: getDeviceId(),
      syncCode: extractSyncCode(),
      storageSnapshot: buildSnapshot(),
    });
  }

  function scheduleSaveState(immediate) {
    if (!bridgeActive || isRestoring) return;
    hasDirtySave = true;
    if (pendingSaveTimer) clearTimeout(pendingSaveTimer);
    if (immediate) {
      flushSaveState();
      return;
    }
    pendingSaveTimer = setTimeout(function () {
      pendingSaveTimer = null;
      flushSaveState();
    }, 2500);
  }

  function scheduleStudyCompleted(studiedCount, wrongCount) {
    if (!bridgeActive || isRestoring) return;
    if (pendingStudyTimer) clearTimeout(pendingStudyTimer);
    pendingStudyTimer = setTimeout(function () {
      pendingStudyTimer = null;
      var todayStr = getKstTodayStr();
      var latest = readAppDailyStats(todayStr);
      var finalStudied = Math.max(latest.studiedCount, studiedCount || 0, fallbackTodayCount);
      var finalWrong = latest.wrongCount || wrongCount || 0;
      if (finalStudied <= 0) return;
      postToHost("STUDY_COMPLETED", {
        dateStr: todayStr,
        studiedCount: finalStudied,
        wrongCount: finalWrong,
      });
    }, 3000);
  }

  function handleLocalMutation(key, newVal) {
    if (!bridgeActive || isRestoring) return;
    if (SYNC_KEYS.indexOf(key) === -1) return;

    try {
      origSetItem.call(localStorage, LOCAL_TS_KEY, String(Date.now()));
    } catch (_) {}

    // Sync code changes should flush quickly so other devices get it immediately
    if (key === "zhlearn-sync") {
      scheduleSaveState(false);
      return;
    }

    scheduleSaveState(false);

    if (!STUDY_ACTIVITY_KEYS[key]) return;

    var todayStr = getKstTodayStr();
    if (key === "zhlearn-v1") {
      var stats = readAppDailyStats(todayStr);
      if (stats.studiedCount > lastKnownDailyCount) {
        lastKnownDailyCount = stats.studiedCount;
        scheduleStudyCompleted(stats.studiedCount, stats.wrongCount);
      }
    } else if (newVal !== null && newVal !== undefined) {
      fallbackTodayCount += 1;
      var curStats = readAppDailyStats(todayStr);
      scheduleStudyCompleted(Math.max(curStats.studiedCount, fallbackTodayCount), curStats.wrongCount);
    }
  }

  function applyLoadedState(remoteData) {
    if (!remoteData || typeof remoteData !== "object") return;
    var snap = remoteData.storageSnapshot;
    if (!snap || typeof snap !== "object") return;

    var remoteTs = Number(remoteData.updatedAt) || 0;
    var localTs = 0;
    try {
      localTs = Number(localStorage.getItem(LOCAL_TS_KEY)) || 0;
    } catch (_) {}

    var changed = false;
    isRestoring = true;
    try {
      for (var i = 0; i < SYNC_KEYS.length; i++) {
        var k = SYNC_KEYS[i];
        if (!Object.prototype.hasOwnProperty.call(snap, k)) continue;
        var remoteVal = snap[k];
        if (remoteVal === null || remoteVal === undefined || remoteVal === "") continue;
        var localVal = localStorage.getItem(k);
        var localEmpty = localVal === null || localVal === undefined || localVal === "";
        if (localEmpty || (remoteTs > localTs && remoteVal !== localVal)) {
          origSetItem.call(localStorage, k, String(remoteVal));
          changed = true;
        }
      }
      if (changed && remoteTs > 0) {
        origSetItem.call(localStorage, LOCAL_TS_KEY, String(remoteTs));
      }
    } catch (_) {
    } finally {
      isRestoring = false;
    }

    var todayStr = getKstTodayStr();
    lastKnownDailyCount = readAppDailyStats(todayStr).studiedCount;

    if (changed) {
      try {
        if (!sessionStorage.getItem(RESTORED_FLAG)) {
          sessionStorage.setItem(RESTORED_FLAG, "1");
          window.location.reload();
        }
      } catch (_) {}
    }
  }

  function installStorageHooks() {
    try {
      Storage.prototype.setItem = function (key, value) {
        origSetItem.call(this, key, value);
        if (this === window.localStorage) {
          try {
            handleLocalMutation(String(key), String(value));
          } catch (_) {}
        }
      };
      Storage.prototype.removeItem = function (key) {
        origRemoveItem.call(this, key);
        if (this === window.localStorage) {
          try {
            handleLocalMutation(String(key), null);
          } catch (_) {}
        }
      };
    } catch (_) {}
  }

  function onMessage(event) {
    if (!event || !event.data || typeof event.data !== "object") return;
    var msg = event.data;
    if (msg.source !== SOURCE_HOST) return;

    if (msg.type === "PONG" && !bridgeActive) {
      bridgeActive = true;
      hostOrigin = event.origin;
      var todayStr = getKstTodayStr();
      lastKnownDailyCount = readAppDailyStats(todayStr).studiedCount;
      installStorageHooks();
      postToHost("LOAD_STATE", null, function (loaded) {
        applyLoadedState(loaded);
      });
      return;
    }

    if (!bridgeActive || (hostOrigin && event.origin !== hostOrigin)) return;

    if (msg.requestId && typeof pendingCallbacks[msg.requestId] === "function") {
      var cb = pendingCallbacks[msg.requestId];
      delete pendingCallbacks[msg.requestId];
      try {
        cb(msg.payload);
      } catch (_) {}
    }
  }

  window.addEventListener("message", onMessage);

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden" && hasDirtySave) {
      flushSaveState();
    }
  });

  window.addEventListener("pagehide", function () {
    if (hasDirtySave) {
      flushSaveState();
    }
  });

  // Start handshake; self-disable if no PONG within 3s
  postToHost("PING", { version: 1 });
  setTimeout(function () {
    if (!bridgeActive) {
      window.removeEventListener("message", onMessage);
    }
  }, 3000);
})();
