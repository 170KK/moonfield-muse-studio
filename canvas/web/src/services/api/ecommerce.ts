import axios from "axios";
import { nanoid } from "nanoid";

import { requestEdit, requestImageQuestion, type AiTextMessage } from "@/services/api/image";
import { uploadImage } from "@/services/image-storage";
import { buildApiUrl, resolveModelRequestConfig, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import {
    PRODUCT_IMAGE_TAG_LABELS,
    type EcommerceProductAnalysis,
    type EcommerceProductImage,
    type EcommerceShot,
    type EcommerceShotRole,
} from "@/lib/ecommerce-guardrails";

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
    const systemInstruction = `你是资深短视频带货导演。请仔细观察商品图，并结合商品名与卖点，产出一份严格 JSON 格式的「产品可视化拍摄分析」（直接输出 JSON 对象，不要任何 Markdown 代码块或多余文字）：
{
  "category": "明确写出这是什么品类、具体形态与核心结构特征",
  "targetUserAndScenario": "明确写出是谁、在什么真实生活场景下、以什么具体动作使用它",
  "visualBible": "一句话锁死全片统一视觉锚点：固定台面/环境材质 + 固定光线方向与色温（如统一柔和自然暖光，严禁冷蓝偏色）+ 固定出镜人物/手部特征 + 固定产品3~4个不可变形的硬结构特征",
  "visualEvidenceMap": [
    { "sellingPoint": "卖点1（严格来自用户原话或图片肉眼可见事实）", "visualAction": "能把这个卖点拍到让人亲眼看见的具体镜头动作（不许写展示/呈现/氛围感等空词）" }
  ]
}
护栏要求：
- visualEvidenceMap 列出 3~5 条核心卖点及对应的具体「可演出来的画面动作」。
- 只能基于用户给的卖点 + 图片肉眼可见事实，严禁编造价格、赠品、销量、认证、医疗功效，严禁广告法极限词。`;

    const userText = `商品名：${params.productName}
用户卖点原话：${hasSellingPoints ? params.sellingPoints : "（用户未填写，请严格根据商品名与商品图肉眼可见的结构、材质、外形与正常用法提炼）"}
请输出产品分析 JSON：`;

    const contentParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
        { type: "text", text: userText },
        ...params.images.slice(0, 4).map((img) => ({ type: "image_url" as const, image_url: { url: img.dataUrl } })),
    ];

    const textConfig: AiConfig = {
        ...config,
        model: config.textModel || config.model || "muse-spark",
    };
    const raw = await requestImageQuestion(
        textConfig,
        [
            { role: "system", content: systemInstruction },
            { role: "user", content: contentParts },
        ],
        () => {},
    );
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) {
        throw new Error("未能解析产品分析 JSON，请重试");
    }
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const rawMap = Array.isArray(parsed.visualEvidenceMap) ? parsed.visualEvidenceMap : [];
    return {
        category: String(parsed.category || params.productName || "").trim(),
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
    if (totalSec <= 12) return { minShots: 2, maxShots: 3, recommended: 2 };
    if (totalSec <= 18) return { minShots: 3, maxShots: 4, recommended: 3 };
    if (totalSec <= 35) return { minShots: 5, maxShots: 6, recommended: 5 };
    if (totalSec <= 48) return { minShots: 6, maxShots: 8, recommended: 7 };
    return { minShots: 8, maxShots: 10, recommended: Math.min(10, Math.max(8, Math.round(totalSec / 6.2))) };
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

【三、画面提示词标准（visualPrompt 字段）】
- 一句话写清：镜头景别 + 真实场景 + 产品具体动作 + 镜头运动 + 光线 + 构图（${params.aspectRatio === "9:16" ? "竖屏构图" : params.aspectRatio === "16:9" ? "横屏构图" : "方形构图"}）。
- 必须具体可拍，严禁出现「展示、呈现、氛围感、质感拉满、高级感、8K、大师级」等空词或堆砌风格词！
- 信息密度参照（仅作密度示范，严禁照抄内容）：
  · 「使用特写：一只手握着筋膜刀，沿着小腿缓慢刮拭放松，动作平稳舒缓，柔和自然光，真实生活感，竖屏构图」
  · 「使用特写：一只手食指按上门锁的指纹区，指示灯亮起，把手下压推开门，镜头轻微跟随，室内暖光，竖屏构图」

【四、口播分工与护栏（voiceover 字段）】
- 逐镜分工，一镜只讲一个点，字数按 **约 4.5 字/秒** 匹配该镜 duration（例如 4 秒约 18 字，6 秒约 27 字，8 秒约 36 字）。
- ${
        hasSellingPoints
            ? "口播只能用用户给的卖点 + 图片肉眼看得见的事实！"
            : "用户未填卖点，只能用产品分析与图片肉眼看得见的客观事实！"
    }严禁编造价格、赠品、销量、功效、专利认证，严禁广告法极限词（第一、最好、顶级、极致、国家级、万能、100%、神器、根治、特效等）。

【五、返回 JSON 每镜字段】
- "role": "hook" | "scene" | "demo" | "proof" | "outro"
- "visualPrompt": 一句话具体画面提示词
- "voiceover": 本镜口播文案
- "refImageIndex": 整数（1 到 ${Math.max(1, params.images.length)}），每镜只选 1 张参考图
- "duration": 整数（3 到 10 之间，有长有短）
- "sameSceneAsPrev": 布尔值（与上一镜同场景承接结尾画面填 true，换场景填 false，第 1 镜为 false）`;

    const userText = `商品名：${params.productName}
用户卖点原话：${hasSellingPoints ? params.sellingPoints : "（未填写，按产品分析与商品图客观事实）"}
${analysisBlock}
目标总时长：${totalSec} 秒（拆为 ${minShots}~${maxShots} 镜，有长有短）
画幅：${params.aspectRatio}
可用参考图列表：
${imageListDesc || "（暂无图片）"}

请直接输出分镜 JSON 数组：`;

    const contentParts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [
        { type: "text", text: userText },
        ...params.images.slice(0, 4).map((img) => ({ type: "image_url" as const, image_url: { url: img.dataUrl } })),
    ];

    const messages: AiTextMessage[] = [
        { role: "system", content: systemInstruction },
        { role: "user", content: contentParts },
    ];

    const textConfig: AiConfig = {
        ...config,
        model: config.textModel || config.model || "muse-spark",
    };

    const raw = await requestImageQuestion(textConfig, messages, () => {});
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
        throw new Error("模型未返回标准 JSON 分镜表，请重试");
    }
    const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error("分镜表为空，请重试");
    }

    const validRoles: EcommerceShotRole[] = ["hook", "scene", "demo", "proof", "outro"];
    const fallbackRoles: EcommerceShotRole[] = ["hook", "scene", "demo", "proof", "outro"];
    return parsed.map((row, idx) => {
        const refIdx = Math.max(1, Math.min(params.images.length || 1, Number(row.refImageIndex) || 1));
        const refImg = params.images[refIdx - 1] || params.images[0];
        const rawRole = String(row.role || "").trim().toLowerCase() as EcommerceShotRole;
        const role: EcommerceShotRole = validRoles.includes(rawRole)
            ? rawRole
            : idx === parsed.length - 1
              ? "outro"
              : fallbackRoles[Math.min(idx, fallbackRoles.length - 1)];
        const defaultDur = role === "demo" ? 7 : role === "proof" ? 5 : role === "scene" ? 5 : 4;
        const dur = Math.max(3, Math.min(10, Math.round(Number(row.duration) || defaultDur)));
        return {
            id: nanoid(),
            index: idx + 1,
            role,
            visualPrompt: String(row.visualPrompt || "").trim(),
            voiceover: String(row.voiceover || "").trim(),
            refImageId: refImg?.id || "",
            duration: dur,
            sameSceneAsPrev: idx > 0 ? Boolean(row.sameSceneAsPrev) : false,
            status: "idle",
        };
    });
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
        { id: params.refImage.id, name: `${params.refImage.name}.png`, type: "image/png", dataUrl: params.refImage.dataUrl },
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
