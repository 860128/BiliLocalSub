# 隐私政策 / Privacy Policy — BiliLocalSub

**最后更新 / Last Updated:** 2026-12-30

---

## 中文说明

**BiliLocalSub（B站字幕助手 · 本地显卡极速版）** 是一款尊重用户隐私的开源浏览器扩展。

1. **不收集任何个人数据**：本扩展不会收集、存储、出售或向任何第三方追踪服务器上传您的姓名、邮箱、浏览历史、账号密码或任何个人身份信息。
2. **本地存储（`storage` 权限）**：仅在您的浏览器本地保存界面偏好设置（如面板折叠状态、默认识别语言、是否跟随播放高亮）。
3. **B 站接口访问（`*.bilibili.com` / `*.hdslb.com`）**：仅用于为您当前打开的 B 站视频读取官方/AI 字幕列表、字幕文件及可选的纯音频流地址（供您本机识别使用）。
4. **可选的本机识别服务（`http://127.0.0.1:18765`）**：仅与您自己电脑上运行的开源本地语音识别服务通信；识别生成的字幕缓存仅保存在您的本机硬盘（`server/cache/`）。不启动本机服务时不会产生任何该连接。
5. **可选的一键翻译功能（`translate.googleapis.com` / `api.mymemory.translated.net`）**：仅当您主动点击「译成中文」按钮时，才会将当前字幕文本发送给上述公开翻译接口以获取中文译文，且不会附带您的任何账号或身份信息。

如有疑问，欢迎通过 GitHub 仓库联系：<https://github.com/860128/BiliLocalSub/issues>

---

## English

**BiliLocalSub** is an open-source browser extension designed with user privacy in mind.

1. **No Personal Data Collection**: This extension does not collect, store, sell, or transmit any personally identifiable information (PII), browsing history, credentials, or analytics/telemetry to any tracking server.
2. **Local Storage (`storage` permission)**: Used solely to save UI preferences locally in your browser (collapsed state, selected recognition language, and playback auto-follow toggle).
3. **Bilibili API Access (`*.bilibili.com` / `*.hdslb.com`)**: Used only to fetch subtitle tracks, subtitle files, and (when you trigger local ASR) the audio stream URL for the active Bilibili video page you are watching.
4. **Optional Local ASR Service (`http://127.0.0.1:18765`)**: Communicates exclusively with an optional open-source local speech recognition server running on your own computer. Generated transcripts are cached strictly on your local disk (`server/cache/`). No data leaves your machine for ASR.
5. **Optional One-Click Translation (`translate.googleapis.com` / `api.mymemory.translated.net`)**: Subtitle text is sent to these public translation endpoints **only** when you explicitly click the "译成中文" (Translate to Chinese) button. No account or personal metadata is attached.

If you have any questions or privacy concerns, please open an issue on GitHub: <https://github.com/860128/BiliLocalSub/issues>
