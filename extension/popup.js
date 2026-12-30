function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false });
      }
    });
  });
}

async function refresh() {
  const statusEl = document.getElementById("status");
  const gpuEl = document.getElementById("gpu");
  const loadedEl = document.getElementById("loaded");
  const cachedEl = document.getElementById("cached");
  const unloadBtn = document.getElementById("unload-btn");

  const res = await sendBg({ type: "HEALTH" });
  if (!res.ok || !res.data?.ok) {
    statusEl.textContent = "未启动";
    statusEl.className = "val off";
    gpuEl.textContent = "-";
    loadedEl.textContent = "-";
    cachedEl.textContent = "-";
    unloadBtn.disabled = true;
    return;
  }

  const d = res.data;
  statusEl.textContent = "在线";
  statusEl.className = "val ok";
  gpuEl.textContent = d.gpu || "CPU";
  loadedEl.textContent = d.model_loaded ? "已加载" : "待机（0显存）";
  cachedEl.textContent = `${d.cached_count ?? 0} 个`;
  unloadBtn.disabled = !d.model_loaded;
}

document.getElementById("unload-btn").addEventListener("click", async () => {
  const msgEl = document.getElementById("msg");
  const res = await sendBg({ type: "UNLOAD_MODEL" });
  msgEl.style.color = res.ok && res.data?.ok ? "#1ea861" : "#e5484d";
  msgEl.textContent = res.data?.message || res.error || "操作完成";
  await refresh();
});

refresh();
