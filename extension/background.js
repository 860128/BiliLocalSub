const SERVER_BASE = "http://127.0.0.1:18765";

async function fetchJson(path, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${SERVER_BASE}${path}`, {
      ...options,
      signal: controller.signal,
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!resp.ok) {
      throw new Error(data?.detail || data?.message || `HTTP ${resp.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Zero-Token Translation (Google GTX primary + MyMemory fallback)
// ---------------------------------------------------------------------------
function cleanLine(text) {
  return String(text || "").replace(/[\r\n]+/g, " ").trim();
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

async function googleTranslateText(text, targetLang = "zh-CN") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const body = new URLSearchParams({ q: text }).toString();
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body,
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`Google HTTP ${resp.status}`);
    const data = await resp.json();
    if (!Array.isArray(data?.[0])) throw new Error("Google 返回格式异常");
    return data[0].map((part) => (part && part[0] ? String(part[0]) : "")).join("");
  } finally {
    clearTimeout(timer);
  }
}

async function myMemoryTranslateText(text, targetLang = "zh-CN") {
  if (!text) return "";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const pair = `en|${targetLang}`;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);
    const data = await resp.json();
    const translated = data?.responseData?.translatedText;
    if (typeof translated === "string" && translated.trim()) {
      return translated.trim();
    }
    throw new Error("MyMemory 返回为空");
  } finally {
    clearTimeout(timer);
  }
}

function splitIntoChunks(lines, maxLines = 12, maxChars = 1400) {
  const chunks = [];
  let cur = [];
  let chars = 0;
  for (const line of lines) {
    if (cur.length > 0 && (cur.length >= maxLines || chars + line.length + 1 > maxChars)) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(line);
    chars += line.length + 1;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

async function translateBatch(rawTexts, targetLang = "zh-CN") {
  const lines = (Array.isArray(rawTexts) ? rawTexts : []).map(cleanLine);
  if (lines.length === 0) return { translations: [], engine: "google" };

  // Primary: Google GTX batched by newline with 1:1 alignment check
  try {
    const out = [];
    const chunks = splitIntoChunks(lines, 12, 1400);
    for (const chunk of chunks) {
      const joined = chunk.join("\n");
      const translatedJoined = await googleTranslateText(joined, targetLang);
      const parts = translatedJoined.split(/\r?\n/).map((s) => s.trim());
      if (parts.length === chunk.length) {
        out.push(...parts);
      } else {
        // Fallback within chunk: translate line by line for guaranteed 1:1 alignment
        const singles = await mapWithConcurrency(chunk, 4, async (line) => {
          if (!line) return "";
          return (await googleTranslateText(line, targetLang)).trim();
        });
        out.push(...singles);
      }
    }
    return { translations: out, engine: "google" };
  } catch (googleErr) {
    // Fallback: MyMemory per line (concurrency 3)
    const fallbackOut = await mapWithConcurrency(lines, 3, async (line) => {
      if (!line) return "";
      try {
        return await myMemoryTranslateText(line, targetLang);
      } catch {
        return line;
      }
    });
    return { translations: fallbackOut, engine: "mymemory", fallbackReason: googleErr?.message || String(googleErr) };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case "HEALTH": {
          const data = await fetchJson("/api/health", {}, 2500);
          sendResponse({ ok: true, data });
          break;
        }
        case "CHECK_CACHE": {
          const { bvid, cid } = message;
          const data = await fetchJson(
            `/api/cache/${encodeURIComponent(bvid)}/${encodeURIComponent(cid)}`,
            {},
            3000
          );
          sendResponse({ ok: true, data });
          break;
        }
        case "START_TRANSCRIBE": {
          const data = await fetchJson(
            "/api/transcribe",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(message.payload || {}),
            },
            10000
          );
          sendResponse({ ok: true, data });
          break;
        }
        case "POLL_JOB": {
          const data = await fetchJson(
            `/api/job/${encodeURIComponent(message.jobId)}`,
            {},
            5000
          );
          sendResponse({ ok: true, data });
          break;
        }
        case "UNLOAD_MODEL": {
          const data = await fetchJson("/api/unload", { method: "POST" }, 8000);
          sendResponse({ ok: true, data });
          break;
        }
        case "TRANSLATE_BATCH": {
          const data = await translateBatch(message.texts || [], message.targetLang || "zh-CN");
          sendResponse({ ok: true, data });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message?.type}` });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err?.name === "AbortError" ? "请求超时" : (err?.message || String(err)),
      });
    }
  })();
  return true; // keep channel open for async response
});
