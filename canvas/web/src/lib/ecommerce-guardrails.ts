export type ProductImageTag = "main" | "usage" | "bundle";
export type EcommerceShotRole = "hook" | "scene" | "demo" | "proof" | "outro";

export const SHOT_ROLE_META: Record<EcommerceShotRole, { label: string; color: string; hint: string }> = {
    hook: { label: "钩子镜", color: "magenta", hint: "产品最抓眼的一面（全貌特写）" },
    scene: { label: "场景镜", color: "cyan", hint: "产品在真实使用环境里就位" },
    demo: { label: "演示镜", color: "blue", hint: "把核心用法完整演一遍" },
    proof: { label: "证据镜", color: "purple", hint: "把一个卖点拍到看得见" },
    outro: { label: "收尾镜", color: "green", hint: "全貌、套装或完成状态" },
};

export type EcommerceProductAnalysis = {
    productName?: string;
    category: string;
    targetUserAndScenario: string;
    visualBible: string; // 全片视觉锚点（台面材质/统一光线色温/人物手部特征/产品硬结构）
    visualEvidenceMap: Array<{ sellingPoint: string; visualAction: string }>;
};

export type EcommerceProductImage = {
    id: string;
    name: string;
    dataUrl: string;
    storageKey?: string;
    tag: ProductImageTag;
    sourceNodeId?: string;
};

export type EcommerceShot = {
    id: string;
    index: number;
    role?: EcommerceShotRole;
    keyframePrompt?: string;
    visualPrompt: string;
    voiceover: string;
    refImageId: string;
    duration: number; // 3~10s
    sameSceneAsPrev: boolean;
    status: "idle" | "generating" | "done" | "error";
    error?: string;
    canvasNodeId?: string;
    keyframeNodeId?: string;
    keyframePromptNodeId?: string;
    videoPromptNodeId?: string;
    keyframeUrl?: string;
    keyframeStorageKey?: string;
    keyframeStatus?: "idle" | "generating" | "done" | "error";
    videoUrl?: string;
    videoStorageKey?: string;
    audioUrl?: string;
    audioDuration?: number;
};

export type EcommerceProjectState = {
    productName: string;
    sellingPoints: string;
    productAnalysis?: EcommerceProductAnalysis;
    workflowGroupId?: string;
    canvasGroupId?: string;
    bibleNodeId?: string;
    useSharedThread?: boolean;
    useAiKeyframes?: boolean; // 默认 false：直接用真实商品原图生视频+尾帧串联，避免 AI 二次重画产品变形
    sharedThreadUrl?: string;
    sharedAccountId?: string;
    backendJobId?: string;
    targetDuration: number;
    aspectRatio: "9:16" | "16:9" | "1:1";
    voice: string;
    transition: "cut" | "xfade";
    bgmUrl?: string;
    bgmName?: string;
    bgmVolume: number;
    images: EcommerceProductImage[];
    shots: EcommerceShot[];
};

export type VoiceoverWarning = {
    type: "ad_law" | "unverified_claim";
    matched: string;
    reason: string;
};

// 广告法极限词 / 违禁词
const AD_LAW_WORDS = [
    "第一", "唯一", "最好", "最佳", "最优", "最全", "最强", "最低", "最高", "极致", "顶级", "极品",
    "国家级", "世界级", "全网最低", "全网第一", "销量第一", "排名第一", "绝对", "100%", "百分百",
    "永久", "万能", "神器", "天花板", "秒杀全网", "无敌", "根治", "包治", "特效", "立竿见影",
    "药效", "医疗级", "纯天然无害", "零副作用", "史无前例", "绝无仅有",
];

// 禁止编造的价格、赠品、销量、认证类词（若用户原卖点里没写，则标黄告警）
const FABRICATION_PATTERNS: Array<{ regex: RegExp; label: string }> = [
    { regex: /(?:¥|￥)\s*\d+|\d+\s*(?:元|块钱|块|折)|(?:限时|今日|直播间)?(?:特价|秒杀价|到手价|立减|半价|骨折价)/g, label: "疑似编造价格/促销" },
    { regex: /(?:免费送|买一送一|拍一发二|下单即送|送赠品|额外赠送|白送)/g, label: "疑似编造赠品" },
    { regex: /(?:爆卖|热销|累计卖出|月销|已售)\s*\d+|(?:百万|十万|万单)好评/g, label: "疑似编造销量" },
    { regex: /(?:权威认证|国家专利|专利认证|质检认证|FDA|SGS|临床验证|医院推荐|医生推荐)/gi, label: "疑似编造认证/背书" },
];

// 画面提示词里容易让 Muse 过拟合或流于空洞的词
const STYLE_SPAM_WORDS = [
    "8K", "4K", "大师级", "杰作", "虚幻引擎", "Unreal Engine", "Octane", "赛博朋克", "超现实", "HDR", "电影级渲染",
    "氛围感", "质感拉满", "高级感", "展示", "呈现",
];

export function auditVoiceover(voiceover: string, userSellingPoints: string): VoiceoverWarning[] {
    const text = (voiceover || "").trim();
    if (!text) return [];
    const source = (userSellingPoints || "").trim();
    const warnings: VoiceoverWarning[] = [];
    const seen = new Set<string>();

    for (const word of AD_LAW_WORDS) {
        if (text.includes(word) && !seen.has(`ad:${word}`)) {
            seen.add(`ad:${word}`);
            warnings.push({
                type: "ad_law",
                matched: word,
                reason: `含广告法敏感/极限词「${word}」，建议删除或改写`,
            });
        }
    }

    for (const rule of FABRICATION_PATTERNS) {
        const matches = text.match(rule.regex) || [];
        for (const m of matches) {
            const clean = m.trim();
            if (!clean || source.includes(clean) || seen.has(`fab:${clean}`)) continue;
            seen.add(`fab:${clean}`);
            warnings.push({
                type: "unverified_claim",
                matched: clean,
                reason: `${rule.label}「${clean}」（用户卖点未提及，请核实或删除）`,
            });
        }
    }

    return warnings;
}

export function auditVisualPrompt(prompt: string): string[] {
    const text = (prompt || "").trim();
    if (!text) return [];
    const hits = STYLE_SPAM_WORDS.filter((w) => new RegExp(w, "i").test(text));
    if (/(?:翻转|调头|换另一端|换另一头|180度|空中旋转|再换用)/.test(text)) {
        hits.push("⚠单镜翻转易变形（建议单向动作）");
    }
    if (/(?:钩形弯刃|钩刃|利刃|锋利刀刃|爪刀|锯齿刃)/.test(text)) {
        hits.push("⚠尖锐刃/钩词易诱发变形（建议改用平滑弧边）");
    }
    return hits;
}

export const PRODUCT_IMAGE_TAG_LABELS: Record<ProductImageTag, string> = {
    main: "主图",
    usage: "使用图",
    bundle: "套装图",
};

export const ECOMMERCE_VOICES = [
    { value: "xiaoxiao", label: "晓晓 · 亲切带货女声（推荐）" },
    { value: "xiaoyi", label: "晓伊 · 活泼种草女声" },
    { value: "yunxi", label: "云希 · 阳光男声" },
    { value: "yunjian", label: "云健 · 沉稳专业男声" },
    { value: "xiaobei", label: "晓北 · 接地气东北女声" },
];
