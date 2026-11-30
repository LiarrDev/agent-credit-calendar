/*
 * calendar.js — 扩展页面 UI。
 *
 * 渲染逻辑直接移植自已验证的 prototype/index.html（日历纯事件点、单位不跨 agent
 * 合并、按最近到期排序、行内两段式删除、已过期沉没成本），这里只把它接到
 * chrome.storage.local 上，并加上授权、捕获样本与冲突裁决。
 */
(function () {
  "use strict";

  var N = CreditNormalize, Store = CreditStore, AG = CreditAgents;
  var IS_EXT = Store.hasChrome && typeof chrome !== "undefined" && !!chrome.runtime;
  /* 版本号直接读 manifest：发版只改 manifest.json 一处，界面不会和扩展版本走散。 */
  var VER = IS_EXT && chrome.runtime.getManifest ? chrome.runtime.getManifest().version : "";
  var TODAY = N.startOfDay(new Date());

  var doc = null;
  var view, sel, edit, wasted, delConfirm, authOpen = false, authView = null;
  // 键盘选日期后整个 #grid 会重画，焦点随旧节点一起消失；记住要还焦点的格子。
  var focusDay = null;
  var authDlg = $("#mAuth");
  var confirmTimer = null;
  // 样本详情的展开状态（key -> true）与当前渲染出来的样本列表（供导出按钮回查）。
  // 响应体最大 200KB 一条、最多 60 条，全量塞进 DOM 会直接把扩展页卡死，
  // 所以默认只渲染前面一小段，要看完整内容得用户自己点开那一条。
  var capOpen = {}, capList = [];

  function $(s) { return document.querySelector(s); }
  function $$(s) { return [].slice.call(document.querySelectorAll(s)); }
  function esc(t) {
    return String(t == null ? "" : t).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  /* toast 队列：连续几条提示（同步结果就是「完成 + 数据来源」两三条）如果直接覆盖，
   * 用户只看得见最后一条，前面的关键信息等于没说。改成排队播，时长按字数给。 */
  var toastQ = [];
  function toast(t) {
    toastQ.push(String(t));
    if (toastQ.length === 1) drainToast();
  }
  function drainToast() {
    var el = $("#toast");
    if (!toastQ.length) { el.classList.remove("on"); return; }
    var t = toastQ.shift();
    el.textContent = t;
    el.classList.add("on");
    clearTimeout(el._x);
    el._x = setTimeout(drainToast, Math.min(9000, Math.max(2600, t.length * 90)));
  }
  function ago(iso) {
    if (!iso) return "从未";
    var s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 0) s = 0;
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + " 分钟前";
    if (s < 86400) return Math.round(s / 3600) + " 小时前";
    return Math.round(s / 86400) + " 天前";
  }
  function fmt(unit, n) {
    // 「未知」与「明确为 0」必须分开；任何汇总或旧文档里的坏值都不能被画成 0。
    if (typeof n !== "number" || !isFinite(n)) return "—";
    if (unit === "tokens") {
      if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
      if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
      if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
      return String(n);
    }
    return (n || 0).toLocaleString();
  }
  function unitLabel(u) { return u === "tokens" ? "tokens" : u === "requests" ? "次" : "积分"; }
  function chipAmt(b) { return fmt(b.unit, b.remaining) + (b.unit === "requests" ? " 次" : ""); }
  function shortLbl(l) { return l && l.length > 12 ? l.slice(0, 12) + "…" : (l || "未命名批次"); }

  /** 样本时刻 -> "10/21 14:03"，用在同步结果里说明"这笔数字是什么时候的" */
  function hm(iso) {
    if (!iso) return "更早";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "更早";
    return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  /* ---------- 启动与持久化 ---------- */

  function boot() {
    Store.load().then(function (d) {
      doc = d;
      var u = doc.ui || {};
      // 每次打开都落在今天：sel/view 不从存储恢复，免得一打开还停在上次点的日期。
      // edit / wasted 仍按存储恢复，正在编辑的批次和已用尽标记不因隔天打开而丢失。
      view = [TODAY.getFullYear(), TODAY.getMonth()];
      sel = N.ymd(TODAY); edit = u.edit || null; wasted = u.wasted || null;
      render();
    });
  }

  /* UI 侧落盘统一走 commit：在 Store.update 的读-改-写里基于**存储里的最新文档**
   * 重放改动，不再拿页面内存里的旧快照整份覆盖。此前 persist() 直接 Store.save(doc)，
   * 后台刚写进来的捕获样本 / authPending 会被几十秒前的快照抹掉。
   * 改动先同步应用到内存 doc（渲染立刻可见），再在 update 队列里对最新文档重放一遍；
   * 跨上下文仍非严格原子，但竞态窗口从"任意长"缩到毫秒级。 */
  function commit(mutate) {
    if (mutate) mutate(doc);
    return Store.update(function (f) {
      if (mutate) mutate(f);
      f.ui = { view: view, sel: sel, edit: edit, wasted: wasted };
      doc = f;
    });
  }
  function persist() { return commit(null); }

  if (IS_EXT && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (_ch, area) {
      if (area !== "local") return;
      // 捕获样本从别的标签页写进来时刷新视图；正在编辑就不打断用户
      Store.load().then(function (d) {
        doc = d;
        // 授权面板开着时也必须跟着刷新：用户从后台页登录回来，
        // 这里要能立刻显示「等待中 → 已自动写入」的状态变化。
        // 只在主列表且没有输入框聚焦时重画，避免冲掉正在填的地址/样本。
        var typing = document.activeElement && document.activeElement.tagName === "INPUT"
          && document.activeElement.closest && document.activeElement.closest("#authBody");
        if (authOpen && !authView && !typing) renderAuth();
        if (!edit && !authOpen) render();
        else renderCards(), renderFresh(), renderNotice();
      });
    });
  }

  /* ---------- 派生 ---------- */

  function ORDER() { return AG.AGENTS.map(function (a) { return a.id; }); }
  /* 主界面只渲染开关打开的平台。
   *
   * 刻意和 ORDER() 分开，而不是让 ORDER() 自己过滤：授权弹窗必须保持全量 ——
   * 关掉的平台从卡片、日历、图例里全部消失之后，改回来只能走顶部的「授权与样本」，
   * 那个弹窗一旦跟着过滤，这些平台就彻底没了入口。
   * 两处共用一个"已过滤"的列表，等于把恢复路径一起删掉。 */
  function isShown(id) {
    var a = doc && doc.agents && doc.agents[id];
    return !a || a.enabled !== false;
  }
  function READ_ORDER() { return ORDER().filter(isShown); }
  function colorOf(id) { var a = AG.byId(id); return a ? a.color : "#888"; }
  /* 平台 logo：标识，不承担颜色编码（平台色仍由左侧色条/圆点给）。
   * Qoder 原图是黑色字形，暗色模式下由 CSS 反相成浅色，见 calendar.css。 */
  var LOGOS = {
    qoder: "logos/qoder.svg",
    trae: "logos/trae.svg",
    workbuddy: "logos/workbuddy.svg",
    lobsterai: "logos/lobsterai.svg"
  };
  function logoOf(id) {
    if (!LOGOS[id]) return "";
    return '<img class="plogo plogo-' + id + '" src="' + LOGOS[id]
      + '" alt="" aria-hidden="true" width="16" height="16" decoding="async">';
  }
  function openConsole(id) {
    var a = AG.byId(id);
    if (a && a.consoleUrl) window.open(a.consoleUrl, "_blank", "noopener");
  }
  function isExpired(b) { return N.statusOf(b.expiresAt, new Date(), b.resetInstant) === "expired"; }
  /* 平台已经不再返回的批次（只有 authoritative 平台会标）：历史留着备查，
   * 但一分钱都不该计入余额、日历和「即将到期」——它已经不在后台了，
   * 余额是 0 也好、被平台回收也好，本机都无从知道，唯一确定的结论是"这钱不在了"。 */
  function isGone(b) { return b.closed === true; }
  function hasBalanceValue(b) {
    return !!b && typeof b.remaining === "number" && isFinite(b.remaining);
  }
  function isManual(b) { return b.source === "manual"; }
  function requestFailed(b) {
    return !isManual(b) && !!((doc.agents[b.agent] || {}).lastError);
  }
  /* 主视图只展示当前可确认的余额：
   * - 明确返回 0 是有效数据，必须显示；缺失、null、NaN 不是 0。
   * - 自动批次本次没返回（absentCount > 0）或最近请求失败时，不拿旧缓存补位。
   * - 手动录入是用户明确提供的数据，不受接口缺席/失败影响。
   * 数据本身始终保留；日明细和编辑面板负责说明它为什么没进主视图。 */
  function hasReturnedBalance(b) {
    if (isGone(b) || !hasBalanceValue(b)) return false;
    if (isManual(b)) return true;
    return !(Number(b.absentCount) > 0) && !requestFailed(b);
  }
  function balanceNote(b) {
    if (hasReturnedBalance(b)) return "";
    if (!hasBalanceValue(b)) return ' · <span style="color:var(--warn-ink-3)">余额未返回，日历不显示</span>';
    if (requestFailed(b)) return ' · <span style="color:var(--warn-ink-3)">请求失败，日历不显示旧余额</span>';
    if (!isManual(b) && Number(b.absentCount) > 0) {
      return ' · <span style="color:var(--warn-ink-3)">最近 ' + Number(b.absentCount) + " 次未返回，日历不显示</span>";
    }
    return "";
  }
  /* 右侧副列表的目标：'<agent>' = 已过期未用完；'<agent>|gone' = 已不在后台返回。
   * 复用同一个 wasted 状态（它已经在十几个 handler 里被置 null、也跟着 doc.ui 落盘），
   * 新开一个变量意味着每个重置点都要同步改，漏一个就会显示错的面板。 */
  function listTarget() {
    if (!wasted) return null;
    var s = String(wasted), i = s.indexOf("|");
    return i < 0
      ? { agent: s, kind: "expired" }
      : { agent: s.slice(0, i), kind: s.slice(i + 1) };
  }
  function byId(id) {
    for (var i = 0; i < doc.batches.length; i++) if (doc.batches[i].batchId === id) return doc.batches[i];
    return null;
  }
  function expiringOn(dayStr, includeHidden) {
    // 月历只拿已返回余额；日明细传 includeHidden，保留未返回项及原因，仍能进入编辑。
    // 同一天里按精确到期时刻先后排（未知时刻靠日末），与「即将到期」用同一把尺子。
    // 关掉的平台整条不参与：它的数据还在存储里，只是不该再占日历。
    return doc.batches.filter(function (b) {
      if (isGone(b) || b.expiresAt !== dayStr || !isShown(b.agent)) return false;
      return includeHidden || hasReturnedBalance(b);
    }).sort(compareExpiry);
  }
  function compareExpiry(a, c) {
    var days = N.daysLeft(a.expiresAt, TODAY) - N.daysLeft(c.expiresAt, TODAY);
    if (days) return days;
    // 同日未知时刻放在日末，不能把纯日期误当成零点到期。
    var end = N.parseYmd(a.expiresAt);
    end.setHours(24, 0, 0, 0);
    return (N.expiryInstant(a) || end).getTime() - (N.expiryInstant(c) || end).getTime();
  }
  function upcoming() {
    var lim = doc.settings.threshold;
    return doc.batches.filter(function (b) {
      if (!hasReturnedBalance(b) || isExpired(b) || !isShown(b.agent)) return false;
      var d = N.daysLeft(b.expiresAt, TODAY); return d != null && d >= 0 && d <= lim;
    }).sort(compareExpiry);
  }
  function agentSummary(agent) {
    var all = doc.batches.filter(function (b) { return b.agent === agent; });
    // 主视图只认「当前可确认」的余额：closed、缺席、请求失败的一律不进卡片与
    // 沉没成本合计；「已消失」的数据保留在存储里，卡片上不再显示（v1.1.2）。
    var live = all.filter(hasReturnedBalance);
    var act = live.filter(function (b) { return !isExpired(b); });
    var exp = live.filter(function (b) { return isExpired(b); });
    var hiddenAct = all.filter(function (b) {
      return !isGone(b) && !hasReturnedBalance(b) && !isExpired(b);
    });
    var total = 0; act.forEach(function (b) { total += b.remaining; });
    var lost = 0; exp.forEach(function (b) { lost += b.remaining; });
    var manualCount = 0, conflicts = 0;
    act.forEach(function (b) { if (b.manualEdited) manualCount++; if (b.conflict) conflicts++; });
    var soonest = null;
    act.forEach(function (b) {
      if (!soonest || compareExpiry(b, soonest) < 0) soonest = b;
    });
    var newest = all.toSorted(function (a, c) { return a.capturedAt < c.capturedAt ? 1 : -1; })[0];
    var cfg = doc.agents[agent] || {};
    return {
      agent: agent, name: cfg.name || agent, unit: cfg.unit || "credits",
      count: act.length, total: total, wasted: lost, wastedCount: exp.length,
      hiddenCount: hiddenAct.length, unknown: act.length === 0 && hiddenAct.length > 0,
      manualCount: manualCount, conflicts: conflicts, soonest: soonest,
      capturedAt: (newest && newest.capturedAt) || cfg.lastSyncAt || null,
      fetchMode: cfg.fetchMode || "unauthorized"
    };
  }

  /* ---------- 顶部提示 ---------- */

  function renderNotice() {
    var box = $("#notice"), msgs = [];
    if (!IS_EXT) {
      msgs.push("当前是 <b>file:// 预览模式</b>：授权与抓取不可用，日历与批次编辑照常工作。装进浏览器后这里会变成授权入口。");
    }
    // 冲突数与"没授权"提示都只算开着的平台：关掉的平台不该在顶部继续喊话，
    // 否则用户看到一个点不进去的警告，只会去找那笔根本不显示的批次。
    var conf = doc.batches.filter(function (b) { return b.conflict && isShown(b.agent); }).length;
    if (conf) msgs.push("有 <b>" + conf + " 笔</b>积分的抓取值和你手填的值不一致，等你裁决（点卡片上的黄色标记）。");
    var unauth = READ_ORDER().filter(function (a) {
      var ag = doc.agents[a];
      // 正在等登录的平台不算「没授权」，否则用户会同时看到「等待授权」和「还没授权」
      return ag.fetchMode === "unauthorized" && !authPendingLive(ag);
    });
    if (IS_EXT && unauth.length) {
      // Qoder 是接口直读、没有「授权」这一步，不算在没授权里；点明它，免得
      // 4 个平台只报 3 个看起来像漏数。
      msgs.push("还有 <b>" + unauth.length + " 个平台</b>没授权（"
        + unauth.map(function (id) { return esc(AG.byId(id).name); }).join("、")
        + "），它们的数据只能手填；Qoder 走接口直读，不需要授权。");
    }
    box.innerHTML = msgs.length
      ? '<div class="banner">' + msgs.join(" ") + "</div>" : "";
  }

  /* ---------- 总览卡片 ---------- */

  /* 098 · 余额逐位滚动。
   * 同步完成后余额是「跳变」的：数字一换，用户只能靠右上角时间戳确认数据真的更新过。
   * 这里把每个数字换成一列 0-9，值变了就整列上移到新位、按位错开 38ms。
   * 位置不变的数字不动，所以"改了一位"和"改了全部"看得出区别。
   * 注意这里不做历史走势线：页面只存当前余额，没有快照序列，画出来是假数据。 */
  var RM = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches : false;
  var lastBal = {};   // agentId -> 上次画出来的余额文本

  /* .balance 里"数字部分"的纯文本。滚动列建好之后这里已经没有直接文本节点了，
   * 所以只在新建/重绘时读，别指望随时能读回当前值。 */
  function balText(node) {
    var t = "";
    for (var n = node.firstChild; n; n = n.nextSibling) if (n.nodeType === 3) t += n.nodeValue;
    return t.replace(/\s+/g, "");
  }

  function applyBalance(bal, id, txt) {
    if (!bal || !txt) return;
    var prev = lastBal[id];
    lastBal[id] = txt;
    paintRoll(bal, txt, prev);
  }

  function enhanceBalances() {
    var cards = document.querySelectorAll ? document.querySelectorAll("#cards .card[data-agent]") : [];
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i], bal = card.querySelector && card.querySelector(".balance");
      if (!bal) continue;
      applyBalance(bal, card.getAttribute("data-agent"), balText(bal));
    }
  }

  /* 滚到位分两步：先无过渡地落到起点、强制一帧、再改成目标值。
   * 同一帧里改两次会被合成一次，动画根本不会发生。 */
  function rollTo(bal, moved) {
    if (!moved.length) return;
    moved.forEach(function (m) {
      m.col.style.transition = "none";
      m.col.style.setProperty("--d", m.from);
    });
    void bal.offsetWidth;
    moved.forEach(function (m) {
      m.col.style.transition = "";
      m.col.style.setProperty("--d", m.to);
    });
  }

  /* 把 .balance 里的纯文本换成滚动列。只清数字文本节点，后面的单位标签原样留着；
   * 同时补一个 .sr 给读屏用 —— 不然读屏会把每列 0-9 全念一遍。
   *
   * 结构没变（位数、小数点、千分位都一样）时必须复用现有的列，只改 --d：
   * 重建节点会把正在跑的动画一起扔掉。而刷新一次余额，页面恰好会连着重绘两次
   * （storage.onChanged 一次、刷新回调一次），第二遍就足以把动画抹平 ——
   * 用户看到的就是"数字瞬间跳变、完全没滚"。 */
  function paintRoll(bal, txt, prev) {
    if (!document.createElement || !bal.querySelector) return;
    var mask = txt.replace(/\d/g, "#");
    var wrap = bal.querySelector(".roll");
    var label = bal.querySelector(".u");

    if (wrap && wrap.getAttribute("data-mask") === mask) {
      var slots = wrap.querySelectorAll(".rcol"), n = 0, moved = [];
      for (var i = 0; i < txt.length; i++) {
        var d = txt.charCodeAt(i) - 48;
        if (d < 0 || d > 9) continue;
        var col = slots[n++];
        if (!col || !col.style || !col.style.getPropertyValue) break;
        var to = String(d), from = col.style.getPropertyValue("--d");
        if (from !== to) moved.push({ col: col, from: from || to, to: to });
      }
      rollTo(bal, moved);
      var sr0 = bal.querySelector(".sr");
      if (sr0) sr0.textContent = txt;
      return;
    }

    /* 结构变了就整体重建：位数或标点一变还逐位滚，后面的数字会全带歪。 */
    if (wrap && wrap.parentNode === bal) bal.removeChild(wrap);
    var srOld = bal.querySelector(".sr");
    if (srOld && srOld.parentNode === bal) bal.removeChild(srOld);
    for (var t = bal.firstChild; t;) {
      var nx = t.nextSibling;
      if (t.nodeType === 3) bal.removeChild(t);
      t = nx;
    }

    var animate = !!prev && !RM && prev.replace(/\d/g, "#") === mask;
    var out = document.createElement("span");
    // 结构变了不能逐位滚，但也别"啪"地跳：给一个短切换，让"变过"这件事看得见
    out.className = prev && prev !== txt && !RM ? "roll swap" : "roll";
    out.setAttribute("aria-hidden", "true");
    out.setAttribute("data-mask", mask);
    var cols = [];
    for (var k = 0; k < txt.length; k++) {
      var ch = txt.charAt(k), dg = ch.charCodeAt(0) - 48;
      if (dg >= 0 && dg <= 9) {
        var slot = document.createElement("span");
        slot.className = "rslot";
        var col2 = document.createElement("span");
        col2.className = "rcol";
        col2.style.setProperty("--i", String(k));
        for (var q = 0; q < 10; q++) {
          var cell = document.createElement("i");
          cell.textContent = String(q);
          col2.appendChild(cell);
        }
        slot.appendChild(col2);
        out.appendChild(slot);
        cols.push({ col: col2, to: ch, from: animate ? prev.charAt(k) : ch });
      } else {
        var fix = document.createElement("span");
        fix.className = "rfix";
        fix.textContent = ch;
        out.appendChild(fix);
      }
    }

    var sr = document.createElement("span");
    sr.className = "sr";
    sr.textContent = txt;
    if (label) {
      // 读屏顺序跟着视觉走：先数字、再单位标签
      bal.insertBefore(out, label);
      bal.insertBefore(sr, label);
    } else {
      bal.appendChild(out);
      bal.appendChild(sr);
    }

    if (animate) rollTo(bal, cols.filter(function (c) { return c.from !== c.to; }));
    else cols.forEach(function (c) { c.col.style.transition = "none"; c.col.style.setProperty("--d", c.to); });
  }

  /* 卡片的内部 HTML（不含外层 .card，外层由 renderCards 负责建/复用） */
  function cardInner(s) {
    var m = AG.MODE_LABEL[s.fetchMode] || ["未知", "u"];
    // 授权页已经打开、还没等到目标接口时优先显示「授权中」：
    // 页面顺带发的其他接口也会让 fetchMode 变成 capture，但那还不是授权完成。
    if (authPendingLive(doc.agents[s.agent] || {})) {
      m = ["授权中", "h"];
    }
    var cd;
    if (!s.soonest) cd = '<span class="cd none">' + (s.unknown ? "暂无余额数据" : "无有效积分") + "</span>";
    else {
      var d = N.daysLeft(s.soonest.expiresAt, TODAY);
      var k = d <= 2 ? "hot" : d <= 7 ? "warm" : "cool";
      cd = '<span class="cd ' + k + '">' + (d === 0 ? "今天到期" : "还有 " + d + " 天") + "</span>";
    }
    return '<div class="card-head"><button type="button" class="agent-name" data-act="console" data-agent="' + s.agent + '" title="打开 ' + esc(s.name) + ' 后台">'
      + logoOf(s.agent) + esc(s.name) + '<span class="ext" aria-hidden="true">↗</span></button>'
      + '<span class="card-acts">'
      + (IS_EXT
        ? '<button type="button" class="card-refresh" data-act="refresh" data-id="' + s.agent
          + '" title="刷新 ' + esc(s.name) + ' 余额" aria-label="刷新 ' + esc(s.name) + ' 余额">↻</button>'
        : "")
      + '<span class="chip ' + m[1] + '">' + m[0] + "</span></span></div>"
      + (s.count
        ? '<div class="balance">' + fmt(s.unit, s.total) + '<span class="u">' + unitLabel(s.unit) + " 可用</span></div>"
        : s.unknown
          ? '<div class="balance" style="color:var(--ink-3)">—<span class="u">暂无余额数据</span></div>'
          : '<div class="balance" style="color:var(--ink-3)">0<span class="u">' + unitLabel(s.unit) + "</span></div>")
      + (s.soonest
        ? '<div class="next">最近一笔 <b>' + esc(shortLbl(s.soonest.label)) + "</b> · "
          + s.soonest.expiresAt.slice(5).replace("-", "/") + " 到期</div>" + cd
        : '<div class="empty-b">' + (s.unknown ? "未返回数据不展示，旧余额不作 0" : "当前无未过期批次") + "</div>")
      + '<div class="tstamp">' + (s.count
          ? s.count + " 个批次 · " + timeText(s)
            + (s.hiddenCount ? " · " + s.hiddenCount + " 笔未返回不显示" : "")
          : s.unknown
            ? s.hiddenCount + " 笔未返回 · " + timeText(s)
            : '0 个批次 · <span class="mn">还没有数据</span>')
      + (s.conflicts ? ' <button type="button" class="badge" data-act="conflicts" data-agent="' + s.agent + '">'
          + s.conflicts + " 笔待裁决</button>" : "") + "</div>"
      + (s.wastedCount
        ? '<button type="button" class="wasted" data-act="wasted" data-agent="' + s.agent + '">'
          + "已过期未用完 <b>" + fmt(s.unit, s.wasted) + unitTail(s.unit) + "</b>（" + s.wastedCount + " 笔）"
          + '<span class="ar">查看 ›</span></button>'
        : "")
      // 「已不在后台返回」不再上卡片（v1.1.2）：那批钱已不计入余额，卡片行只是噪音；
      // 数据照旧留在存储里，旧会话持久化的 gone 面板状态也仍能打开（renderGone）。
      + "";
  }

  /* 单位标签和零余额的灰色内联样式，可能单独变，跟着一起同步 */
  function syncBalance(k, n) {
    var ns = n.getAttribute("style"), ks = k.getAttribute("style");
    if ((ns || "") !== (ks || "")) {
      if (ns === null) k.removeAttribute("style");
      else k.setAttribute("style", ns);
    }
    var nu = n.querySelector(".u"), ku = k.querySelector(".u");
    if (nu && ku && nu.textContent !== ku.textContent) ku.textContent = nu.textContent;
  }

  /* 按 agent 对位更新卡片，而不是每次把 #cards 整块 innerHTML 换掉：
   * 换掉的话 .balance 里的滚动列会连节点一起消失，动画自然看不到。 */
  function patchCard(el, want, id) {
    var tmp = document.createElement("div");
    tmp.innerHTML = want;
    var next = [], cur = [], i;
    for (i = 0; i < tmp.childNodes.length; i++) next.push(tmp.childNodes[i]);
    for (i = 0; i < el.childNodes.length; i++) cur.push(el.childNodes[i]);

    var val = null;
    for (i = 0; i < next.length; i++) {
      var n = next[i], k = cur[i];
      var nb = n.nodeType === 1 && n.classList && n.classList.contains("balance");
      var kb = k && k.nodeType === 1 && k.classList && k.classList.contains("balance");
      if (nb) val = balText(n);
      if (nb && kb) { syncBalance(k, n); continue; }
      if (k && k.outerHTML === n.outerHTML) continue;
      if (k) el.replaceChild(n, k); else el.appendChild(n);
    }
    while (el.childNodes.length > next.length) el.removeChild(el.lastChild);
    applyBalance(el.querySelector(".balance"), id, val);
  }

  /* 一个平台都没启用时的空状态。
   *
   * 卡片区平时不保留任何「添加平台」入口：那本身也是一块和数据无关的占位，
   * 与"关掉就不该看见"是同一条规则。只有全部关掉（含新装、清空之后）这一整块真的
   * 空了，才给一句话，指到授权弹窗 —— 那是唯一能改开关的地方，也是此刻唯一有意义的
   * 动作。
   *
   * 文案不能说"所有平台都已关闭"：新装用户一个都没关过，那是在替他说一件没发生的事。
   * "没有启用任何平台"对新装、对清空都成立。 */
  function cardsEmptyInner() {
    return '<span class="ce-tx">没有启用任何平台</span>'
      + '<button type="button" class="ce-link" data-act="openauth">去「授权与样本」里打开</button>';
  }

  function renderCardsEmpty(host, canPatch) {
    var want = cardsEmptyInner();
    if (!canPatch) {
      host.innerHTML = '<div class="cards-empty" data-slot="empty">' + want + "</div>";
      return;
    }
    var node = null, i;
    for (i = host.children.length - 1; i >= 0; i--) {
      var c = host.children[i];
      if (c.getAttribute("data-slot") === "empty") node = c;
      else if (c.getAttribute("data-agent")) host.removeChild(c);
    }
    if (!node) {
      node = document.createElement("div");
      node.className = "cards-empty";
      node.setAttribute("data-slot", "empty");
      host.appendChild(node);
    }
    if (node.innerHTML !== want) node.innerHTML = want;
  }

  function renderCards() {
    var list = READ_ORDER().map(agentSummary);
    list.sort(function (x, y) {
      var dx = x.soonest ? N.daysLeft(x.soonest.expiresAt, TODAY) : 1e9;
      var dy = y.soonest ? N.daysLeft(y.soonest.expiresAt, TODAY) : 1e9;
      return dx - dy;
    });

    var host = $("#cards");
    /* 测试里的 DOM 桩没有 children/insertBefore，退回整块重写 */
    var canPatch = !!(host.children && host.insertBefore && document.createElement
      && document.createElement("div").childNodes);

    if (!list.length) { renderCardsEmpty(host, canPatch); return; }

    if (!canPatch) {
      host.innerHTML = list.map(cardInner).join("");
      enhanceBalances();
      return;
    }

    var have = {}, i;
    for (i = 0; i < host.children.length; i++) {
      var key = host.children[i].getAttribute("data-agent");
      if (key) have[key] = host.children[i];
    }
    for (var j = 0; j < list.length; j++) {
      var s = list[j], el = have[s.agent];
      if (!el) {
        el = document.createElement("div");
        el.className = "card";
        el.setAttribute("data-agent", s.agent);
        have[s.agent] = el;
        host.appendChild(el);
      }
      /* 排序只改 CSS order，绝不 insertBefore 搬节点。
       * 把一个正在做 CSS 过渡的元素从 DOM 里摘下来再插回去，浏览器会直接取消它身上的
       * 过渡 —— 余额逐位滚动当场僵在终值上，表现就是"数字整块跳、没滚"。
       * 刷新一次余额常有两次渲染（storage.onChanged 一次、刷新回调一次），中间只要批次
       * 变了导致"最近到期日"变化，卡片顺序就会变、节点就会被搬，动画正好死在这一下。
       * #cards 是 display:grid，order 对它同样生效，视觉顺序照旧。 */
      if (el.style && el.style.setProperty) el.style.setProperty("order", String(j));
      el.style.setProperty("--c", colorOf(s.agent));
      patchCard(el, cardInner(s), s.agent);
    }

    /* 多余节点按标记精确摘掉：DOM 顺序已经不等于视觉顺序，不能再按 lastChild 砍。
     * data-slot="empty" 是「全部关掉」时留下的说明块，有卡片回来时一并摘掉。 */
    var keep = {};
    for (i = 0; i < list.length; i++) keep[list[i].agent] = true;
    for (i = host.children.length - 1; i >= 0; i--) {
      var c = host.children[i];
      if (c.getAttribute("data-slot") === "empty") { host.removeChild(c); continue; }
      if (!keep[c.getAttribute("data-agent")]) host.removeChild(c);
    }
  }

  function timeText(s) {
    if (s.fetchMode === "manual-only" || s.fetchMode === "unauthorized") {
      return '<span class="mn">手填于 ' + ago(s.capturedAt) + "</span>";
    }
    var t = "取数于 " + ago(s.capturedAt);
    if (s.manualCount) t += ' · <span class="mn">' + s.manualCount + " 笔含手动改动</span>";
    return t;
  }
  function unitTail(unit) { return unit === "requests" ? " 次" : " " + unitLabel(unit); }

  /* ---------- 月历 ---------- */

  function renderCal() {
    var y = view[0], mo = view[1];
    var inMonth = doc.batches.filter(function (b) {
      if (!hasReturnedBalance(b) || !isShown(b.agent)) return false;
      var d = N.parseYmd(b.expiresAt); return d && d.getFullYear() === y && d.getMonth() === mo;
    }).length;
    $("#moTitle").innerHTML = y + " 年 " + (mo + 1) + " 月<span>" + inMonth + " 笔到期</span>";

    var first = new Date(y, mo, 1);
    var lead = first.getDay();                       // 周日开头
    var start = N.addDays(first, -lead);
    var cells = [];
    for (var i = 0; i < 42; i++) cells.push(N.addDays(start, i));
    // 裁掉整行都不在本月的尾行，避免末行挂孤儿格子
    while (cells.length >= 7) {
      var tail = cells.slice(-7), allOut = true;
      for (var k = 0; k < 7; k++) if (tail[k].getMonth() === mo) { allOut = false; break; }
      if (!allOut) break;
      cells = cells.slice(0, -7);
    }

    var selTs = sel ? N.parseYmd(sel).getTime() : null;
    var todayTs = TODAY.getTime();

    $("#grid").innerHTML = cells.map(function (d) {
      var ds = N.ymd(d), out = d.getMonth() !== mo, past = d.getTime() < todayTs;
      var cls = "cell" + (out ? " out" : "") + (past ? " past" : "")
        + ((d.getDay() === 0 || d.getDay() === 6) ? " we" : "")
        + (d.getTime() === selTs ? " sel" : "");
      var items = out ? [] : expiringOn(ds), byAgent = Object.create(null), groups = [];
      items.forEach(function (b) {
        var g = byAgent[b.agent];
        if (!g) {
          g = byAgent[b.agent] = { agent: b.agent, unit: b.unit, remaining: 0, count: 0, expired: true };
          groups.push(g);
        }
        g.remaining += b.remaining;
        g.count++;
        g.expired = g.expired && isExpired(b);
      });
      groups.sort(function (a, c) { return c.remaining - a.remaining; });
      var shown = groups.slice(0, 4);
      var html = '<div class="' + cls + '" data-day="' + ds + '"'
        + (out ? "" : ' role="button" tabindex="0"') + '><div class="dnum">'
        + (d.getTime() === todayTs ? '<span class="td">今天</span>' : "")
        + '<span style="' + (d.getDate() === 1 ? "font-weight:650;color:var(--ink)" : "") + '">'
        + d.getDate() + "</span></div>";
      if (shown.length) {
        html += '<div class="entries">' + shown.map(function (g) {
          var name = esc((doc.agents[g.agent] || {}).name || g.agent);
          return '<div class="e' + (g.expired ? " dim" : "") + '" style="--c:' + colorOf(g.agent)
            + '" data-agent="' + esc(g.agent) + '" title="' + name + " · " + g.count + ' 笔，点击查看当日明细"><b>'
            + name + "</b> " + chipAmt(g) + "</div>";
        }).join("")
          + (groups.length > 4 ? '<div class="more">+' + (groups.length - 4) + " 个平台，点开看</div>" : "")
          + "</div>";
      }
      return html + "</div>";
    }).join("");

    if (focusDay) {
      var want = focusDay, grid = $("#grid");
      focusDay = null;
      var target = grid.querySelector ? grid.querySelector('[data-day="' + want + '"]') : null;
      if (target && target.focus) target.focus();
    }
  }

  function renderLegend() {
    var ids = READ_ORDER();
    $("#legend").innerHTML = (ids.length
      ? ids.map(function (a) {
          return '<span class="lg" style="--c:' + colorOf(a) + '"><span class="dot"></span>'
            + logoOf(a) + esc((doc.agents[a] || {}).name || a) + "（" + unitLabel((doc.agents[a] || {}).unit || "credits") + "）</span>";
        }).join("")
      // 全关掉时图例不该只剩一句灰色提示，得说清楚怎么把它们放回来
      : '<span class="lg" style="color:var(--ink-3)">没有显示中的平台</span>')
      + '<span class="lg" style="margin-left:auto;color:var(--ink-3)">仅标当日到期 · 同平台合并展示 · 未返回的余额不显示（明细内注明原因）</span>';
  }

  /* ---------- 即将到期 ---------- */

  /* 047 · 阈值分段控件的状态。滑块位置由 CSS 拿 --i 算，这里只负责"谁被选中、
   * 往哪个方向滑"。DOM 桩里 #thr 既没有 querySelectorAll、style 也只是个空对象，
   * 所以开头 guard 掉——测试环境整段跳过，碰不到真实 DOM。 */
  var thrIdx = -1;

  function setThr(v) {
    var box = $("#thr");
    if (!box || !box.querySelectorAll || !box.style || !box.style.setProperty) return;
    var opts = [].slice.call(box.querySelectorAll(".so"));
    if (!opts.length) return;
    var idx = -1, i;
    for (i = 0; i < opts.length; i++) {
      if (parseInt(opts[i].getAttribute("data-v"), 10) === v) { idx = i; break; }
    }
    if (idx < 0) idx = 0;
    // 值没变就一步不动：renderUpcoming 每次重绘都会调进来，不判重会把
    // 正在跑的过渡反复重启（098 的余额滚动踩过同一个坑）。
    if (idx === thrIdx) return;
    var dir = thrIdx < 0 ? 0 : (idx > thrIdx ? 1 : -1);
    thrIdx = idx;
    for (i = 0; i < opts.length; i++) {
      opts[i].setAttribute("aria-checked", i === idx ? "true" : "false");
      opts[i].tabIndex = i === idx ? 0 : -1;
    }
    // 先挂方向 class 再改 --i：首帧没有 class 也就没有 transition，直接就位、不滑。
    if (dir) {
      box.classList.remove("go-r", "go-l");
      box.classList.add(dir > 0 ? "go-r" : "go-l");
    }
    box.style.setProperty("--i", String(idx));
  }

  function renderUpcoming() {
    var u = upcoming(), box = $("#upcoming");
    setThr(doc.settings.threshold);
    if (!u.length) {
      box.innerHTML = '<div class="none-yet">未来 ' + doc.settings.threshold + ' 天内无积分到期</div>';
      return;
    }
    box.innerHTML = u.map(function (b) {
      var d = N.daysLeft(b.expiresAt, TODAY);
      var k = d <= 2 ? "var(--danger-ink)" : d <= 7 ? "var(--warn-ink-3)" : "var(--ink-2)";
      return '<div class="row" role="button" tabindex="0" data-bid="' + b.batchId + '" style="--c:' + colorOf(b.agent) + '">'
        + '<span class="bar"></span><div class="info"><div class="l1">'
        + esc((doc.agents[b.agent] || {}).name || b.agent)
        + ' <span style="font-weight:450;color:var(--ink-2)">· ' + esc(shortLbl(b.label)) + "</span></div>"
        + '<div class="l2">' + esc(N.formatExpiry(b)) + " 到期 · "
        + '<span style="color:' + k + ';font-weight:600">'
        + (d === 0 ? "今天到期" : "还剩 " + d + " 天") + "</span></div></div>"
        + '<div class="amt">' + fmt(b.unit, b.remaining) + "<small>" + unitLabel(b.unit) + "</small></div></div>";
    }).join("");
  }

  /* ---------- 右栏详情 ---------- */

  function renderDetail() {
    var box = $("#detail");
    if (edit) return renderEdit(box, byId(edit));
    var t = listTarget();
    // 面板指向的平台刚被关掉：它已经不在界面上了，这个列表页跟着收起，
    // 否则会出现"点不回去的已用尽明细"。
    if (t && !isShown(t.agent)) { wasted = null; t = null; }
    if (t) return t.kind === "gone" ? renderGone(box, t.agent) : renderWasted(box, t.agent);

    if (sel) {
      // 日明细传 true：未返回的批次也列出（带原因、可进编辑），只是不进月历与汇总。
      var items = expiringOn(sel, true), d = N.daysLeft(sel, TODAY);
      box.innerHTML = '<div class="sec-h"><h3>' + sel.replace(/-/g, "/") + " 到期明细</h3>"
        + '<span class="cnt">' + (d < 0 ? "已过去" : d === 0 ? "今天" : "还有 " + d + " 天") + "</span></div>"
        + (items.length
          ? '<div class="sec-b">' + items.map(function (b) {
              return '<div class="row" role="button" tabindex="0" data-bid="' + b.batchId + '" style="--c:' + colorOf(b.agent) + '">'
                + '<span class="bar"></span><div class="info"><div class="l1">'
                + esc((doc.agents[b.agent] || {}).name || b.agent) + "</div>"
                + '<div class="l2">' + esc(b.label) + "</div>"
                + '<div class="l2">' + esc(N.formatExpiry(b)) + " 到期"
                + (isExpired(b) ? ' · <span style="color:var(--danger-ink)">已过期</span>' : "")
                + balanceNote(b) + "</div></div>"
                + '<div class="amt">' + fmt(b.unit, b.remaining) + "<small>" + unitLabel(b.unit) + "</small></div></div>";
            }).join("") + "</div>"
          : '<div class="none-yet">这一天没有积分到期</div>');
      return;
    }

    box.innerHTML = '<div class="sec-h"><h3>批次明细</h3></div>'
      + '<div class="hint">点日历里的色条查看当天逐笔明细，再选一笔查看和修正；也可以直接点「即将到期」里的任意一行。'
      + "<br><br>抓取一定会出错，所以<b style=\"color:var(--ink-2)\">必须能手动改</b>：改过期日、改剩余量、删除。"
      + "改过的批次会标「手动改动」，之后同步不再覆盖它的过期日，而是把抓取值留给你裁决。</div>";
  }

  function renderWasted(box, agent) {
    // 已消失的批次单独列在「已不在后台返回」里：两边都画会出现同一笔在两处，
    // 而卡片上那个合计只算过期、不算消失（agentSummary 的口径），数字对不上就成了新 bug。
    // 与卡片同口径：未返回余额的过期批次也不进这个合计，只在日明细里备查。
    var exp = doc.batches.filter(function (b) {
      return b.agent === agent && hasReturnedBalance(b) && isExpired(b);
    }).sort(function (a, c) { return a.expiresAt < c.expiresAt ? -1 : 1; });
    if (!exp.length) { wasted = null; return renderDetail(); }
    var sum = 0; exp.forEach(function (b) { sum += b.remaining; });
    var unit = (doc.agents[agent] || {}).unit || "credits";
    box.innerHTML = '<div class="sec-h"><h3>已过期未用完</h3>'
      + '<button type="button" class="cnt" data-act="close">关闭 ✕</button></div>'
      + '<div class="sec-b" style="--c:' + colorOf(agent) + '">'
      + '<div style="padding:8px 8px 4px;font-size:12.5px;color:var(--ink-2)">'
      + esc((doc.agents[agent] || {}).name || agent) + " · 共 <b style=\"color:var(--warn)\">"
      + fmt(unit, sum) + unitTail(unit) + "</b> 在到期时没用掉</div>"
      + exp.map(function (b) {
          return '<div class="row" role="button" tabindex="0" data-bid="' + b.batchId + '"><span class="bar"></span><div class="info">'
            + '<div class="l1">' + esc(shortLbl(b.label)) + "</div>"
            + '<div class="l2">' + esc(N.formatExpiry(b)) + " 到期 · " + expiryStatus(b) + "</div></div>"
            + '<div class="amt" style="color:var(--warn)">' + fmt(b.unit, b.remaining)
            + "<small>" + unitLabel(b.unit) + " 未用</small></div></div>";
        }).join("")
      + "</div>"
      + '<div class="hint">这块是"沉没成本"，只用于回看：一是判断哪些平台你其实用不完、不该再加购；'
      + "二是校准提醒阈值该往前挪几天。</div>";
  }

  /**
   * 「已不在后台返回」——第三种状态，必须和"过期作废"分开讲。
   *
   * 触发场景（2026-10-23 真机）：LobsterAI 把花完的每日奖励从 creditItems 里
   * 整条摘掉，而不是把剩余量写成 0。本机如果只按 abstentCount 记个"最近 N 次没
   * 返回"，这 5 笔就会永远以最后一次见到的非 0 余额留在余额里（差 131.35），
   * 而且每次同步都只报「数字无变化」。现在它们被标 closed、单独列在这里。
   *
   * 保留历史而不删除的理由：用户可能想知道"那笔 100 是花掉的还是被平台收回的"，
   * 删掉就彻底查无此事了。点开还能手动改（改成 0 或改过期日）。
   *
   * v1.1.2 起卡片不再放「已不在后台返回」入口，新会话到不了这里；保留这个
   * 渲染函数只为旧会话持久化的 '<agent>|gone' 面板状态仍能原样恢复、正常关闭。
   */
  function renderGone(box, agent) {
    var gone = doc.batches.filter(function (b) { return b.agent === agent && isGone(b); })
      .sort(function (a, c) { return a.expiresAt < c.expiresAt ? -1 : 1; });
    if (!gone.length) { wasted = null; return renderDetail(); }
    var sum = 0; gone.forEach(function (b) { sum += b.remaining; });
    var unit = (doc.agents[agent] || {}).unit || "credits";
    box.innerHTML = '<div class="sec-h"><h3>已不在后台返回</h3>'
      + '<button type="button" class="cnt" data-act="close">关闭 ✕</button></div>'
      + '<div class="sec-b" style="--c:' + colorOf(agent) + '">'
      + '<div style="padding:8px 8px 4px;font-size:12.5px;color:var(--ink-2)">'
      + esc((doc.agents[agent] || {}).name || agent) + " · 共 <b>" + fmt(unit, sum) + unitTail(unit)
      + "</b> 已经不在这家平台的额度列表里，<b>不计入余额</b></div>"
      + gone.map(function (b) {
          return '<div class="row" role="button" tabindex="0" data-bid="' + b.batchId + '"><span class="bar"></span><div class="info">'
            + '<div class="l1">' + esc(shortLbl(b.label)) + "</div>"
            + '<div class="l2">' + b.expiresAt + " 到期 · "
            + (b.closedAt ? ago(b.closedAt) + "起没再返回" : "最近 " + (b.absentCount || 0) + " 次没返回") + "</div></div>"
            + '<div class="amt" style="color:var(--ink-3)">' + fmt(b.unit, b.remaining)
            + "<small>" + unitLabel(b.unit) + " 不计</small></div></div>";
        }).join("")
      + "</div>"
      + '<div class="hint">这些批次最后一次被看到之后就再没出现在后台的额度列表里——'
      + "平台对花完的批次是整条摘掉、不会给 0，所以本机只能判定为「不在了」。"
      + "留在明细里备查：点开可以手动改成 0 或改过期日，也可以直接删除。"
      + "如果哪一笔其实还在（平台临时漏返回），下次同步它自己会重新计入。</div>";
  }

  function expiryStatus(b) {
    var d = N.daysLeft(b.expiresAt, TODAY);
    if (d == null) return "到期日期未知";
    if (isExpired(b)) return '<span style="color:var(--danger-ink)">已过期' + (d < 0 ? " " + (-d) + " 天" : "") + "</span>";
    return d === 0 ? '<span style="color:var(--danger-ink)">今天到期</span>' : "还有 " + d + " 天";
  }

  function expiryMeta(b) {
    return N.expiryInstant(b) ? "<br>实际清零时刻 " + esc(N.formatExpiry(b)) : "";
  }

  // 只更新到期说明，不重建表单；草稿日期与旧时刻不匹配时立即隐藏旧时刻。
  function refreshEditExpiry() {
    var b = byId(edit), inp = $('#detail [data-f="expiresAt"]');
    if (!b || !inp) return;
    var expiry = { expiresAt: inp.value, resetInstant: b.resetInstant };
    $("#editExpiryStatus").innerHTML = expiryStatus(expiry);
    $("#editExpiryMeta").innerHTML = expiryMeta(expiry);
  }

  function renderEdit(box, b) {
    if (!b) { edit = null; return renderDetail(); }
    var conflict = b.conflict && b.scraped
      ? '<div class="conflict"><b>抓取值与手填值不一致</b>，你说了算：'
        + '<div class="r"><span>你填的</span><span>' + fmt(b.unit, b.remaining)
        + "<br>" + esc(N.formatExpiry(b)) + " 到期</span></div>"
        + '<div class="r"><span>抓到的</span><span>' + fmt(b.unit, b.scraped.remaining)
        + "<br>" + esc(N.formatExpiry(b.scraped)) + " 到期"
        + "（" + ago(b.scraped.capturedAt) + "）</span></div>"
        + '<button class="mini" data-act="accept">采用抓取值</button></div>'
      : "";
    box.innerHTML = '<div class="sec-h"><h3>修正批次</h3>'
      + '<button type="button" class="cnt" data-act="close">关闭 ✕</button></div>'
      + '<div class="dt" style="--c:' + colorOf(b.agent) + '">'
      + conflict
      + '<div class="ttl">' + esc((doc.agents[b.agent] || {}).name || b.agent)
      + (b.manualEdited ? '<span class="manual-flag">手动改动</span>' : "") + "</div>"
      + '<div class="lbl" style="color:var(--ink-2)">' + esc(b.label)
      + ' · <span id="editExpiryStatus">' + expiryStatus(b) + "</span></div>"
      + '<div class="fld"><label>批次名称</label><input data-f="label" value="' + esc(b.label) + '"></div>'
      + '<div class="fld"><label>到期日期</label>'
      + '<input type="date" data-f="expiresAt" value="' + b.expiresAt + '"></div>'
      + '<div class="fld two"><div><label>剩余 ' + unitLabel(b.unit) + "</label>"
      + '<input type="number" data-f="remaining" value="' + b.remaining + '" min="0"></div>'
      + "<div><label>发放总量</label>"
      + '<input type="number" data-f="granted" value="' + b.granted + '" min="0"></div></div>'
      + '<div class="fld"><label>数据来源</label><select data-f="source">'
      + '<option value="auto"' + (b.source === "auto" ? " selected" : "") + ">自动抓取</option>"
      + '<option value="manual"' + (b.source === "manual" ? " selected" : "") + ">手动录入</option></select></div>"
      + '<div class="meta">batchId ' + b.batchId + "<br>dedupKey " + esc(N.dedupKey(b)) + "<br>"
      + (b.source === "manual" ? "手填时间 " : "取数时间 ")
      + new Date(b.capturedAt).toLocaleString("zh-CN")
      + '<span id="editExpiryMeta">' + expiryMeta(b) + "</span>"
      + (b.updatedAt ? '<br><span style="color:var(--warn-ink-2)">手动修改于 '
          + new Date(b.updatedAt).toLocaleString("zh-CN") + "（同步不再覆盖它的过期日）</span>" : "")
      + (b.absentCount ? '<br><span style="color:var(--warn-ink-3)">最近 ' + b.absentCount + " 次同步没返回这笔</span>" : "")
      + (b.closed ? '<br><span style="color:var(--warn-ink-3)">后台已不再返回这笔，当前<b>不计入余额</b>'
          + "（下次同步如果它回来了会自动恢复）</span>" : "")
      + "</div>"
      + '<div class="acts"><button class="primary" data-act="save">保存</button>'
      + '<button class="danger' + (delConfirm === b.batchId ? " armed" : "") + '" data-act="del">'
      + (delConfirm === b.batchId ? "确认删除这一笔？" : "删除") + "</button></div></div>";
  }

  /* ---------- 授权与样本 ---------- */

  var AUTH_WAIT_MIN = 10;

  function authPendingLive(a) {
    if (!a.authPending) return false;
    var started = Date.parse(a.authPending.startedAt) || 0;
    return !!started && Date.now() - started <= AUTH_WAIT_MIN * 60000;
  }

  /**
   * 授权流程的状态说明。
   *
   * 以前点完「授权」只弹一条 toast，然后焦点被新标签页抢走；用户登录完回来
   * 看不到任何进度，也不知道还要点「刷新余额」，表现就是"没有下一步"。
   * 现在把等待和自动收尾的结果直接写在平台行里，回来后一眼能看到。
   */
  function authStatusLine(a) {
    if (a.authPending) {
      var started = Date.parse(a.authPending.startedAt) || 0;
      var left = AUTH_WAIT_MIN - Math.floor((Date.now() - started) / 60000);
      var note = a.authResult && a.authResult.ok === false && a.authResult.message
        ? " " + esc(a.authResult.message) : "";
      if (left > 0) {
        // "打开页面但一直不同步"必须能自己看出断在哪一环，不能只会说"请先登录"。
        // 心跳只认本次等待会话内的（早于 startedAt 的是上一次会话留下的旧值）：
        //   中继 + 钩子都在 → 注入成功，正在等页面发目标接口；
        //   只有中继 → MAIN world 钩子没起来（老内核常见），截不到，走粘贴样本；
        //   都没有 → 页面还没加载完，或内容脚本压根没注册上。
        var relay = a.lastRelayAt && Date.parse(a.lastRelayAt) >= started;
        var hook = a.lastHookAt && Date.parse(a.lastHookAt) >= started;
        var fresh = (doc.captures || []).filter(function (c) {
          return c.agentId === a.id && Date.parse(c.at) >= started;
        }).length;
        var live = relay
          ? (hook ? "钩子已注入本页" : "钩子没注上（只有中继心跳），这家多半截不到，可用「粘贴样本」")
          : "还没收到钩子心跳：页面可能还没加载完，或钩子没注册上";
        if (fresh) live += "；本次已截到 " + fresh + " 条新样本";
        return '<div class="hintline" style="color:var(--warn-ink)"><b>等待授权中</b>：' + esc(live)
          + "。确认已在打开的页面里登录后不用再点按钮，截到额度接口会自动写入日历"
          + "（还剩约 " + left + " 分钟）。" + note + "</div>";
      }
      return '<div class="hintline" style="color:var(--warn-ink)"><b>等待已超时</b>：如果已经登录，点「重新打开页面」重试。'
        + note + "</div>";
    }
    var r = a.authResult;
    if (!r) return "";
    if (r.ok) {
      return '<div class="hintline" style="color:var(--ok-ink)"><b>最近一次授权完成</b>：'
        + esc(r.message || "已写入日历") + (r.added ? "（新增 " + r.added + " 笔）" : "")
        + (r.closed ? "（" + r.closed + " 笔后台已不再返回）" : "")
        + (r.at ? " · " + hm(r.at) : "") + "</div>";
    }
    return '<div class="hintline" style="color:var(--warn-ink)"><b>最近一次授权未完成</b>：'
      + esc(r.message || r.reason || "未知原因") + "</div>";
  }

  function renderAuth() {
    var box = $("#authBody");
    if (!authOpen) { if (authDlg.open) authDlg.close(); return; }
    if (!authDlg.open) authDlg.showModal();

    if (authView === "__diag__") return renderDiag(box);
    if (authView && authView.indexOf("__paste__:") === 0) return renderPaste(box, authView.slice("__paste__:".length));
    if (authView) return renderCaptureList(box, authView);

    box.innerHTML =
      (IS_EXT ? '<button class="mini" data-act="diag" style="margin-bottom:10px">权限自检（授权失败时点这个）</button>' : "")
      + '<div class="privacy"><b>取数方式</b>：Qoder 走「页面内直读」——扩展打开你自己的 qoder.com 用量页，'
      + "在这个页面里发一次只读额度请求。cookie 与 CSRF token 都由页面自己携带，扩展不读取、不保存、不上报它们；"
      + "不注入钩子，所以不会再影响 Qoder 的登录态。其余平台仍走「授权截获」：在页面里旁路观察它自己的接口响应，"
      + "鉴权同样由页面完成，样本只留请求头名字、不留值。</div>"
      + '<ol class="steps">'
      + "<li><b>Qoder</b>：点「刷新余额」→ 自动开隐藏页读一次；若提示未登录，会在前台留下登录页，登录后再点一次</li>"
      + "<li><b>其余平台</b>：填后台地址 → 点授权 → 在打开的页面里登录，扩展截获疑似积分接口</li>"
      + "<li>有样本后点「立即同步」产出批次</li>"
      + "</ol>"
      + ORDER().map(function (id) {
          var staticAgent = AG.byId(id);
          var a = doc.agents[id], m = AG.MODE_LABEL[a.fetchMode] || ["未知", "u"];
          var on = a.enabled !== false;
          /* 开关放在行首、和右侧操作组分开：它管的是"要不要这一家"，
           * 右边的按钮管的是"这一家取数通不通"。混成一排会让人分不清
           * 「关了开关还要不要点解除钩子」——那个问题本来就不该存在。 */
          var sw = '<button type="button" class="sw" role="switch"'
            + ' aria-checked="' + (on ? "true" : "false") + '"'
            + ' data-act="toggleagent" data-id="' + id + '"'
            + ' title="' + (on
                ? "关闭后不显示该平台数据，也不再请求同步"
                : "打开后显示该平台数据，并允许同步") + '"'
            + ' aria-label="' + esc(a.name) + (on ? "：已开启，点击关闭" : "：已关闭，点击开启") + '">'
            + '<span aria-hidden="true"></span></button>';

          // 关闭态整行收敛成一句说明：没开通的平台不需要授权、刷新、看样本，
          // 那几个按钮摆着只会诱导误点，也让"关掉"这件事看起来没关干净。
          if (!on) {
            return '<div class="arow off" style="--c:' + colorOf(id) + '">'
              + sw
              + '<div class="an">' + logoOf(id) + esc(a.name) + "</div>"
              + '<div class="hintline" style="margin-top:8px">已关闭 · 不显示数据、不采集；已有批次仍在本机</div>'
              + "</div>";
          }
          var caps = (doc.captures || []).filter(function (c) { return c.agentId === id; });
          // captures 数组不保证按时间排序，取最新要自己比一遍
          var newest = caps.reduce(function (m, c) {
            return !m || String(c.at || "") > String(m.at || "") ? c : m;
          }, null);
          var direct = !!(staticAgent && staticAgent.direct);
          // 用「有没有真正授过权」判断，而不是「地址填了没」：地址是失焦就记下的，
          // 拿它当条件会让首次授权的按钮在填完地址后消失，永远点不到授权。
          // 等待中的会话优先按「未完成」显示：页面顺带发别的接口也会把 fetchMode
          // 改成 capture，但目标额度接口还没回来，这时不该提前露出「刷新余额」。
          var pendingNow = authPendingLive(a);
          var authed = direct || (!pendingNow && !!a.origin && a.fetchMode !== "unauthorized");
          var btns = "";
          if (direct) {
            // 直读平台没有「授权/解除钩子」这回事，只有一次性的「刷新余额」。
            btns = '<button class="mini primary" data-act="reauth" data-id="' + id + '">刷新余额</button>'
              + ' <button class="mini" data-act="caps" data-id="' + id + '">'
              + (caps.length ? "看样本（" + caps.length + "）" : "读取诊断") + "</button>";
          } else           if (!authed) {
            btns = '<button class="mini primary" data-act="auth" data-id="' + id + '">'
              + (pendingNow ? "重新打开页面" : "授权") + "</button>"
              // 等待会话必须能被取消：点了授权却发现登录态早就好着、或者只是想先
              // 用别的方式取数，这 10 分钟窗口里不该只能干等它自己超时。
              // 后台 UNREGISTER 本来就会清 authPending，这里只是给它一个入口。
              + (pendingNow
                ? ' <button class="mini" data-act="cancelauth" data-id="' + id + '">取消等待</button>'
                : "");
          } else {
            // 两家的主操作都叫「刷新余额」，区别只藏在实现里：直读平台发一次
            // 页面内请求，截获平台开页让页面自己发请求。「保持实时同步」负责把
            // 常驻钩子重新装上，让全局「立即同步」也能活体刷新。
            btns = '<button class="mini primary" data-act="reauth" data-id="' + id + '">刷新余额</button>'
              + ' <button class="mini" data-act="auth" data-id="' + id + '"'
              + ' title="重新安装常驻钩子并打开 portal 页；之后「立即同步」会先抓活数据">保持实时同步</button>'
              + ' <button class="mini" data-act="caps" data-id="' + id + '">'
              + (caps.length ? "看样本（" + caps.length + "）" : "截获诊断") + "</button>";
          }
          // 粘贴样本：钩子不能用（页面不发 XHR）或不该用时的人工退路；直读平台也保留
          if (IS_EXT) {
            btns += ' <button class="mini" data-act="paste" data-id="' + id + '">粘贴样本</button>';
          }
          // 解除钩子只在钩子确实注册着时出现；已经解除就别再摆一个无效按钮
          if (authed && !direct && a.hookActive) {
            btns += ' <button class="mini" data-act="unhook" data-id="' + id + '">解除钩子</button>';
          }
          return '<div class="arow" style="--c:' + colorOf(id) + '">'
            + sw
            + '<div class="an">' + logoOf(id) + esc(a.name) + "</div>"
            + '<div><input type="url" data-url="' + id + '" value="'
            + esc(a.consoleUrl || "") + '" readonly'
            + ' title="后台地址由扩展预置，面板内不支持修改">'
            + '<div class="hintline">'
            + '<span class="chip ' + m[1] + '">' + m[0] + "</span> "
            + esc(staticAgent.hint)
            + (caps.length ? " · 已截获 " + caps.length + " 条样本" + (newest ? "（最新 " + hm(newest.at) + "）" : "") : "")
            + (direct
                ? " · " + (a.lastError
                    ? '<b style="color:var(--warn-ink)">上次读取：' + esc(a.lastError) + "</b>"
                    : '<b style="color:var(--ok-ink)">不装钩子，点「刷新余额」实时读取</b>')
                : (authed ? " · 已授权 " + esc(a.origin) : "")
                  + (authed ? " · " + (a.hookActive
                      ? '<b style="color:var(--ok-ink)">钩子在（同步会实时读取）</b>'
                      : '<b style="color:var(--warn-ink)">钩子已解除（同步时临时装一次，读完注销）</b>') : ""))
            + (direct ? "" : (a.lastError ? '<div class="hintline" style="color:var(--danger-ink)">' + esc(a.lastError) + "</div>" : ""))
            + (direct ? "" : authStatusLine(a))
            + "</div></div>"
            + '<div class="abtns">' + btns + "</div></div>";
        }).join("");
  }

  /**
   * 权限自检：把「授权到底成没成」的真实状态读出来，而不是让人猜。
   * 授权失败有三种完全不同的病因，解法也不同：
   *   a) 浏览器压根没弹窗（Opera 某些版本对 optional_permissions 的运行时请求不弹窗）
   *   b) 弹了但你点了拒绝 / 之前拒绝过被记住了
   *   c) 权限其实已经有了，是代码没走到下一步
   * 这一屏把三种都能区分开。
   */
  function renderDiag(box) {
    if (!IS_EXT || typeof chrome === "undefined" || !chrome.permissions) {
      box.innerHTML = '<button class="mini" data-act="backauth">‹ 返回平台列表</button>'
        + '<div class="none-yet">权限自检只在装成扩展之后有意义 —— 现在是 file:// 预览模式，没有扩展 API。</div>';
      return;
    }
    box.innerHTML = '<button class="mini" data-act="backauth">‹ 返回平台列表</button>'
      + '<div style="margin:12px 0 8px;font-size:12.5px;color:var(--ink-2)">正在读取权限状态…</div>';

    var rows = [];
    function line(k, v) { rows.push('<div class="r"><span>' + esc(k) + "</span><span>" + esc(String(v)) + "</span></div>"); }

    function done(extra) {
      box.innerHTML = '<button class="mini" data-act="backauth">‹ 返回平台列表</button>'
        + '<div style="margin:12px 0 8px;font-size:13px;font-weight:600">权限自检</div>'
        + '<div class="sec-b diag">' + rows.join("") + "</div>"
        + (extra || "")
        + '<div class="hint">把这一屏的内容发我，我就能判断是浏览器不弹窗、还是被拒过、'
        + "还是权限其实已经有了。三种病因的解法完全不同，猜是猜不出来的。</div>";
    }

    line("扩展页面", IS_EXT ? "chrome-extension://（正常）" : "file://（预览模式，没有扩展 API）");
    line("userAgent", navigator.userAgent);
    line("扩展 ID", (chrome.runtime && chrome.runtime.id) || "无");
    line("chrome.permissions 可用", typeof (chrome.permissions || {}).request === "function");

    var mfPromise;
    try {
      mfPromise = fetch(chrome.runtime.getURL("manifest.json")).then(function (r) { return r.json(); });
    } catch (e) { mfPromise = Promise.resolve(null); }

    mfPromise.then(function (mf) {
      line("manifest.host_permissions", mf ? JSON.stringify(mf.host_permissions) : "读不到");
      line("manifest.optional_permissions", mf ? JSON.stringify(mf.optional_permissions) : "读不到");
      return new Promise(function (res) {
        chrome.permissions.getAll(function (all) {
          if (chrome.runtime.lastError) { line("permissions.getAll 报错", chrome.runtime.lastError.message); return res(); }
          line("已授予的 permissions", (all.permissions || []).join(", ") || "（空）");
          line("已授予的 origins", (all.origins || []).join(", ") || "（空 —— 一个域名都没拿到）");
          res();
        });
      });
    }).then(function () {
      var withOrigin = ORDER().filter(function (id) { return doc.agents[id].origin; });
      if (!withOrigin.length) { line("逐域名检查", "还没有任何平台填了地址"); return; }
      return withOrigin.reduce(function (chain, id) {
        return chain.then(function () {
          var pattern = doc.agents[id].origin + "/*";
          return new Promise(function (res) {
            chrome.permissions.contains({ origins: [pattern] }, function (has) {
              if (chrome.runtime.lastError) {
                line(doc.agents[id].name + " contains(" + pattern + ")", "报错：" + chrome.runtime.lastError.message);
              } else {
                line(doc.agents[id].name + " contains(" + pattern + ")", has ? "已授予" : "未授予");
              }
              line(doc.agents[id].name + " 上次错误", doc.agents[id].lastError || "（无）");
              res();
            });
          });
        });
      }, Promise.resolve());
    }).then(function () {
      done();
    }).catch(function (e) {
      line("自检过程出错", String((e && e.message) || e));
      done();
    });
  }

  /**
   * 粘贴样本：钩子不能用或不该用时的退路。
   * 两种典型情况：页面数字是服务端渲染进 HTML、根本不发 XHR；
   * 或站点对页面里的注入/包装很敏感（2026-10-21 Opera 上 qoder.com
   * 登录态异常消失，钩子在场就是触发条件）。这时由人自己取一次响应
   * （DevTools Network 里 Copy response，或自己跑一遍 curl），只把响应体贴进来。
   * 入库仍走同一套打分与脱敏，凭据边界不变：这里要的是响应体，不是请求头。
   */
  function renderPaste(box, id) {
    var a = doc.agents[id];
    box.innerHTML = '<button class="mini" data-act="backauth">‹ 返回平台列表</button>'
      + '<div style="margin:12px 0 8px;font-size:13px;font-weight:600">粘贴样本 · ' + esc(a.name) + "</div>"
      + '<div class="hint" style="margin-bottom:8px;line-height:1.7">取响应体的办法：打开后台页 → F12 开发者工具 → Network，'
      + "找到返回积分的那个请求（名字里通常带 usage / credits / quota），右键 → Copy → Copy response；"
      + "或者自己跑一遍 curl，把输出贴进来。<b>只贴响应体</b>，不要贴 cookie 和请求头——"
      + "响应体是你自己的额度数据，cookie 是凭据。</div>"
      + '<input type="url" id="pasteUrl" placeholder="https://… 这个响应的接口地址" value="'
      + esc(a.endpoint || a.consoleUrl || "") + '">'
      + '<textarea id="pasteBody" rows="10" placeholder="{ …响应体 JSON… }"></textarea>'
      + '<div style="margin-top:8px"><button class="mini primary" data-act="pastesave" data-id="' + id
      + '">存为样本</button></div>';
  }

  /**
   * 最近一次刷新的探针记录。失败时这一屏是唯一的定位证据：
   * 五个可能的断点（钩子没注入 / 页面不发请求 / 发了但不像积分接口 /
   * origin 对不上 / 判重丢弃）在这里能一眼分开，不用靠猜。
   */
  function renderProbe(a) {
    var p = a && a.probe;
    if (!p) return "";
    function row(k, vHtml) { return '<div class="r"><span>' + esc(k) + "</span><span>" + vHtml + "</span></div>"; }
    // 标题与正文共用 lib/diagnose.js 的口径：同一个探针不会出现「标题说读到了、
    // 结论说流程出错」这种自相矛盾的两句话。
    var v = CreditDiagnose.verdict(p);

    if (p.mode === "direct") {
      var attemptsD = (p.attempts || []).map(function (x) {
        return (x.visible ? "可见页" : "隐藏页") + " · " + Math.round((x.ms || 0) / 1000) + "s"
          + (x.seen ? " · 页面内请求已执行" : " · 没执行成功")
          + "（页面状态 " + esc(String(x.tabStatus || "?")) + "）"
          + (x.tabUrl && x.tabUrl !== a.consoleUrl ? "，最终停在 " + esc(x.tabUrl) : "");
      }).join("<br>") || "无";
      return '<div style="margin:12px 0 6px;font-size:13px;font-weight:600;color:'
        + (v.ok ? "var(--ok-ink)" : "var(--danger-ink)") + '">最近一次「刷新余额」的诊断 · '
        + v.text + "</div>"
        + '<div class="sec-b diag">'
        + row("取数方式", "页面内直读（MAIN world，不装钩子）")
        + row("接口", esc(p.endpoint || a.endpoint || "未记录"))
        + row("HTTP", p.httpStatus ? String(p.httpStatus) : "没拿到响应")
        + row("响应体", (p.bodyBytes || 0) + " 字节" + (p.stored ? " · 入库 " + p.stored + " 条" : "")
            + (p.dups ? " · 判重替换 " + p.dups + " 条" : "")
            + (p.upgraded ? " · 其中截断样本升级 " + p.upgraded + " 条" : ""))
        + row("开页尝试", attemptsD)
        + row("耗时", Math.round((p.elapsedMs || 0) / 1000) + " 秒 · " + esc(hm(p.startedAt)))
        + row("结论", "<b>" + esc(diagnose(p)) + "</b>")
        + "</div>";
    }

    // 代发成功也算读到了：数据是扩展在页面里现取回来的，不是缓存。
    // 口径见 CreditDiagnose.verdict（error / both-failed / 代发成功三种情况分开算）。
    var fbOk = !!(p.fallback && p.fallback.ok);
    var attempts = (p.attempts || []).map(function (x) {
      return (x.visible ? "可见页" : "隐藏页") + " 等 " + Math.round((x.ms || 0) / 1000) + "s，"
        + (x.seen ? (x.changed ? "截到新内容" : "有响应但内容没变") : "没等到")
        + "（页面状态 " + esc(String(x.tabStatus || "?")) + "）"
        + (x.tabUrl && x.tabUrl !== a.consoleUrl ? "，最终停在 " + esc(x.tabUrl) : "");
    }).join("<br>") || "无";
    return '<div style="margin:12px 0 6px;font-size:13px;font-weight:600;color:'
      + (v.ok ? "var(--ok-ink)" : "var(--danger-ink)") + '">最近一次「刷新余额」的诊断 · '
      + v.text + "</div>"
      + '<div class="sec-b diag">'
      + row("钩子注入", p.hookAt ? "MAIN world 已起来 " + esc(hm(p.hookAt))
                                 : (p.relayAt ? "只有中转脚本，MAIN world 被挡" : "没起来"))
      + row("页面响应数", p.responses + " 个（" + p.rejected + " 个被打分刷掉"
          + (fbOk ? "，不含代发的那 1 条" : "") + "）")
      + ((p.rejectUrls && p.rejectUrls.length)
          ? row("被刷掉的响应", p.rejectUrls.map(function (u) { return esc(u); }).join("<br>")) : "")
      + row("积分接口候选", p.candidates + " 个" + (p.topUrl ? "，最高分 " + p.bestScore + "：" + esc(p.topUrl) : ""))
      + row("入库 / 判重", p.stored + " 条新样本 / " + p.dups + " 条内容相同原位替换"
          + (p.upgraded ? "（其中 " + p.upgraded + " 条是截断样本升级）" : "")
          + (p.superseded ? "；另清掉 " + p.superseded + " 条被完整响应取代的旧截断样本" : ""))
      + (fbOk ? row("代发兜底", "页面没自己发请求，扩展在页面里代发了一次 · HTTP "
          + (p.fallback.status || "?") + " · " + (p.fallback.bytes || 0) + " 字节") : "")
      + row("开页尝试", attempts)
      + row("耗时", Math.round((p.elapsedMs || 0) / 1000) + " 秒 · " + esc(hm(p.startedAt)))
      + row("结论", "<b>" + esc(diagnose(p)) + "</b>")
      + "</div>";
  }

  /**
   * 探针诊断：口径只有一份，在 lib/diagnose.js，background 存的 diagnosis 用的也是它。
   * 以前这里另写了一遍"同口径"的翻译，结果两边措辞逐渐漂移（直读成功那句后台带
   * 字节数、UI 不带），同一份探针在两个地方显示成两句话。
   */
  function diagnose(p) { return CreditDiagnose.of(p); }

  function renderCaptureList(box, agentId) {
    var a = doc.agents[agentId];
    // a.endpoint 只会被 adapter 指定的目标接口（或最高分样本）改写，是 UI 侧
    // 唯一能拿到的「当前同步采用哪一条」的线索（页面里没有 adapter 的 hint）。
    // 目标接口置顶，其余仍按分数；否则 LobsterAI 的 plans（11 分）会永远排在
    // 真正被采用的 profile-summary（9 分）前面，排查时被带偏。
    var chosen = a.endpoint || null;
    var caps = (doc.captures || []).filter(function (c) { return c.agentId === agentId; })
      .sort(function (x, y) {
        var xt = chosen && x.url === chosen ? 1 : 0;
        var yt = chosen && y.url === chosen ? 1 : 0;
        if (xt !== yt) return yt - xt;
        return (y.score || 0) - (x.score || 0)
          || (String(y.at || "") < String(x.at || "") ? -1 : 1);
      });
    capList = caps;   // 导出按钮靠 key 回查，见 capByKey
    box.innerHTML = '<button class="mini" data-act="backauth">‹ 返回平台列表</button>'
      + renderProbe(a)
      + '<div style="margin:12px 0 8px;font-size:12.5px;color:var(--ink-2)">'
      + esc(a.name) + " 共 " + caps.length + " 条候选。当前同步采用的接口排在最前（同接口取最新），"
      + "其余按「像不像积分接口」打分排序。</div>"
      + caps.map(function (c, i) {
          var key = capKey(c);
          var open = !!capOpen[key];
          var isTarget = !!(chosen && c.url === chosen);
          return '<div class="cap' + (i === 0 ? " hi" : "") + '">'
            + '<div class="u">' + esc(c.method) + " " + esc(c.url) + "</div>"
            + '<div class="why">评分 ' + (c.score || 0) + " · " + esc((c.reasons || []).join("；"))
            + (isTarget ? " · <b>目标接口（同步采用这一条）</b>" : "")
            + " · " + esc(c.via || "") + " · " + c.status + " · " + c.bodyLength + " 字节</div>"
            + (c.requestHeaderNames && c.requestHeaderNames.length
                ? '<div class="hh">请求头（只有名字，无值）：' + esc(c.requestHeaderNames.join(", ")) + "</div>" : "")
            + (c.truncated
                ? '<div class="hh" style="color:var(--warn-ink-3)">响应体被截断（共 ' + c.bodyLength
                  + " 字节，只存了前面一段），批次数组可能在后半段 —— 点「刷新余额」再试一次</div>" : "")
            + (c.bodyPreview && c.bodyPreview.length > CAP_PREVIEW
                // 完整响应默认不铺开：WorkBuddy 单条就有 130KB，六十条一起渲染会把页面卡死。
                // 要看全貌就点开这一条，或者导出成文件用编辑器看。
                ? '<div class="hh"><button class="mini" data-act="captoggle" data-key="' + esc(key) + '">'
                  + (open ? "收起" : "展开响应体（" + fmtBytes(c.bodyPreview.length) + "）") + "</button>"
                  + ' <button class="mini" data-act="capexport" data-key="' + esc(key) + '">'
                  + '导出这条</button></div>' : "")
            + "<pre>" + prettyPreview(c.bodyPreview, open ? CAP_EXPAND : CAP_PREVIEW) + "</pre></div>";
        }).join("")
      + (caps.length ? "" : '<div class="none-yet">'
        + (AG.byId(agentId).direct
            ? "还没有直读样本。点「刷新余额」，扩展会在你的 qoder.com 用量页里发一次只读请求；"
              + "如果提示未登录，登录留在前台的那个页面后再点一次。"
            : "还没截到候选。"
              + (a.lastHookAt
                  ? '钩子已经注入成功（' + ago(a.lastHookAt) + '），说明这个页面的额度数字不是用 XHR 取的 —— '
                    + "它大概率是服务端直接渲染进 HTML。在那个页面里点一下「用量/订阅」标签再回来；"
                    + "要是还是没有，这一家暂时就抓不了。"
                  : a.lastRelayAt
                    ? "中转脚本注上了，但 MAIN world 的钩子没起来 —— 多半是注入被挡，"
                      + "看看 opera://extensions 里这个扩展有没有红字报错。"
                    : "注入脚本还没起来。可能页面在你点授权之前就加载完了 —— 刷新那个页面再回来。"))
        + "</div>");
  }

  /* ---------- 样本响应体的显示 ----------
   * 单条样本最大 200KB、最多存 60 条。全量渲染进 <pre> 是 MB 级 DOM 文本，
   * 扩展页会直接卡住，所以默认只给前面一段；要看全貌由用户逐条点开或导出。
   */
  var CAP_PREVIEW = 2000;    // 折叠时展示的字符数
  var CAP_EXPAND = 40000;    // 展开后最多渲染的字符数，再大请走导出

  function capKey(c) { return (c.bodyHash || "") + "|" + c.url; }

  function capByKey(key) {
    for (var i = 0; i < capList.length; i++) if (capKey(capList[i]) === key) return capList[i];
    return null;
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    return n >= 1024 ? (n / 1024).toFixed(n >= 10240 ? 0 : 1) + " KB" : n + " 字节";
  }

  /**
   * 超过 limit 就按原文截断，**不做** JSON.parse：
   * 折叠视图对 60 条各解析一次 130KB 本身就是浪费，截断后的串也不是合法 JSON，
   * 解析必然失败。所以长的走原样截断，短的（或已展开的）才交给 pretty 格式化。
   */
  function prettyPreview(s, limit) {
    if (!s) return "";
    var raw = String(s);
    if (raw.length <= limit) return pretty(raw);
    return esc(raw.slice(0, limit))
      + "\n…（共 " + fmtBytes(raw.length) + "，只显示前 " + limit + " 字符，完整内容用「导出这条」）";
  }

  function pretty(s) {
    if (!s) return "";
    try { return esc(JSON.stringify(JSON.parse(s), null, 1)); } catch (e) { return esc(s); }
  }

  function download(name, text, mime) {
    var blob = new Blob([text], { type: mime || "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 500);
  }

  /* ---------- 新鲜度 / 页脚 ---------- */

  function renderFresh() {
    var el = $("#fresh");
    var hrs = doc.lastSyncAt ? (Date.now() - new Date(doc.lastSyncAt).getTime()) / 3600000 : 1e9;
    var stale = hrs > doc.settings.staleDays * 24;
    el.className = "fresh" + (stale ? " stale" : "");
    el.innerHTML = doc.lastSyncAt
      ? "数据截至 " + new Date(doc.lastSyncAt).toLocaleString("zh-CN",
          { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
        + "<br>" + (stale ? "<b>已超过 " + doc.settings.staleDays + " 天未同步，数字可能过时</b>" : "同步于 " + ago(doc.lastSyncAt))
      : "尚未同步过";
    var mode = IS_EXT
      ? "浏览器扩展 · 数据存在本机 chrome.storage.local"
      : "file:// 预览模式 · 数据存在本机 localStorage";
    $("#modeTag").textContent = VER ? mode + " · v" + VER : mode;
  }

  /* ---------- 页脚：备份、恢复与清空 ---------- */

  /* 清空是唯一不可恢复的操作，所以走和"删一笔批次"同一套两段式确认：
   * 第一次点只改文案并给 5 秒窗口，第二次才真删。需求 §4.3 对删一笔都要求确认，
   * 删全部却一键执行，这是这条路上最不对称的地方。 */
  var wipeArmed = false, wipeTimer = null;

  function renderFoot() {
    $("#foot").innerHTML =
      "<b>已实现的规则</b><br>"
      + "① 一个批次只出现在到期那一格；② 倒计时由卡片与即将到期区承担；③ 单位不跨 agent 相加；"
      + "④ 每个 agent 有取数档位；⑤ 已过期批次降饱和加删除线、不计入可用余额；⑥ 抓取结果可手动修正，"
      + "改过的批次冻结并由你裁决冲突；⑦ 时间措辞按档位区分；⑧ 行内两段式删除；⑨ 已过期未用完沉没成本。<br>"
      + "<b>还没做的</b>：到期通知；.ics 导出。<br>"
      + '<a href="#" id="wipe" style="color:' + (wipeArmed ? "var(--danger-ink)" : "var(--ink-3)") + '">'
      + (wipeArmed ? "确认清空全部数据？再点一次（批次 / 样本 / 授权配置都会删掉）"
                   : "清空本机数据重新开始")
      + "</a>"
      + '<span style="color:var(--ink-3)"> · </span>'
      + '<a href="#" id="impLink" style="color:var(--ink-3)">导入备份（JSON）</a>'
      + '<span style="color:var(--ink-3)"> · </span>'
      + '<a href="https://github.com/LiarrDev/agent-credit-calendar" target="_blank" rel="noopener" style="color:var(--ink-3)">在 GitHub 查看源码 ↗</a>'
      + '<input type="file" id="impFile" accept=".json,application/json" hidden>';

    $("#impLink").onclick = function (e) { e.preventDefault(); $("#impFile").click(); };
    $("#impFile").onchange = function () {
      var f = this.files && this.files[0];
      this.value = "";                 // 清空 value，才能连续导入同一个文件
      if (f) readImport(f);
    };

    $("#wipe").onclick = function (e) {
      e.preventDefault();
      if (!wipeArmed) {
        wipeArmed = true; renderFoot();
        clearTimeout(wipeTimer);
        wipeTimer = setTimeout(function () { wipeArmed = false; renderFoot(); }, 5000);
        toast("这一步会删掉全部批次、捕获样本、四个平台的授权配置和已装的钩子，无法撤销。要留底就先「导出全部数据」。");
        return;
      }
      clearTimeout(wipeTimer); wipeArmed = false;
      wipeEverything().then(function () { location.reload(); });
    };
  }

  /* 清空要走后台：钩子挂在 chrome.scripting 的注册表里，不在文档里，UI 删不掉它。
   *
   * 但**不等它应答**。后台可能刚好被 MV3 回收，等一个不会来的回调就是"点了没反应"，
   * 而这是用户已经确认过一次的不可逆操作，卡在这里最难受。消息发出去就不管了，
   * 本地立刻写空白文档 —— 两边写的都是同一份全关的空文档，重复写是幂等的；
   * 后台那边继续把钩子卸完，卸钩子失败也不影响"数据已经清了"这个结果。 */
  function wipeEverything() {
    var canMsg = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage
      && chrome.runtime.id;
    if (canMsg) {
      try {
        chrome.runtime.sendMessage({ type: "WIPE_ALL" }, function () {
          // 读一下 lastError：不读的话控制台会挂一条 "Unchecked runtime.lastError"，
          // 而且这条错误在用户什么都没做错时出现，最容易被当成真的出事了。
          void (chrome.runtime.lastError && chrome.runtime.lastError.message);
        });
      } catch (e) { /* 后台不在，本地清空照做 */ }
    }
    return Store.wipe();
  }

  /* 上限必须装得下自己的导出：60 条样本 × 单条 200,000 字符，UTF-8 与 JSON
   * 转义之后最坏会到几十 MB。旧上限 8MB 会把用户自己刚导出的备份误判成
   * 「不像是本扩展导出的数据」——而导入是清空之后唯一的恢复路径。 */
  var IMPORT_MAX_BYTES = 64 * 1024 * 1024;

  /**
   * 导入备份。需求 §3.3 承诺的恢复路径，之前只有导出没有导入 ——
   * 所以「清空本机数据」之后用户其实无路可退，连"把导出的 JSON 贴回来"都做不到。
   *
   * 为什么先清洗再合并，而不是直接 Store.save(parsed)：文件是用户可以手改的，
   * 一个坏字段就能把 doc 结构打烂（batches 不是数组 → renderCal 抛错 → 整页白屏，
   * 而用户只会以为"导入没生效"）。清洗规则在 lib/normalize.js 的 importSnapshot。
   *
   * 合并语义：按 dedupKey 补缺，同键以**现有数据为准**（导入是恢复/拼接，
   * 不是覆盖 —— 现有数据通常更新，而且覆盖等于又造了一条不可恢复的路径）。
   */
  function readImport(file) {
    if (file.size > IMPORT_MAX_BYTES) {
      toast("文件太大（超过 " + Math.round(IMPORT_MAX_BYTES / 1024 / 1024)
        + "MB）。如果这是本扩展导出的备份，请先精简样本再导入");
      return;
    }
    var fr = new FileReader();
    fr.onerror = function () { toast("读文件失败：" + ((fr.error && fr.error.message) || "未知错误")); };
    fr.onload = function () {
      var raw;
      try { raw = JSON.parse(String(fr.result || "")); }
      catch (e) { toast("这个文件不是合法 JSON：" + ((e && e.message) || "解析失败")); return; }
      applyImport(raw);
    };
    fr.readAsText(file);
  }

  function applyImport(raw) {
    var clean;
    try { clean = N.importSnapshot(raw, { agents: ORDER() }); }
    catch (e) { toast("这份备份的格式看不懂：" + ((e && e.message) || "")); return; }

    if (!clean.batches.length && !clean.captures.length) {
      toast("这份文件里没有能导入的批次或样本 —— 是别的应用导出的数据吗？");
      return;
    }

    var stats = { addedB: 0, dupB: 0, addedC: 0 };
    function merge(f) {
      // commit 会先在内存 doc 上跑一遍、再在存储里的最新文档上跑一遍，
      // 所以计数每次都要从 0 开始，否则统计会翻倍。
      stats.addedB = 0; stats.dupB = 0; stats.addedC = 0;

      var have = {};
      f.batches.forEach(function (b) { have[N.dedupKey(b)] = true; });
      clean.batches.forEach(function (b) {
        var k = N.dedupKey(b);
        if (have[k]) { stats.dupB++; return; }
        f.batches.push(b); have[k] = true; stats.addedB++;
      });

      var capKey = function (c) { return c.agentId + "|" + c.url + "|" + c.bodyHash; };
      f.captures = f.captures || [];
      var caps = {};
      f.captures.forEach(function (c) { caps[capKey(c)] = true; });
      clean.captures.forEach(function (c) {
        if (caps[capKey(c)]) return;
        caps[capKey(c)] = true;
        f.captures.push(c); stats.addedC++;
      });
    }

    commit(merge).then(function () {
      render();
      var parts = ["导入完成：批次 +" + stats.addedB];
      if (stats.dupB) parts.push("已存在跳过 " + stats.dupB);
      if (stats.addedC) parts.push("样本 +" + stats.addedC);
      if (clean.droppedBatches || clean.droppedCaptures) {
        parts.push("忽略损坏条目 " + (clean.droppedBatches + clean.droppedCaptures));
      }
      toast(parts.join("，") + "。点「立即同步」可让新样本参与计算。");
    });
  }

  function render() {
    TODAY = N.startOfDay(new Date());   // 页面可能跨零点长开，"今天"必须每次渲染现算
    renderCards(); renderCal(); renderLegend(); renderUpcoming();
    renderDetail(); renderFresh(); renderNotice(); renderFoot();
    if (authOpen) renderAuth();
  }

  function refreshTimeViews() {
    if (!doc) return;
    TODAY = N.startOfDay(new Date());
    renderCards(); renderCal(); renderUpcoming(); renderFresh(); renderNotice();
    if (edit) refreshEditExpiry();
    else renderDetail();
    // 不重画授权面板、页脚或同步按钮，保留输入、加载态和两段式确认。
  }

  /* ---------- 事件 ---------- */

  $("#cards").addEventListener("click", function (e) {
    // 全部关掉时的说明块：这里是唯一还留在主界面上、能走到开关的入口。
    var ap = e.target.closest('[data-act="openauth"]');
    if (ap) { authOpen = true; authView = null; renderAuth(); return; }
    var rf = e.target.closest('[data-act="refresh"]');
    if (rf) { refreshAgent(rf.getAttribute("data-id")); return; }
    var cn = e.target.closest('[data-act="console"]');
    if (cn) { openConsole(cn.getAttribute("data-agent")); return; }
    var w = e.target.closest('[data-act="wasted"]');
    if (w) { wasted = w.getAttribute("data-agent"); edit = null; sel = null; persist(); render(); return; }
    var c = e.target.closest('[data-act="conflicts"]');
    if (c) {
      var first = doc.batches.filter(function (b) { return b.conflict && b.agent === c.getAttribute("data-agent"); })[0];
      if (first) { edit = first.batchId; sel = null; wasted = null; persist(); render(); }
    }
  });

  $("#grid").addEventListener("click", function (e) {
    var cell = e.target.closest(".cell");
    if (!cell || cell.classList.contains("out")) return;
    var d = cell.getAttribute("data-day");
    sel = e.target.closest(".entries") ? d : (sel === d ? null : d);
    edit = null; wasted = null; delConfirm = null;
    persist(); render();
  });

  $("#grid").addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
    var cell = e.target.closest(".cell");
    if (!cell || cell.classList.contains("out")) return;
    e.preventDefault();
    focusDay = cell.getAttribute("data-day");
    cell.click();
  });

  $("#upcoming").addEventListener("click", function (e) {
    var r = e.target.closest("[data-bid]"); if (!r) return;
    edit = r.getAttribute("data-bid"); sel = null; wasted = null; delConfirm = null;
    persist(); render();
  });

  function activateRowOnKey(e) {
    if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
    var row = e.target.closest("[data-bid]");
    if (!row) return;
    e.preventDefault();
    row.click();
  }
  $("#upcoming").addEventListener("keydown", activateRowOnKey);
  $("#detail").addEventListener("keydown", activateRowOnKey);

  $("#detail").addEventListener("input", function (e) {
    if (edit && e.target.getAttribute("data-f") === "expiresAt") refreshEditExpiry();
  });

  $("#detail").addEventListener("click", function (e) {
    var t = e.target.closest("[data-act]");
    if (!t) {
      var r = e.target.closest("[data-bid]");
      if (r) { edit = r.getAttribute("data-bid"); delConfirm = null; persist(); render(); }
      return;
    }
    var act = t.getAttribute("data-act");

    if (act === "close") { edit = null; wasted = null; delConfirm = null; clearTimeout(confirmTimer); persist(); renderDetail(); return; }

    if (act === "accept") {
      var b0 = byId(edit); if (!b0) return;
      var acc = N.acceptScraped(b0);
      var accId = b0.batchId;
      commit(function (f) { replaceIn(f, accId, acc); });
      toast("已采用抓取值，该批次解除冻结");
      render(); return;
    }

    if (act === "del") {
      var b = byId(edit); if (!b) return;
      if (delConfirm !== b.batchId) {
        delConfirm = b.batchId; renderEdit($("#detail"), b);
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(function () {
          if (delConfirm === b.batchId) { delConfirm = null; renderEdit($("#detail"), byId(b.batchId)); }
        }, 4000);
        toast("再点一次就会删除这一笔，4 秒内不点自动取消");
        return;
      }
      var delId = b.batchId;
      edit = null; delConfirm = null; clearTimeout(confirmTimer);
      commit(function (f) { f.batches = f.batches.filter(function (x) { return x.batchId !== delId; }); });
      render(); toast("已删除");
      return;
    }

    if (act === "save") {
      var cur = byId(edit); if (!cur) return;
      var patch = {};
      $$("#detail [data-f]").forEach(function (inp) {
        var f = inp.getAttribute("data-f"), v = inp.value;
        if (f === "expiresAt") { if (v) patch.expiresAt = v; }
        else if (f === "remaining" || f === "granted") {
          var n = parseFloat(v);
          // 保留小数：WorkBuddy 的 Precise 字段就是小数余额，parseInt 会静默截掉
          patch[f] = isFinite(n) ? Math.max(0, n) : 0;
        }
        else patch[f] = v;
      });
      var next = N.applyManualEdit(cur, patch);
      if (!next) { toast("批次名称不能为空（只有空格也算空）"); return; }
      var oldId = cur.batchId;
      // batchId 是 32 位哈希取前 8 位，理论上会撞：
      // byId() 只返回第一个匹配，撞了就变成"改 A 实际改了 B"，而且没有提示。
      if (next.batchId !== oldId && byId(next.batchId)) {
        toast("改完会和已有批次撞车（同名同到期日），改个名字或到期日再存");
        return;
      }
      edit = next.batchId;   // batchId 随 dedupKey 变了，跟上新值
      commit(function (f) { replaceIn(f, oldId, next); });
      render(); toast("已保存，该批次已冻结，抓取值将交给你裁决");
      return;
    }
  });

  /** 在传入文档上原位替换/追加批次（供 commit 的 mutator 用，别直接改 doc.batches）。 */
  function replaceIn(f, oldId, next) {
    for (var i = 0; i < f.batches.length; i++) if (f.batches[i].batchId === oldId) { f.batches[i] = next; return; }
    f.batches.push(next);
  }

  $("#prev").onclick = function () { shift(-1); };
  $("#next").onclick = function () { shift(1); };
  $("#today").onclick = function () {
    TODAY = N.startOfDay(new Date());
    view = [TODAY.getFullYear(), TODAY.getMonth()]; sel = N.ymd(TODAY);
    edit = null; wasted = null; persist(); render();
  };
  function shift(n) {
    var d = new Date(view[0], view[1] + n, 1);
    view = [d.getFullYear(), d.getMonth()]; persist(); renderCal();
  }
  /* 047 · 阈值切换。钳制照旧：阈值一旦落成 NaN，「即将到期」会永久空白且不给
   * 任何提示，用户只会以为"最近没有要过期的"，其实是阈值坏了。 */
  function applyThr(v) {
    if (!isFinite(v)) v = 3;                          // NaN 落库会让列表永久空白
    v = Math.min(365, Math.max(1, v));
    setThr(v);                                        // 先滑，动画从这一刻开始
    commit(function (f) { f.settings.threshold = v; });
    renderUpcoming();
  }

  $("#thr").onclick = function (e) {
    var t = e.target && e.target.closest ? e.target.closest(".so") : null;
    if (!t) return;
    var v = parseInt(t.getAttribute("data-v"), 10);
    if (isFinite(v)) applyThr(v);
  };

  $("#thr").onkeydown = function (e) {
    var k = e.key;
    var d = k === "ArrowRight" || k === "ArrowDown" ? 1
      : k === "ArrowLeft" || k === "ArrowUp" ? -1 : 0;
    if (!d) return;
    var box = $("#thr");
    if (!box || !box.querySelectorAll) return;
    var opts = [].slice.call(box.querySelectorAll(".so"));
    if (!opts.length) return;
    e.preventDefault();
    var at = thrIdx < 0 ? 0 : thrIdx;
    var nxt = opts[(at + d + opts.length) % opts.length];
    var v = parseInt(nxt.getAttribute("data-v"), 10);
    if (!isFinite(v)) return;
    applyThr(v);
    if (nxt.focus) nxt.focus();
  };

  /* ---------- 同步 ---------- */

  /* 004：按钮自己变成进度条。
   * 状态机 idle → run（底色填充 + "同步中 2/4"）→ fold（收成一个对勾）→ done（"已同步"）→ idle。
   * 进度值只认后台广播的 SYNC_PROGRESS：一个平台要开页/代发/解析/入库，耗时差好几倍，
   * 在页面上按时间估一条曲线看着顺，但它会骗人 —— 用户以为卡住的时候其实还在跑。 */
  var syncBtn = $("#sync");
  var syncLb = syncBtn && syncBtn.querySelector ? syncBtn.querySelector(".lb") : null;
  var syncLive = syncBtn && syncBtn.querySelector ? syncBtn.querySelector("#syncLive") : null;
  var SYNC_W = { run: 116, fold: 38, done: 98 };
  var syncSt = null, syncTimer = 0, syncWatch = 0;

  function syncStyle(prop, val) {
    if (syncBtn.style && typeof syncBtn.style.setProperty === "function") syncBtn.style.setProperty(prop, val);
  }
  function syncLabel(t) {
    // DOM 桩里没有 .lb 子节点，退回直接写按钮文本
    if (syncLb) syncLb.textContent = t; else syncBtn.textContent = t;
    if (syncLive) syncLive.textContent = t;
  }
  function syncRun() {
    clearTimeout(syncTimer);
    syncSt = "run";
    syncBtn.setAttribute("data-st", "run");
    syncBtn.style.width = SYNC_W.run + "px";
    syncBtn.disabled = true;
    syncStyle("--p", "0");
    syncLabel("同步中…");
    /* 兜底：后台要是因为睡死/标签页被关掉而永远不回话，按钮会卡在"同步中"再也好不了。
     * 90 秒还没消息就自己收尾，让人能再点一次。 */
    clearTimeout(syncWatch);
    syncWatch = setTimeout(function () {
      if (syncSt !== "run") return;
      toast("同步超过 90 秒还没回来，先停在这里；可以再点一次重试");
      syncFail();
    }, 90000);
  }
  /* phase: start / agent / done / end。agent 是"正要开始"，done 才是"这个平台跑完了"。 */
  function syncStep(msg) {
    if (syncSt !== "run" || !msg) return;
    var total = msg.total || 0;
    if (!total) return;
    var done = msg.phase === "done" ? msg.done : (msg.index || 0);
    syncStyle("--p", String(Math.max(0, Math.min(1, done / total))));
    // 刚开始那个平台先报出来：4 个平台里第一个可能就要等十几秒，不写等着像没反应
    syncLabel(msg.phase === "agent"
      ? "同步中 " + (done + 1) + "/" + total
      : "同步中 " + done + "/" + total);
  }
  function syncDone(ok) {
    if (syncSt !== "run") return;
    clearTimeout(syncWatch);
    syncStyle("--p", "1");
    if (!ok) { syncFail(); return; }
    // 收尾这段只是状态展示，按钮立刻恢复可点：不然"已完成"还锁着三秒，用户会以为卡住
    syncBtn.disabled = false;
    syncSt = "fold";
    syncBtn.setAttribute("data-st", "fold");
    syncBtn.style.width = SYNC_W.fold + "px";
    syncLabel("同步完成");
    syncTimer = setTimeout(function () {
      if (syncSt !== "fold") return;
      syncSt = "done";
      syncBtn.setAttribute("data-st", "done");
      syncBtn.style.width = SYNC_W.done + "px";
      syncLabel("已同步");
      syncTimer = setTimeout(syncReset, 2600);
    }, 640);
  }
  function syncFail() {
    clearTimeout(syncWatch);
    if (syncSt !== "run") { syncReset(); return; }
    syncSt = "fail";
    syncBtn.setAttribute("data-st", "fail");
    syncBtn.style.width = SYNC_W.done + "px";
    syncBtn.disabled = false;
    syncLabel("同步失败");
    syncTimer = setTimeout(syncReset, 2400);
  }
  function syncReset() {
    clearTimeout(syncTimer);
    clearTimeout(syncWatch);
    syncSt = null;
    syncBtn.setAttribute("data-st", "");   // 空串不命中任何 [data-st="..."] 规则
    syncBtn.style.width = "";
    syncBtn.disabled = false;
    syncStyle("--p", "0");
    syncLabel("立即同步");
  }

  if (IS_EXT && chrome.runtime && chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
    chrome.runtime.onMessage.addListener(function (msg) {
      // 不返回 true：这条只是广播，别把别人的响应截走
      if (msg && msg.type === "SYNC_PROGRESS") syncStep(msg);
    });
  }

  $("#sync").onclick = function () {
    if (!IS_EXT) { toast("预览模式不能抓取，请装成扩展后再同步"); return; }
    if (syncSt === "run") return;   // 正在跑，别叠第二次；收尾动画期间允许再点一次
    syncRun();
    toast("正在逐个平台抓活数据；没装常驻钩子的平台会临时装一次、读完立刻注销（可能要等一分钟）");
    chrome.runtime.sendMessage({ type: "SYNC" }, function (r) {
      if (chrome.runtime.lastError) { toast("后台没响应：" + chrome.runtime.lastError.message); syncFail(); return; }
      if (!r) { toast("后台没回话"); syncFail(); return; }
      syncDone(!!r.ok);
      if (r.ok) {
        var t = (r.results || []).filter(function (x) { return x.ok; }).map(function (x) {
          return x.agentId + " 新增 " + x.added + "/更新 " + x.updated
            + (x.conflicts ? "，" + x.conflicts + " 笔待裁决" : "")
            + (x.closed ? "，" + x.closed + " 笔后台已不再返回" : "")
            + (x.reopened ? "，" + x.reopened + " 笔重新计入" : "");
        }).join("；");
        toast("同步完成：" + (t || "数字没有变化"));

        /* 数字来自哪一刻，必须说清楚：
         *   fresh === true  本次真的让页面重发了一次请求（直读或钩子），读到的是活数据
         *   fresh === false 想让页面重发但没等到响应，用的还是上次的样本
         *   fresh === null  钩子平台没装钩子，只能用样本（direct 平台不会落到这一档）
         * 三者对用户是完全不同的结论，混成一句"同步完成"会让人以为都是实时的。 */
        var fresh = (r.results || []).filter(function (x) { return x.fresh === true; });
        var staleRefresh = (r.results || []).filter(function (x) { return x.ok && x.fresh === false; });
        var hooked = (r.results || []).filter(function (x) { return x.ok && x.fresh == null; });
        var directFresh = fresh.filter(function (x) { return x.direct; });
        var hookFresh = fresh.filter(function (x) { return !x.direct; });
        var tempFresh = hookFresh.filter(function (x) { return x.ephemeral; });
        var keptFresh = hookFresh.filter(function (x) { return !x.ephemeral; });
        if (directFresh.length) {
          toast("接口直读：" + directFresh.map(function (x) { return x.agentId; }).join("、")
            + "（在你的页面里请求了额度接口，不是旧样本）");
        }
        if (keptFresh.length) {
          toast("活体读取：" + keptFresh.map(function (x) { return x.agentId; }).join("、") + "（页面刚重新请求过）");
        }
        if (tempFresh.length) {
          // 钩子已解除的平台由同步临时装一次：必须说清楚，否则用户会以为扩展又偷偷常驻了。
          toast("活体读取：" + tempFresh.map(function (x) { return x.agentId; }).join("、")
            + "（临时装钩子，读完已注销）");
        }
        if (staleRefresh.length) {
          var errs = staleRefresh.map(function (x) { return x.refreshError; }).filter(Boolean);
          toast("刷新失败，用的是样本：" + staleRefresh.map(function (x) {
            return x.agentId + " " + hm(x.sampleAt);
          }).join("、") + (errs.length ? "。" + errs.join("；")
            : "。后台页可能没登录，或用量接口没被触发"));
        }
        if (hooked.length) {
          toast("这些平台本次没有抓活数据，读的是既有样本：" + hooked.map(function (x) {
            return x.agentId + " " + hm(x.sampleAt);
          }).join("、") + "。可以点「刷新余额」单独重试");
        }

        if (r.message) toast("另有平台没同步成功：" + r.message);
        Store.load().then(function (d) { doc = d; render(); });
      } else toast((r && (r.message || r.reason)) || "同步失败");
    });
  };

  /* ---------- 授权面板 ---------- */

  // 浏览器自己关闭（Esc、返回手势、closedby 点遮罩）时，把内部状态同步回来
  authDlg.addEventListener("close", function () {
    authOpen = false; authView = null; render();
  });
  // closedby 兜底：不支持的浏览器里自己判断"按下与抬起都落在遮罩上"
  if (typeof HTMLDialogElement === "undefined" || !("closedBy" in HTMLDialogElement.prototype)) {
    var pressedOutside = false, outsideDialog = function (e) {
      var r = authDlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    authDlg.addEventListener("pointerdown", function (e) { pressedOutside = outsideDialog(e); });
    authDlg.addEventListener("pointerup", function (e) {
      if (pressedOutside && outsideDialog(e)) authDlg.close();
    });
  }

  $("#btnAuth").onclick = function () {
    authOpen = true; authView = null; renderAuth();
    if (!IS_EXT) toast("预览模式：可以填地址，但授权与抓取需要装成扩展");
  };
  $("#closeAuth").onclick = function () { authDlg.close(); };

  $("#authBody").addEventListener("click", function (e) {
    var t = e.target.closest("[data-act]"); if (!t) return;
    var act = t.getAttribute("data-act"), id = t.getAttribute("data-id");
    if (act === "backauth") { authView = null; renderAuth(); return; }
    if (act === "diag") { authView = "__diag__"; renderAuth(); return; }
    if (act === "caps") { authView = id; renderAuth(); return; }
    if (act === "paste") { authView = "__paste__:" + id; renderAuth(); return; }
    if (act === "captoggle") {
      var ck = t.getAttribute("data-key");
      capOpen[ck] = !capOpen[ck];
      renderAuth();
      return;
    }
    if (act === "capexport") {
      var one = capByKey(t.getAttribute("data-key"));
      if (!one) { toast("这条样本已经不在了（可能被新样本淘汰）"); return; }
      download("credit-capture-" + (authView || "agent") + "-" + Date.now() + ".json",
        JSON.stringify(one, null, 2));
      toast("已导出这一条样本。里面是平台响应体，可能带账号标识，分享前请先脱敏");
      return;
    }
    if (act === "cancelauth") {
      var ca = doc.agents[id];
      if (!ca || !ca.authPending) { toast("当前没有进行中的授权等待"); return; }
      chrome.runtime.sendMessage({ type: "UNREGISTER", origin: ca.origin }, function () {
        void chrome.runtime.lastError;
        // 后台的 UNREGISTER 已清 authPending；UI 侧再落一条结果，让状态行说明
        // 是"人取消的"而不是"莫名超时"——两种结局给用户的下一步提示完全不同。
        commit(function (f) {
          var ag = f.agents[id];
          if (!ag) return;
          ag.authPending = null;
          ag.authResult = {
            at: new Date().toISOString(), ok: false, reason: "cancelled",
            message: "你手动取消了这次授权等待，钩子已解除。"
          };
        });
        // commit 只改数据不重绘：后台虽会写存储触发 onChanged 回流，但那是异步的，
        // 这里先显式画一次，按钮立刻消失，不让用户以为没点上。
        renderAuth();
        toast("已取消等待，钩子已解除。之后可以「粘贴样本」，或随时重新点「授权」");
      });
      return;
    }
    if (act === "unhook") {
      var uo = doc.agents[id] && doc.agents[id].origin;
      if (!uo) { toast("还没授权过，没有钩子可解除"); return; }
      chrome.runtime.sendMessage({ type: "UNREGISTER", origin: uo }, function (r) {
        if (chrome.runtime.lastError) { toast("后台没响应：" + chrome.runtime.lastError.message); return; }
        toast("已解除钩子：" + uo + " 不再被截获。再要活数据点「刷新余额」（临时装钩子），或「粘贴样本」");
      });
      return;
    }
    if (act === "pastesave") {
      var pu = ($("#pasteUrl") || {}).value || "", pb = ($("#pasteBody") || {}).value || "";
      pu = pu.trim();
      if (!pu || !pb.trim()) { toast("接口地址和响应体都要填"); return; }
      chrome.runtime.sendMessage({ type: "PASTE_CAPTURE", agentId: id, url: pu, body: pb }, function (r) {
        if (chrome.runtime.lastError) { toast("后台没响应：" + chrome.runtime.lastError.message); return; }
        if (r && r.ok && r.stored) {
          toast(r.upgraded ? "样本已更新：之前截断的旧样本换成了完整响应，「立即同步」开始认这个平台"
            : (r.replaced ? "样本已更新（内容和上次相同，记录时间已刷新），「立即同步」开始认这个平台"
            : "样本已存（打分 " + r.score + "），「立即同步」开始认这个平台"));
          authView = id; renderAuth();
        } else if (r && r.ok) {
          toast("没存：" + (r.reason === "平台未登记"
            ? "这个平台没有登记在册，样本不知道该记给谁"
            : r.reason === "origin 未授权"
            ? "这个域名和该平台已授权的域名对不上"
            : "打分太低，看起来不像积分接口"));
        } else {
          toast("存样本失败：" + ((r && (r.error || r.reason)) || "未知错误"));
        }
      });
      return;
    }
    if (act === "toggleagent") { toggleAgent(id); return; }
    if (act === "auth") { doAuthorize(id); return; }
    if (act === "reauth") { refreshAgent(id); return; }
  });

  /**
   * 平台开关。
   *
   * 乐观更新：先在内存里改、立刻重画，再让后台落盘。开关是即时反馈的控件，
   * 等一个 round-trip 才动会显得"没点上"。
   *
   * 但"关掉"这件事必须交给后台：拆钩子（unregisterContentScripts）UI 做不到，
   * 而只改 enabled 不拆钩子会留下最糟的状态 —— 界面上看不见这个平台了，
   * 用户正常访问它时脚本照样注入、照样采样本。
   */
  function toggleAgent(id) {
    var st = doc.agents[id];
    if (!st) return;
    var name = (AG.byId(id) || {}).name || id;
    var on = st.enabled === false;   // 目标状态：当前是关的，那这次就是打开

    commit(function (f) {
      var a = f.agents[id];
      if (!a) return;
      a.enabled = on;
      if (!on) { a.hookActive = false; a.authPending = null; }
    });
    // 卡片、图例、日历格子、授权弹窗里的这一行都要跟着变
    render();

    if (!IS_EXT) { toast(on ? "已打开（预览模式不会真的抓取）" : "已关闭"); return; }

    chrome.runtime.sendMessage({ type: "SET_ENABLED", agentId: id, enabled: on }, function (r) {
      if (chrome.runtime.lastError) { toast("后台没响应：" + chrome.runtime.lastError.message); return; }
      if (!r || r.ok === false) { toast("开关没生效：" + ((r && r.error) || "未知错误")); return; }
      if (on) {
        var s = r.sync;
        if (s && s.ok) {
          var n = (s.added || 0) + (s.updated || 0);
          toast(n ? "已打开 " + name + "，用本机样本重算回 " + n + " 笔"
                  : "已打开 " + name + "，现有数据没有变化");
        } else if (s && s.message) {
          // 有样本但算不出来（多半是 adapter 还没写）：说清断在哪，别让人以为开关坏了
          toast("已打开 " + name + "，但没能算进日历：" + s.message);
        } else if (r.needAuth) {
          toast("已打开 " + name + "。还没授权，点这一行的「授权」取一次数据");
        } else {
          toast("已打开 " + name + "。还没有可用样本，点「刷新余额」取一次");
        }
      } else {
        toast(r.unregistered
          ? "已关闭 " + name + "：常驻钩子一起卸了，之后不再注入、不再采集"
          : "已关闭 " + name);
      }
      render();
    });
  }

  /**
   * 刷新期间置灰「刷新余额」。后台有互斥（repeated click 会被拒），但按钮不 disable
   * 的话用户只会觉得"点了没反应"；而且连点正是踩坏探针/hookActive 的入口。
   * 回调里必须先复原再处理结果：失败分支可能直接 return，不会走到重绘。
   */
  function busyReauth(id, on) {
    $$('[data-act="reauth"][data-id="' + id + '"]').forEach(function (b) {
      b.disabled = !!on;
      b.textContent = on ? "刷新中…" : "刷新余额";
    });
  }
  /** 卡片上的刷新按钮只有图标，忙碌时换成「…」；重绘后自然回到 ↻。 */
  function busyCard(id, on) {
    $$('[data-act="refresh"][data-id="' + id + '"]').forEach(function (b) {
      b.disabled = !!on;
      b.textContent = on ? "…" : "↻";
    });
  }

  /**
   * 「刷新余额」的唯一实现：卡片按钮和授权面板共用，区别只在面板会先校验输入框。
   * 直读平台在页面内发一次只读请求；其余平台若钩子已解除，则临时装钩子、读完立刻注销。
   */
  function refreshAgent(id) {
    if (!IS_EXT) { toast("预览模式不能刷新余额，装成扩展后可用"); return; }
    var ag = AG.byId(id), st = doc.agents[id];
    if (!ag || !st) return;
    var isDirect = !!ag.direct;
    /* 钩子已解除的平台，点「刷新余额」只能临时装一次：
     * 开隐藏页 → 等响应 → 关页 → 立刻注销。装钩子这件事有风险，所以只在用户
     * 亲手点这一下时发生，绝不自动、也不留在页面上。
     * 直读平台没有钩子，直接页面内请求，不存在这个风险窗口。 */
    var ephemeral = !isDirect && !st.hookActive;
    if (ephemeral) toast("该平台钩子已解除，这次只临时装一下：开页 → 截一次 → 立刻注销（隐藏页失败会自动改用可见页重试，可能抢一次焦点）");
    if (isDirect) toast("正在你的 Qoder 页面里刷新余额…");
    // 刷新期间把按钮禁掉：后台有互斥，但用户看不出「为什么第二次没反应」，
    // 而连点本身会踩坏探针和 hookActive（见 background 里 refreshing 的注释）。
    busyReauth(id, true); busyCard(id, true);
    chrome.runtime.sendMessage({ type: "REFRESH_CAPTURES", agentId: id, ephemeral: ephemeral }, function (r) {
      busyReauth(id, false); busyCard(id, false);
      if (chrome.runtime.lastError) { toast("后台没响应：" + chrome.runtime.lastError.message); return; }
      if (!r) { toast("后台没回话"); return; }
      if (r.busy) { toast(r.error || "上一次刷新还没结束"); return; }
      if (r.ok) {
        if (r.mode === "hidden-send" && r.fallback && r.fallback.ok) {
          // v0.3.18：代发优先平台的常规成功路径——隐藏页里直接读，不等页面自己发。
          // 必须说出来，不然用户会以为数字是从页面缓存里读的。
          toast("已在后台页面里直接读取余额（HTTP " + r.fallback.status + "，"
            + (r.fallback.bytes || 0) + " 字节"
            + (r.fallback.duplicate ? "，和上次逐字节相同，数字没变" : "") + "）");
        } else if (r.fallback && r.fallback.ok) {
          // v0.3.14：页面自己一次额度接口都没发，扩展在页面上下文里代发成功。
          // 这件事必须说出来——不然用户会以为数字是从页面缓存里读的。
          toast("页面这次没自己请求额度接口，扩展在你的页面里代发了一次（HTTP "
            + r.fallback.status + "，"
            + (r.fallback.duplicate ? "和上次逐字节相同，余额没变" : "已存为新样本") + "）");
        } else if (isDirect) {
          toast(r.changed ? "已读取最新余额（有更新）" : "已读取最新余额（和上次一样，数字没变）");
        } else {
          toast(r.changed
            ? (ephemeral ? "已截到新响应，钩子已注销" : "已截到新响应")
            : (r.upgraded ? "后台页有响应：之前截断的旧样本已替换为完整响应"
            : "后台页有响应，但内容和上次一样（数字确实没变）"));
        }
        // 截获之后后台已经顺手对该平台跑了一次同步，把批次变化说出来，
        // 否则用户只知道"截到了"，不知道日历到底动没动。
        var s = r.sync;
        if (s && s.ok) {
          // 「数字无变化」这句话得说准：以前只比 added/updated，于是"平台把花完的批次
          // 摘掉了、余额其实降了 131"这种最需要说清楚的情况，反而报成"没变"。
          // 现在把 closed/reopened 一起算进结论，并且明说到底剔掉了多少笔。
          var bits = "新增 " + s.added + "/更新 " + s.updated;
          if (s.conflicts) bits += "，" + s.conflicts + " 笔待裁决";
          if (s.closed) bits += "，" + s.closed + " 笔后台已不再返回（不计入余额）";
          if (s.reopened) bits += "，" + s.reopened + " 笔重新计入";
          if (!s.added && !s.updated && !s.conflicts && !s.closed && !s.reopened) {
            bits += "（数字无变化）";
          }
          toast("日历已更新：" + id + " " + bits);
        } else if (s) {
          toast("样本读到了，但没能算进日历：" + (s.message || s.reason));
        }
      } else {
        // 失败时不许只说"没读到"：探针已经把断点定位出来了，直接讲人话
        toast(r.error || r.diagnosis || "没读到数据");
        var p = r.probe;
        if (p && p.mode === "direct") {
          toast("诊断：接口 " + (p.endpoint || "?") + " · HTTP " + (p.httpStatus || "无")
            + " · 响应 " + (p.bodyBytes || 0) + " 字节"
            + " · 开页尝试 " + (p.attempts || []).map(function (x) {
                return (x.visible ? "可见页" : "隐藏页") + "/" + (x.tabStatus || "?");
              }).join("，")
            + "。点「读取诊断」看完整记录");
        } else if (p) {
          toast("诊断细节：钩子" + (p.hookAt ? "已注入" : "没注入")
            + " · 页面发出 " + p.responses + " 个响应"
            + " · 像积分接口的 " + p.candidates + " 个"
            + " · 入库 " + p.stored + " · 判重 " + p.dups
            + " · 尝试了 " + p.attempts.length + " 次（" +
            p.attempts.map(function (x) { return (x.visible ? "可见页" : "隐藏页") + "/" + (x.tabStatus || "?"); }).join("，") + "）"
            + "。点「截获诊断」看完整记录");
        }
        if (r.tabLeftOpen) {
          toast(isDirect || r.needLogin
            ? "登录页给你留在前台了：登录后回来再点「刷新余额」"
            : "那个标签页给你留着没关（钩子已注销），看一眼它是登录态还是空页面");
        }
      }
      Store.load().then(function (d) { doc = d; renderAuth(); render(); });
    });
  }

  function doAuthorize(id) {
    // 地址由 AGENTS 预置、面板内只读。这里以存储里的配置为准，不再从 DOM 读值，
    // 免得以后有人把 readonly 去掉，又把任意地址带进权限申请与钩子注册。
    var url = ((doc.agents[id] || {}).consoleUrl || "").trim();
    if (!url) { toast("这个平台没有预置后台地址，请更新扩展配置"); return; }
    var origin;
    try {
      var u = new URL(url);
      if (u.protocol !== "https:") { toast("只支持 https 地址"); return; }
      origin = u.origin;
    } catch (e) { toast("地址格式不对，要贴完整的 https 链接"); return; }

    // 直读平台的域名不能被别家借去装钩子；同一域名也不能归两家（会串账）。
    var bad = AG.originConflict(id, origin, doc.agents);
    if (bad) { toast(bad); return; }

    if (!IS_EXT) { commit(function (f) { if (f.agents[id]) f.agents[id].consoleUrl = url; }); toast("预览模式：地址已记下，授权需装成扩展"); return; }

    var pattern = origin + "/*";

    // 先看权限是不是已经有了：手动在浏览器设置里给过、或上次授权过，
    // 这种情况再去 request 反而可能拿到 false（重复请求会被静默拒）。
    chrome.permissions.contains({ origins: [pattern] }, function (already) {
      if (chrome.runtime.lastError) {
        failAuth(id, "contains 调用失败：" + chrome.runtime.lastError.message);
        return;
      }
      if (already) { openAndHook(id, origin, url); return; }

      chrome.permissions.request({ origins: [pattern] }, function (granted) {
        // lastError 必须读出来：不读它就分不清「用户点了拒绝」「不是用户手势」
        // 「Opera 压根没弹窗」这三种情况，而它们的解法完全不同。
        var err = chrome.runtime.lastError;
        if (granted) { openAndHook(id, origin, url); return; }
        failAuth(id, err
          ? "权限请求被拒：" + err.message
          : "权限请求返回未授予，但没有报错信息 —— 多半是浏览器根本没弹授权窗。"
            + "点「权限自检」看详情，或按自检页里的手动授权办法来。");
      });
    });
  }

  function openAndHook(id, origin, url) {
    chrome.runtime.sendMessage({ type: "REGISTER_AND_OPEN", agentId: id, origin: origin, url: url },
      function (r) {
        if (chrome.runtime.lastError) {
          failAuth(id, "后台没响应：" + chrome.runtime.lastError.message);
          return;
        }
        if (!r || !r.ok) { failAuth(id, "注入失败：" + ((r && r.error) || "未知错误")); return; }
        // 后台已经把 consoleUrl / origin / authPending 写进存储了。
        // 这里不能再 persist() 本地旧 doc，否则会用旧快照把刚写下的授权等待状态覆盖掉。
        toast(r.worldAware
          ? "已打开后台页。请在里面登录，登录后会自动读取并写入日历，不用再点「刷新余额」"
          : "已打开，但本浏览器不支持注入到页面上下文，只能读 DOM（样本可能截不到）");
        Store.load().then(function (d) { doc = d; renderAuth(); render(); });
      });
  }

  function failAuth(id, msg) {
    commit(function (f) { if (f.agents[id]) f.agents[id].lastError = msg; });
    toast(msg);
    renderAuth();
  }

  $("#expCap").onclick = function () {
    if (!(doc.captures || []).length) { toast("还没有捕获样本"); return; }
    download("credit-captures-" + N.ymd(new Date()) + ".json", JSON.stringify({
      exportedAt: new Date().toISOString(),
      note: "请求头只保留名字、不含值；bodyPreview 是平台原始响应，可能包含账号标识（如 Uin / payerUin / ResourceId），请勿上传到公开仓库或直接发给他人。",
      agents: doc.agents, captures: doc.captures
    }, null, 2));
    toast("样本已导出：含响应体，可能带账号标识；分享前先脱敏，别传到公开仓库");
  };
  $("#expDoc").onclick = function () {
    download("credit-calendar-" + N.ymd(new Date()) + ".json", JSON.stringify(doc, null, 2));
    toast("全部数据已导出：包含捕获样本，可能带账号标识；别上传到公开仓库");
  };

  setInterval(refreshTimeViews, 60000);
  boot();
})();
