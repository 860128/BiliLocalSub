(() => {
  "use strict";

  const PANEL_ID = "bili-local-sub-panel";
  const POLL_INTERVAL_MS = 1000;

  const state = {
    bvid: "",
    cid: "",
    aid: "",
    title: "",
    page: 1,
    videoKey: "",
    serverOnline: false,
    serverGpu: "",
    officialTracks: [],
    subtitles: [],
    translations: [],
    viewMode: "orig", // "orig" | "bilingual" | "zh"
    isTranslating: false,
    sourceLabel: "",
    followPlayback: true,
    followIndex: -1,
    searchQuery: "",
    isTranscribing: false,
    pollTimer: null,
    activeJobId: null,
    collapsed: false,
    selectedLang: "auto",
  };

  let ui = null;
  let lastUrlKey = "";
  let themeObserver = null;
  let toastTimer = null;

  // -------------------------------------------------------------------------
  // Background Messaging
  // -------------------------------------------------------------------------
  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false, error: "无响应" });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: e?.message || String(e) });
      }
    });
  }

  // -------------------------------------------------------------------------
  // URL / Time / Format Helpers
  // -------------------------------------------------------------------------
  function getBvid() {
    if (location.pathname.startsWith("/list/watchlater")) {
      return new URLSearchParams(location.search).get("bvid")?.trim() || "";
    }
    const m = location.pathname.match(/^\/video\/([^/?]+)/);
    return m?.[1] || "";
  }

  function getPageNum() {
    const p = Number.parseInt(new URLSearchParams(location.search).get("p") || "1", 10);
    return Number.isInteger(p) && p > 0 ? p : 1;
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
    }
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatSrtTime(sec) {
    const msTotal = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(msTotal / 3600000);
    const m = Math.floor((msTotal % 3600000) / 60000);
    const s = Math.floor((msTotal % 60000) / 1000);
    const ms = msTotal % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
  }

  function buildSrt(subs) {
    return subs
      .map((item, idx) => {
        const from = formatSrtTime(item.from);
        const to = formatSrtTime(item.to > item.from ? item.to : item.from + 2);
        return `${idx + 1}\n${from} --> ${to}\n${item.content}`;
      })
      .join("\n\n");
  }

  function sanitizeFilename(name) {
    return String(name || "bilibili_subtitle").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);
  }

  function showToast(text, isError = false) {
    if (!ui) return;
    ui.toast.textContent = text;
    ui.toast.style.color = isError ? "var(--bls-err)" : "var(--bls-ok)";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (ui) ui.toast.textContent = "";
    }, 2600);
  }

  function isDarkMode() {
    const html = document.documentElement;
    const body = document.body;
    if (
      html.classList.contains("dark") ||
      html.classList.contains("night-mode") ||
      html.classList.contains("theme-dark") ||
      html.getAttribute("data-theme") === "dark" ||
      body?.getAttribute("data-theme") === "dark"
    ) {
      return true;
    }
    if (document.querySelector(".darkreader") || document.querySelector("[data-darkreader-inline-color]")) {
      return true;
    }
    return false;
  }

  function applyTheme() {
    if (!ui?.panel) return;
    ui.panel.classList.toggle("bls-dark", isDarkMode());
  }

  // -------------------------------------------------------------------------
  // Bilibili API (Official / AI Subtitles + Pure Audio URL)
  // -------------------------------------------------------------------------
  async function fetchVideoInfo(bvid, page) {
    const params = new URLSearchParams({ bvid, p: String(page) });
    const resp = await fetch(`https://api.bilibili.com/x/web-interface/view?${params}`, {
      credentials: "include",
    });
    if (!resp.ok) throw new Error("获取视频信息失败");
    const json = await resp.json();
    if (json.code !== 0 || !json.data) throw new Error(json.message || "视频信息接口错误");

    const data = json.data;
    let cid = data.cid;
    let title = data.title || bvid;
    if (Array.isArray(data.pages) && data.pages.length > 0) {
      const pInfo = data.pages.find((p) => Number(p.page) === page) || data.pages[page - 1];
      if (pInfo) {
        cid = pInfo.cid;
        if (data.pages.length > 1 && pInfo.part) {
          title = `${data.title} - P${page} ${pInfo.part}`;
        }
      }
    }
    return {
      aid: String(data.aid),
      cid: String(cid),
      title,
      viewSubtitles: data.subtitle?.list || [],
    };
  }

  async function fetchSubtitleTracks(aid, cid, viewSubtitles) {
    const params = new URLSearchParams({ aid, cid });
    const resp = await fetch(`https://api.bilibili.com/x/player/wbi/v2?${params}`, {
      credentials: "include",
    });
    if (!resp.ok) throw new Error("获取字幕列表失败");
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.message || "字幕列表接口错误");
    const list = json.data?.subtitle?.subtitles || [];
    if (!Array.isArray(list) || list.length === 0) return [];

    const hintMap = new Map();
    for (const h of viewSubtitles || []) {
      if (h.lan) hintMap.set(h.lan, h);
    }

    return list
      .map((s) => {
        const hint = hintMap.get(s.lan);
        const url = String(s.subtitle_url || "").trim();
        const isAi =
          Number(s.type) === 1 ||
          Number(s.ai_type) > 0 ||
          Number(s.ai_status) > 0 ||
          String(s.lan || "").toLowerCase().startsWith("ai-") ||
          url.includes("aisubtitle") ||
          (hint && Number(hint.type) === 1);
        return {
          ...s,
          isAi: Boolean(isAi),
          label: `${s.lan_doc || s.lan || "字幕"}（${isAi ? "AI" : "官方"}）`,
        };
      })
      .sort((a, b) => {
        if (a.isAi !== b.isAi) return a.isAi ? 1 : -1;
        if (a.lan === "zh-CN") return -1;
        if (b.lan === "zh-CN") return 1;
        return 0;
      });
  }

  async function fetchSubtitleBody(subtitleUrl) {
    let url = String(subtitleUrl || "").trim();
    if (!url) return [];
    if (url.startsWith("//")) url = "https:" + url;
    const resp = await fetch(url, { credentials: "omit" });
    if (!resp.ok) throw new Error("字幕内容下载失败");
    const json = await resp.json();
    const body = Array.isArray(json.body) ? json.body : [];
    return body
      .map((item) => ({
        from: Number(item.from) || 0,
        to: Number(item.to) || Number(item.from) || 0,
        content: String(item.content || "").trim(),
      }))
      .filter((item) => item.content);
  }

  async function fetchAudioUrl(bvid, cid) {
    try {
      const params = new URLSearchParams({ bvid, cid, qn: "64", fnval: "16" });
      const resp = await fetch(`https://api.bilibili.com/x/player/playurl?${params}`, {
        credentials: "include",
      });
      if (!resp.ok) return "";
      const json = await resp.json();
      const dashAudios = json?.data?.dash?.audio;
      if (Array.isArray(dashAudios) && dashAudios.length > 0) {
        dashAudios.sort((a, b) => (a.bandwidth || 1e12) - (b.bandwidth || 1e12));
        return dashAudios[0].baseUrl || dashAudios[0].base_url || "";
      }
      return json?.data?.durl?.[0]?.url || "";
    } catch {
      return "";
    }
  }

  // -------------------------------------------------------------------------
  // UI Construction
  // -------------------------------------------------------------------------
  function findAnchor() {
    const danmuku = document.getElementById("danmukuBox");
    if (danmuku) return danmuku;
    if (document.readyState === "complete") {
      return document.querySelector(".right-container-inner") || document.getElementById("v_upinfo");
    }
    return null;
  }

  function isPageHydrating() {
    return Boolean(document.querySelector("[data-server-rendered]"));
  }

  function createPanel() {
    const existing = document.getElementById(PANEL_ID);
    if (existing) existing.remove();

    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="bls-header" title="点击展开 / 收起">
        <div class="bls-header-left">
          <span class="bls-title">字幕助手 · 本地显卡版</span>
          <span class="bls-status-pill" id="bls-status-pill">
            <span class="bls-status-dot"></span>
            <span id="bls-status-text">检测引擎...</span>
          </span>
        </div>
        <span class="bls-toggle-arrow">▼</span>
      </div>
      <div class="bls-body">
        <div class="bls-toolbar">
          <select class="bls-select" id="bls-track-select" title="选择字幕来源">
            <option value="">无可用字幕</option>
          </select>
          <select class="bls-select" id="bls-lang-select" title="本地识别语言" style="max-width:74px">
            <option value="auto">自动</option>
            <option value="zh">中文</option>
            <option value="ja">日语</option>
            <option value="en">英语</option>
            <option value="yue">粤语</option>
          </select>
          <button class="bls-btn bls-btn-primary" id="bls-asr-btn" type="button">🚀 本地显卡识别</button>
        </div>
        <div class="bls-error" id="bls-error" style="display:none"></div>
        <div class="bls-progress-wrap" id="bls-progress-wrap">
          <div class="bls-progress-label">
            <span id="bls-progress-stage">准备中...</span>
            <span id="bls-progress-pct">0%</span>
          </div>
          <div class="bls-progress-bar">
            <div class="bls-progress-fill" id="bls-progress-fill"></div>
          </div>
        </div>
        <div class="bls-subbar">
          <input type="text" class="bls-search" id="bls-search" placeholder="搜索字幕关键词（含译文）..." />
          <button class="bls-btn" id="bls-translate-btn" type="button" title="零 Token 一键将当前字幕译成中文" disabled>🌐 译成中文</button>
          <button class="bls-btn bls-btn-active" id="bls-follow-btn" type="button" title="播放时自动高亮并滚动到当前句">跟随</button>
        </div>
        <div class="bls-meta">
          <span id="bls-meta-source">等待加载...</span>
          <div class="bls-view-modes" id="bls-view-modes" style="display:none">
            <button class="bls-view-btn" data-mode="orig" type="button">原文</button>
            <button class="bls-view-btn active" data-mode="bilingual" type="button">双语</button>
            <button class="bls-view-btn" data-mode="zh" type="button">仅中文</button>
          </div>
          <span id="bls-meta-count">0 行</span>
        </div>
        <div class="bls-list" id="bls-list"></div>
        <div class="bls-actions">
          <button class="bls-btn" id="bls-copy-plain" type="button" disabled>复制纯文本</button>
          <button class="bls-btn" id="bls-copy-ts" type="button" disabled>复制时间轴</button>
          <button class="bls-btn" id="bls-export-srt" type="button" disabled>导出 SRT</button>
          <span class="bls-toast" id="bls-toast"></span>
        </div>
      </div>
    `;

    const anchor = findAnchor();
    if (!anchor) return null;
    if (anchor.id === "danmukuBox" || anchor.id === "v_upinfo") {
      anchor.parentNode.insertBefore(panel, anchor);
    } else {
      anchor.insertBefore(panel, anchor.firstChild);
    }

    ui = {
      panel,
      header: panel.querySelector(".bls-header"),
      statusPill: panel.querySelector("#bls-status-pill"),
      statusText: panel.querySelector("#bls-status-text"),
      trackSelect: panel.querySelector("#bls-track-select"),
      langSelect: panel.querySelector("#bls-lang-select"),
      asrBtn: panel.querySelector("#bls-asr-btn"),
      errorBox: panel.querySelector("#bls-error"),
      progressWrap: panel.querySelector("#bls-progress-wrap"),
      progressStage: panel.querySelector("#bls-progress-stage"),
      progressPct: panel.querySelector("#bls-progress-pct"),
      progressFill: panel.querySelector("#bls-progress-fill"),
      search: panel.querySelector("#bls-search"),
      translateBtn: panel.querySelector("#bls-translate-btn"),
      viewModes: panel.querySelector("#bls-view-modes"),
      followBtn: panel.querySelector("#bls-follow-btn"),
      metaSource: panel.querySelector("#bls-meta-source"),
      metaCount: panel.querySelector("#bls-meta-count"),
      list: panel.querySelector("#bls-list"),
      copyPlain: panel.querySelector("#bls-copy-plain"),
      copyTs: panel.querySelector("#bls-copy-ts"),
      exportSrt: panel.querySelector("#bls-export-srt"),
      toast: panel.querySelector("#bls-toast"),
    };

    // Load saved preferences
    chrome.storage?.local?.get(["collapsed", "selectedLang", "followPlayback"], (res) => {
      if (!ui) return;
      if (typeof res.collapsed === "boolean") {
        state.collapsed = res.collapsed;
        ui.panel.classList.toggle("bls-collapsed", state.collapsed);
      }
      if (res.selectedLang) {
        state.selectedLang = res.selectedLang;
        ui.langSelect.value = state.selectedLang;
      }
      if (typeof res.followPlayback === "boolean") {
        state.followPlayback = res.followPlayback;
        ui.followBtn.classList.toggle("bls-btn-active", state.followPlayback);
      }
    });

    ui.header.addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      ui.panel.classList.toggle("bls-collapsed", state.collapsed);
      chrome.storage?.local?.set({ collapsed: state.collapsed });
    });

    ui.langSelect.addEventListener("change", () => {
      state.selectedLang = ui.langSelect.value;
      chrome.storage?.local?.set({ selectedLang: state.selectedLang });
    });

    ui.trackSelect.addEventListener("change", async () => {
      const val = ui.trackSelect.value;
      if (!val) return;
      if (val === "__local_cache__") {
        await checkAndLoadLocalCache(false);
        return;
      }
      const idx = Number(val);
      const track = state.officialTracks[idx];
      if (!track) return;
      try {
        setError("");
        const subs = await fetchSubtitleBody(track.subtitle_url);
        state.subtitles = subs;
        resetTranslations();
        state.sourceLabel = track.label;
        renderSubtitles();
      } catch (e) {
        setError(`加载字幕失败: ${e.message}`);
      }
    });

    ui.asrBtn.addEventListener("click", () => {
      startLocalTranscription(state.subtitles.length > 0 && state.sourceLabel.startsWith("本地"));
    });

    ui.translateBtn.addEventListener("click", () => {
      translateCurrentSubtitles();
    });

    ui.viewModes.querySelectorAll(".bls-view-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.mode;
        if (!mode) return;
        state.viewMode = mode;
        updateViewModeUI();
        renderSubtitles();
      });
    });

    ui.search.addEventListener("input", () => {
      state.searchQuery = ui.search.value.trim().toLowerCase();
      renderSubtitles();
    });

    ui.followBtn.addEventListener("click", () => {
      state.followPlayback = !state.followPlayback;
      ui.followBtn.classList.toggle("bls-btn-active", state.followPlayback);
      chrome.storage?.local?.set({ followPlayback: state.followPlayback });
    });

    ui.copyPlain.addEventListener("click", async () => {
      const text = state.subtitles.map((s, idx) => getExportLineText(s, idx)).join("\n");
      await copyText(text, `已复制纯文本（${text.length} 字）`);
    });

    ui.copyTs.addEventListener("click", async () => {
      const text = state.subtitles
        .map((s, idx) => `[${formatTime(s.from)}] ${getExportLineText(s, idx).replace(/\n/g, " / ")}`)
        .join("\n");
      await copyText(text, `已复制带时间轴（${state.subtitles.length} 行）`);
    });

    ui.exportSrt.addEventListener("click", () => {
      const exportItems = state.subtitles.map((s, idx) => ({
        from: s.from,
        to: s.to,
        content: getExportLineText(s, idx),
      }));
      const srt = buildSrt(exportItems);
      const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      const modeSuffix = state.viewMode === "bilingual" ? "_双语" : state.viewMode === "zh" ? "_中文" : "";
      a.download = `${sanitizeFilename(state.title)}_${state.bvid}${modeSuffix}.srt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("已导出 SRT 字幕");
    });

    applyTheme();
    if (themeObserver) themeObserver.disconnect();
    themeObserver = new MutationObserver(() => applyTheme());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });

    return ui;
  }

  async function copyText(text, okMsg) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(okMsg);
    }
  }

  function setError(msg) {
    if (!ui) return;
    if (msg) {
      ui.errorBox.textContent = msg;
      ui.errorBox.style.display = "block";
    } else {
      ui.errorBox.textContent = "";
      ui.errorBox.style.display = "none";
    }
  }

  function setProgress(visible, stage = "", pct = 0) {
    if (!ui) return;
    ui.progressWrap.classList.toggle("visible", visible);
    if (visible) {
      ui.progressStage.textContent = stage;
      const safe = Math.max(0, Math.min(100, Math.round(pct)));
      ui.progressPct.textContent = `${safe}%`;
      ui.progressFill.style.width = `${safe}%`;
    }
  }

  function updateServerBadge(online, gpu = "") {
    state.serverOnline = online;
    state.serverGpu = gpu;
    if (!ui) return;
    ui.statusPill.classList.toggle("online", online);
    if (online) {
      const shortGpu = gpu.replace(/NVIDIA GeForce\s*/i, "").replace(/Laptop GPU/i, "").trim() || "GPU";
      ui.statusText.textContent = `引擎在线 · ${shortGpu}`;
      ui.statusPill.title = `本地识别引擎已连接 (${gpu})`;
    } else {
      ui.statusText.textContent = "本地引擎未启动";
      ui.statusPill.title = "双击运行 BiliLocalSub\\server\\start_server.bat 即可开启本地显卡识别";
    }
  }

  function updateTrackSelect(selectedValue = "", hasLocalCache = false) {
    if (!ui) return;
    const sel = ui.trackSelect;
    sel.innerHTML = "";
    if (state.officialTracks.length === 0 && !hasLocalCache) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "无官方字幕";
      sel.appendChild(opt);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    state.officialTracks.forEach((t, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = t.label;
      sel.appendChild(opt);
    });
    if (hasLocalCache) {
      const opt = document.createElement("option");
      opt.value = "__local_cache__";
      opt.textContent = "本地显卡识别（缓存）";
      sel.appendChild(opt);
    }
    if (selectedValue !== "") sel.value = selectedValue;
  }

  function resetTranslations() {
    state.translations = [];
    state.viewMode = "orig";
    state.isTranslating = false;
    updateViewModeUI();
  }

  function updateViewModeUI() {
    if (!ui) return;
    const hasTrans = state.translations.length === state.subtitles.length && state.subtitles.length > 0;
    ui.viewModes.style.display = hasTrans ? "inline-flex" : "none";
    ui.viewModes.querySelectorAll(".bls-view-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === state.viewMode);
    });
    if (ui.translateBtn) {
      ui.translateBtn.textContent = state.isTranslating
        ? "翻译中..."
        : (hasTrans ? "🌐 重新翻译" : "🌐 译成中文");
    }
  }

  function getExportLineText(item, idx) {
    const orig = String(item?.content || "");
    const trans = String(state.translations[idx] || "").trim();
    if (state.viewMode === "zh" && trans) return trans;
    if (state.viewMode === "bilingual" && trans) return `${trans}\n${orig}`;
    return orig;
  }

  async function translateCurrentSubtitles() {
    if (state.isTranslating || state.subtitles.length === 0) return;
    setError("");
    state.isTranslating = true;
    const myKey = state.videoKey;
    const snapshotSubs = state.subtitles;
    const total = snapshotSubs.length;
    const BATCH_SIZE = 15;
    const results = new Array(total).fill("");

    ui.translateBtn.disabled = true;
    ui.translateBtn.textContent = "翻译中...";
    setProgress(true, `正在零 Token 翻译字幕 (0/${total})...`, 5);

    let lastEngine = "google";
    try {
      for (let start = 0; start < total; start += BATCH_SIZE) {
        if (state.videoKey !== myKey || state.subtitles !== snapshotSubs) return;
        const end = Math.min(start + BATCH_SIZE, total);
        const texts = snapshotSubs.slice(start, end).map((s) => s.content);
        const res = await sendBg({
          type: "TRANSLATE_BATCH",
          texts,
          targetLang: "zh-CN",
        });
        if (!res.ok) {
          throw new Error(res.error || "翻译接口请求失败");
        }
        const batchTrans = res.data?.translations || [];
        lastEngine = res.data?.engine || lastEngine;
        for (let i = 0; i < texts.length; i++) {
          results[start + i] = String(batchTrans[i] || texts[i]).trim();
        }
        const pct = Math.round((end / total) * 100);
        setProgress(true, `正在零 Token 翻译字幕 (${end}/${total})...`, pct);
      }

      if (state.videoKey !== myKey || state.subtitles !== snapshotSubs) return;
      state.translations = results;
      state.viewMode = "bilingual";
      state.isTranslating = false;
      setProgress(false);
      updateViewModeUI();
      renderSubtitles();
      showToast(`翻译完成 · 0 Token (${lastEngine === "google" ? "GTX" : "MyMemory"})`);
    } catch (e) {
      if (state.videoKey !== myKey) return;
      state.isTranslating = false;
      setProgress(false);
      updateViewModeUI();
      setError(`字幕翻译失败: ${e.message}`);
    } finally {
      if (ui?.translateBtn) {
        ui.translateBtn.disabled = state.subtitles.length === 0;
      }
    }
  }

  function renderSubtitles(emptyTitle = "", emptyDesc = "", showAsrCta = false) {
    if (!ui) return;
    const subs = state.subtitles || [];
    const hasSubs = subs.length > 0;
    const hasTrans = state.translations.length === subs.length && hasSubs;
    ui.copyPlain.disabled = !hasSubs;
    ui.copyTs.disabled = !hasSubs;
    ui.exportSrt.disabled = !hasSubs;
    ui.translateBtn.disabled = !hasSubs || state.isTranslating;
    updateViewModeUI();

    const query = state.searchQuery;
    const filtered = query
      ? subs
          .map((item, origIdx) => ({ item, origIdx }))
          .filter(({ item, origIdx }) => {
            const origHit = item.content.toLowerCase().includes(query);
            const transHit = hasTrans && String(state.translations[origIdx] || "").toLowerCase().includes(query);
            return origHit || transHit;
          })
      : subs.map((item, origIdx) => ({ item, origIdx }));

    ui.metaSource.textContent = state.sourceLabel || (hasSubs ? "已加载" : "暂无字幕");
    ui.metaCount.textContent = query ? `${filtered.length} / ${subs.length} 行` : `${subs.length} 行`;

    ui.list.innerHTML = "";
    if (!hasSubs) {
      const box = document.createElement("div");
      box.className = "bls-empty";
      const t = document.createElement("div");
      t.className = "bls-empty-title";
      t.textContent = emptyTitle || "本视频没有官方/AI字幕";
      const d = document.createElement("div");
      d.className = "bls-empty-desc";
      d.textContent = emptyDesc || "点下面按钮，用本地 RTX 显卡直接转写（0 Token，十几秒搞定）";
      box.appendChild(t);
      box.appendChild(d);
      if (showAsrCta) {
        const cta = document.createElement("button");
        cta.type = "button";
        cta.className = "bls-btn bls-btn-primary";
        cta.textContent = "🚀 立即本地显卡识别";
        cta.addEventListener("click", () => startLocalTranscription(false));
        box.appendChild(cta);
      }
      ui.list.appendChild(box);
      return;
    }

    if (filtered.length === 0) {
      const box = document.createElement("div");
      box.className = "bls-empty";
      box.textContent = `未找到包含 “${state.searchQuery}” 的字幕`;
      ui.list.appendChild(box);
      return;
    }

    const frag = document.createDocumentFragment();
    filtered.forEach(({ item, origIdx }) => {
      const row = document.createElement("div");
      row.className = "bls-row";
      row.dataset.index = String(origIdx);
      const time = document.createElement("span");
      time.className = "bls-time";
      time.textContent = formatTime(item.from);
      row.appendChild(time);

      const trans = hasTrans ? String(state.translations[origIdx] || "").trim() : "";
      if (hasTrans && state.viewMode === "bilingual" && trans) {
        const wrap = document.createElement("div");
        wrap.className = "bls-text-wrap";
        const tEl = document.createElement("span");
        tEl.className = "bls-text-trans";
        tEl.textContent = trans;
        const oEl = document.createElement("span");
        oEl.className = "bls-text-orig-sub";
        oEl.textContent = item.content;
        wrap.appendChild(tEl);
        wrap.appendChild(oEl);
        row.appendChild(wrap);
      } else if (hasTrans && state.viewMode === "zh" && trans) {
        const text = document.createElement("span");
        text.className = "bls-text";
        text.textContent = trans;
        row.appendChild(text);
      } else {
        const text = document.createElement("span");
        text.className = "bls-text";
        text.textContent = item.content;
        row.appendChild(text);
      }

      row.addEventListener("click", () => {
        const video = document.querySelector("video");
        if (video) {
          video.currentTime = item.from;
          video.play?.().catch(() => {});
        }
      });
      frag.appendChild(row);
    });
    ui.list.appendChild(frag);
    state.followIndex = -1;
  }

  // -------------------------------------------------------------------------
  // Core Flows
  // -------------------------------------------------------------------------
  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.activeJobId = null;
    state.isTranscribing = false;
    if (ui) {
      ui.asrBtn.disabled = false;
      ui.asrBtn.textContent = state.sourceLabel.startsWith("本地") ? "🔄 重新显卡识别" : "🚀 本地显卡识别";
    }
  }

  async function refreshHealth() {
    const res = await sendBg({ type: "HEALTH" });
    if (res.ok && res.data?.ok) {
      updateServerBadge(true, res.data.gpu || "GPU");
      return true;
    }
    updateServerBadge(false, "");
    return false;
  }

  async function checkAndLoadLocalCache(autoApplyIfEmpty = true) {
    if (!state.bvid || !state.cid) return false;
    const res = await sendBg({ type: "CHECK_CACHE", bvid: state.bvid, cid: state.cid });
    if (!res.ok || !res.data?.found) return false;
    if (autoApplyIfEmpty || !state.subtitles.length || state.officialTracks.length === 0) {
      state.subtitles = res.data.subtitles || [];
      resetTranslations();
      state.sourceLabel = `本地显卡识别（缓存 · ${res.data.elapsed_sec || "?"}s）`;
      updateTrackSelect("__local_cache__", true);
      renderSubtitles();
      if (ui) ui.asrBtn.textContent = "🔄 重新显卡识别";
    } else {
      updateTrackSelect(ui.trackSelect.value, true);
    }
    return true;
  }

  async function loadCurrentVideo() {
    const bvid = getBvid();
    const page = getPageNum();
    if (!bvid) return;

    const myKey = `${bvid}_p${page}`;
    state.videoKey = myKey;
    state.bvid = bvid;
    state.page = page;
    state.officialTracks = [];
    state.subtitles = [];
    resetTranslations();
    state.sourceLabel = "";
    state.searchQuery = "";
    if (ui) ui.search.value = "";
    stopPolling();
    setProgress(false);
    setError("");
    renderSubtitles("正在读取视频字幕...", "同时检测本地显卡识别缓存", false);

    refreshHealth();

    try {
      const info = await fetchVideoInfo(bvid, page);
      if (state.videoKey !== myKey) return;
      state.aid = info.aid;
      state.cid = info.cid;
      state.title = info.title;

      const [tracks, cacheRes] = await Promise.all([
        fetchSubtitleTracks(info.aid, info.cid, info.viewSubtitles).catch(() => []),
        sendBg({ type: "CHECK_CACHE", bvid: state.bvid, cid: state.cid }),
      ]);
      if (state.videoKey !== myKey) return;

      state.officialTracks = tracks;
      const hasLocalCache = Boolean(cacheRes.ok && cacheRes.data?.found);
      if (cacheRes.ok) {
        updateServerBadge(true, state.serverGpu || "GPU");
      }

      if (tracks.length > 0) {
        updateTrackSelect("0", hasLocalCache);
        const subs = await fetchSubtitleBody(tracks[0].subtitle_url);
        if (state.videoKey !== myKey) return;
        state.subtitles = subs;
        state.sourceLabel = tracks[0].label;
        renderSubtitles();
        if (ui) ui.asrBtn.textContent = "🚀 本地显卡识别";
      } else if (hasLocalCache) {
        const c = cacheRes.data;
        state.subtitles = c.subtitles || [];
        state.sourceLabel = `本地显卡识别（缓存 · ${c.elapsed_sec || "?"}s）`;
        updateTrackSelect("__local_cache__", true);
        renderSubtitles();
        if (ui) ui.asrBtn.textContent = "🔄 重新显卡识别";
      } else {
        updateTrackSelect("", false);
        renderSubtitles(
          "本视频暂无官方 / AI 字幕",
          "点击下方按钮，直接调用本机 RTX 显卡极速识别（0 Token，自动缓存）",
          true
        );
        if (ui) ui.asrBtn.textContent = "🚀 本地显卡识别";
      }
    } catch (e) {
      if (state.videoKey !== myKey) return;
      setError(`读取视频信息失败: ${e.message}`);
      renderSubtitles("字幕读取失败", "你仍可尝试点击「本地显卡识别」", true);
    }
  }

  async function startLocalTranscription(force = false) {
    if (state.isTranscribing) return;
    setError("");
    const online = await refreshHealth();
    if (!online) {
      setError("本地识别引擎未启动！请先双击运行 BiliLocalSub\\server\\start_server.bat，然后重试。");
      showToast("引擎未启动", true);
      return;
    }

    if (!state.bvid) return;
    state.isTranscribing = true;
    ui.asrBtn.disabled = true;
    ui.asrBtn.textContent = "识别中...";
    setProgress(true, "获取音频流地址...", 2);

    const audioUrl = await fetchAudioUrl(state.bvid, state.cid);
    const startRes = await sendBg({
      type: "START_TRANSCRIBE",
      payload: {
        bvid: state.bvid,
        cid: state.cid,
        title: state.title,
        audio_url: audioUrl,
        language: state.selectedLang,
        force,
      },
    });

    if (!startRes.ok) {
      stopPolling();
      setProgress(false);
      setError(`启动识别失败: ${startRes.error}`);
      return;
    }

    const d = startRes.data;
    if (d.status === "done") {
      stopPolling();
      setProgress(false);
      state.subtitles = d.subtitles || [];
      resetTranslations();
      state.sourceLabel = `本地显卡识别（${d.cached ? "缓存" : "已完成"} · ${d.elapsed_sec || "?"}s）`;
      updateTrackSelect("__local_cache__", true);
      renderSubtitles();
      showToast("识别完成！");
      return;
    }

    state.activeJobId = d.job_id;
    const myKey = state.videoKey;
    state.pollTimer = setInterval(async () => {
      if (state.videoKey !== myKey || !state.activeJobId) {
        stopPolling();
        return;
      }
      const pRes = await sendBg({ type: "POLL_JOB", jobId: state.activeJobId });
      if (!pRes.ok) {
        setProgress(true, "等待引擎响应...", 50);
        return;
      }
      const j = pRes.data;
      if (j.status === "done") {
        stopPolling();
        setProgress(false);
        state.subtitles = j.subtitles || [];
        resetTranslations();
        state.sourceLabel = `本地显卡识别（${j.elapsed_sec || "?"}s）`;
        updateTrackSelect("__local_cache__", true);
        renderSubtitles();
        if (ui) ui.asrBtn.textContent = "🔄 重新显卡识别";
        showToast(`识别完成（耗时 ${j.elapsed_sec}s）`);
      } else if (j.status === "error") {
        stopPolling();
        setProgress(false);
        setError(`本地识别失败: ${j.error || "未知错误"}`);
      } else {
        setProgress(true, j.stage || "处理中...", j.progress || 10);
      }
    }, POLL_INTERVAL_MS);
  }

  // -------------------------------------------------------------------------
  // Playback Follow Highlight
  // -------------------------------------------------------------------------
  function startFollowLoop() {
    setInterval(() => {
      if (!ui || !state.followPlayback || state.subtitles.length === 0 || state.collapsed) return;
      const video = document.querySelector("video");
      if (!video) return;
      const cur = video.currentTime;
      const subs = state.subtitles;
      let idx = -1;
      for (let i = 0; i < subs.length; i++) {
        if (cur >= subs[i].from && cur <= Math.max(subs[i].to, subs[i].from + 1.5)) {
          idx = i;
          break;
        }
        if (cur >= subs[i].from) idx = i;
      }
      if (idx !== -1 && idx !== state.followIndex) {
        const prev = ui.list.querySelector(".bls-row.active");
        if (prev) prev.classList.remove("active");
        const next = ui.list.querySelector(`.bls-row[data-index="${idx}"]`);
        if (next) {
          next.classList.add("active");
          const rowTop = next.offsetTop;
          const rowBottom = rowTop + next.offsetHeight;
          const viewTop = ui.list.scrollTop;
          const viewBottom = viewTop + ui.list.clientHeight;
          if (rowTop < viewTop || rowBottom > viewBottom) {
            const targetTop = rowTop - ui.list.clientHeight / 2 + next.offsetHeight / 2;
            ui.list.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
          }
        }
        state.followIndex = idx;
      }
    }, 350);
  }

  // -------------------------------------------------------------------------
  // SPA Bootstrap & URL Watcher
  // -------------------------------------------------------------------------
  function ensureMountedAndLoaded() {
    const bvid = getBvid();
    if (!bvid) return;
    if (isPageHydrating()) return;
    const key = `${bvid}_p${getPageNum()}`;
    if (!document.getElementById(PANEL_ID)) {
      const mounted = createPanel();
      if (!mounted) return;
      lastUrlKey = key;
      loadCurrentVideo();
      return;
    }
    if (key !== lastUrlKey) {
      lastUrlKey = key;
      loadCurrentVideo();
    }
  }

  ensureMountedAndLoaded();
  setInterval(ensureMountedAndLoaded, 800);
  window.addEventListener("popstate", () => setTimeout(ensureMountedAndLoaded, 200));
  startFollowLoop();
})();
