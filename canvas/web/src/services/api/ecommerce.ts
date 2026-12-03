import axios from "axios";
import { nanoid } from "nanoid";

import { requestEdit, requestImageQuestion, type AiTextMessage } from "@/services/api/image";
import { imageToDataUrl, uploadImage } from "@/services/image-storage";
import { buildApiUrl, resolveModelRequestConfig, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import {
    PRODUCT_IMAGE_TAG_LABELS,
    type EcommerceProductAnalysis,
    type EcommerceProductImage,
    type EcommerceShot,
    type EcommerceShotRole,
} from "@/lib/ecommerce-guardrails";

class EcommerceJsonParseError extends Error {
    rawPreview: string;
    constructor(message: string, rawPreview: string) {
        super(message);
        this.name = "EcommerceJsonParseError";
        this.rawPreview = rawPreview;
    }
}

function escapeNewlinesInJsonStrings(input: string): string {
    let out = "";
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (inStr) {
            if (escaped) {
                escaped = false;
                out += ch;
            } else if (ch === "\\") {
                escaped = true;
                out += ch;
            } else if (ch === '"') {
                inStr = false;
                out += ch;
            } else if (ch === "\r") {
                continue;
            } else if (ch === "\n") {
                out += "\\n";
            } else {
                out += ch;
            }
        } else {
            if (ch === '"') inStr = true;
            out += ch;
        }
    }
    return out;
}

function extractJsonPayload<T>(raw: string, kind: "object" | "array"): T {
    const cleaned = (raw || "")
        .replace(/^\uFEFF/, "")
        .replace(/```(?:json|JSON)?\s*/g, "")
        .replace(/```/g, "")
        .trim();
    const openCh = kind === "array" ? "[" : "{";
    const closeCh = kind === "array" ? "]" : "}";

    const tryParse = (candidate: string): T | null => {
        try {
            return JSON.parse(candidate) as T;
        } catch {
            // 尝试修复尾逗号及字符串内裸换行等常见小瑕疵
            try {
                const fixed = escapeNewlinesInJsonStrings(candidate).replace(/,\s*([}\]])/g, "$1");
                return JSON.parse(fixed) as T;
            } catch {
                return null;
            }
        }
    };

    // 按括号平衡扫描，避免正则贪婪匹配到前后说明文字里的 [图1] 或其他方括号
    for (let start = 0; start < cleaned.length; start += 1) {
        if (cleaned[start] !== openCh) continue;
        let depth = 0;
        let inStr = false;
        let escaped = false;
        for (let end = start; end < cleaned.length; end += 1) {
            const ch = cleaned[end];
            if (inStr) {
                if (escaped) escaped = false;
                else if (ch === "\\") escaped = true;
                else if (ch === '"') inStr = false;
                continue;
            }
            if (ch === '"') inStr = true;
            else if (ch === openCh) depth += 1;
            else if (ch === closeCh) {
                depth -= 1;
                if (depth === 0) {
                    const parsed = tryParse(cleaned.slice(start, end + 1));
                    if (parsed !== null) return parsed;
                    break;
                }
            }
        }
    }
    const fallbackRegex = kind === "array" ? /\[[\s\S]*\]/ : /\{[\s\S]*\}/;
    const m = cleaned.match(fallbackRegex);
    if (m) {
        const parsed = tryParse(m[0]);
        if (parsed !== null) return parsed;
    }
    const preview = cleaned.replace(/\s+/g, " ").slice(0, 110);
    const baseMsg = kind === "array" ? "模型未返回标准 JSON 分镜表" : "未能解析产品分析 JSON";
    throw new EcommerceJsonParseError(preview ? `${baseMsg}（模型回复：${preview}）` : `${baseMsg}，请重试`, preview);
}

async function downscaleVisionDataUrl(dataUrl: string, maxEdge = 1024): Promise<string> {
    if (!dataUrl.startsWith("data:image/") || typeof window === "undefined") return dataUrl;
    if (dataUrl.length < 600_000) return dataUrl;
    return new Promise<string>((resolve) => {
        const img = new Image();
        img.onload = () => {
            try {
                const w = img.naturalWidth || img.width;
                const h = img.naturalHeight || img.height;
                if (!w || !h) return resolve(dataUrl);
                const scale = Math.min(1, maxEdge / Math.max(w, h));
                const tw = Math.max(1, Math.round(w * scale));
                const th = Math.max(1, Math.round(h * scale));
                const canvas = document.createElement("canvas");
                canvas.width = tw;
                canvas.height = th;
                const ctx = canvas.getContext("2d");
                if (!ctx) return resolve(dataUrl);
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, tw, th);
                ctx.drawImage(img, 0, 0, tw, th);
                const jpeg = canvas.toDataURL("image/jpeg", 0.86);
                resolve(jpeg && jpeg.length < dataUrl.length ? jpeg : dataUrl);
            } catch {
                resolve(dataUrl);
            }
        };
        img.onerror = () => resolve(dataUrl);
        img.src = dataUrl;
    });
}

async function prepareVisionImageUrls(images: EcommerceProductImage[], limit = 4): Promise<string[]> {
    const urls: string[] = [];
    for (const img of images.slice(0, limit)) {
        try {
            const dataUrl = await imageToDataUrl({ dataUrl: img.dataUrl, storageKey: img.storageKey });
            if (dataUrl) {
                urls.push(await downscaleVisionDataUrl(dataUrl));
            }
        } catch {
            if (img.dataUrl && !img.dataUrl.startsWith("blob:")) {
                urls.push(img.dataUrl);
            }
        }
    }
    return urls;
}

function isGenericProductName(name: string): boolean {
    const s = name.trim();
    if (!s) return true;
    return /^(?:商品|产品|商品图|主图|使用图|画布图片|资产图|图片|image|img|photo|picture|screenshot|media|untitled|download|wechatimg|mmexport|wx_camera|pasted)[\s_\-.0-9]*$/i.test(
        s,
    );
}

async function requestEcommerceJson<T>(
    textConfig: AiConfig,
    messages: AiTextMessage[],
    kind: "object" | "array",
): Promise<T> {
    const raw = await requestImageQuestion(textConfig, messages, () => {});
    try {
        return extractJsonPayload<T>(raw, kind);
    } catch (firstErr) {
        if (!(firstErr instanceof EcommerceJsonParseError)) throw firstErr;
        // 若首次输出混杂解释或偶发截断，自动补发 1 次静默纠偏重试
        const retryMessages: AiTextMessage[] = [
            ...messages,
            { role: "assistant", content: raw.slice(0, 900) || "（未输出完整 JSON）" },
            {
                role: "user",
                content:
                    kind === "array"
                        ? "你上一次回复没有包含完整合法的 JSON 数组。请严格只输出一个完整合法的 JSON 数组（以 [ 开头、] 结尾），不要任何开场白、Markdown 代码块或多余文字。"
                        : "你上一次回复没有包含完整合法的 JSON 对象。请严格只输出一个完整合法的 JSON 对象（以 { 开头、} 结尾），不要任何开场白、Markdown 代码块或多余文字。",
            },
        ];
        const retryRaw = await requestImageQuestion(textConfig, retryMessages, () => {});
        return extractJsonPayload<T>(retryRaw, kind);
    }
}

function poolApiUrl(config: AiConfig, path: string) {
    const reqCfg = resolveModelRequestConfig(config, config.videoModel || config.model || "muse-video");
    return buildApiUrl(reqCfg.baseUrl, path);
}

function poolHeaders(config: AiConfig) {
    const reqCfg = resolveModelRequestConfig(config, config.videoModel || config.model || "muse-video");
    return {
        Authorization: `Bearer ${reqCfg.apiKey}`,
        "Content-Type": "application/json",
    };
}

export async function analyzeEcommerceProduct(
    config: AiConfig,
    params: {
        productName: string;
        sellingPoints: string;
        images: EcommerceProductImage[];
    },
): Promise<EcommerceProductAnalysis> {
    const hasSellingPoints = Boolean(params.sellingPoints.trim());
    const hasProductName = !isGenericProductName(params.productName);
    const visionUrls = await prepareVisionImageUrls(params.images, 4);
    if (visionUrls.length === 0 && !hasProductName) {
        throw new Error("商品图读取失败（本地缓存已失效），请重新从资产库或本地上传商品图");
    }

    const systemInstruction = `你是资深短视频带货导演。请仔细观察附带的商品图，并结合商品名与卖点，产出一份严格 JSON 格式的「产品可视化拍摄分析」（直接输出完整 JSON 对象，不要任何开场白、Markdown 代码块或多余文字；严禁调用生图或生视频）：
{
  "productName": "简短准确的产品名称（如用户未填商品名，请按商品图识别填写）",
  "category": "明确写出这是什么品类、具体形态与核心结构特征（按实物真实几何描述）",
  "targetUserAndScenario": "明确写出是谁、在什么真实生活场景下、以什么具体动作使用它",
  "visualBible": "一句话锁死全片统一视觉锚点：固定台面/环境材质 + 固定光线方向与色温（如统一柔和自然暖光，严禁冷蓝偏色）+ 若有人手出镜则固定同一手部特征（纯静物镜严禁凭空加手） + 固定产品3~4个不可变形的硬结构特征（含真实颜色、表面真实纹理、各部件左右位置与轮廓比例，并写明绝不可变成的错误形态）",
  "visualEvidenceMap": [
    { "sellingPoint": "卖点1（严格来自用户原话或图片肉眼可见事实）", "visualAction": "单一、平稳、不翻转产品的具体镜头动作（严禁把两个动作或空中翻转180度塞进一条，不许写展示/呈现/氛围感等空词）" }
  ]
}
防变形硬护栏：
- 严格按图片肉眼可见的真实几何和纹理描写（如斜向防滑凹槽不要硬写成棋盘格碳纤维，枪灰哑光金属不要写成亮银）。
- 严禁使用容易诱发 AI 把日用/按摩器具画成武器的危险联想词（如严禁写「钩形弯刃、钩刃、尖钩、利刃、匕首、爪刀」；圆润按摩弧边统一写「平滑弧形金属刮边」「圆润抛光球头」）。
- visualEvidenceMap 列出 3~5 条核心卖点，每条只写 **1 个单一、平稳、不翻转不换端的具体可拍动作**。
- 只能基于用户给的卖点 + 图片肉眼可见事实，严禁编造价格、赠品、销量、认证、医疗功效，严禁广告法极限词。`;

    const userText = `商品名：${hasProductName ? params.productName.trim() : "（用户未填写，请直接仔细观察商品图识别真实产品名称与结构）"}
用户卖点原话：${hasSellingPoints ? params.sellingPoints : "（用户未填写，请严格根据商品图肉眼可见的结构、材质、外形与正常用法提炼）"}
请直接输出产品分析 JSON 对象：`;

    const contentParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
        { type: "text", text: userText },
        ...visionUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ];

    const textConfig: AiConfig = {
        ...config,
        model: config.textModel || config.model || "muse-spark",
    };
    const parsed = await requestEcommerceJson<Record<string, unknown>>(
        textConfig,
        [
            { role: "system", content: systemInstruction },
            { role: "user", content: contentParts },
        ],
        "object",
    );
    const rawMap = Array.isArray(parsed.visualEvidenceMap) ? parsed.visualEvidenceMap : [];
    const inferredName = String(parsed.productName || "").trim();
    return {
        productName: inferredName || (hasProductName ? params.productName.trim() : undefined),
        category: String(parsed.category || inferredName || (hasProductName ? params.productName.trim() : "")).trim(),
        targetUserAndScenario: String(parsed.targetUserAndScenario || "").trim(),
        visualBible: String(parsed.visualBible || "").trim(),
        visualEvidenceMap: rawMap
            .map((item) => {
                const row = item as Record<string, unknown>;
                return {
                    sellingPoint: String(row.sellingPoint || "").trim(),
                    visualAction: String(row.visualAction || "").trim(),
                };
            })
            .filter((x) => x.sellingPoint || x.visualAction),
    };
}

function calcTargetShotCount(totalSec: number): { minShots: number; maxShots: number; recommended: number } {
    if (totalSec <= 12) return { minShots: 2, maxShots: 2, recommended: 2 };
    if (totalSec <= 17) return { minShots: 2, maxShots: 3, recommended: 2 };
    if (totalSec <= 24) return { minShots: 3, maxShots: 3, recommended: 3 };
    if (totalSec <= 35) return { minShots: 4, maxShots: 5, recommended: 4 };
    if (totalSec <= 48) return { minShots: 5, maxShots: 7, recommended: 6 };
    return { minShots: 7, maxShots: 9, recommended: Math.min(9, Math.max(7, Math.round(totalSec / 7.5))) };
}

export async function generateEcommerceStoryboard(
    config: AiConfig,
    params: {
        productName: string;
        sellingPoints: string;
        productAnalysis?: EcommerceProductAnalysis;
        targetDuration: number;
        aspectRatio: "9:16" | "16:9" | "1:1";
        images: EcommerceProductImage[];
    },
): Promise<EcommerceShot[]> {
    const totalSec = Math.max(6, Math.min(180, Math.round(Number(params.targetDuration) || 30)));
    const { minShots, maxShots, recommended } = calcTargetShotCount(totalSec);
    const imageListDesc = params.images
        .map((img, i) => `图${i + 1}（id="${img.id}"，标签：${PRODUCT_IMAGE_TAG_LABELS[img.tag]}，名称：${img.name}）`)
        .join("\n");
    const hasSellingPoints = Boolean(params.sellingPoints.trim());
    const analysisBlock = params.productAnalysis
        ? `【已确认的产品分析（必须严格据此拆镜，严禁套用其他品类动作）】
- 品类与形态：${params.productAnalysis.category}
- 人群与真实使用场景：${params.productAnalysis.targetUserAndScenario}
- 卖点→画面演法对照：
${params.productAnalysis.visualEvidenceMap.map((x, i) => `  ${i + 1}. 卖点「${x.sellingPoint}」→ 画面演法：${x.visualAction}`).join("\n")}`
        : "";

    const systemInstruction = `你是资深短视频带货分镜导演。请基于产品分析，输出一个严格 JSON 数组（不要输出任何 Markdown 解释文字，直接输出 JSON 数组）。

【一、镜数与有长有短的节奏规则】
- 目标总时长约 ${totalSec} 秒，必须拆分为 ${minShots}～${maxShots} 镜（建议 ${recommended} 镜），绝不允许全片压成 1 镜！
- 单镜时长 3～10 秒，必须**有长有短**（例如钩子镜 3～5 秒、场景镜 4～5 秒、核心演示镜 6～9 秒、证据镜 4～6 秒、收尾镜 3～5 秒），各镜时长之和接近 ${totalSec} 秒，绝不允许所有分镜都机械写成同一个秒数！

【二、五大叙事功能位（role 字段）】
- "hook"（钩子镜）：产品最抓眼的一面（全貌特写）
- "scene"（场景镜）：产品在真实使用环境里就位
- "demo"（演示镜）：把核心用法完整演一遍
- "proof"（证据镜）：把一个卖点拍到看得见
- "outro"（收尾镜）：全貌、套装或完成状态
（超过 5 镜时可增加多个 demo / proof 镜；每个功能位拍什么必须严格来自上述产品分析，绝不把别的产品动作套到本品上！）

【三、防产品变形铁律与双层提示词标准（visualPrompt + keyframePrompt）】
1. "visualPrompt"（本镜视频动作与运镜提示词 —— 核心执行指令）：
   - **铁律 A（一镜只做 1 个单一平稳动作）**：绝不允许在单镜里写「先用A端……再平稳翻转/调头/换B端……」的双阶段复杂动作，严禁让手部在镜头中翻转 180° 或大幅旋转异形工具！需要展示不同端或不同功能时，拆成两镜分别拍。
   - **铁律 B（保持商品完整入画 + 原生满屏无模糊边）**：镜头运动以缓慢微推、微拉、轻微跟随为主，严禁推近过猛把产品两端裁出画外（尤其下一镜要接尾帧的镜头，结尾必须保证商品完整在画内且姿态清晰稳定）；竖屏需自然延展上下台面与背景，严禁上下黑边/模糊填充边，严禁凭空加品牌文字或 Logo。
   - **铁律 C（贴合实物柔和描述）**：严禁使用「钩形弯刃、钩刃、尖钩、利刃、爪刀」等易诱发变形的危险词，统一按参考图真实外形（如平滑弧形刮边、圆润球头、一体式镂空框架）描述；严禁「展示、呈现、氛围感、质感拉满、高级感、8K、大师级」等空词！
   - 一句话写清：景别 + 真实场景 + 保持参考图商品外形与姿态不变 + 单一平稳动作 + 轻微平稳镜头运动 + 柔和自然暖光 + 构图（${params.aspectRatio === "9:16" ? "9:16竖屏构图" : params.aspectRatio === "16:9" ? "16:9横屏构图" : "1:1方形构图"}）。
   - 信息密度参照（仅作密度示范，严禁照抄内容）：
     · 「使用特写：保持参考图中手部握持姿势和筋膜刀外形完全不变，不翻转不换端，单手稳稳握住弧形防滑握把，沿小腿外侧平稳缓慢向下单向滑动刮拭，整体结构清晰完整，镜头轻微平稳跟随，柔和自然暖光，9:16竖屏构图」
     · 「使用特写：一只手食指按上门锁的指纹区，指示灯亮起，把手下压推开门，镜头轻微跟随，室内暖光，9:16竖屏构图」
2. "keyframePrompt"（可选首帧静态提示词，仅在用户开启可选首帧列时生效）：
   - 写清：景别 + 真实环境 + 产品完整入画位置与角度 + 手部姿态（若有人手） + 柔和自然暖光 + ${params.aspectRatio === "9:16" ? "9:16 竖屏单画面构图，无拼图、无分屏、无文字水印" : params.aspectRatio === "16:9" ? "16:9 横屏单画面构图，无拼图、无分屏、无文字水印" : "1:1 方形单画面构图，无拼图、无分屏、无文字水印"}。

【四、剪辑口播参考大纲（voiceover 字段，仅作后期真人配音/剪辑备注）】
- 逐镜分工，一镜只讲一个核心点，字数按 **约 4.2 字/秒** 匹配该镜 duration。
- ${
        hasSellingPoints
            ? "只能用用户给的卖点 + 图片肉眼看得见的事实！"
            : "用户未填卖点，只能用产品分析与图片肉眼看得见的客观事实！"
    }严禁编造价格、赠品、销量、功效、专利认证，严禁广告法极限词（第一、最好、顶级、极致、国家级、万能、100%、神器、根治、特效等）。

【五、返回 JSON 每镜字段与「真图直起 vs 尾帧接力」精准判断规则】
- "role": "hook" | "scene" | "demo" | "proof" | "outro"
- "keyframePrompt": 可选静态首帧提示词
- "visualPrompt": 本镜视频动作与运镜提示词（单一平稳动作、不翻转、产品完整入画防变形）
- "voiceover": 本镜剪辑口播参考（仅作后期剪辑备注）
- "refImageIndex": 整数（1 到 ${Math.max(1, params.images.length)}）——**务必优先匹配对应真实单图**：桌面主图/全貌镜选主图，手持使用镜选使用图，盒装/收尾镜选套装图，有几张不同角度真图就充分利用！
- "duration": 整数（3 到 10 之间，有长有短）
- "sameSceneAsPrev": 布尔值（**防变形铁律**）：
  · 第 1 镜恒为 false；
  · 只要本镜与上一镜**切换了场景 / 换用了另一张不同角度的实拍单图 / 从纯静物桌面直接切到人手在身体上使用**，一律填 **false**（直接用本镜对应的真实单图起镜，绝不把残缺或跨场景的上一镜尾帧硬塞给本镜导致产品变形！）；
  · 只有本镜与上一镜处于**同一场景、同一机位延续**（如：同桌面静物→同桌面手伸入拿起产品；或 同机位手持使用前半段→同机位继续平稳使用后半段）时才填 **true**！`;

    const userText = `商品名：${params.productName}
用户卖点原话：${hasSellingPoints ? params.sellingPoints : "（未填写，按产品分析与商品图客观事实）"}
${analysisBlock}
目标总时长：${totalSec} 秒（拆为 ${minShots}~${maxShots} 镜，有长有短）
画幅：${params.aspectRatio}
可用参考图列表：
${imageListDesc || "（暂无图片）"}

请直接输出分镜 JSON 数组：`;

    const visionUrls = await prepareVisionImageUrls(params.images, 4);
    const contentParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
        { type: "text", text: userText },
        ...visionUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ];

    const messages: AiTextMessage[] = [
        { role: "system", content: systemInstruction },
        { role: "user", content: contentParts },
    ];

    const textConfig: AiConfig = {
        ...config,
        model: config.textModel || config.model || "muse-spark",
    };

    const parsed = await requestEcommerceJson<Array<Record<string, unknown>>>(textConfig, messages, "array");
    if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error("分镜表为空，请重试");
    }

    // 程序硬兜底：严格截断不超过 maxShots，并按「跨场景/换真图绝不硬连尾帧 + 尾帧上游镜必保商品完整入画」做防变形校验
    const bounded = parsed.slice(0, maxShots);
    const validRoles: EcommerceShotRole[] = ["hook", "scene", "demo", "proof", "outro"];
    const fallbackRoles: EcommerceShotRole[] = ["hook", "demo", "outro", "proof", "scene"];
    const shots: EcommerceShot[] = bounded.map((row, idx) => {
        const refIdx = Math.max(1, Math.min(params.images.length || 1, Number(row.refImageIndex) || 1));
        const refImg = params.images[refIdx - 1] || params.images[0];
        const rawRole = String(row.role || "").trim().toLowerCase() as EcommerceShotRole;
        const role: EcommerceShotRole = validRoles.includes(rawRole)
            ? rawRole
            : idx === bounded.length - 1
              ? "outro"
              : fallbackRoles[Math.min(idx, fallbackRoles.length - 1)];
        const defaultDur = role === "demo" ? 8 : role === "proof" ? 6 : role === "scene" ? 5 : 5;
        const dur = Math.max(3, Math.min(10, Math.round(Number(row.duration) || defaultDur)));
        const vp = String(row.visualPrompt || "").trim();
        const kfp = String(row.keyframePrompt || "").trim() || (vp ? `静态首帧构图：${vp}，产品完整入画不变形，单画面无拼图无文字水印` : "");
        return {
            id: nanoid(),
            index: idx + 1,
            role,
            keyframePrompt: kfp,
            visualPrompt: vp,
            voiceover: String(row.voiceover || "").trim(),
            refImageId: refImg?.id || "",
            duration: dur,
            sameSceneAsPrev: idx > 0 ? Boolean(row.sameSceneAsPrev) : false,
            status: "idle",
        };
    });

    // 防变形硬护栏：
    // 1) 若本镜切换了不同的真实商品参考图（例如从主图切到手持使用图/套装图），强制关闭跨场景尾帧，直接以对应真实单图起镜！
    // 2) 若上一镜是纯静物桌面且本镜突然出现身体/皮肤部位使用（且有使用图），同样强制绑定使用图并关闭跨场景尾帧！
    // 3) 若下一镜确实开启了同场景尾帧接力，自动给上一镜补上「全程保持商品完整入画，尾帧不得把商品裁出画面」防残缺尾帧！
    const bodyUsageRe = /(?:小腿|大腿|手臂|肩颈|背部|皮肤|面部|脸部|穿戴|上脸|涂抹|刮拭|按压)/;
    const usagePhoto = params.images.find((img) => img.tag === "usage");
    for (let i = 1; i < shots.length; i += 1) {
        const prev = shots[i - 1];
        const cur = shots[i];
        if (cur.refImageId && prev.refImageId && cur.refImageId !== prev.refImageId) {
            cur.sameSceneAsPrev = false;
        }
        const prevIsStillLife = !bodyUsageRe.test(prev.visualPrompt) && !/(?:一只手|单手|双手|手握|拿起)/.test(prev.visualPrompt);
        const curIsBodyUsage = bodyUsageRe.test(cur.visualPrompt);
        if (prevIsStillLife && curIsBodyUsage) {
            cur.sameSceneAsPrev = false;
            if (usagePhoto && cur.refImageId === prev.refImageId) {
                cur.refImageId = usagePhoto.id;
            }
        }
    }
    for (let i = 0; i < shots.length - 1; i += 1) {
        if (shots[i + 1].sameSceneAsPrev) {
            const vp = shots[i].visualPrompt;
            if (vp && !/(?:完整入画|不裁出|完整在画内)/.test(vp)) {
                shots[i].visualPrompt = `${vp}，全程保持商品完整入画、尾帧不裁出画外`;
            }
        }
    }
    return shots;
}

export async function generateShotKeyframeImage(
    config: AiConfig,
    params: {
        visualPrompt: string;
        visualBible?: string;
        refImage: EcommerceProductImage;
        aspectRatio: "9:16" | "16:9" | "1:1";
    },
): Promise<{ url: string; storageKey?: string }> {
    const imgConfig: AiConfig = {
        ...config,
        model: config.imageModel || config.model || "muse-image",
        size: params.aspectRatio,
        count: "1",
    };
    const prompt = [
        "【带货视频分镜首帧定妆图】请严格保持参考图中商品的外形轮廓、部件比例、材质纹理与配色 100% 一致，不要变形、不要加文字或水印。",
        params.visualBible ? `全片统一视觉锚点：${params.visualBible}` : "",
        `本镜首帧画面：${params.visualPrompt}`,
    ]
        .filter(Boolean)
        .join("\n");

    const results = await requestEdit(imgConfig, prompt, [
        {
            id: params.refImage.id,
            name: `${params.refImage.name}.png`,
            type: "image/png",
            dataUrl: params.refImage.dataUrl,
            storageKey: params.refImage.storageKey,
        },
    ]);
    const first = results[0];
    if (!first?.dataUrl) {
        throw new Error("未返回首帧定妆图");
    }
    const stored = await uploadImage(first.dataUrl);
    return { url: stored.url, storageKey: stored.storageKey };
}

export async function synthesizeShotVoiceover(
    config: AiConfig,
    params: { text: string; voice: string; rate?: string },
): Promise<{ url: string; filename: string; durationSec: number; voice: string }> {
    const res = await axios.post<{ url: string; filename: string; duration_sec: number; voice: string }>(
        poolApiUrl(config, "/ecommerce/tts"),
        { text: params.text, voice: params.voice, rate: params.rate || "+0%" },
        { headers: poolHeaders(config), timeout: 60000 },
    );
    return {
        url: res.data.url,
        filename: res.data.filename,
        durationSec: Number(res.data.duration_sec) || 3,
        voice: res.data.voice,
    };
}

export type EcommerceBackendShot = {
    index: number;
    role?: string;
    visual_prompt: string;
    voiceover: string;
    duration: number;
    status: string;
    elapsed_sec?: number;
    video_url?: string;
    audio_url?: string;
    audio_duration?: number;
    error?: string;
    qc_records?: Array<{
        attempt: number;
        passed: boolean;
        reason: string;
        color_shift?: number;
        frames?: Array<{ filename: string; url: string; timestamp: number }>;
    }>;
    qc_frames?: Array<{ filename: string; url: string; timestamp: number }>;
};

export type EcommerceBackendJob = {
    id: string;
    status: "queued" | "running" | "needs_human" | "composing" | "completed" | "failed";
    product_name: string;
    account_id?: string;
    thread_url?: string;
    current_shot_index?: number;
    shots: EcommerceBackendShot[];
    final_video_url?: string;
    final_duration_sec?: number;
    final_frames?: Array<{ filename: string; url: string; timestamp: number }>;
    total_elapsed_sec?: number;
    error?: string;
};

export async function createEcommerceJob(
    config: AiConfig,
    payload: {
        product_name: string;
        aspect_ratio: string;
        voice: string;
        visual_bible?: string;
        transition?: string;
        bgm_url?: string;
        bgm_volume?: number;
        shots: Array<{
            role?: string;
            visual_prompt: string;
            voiceover: string;
            ref_image_url: string;
            keyframe_url?: string;
            duration: number;
            same_scene_as_prev: boolean;
        }>;
    },
): Promise<EcommerceBackendJob> {
    const res = await axios.post<EcommerceBackendJob>(poolApiUrl(config, "/ecommerce/jobs"), payload, {
        headers: poolHeaders(config),
        timeout: 60000,
    });
    return res.data;
}

export async function getEcommerceJob(config: AiConfig, jobId: string): Promise<EcommerceBackendJob> {
    const res = await axios.get<EcommerceBackendJob>(poolApiUrl(config, `/ecommerce/jobs/${jobId}`), {
        headers: poolHeaders(config),
        timeout: 20000,
    });
    return res.data;
}

export async function resumeEcommerceJob(config: AiConfig, jobId: string): Promise<EcommerceBackendJob> {
    const res = await axios.post<EcommerceBackendJob>(poolApiUrl(config, `/ecommerce/jobs/${jobId}/resume`), {}, {
        headers: poolHeaders(config),
        timeout: 20000,
    });
    return res.data;
}

export async function actOnEcommerceShot(
    config: AiConfig,
    jobId: string,
    shotIndex: number,
    action: "retry" | "degrade_kenburns" | "skip",
    prompt?: string,
): Promise<EcommerceBackendJob> {
    const res = await axios.post<EcommerceBackendJob>(
        poolApiUrl(config, `/ecommerce/jobs/${jobId}/shots/${shotIndex}/action`),
        { action, prompt },
        { headers: poolHeaders(config), timeout: 60000 },
    );
    return res.data;
}

export async function composeEcommerceFinalVideo(
    config: AiConfig,
    params: {
        shots: Array<{ videoUrl: string; audioUrl?: string; audioDuration?: number; duration: number; subtitle: string }>;
        aspectRatio: "9:16" | "16:9" | "1:1";
        transition: "cut" | "xfade";
        bgmUrl?: string;
        bgmVolume: number;
    },
): Promise<{ url: string; blob?: Blob; durationSec: number }> {
    const res = await axios.post<{ url: string; filename: string; duration_sec: number; bytes: number }>(
        poolApiUrl(config, "/ecommerce/compose"),
        {
            shots: params.shots.map((s) => ({
                video_url: s.videoUrl,
                audio_url: s.audioUrl || undefined,
                audio_duration: s.audioDuration || undefined,
                duration: s.duration,
                subtitle: s.subtitle,
            })),
            aspect_ratio: params.aspectRatio,
            transition: params.transition,
            bgm_url: params.bgmUrl || undefined,
            bgm_volume: params.bgmVolume,
        },
        { headers: poolHeaders(config), timeout: 300000 },
    );
    let blob: Blob | undefined;
    try {
        const dl = await axios.get<Blob>(withLocalProxy(res.data.url), { responseType: "blob", timeout: 120000 });
        blob = dl.data;
    } catch {
        // fallback to url
    }
    return {
        url: res.data.url,
        blob,
        durationSec: Number(res.data.duration_sec) || 0,
    };
}
