<div align="center">

# 月域 Muse Studio (MoonField Muse Studio)

**开源的一体化 AI 无限画布导演工作台 · 影视/带货双导演流 · 多模态看图号池与多模型 Agent**

[简体中文](README.md) · [English](README_EN.md)

</div>

---

## 项目简介

**月域 Muse Studio** 是一套开箱即用的本地 AI 影视分镜与电商带货视频创作工作台，将 **无限画布节点编排**、**影视导演 & 带货导演双工作流**、**支持多模态看图的 Muse 多账号号池（文生图 / 图生图 / 文生视频 / 图生视频 / 视觉对话）** 与 **多模型 AI Agent 助手** 融为一体。无需复杂配置，小白也能在全新 Windows 电脑上一键启动使用。

### 核心特性
- **无限画布 · 影视分镜导演流**：支持文本、图片、视频、音频节点与可拖拽分组（`Group`）自由编排；内置「视频导演」可从剧本/访谈自动拆解多列分镜工作流，支持自动避让防重叠排布、整组打包移动、`S01 → S02` 尾帧无缝接力、原位多版本叠层对比（设为主视频 / 创建副本）、滚轮缩放看图与非全屏弹窗播放。
- **无限画布原生 · 带货导演策划台（控词 · 锁一致 · 零黑盒直落画布）**：
  - **多源导图 & 一键无损拆四宫格**：支持从左侧资产库拖拽、画布选图或本地上传；内置 **`拆4宫格`** 一键无损裁剪为 4 张真实单图（主图 / 细节 / 手持使用 / 套装），拒绝 AI 二次重画导致复杂商品变形。
  - **多模态看图分析 & 全片视觉锚点（`Visual Bible`）**：自动观察商品实拍图识别品类结构（商品名留空亦可自动识别回填），生成全局「全片视觉锚点」文本节点锁死台面材质、暖光色温、手部特征与产品硬结构，改一处全局生效。
  - **五大叙事功能位 & 广告法/防变形控词护栏**：按 `钩子镜 → 场景镜 → 演示镜 → 证据镜 → 收尾镜` 自动生成 3～10 秒有长有短的节奏分镜；内置广告法极限词、疑似编造价格/赠品/销量及变形风险词（如单镜翻转、尖锐刃/钩诱导词）实时标黄预警。
  - **真图直起 + 同场景尾帧双锚定（防产品变形）**：默认铺出清爽 **3 列直连工作流**（`商品原图＋视觉锚点 → 视频动作提示词 → 分镜视频链`，可选开启 AI 首帧定妆列）；跨场景自动匹配对应实拍单图直起，同场景续拍自动抽取上一镜尾帧作 `[图1]` + 叠加商品原图作 `[图2]` 双重锁形（`frames_strict`），画布手动拉线连接任意两段视频也会自动启用「尾帧+设定叠加」。
  - **同线程串行锁色温 + 干净分镜一键导出**：同一工作流自动继承并共享同一个 Muse 账号与对话线程（`museThreadUrl`），锁死全片光影质感一致；支持一键顺序生成并导出无水印无转场的干净分镜直入剪映 / PR 后期剪辑。
- **原线程对话改稿 & 隔离号池窗口实时查看**：节点内置 **「和 Muse 对话」** 在原线程追问微调与交互确认；支持一键弹出对应号池账号的隔离 Muse 浏览器窗口实时查看生成上下文，不与本机个人浏览器串号。
- **月域号池引擎（多模态视觉对话 + 多账号调度）**：内置本地号池控制台，支持弹窗一键登录抓号、自动测通视频能力；`/v1/responses` 与 `/v1/chat/completions` 原生支持参考图上传与多模态视觉拆解，关闭全部网页标签页后号池与后台服务自动同步退出。
- **多模型 AI Agent（可接入任意大模型）**：右侧助手同时支持 **Codex（本机 CLI）** 与 **自定义 OpenAI 兼容 API**（内置 OpenAI、DeepSeek、通义千问、OpenRouter、本地 Ollama 一键预设），可直接调用 `读取画布`、`创建节点`、`生成图片/视频` 等全套画布工具，也支持选中画布节点一键 **「添加到对话」**。
- **零门槛一键自举部署**：首次运行自动检测/安装 Python 与 Node.js、自动建立虚拟环境与安装依赖、自动探测本机 Chrome/Edge 并生成随机号池密钥与浏览器隔离目录，网页端自动免密连接本机号池与 Agent。

---

## 新增功能概览

- **无限画布「带货导演策划台」**：从商品图（支持 `2×2` 四宫格一键无损拆单图）自动完成产品视觉拆解、全局 `Visual Bible` 视觉锚点、五大功能位节奏分镜与广告法控词审核，一键打包铺入无限画布并共享同一 Muse 线程生成干净分镜视频。
- **真图直起 + 同场景尾帧双锚定体系**：支持「跨场景自动绑定对应实拍单图直起」与「同场景自动抽取上一镜尾帧 + 商品原图双锚定（`frames_strict`）」，画布任意两段视频连线即可一键接力尾帧，兼顾连贯度与复杂异形商品零变形。
- **号池多模态看图对话接口**：本地号池 `/v1/responses` 与 `/v1/chat/completions` 支持携带图片附件进行视觉理解与结构化提示词生成。
- **画布工作流整组打包与自动避让**：影视导演与带货导演生成工作流时自动避开画布已有节点，并封装为可整组拖拽移动的 `Group` 容器。

---

## 小白一键启动教程（Windows）

> 适用场景：一台什么环境都没有的全新 Windows 电脑，只需确保装有 **Google Chrome** 或 **Microsoft Edge** 浏览器。

### 方式一：终端一键拉取并启动（推荐，无需装 Git）
按 `Win + R` 输入 `powershell` 回车，复制粘贴下面整行命令回车即可全自动下载、装环境并启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=Join-Path $env:USERPROFILE 'Muse-Studio'; $z=Join-Path $env:TEMP 'muse-studio.zip'; Invoke-WebRequest -Uri 'https://github.com/170KK/moonfield-muse-studio/archive/refs/heads/main.zip' -OutFile $z; Expand-Archive -Path $z -DestinationPath $env:TEMP -Force; if (Test-Path $d) { Remove-Item -Recurse -Force $d }; Move-Item (Join-Path $env:TEMP 'moonfield-muse-studio-main') $d; Remove-Item $z -Force; Set-Location $d; .\start_muse_studio.ps1"
```

如果本机已安装 `git`，也可以用：
```powershell
git clone https://github.com/170KK/moonfield-muse-studio.git; cd moonfield-muse-studio; powershell -NoProfile -ExecutionPolicy Bypass -File .\start_muse_studio.ps1
```

### 方式二：手动下载压缩包启动
1. 点击页面右上角绿色 **`<> Code` → `Download ZIP`** 下载并解压到任意目录（建议英文路径，如 `D:\Muse-Studio`）。
2. 双击根目录下的 **`启动 Muse Studio.bat`**。
   - **首次运行**会自动完成：检测并安装 Python 3.11 / Node.js LTS（若未安装会通过 `winget` 自动安装）→ 创建 `.venv` 并安装依赖 → 生成本机随机配置 `pool/.env` → 启动 **号池 (`18620`)**、**Agent (`17381`)** 与 **前端 (`3010`)** → 自动在浏览器打开 `http://127.0.0.1:3010`。
3. 如需停止全部后台服务，双击 **`停止 Muse Studio.bat`** 即可。

---

## 首次使用 2 步配置

### 第 1 步：添加 Muse 号池账号（用于生图 / 生视频 / 文本）
1. 在打开的网页中点击顶部或首页的 **「月域号池」**（前端已自动填好本机号池地址与密钥，无需手动复制 Key）。
2. 在号池页面点击 **「弹窗登录」**（或导入 Cookie）登录你的 Muse 账号，建议测试确认视频能力可用后返回画布即可直接创作。

### 第 2 步：连接右侧 AI Agent（可选，用于对话操控画布）
1. 打开画布右侧 **「Agent」** 面板，点击顶部 **「连接 / 设置」** 标签页。
2. 在 **「AI 模型接入」** 中二选一：
   - **Codex (本机 CLI)**：若本机已登录 Codex，默认即可直接使用。
   - **自定义 OpenAI 兼容 API**：点击 **DeepSeek / 通义千问 / OpenAI / OpenRouter / Ollama 本地** 预设（或手动填写 `API Base URL`、`API Key`、`模型名称`），点 **「保存并应用」** 与 **「测试连接」** 即可。

---

## 重要：两套 Key 严格区分（给用户与协助部署的 AI 看）

> **⚠️ 常见误区提醒（请勿让外部 AI 助手手动改乱端口和 Key）：**
> 一键启动后，画布前端会自动通过 `/local-pool-info` 读取本机 `pool/.env` 中的随机密钥，**无需手动绑定号池 API**。如遇「API 无效 / 401」，99% 是混用了下面两套 Key 或改错了端口：

| 用途 | 接口地址 | 密钥来源 | 负责功能 |
|---|---|---|---|
| **1. 月域号池（默认渠道）** | `http://127.0.0.1:18620/v1` | 自动读取本机 `pool/.env` 中的 `MUSE2API_KEY`（格式 `m2a_studio_...`） | 生图（`muse-image`）、生视频（`muse-video`）、视频提示词导演（`muse-spark`） |
| **2. 右侧 AI Agent（可选）** | 你选择的 DeepSeek / OpenAI / Codex 等地址 | 你自己的外部大模型 `sk-...` 密钥（或本机已登录 Codex） | 右侧智能体对话操控画布 |

- **严禁混用**：不要把 `m2a_studio_...` 填到外部模型渠道，也不要把外部 `sk-...` 填到 `127.0.0.1:18620/v1`。
- **固定端口**：本机号池端口是 **`18620`**（必须带 `/v1`），不要改成 `18610`，也不要在浏览器访问非 `http://127.0.0.1:3010` 的地址。
- **网页关闭自动停服**：双击桌面或目录里的 **Muse Studio** 快捷方式启动后，黑框会自动隐藏；只有当你**关闭全部 Muse Studio 网页标签页**后，后台服务才会自动退出。切到后台或最小化不会断连。

---

## 隐私与安全说明

- 所有个人账号 Cookie、Chrome 隔离配置（`data/browser-profiles/`）、号池随机密钥（`pool/.env`）与 Agent 密钥（`data/agent/canvas-agent.json`）均**仅保存在你的本地电脑**，并已列入 `.gitignore`，不会包含在开源代码中。

---

---

## 授权与商用

本项目**禁止商用**：仅供个人学习、研究与非营利性使用。未经作者事先书面授权，不得将本项目或其衍生作品用于任何商业用途（包括出售、付费服务、商业产品或营利性业务）。

**如需商用，请联系作者获取授权 —— 微信：iSevenTeen_**

完整条款见根目录 `LICENSE`。第三方组件（infinite-canvas、muse2api 等）继续适用其各自的 MIT 许可证，见 `LICENSES/`。

## 致谢与第三方组件

本项目基于以下项目构建，版权归各自作者所有：

- **无限画布（`canvas/`）**：基于 infinite-canvas 项目，MIT 许可证，授权文本见 `LICENSES/infinite-canvas-MIT.txt`。
- **号池引擎（`pool/`）**：基于 muse2api 项目，MIT 许可证，授权文本见 `LICENSES/muse2api-MIT.txt`。
- **视频导演技能（`skills/muse-video-prompt/`）**：来自 [dichenxiang/muse-video-prompt](https://github.com/dichenxiang/muse-video-prompt)（抖音作者 deverel 丨ai美学丶skill）。原仓库未附开源许可证，版权归原作者所有；本仓库仅为方便一键安装而内置并标注出处，详见该目录下的 `SOURCE.md`，如需再分发请先取得原作者许可。

除上述第三方组件外，本项目其余代码以根目录 `LICENSE` 授权：**仅限非商用，禁止商业使用**；如需商用请联系作者（微信：iSevenTeen_）获取书面授权。
