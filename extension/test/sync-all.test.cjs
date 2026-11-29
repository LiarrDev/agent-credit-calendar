/*
 * test/sync-all.test.cjs — 全局「立即同步」对「钩子已解除」平台的处理（v0.3.19）。
 *
 * 背景：以前 syncAll 只对 hookActive 为真的平台做活体刷新，解除过钩子的平台
 * 直接拿旧样本算，结果是「点了一次同步，只有 Qoder/TRAE 真的去查了余额」。
 * v0.3.19 起，显式点「立即同步」= 用户此刻要活数据，所以未挂钩平台会**临时**
 * 装一次钩子（读完立刻注销，hookActive 保持 false）。
 *
 * 这里钉住三件事：
 *   1. 未挂钩平台会被临时抓取，且抓完钩子确实注销、hookActive 不被改写；
 *   2. 常驻钩子平台仍走原路径（结果不标 ephemeral，hookActive 保持 true）；
 *   3. 临时抓取失败（401）时同步仍照常跑，退回旧样本，绝不写空批次。
 *
 * 做法与 e2e-refresh 相同：mock chrome.*，在 vm 里加载真实 background.js，
 * 走不带 agentId 的 SYNC 消息。
 */
var vm = require("vm"), fs = require("fs"), path = require("path");

var ROOT = path.join(__dirname, "..");
// 场景 4 要在 node 侧先造出「上次同步留下的批次」，复用真 adapter + normalize
require(path.join(ROOT, "lib/normalize.js"));
require(path.join(ROOT, "lib/agents.js"));
require(path.join(ROOT, "adapters/index.js"));
require(path.join(ROOT, "adapters/workbuddy.js"));
var KEY = "credit-calendar-v1";
var WB_PAGE = "https://www.workbuddy.cn/profile/plans-usage";
var WB_API = "https://www.workbuddy.cn/billing/meter/get-user-resource-free-packages";
var QODER_PAGE = "https://qoder.com/account/usage";
var QODER_API = "https://qoder.com/api/v2/me/usages/big_model_credits";

var pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log("ok   " + label); }
  else { fail++; console.log("FAIL " + label + (extra !== undefined ? "  => " + JSON.stringify(extra) : "")); }
}

function wbAccount(i) {
  return {
    PackageName: "CodeBuddy个人版国内运营裂变包",
    ResourceId: "res-sync-" + i, AccountId: "acct-" + i, DealName: "deal-" + i,
    CapacitySize: 0, CapacityRemain: 0, CapacityUsed: 0,
    CycleCapacitySizePrecise: "500",
    CycleCapacityRemainPrecise: String(100 + i),
    CycleCapacityUsedPrecise: String(400 - i),
    CycleStartTime: "2026-10-01 00:00:00",
    CycleEndTime: "2026-12-01 00:00:00",
    DeductionEndTime: "2035-01-01 00:00:00",
    ExpiredTime: "", Status: 0
  };
}
function wbBody(n) {
  var list = [];
  for (var i = 1; i <= n; i++) list.push(wbAccount(i));
  return JSON.stringify({ code: 0, msg: "OK", data: { TotalCount: n, Accounts: list } });
}

var QODER_BODY = JSON.stringify({
  plan_quota: { quota_detail: [] },
  resource_package_quota: {
    quota_detail: [{
      id: "pkg-0001", limit_value: 1000, remaining_value: 600, unit: "credits",
      source: "RESOURCE_PACKAGE_SOURCE_BONUS",
      expires_at: Date.parse("2026-11-02T00:00:00Z")
    }]
  },
  dedicated_resource_package_quota: { quota_detail: [] }
});

function sendResult(body, status) {
  return {
    ok: true, status: status || 200, finalUrl: "",
    contentType: "application/json", body: body, bodyBytes: body.length,
    truncated: false, tokenFound: true
  };
}

/**
 * seed：预置存储；wbStatus：WorkBuddy 代发返回的 HTTP 状态（默认 200）。
 * executeScript 按目标标签页的 URL 分派响应——Qoder 直读与 WorkBuddy 代发
 * 都会走同一条 chrome.scripting 通道。
 */
function createExt(seed, wbStatus) {
  var mem = {}, onChanged = [], listeners = [], tabSeq = 1000;
  var tabUrl = {};
  var log = { registered: [], unregistered: [], created: [], removed: [], fg: 0, progress: [] };

  var chrome = {
    runtime: {
      lastError: null,
      getURL: function (p) { return "chrome-extension://test/" + p; },
      onMessage: { addListener: function (fn) { listeners.push(fn); }, removeListener: function () {} },
      // 「立即同步」按钮靠这条广播把自己的底色变成进度条（v0.3.36）
      sendMessage: function (msg, cb) {
        if (msg && msg.type === "SYNC_PROGRESS") log.progress.push(msg);
        if (typeof cb === "function") cb();
      },
      onInstalled: { addListener: function () {} },
      onStartup: { addListener: function () {} }
    },
    action: { onClicked: { addListener: function () {} } },
    storage: {
      local: {
        get: function (k) {
          var out = {}, keys = Array.isArray(k) ? k : [k];
          keys.forEach(function (key) {
            if (mem[key] !== undefined) out[key] = JSON.parse(JSON.stringify(mem[key]));
          });
          return Promise.resolve(out);
        },
        set: function (o) {
          Object.keys(o).forEach(function (k) {
            mem[k] = JSON.parse(JSON.stringify(o[k]));
            var changes = {}; changes[k] = { newValue: JSON.parse(JSON.stringify(o[k])) };
            setTimeout(function () { onChanged.slice().forEach(function (fn) { fn(changes, "local"); }); }, 0);
          });
          return Promise.resolve();
        },
        remove: function (k) { delete mem[k]; return Promise.resolve(); }
      },
      onChanged: {
        addListener: function (fn) { onChanged.push(fn); },
        removeListener: function (fn) {
          var i = onChanged.indexOf(fn); if (i >= 0) onChanged.splice(i, 1);
        }
      }
    },
    scripting: {
      registerContentScripts: function (scripts) {
        log.registered.push(scripts.map(function (s) { return s.id; }));
        return Promise.resolve();
      },
      unregisterContentScripts: function (o) {
        if (o && o.ids) log.unregistered.push(o.ids.slice());
        return Promise.resolve();
      },
      // 「清空」按前缀扫注册表。预置两条本扩展的 + 一条别人的，
      // 用来钉住"只卸自己的、不碰别人的"。
      getRegisteredContentScripts: function () {
        return Promise.resolve([
          { id: "credit-main-www-trae-cn" },
          { id: "credit-relay-www-trae-cn" },
          { id: "some-other-extension-helper" }
        ]);
      },
      executeScript: function (opts) {
        var url = tabUrl[opts && opts.target && opts.target.tabId] || "";
        if (url.indexOf("qoder.com") >= 0) return Promise.resolve([{ result: sendResult(QODER_BODY) }]);
        if (wbStatus === 401) {
          return Promise.resolve([{ result: sendResult(JSON.stringify({ code: 401 }), 401) }]);
        }
        return Promise.resolve([{ result: sendResult(wbBody(3)) }]);
      }
    },
    tabs: {
      create: function (o) {
        tabSeq++;
        tabUrl[tabSeq] = o.url;
        log.created.push({ id: tabSeq, active: !!o.active, url: o.url });
        return Promise.resolve({ id: tabSeq, url: o.url, active: !!o.active });
      },
      get: function (id) {
        return Promise.resolve({ id: id, status: "complete", url: tabUrl[id] || WB_PAGE });
      },
      remove: function (id) { log.removed.push(id); return Promise.resolve(); },
      update: function (id, props) {
        if (props && props.active) log.fg++;
        return Promise.resolve({ id: id, active: !!(props && props.active) });
      }
    }
  };

  var sandbox = {
    console: { log: function () {}, warn: function () {}, error: function () {} },
    chrome: chrome,
    setTimeout: setTimeout, setInterval: setInterval,
    clearInterval: clearInterval, clearTimeout: clearTimeout,
    URL: URL, URLSearchParams: URLSearchParams
  };
  var ctx = vm.createContext(sandbox);
  sandbox.importScripts = function () {
    for (var i = 0; i < arguments.length; i++) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, arguments[i]), "utf8"), ctx, { filename: arguments[i] });
    }
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx, { filename: "background.js" });

  if (seed) mem[KEY] = JSON.parse(JSON.stringify(seed));

  function sync() {
    return new Promise(function (resolve) {
      listeners.forEach(function (fn) { fn({ type: "SYNC" }, {}, resolve); });
    });
  }

  function wipe() {
    return new Promise(function (resolve) {
      listeners.forEach(function (fn) { fn({ type: "WIPE_ALL" }, {}, resolve); });
    });
  }

  return { mem: mem, log: log, sync: sync, wipe: wipe, ctx: ctx };
}

function seedWith(wbHookActive, captures) {
  return {
    schema: 1, batches: [], captures: captures || [],
    agents: {
      workbuddy: {
        id: "workbuddy", name: "WorkBuddy", unit: "credits",
        origin: "https://www.workbuddy.cn", consoleUrl: WB_PAGE,
        fetchMode: "capture", hookActive: wbHookActive, endpoint: null, enabled: true
      },
      // 出厂是所有平台全关（v1.1.5），这里显式打开 Qoder，模拟"用户自己拨开了直读平台"：
      // 这个文件要同时覆盖"直读不经钩子"和"截获平台走临时钩子"两条路，只留一家就测不全。
      qoder: { enabled: true }
    },
    settings: { threshold: 14, staleDays: 7, lazySyncDays: 3 },
    lastSyncAt: null, ui: {}
  };
}

function resultOf(r, agentId) {
  return ((r && r.results) || []).filter(function (x) { return x.agentId === agentId; })[0] || null;
}

function main() {
  console.log("--- 场景 1：钩子已解除的平台，显式同步会临时抓一次");
  var ext = createExt(seedWith(false));
  return ext.sync().then(function (r) {
    var wb = resultOf(r, "workbuddy");
    ok("临时抓取：同步成功", !!(r && r.ok), r);
    ok("临时抓取：workbuddy 这次读到了活数据", !!(wb && wb.fresh === true), wb);
    ok("临时抓取：结果标明是临时钩子", !!(wb && wb.ephemeral === true), wb);
    ok("临时抓取：同步后 hookActive 仍为 false（不偷偷常驻）",
      ext.mem[KEY].agents.workbuddy.hookActive === false, ext.mem[KEY].agents.workbuddy.hookActive);
    ok("临时抓取：只开隐藏页并都已关闭",
      ext.log.created.length === 2 && ext.log.created.every(function (t) { return !t.active; })
        && ext.log.removed.length === 2,
      { created: ext.log.created, removed: ext.log.removed });
    var wbRegs = ext.log.registered.filter(function (ids) { return ids.join(",").indexOf("workbuddy") >= 0; });
    var wbUnregs = ext.log.unregistered.filter(function (ids) { return ids.join(",").indexOf("workbuddy") >= 0; });
    ok("临时抓取：workbuddy 钩子注册过、读完又注销",
      wbRegs.length === 1 && wbUnregs.length >= 2, { regs: wbRegs, unregs: wbUnregs });
    var wbBatches = (ext.mem[KEY].batches || []).filter(function (b) { return b.agent === "workbuddy"; });
    ok("临时抓取：日历写入 3 笔 workbuddy 批次", wbBatches.length === 3, wbBatches.length);
    ok("临时抓取：样本库收到新样本",
      (ext.mem[KEY].captures || []).some(function (c) {
        return c.agentId === "workbuddy" && c.url === WB_API;
      }), (ext.mem[KEY].captures || []).length);
    var q = resultOf(r, "qoder");
    ok("临时抓取：Qoder 直读路径不受影响", !!(q && q.direct && q.fresh === true && !q.ephemeral), q);

    console.log("--- 场景 2：常驻钩子的平台保持原路径");
    var ext2 = createExt(seedWith(true));
    return ext2.sync().then(function (r2) {
      var wb2 = resultOf(r2, "workbuddy");
      ok("常驻钩子：仍读到活数据", !!(wb2 && wb2.fresh === true), wb2);
      ok("常驻钩子：结果不标 ephemeral", !!(wb2 && !wb2.ephemeral), wb2);
      ok("常驻钩子：同步后 hookActive 保持 true",
        ext2.mem[KEY].agents.workbuddy.hookActive === true,
        ext2.mem[KEY].agents.workbuddy.hookActive);

      console.log("--- 场景 3：临时抓取失败（401）仍用旧样本完成同步");
      var old = {
        agentId: "workbuddy", url: WB_API, method: "POST", status: 200,
        score: 9, at: "2026-10-01T00:00:00.000Z",
        bodyPreview: wbBody(2), bodyLength: wbBody(2).length,
        truncated: false, via: "fetch"
      };
      var ext3 = createExt(seedWith(false, [old]), 401);
      return ext3.sync().then(function (r3) {
        var wb3 = resultOf(r3, "workbuddy");
        var batches = (ext3.mem[KEY].batches || []).filter(function (b) { return b.agent === "workbuddy"; });
        ok("失败回退：workbuddy 刷新失败但同步本身成功", !!(wb3 && wb3.ok === true), wb3);
        ok("失败回退：结果如实标 fresh=false 并给出原因",
          !!(wb3 && wb3.fresh === false && /没有登录态/.test(String(wb3.refreshError))), wb3);
        ok("失败回退：未登录页面被保留并切到前台",
          ext3.log.fg >= 1 && ext3.log.removed.length === 1,
          { fg: ext3.log.fg, removed: ext3.log.removed, created: ext3.log.created });
        ok("失败回退：旧样本照常算出 2 笔批次", batches.length === 2, batches.length);
        ok("失败回退：hookActive 仍是 false", ext3.mem[KEY].agents.workbuddy.hookActive === false,
          ext3.mem[KEY].agents.workbuddy.hookActive);

        console.log("--- 场景 4：WorkBuddy 权威清单——其他设备花完的包，同步后停止计入（v0.3.24）");
        // 真机故障（2026-11-09）：日历比后台多出 450。接口响应完整，
        // 差值是本地残留的被摘掉批次。这里走真实 syncAll → syncOne 接线：
        // 上次同步留下 4 笔，这次活读只返回 3 笔，第 4 笔必须被 closed。
        var prev = global.CreditAdapters.runSync("workbuddy", [{
          agentId: "workbuddy", url: WB_API, status: 200, via: "direct",
          at: "2026-11-01T00:00:00.000Z", bodyPreview: wbBody(4), truncated: false
        }], new Date());
        var seed4 = seedWith(false);
        seed4.batches = prev.batches;
        var ext4 = createExt(seed4);   // 活读只回 wbBody(3)：第 4 笔被平台摘掉
        return ext4.sync().then(function (r4) {
          var wb4 = resultOf(r4, "workbuddy");
          var b4 = (ext4.mem[KEY].batches || []).filter(function (b) { return b.agent === "workbuddy"; });
          var closed4 = b4.filter(function (b) { return b.closed; });
          ok("权威清单：同步成功且读到了活数据", !!(wb4 && wb4.ok && wb4.fresh === true), wb4);
          ok("权威清单：缺席的 1 笔被关", !!(wb4 && wb4.closed === 1), wb4);
          ok("权威清单：历史不删（仍是 4 笔）", b4.length === 4, b4.length);
          ok("权威清单：关掉的是被摘掉的那笔（remaining 104）",
            closed4.length === 1 && closed4[0].remaining === 104, closed4);
          var activeSum = b4.filter(function (b) { return !b.closed; })
            .reduce(function (s, b) { return s + b.remaining; }, 0);
          ok("权威清单：余额只算接口还在的 3 笔（306）", activeSum === 306, activeSum);
        });
      });
    });
  }).then(progressChecks).then(wipeChecks);
}

/* 「清空本机数据重新开始」必须连注入脚本一起卸。
 *
 * 钩子存在 chrome.scripting 的注册表里，不在文档里；只删文档的话它们会一直注册着，
 * 用户正常访问该平台时照样注入、照样写 captures，而清空后 origin 已经没了，
 * 界面上连「解除钩子」都点不到 —— 数据会一点点长回来，是最难解释的那种 bug。 */
function wipeChecks() {
  console.log("--- 场景 6：清空本机数据连钩子一起卸（v1.1.5）");
  var ext = createExt(seedWith(true));
  return ext.wipe().then(function (r) {
    ok("清空：后台报告成功", !!(r && r.ok), r);
    ok("清空：只卸本扩展按前缀登记的脚本（2 条，不碰别人的）",
      r && r.removed === 2 && (ext.log.unregistered[0] || []).length === 2, r);
    ok("清空：注册表里别人的脚本没被动",
      (ext.log.unregistered[0] || []).every(function (id) { return /^credit-(main|relay)-/.test(id); }),
      ext.log.unregistered[0]);

    var doc = ext.mem[KEY] || {};
    /* 清空就是删掉整份文档：出厂值只有一处（defaults 全关），重建必然是空白全关，
     * 不需要再补写一份"空白文档" —— 两套规则会漂移，那正是上一版的 bug。 */
    ok("清空：整份文档被删掉", ext.mem[KEY] === undefined, Object.keys(ext.mem));
    var rebuilt = ext.ctx.CreditStore.migrate(null);
    ok("清空后重建：批次与样本归零",
      rebuilt.batches.length === 0 && rebuilt.captures.length === 0, rebuilt.batches);
    ok("清空后重建：四家开关全关",
      Object.keys(rebuilt.agents).every(function (id) { return rebuilt.agents[id].enabled === false; }),
      Object.keys(rebuilt.agents).map(function (id) { return id + ":" + rebuilt.agents[id].enabled; }));
    ok("清空后重建：钩子标记全清",
      Object.keys(rebuilt.agents).every(function (id) { return rebuilt.agents[id].hookActive !== true; }),
      Object.keys(rebuilt.agents).map(function (id) { return id + ":" + rebuilt.agents[id].hookActive; }));
    ok("清空：旧文档不再有残留（doc 为空时只读到默认值）",
      (doc.batches || []).length === 0, doc.batches);
  });
}

function progressChecks() {
  console.log("--- 场景 5：「立即同步」逐个平台的真实进度广播（v0.3.36）");
  var ext = createExt(seedWith(false));
  return ext.sync().then(function () {
    var p = ext.log.progress;
    ok("进度：先发 start", !!(p[0] && p[0].phase === "start"), p[0]);
    ok("进度：最后发 end", !!(p.length && p[p.length - 1].phase === "end"), p[p.length - 1]);

    var agents = p.filter(function (x) { return x.phase === "agent"; });
    var dones = p.filter(function (x) { return x.phase === "done"; });
    var total = p[0] && p[0].total;
    ok("进度：平台数和总批次数一致", agents.length === total && dones.length === total,
      { agents: agents.length, dones: dones.length, total: total });
    // 按钮上的 "2/4" 就是这两个字段算出来的：agent 用 0 基 index，done 用累计完成数
    ok("进度：agent 的 index 从 0 递增", agents.every(function (x, i) { return x.index === i; }),
      agents.map(function (x) { return x.index; }));
    ok("进度：done 从 1 累加到总数", dones.every(function (x, i) { return x.done === i + 1; }),
      dones.map(function (x) { return x.done; }));
    ok("进度：每个事件都带平台 id", p.filter(function (x) { return x.phase !== "end" && x.phase !== "start"; })
      .every(function (x) { return typeof x.agentId === "string" && x.agentId; }),
      p.map(function (x) { return x.phase + ":" + (x.agentId || "-"); }));
    ok("进度：done 带上这次是否成功", dones.every(function (x) { return typeof x.ok === "boolean"; }),
      dones.map(function (x) { return x.ok; }));
  });
}

main().then(function () {
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}, function (e) {
  console.log("FAIL 测试异常：" + (e && e.stack || e));
  console.log("\n" + pass + " passed, " + (fail + 1) + " failed");
  process.exit(1);
});
