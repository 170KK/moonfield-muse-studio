import axios from "axios";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { dataUrlToFile, readFileAsDataUrl } from "@/lib/image-utils";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio } from "@/lib/media-size";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { boolConfig, buildApiUrl, decodeChannelModel, modelOptionName, resolveModelRequestConfig, resolveModelScript, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import { runModelPlugin } from "./model-plugin";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

type FollowupMediaPayload = {
    kind: "video" | "image" | "audio";
    url: string;
    filename?: string;
    bytes?: number;
    mime?: string;
    w?: number;
    h?: number;
};
type FollowupStepPayload = { type: "text"; text: string } | { type: "media"; media_index: number };
type FollowupHistoryItem = { role: "user" | "muse"; text: string; options?: string[] };

type VideoResponse = {
    recoverable?: boolean;
    id: string;
    status?: string;
    progress?: number;
    stage_text?: string;
    error?: { message?: string };
    url?: string;
    result_url?: string;
    video_url?: string;
    content?: { video_url?: string; url?: string } | null;
    thread_url?: string;
    account?: string;
    reply_text?: string;
    bubbles?: string[];
    media_items?: FollowupMediaPayload[];
    steps?: FollowupStepPayload[];
    history?: FollowupHistoryItem[];
    media_kind?: string;
    needs_input?: boolean;
    options?: string[];
};
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };
export type VideoProgressInfo = { progress?: number; stageText?: string };
type RequestOptions = { directPlayback?: boolean; retrieve?: boolean; signal?: AbortSignal; onProgress?: (info: VideoProgressInfo) => void };
type VideoMediaOptions = RequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; threadUrl?: string; accountId?: string };
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export class MuseNeedInputClientError extends Error {
    threadUrl: string;
    accountId?: string;
    replyText: string;
    options: string[];
    constructor(payload: { threadUrl: string; accountId?: string; replyText: string; options?: string[] }) {
        super(payload.replyText || "Muse 需要你确认或选择选项后继续生成");
        this.name = "MuseNeedInputClientError";
        this.threadUrl = payload.threadUrl;
        this.accountId = payload.accountId;
        this.replyText = payload.replyText;
        this.options = payload.options || [];
    }
}

export function isMuseNeedInputError(error: unknown): error is MuseNeedInputClientError {
    return error instanceof MuseNeedInputClientError || (error instanceof Error && error.name === "MuseNeedInputClientError");
}

export type VideoGenerationResult = {
    blob?: Blob;
    url?: string;
    mimeType?: string;
    museThreadUrl?: string;
    museAccountId?: string;
    museReplyText?: string;
};
export type MuseFollowupMediaItem = {
    kind: "video" | "image" | "audio";
    url: string;
    blob?: Blob;
    dataUrl?: string;
    mimeType?: string;
    width?: number;
    height?: number;
};

export type MuseFollowupResult = {
    kind: "video" | "image" | "audio" | "text" | "sync";
    replyText: string;
    bubbles: string[];
    mediaItems: MuseFollowupMediaItem[];
    steps: Array<{ type: "text"; text: string } | { type: "media"; mediaIndex: number }>;
    history?: Array<{ role: "user" | "muse"; text: string; options?: string[] }>;
    options?: string[];
    threadUrl: string;
    accountId?: string;
    blob?: Blob;
    url?: string;
    mimeType?: string;
};
export type VideoGenerationTask = { id: string; provider: "openai" | "gemini" | "plugin"; model: string };
type GeminiInlineData = { bytesBase64Encoded: string; mimeType: string };
type GeminiVideoOperation = {
    name?: string;
    done?: boolean;
    error?: { message?: string };
    response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
};
export type VideoGenerationTaskState =
    | { status: "pending" }
    | { status: "completed"; result: VideoGenerationResult }
    | { status: "needs_input"; threadUrl: string; accountId?: string; replyText: string; options: string[] }
    | { status: "failed"; error: string; recoverable?: boolean };

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */
const pluginVideoResults = new Map<string, VideoGenerationResult>();

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

export async function waitForVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    let failures = 0;
    let retrieve = options?.retrieve;
    while (!options?.signal?.aborted) {
        try {
            const state = await pollVideoGenerationTask(config, task, { ...options, retrieve });
            retrieve = false;
            failures = 0;
            if (state.status === "completed") return state.result;
            if (state.status === "needs_input") {
                throw new MuseNeedInputClientError({
                    threadUrl: state.threadUrl,
                    accountId: state.accountId,
                    replyText: state.replyText,
                    options: state.options,
                });
            }
            if (state.status === "failed") throw videoTaskFailed(state.error, state.recoverable);
        } catch (error) {
            if (options?.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
                throw error;
            }
            if (isVideoTaskFailed(error) || isMuseNeedInputError(error) || (error instanceof Error && error.name === "VideoRetrievalFailed")) throw error;
            if (++failures >= 4) throw new Error("查询视频中断，请检查连接后重新取回原任务。" + (error instanceof Error ? error.message : ""));
            options?.onProgress?.({ stageText: "暂时无法查询，正在重连（" + failures + "/3），不会重复生成" });
        }
        await delay(2500, options?.signal);
    }
    throw new DOMException("Aborted", "AbortError");
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

function videoTaskFailed(message: string, recoverable = false) {
    const error = new Error(message);
    error.name = recoverable ? "VideoRetrievalFailed" : "VideoTaskFailed";
    return error;
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const selectedModel = (config.model || config.videoModel).trim();
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    if (script) return createPluginVideoTask(requestConfig, selectedModel, script, prompt, references, options);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (requestConfig.apiFormat === "gemini") return createGeminiVideoTask(requestConfig, selectedModel, prompt, references, options);
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, options);
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "plugin") {
        const result = pluginVideoResults.get(task.id);
        return result ? { status: "completed", result } : { status: "failed", error: apiText("pluginVideoExpired") };
    }
    const channel = decodeChannelModel(task.model);
    if (channel && !config.channels.some((item) => item.id === channel.channelId && item.models.some((m) => m.name === channel.model))) {
        return { status: "failed", recoverable: true, error: "原视频渠道或模型已移除，请恢复配置后重新取回" };
    }
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (task.provider === "gemini") return pollGeminiVideoTask(requestConfig, task, options);
    return pollOpenAIVideoTask(requestConfig, task, options);
}

async function createPluginVideoTask(config: AiConfig, model: string, script: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const result = videoPluginResult(
        await runModelPlugin({
            capability: "video",
            script,
            config,
            prompt,
            images: refs,
            videos,
            audios,
            params: {
                seconds: normalizeVideoSeconds(config.videoSeconds),
                size: normalizeVideoSize(config.size, config.vquality),
                resolution: normalizeVideoResolution(config.vquality),
                ratio: videoAspectRatio(config.size),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                watermark: boolConfig(config.videoWatermark, false),
                mode: resolveVideoMode(config.videoMode, refs.length),
            },
            signal: options?.signal,
        }),
    );
    const id = nanoid();
    pluginVideoResults.set(id, result);
    return { id, provider: "plugin", model };
}

function videoPluginResult(result: unknown): VideoGenerationResult {
    if (result instanceof Blob) return { blob: result };
    if (typeof result === "string") return { url: result, mimeType: "video/mp4" };
    if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        if (record.blob instanceof Blob) return { blob: record.blob };
        const url = [record.url, record.video_url, record.result_url].find((value) => typeof value === "string" && value) as string | undefined;
        if (url) return { url, mimeType: "video/mp4" };
    }
    throw new Error(apiText("scriptNoVideo"));
}

function isLocalMuseVideo(url: string) {
    return /^http:\/\/(?:127\.0\.0\.1|localhost):18620\/v1\/media\/[^/?#]+\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(url);
}

export async function storeGeneratedVideo(result: VideoGenerationResult, onCached?: (file: UploadedFile) => void): Promise<UploadedFile> {
    if (result.url && isLocalMuseVideo(result.url)) {
        const fallback = { url: result.url, storageKey: "", bytes: result.blob?.size || 0, mimeType: "video/mp4" };
        if (!result.blob && onCached) {
            void videoResultFromUrl(result.url).then(async ({ blob }) => {
                if (blob) onCached(await uploadMediaFile(blob, "video"));
            }).catch(() => { /* The local copy remains playable. */ });
            return fallback;
        }
        if (!result.blob) return fallback;
        // Keep the pool copy playable if the browser blocks IndexedDB or media decoding.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                uploadMediaFile(result.blob, "video"),
                new Promise<UploadedFile>((resolve) => { timer = setTimeout(() => resolve(fallback), 5000); }),
            ]);
        } catch {
            return fallback;
        } finally {
            clearTimeout(timer);
        }
    }
    if (result.blob) return uploadMediaFile(result.blob, "video");
    if (result.url) {
        try {
            return await uploadMediaFile(result.url, "video");
        } catch {
            return { url: result.url, storageKey: "", bytes: 0, mimeType: result.mimeType || "video/mp4" };
        }
    }
    throw new Error(apiText("noPlayableVideo"));
}

async function createOpenAIVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const images = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const ratio = inferVideoRatio(config.size || "16:9");
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", normalizeVideoSeconds(config.videoSeconds));
    body.append("size", normalizeVideoSize(config.size, config.vquality) || "1280x720");
    if (ratio && ratio !== "auto") {
        body.append("ratio", ratio);
    }
    body.append("resolution_name", normalizeVideoResolution(config.vquality));
    body.append("fps", String(Math.max(30, Math.min(60, Math.floor(Number(config.videoFps) || 30)))));
    body.append("generate_audio", String(boolConfig(config.videoGenerateAudio, true)));
    body.append("watermark", String(boolConfig(config.videoWatermark, false)));
    body.append("mode", mode);
    if (options?.threadUrl) body.append("thread_url", options.threadUrl);
    if (options?.accountId) body.append("account_id", options.accountId);
    if (mode === "frames" || mode === "frames_strict") {
        if (images[0]) {
            body.append("first_frame", images[0], "first.png");
            body.append("images", images[0], "first.png");
        }
        if (images[1]) {
            body.append("last_frame", images[1], "last.png");
            body.append("images", images[1], "last.png");
        }
    } else {
        images.forEach((file, idx) => {
            body.append("image[]", file, `ref_${idx + 1}.png`);
            body.append("images", file, `ref_${idx + 1}.png`);
        });
    }
    videos.forEach((file) => body.append("video[]", file));
    audios.forEach((file) => body.append("audio[]", file));
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(aiApiUrl(config, "/videos"), body, { headers: aiHeaders(config), signal: options?.signal })).data);
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const endpoint = aiApiUrl(config, `/videos/${task.id}`);
        const request = { headers: aiHeaders(config), signal: options?.signal, timeout: 10000 };
        const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(endpoint, request)).data);
        if (video.status === "failed" && video.recoverable) {
            if (!options?.retrieve) return { status: "failed", recoverable: true, error: (video.error?.message || "视频尚未取回") + "，可重新取回" };
            await axios.post(endpoint + "/retrieve", null, request);
            options.onProgress?.({ progress: 88, stageText: "正在原 Muse 对话中查找成片…" });
            return { status: "pending" };
        }
        const museMeta = {
            museThreadUrl: video.thread_url || undefined,
            museAccountId: video.account || undefined,
            museReplyText: video.reply_text || undefined,
        };
        const url = videoResultUrl(video);
        if (url) {
            options?.onProgress?.({
                progress: 95,
                stageText: "视频已保存，正在打开播放器…",
            });
            if (options?.directPlayback && isLocalMuseVideo(url)) return { status: "completed", result: { url, ...museMeta } };
            return { status: "completed", result: { ...(await videoResultFromUrl(url, options)), url, ...museMeta } };
        }
        if (video.status === "completed") {
            options?.onProgress?.({
                progress: 95,
                stageText: "视频已生成完毕，正在拉取视频流至画布缓存...",
            });
            const content = await axios.get<Blob>(aiApiUrl(config, `/videos/${task.id}/content`), { headers: aiHeaders(config), responseType: "blob", signal: options?.signal });
            await assertVideoBlob(content.data);
            return { status: "completed", result: { blob: content.data, ...museMeta } };
        }
        if (video.status === "needs_input" || video.needs_input) {
            return {
                status: "needs_input",
                threadUrl: video.thread_url || "",
                accountId: video.account || undefined,
                replyText: video.reply_text || readApiErrorMessage(video.error?.message) || "Muse 需要你确认或选择选项",
                options: Array.isArray(video.options) ? video.options : [],
            };
        }
        if (video.status === "failed" || video.status === "cancelled") return { status: "failed", error: readApiErrorMessage(video.error?.message) || apiText("videoGenerationFailed") };
        if (typeof video.progress === "number" || video.stage_text) {
            options?.onProgress?.({
                progress: typeof video.progress === "number" ? video.progress : undefined,
                stageText: video.stage_text || undefined,
            });
        }
        return { status: "pending" };
    } catch (error) {
        if (isVideoTaskFailed(error)) throw error;
        if (axios.isAxiosError(error) && [401, 403, 404].includes(error.response?.status || 0)) {
            return { status: "failed", recoverable: true, error: error.response?.status === 404 ? "找不到原视频任务，请检查号池记录" : "号池认证失败，请检查配置后重新取回" };
        }
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

async function videoResultFromUrl(url: string, options?: RequestOptions): Promise<VideoGenerationResult> {
    try {
        const response = await axios.get<Blob>(withLocalProxy(url), { responseType: "blob", signal: options?.signal, timeout: isLocalMuseVideo(url) ? 10000 : undefined });
        await assertVideoBlob(response.data);
        return { blob: response.data };
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        if (isLocalMuseVideo(url) && axios.isAxiosError(error) && error.response?.status === 404) {
            throw videoTaskFailed("Muse 已完成，但本地视频文件不存在，请检查号池媒体目录");
        }
        return { url, mimeType: "video/mp4" };
    }
}

async function createGeminiVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const images = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else {
        instance.referenceImages = images.map((dataUrl) => ({ image: parseDataUrlInline(dataUrl), referenceType: "asset" }));
    }
    if (videos[0]) instance.video = await fileToGeminiInline(videos[0]);
    if (audios[0]) instance.audio = await fileToGeminiInline(audios[0]);
    try {
        const created = unwrapEnvelope((await axios.post<ApiEnvelope<GeminiVideoOperation>>(geminiVideoUrl(config, model, "predictLongRunning"), {
            instances: [instance],
            parameters: {
                aspectRatio: videoAspectRatio(config.size),
                durationSeconds: Number(normalizeVideoSeconds(config.videoSeconds)) || 8,
                resolution: normalizeVideoResolution(config.vquality),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                addWatermark: boolConfig(config.videoWatermark, false),
            },
        }, { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("noVideoTask"));
        if (!created.name) throw new Error(apiText("noVideoTaskId"));
        return { id: created.name, provider: "gemini", model };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskCreateFailed")));
    }
}

async function pollGeminiVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const state = unwrapEnvelope((await axios.get<ApiEnvelope<GeminiVideoOperation>>(geminiOperationUrl(config, task.id), { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("videoTaskQueryFailed"));
        if (state.error) return { status: "failed", error: readApiErrorMessage(state.error.message) || apiText("videoGenerationFailed") };
        if (!state.done) return { status: "pending" };
        const uri = state.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
        if (!uri) return { status: "failed", error: apiText("noPlayableVideo") };
        const url = uri.includes("key=") ? uri : `${uri}${uri.includes("?") ? "&" : "?"}key=${config.apiKey}`;
        return { status: "completed", result: await videoResultFromUrl(url, options) };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("videoModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
}

function geminiVideoBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiVideoUrl(config: Pick<AiConfig, "baseUrl">, model: string, action: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/models/${encodeURIComponent(modelOptionName(model).replace(/^models\//, ""))}:${action}`);
}

function geminiOperationUrl(config: Pick<AiConfig, "baseUrl">, name: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/${name.replace(/^\//, "")}`);
}

function geminiVideoHeaders(config: Pick<AiConfig, "apiKey">) {
    return { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" };
}

function videoAspectRatio(size: string) {
    const ratio = inferVideoRatio(size);
    return ratio === "auto" ? "16:9" : ratio;
}

function parseDataUrlInline(dataUrl: string, fallbackType = "image/png"): GeminiInlineData {
    const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    return { bytesBase64Encoded: match?.[2] || "", mimeType: match?.[1] || fallbackType };
}

async function fileToGeminiInline(file: File): Promise<GeminiInlineData> {
    return parseDataUrlInline(await readFileAsDataUrl(file), file.type || "application/octet-stream");
}

async function referenceMediaToFile(item: { name: string; type?: string; url?: string; storageKey?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio", options?: RequestOptions) {
    let blob = item.storageKey ? await getMediaBlob(item.storageKey) : null;
    if (!blob) {
        const url = item.storageKey ? await resolveMediaUrl(item.storageKey, item.url || "") : item.url || "";
        if (!url) throw new Error(apiText(errorKey));
        try {
            blob = await (await fetch(url, { signal: options?.signal })).blob();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(apiText(errorKey));
        }
    }
    if (!blob.size) throw new Error(apiText(errorKey));
    return new File([blob], item.name || fallbackName, { type: item.type || blob.type || "application/octet-stream" });
}

function normalizeVideoSeconds(value: string) {
    return clampVideoSeconds(value);
}

function resolveVideoMode(mode: string | undefined, imageCount: number) {
    if (mode === "frames_strict") return imageCount > 2 ? "reference_strict" : "frames_strict";
    if (mode === "reference_strict" || mode === "strict") return mode;
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (value === "auto") return null;
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value || "16:9");
    if (ratio === "auto") return null;
    return computeVideoSize(resolution || "720", ratio);
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

export async function openMuseInspectWindow(
    config: AiConfig,
    params: { taskId?: string; accountId?: string; threadUrl?: string },
    wait?: { signal: AbortSignal; onProgress: (progress?: number) => void; onOpening: () => void },
): Promise<{ ok: boolean; id?: string; url?: string }> {
    const selectedModel = (config.model || config.videoModel || config.imageModel || "muse-video").trim();
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    // 旧版号池在缺少线程时会打开首页，先核对选中卡片的任务。
    const validThread = (url?: string) => /^https:\/\/muse\.ai\/thread\/(?!new(?:[/?#]|$))[\w-]+\/?(?:[?#].*)?$/.test(url || "");
    const taskId = params.taskId;
    if (taskId) {
        const url = aiApiUrl(requestConfig, `/videos/${encodeURIComponent(taskId)}`);
        while (true) {
            const response = await axios.get<ApiVideoResponse>(url, {
                headers: aiHeaders(requestConfig), timeout: 10000, signal: wait?.signal,
            });
            const task = unwrapVideoResponse(response.data);
            if (task.id && task.id !== taskId) throw new Error("返回的任务与选中视频不匹配");
            if (task.account && validThread(task.thread_url)) {
                params = { taskId, accountId: task.account, threadUrl: task.thread_url };
                break;
            }
            if (task.status === "failed" || task.status === "cancelled") throw new Error("任务已失败或取消，没有可打开的 Muse 对话");
            if (!wait || !["queued", "pending", "processing", "running", "generating"].includes(task.status || "")) {
                throw new Error("这张视频卡片没有可打开的 Muse 对话");
            }
            wait.onProgress(task.progress);
            await delay(2000, wait.signal);
        }
    } else if (params.threadUrl && (!params.accountId || !validThread(params.threadUrl))) {
        throw new Error("这张卡片的 Muse 对话尚未就绪，请稍后再试");
    }
    wait?.signal.throwIfAborted();
    wait?.onOpening();
    const res = await axios.post<{ ok: boolean; id?: string; url?: string }>(
        aiApiUrl(requestConfig, "/muse/inspect"),
        {
            task_id: params.taskId || undefined,
            account_id: params.accountId || undefined,
            thread_url: params.threadUrl || undefined,
        },
        { headers: aiHeaders(requestConfig, "application/json"), timeout: 30000, signal: wait?.signal },
    );
    return res.data;
}

export async function sendMuseFollowup(
    config: AiConfig,
    params: {
        threadUrl?: string;
        accountId?: string;
        prompt?: string;
        expect?: "video" | "image" | "any";
        images?: string[];
        syncOnly?: boolean;
    },
    options?: RequestOptions,
): Promise<MuseFollowupResult> {
    const selectedModel = (config.model || config.videoModel || config.imageModel || "muse-video").trim();
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const created = (
        await axios.post<VideoResponse>(
            aiApiUrl(requestConfig, "/muse/followup"),
            {
                thread_url: params.threadUrl || undefined,
                account_id: params.accountId || undefined,
                prompt: params.prompt || "",
                expect: params.expect || "any",
                images: params.images?.length ? params.images : undefined,
                sync_only: Boolean(params.syncOnly),
            },
            { headers: aiHeaders(requestConfig, "application/json"), signal: options?.signal },
        )
    ).data;
    if (!created?.id) throw new Error("创建 Muse 对话任务失败");
    while (!options?.signal?.aborted) {
        try {
            const state = (
                await axios.get<VideoResponse>(aiApiUrl(requestConfig, `/muse/followup/${created.id}`), {
                    headers: aiHeaders(requestConfig),
                    signal: options?.signal,
                })
            ).data;
            if (typeof state.progress === "number" || state.stage_text) {
                options?.onProgress?.({
                    progress: typeof state.progress === "number" ? state.progress : undefined,
                    stageText: state.stage_text || undefined,
                });
            }
            if (state.status === "failed" || state.status === "cancelled") {
                throw videoTaskFailed(readApiErrorMessage(state.error?.message) || "Muse 对话失败");
            }
            if (state.status === "completed") {
                const threadUrl = state.thread_url || params.threadUrl || "";
                const accountId = state.account || params.accountId;
                if (params.syncOnly || state.media_kind === "sync") {
                    return {
                        kind: "sync",
                        replyText: "",
                        bubbles: [],
                        mediaItems: [],
                        steps: [],
                        history: Array.isArray(state.history) ? state.history : [],
                        threadUrl,
                        accountId,
                    };
                }

                const rawMediaList: FollowupMediaPayload[] =
                    Array.isArray(state.media_items) && state.media_items.length > 0
                        ? state.media_items
                        : (() => {
                              const legacyUrl = videoResultUrl(state) || state.url || "";
                              if (!legacyUrl || (state.media_kind !== "video" && state.media_kind !== "image" && state.media_kind !== "audio")) {
                                  return [];
                              }
                              return [{ kind: state.media_kind, url: legacyUrl }];
                          })();

                const hydratedMedia: MuseFollowupMediaItem[] = [];
                for (let idx = 0; idx < rawMediaList.length; idx += 1) {
                    const item = rawMediaList[idx];
                    if (!item?.url) continue;
                    if (item.kind === "video") {
                        options?.onProgress?.({
                            progress: 94,
                            stageText: `正在加载 Muse 生成的视频 (${idx + 1}/${rawMediaList.length}) 到画布...`,
                        });
                        const res = await videoResultFromUrl(item.url, options);
                        hydratedMedia.push({
                            kind: "video",
                            url: res.url || item.url,
                            blob: res.blob,
                            mimeType: res.mimeType || item.mime || "video/mp4",
                            width: item.w || undefined,
                            height: item.h || undefined,
                        });
                    } else if (item.kind === "image") {
                        options?.onProgress?.({
                            progress: 93,
                            stageText: `正在加载 Muse 生成的高清图片 (${idx + 1}/${rawMediaList.length}) 到画布...`,
                        });
                        let dataUrl = item.url;
                        try {
                            const imgRes = await axios.get<Blob>(withLocalProxy(item.url), { responseType: "blob", signal: options?.signal });
                            dataUrl = await readFileAsDataUrl(new File([imgRes.data], "muse.png", { type: imgRes.data.type || "image/png" }));
                        } catch {
                            // fallback to url
                        }
                        hydratedMedia.push({
                            kind: "image",
                            url: item.url,
                            dataUrl,
                            mimeType: item.mime || "image/png",
                            width: item.w || undefined,
                            height: item.h || undefined,
                        });
                    } else if (item.kind === "audio") {
                        let audioBlob: Blob | undefined;
                        try {
                            const audRes = await axios.get<Blob>(withLocalProxy(item.url), { responseType: "blob", signal: options?.signal });
                            audioBlob = audRes.data;
                        } catch {
                            // fallback to url
                        }
                        hydratedMedia.push({
                            kind: "audio",
                            url: item.url,
                            blob: audioBlob,
                            mimeType: item.mime || audioBlob?.type || "audio/mpeg",
                        });
                    }
                }

                const bubbles =
                    Array.isArray(state.bubbles) && state.bubbles.length > 0
                        ? state.bubbles.filter((b) => typeof b === "string" && b.trim())
                        : state.reply_text?.trim()
                          ? [state.reply_text.trim()]
                          : [];

                const rawSteps = Array.isArray(state.steps) ? state.steps : [];
                const steps: Array<{ type: "text"; text: string } | { type: "media"; mediaIndex: number }> =
                    rawSteps.length > 0
                        ? rawSteps
                              .map((st) =>
                                  st.type === "text"
                                      ? { type: "text" as const, text: st.text }
                                      : { type: "media" as const, mediaIndex: st.media_index },
                              )
                              .filter((st) => (st.type === "text" ? Boolean(st.text?.trim()) : st.mediaIndex >= 0 && st.mediaIndex < hydratedMedia.length))
                        : [
                              ...bubbles.map((b) => ({ type: "text" as const, text: b })),
                              ...hydratedMedia.map((_, i) => ({ type: "media" as const, mediaIndex: i })),
                          ];

                const firstMedia = hydratedMedia[0];
                return {
                    kind: firstMedia ? firstMedia.kind : "text",
                    replyText: state.reply_text || bubbles.join("\n\n") || "",
                    bubbles,
                    mediaItems: hydratedMedia,
                    steps,
                    options: Array.isArray(state.options) ? state.options : [],
                    threadUrl,
                    accountId,
                    blob: firstMedia?.blob,
                    url: firstMedia?.dataUrl || firstMedia?.url,
                    mimeType: firstMedia?.mimeType,
                };
            }
        } catch (error) {
            if (options?.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
            if (isVideoTaskFailed(error)) throw error;
        }
        await delay(2000, options?.signal);
    }
    throw new DOMException("Aborted", "AbortError");
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function videoResultUrl(payload: VideoResponse) {
    return [payload.video_url, payload.result_url, payload.url, payload.content?.video_url, payload.content?.url].find((url) => typeof url === "string" && (isPublicMediaUrl(url) || /\.(mp4|webm|mov)(\?|#|$)/i.test(url)));
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/<[a-z][\s\S]*>/i.test(value)) return apiText("htmlError", { preview: `${value.slice(0, 80)}...` });
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error may be a string or an object containing a message.
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        if (!error.response && error.code === "ERR_NETWORK") return apiText("requestFailed");
        const responseData = error.response?.data;
        return readApiErrorMessage(responseData) || statusMessage(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    return status ? `${fallback}（${status}）` : fallback;
}

async function assertVideoBlob(blob: Blob) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(readApiErrorMessage(payload) || apiText("videoDownloadFailed"));
    if (payload.error?.message) throw new Error(readApiErrorMessage(payload.error.message) || payload.error.message);
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const abort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
