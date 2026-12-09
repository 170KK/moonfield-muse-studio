<div align="center">

# MoonField Muse Studio (月域 Muse Studio)

**Open-Source All-in-One AI Infinite Canvas Director Studio · Film & E-Commerce Storyboard Workflows · Multimodal Muse Pool & Multi-Provider Agent**

[简体中文](README.md) · [English](README_EN.md)

</div>

---

## Overview

**MoonField Muse Studio** is an out-of-the-box local AI film storyboard and e-commerce product video studio combining **Infinite Canvas node orchestration**, **Film Director & E-Commerce Director dual workflows**, a **multimodal Muse account pool** (Text-to-Image, Image-to-Image, Text/Image-to-Video, Vision Chat), and a **multi-provider AI Agent**. Even on a fresh Windows PC with zero dev tools installed, beginners can launch everything in one click.

### Key Features
- **Infinite Canvas & Film Director Workflow**: Freely wire Text, Image, Video, Audio, and draggable `Group` nodes. Includes an **AI Video Director** that decomposes scripts into collision-free grouped node graphs with `S01 → S02` tail-frame continuity, in-place stacked batch versions (Set Primary / Duplicate / Download), wheel-zoom lightbox, and modal playback.
- **Native Infinite-Canvas E-Commerce Director Drawer (Prompt Control · Product Consistency · Clean Clips)**:
  - **Multi-Source Import & 1-Click 2×2 Grid Split**: Drag from Asset Library, pick from Canvas, or upload locally. Split 2×2 product collages losslessly into 4 clean real single photos (`Main / Detail / Hand Usage / Bundle`) with zero lossy AI redrawing.
  - **Multimodal Vision Product Analysis & Global `Visual Bible`**: Inspects real product photos (auto-filling product names even when left blank) and deploys a global Visual Bible text node locking tabletop material, warm lighting, hand appearance, and hard geometric features across all shots.
  - **5 Narrative Shot Roles & Ad-Law / Anti-Deformation Guardrails**: Plans variable-duration (`3–10s`) shots across `Hook → Scene → Demo → Proof → Outro`, with live warnings for ad-law superlatives, unverified price/gift claims, and deformation triggers (such as in-hand 180° flips).
  - **Direct Real-Photo Start + Same-Scene Tail-Frame Dual Anchor (`frames_strict`)**: Deploys a clean **3-column direct workflow** by default (`Product Photo + Visual Bible → Video Prompt → Video Chain`, with optional AI keyframe column). Cross-scene cuts automatically bind matching real angle photos, while same-scene continuations extract the upstream video's last frame as `[Image 1]` + original product photo as `[Image 2]` to lock product geometry; manually wiring `Video 1 → Video 2` on canvas also auto-enables tail-frame + reference overlay.
  - **Shared Muse Thread Consistency & Clean Clip Export**: Sibling shots in a workflow group automatically inherit the same Muse account and `museThreadUrl` to keep color temperature and scene texture consistent, and export clean watermark-free MP4 clips ready for CapCut / Premiere editing.
- **Muse Live Multi-Turn Chat Window & Isolated Pool Browser Viewer**: Open the **Muse Live Chat Window** anytime from the top bar or any node—even before running a generation—with image upload / `Ctrl+V` clipboard paste, full multi-bubble reply & inline audio/image/video playback, 1-click thread history sync, and **automatic placement of returned Images & Videos onto blank areas of the Infinite Canvas**; also supports opening the isolated pool browser window without touching your personal browser.
- **Up to 60s (1-Minute) Long Video Generation & Live Transfer Progress**: Lifts the 10-second cap to `1–60s` with quick duration presets (`5s / 10s / 15s / 30s / 45s / 1m`), synchronized native audio generation toggle, automatic backend timeout scaling, and live progress bars + cloud-render / large-MP4 return-transfer stage indicators directly on canvas video nodes.
- **MoonField Multimodal Account Pool**: Built-in local pool console with one-click popup login, native image-attachment vision support in `/v1/responses` & `/v1/chat/completions`, and automatic background shutdown when all Muse Studio browser tabs close.
- **Multi-Provider AI Agent (Bring Your Own AI)**: Supports both **Codex (local CLI)** and **any OpenAI-compatible API** (1-click presets for OpenAI, DeepSeek, Qwen/DashScope, OpenRouter, and local Ollama) with full canvas tool-calling and **"Add to Chat"** node actions.
- **Zero-Setup One-Click Bootstrap**: Automatically detects/installs Python & Node.js, creates `.venv`, installs dependencies, detects Chrome/Edge, generates a unique local API key, and auto-opens `http://127.0.0.1:3010` with zero manual key copying.

---

## What's New

- **Muse Live Multi-Turn Chat Window (Auto-Canvas Sync)**: Free multi-turn conversation with `Ctrl+V` image pasting, full multi-bubble + audio/image/video turn capture, 1-click thread history sync, and automatic creation of Image & Video nodes in blank canvas areas.
- **60-Second (1-Minute) Long Video & Return-Transfer Progress**: Unlocks `1–60s` single-node video durations with synchronized audio output, auto-scaled backend timeouts, and real-time cloud synthesis & large-file transfer stage indicators on canvas nodes.
- **Infinite-Canvas E-Commerce Director Drawer**: End-to-end product visual analysis, 1-click lossless `2×2` grid splitting, global `Visual Bible` anchor node, 5-role storyboard planning with ad-law & anti-deformation guardrails, and shared-thread clean MP4 clip generation directly on the Infinite Canvas.
- **Direct Real-Photo + Same-Scene Tail-Frame Dual Anchoring (`frames_strict`)**: Automatically pairs cross-scene cuts with matching real product photos and links same-scene continuations via upstream tail-frame + original product photo dual anchoring to preserve complex product geometry.
- **Multimodal Vision Chat Endpoints in Pool**: Native reference-image upload and visual understanding across `/v1/responses` and `/v1/chat/completions`.
- **Collision-Free Grouped Workflows**: Director workflows automatically place nodes into clear canvas space and wrap them inside a single draggable `Group` container.

---

## Quick Start (Windows — Beginner Friendly)

> Works on a fresh Windows PC as long as **Google Chrome** or **Microsoft Edge** is installed.

### Option 1: One-Line Terminal Download & Launch (No Git Required)
Open PowerShell (`Win + R` -> `powershell`) and paste this single command:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=Join-Path $env:USERPROFILE 'Muse-Studio'; $z=Join-Path $env:TEMP 'muse-studio.zip'; Invoke-WebRequest -Uri 'https://github.com/170KK/moonfield-muse-studio/archive/refs/heads/main.zip' -OutFile $z; Expand-Archive -Path $z -DestinationPath $env:TEMP -Force; if (Test-Path $d) { Remove-Item -Recurse -Force $d }; Move-Item (Join-Path $env:TEMP 'moonfield-muse-studio-main') $d; Remove-Item $z -Force; Set-Location $d; .\start_muse_studio.ps1"
```

Or if `git` is already installed:
```powershell
git clone https://github.com/170KK/moonfield-muse-studio.git; cd moonfield-muse-studio; powershell -NoProfile -ExecutionPolicy Bypass -File .\start_muse_studio.ps1
```

### Option 2: Download ZIP & Double-Click
1. Click **`<> Code` → `Download ZIP`** and extract to any folder (e.g. `D:\Muse-Studio`).
2. Double-click **`启动 Muse Studio.bat`** in the root folder.
   - On **first launch**, it automatically installs Python 3.11 / Node.js LTS (via `winget` if missing), creates `.venv` and installs packages, generates `pool/.env` with a fresh random key, starts **Pool (`18620`)**, **Agent (`17381`)**, and **Web (`3010`)**, and opens `http://127.0.0.1:3010` in your browser.
3. To stop all services, double-click **`停止 Muse Studio.bat`**.

---

## First-Time Setup (2 Steps)

### Step 1: Add a Muse Account in the Pool (for Image / Video / Text Generation)
1. Click **"Account Pool"** (`月域号池`) in the top bar or home page (the local pool URL and API key are auto-discovered—no manual copying required).
2. Click **Popup Login** (or import cookies) to sign in to at least one Muse account.

### Step 2: Connect Your AI Agent (Optional, for Chatting & Canvas Control)
1. Open the **Agent** panel on the right and switch to the **Connect / Setup** tab.
2. Choose either:
   - **Codex (Local CLI)**: Uses your local Codex login/config out of the box.
   - **Custom OpenAI-Compatible API**: Pick a preset (**OpenAI / DeepSeek / Qwen / OpenRouter / Local Ollama**) or enter your own `Base URL`, `API Key`, and `Model`, then click **Save & Apply** and **Test Connection**.

---

## Privacy & Security

- All personal cookies, isolated browser profiles (`data/browser-profiles/`), local pool keys (`pool/.env`), and Agent credentials (`data/agent/canvas-agent.json`) stay **strictly local** and are excluded via `.gitignore`.

---

## License & Commercial Use

This project is **free for personal, non-commercial use only** (study, research, evaluation, and non-profit purposes). Commercial use — including selling, renting, paid services, or use in commercial products or for-profit business — is **prohibited** without the author's prior written permission.

**For commercial licensing, contact the author via WeChat: iSevenTeen_**

See the root `LICENSE` file for full terms. Third-party components (infinite-canvas, muse2api, etc.) retain their own MIT licenses; see `LICENSES/`.
