import axios from "axios";
import { nanoid } from "nanoid";

import { requestImageQuestion, type AiTextMessage } from "@/services/api/image";
import { buildApiUrl, resolveModelRequestConfig, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import { PRODUCT_IMAGE_TAG_LABELS, type EcommerceProductImage, type EcommerceShot } from "@/lib/ecommerce-guardrails";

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

export async function generateEcommerceStoryboard(
    config: AiConfig,
    params: {
        productName: string;
        sellingPoints: string;
        targetDuration: number;
        aspectRatio: "9:16" | "16:9" | "1:1";
        images: EcommerceProductImage[];
    },
): Promise<EcommerceShot[]> {
    const totalSec = Math.max(5, Math.min(180, Math.round(Number(params.targetDuration) || 30)));
    const shotCount = totalSec <= 10 ? 1 : Math.max(2, Math.ceil(totalSec / 8.5));
    const avgSec = Math.min(10, Math.max(4, Math.round(totalSec / shotCount)));
    const imageListDesc = params.images
        .map((img, i) => `图${i + 1}（id="${img.id}"，标签：${PRODUCT_IMAGE_TAG_LABELS[img.tag]}，名称：${img.name}）`)
        .join("\n");
    const hasSellingPoints = Boolean(params.sellingPoints.trim());

    const systemInstruction = `你是资深短视频带货分镜导演。请根据商品信息与商品图，输出一个严格 JSON 数组（不要输出任何 Markdown 解释文字，直接输出 JSON 数组）。
必须严格遵守以下规则：
1. 总目标时长约 ${totalSec} 秒，拆分为 ${shotCount} 个分镜；单镜时长 4~10 秒（Muse 最长支持 10 秒，请按镜头节奏灵活分配各镜时长，如 5秒/7秒/8秒/10秒，各镜时长之和接近 ${totalSec} 秒，不要机械地全写成同一个数字）。
2. 每镜字段：
   - "visualPrompt": 画面提示词，必须是一句话、简单直白：只写「拍什么 + 产品动作 + 镜头怎么走 + 光线」，严禁堆砌 8K/大师级/赛博朋克/虚幻引擎等风格词。
   - "voiceover": 本镜口播文案（中文自然口语，字数匹配本镜时长，约每秒 3.5~4 字）。
     【严格合规护栏】${
         hasSellingPoints
             ? "口播只能使用用户给出的卖点 + 图片里肉眼看得见的事实！"
             : "用户未手动填写卖点，请结合商品名与商品图里肉眼看得见的外形、结构、材质与正常使用方式客观提炼卖点来写口播！"
     }严禁编造任何价格、促销、赠品、销量、专利/权威认证、医疗功效；严禁使用广告法极限词（如第一、最好、顶级、极致、国家级、万能、100%、神器、根治、特效、全网最低等）。
   - "refImageIndex": 整数（1 到 ${Math.max(1, params.images.length)}），每镜只选一张最合适的参考图；优先选主图和使用图，尽量避免不必要的套装图。
   - "duration": 整数（4 到 10 之间）。
   - "sameSceneAsPrev": 布尔值，若与上一镜处于同一场景需要承接上一镜结尾画面继续拍，填 true，否则填 false（第 1 镜为 false）。`;

    const userText = `商品名：${params.productName}
用户卖点原话：${hasSellingPoints ? params.sellingPoints : "（未填写，请根据商品名与商品图客观提炼可见卖点）"}
目标总时长：${totalSec} 秒
画幅：${params.aspectRatio}
可用参考图列表：
${imageListDesc || "（暂无图片）"}

请直接输出 ${shotCount} 个分镜的 JSON 数组：`;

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

    return parsed.map((row, idx) => {
        const refIdx = Math.max(1, Math.min(params.images.length || 1, Number(row.refImageIndex) || 1));
        const refImg = params.images[refIdx - 1] || params.images[0];
        const dur = Math.max(3, Math.min(10, Math.round(Number(row.duration) || avgSec)));
        return {
            id: nanoid(),
            index: idx + 1,
            visualPrompt: String(row.visualPrompt || "").trim(),
            voiceover: String(row.voiceover || "").trim(),
            refImageId: refImg?.id || "",
            duration: dur,
            sameSceneAsPrev: idx > 0 ? Boolean(row.sameSceneAsPrev) : false,
            status: "idle",
        };
    });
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
