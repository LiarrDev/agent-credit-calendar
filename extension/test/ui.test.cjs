/*
 * test/ui.test.cjs — UI 接线回归：页脚、清空确认、导入。
 *
 * 为什么需要它：lib/ 的单测覆盖的是规则，adapters 的单测覆盖的是映射，e2e 覆盖的是
 * 后台链路 —— 但 UI 里"某个渲染函数根本没人调用"这类问题三层都测不到。
 * v0.3.16 就是在补「清空确认 + 导入」时发现的：renderFoot() 定义了却没有任何调用方，
 * 于是页脚（含唯一的清空入口）一直没渲染出来。
 *
 * 做法：用一个极小的 DOM 桩（不引 jsdom）在 vm 里真实加载 calendar.js，
 * 再直接触发元素的 onclick/onchange。不追求像素级渲染，只钉住"接起来"的行为：
 *   1. boot 之后页脚必须真的渲染出来（清空 / 导入入口存在）
 *   2. 清空第一次只改文案、第二次才真删（两段式确认）
 *   3. 导入合法 JSON 会合并进批次，坏 JSON 只提示、不动文档
 */
var vm = require("vm"), fs = require("fs"), path = require("path");

var ROOT = path.join(__dirname, "..");
var KEY = "credit-calendar-v1";

var pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log("ok   " + label); }
  else { fail++; console.log("FAIL " + label + (extra !== undefined ? "  => " + JSON.stringify(extra) : "")); }
}

/* ---------- DOM 桩：按选择器记住一个元素，够 calendar.js 用就行 ---------- */
function createDom() {
  var els = {};
  function El(sel) {
    var html = "";
    return {
      _sel: sel, _writes: 0, textContent: "", value: "", disabled: false, files: null, open: false,
      get innerHTML() { return html; },
      set innerHTML(value) { html = value; this._writes++; },
      classList: { add: function () {}, remove: function () {}, contains: function () { return false; } },
      style: {},
      addEventListener: function (type, fn) { this["on" + type] = fn; },
      removeEventListener: function () {},
      closest: function () { return null; },
      click: function () {},
      showModal: function () { this.open = true; },
      close: function () { this.open = false; if (this.onclose) this.onclose(); },
      appendChild: function () {}, remove: function () {},
      getAttribute: function () { return null; }, setAttribute: function () {}
    };
  }
  var document = {
    querySelector: function (s) { return els[s] || (els[s] = El(s)); },
    querySelectorAll: function () { return []; },
    createElement: function () { return El("created"); },
    body: { appendChild: function () {} },
    activeElement: null
  };
  return { document: document, el: function (s) { return document.querySelector(s); } };
}

/* ---------- chrome 桩：内存存储 + Promise API ---------- */
function createChrome(mem, onChanged) {
  return {
    runtime: {
      id: "test", lastError: null,
      getURL: function (p) { return "chrome-extension://test/" + p; },
      getManifest: function () { return { version: "0.0.0-test" }; },
      sendMessage: function () {}
    },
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
          Object.keys(o).forEach(function (k) { mem[k] = JSON.parse(JSON.stringify(o[k])); });
          return Promise.resolve();
        },
        remove: function (k) { deletes.push(k); delete mem[k]; return Promise.resolve(); }
      },
      onChanged: {
        addListener: function (fn) { onChanged.push(fn); },
        removeListener: function () {}
      }
    },
    permissions: null
  };
}

var deletes = [];

function createUi(seed, now) {
  var mem = {}, onChanged = [], reloaded = 0, intervals = [];
  var dom = createDom(), clock = now == null ? null : new Date(now).getTime();
  // 到期边界用可推进的本地时钟，不等真实分钟，也不依赖运行测试当天的日期。
  var UiDate = clock == null ? Date : class extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  };
  var sandbox = {
    console: { log: function () {}, warn: function () {}, error: function () {} },
    chrome: createChrome(mem, onChanged),
    document: dom.document,
    location: { reload: function () { reloaded++; } },
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    setInterval: function (fn, ms) { intervals.push({ fn: fn, ms: ms }); return intervals.length; },
    clearInterval: function (id) { intervals[id - 1] = null; },
    Date: UiDate, JSON: JSON, Math: Math, URL: URL, Blob: Blob, navigator: { userAgent: "test" },
    // FileReader：同步回调，省掉等待；calendar.js 只用到 result / onload / onerror
    FileReader: function () {
      this.readAsText = function (f) {
        if (f._broken) { this.error = { message: "读不了" }; this.onerror && this.onerror(); return; }
        this.result = f._text;
        this.onload && this.onload();
      };
    }
  };
  var ctx = vm.createContext(sandbox);
  // 种子必须在加载脚本**之前**放进存储：calendar.js 末尾直接调 boot()，
  // 而 chrome.storage.local.get 是同步取快照的（真浏览器里也是立刻发请求），
  // 放到后面再塞就会渲染出一份空文档。
  if (seed) mem[KEY] = seed;
  ["lib/agents.js", "lib/normalize.js", "lib/diagnose.js", "lib/store.js", "ui/calendar.js"].forEach(function (f) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
  });
  return {
    ctx: ctx, mem: mem, el: dom.el, deletes: deletes, reloaded: function () { return reloaded; },
    intervals: intervals,
    setNow: function (value) { clock = new Date(value).getTime(); },
    tick: function () { intervals.forEach(function (t) { if (t) t.fn(); }); }
  };
}

function seedDoc(schema) {
  return {
    schema: schema || 1, batches: [], captures: [],
    agents: {
      qoder: { id: "qoder", fetchMode: "direct", origin: "https://qoder.com", enabled: true },
      // 其余三家也显式置开：这个种子模拟"四个平台都在用"的老文档。
      // 未授权平台默认关闭这条规则由 store 的 migrate 单测单独钉住
      // （见 integration.test.cjs「enabled 默认值」），不在这里重复验证。
      trae: { id: "trae", fetchMode: "unauthorized", enabled: true },
      workbuddy: { id: "workbuddy", fetchMode: "unauthorized", enabled: true },
      lobsterai: { id: "lobsterai", fetchMode: "unauthorized", enabled: true }
    },
    settings: { threshold: 14, staleDays: 7, lazySyncDays: 3 },
    lastSyncAt: null, ui: {}
  };
}

function booted(ext) {
  // boot() 是异步的（Store.load → render），等两个 tick 足够
  return new Promise(function (res) { setTimeout(res, 30); }).then(function () { return ext; });
}

function expiryBatch(id, day, instant, agent) {
  return {
    batchId: id, agent: agent || "qoder", label: id, unit: "credits", granted: 100, remaining: 100,
    expiresAt: day, resetInstant: instant ? new Date(instant).toISOString() : null,
    source: "auto", capturedAt: "2026-10-22T08:00:00.000Z"
  };
}
function rowIds(html) {
  return Array.from(html.matchAll(/data-bid="([^"]+)"/g), function (m) { return m[1]; });
}
/* 047 · 阈值分段控件：桩里 #thr 没有 querySelectorAll，点不到真实按钮，
 * 所以造一个最小的"被点中的选项"，让 onclick 里的 closest(".so") 能拿到它。 */
function driveThr(ext, v) {
  var btn = {
    getAttribute: function (k) { return k === "data-v" ? String(v) : null; },
    closest: function (sel) { return sel === ".so" ? btn : null; }
  };
  ext.el("#thr").onclick({ target: btn });
}
function clickAct(ext, container, act, id) {
  var target = { getAttribute: function (name) { return name === "data-act" ? act : name === "data-id" ? id : null; } };
  ext.el(container).onclick({ target: { closest: function (s) { return s === "[data-act]" ? target : null; } } });
}
function editField(ext, name, value) {
  var el = ext.el('#detail [data-f="' + name + '"]');
  el.value = value;
  el.getAttribute = function (attr) { return attr === "data-f" ? name : null; };
  return el;
}
function dayHtml(ext, day) {
  return (ext.el("#grid").innerHTML.split('data-day="' + day + '"')[1] || "").split('<div class="cell')[0];
}
function clickDay(ext, day, entries, out) {
  var cell = {
    getAttribute: function (attr) { return attr === "data-day" ? day : null; },
    classList: { contains: function (cls) { return cls === "out" && out; } }
  };
  ext.el("#grid").onclick({ target: { closest: function (s) {
    return s === ".cell" ? cell : s === ".entries" && entries ? {} : null;
  } } });
}
function clickBatch(ext, container, id) {
  var row = { getAttribute: function (attr) { return attr === "data-bid" ? id : null; } };
  ext.el(container).onclick({ target: { closest: function (s) { return s === "[data-bid]" ? row : null; } } });
}

/* ---------- 1. 页脚必须真的渲染出来 ---------- */
var ui = createUi(seedDoc());
booted(ui).then(function (ext) {
  var foot = ext.el("#foot").innerHTML;
  ok("页脚渲染出来了（renderFoot 有调用方）", foot.indexOf("已实现的规则") >= 0, foot.slice(0, 60));
  ok("页脚有清空入口", foot.indexOf("清空本机数据") >= 0);
  ok("页脚有导入入口", foot.indexOf("导入备份") >= 0);
  ok("页脚有隐藏的文件输入", foot.indexOf('type="file"') >= 0);
  ok("标题下显示当前版本号（读 manifest，不另存常量）",
    ext.el("#modeTag").textContent.indexOf("v0.0.0-test") >= 0, ext.el("#modeTag").textContent);

  /* ---------- 1.1 卡片上的刷新按钮：不用先开授权面板 ---------- */
  var sent = [];
  ext.ctx.chrome.runtime.sendMessage = function (msg, cb) {
    sent.push(msg);
    if (cb) cb({ ok: false, busy: true, error: "上一次刷新还没结束" });
  };
  ok("每个平台卡片都有刷新按钮",
    (ext.el("#cards").innerHTML.match(/data-act="refresh"/g) || []).length === 4,
    ext.el("#cards").innerHTML.slice(0, 100));
  var rbtn = { getAttribute: function (n) { return n === "data-id" ? "trae" : null; } };
  ext.el("#cards").onclick({ target: { closest: function (s) {
    return s === '[data-act="refresh"]' ? rbtn : null;
  } } });
  ok("点卡片刷新直接请求该平台",
    sent.length === 1 && sent[0].type === "REFRESH_CAPTURES" && sent[0].agentId === "trae", sent);
  ok("钩子未驻留的卡片按临时抓取请求（ephemeral）",
    sent.length === 1 && sent[0].ephemeral === true, sent[0]);

  /* ---------- 2. 清空：两段式确认 ---------- */
  var wipeMsgs = [];
  ext.ctx.chrome.runtime.sendMessage = function (msg, cb) { wipeMsgs.push(msg); if (cb) cb({ ok: true }); };
  var wipe = ext.el("#wipe");
  var before = ext.deletes.length;
  wipe.onclick({ preventDefault: function () {} });
  ok("清空第一次点击不删数据", ext.deletes.length === before, ext.deletes);
  ok("清空第一次点击把文案改成确认",
    ext.el("#foot").innerHTML.indexOf("确认清空全部数据") >= 0,
    ext.el("#foot").innerHTML.slice(-80));
  ok("清空第一次点击后数据还在", !!(ext.mem[KEY] && ext.mem[KEY].batches), !!ext.mem[KEY]);

  wipe.onclick({ preventDefault: function () {} });
  // wipe() 是异步的，reload 在下一个 tick
  return new Promise(function (res) { setTimeout(res, 20); }).then(function () {
    ok("清空时请后台卸钩子（注册表不在文档里，UI 删不掉）",
      wipeMsgs.length === 1 && wipeMsgs[0].type === "WIPE_ALL", wipeMsgs);
    /* 清空就是删掉整份文档。出厂值只有一处（defaults 里全关），所以重建出来必然是
     * "四家全关、没有批次"，不需要再补写一份空白文档 —— 那正是上一版漂移的来源。 */
    ok("清空删掉整份文档（不再补写空白文档）", ext.mem[KEY] === undefined, Object.keys(ext.mem));
    var rebuilt = ext.ctx.CreditStore.migrate(null);
    ok("清空后重建的文档四家全关",
      Object.keys(rebuilt.agents).every(function (id) { return rebuilt.agents[id].enabled === false; }),
      rebuilt.agents && Object.keys(rebuilt.agents).map(function (id) { return id + ":" + rebuilt.agents[id].enabled; }));
    ok("清空后刷新页面", ext.reloaded() === 1, ext.reloaded());

    /* ---------- 3. 导入 ---------- */
    return createUi(seedDoc());
  });
}).then(function (ext) {
  return booted(ext).then(function () {
    var file = ext.el("#impFile");
    // 合法备份：1 笔批次 + 1 条样本
    file.files = [{
      name: "credit-calendar-2026-10-22.json", size: 2048, type: "application/json",
      _text: JSON.stringify({
        batches: [{
          agent: "qoder", label: "恢复的包", granted: 1000, remaining: 700,
          expiresAt: "2026-11-30", source: "manual", manualEdited: true
        }],
        captures: [{ agentId: "qoder", url: "https://qoder.com/api/usage", bodyPreview: '{"a":1}', score: 6 }]
      })
    }];
    file.onchange.call(file);

    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
      var b = (ext.mem[KEY].batches || []);
      var c = (ext.mem[KEY].captures || []);
      ok("导入：批次进了文档", b.length === 1, b.length);
      ok("导入：字段按白名单重写", b[0] && b[0].label === "恢复的包" && b[0].remaining === 700,
        b[0] && { label: b[0].label, remaining: b[0].remaining });
      ok("导入：样本进了文档", c.length === 1, c.length);
      ok("导入：提示里说清加了几笔",
        ext.el("#toast").textContent.indexOf("批次 +1") >= 0, ext.el("#toast").textContent);
      ok("导入：文件选择框被清空（能连续导入同一个文件）", file.value === "", file.value);

      // 再导一次同样的文件：不重复
      file.files = [{
        name: "again.json", size: 100, type: "application/json",
        _text: JSON.stringify({ batches: [{ agent: "qoder", label: "恢复的包", granted: 1000, remaining: 700, expiresAt: "2026-11-30" }] })
      }];
      file.onchange.call(file);
      return new Promise(function (res) { setTimeout(res, 30); });
    }).then(function () {
      ok("导入：同一笔不会重复加", (ext.mem[KEY].batches || []).length === 1, ext.mem[KEY].batches.length);

      // 坏 JSON：只提示，不动文档
      file.files = [{ name: "bad.json", size: 10, type: "application/json", _text: "{ 这不是 JSON" }];
      file.onchange.call(file);
      return new Promise(function (res) { setTimeout(res, 20); });
    }).then(function () {
      ok("导入坏 JSON：给出提示", ext.el("#toast").textContent.indexOf("不是合法 JSON") >= 0,
        ext.el("#toast").textContent);
      ok("导入坏 JSON：文档没变", (ext.mem[KEY].batches || []).length === 1, ext.mem[KEY].batches.length);

      // 结构不对：batches 不是数组，不能把 doc 打烂
      file.files = [{ name: "weird.json", size: 10, type: "application/json", _text: '{"batches":"no"}' }];
      file.onchange.call(file);
      return new Promise(function (res) { setTimeout(res, 20); });
    }).then(function () {
      ok("导入结构不对：文档仍是数组", Array.isArray(ext.mem[KEY].batches), typeof ext.mem[KEY].batches);
      ok("导入结构不对：提示没有可导入的内容",
        ext.el("#toast").textContent.indexOf("没有能导入") >= 0, ext.el("#toast").textContent);
    });
  });
}).then(function () {
  /* ---------- 4. 「已不在后台返回」不计入余额（v0.3.17，v1.1.2 起卡片不显示） ----------
   * 真机症状：卡片写着「可用 2115」，平台后台只有 1984，差的是 5 笔已经消失的批次。
   * 这里钉住三件事：卡片余额不含它们、卡片上不再显示 gone 行（v1.1.2）、日历/即将到期不画它们。
   */
  var day = function (n) {
    var d = new Date(); d.setDate(d.getDate() + n);
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  };
  var seed = seedDoc();
  seed.agents.lobsterai = { id: "lobsterai", fetchMode: "capture", origin: "https://lobsterai.youdao.com", enabled: true };
  seed.batches = [
    { agent: "lobsterai", label: "在的 A", unit: "credits", granted: 500, remaining: 500,
      expiresAt: day(20), batchId: "lob-a", capturedAt: new Date().toISOString(), source: "auto" },
    { agent: "lobsterai", label: "在的 B", unit: "credits", granted: 100, remaining: 100,
      expiresAt: day(25), batchId: "lob-b", capturedAt: new Date().toISOString(), source: "auto" },
    { agent: "lobsterai", label: "消失的 C", unit: "credits", granted: 100, remaining: 100,
      expiresAt: day(15), batchId: "lob-c", capturedAt: new Date().toISOString(), source: "auto",
      closed: true, closedAt: new Date().toISOString(), absentCount: 3 }
  ];
  var ui2 = createUi(seed);
  return booted(ui2).then(function (ext) {
    var cards = ext.el("#cards").innerHTML;
    // 按 data-agent 切卡片：卡片上显示的是 "LobsterAI"，和 agent id 不同名
    var seg = cards.split('<div class="card"')
      .filter(function (s) { return s.indexOf('data-agent="lobsterai"') >= 0; })[0] || "";
    ok("卡片余额不含已消失的批次（500+100，不是 700）", seg.indexOf("600") >= 0, seg.slice(0, 260));
    ok("卡片上没有把消失的 100 算进余额", seg.indexOf("可用") >= 0 && seg.indexOf("700") < 0, seg.slice(0, 260));
    ok("卡片上不再显示「已不在后台返回」行（v1.1.2）", seg.indexOf("已不在后台返回") < 0, seg.slice(0, 400));
    ok("「即将到期」不列已消失的批次",
      ext.el("#upcoming").innerHTML.indexOf("消失的 C") < 0, ext.el("#upcoming").innerHTML.slice(0, 300));
    ok("月历不画已消失的批次", ext.el("#grid").innerHTML.indexOf("消失的 C") < 0);
  });
}).then(function () {
  /* ---------- 5. 「已不在后台返回」的详情面板 ----------
   * 面板靠 doc.ui.wasted 恢复（'<agent>|gone'）。旧文档里存的是不带后缀的
   * '<agent>'，那种值必须继续打开「已过期未用完」，不能被新编码带歪。
   */
  var day2 = function (n) {
    var d = new Date(); d.setDate(d.getDate() + n);
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  };
  function seedWithPanel(wasted) {
    var s = seedDoc();
    s.agents.lobsterai = { id: "lobsterai", name: "LobsterAI", fetchMode: "capture", enabled: true };
    s.ui = { wasted: wasted };
    s.batches = [
      { agent: "lobsterai", label: "消失的 C", unit: "credits", granted: 100, remaining: 100,
        expiresAt: day2(15), batchId: "lob-c", capturedAt: new Date().toISOString(), source: "auto",
        closed: true, closedAt: new Date().toISOString() },
      { agent: "lobsterai", label: "过期作废的 D", unit: "credits", granted: 50, remaining: 50,
        expiresAt: day2(-3), batchId: "lob-d", capturedAt: new Date().toISOString(), source: "auto" }
    ];
    return s;
  }
  var goneUi = createUi(seedWithPanel("lobsterai|gone"));
  return booted(goneUi).then(function (ext) {
    var d = ext.el("#detail").innerHTML;
    ok("详情面板：打开「已不在后台返回」", d.indexOf("已不在后台返回") >= 0, d.slice(0, 200));
    ok("详情面板：列出消失的那笔", d.indexOf("消失的 C") >= 0, d.slice(0, 300));
    ok("详情面板：不把过期作废的那笔混进来", d.indexOf("过期作废的 D") < 0, d.slice(0, 300));
    return booted(createUi(seedWithPanel("lobsterai")));
  }).then(function (ext) {
    var d = ext.el("#detail").innerHTML;
    ok("详情面板：旧文档里的旧编码仍打开「已过期未用完」", d.indexOf("已过期未用完") >= 0, d.slice(0, 200));
    ok("详情面板：旧编码不会误开「已不在后台返回」", d.indexOf("已不在后台返回") < 0, d.slice(0, 200));
  });
}).then(function () {
  /* ---------- 6. 「立即同步」的临时钩子提示（v0.3.19） ----------
   * 钩子已解除的平台现在也会被同步临时抓一次。提示必须说清楚「临时装钩子、
   * 读完已注销」，否则用户会以为扩展又把钩子常驻装回去了。
   */
  var ui3 = createUi(seedDoc());
  return booted(ui3).then(function (ext) {
    // toast 队列靠 setTimeout 逐条排队；这里把长延时改成同步执行，直接看最后一条。
    var realSetTimeout = ext.ctx.setTimeout;
    ext.ctx.setTimeout = function (fn, ms) {
      if (ms >= 2600) { fn(); return 0; }
      return realSetTimeout(fn, ms);
    };
    ext.ctx.chrome.runtime.sendMessage = function (msg, cb) {
      cb({
        ok: true, ran: ["lobsterai"],
        results: [{
          agentId: "lobsterai", ok: true, fresh: true, ephemeral: true,
          added: 1, updated: 0, sampleAt: new Date().toISOString()
        }]
      });
    };
    var btn = ext.el("#sync");
    btn.onclick.call(btn, {});
    return new Promise(function (res) { realSetTimeout(res, 30); }).then(function () {
      var t = ext.el("#toast").textContent;
      ok("同步提示：临时抓取要明说「读完已注销」", t.indexOf("临时装钩子，读完已注销") >= 0, t);
      ok("同步提示：不再把临时抓取说成「没装钩子」", t.indexOf("没装钩子") < 0, t);
      // v0.3.36 起按钮自己变进度条：跑完先收成对勾、再展开"已同步"，文案不再是"立即同步"。
      // 这里要钉的是「不能卡在加载态」：已经能再点，且不再显示"同步中"。
      ok("同步提示：按钮已复位", btn.disabled === false && btn.textContent.indexOf("同步中") < 0,
        { disabled: btn.disabled, text: btn.textContent });
    });
  });
}).then(function () {
  /* ---------- 7. 四个平台：实际日期、完整时分、同日顺序与精确过期 ---------- */
  var seed = seedDoc(2), day = "2026-10-23";
  var invalid = expiryBatch("invalid", day);
  invalid.resetInstant = "not-a-date";
  var stale = expiryBatch("stale", day, "2026-10-22T09:30:00");
  stale.manualEdited = true; // 手动换过日期，旧时刻不可再用于显示、排序或判过期
  seed.batches = [
    expiryBatch("date-only", day),
    expiryBatch("lobster-time", day, day + "T18:45:12", "lobsterai"),
    expiryBatch("expired", day, day + "T10:30:00"),
    expiryBatch("tomorrow-midnight", "2026-10-24", "2026-10-24T00:00:00"),
    expiryBatch("workbuddy-time", day, day + "T16:07:00", "workbuddy"),
    invalid, stale,
    expiryBatch("qoder-time", day, day + "T13:05:00", "qoder"),
    expiryBatch("trae-time", day, day + "T14:06:00", "trae"),
    expiryBatch("exact-boundary", day, day + "T12:00:00"),
    expiryBatch("yesterday", "2026-10-22"),
    expiryBatch("midnight-expired", day, day + "T00:00:00"),
    expiryBatch("outside-threshold", "2026-11-07"),
    Object.assign(expiryBatch("closed", day), { closed: true })
  ];
  return booted(createUi(seed, day + "T12:00:00")).then(function (ext) {
    var html = ext.el("#upcoming").innerHTML, ids = rowIds(html);
    ["13:05", "14:06", "16:07", "18:45"].forEach(function (hm) {
      ok("即将到期：完整本地日期与时分 " + hm, html.includes(day + " " + hm + " 到期"));
    });
    ok("零点批次显示实际到期日，不减一天", html.includes("2026-10-24 00:00 到期"));
    ok("同日按精确时间排序", JSON.stringify(ids.slice(0, 4)) === JSON.stringify([
      "qoder-time", "trae-time", "workbuddy-time", "lobster-time"
    ]), ids);
    ["date-only", "invalid", "stale"].forEach(function (id) {
      var row = html.split('data-bid="' + id + '"')[1] || "";
      row = row.split('data-bid="')[0];
      ok("未知时间仅显示日期：" + id, /2026-10-23(?:（具体时间未知）)? 到期/.test(row) && !/2026-10-23 \d{2}:\d{2}/.test(row));
      ok("未知时间排同日日末：" + id, ids.indexOf(id) >= 4 && ids.indexOf(id) < ids.indexOf("tomorrow-midnight"), ids);
    });
    ok("已精确过期/恰好到期/超阈值/关闭批次均被剔除", ids.length === 8 && [
      "expired", "exact-boundary", "yesterday", "midnight-expired", "outside-threshold", "closed"
    ].every(function (id) { return !ids.includes(id); }), ids);
    ok("即将到期与卡片使用「今天到期」", html.includes("今天到期") && ext.el("#cards").innerHTML.includes("今天到期")
      && !html.includes("今天最后可用") && !ext.el("#cards").innerHTML.includes("今天最后可用"));
    ok("卡片最近一笔也按精确时间排序", ext.el("#cards").innerHTML.includes("最近一笔 <b>qoder-time</b>"));

    // formatExpiry 的输出仍经过 HTML 转义，不能变成标签。
    var format = ext.ctx.CreditNormalize.formatExpiry;
    ext.ctx.CreditNormalize.formatExpiry = function () { return '<time datetime="x">&</time>'; };
    ext.tick();
    ok("到期格式化结果经过 HTML 转义", ext.el("#upcoming").innerHTML.includes("&lt;time datetime=&quot;x&quot;&gt;&amp;&lt;/time&gt;"));
    ext.ctx.CreditNormalize.formatExpiry = format;
  });
}).then(function () {
  /* ---------- 8. 编辑同日已过期批次；草稿/保存后的日期都不能带旧时间 ---------- */
  var seed = seedDoc(2), day = "2026-10-23";
  var batch = expiryBatch("edit-expired", day, day + "T10:30:00");
  seed.batches = [batch]; seed.ui.edit = batch.batchId;
  return booted(createUi(seed, day + "T12:00:00")).then(function (ext) {
    var html = ext.el("#detail").innerHTML;
    ok("编辑同日已过期：不再显示今天可用/今天到期", html.includes("已过期") && !html.includes("今天到期") && !html.includes("今天最后可用"));
    ok("编辑到期日期标签已更新", html.includes("<label>到期日期</label>") && !html.includes("最后一个可用日"));
    ok("有效元信息显示完整清零时刻", html.includes("实际清零时刻 2026-10-23 10:30"));
    ok("同日过期不显示已过期 0 天", !html.includes("已过期 0 天"));
    ok("日历同日平台全部已过期时降饱和", /class="e dim"[^>]*data-agent="qoder"/.test(ext.el("#grid").innerHTML));

    var fields = [
      editField(ext, "label", batch.label), editField(ext, "expiresAt", "2026-10-24"),
      editField(ext, "remaining", "100"), editField(ext, "granted", "100"), editField(ext, "source", "auto")
    ];
    var date = fields[1], writes = ext.el("#detail")._writes;
    ext.el("#detail").oninput({ target: date });
    ok("修改日期草稿立即隐藏旧时刻", ext.el("#editExpiryMeta").innerHTML === "");
    ok("日期草稿状态不沿用旧过期时刻", ext.el("#editExpiryStatus").innerHTML === "还有 1 天");
    ok("日期草稿更新不重建表单", ext.el("#detail")._writes === writes);
    date.value = day; ext.el("#detail").oninput({ target: date });
    ok("改回原日期才恢复有效时间与过期状态", ext.el("#editExpiryMeta").innerHTML.includes("10:30")
      && ext.el("#editExpiryStatus").innerHTML.includes("已过期"));
    date.value = "2026-10-24";
    ext.ctx.document.querySelectorAll = function (s) { return s === "#detail [data-f]" ? fields : []; };
    clickAct(ext, "#detail", "save");
    return booted(ext).then(function () {
      var saved = ext.mem[KEY].batches[0];
      ok("修改到期日期已保存", saved.expiresAt === "2026-10-24");
      ok("保存后元信息不显示旧清零时刻", !ext.el("#detail").innerHTML.includes("实际清零时刻"));
      ok("保存后即将到期仅显示新日期", /2026-10-24(?:（具体时间未知）)? 到期/.test(ext.el("#upcoming").innerHTML)
        && !ext.el("#upcoming").innerHTML.includes("10:30"));
    });
  });
}).then(function () {
  // 直接读取已编辑的旧文档也不能显示不匹配/无效的 resetInstant。
  return Promise.all(["2026-10-22T09:30:00", "invalid"].map(function (instant) {
    var seed = seedDoc(2), b = expiryBatch("old-time", "2026-10-23");
    b.resetInstant = instant === "invalid" ? instant : new Date(instant).toISOString();
    b.manualEdited = true;
    seed.batches = [b]; seed.ui.edit = b.batchId;
    return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
      ok("旧文档无效元信息不显示：" + instant, !ext.el("#detail").innerHTML.includes("实际清零时刻")
        && ext.el("#detail").innerHTML.includes("今天到期"));
    });
  }));
}).then(function () {
  var seed = seedDoc(2), b = expiryBatch("time-conflict", "2026-10-23", "2026-10-23T13:05:00");
  b.manualEdited = true; b.conflict = true;
  b.scraped = { label: b.label, remaining: 100, granted: 100, expiresAt: b.expiresAt,
    resetInstant: new Date("2026-10-23T14:06:00").toISOString(), capturedAt: b.capturedAt };
  seed.batches = [b]; seed.ui.edit = b.batchId;
  return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
    var html = ext.el("#detail").innerHTML;
    ok("时间冲突显示两份完整日期时分", html.includes("2026-10-23 13:05 到期") && html.includes("2026-10-23 14:06 到期"));
  });
}).then(function () {
  /* ---------- 9. 每分钟局部刷新：跨到期时刻/午夜且不打断输入和加载态 ---------- */
  var seed = seedDoc(2), day = "2026-10-23";
  seed.batches = [
    Object.assign(expiryBatch("timer-exact", day, day + "T12:00:00"), { remaining: 40 }),
    Object.assign(expiryBatch("timer-date", day), { remaining: 60 }),
    expiryBatch("timer-tomorrow", "2026-10-24")
  ];
  seed.ui.edit = "timer-exact";
  return booted(createUi(seed, day + "T11:59:00")).then(function (ext) {
    ok("仅注册一个每分钟刷新定时器", ext.intervals.length === 1 && ext.intervals[0].ms === 60000);
    ok("到期前精确批次仍在即将到期", rowIds(ext.el("#upcoming").innerHTML).includes("timer-exact"));
    var date = editField(ext, "expiresAt", day), label = editField(ext, "label", "尚未保存的名称");
    var detailWrites = ext.el("#detail")._writes, footWrites = ext.el("#foot")._writes;
    var sync = ext.el("#sync"); sync.onclick.call(sync); // sendMessage 不回调，模拟同步中
    ext.el("#btnAuth").onclick();
    var authWrites = ext.el("#authBody")._writes;
    var url = ext.el('[data-url="qoder"]'); url.value = "https://example.test/unfinished";
    ext.ctx.document.activeElement = url;
    var refresh = ext.el('[data-act="reauth"][data-id="qoder"]');
    refresh.disabled = true; refresh.textContent = "刷新中…";
    ext.setNow(day + "T12:00:00"); ext.tick();
    ok("到期时无需存储事件即从 upcoming 剔除", !rowIds(ext.el("#upcoming").innerHTML).includes("timer-exact"));
    ok("到期时余额与过期统计更新", ext.el("#cards").innerHTML.includes('class="balance">160<span')
      && ext.el("#cards").innerHTML.includes("已过期未用完"));
    ok("编辑中状态也随时刻变成已过期", ext.el("#editExpiryStatus").innerHTML.includes("已过期"));
    ok("定时器不重建编辑表单、不覆盖草稿", ext.el("#detail")._writes === detailWrites && label.value === "尚未保存的名称");
    ok("定时器保留授权输入和焦点", ext.el("#authBody")._writes === authWrites
      && url.value === "https://example.test/unfinished" && ext.ctx.document.activeElement === url);
    ok("定时器保留同步与平台刷新加载态", sync.disabled && sync.textContent === "同步中…"
      && refresh.disabled && refresh.textContent === "刷新中…");
    ok("定时器不重画页脚确认/文件输入", ext.el("#foot")._writes === footWrites);

    date.value = "2026-10-24"; ext.el("#detail").oninput({ target: date });
    ext.setNow("2026-10-24T00:00:00"); ext.tick();
    ok("跨午夜重新计算 TODAY 并剔除日期-only 旧批次", JSON.stringify(rowIds(ext.el("#upcoming").innerHTML)) === '["timer-tomorrow"]');
    ok("跨午夜更新日历今天标记", /data-day="2026-10-24"[^>]*><div class="dnum"><span class="td">今天/.test(ext.el("#grid").innerHTML));
    ok("跨午夜仍以草稿日期显示到期状态，不恢复旧时间", ext.el("#editExpiryStatus").innerHTML.includes("今天到期")
      && ext.el("#editExpiryMeta").innerHTML === "" && ext.el("#detail")._writes === detailWrites);

    // 粘贴授权样本中的 textarea 也不能被定时器重画。
    clickAct(ext, "#authBody", "paste", "qoder");
    var pasteWrites = ext.el("#authBody")._writes, paste = ext.el("#pasteBody");
    paste.value = '{"unfinished":'; ext.ctx.document.activeElement = paste;
    ext.tick();
    ok("定时器保留授权样本输入", ext.el("#authBody")._writes === pasteWrites && paste.value === '{"unfinished":');
    ext.el("#closeAuth").onclick();
  });
}).then(function () {
  var html = fs.readFileSync(path.join(ROOT, "ui/calendar.html"), "utf8");
  var js = fs.readFileSync(path.join(ROOT, "ui/calendar.js"), "utf8");
  // v0.3.39 起阈值是自定义分段控件（047），不再是原生 select：选项靠 data-v，
  // 选中态靠 aria-checked。控件内部不含嵌套 div，所以第一个 </div> 就是它的结束。
  var seg = (html.match(/<div class="seg" id="thr"[\s\S]*?<\/div>/) || [""])[0];
  ok("阈值选项包含 3/7/14/30 天",
    Array.from(seg.matchAll(/data-v="(\d+)"/g), function (m) { return m[1]; }).join(",") === "3,7,14,30",
    seg.slice(0, 120));
  var sel3 = (seg.match(/<button[^>]*data-v="3"[^>]*>/) || [""])[0];
  ok("HTML 默认选中 3 天",
    /aria-checked="true"/.test(sel3) && (seg.match(/aria-checked="true"/g) || []).length === 1,
    sel3);
  // DOM 桩里 #thr 没有 querySelectorAll，setThr 会整段跳过，选中态测不到；
  // 这里钉住"重绘时确实会去同步控件"，否则控件会永远停在初始那一格。
  ok("renderUpcoming 把阈值同步到分段控件",
    /function renderUpcoming\(\)[\s\S]{0,220}?setThr\(doc\.settings\.threshold\)/.test(js));
  return booted(createUi(null, "2026-10-23T12:00:00")).then(function (ext) {
    ok("空列表文案使用 3 天", ext.el("#upcoming").innerHTML.includes("未来 3 天内无积分到期"));
  });
}).then(function () {
  /* 上次停在 9 月 15 日：再次打开应回到今天，而不是恢复旧选中日期 */
  var seed = seedDoc();
  seed.ui = { sel: "2026-09-15", view: [2026, 8] };
  return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
    var grid = ext.el("#grid").innerHTML;
    ok("打开时默认选中今天", /class="cell[^"]*sel[^"]*" data-day="2026-10-23"/.test(grid), grid.slice(0, 120));
    ok("打开时月份回到今天所在月", grid.includes('data-day="2026-10-01"'), ext.mem[KEY].ui);
  });
}).then(function () {
  var seed = seedDoc(2);
  delete seed.settings.threshold;
  seed.batches = ["2026-10-23", "2026-10-26", "2026-10-27", "2026-10-30", "2026-11-06", "2026-11-22"].map(function (day, i) {
    return expiryBatch("threshold-" + i, day);
  });
  return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
    ok("默认 3 天含今天和第 3 天，不含第 4 天", rowIds(ext.el("#upcoming").innerHTML).join(",") === "threshold-0,threshold-1");
    return [7, 14, 30, 3].reduce(function (previous, threshold) {
      return previous.then(function () {
        driveThr(ext, threshold);
        return booted(ext).then(function () {
          var expected = { 3: 2, 7: 4, 14: 5, 30: 6 }[threshold];
          ok("切换 " + threshold + " 天立即更新逐笔列表", rowIds(ext.el("#upcoming").innerHTML).length === expected);
          ok("切换 " + threshold + " 天已持久化", ext.mem[KEY].settings.threshold === threshold);
        });
      });
    }, Promise.resolve()).then(function () {
      return booted(createUi(ext.mem[KEY], "2026-10-23T12:00:00"));
    }).then(function (reopened) {
      ok("重新打开保留 3 天选择", reopened.mem[KEY].settings.threshold === 3);
      // 分段控件点不出非法值，但 data-v 被改坏、或将来接入别的入口时钳制仍要在：
      // 阈值一旦坏掉「即将到期」会永久空白，用户只会以为"最近没有要过期的"。
      driveThr(reopened, "9999");
      return booted(reopened).then(function () {
        ok("越界阈值被压到 365 天", reopened.mem[KEY].settings.threshold === 365);
        driveThr(reopened, "0");
        return booted(reopened).then(function () {
          ok("阈值 0 被抬到 1 天", reopened.mem[KEY].settings.threshold === 1);
          ok("钳制后列表不为空（不会让人误以为没有要过期的）",
            rowIds(reopened.el("#upcoming").innerHTML).length > 0,
            reopened.el("#upcoming").innerHTML.slice(0, 120));
        });
      });
    });
  });
}).then(function () {
  var seed = seedDoc(2), day = "2026-10-23";
  seed.batches = [
    Object.assign(expiryBatch("group-q1", day, day + "T13:05:00"), { remaining: 100.25 }),
    Object.assign(expiryBatch("group-q2", day, day + "T18:30:00"), { remaining: 50.5 }),
    Object.assign(expiryBatch("group-expired", day, day + "T10:00:00"), { remaining: 20 }),
    Object.assign(expiryBatch("group-unknown", day), { remaining: 5 }),
    Object.assign(expiryBatch("group-trae", day, day + "T14:06:00", "trae"), { remaining: 80 }),
    Object.assign(expiryBatch("group-lobster", day, day + "T15:07:00", "lobsterai"), { remaining: 90 }),
    Object.assign(expiryBatch("group-workbuddy", day, day + "T16:08:00", "workbuddy"), { remaining: 70 }),
    // 第 5 个平台（手填批次可以是任意 agent）：v0.3.21 起每格显示 4 行，超出才折叠。
    // 时刻已过，进历史不进「即将到期」，upcoming 断言不受影响。
    Object.assign(expiryBatch("group-fifth", day, day + "T09:00:00", "other-platform"), { remaining: 60 }),
    Object.assign(expiryBatch("group-closed", day), { closed: true, remaining: 999 }),
    expiryBatch("group-tomorrow", "2026-10-24"),
    expiryBatch("group-past1", "2026-10-22"), expiryBatch("group-past2", "2026-10-22")
  ];
  var original = JSON.stringify(seed.batches);
  return booted(createUi(seed, day + "T12:00:00")).then(function (ext) {
    var cell = dayHtml(ext, day), tomorrow = dayHtml(ext, "2026-10-24"), past = dayHtml(ext, "2026-10-22");
    ok("已有 14 天阈值不被新默认值覆盖", ext.mem[KEY].settings.threshold === 14,
      ext.mem[KEY].settings.threshold);
    ok("同日同平台只显示一条", (cell.match(/data-agent="qoder"/g) || []).length === 1);
    ok("平台内合计保留小数、排除已关闭批次", cell.includes("</b> 175.75</div>") && cell.includes("Qoder · 4 笔"));
    ok("不同平台不合并金额", cell.includes('data-agent="trae"') && cell.includes("</b> 80</div>")
      && cell.includes('data-agent="lobsterai"') && cell.includes("</b> 90</div>"));
    ok("每格最多四平台，更多按平台数提示", (cell.match(/data-agent=/g) || []).length === 4 && cell.includes("+1 个平台，点开看"));
    ok("折叠时前四行按剩余量排序", (function () {
      var order = Array.from(cell.matchAll(/data-agent="([^"]+)"/g), function (m) { return m[1]; });
      return order.join(",") === "qoder,lobsterai,trae,workbuddy";
    })());
    ok("不同日期不合并", tomorrow.includes("Qoder · 1 笔") && tomorrow.includes("</b> 100</div>"));
    ok("有效与过期混合组保持正常色", /class="e"[^>]*data-agent="qoder"/.test(cell));
    ok("全部已过期组降饱和且保留历史合计", /class="e dim"[^>]*data-agent="qoder"/.test(past) && past.includes("</b> 200</div>"));
    ok("聚合条不再指向任意单笔 ID", rowIds(cell).length === 0);
    var upcomingIds = rowIds(ext.el("#upcoming").innerHTML);
    ok("即将到期仍逐笔且不混入过期/关闭记录", upcomingIds.length === 7 && ["group-q1", "group-q2", "group-unknown"].every(function (id) {
      return upcomingIds.includes(id);
    }) && !upcomingIds.includes("group-expired") && !upcomingIds.includes("group-closed"));

    clickDay(ext, day, true);
    var detail = ext.el("#detail").innerHTML;
    ok("点击合并条进入当天逐笔明细", detail.includes("2026/10/23 到期明细") && rowIds(detail).length === 8);
    ok("到期明细按精确时刻先后排序（未知时刻排日末，不按剩余量）", (function () {
      return rowIds(detail).join(",") === [
        "group-fifth", "group-expired", "group-q1", "group-trae",
        "group-lobster", "group-workbuddy", "group-q2", "group-unknown"
      ].join(",");
    })(), rowIds(detail));
    ok("日明细包含折叠的平台和历史过期批次", rowIds(detail).includes("group-workbuddy") && rowIds(detail).includes("group-expired")
      && detail.includes("已过期") && !rowIds(detail).includes("group-closed"));
    ["13:05", "18:30", "10:00", "14:06", "15:07", "16:08", "09:00"].forEach(function (hm) {
      ok("到期明细显示完整日期时分 " + hm, detail.includes(day + " " + hm + " 到期"));
    });
    ok("到期明细不伪造未知时分", detail.includes(day + "（具体时间未知） 到期"));
    clickDay(ext, day, true);
    ok("再次点击合并条仍保持明细打开", rowIds(ext.el("#detail").innerHTML).length === 8);

    var format = ext.ctx.CreditNormalize.formatExpiry;
    ext.ctx.CreditNormalize.formatExpiry = function () { return '<time datetime="x">&</time>'; };
    ext.tick();
    ok("到期明细格式化时间也经过 HTML 转义", ext.el("#detail").innerHTML.includes("&lt;time datetime=&quot;x&quot;&gt;&amp;&lt;/time&gt;"));
    ext.ctx.CreditNormalize.formatExpiry = format;
    clickBatch(ext, "#detail", "group-q2");
    ok("聚合后的逐笔明细仍能编辑指定批次", ext.el("#detail").innerHTML.includes('value="group-q2"')
      && ext.el("#detail").innerHTML.includes("实际清零时刻 2026-10-23 18:30"));
    clickAct(ext, "#detail", "close");
    ok("关闭单笔编辑回到当天明细", rowIds(ext.el("#detail").innerHTML).length === 8);
    clickBatch(ext, "#upcoming", "group-q1");
    ok("即将到期仍直接进入对应批次编辑", ext.el("#detail").innerHTML.includes('value="group-q1"'));
    clickDay(ext, day, false);
    ok("点击日期空白也显示完整日期时分", ext.el("#detail").innerHTML.includes(day + " 13:05 到期"));
    clickDay(ext, day, false);
    ok("再次点击日期空白可取消选择", ext.el("#detail").innerHTML.includes("批次明细") && rowIds(ext.el("#detail").innerHTML).length === 0);
    clickDay(ext, "2026-11-01", false, true);
    ok("跨月占位格仍不可选择", ext.el("#detail").innerHTML.includes("批次明细"));
    return booted(ext).then(function () {
      ok("日历聚合与点击均不修改底层批次", JSON.stringify(ext.mem[KEY].batches) === original);
    });
  });
}).then(function () {
  /* ---------- 11. 导入上限要装得下自己的导出（v0.3.32） ----------
   * expDoc 导出整份 doc，60 条样本 × 单条 200k 字符最坏几十 MB；旧上限 8MB
   * 会把用户自己刚导出的备份误判成「不像是本扩展导出的数据」。
   */
  var ui = createUi(seedDoc());
  return booted(ui).then(function (ext) {
    var file = ext.el("#impFile");
    file.files = [{
      name: "big-backup.json", size: 9 * 1024 * 1024, type: "application/json",
      _text: JSON.stringify({ batches: [{
        agent: "qoder", label: "大备份", granted: 10, remaining: 10, expiresAt: "2026-12-01"
      }] })
    }];
    file.onchange.call(file);
    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
      ok("导入：9MB 的合法备份不会被误判成「不像本扩展导出」",
        (ext.mem[KEY].batches || []).length === 1, ext.mem[KEY].batches);
      ok("导入：大备份照常提示加了几笔",
        ext.el("#toast").textContent.indexOf("批次 +1") >= 0, ext.el("#toast").textContent);
    });
  });
}).then(function () {
  /* ---------- 12. 看样本：目标接口置顶、via 转义（v0.3.32） ----------
   * 旧列表按分数排，LobsterAI 的 plans（11 分）永远排在真正被采用的
   * profile-summary（9 分）前面；文案还写着「最高分那条就是目标」。
   */
  var TARGET = "https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list";
  var NOISE = "https://api.trae.cn/trae/api/v2/pay/plans";
  var seed = seedDoc(2);
  seed.agents.trae = {
    id: "trae", name: "TRAE", fetchMode: "capture", origin: "https://www.trae.cn",
    consoleUrl: "https://www.trae.cn/dashboard", endpoint: TARGET, enabled: true
  };
  seed.captures = [
    { agentId: "trae", url: NOISE, method: "GET", status: 200, score: 11,
      at: "2026-10-22T10:00:00Z", bodyPreview: '{"plans":[]}', bodyLength: 12, via: "<img src=x>" },
    { agentId: "trae", url: TARGET, method: "GET", status: 200, score: 9,
      at: "2026-10-21T10:00:00Z", bodyPreview: '{"packs":[]}', bodyLength: 12, via: "fetch" }
  ];
  return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
    ext.el("#btnAuth").onclick();
    clickAct(ext, "#authBody", "caps", "trae");
    var html = ext.el("#authBody").innerHTML;
    ok("看样本：目标接口排在高分干扰接口前面",
      html.indexOf(TARGET) >= 0 && html.indexOf(TARGET) < html.indexOf(NOISE), html.slice(0, 300));
    ok("看样本：明确标出同步采用的接口", html.includes("目标接口（同步采用这一条）"), html.slice(0, 300));
    ok("看样本：via 经过 HTML 转义",
      html.includes("&lt;img src=x&gt;") && html.indexOf("<img src=x>") < 0, html.slice(0, 400));
  });
}).then(function () {
  /* ---------- 13. 平台地址面板内只读（v0.3.33） ----------
   * 四家后台地址都由 AGENTS/adapter 预置。地址可手改时，填错一行就可能给
   * qoder.com 装上钩子（会让登录态失效），或让两家共用一个 origin 串账。
   */
  return booted(createUi(seedDoc(2), "2026-10-23T12:00:00")).then(function (ext) {
    var sent = [];
    ext.ctx.chrome.runtime.sendMessage = function (msg, cb) {
      sent.push(msg); if (cb) cb({ ok: true, worldAware: true });
    };
    ext.ctx.chrome.permissions = {
      contains: function (_q, cb) { cb(true); },
      request: function (_q, cb) { cb(true); }
    };
    ext.el("#btnAuth").onclick();
    var html = ext.el("#authBody").innerHTML;
    ok("授权面板：四个平台地址都只读",
      (html.match(/data-url=/g) || []).length === 4
        && (html.match(/readonly/g) || []).length === 4, html.slice(0, 300));
    ok("授权面板：地址的 change 监听已移除（不再接受手填地址）",
      ext.el("#authBody").onchange === undefined, typeof ext.el("#authBody").onchange);

    // 即使脚本把 DOM 值改掉，授权也必须用存储里的预置地址。
    var inp = ext.el('[data-url="trae"]');
    inp.value = "https://evil.example/x";
    clickAct(ext, "#authBody", "auth", "trae");
    return new Promise(function (res) { setTimeout(res, 30); }).then(function () {
      ok("授权使用预置地址，而不是 DOM 里的值",
        sent.length === 1 && sent[0].type === "REGISTER_AND_OPEN"
          && sent[0].origin === "https://www.trae.cn"
          && sent[0].url === "https://www.trae.cn/dashboard", sent);
    });
  });
}).then(function () {
  /* ---------- 14. 余额未返回 ≠ 0（v1.1.2） ----------
   * 规则：接口明确返回的 0 是有效数据，必须显示；缺失/连续缺席/请求失败的
   * 批次不进卡片、月历和「即将到期」，也不许拿旧缓存画成 0；手动录入不受
   * 接口状态影响；日明细保留这些批次并注明不显示的原因。
   */
  var seed = seedDoc(2), day = "2026-10-26";
  seed.agents.trae = { id: "trae", name: "TRAE", fetchMode: "capture", origin: "https://www.trae.cn", enabled: true, lastError: "HTTP 401" };
  seed.agents.lobsterai = { id: "lobsterai", name: "LobsterAI", fetchMode: "capture", origin: "https://lobsterai.youdao.com", enabled: true };
  seed.batches = [
    Object.assign(expiryBatch("zero-ok", day), { remaining: 0 }),
    Object.assign(expiryBatch("miss-2", day), { remaining: 500, absentCount: 2 }),
    Object.assign(expiryBatch("req-fail", day, null, "trae"), { remaining: 300 }),
    Object.assign(expiryBatch("manual-keep", day, null, "trae"), { source: "manual", manualEdited: true, absentCount: 3 }),
    Object.assign(expiryBatch("all-ghost", day, null, "lobsterai"), { remaining: 400, absentCount: 1 })
  ];
  return booted(createUi(seed, "2026-10-23T12:00:00")).then(function (ext) {
    // DOM 桩走整块重写路径，卡片没有外层 <div class="card">，按 card-head 切。
    function cardOf(agent) {
      return (ext.el("#cards").innerHTML.split('<div class="card-head">')
        .filter(function (s) { return s.indexOf('data-agent="' + agent + '"') >= 0; })[0]) || "";
    }
    var q = cardOf("qoder"), t = cardOf("trae"), l = cardOf("lobsterai");
    ok("卡片：明确返回的 0 正常显示为 0（不是「暂无数据」）",
      q.includes('class="balance">0<') && q.includes("1 个批次"), q.slice(0, 300));
    ok("卡片：连续缺席的批次不计入余额（500 不出现）", q.indexOf("500") < 0, q.slice(0, 300));
    ok("卡片：卡片上说明几笔未返回不显示", q.includes("1 笔未返回不显示"), q.slice(0, 400));
    ok("卡片：请求失败的平台不显示旧余额（300 不出现）", t.indexOf("300") < 0, t.slice(0, 300));
    ok("卡片：手动录入不受缺席/请求失败影响",
      t.includes('class="balance">100<') && t.includes("1 个批次"), t.slice(0, 300));
    ok("卡片：平台全部未返回时显示「暂无余额数据」而非 0",
      l.includes("暂无余额数据") && l.indexOf('class="balance">0<') < 0, l.slice(0, 400));
    ok("卡片：全部未返回时余额画 —（未知）而不是 0",
      /class="balance"[^>]*>—/.test(l), l.slice(0, 400));

    var cell = dayHtml(ext, day);
    ok("月历：未返回余额的批次不进格子（500/300/400 都不出现）",
      cell.indexOf("500") < 0 && cell.indexOf("300") < 0 && cell.indexOf("400") < 0, cell);
    ok("月历：0 余额与手动批次照常进格子", cell.includes("<b>Qoder</b> 0") && cell.includes("<b>TRAE</b> 100"), cell);

    var up = rowIds(ext.el("#upcoming").innerHTML);
    ok("即将到期：未返回的批次全部剔除",
      ["miss-2", "req-fail", "all-ghost"].every(function (id) { return up.indexOf(id) < 0; }), up);
    ok("即将到期：0 余额与手动批次仍在", up.includes("zero-ok") && up.includes("manual-keep"), up);

    clickDay(ext, day, true);
    var detail = ext.el("#detail").innerHTML, ids = rowIds(detail);
    ok("日明细：未返回批次保留可见（备查、可进编辑）",
      ["miss-2", "req-fail", "all-ghost"].every(function (id) { return ids.indexOf(id) >= 0; }), ids);
    ok("日明细：注明连续缺席原因", detail.includes("最近 2 次未返回，日历不显示"), detail.slice(0, 500));
    ok("日明细：注明请求失败原因", detail.includes("请求失败，日历不显示旧余额"), detail.slice(0, 500));
    ok("日明细：0 余额仍显示 0 而非 —",
      (detail.split('data-bid="zero-ok"')[1] || "").split('data-bid="')[0].includes(">0<"), detail.slice(0, 500));
  });
}).then(function () {
  /* ---------- 16. 平台开关（v1.1.4） ----------
   * 关掉 = 整张卡片消失、日历不标点、不进「即将到期」，但数据一条都不删。
   * 必须同时钉住两件事：
   *   a) 卡片区不留补位入口 —— 关掉之后主界面不该再有任何非数据的占位；
   *   b) 授权弹窗保持全量 —— 那里是关掉的平台唯一还能改回来的地方，跟着过滤就断路了。
   */
  var day16 = function (n) {
    var d = new Date(); d.setDate(d.getDate() + n);
    return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
  };
  var s16 = seedDoc();
  s16.agents.workbuddy = {
    id: "workbuddy", name: "WorkBuddy", fetchMode: "capture",
    origin: "https://www.workbuddy.cn", enabled: false
  };
  s16.batches = [
    // 到期日用「今天」：日历视图默认停在本月，用 +5/+6 天会在月末跑进下个月，
    // 那样「没画出来」的断言会因为不在视图里而假通过。
    { agent: "trae", label: "开着的 TRAE", unit: "credits", granted: 100, remaining: 100,
      expiresAt: day16(0), batchId: "b-trae", capturedAt: new Date().toISOString(), source: "auto" },
    { agent: "workbuddy", label: "关着的 WB", unit: "credits", granted: 900, remaining: 900,
      expiresAt: day16(0), batchId: "b-wb", capturedAt: new Date().toISOString(), source: "auto" }
  ];
  var swUi = createUi(s16);
  return booted(swUi).then(function (ext) {
    var cards = ext.el("#cards").innerHTML;
    ok("开关关闭的平台不渲染卡片", cards.indexOf('data-agent="workbuddy"') < 0, cards.slice(0, 300));
    ok("开关打开的平台照常渲染", cards.indexOf('data-agent="trae"') >= 0, cards.slice(0, 300));
    ok("卡片区不留「添加平台」补位入口", cards.indexOf('data-act="addplatform"') < 0, cards.slice(-300));
    ok("还有平台在看时不出现空状态", cards.indexOf("cards-empty") < 0, cards.slice(-300));

    ok("日历不画关闭平台的批次",
      ext.el("#grid").innerHTML.indexOf('data-agent="workbuddy"') < 0, ext.el("#grid").innerHTML.slice(0, 300));
    ok("「即将到期」不含关闭平台的批次",
      ext.el("#upcoming").innerHTML.indexOf("关着的 WB") < 0, ext.el("#upcoming").innerHTML.slice(0, 300));
    ok("图例不列关闭的平台", ext.el("#legend").innerHTML.indexOf("WorkBuddy") < 0,
      ext.el("#legend").innerHTML.slice(0, 200));
    ok("图例仍列打开的平台", ext.el("#legend").innerHTML.indexOf("TRAE") >= 0,
      ext.el("#legend").innerHTML.slice(0, 200));
    ok("关闭只影响显示，批次一条没少", ext.mem[KEY].batches.length === 2, ext.mem[KEY].batches.length);

    ext.el("#btnAuth").onclick();
    var auth = ext.el("#authBody").innerHTML;
    ok("授权弹窗仍列出关闭的平台（它是唯一的恢复入口）",
      auth.indexOf('data-id="workbuddy"') >= 0, auth.slice(0, 400));
    var wbSwitch = (auth.match(/<button[^>]*data-act="toggleagent" data-id="workbuddy"[^>]*>/) || [""])[0];
    ok("关闭的平台在面板里显示为关着的开关", wbSwitch.indexOf('aria-checked="false"') >= 0, wbSwitch);
    var traeSwitch = (auth.match(/<button[^>]*data-act="toggleagent" data-id="trae"[^>]*>/) || [""])[0];
    ok("打开的平台在面板里显示为开着的开关", traeSwitch.indexOf('aria-checked="true"') >= 0, traeSwitch);

    var sent = [];
    ext.ctx.chrome.runtime.sendMessage = function (msg, cb) {
      sent.push(msg);
      if (cb) cb({ ok: true, agentId: msg.agentId, enabled: msg.enabled, sync: null, needAuth: false });
    };
    clickAct(ext, "#authBody", "toggleagent", "workbuddy");
    return new Promise(function (res) { setTimeout(res, 40); }).then(function () {
      ok("拨开关会请后台落盘并处理钩子（关掉必须卸钩子，UI 自己做不了）",
        sent.length === 1 && sent[0].type === "SET_ENABLED"
          && sent[0].agentId === "workbuddy" && sent[0].enabled === true, sent);
      ok("开关状态写进存储（刷新后不会自己弹回去）",
        ext.mem[KEY].agents.workbuddy.enabled === true, ext.mem[KEY].agents.workbuddy);
      ok("打开后卡片回来了",
        ext.el("#cards").innerHTML.indexOf('data-agent="workbuddy"') >= 0,
        ext.el("#cards").innerHTML.slice(0, 300));
      ok("打开后日历重新标上那笔",
        ext.el("#grid").innerHTML.indexOf('data-agent="workbuddy"') >= 0,
        ext.el("#grid").innerHTML.slice(0, 300));
    });
  });
}).then(function () {
  /* ---------- 17. 全部平台关闭（v1.1.4） ----------
   * 卡片区空掉时只留一句话指向授权弹窗：没有补位卡、没有「添加平台」、不报隐藏数。
   * 那句话要能真的把弹窗调起来，且弹窗里仍然列着全部平台 —— 否则空状态就是死路。 */
  var s17 = seedDoc();
  Object.keys(s17.agents).forEach(function (id) { s17.agents[id].enabled = false; });
  var ui17 = createUi(s17);
  return booted(ui17).then(function (ext) {
    var cards = ext.el("#cards").innerHTML;
    ok("全部关闭时卡片区给出空状态", cards.indexOf("cards-empty") >= 0, cards.slice(0, 320));
    ok("空状态文案指向「授权与样本」", cards.indexOf("去「授权与样本」里打开") >= 0, cards.slice(0, 320));
    ok("空状态里没有任何平台卡片", cards.indexOf("data-agent=") < 0, cards.slice(0, 320));
    ok("空状态不留「添加平台」补位入口", cards.indexOf('data-act="addplatform"') < 0, cards.slice(0, 320));

    var link = { getAttribute: function () { return "openauth"; } };
    ext.el("#cards").onclick({
      target: { closest: function (s) { return s === '[data-act="openauth"]' ? link : null; } }
    });
    var auth = ext.el("#authBody").innerHTML;
    ok("点空状态能打开授权弹窗并列出全部平台", auth.indexOf('data-id="qoder"') >= 0, auth.slice(0, 320));
  });
}).then(function () {
  /* 卡片排序必须走 CSS order，不能 insertBefore 搬节点：
   * DOM 桩没有 children/insertBefore，走的是整块重写路径，跑不到这段代码，
   * 所以这里直接对源码做断言，把「别搬节点」这条约束钉住。
   * 搬节点会让正在跑的 .rcol transform 过渡被浏览器直接取消 —— 余额整块跳、不再逐位滚。 */
  var js = fs.readFileSync(path.join(ROOT, "ui/calendar.js"), "utf8");
  var start = js.indexOf("function renderCards()");
  var body = js.slice(start, js.indexOf("\n  function timeText", start));
  ok("卡片排序用 CSS order，不搬 DOM 节点（否则会取消正在跑的滚动过渡）",
    !/host\.insertBefore\s*\(/.test(body) && /setProperty\("order"/.test(body),
    body.slice(0, 200));
  ok("多余卡片按 data-agent 精确摘除，不靠 lastChild 砍",
    /keep\[c\.getAttribute\("data-agent"\)\]/.test(body), body.slice(-260));
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
}, function (e) {
  console.log("FAIL UI 测试异常：" + (e && e.stack || e));
  console.log("\n" + pass + " passed, " + (fail + 1) + " failed");
  process.exit(1);
});
