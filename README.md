# BiliLocalSub — B站字幕助手（本地显卡极速版）

一个独立、免费、**零 Token 消耗**的 Edge / Chromium 浏览器扩展 + 可选本地 GPU 语音识别引擎：

- **有官方 / AI 字幕**：打开 B 站视频自动秒抓，支持多语言切换。
- **无字幕视频**：一键调用本地显卡运行阿里开源 **`SenseVoiceSmall` + `fsmn-vad`**，自动下载纯音频流 → 本地极速转写带时间戳的逐字稿并缓存到硬盘（RTX 4070 实测 15 分钟视频仅需约 **10～12 秒**推理时间）。
- **显存友好**：待机占用 **0 MB 显存**，首次识别按需加载，闲置 **3 分钟自动卸载释放**，弹窗支持一键手动释放。

---

## 功能亮点

- ⚡ **自动优先官方/AI 字幕**：不启动本地引擎也能作为完整的 B 站字幕助手独立使用。
- 🌐 **零 Token 一键中英双语翻译**：无需 API Key、不占显存（不开本地服务也能用），支持 **原文 / 双语 / 仅中文** 一键切换，复制与导出 SRT 均跟随当前视图（支持双语 `.srt`）。
- 🚀 **本地显卡极速兜底**：支持自动检测语言（中 / 日 / 英 / 粤语）。
- 🕒 **点击时间戳跳转**：点击任意 `[MM:SS]` 直接跳到对应视频进度。
- 🎯 **播放跟随高亮**：字幕列表内部平滑滚动，绝不拽动整页滚动条。
- 🔎 **关键词实时搜索**、**一键复制纯文本**、**复制带时间轴文本**、**导出 `.srt` 字幕文件**。
- 🌓 **自动适配 B 站深浅色主题**、**分 P 切换与 SPA 页面跳转**。
- 🛡️ **兼容 B 站 Vue SSR Hydration**：等待 `[data-server-rendered]` 完成后挂载面板，不破坏页面顶栏。

---

## 架构说明

```text
BiliLocalSub/
├── extension/          # Edge / Chrome 独立扩展 (Manifest V3)
│   ├── manifest.json
│   ├── background.js   # 与本机 127.0.0.1:18765 通信
│   ├── content.js      # 页面面板挂载、官方字幕抓取、本地识别轮询
│   ├── content.css     # 浅/深色主题样式
│   ├── popup.html / js # 扩展弹窗（状态查看与手动释放显存）
│   └── icons/
└── server/             # 可选本地 GPU 识别后端 (FastAPI + FunASR)
    ├── asr_server.py
    ├── start_server.bat
    └── requirements.txt
```

---

## 快速开始

### 第 1 步：加载扩展到 Edge / Chrome

1. 打开 `edge://extensions/`（或 `chrome://extensions/`）
2. 开启 **「开发人员模式」**
3. 点击 **「加载解压缩的扩展」**
4. 选择本仓库的 `extension/` 目录

> **提示**：如果你之前装过其他 B 站字幕插件，建议先停用旧插件，避免视频右侧出现两个字幕框。

### 第 2 步：（可选）启动本地显卡识别引擎

> 仅在遇到 **无官方/AI 字幕** 的视频时需要。

**前置环境**：
- Python 3.10+（推荐带 CUDA 的 PyTorch 环境，CPU 也可运行但速度较慢）
- 系统已安装 `ffmpeg` 并加入 `PATH`

**安装依赖**（国内网络推荐使用清华 PyPI 镜像）：

```bash
cd server
python -m venv .venv
.venv\Scripts\activate

# 如需 GPU 加速，请先按你的 CUDA 版本安装 torch / torchaudio
pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
```

**启动服务**：

双击 `server\start_server.bat`（保持黑色控制台窗口开启即可），监听 `http://127.0.0.1:18765`。

- 首次运行本地识别时，会自动从魔搭社区（ModelScope）下载 `iic/SenseVoiceSmall` 与 `fsmn-vad`。
- 可通过环境变量自定义模型/环境路径：
  - `BILI_ASR_PYTHON`：指定 `python.exe` 路径
  - `BILI_ASR_MODEL_PATH`：指定本地 `SenseVoiceSmall` 模型目录
  - `MODELSCOPE_CACHE` / `HF_HOME`：自定义模型缓存目录

> 本脚本会自动按顺序查找：`%BILI_ASR_PYTHON%` → `server\.venv\Scripts\python.exe` → `E:\VoxCPM\.venv\Scripts\python.exe`（若存在则直接复用）→ 系统 `python`。

---

## 常见问题

**Q：翻译字幕会消耗 API Token 或显存吗？**  
不会。点击 **「🌐 译成中文」** 会通过扩展后台调用免费翻译接口（Google GTX 主力 + MyMemory 自动兜底），**0 Token、0 API Key、0 显存占用**，且支持原文/双语/仅中文视图及双语 SRT 导出。

**Q：必须启动本地服务才能用吗？**  
不需要。不启动服务时，扩展本身依然可以秒抓 B 站官方/AI 字幕、0-Token 翻译、搜索、跳转、复制和导出 SRT。只有想识别“完全无字幕视频”时，才需要开启本地引擎。

**Q：会不会一直占着显卡显存？**  
不会。服务启动时 **0 MB 显存**；第一次点击「本地显卡识别」时才按需加载模型；识别结束并闲置 3 分钟后会自动卸载释放显存（也可以点击扩展图标手动释放）。

**Q：识别结果会重复计算吗？**  
不会。识别结果会自动保存在 `server/cache/`（已加入 `.gitignore`，不会上传），再次打开同一视频直接秒读缓存。

---

## License

[MIT](./LICENSE)
