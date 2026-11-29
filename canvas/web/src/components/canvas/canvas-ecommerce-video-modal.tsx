import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, CheckCircle2, Film, FolderOpen, GitBranch, GripHorizontal, Image as ImageIcon, Link2, LoaderCircle, Music, Play, Plus, RefreshCw, ShoppingBag, Sparkles, Trash2, Upload, Volume2, X } from "lucide-react";
import { App, Button, Checkbox, Input, InputNumber, Segmented, Select, Slider, Tag, Tooltip } from "antd";
import { nanoid } from "nanoid";

import {
    auditVisualPrompt,
    auditVoiceover,
    ECOMMERCE_VOICES,
    PRODUCT_IMAGE_TAG_LABELS,
    SHOT_ROLE_META,
    type EcommerceProductImage,
    type EcommerceProjectState,
    type EcommerceShot,
    type EcommerceShotRole,
    type ProductImageTag,
} from "@/lib/ecommerce-guardrails";
import { AssetPickerModal } from "@/components/canvas/asset-picker-modal";
import { analyzeEcommerceProduct, composeEcommerceFinalVideo, generateEcommerceStoryboard, generateShotKeyframeImage, synthesizeShotVoiceover } from "@/services/api/ecommerce";
import { createVideoGenerationTask, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { resolveImageUrl } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { captureVideoFrame } from "@/lib/canvas/canvas-video-frame";
import { readFileAsDataUrl } from "@/lib/image-utils";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    canvasNodes: CanvasNodeData[];
    initialSelectedNodeIds: string[];
    editingNode?: CanvasNodeData | null;
    draftProject?: EcommerceProjectState | null;
    onDraftChange?: (next: EcommerceProjectState) => void;
    onClose: () => void;
    onDeployToCanvas: (projectState: EcommerceProjectState) => EcommerceProjectState;
    onTriggerCanvasShotGenerate?: (canvasNodeId: string, prompt: string) => void;
    onComplete: (payload: {
        title: string;
        videoUrl: string;
        videoBlob?: Blob;
        aspectRatio: "9:16" | "16:9" | "1:1";
        projectState: EcommerceProjectState;
        editingNodeId?: string;
    }) => Promise<void>;
};

const DEFAULT_STATE: EcommerceProjectState = {
    productName: "",
    sellingPoints: "",
    useSharedThread: true,
    targetDuration: 30,
    aspectRatio: "9:16",
    voice: "xiaoxiao",
    transition: "cut",
    bgmVolume: 0.12,
    images: [],
    shots: [],
};

const WINDOW_WIDTH = 940;

export function CanvasEcommerceVideoModal({
    open,
    canvasNodes,
    initialSelectedNodeIds,
    editingNode,
    draftProject,
    onDraftChange,
    onClose,
    onDeployToCanvas,
    onTriggerCanvasShotGenerate,
    onComplete,
}: Props) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const bgmInputRef = useRef<HTMLInputElement>(null);
    const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

    const [state, setState] = useState<EcommerceProjectState>(DEFAULT_STATE);
    const [customDuration, setCustomDuration] = useState<number | null>(null);
    const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
    const [dropActive, setDropActive] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [analyzing, setAnalyzing] = useState(false);
    const [planning, setPlanning] = useState(false);
    const [batchKeyframing, setBatchKeyframing] = useState(false);
    const [batchGenerating, setBatchGenerating] = useState(false);
    const [synthesizingAudio, setSynthesizingAudio] = useState(false);
    const [composing, setComposing] = useState(false);
    const [activeAudioShotId, setActiveAudioShotId] = useState<string | null>(null);

    const canvasImageNodes = useMemo(
        () => canvasNodes.filter((n) => n.type === CanvasNodeType.Image && Boolean(n.metadata?.content)),
        [canvasNodes],
    );

    const updateState = (updater: (prev: EcommerceProjectState) => EcommerceProjectState) => {
        setState((prev) => {
            const next = updater(prev);
            onDraftChange?.(next);
            return next;
        });
    };

    // 首次打开定位到偏右位置（不挡住左侧资产栏，方便直接从左侧资产栏拖图片进来）
    useEffect(() => {
        if (!open) return;
        setPos((prev) => {
            if (prev) return prev;
            const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
            const vh = typeof window !== "undefined" ? window.innerHeight : 900;
            return {
                x: Math.max(310, Math.round((vw - WINDOW_WIDTH) / 2 + 120)),
                y: Math.max(56, Math.round((vh - 700) / 2)),
            };
        });
    }, [open]);

    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            const drag = dragRef.current;
            if (!drag) return;
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            setPos({
                x: Math.max(-WINDOW_WIDTH + 200, Math.min(vw - 160, drag.origX + (e.clientX - drag.startX))),
                y: Math.max(8, Math.min(vh - 64, drag.origY + (e.clientY - drag.startY))),
            });
        };
        const handleMouseUp = () => {
            dragRef.current = null;
        };
        window.addEventListener("mousemove", handleMouseMove, true);
        window.addEventListener("mouseup", handleMouseUp, true);
        return () => {
            window.removeEventListener("mousemove", handleMouseMove, true);
            window.removeEventListener("mouseup", handleMouseUp, true);
        };
    }, []);

    // 打开时初始化：优先回填编辑节点 -> 其次回填草稿 -> 同时自动同步已拆到画布上的视频节点最新成片
    useEffect(() => {
        if (!open) return;
        const base = editingNode?.metadata?.ecommerceProject || draftProject;
        if (base) {
            const syncedShots = base.shots.map((shot) => {
                if (!shot.canvasNodeId) return shot;
                const node = canvasNodes.find((n) => n.id === shot.canvasNodeId);
                if (node?.metadata?.content && node.metadata.status !== "loading") {
                    return {
                        ...shot,
                        status: "done" as const,
                        videoUrl: node.metadata.content,
                        videoStorageKey: node.metadata.storageKey,
                    };
                }
                return shot;
            });
            setState({ ...base, shots: syncedShots });
            return;
        }
        const selectedImages = canvasImageNodes
            .filter((n) => initialSelectedNodeIds.includes(n.id))
            .map((n, idx): EcommerceProductImage => ({
                id: nanoid(),
                name: n.title || `商品图 ${idx + 1}`,
                dataUrl: n.metadata?.content || "",
                storageKey: n.metadata?.storageKey,
                tag: idx === 0 ? "main" : "usage",
                sourceNodeId: n.id,
            }));
        setState((prev) => ({
            ...DEFAULT_STATE,
            images: selectedImages.length ? selectedImages : prev.images,
        }));
    }, [open, editingNode?.id]);

    // 画布上已拆出的视频节点状态（生成中/完成/失败/改提示词）实时双向同步回工作台
    useEffect(() => {
        if (!open) return;
        setState((prev) => {
            let changed = false;
            const nextShots = prev.shots.map((shot) => {
                if (!shot.canvasNodeId) return shot;
                const node = canvasNodes.find((n) => n.id === shot.canvasNodeId);
                if (!node) return shot;
                const nodeStatus = node.metadata?.status;
                const nodeContent = node.metadata?.content || "";
                const nodePrompt = node.metadata?.prompt || "";
                const nextStatus: EcommerceShot["status"] =
                    nodeStatus === "loading"
                        ? "generating"
                        : nodeContent
                          ? "done"
                          : nodeStatus === "error"
                            ? "error"
                            : shot.status === "generating"
                              ? "idle"
                              : shot.status;
                const nextVideoUrl = nodeContent || shot.videoUrl;
                const nextPrompt = nodePrompt && nodePrompt !== shot.visualPrompt ? nodePrompt : shot.visualPrompt;
                const nextError = nodeStatus === "error" ? node.metadata?.errorDetails || "画布节点生成失败" : undefined;
                if (
                    nextStatus !== shot.status ||
                    nextVideoUrl !== shot.videoUrl ||
                    nextPrompt !== shot.visualPrompt ||
                    nextError !== shot.error
                ) {
                    changed = true;
                    return {
                        ...shot,
                        status: nextStatus,
                        videoUrl: nextVideoUrl,
                        videoStorageKey: node.metadata?.storageKey || shot.videoStorageKey,
                        visualPrompt: nextPrompt,
                        error: nextError,
                    };
                }
                return shot;
            });
            return changed ? { ...prev, shots: nextShots } : prev;
        });
    }, [open, canvasNodes]);

    const voiceoverAuditMap = useMemo(() => {
        const map = new Map<string, ReturnType<typeof auditVoiceover>>();
        for (const shot of state.shots) {
            map.set(shot.id, auditVoiceover(shot.voiceover, state.sellingPoints));
        }
        return map;
    }, [state.shots, state.sellingPoints]);

    const flaggedShotCount = useMemo(
        () => state.shots.filter((s) => (voiceoverAuditMap.get(s.id) || []).length > 0).length,
        [state.shots, voiceoverAuditMap],
    );

    const doneShotCount = useMemo(() => state.shots.filter((s) => s.status === "done" && s.videoUrl).length, [state.shots]);
    const totalShotDuration = useMemo(() => state.shots.reduce((sum, s) => sum + (Number(s.duration) || 0), 0), [state.shots]);

    const updateShot = (shotId: string, patch: Partial<EcommerceShot>) => {
        updateState((prev) => ({
            ...prev,
            shots: prev.shots.map((s) => (s.id === shotId ? { ...s, ...patch } : s)),
        }));
    };

    const handleUploadImages = async (files: FileList | null) => {
        if (!files || !files.length) return;
        const added: EcommerceProductImage[] = [];
        for (const file of Array.from(files)) {
            if (!file.type.startsWith("image/")) continue;
            const dataUrl = await readFileAsDataUrl(file);
            added.push({
                id: nanoid(),
                name: file.name.replace(/\.[^.]+$/, "") || "商品图",
                dataUrl,
                tag: state.images.length === 0 && added.length === 0 ? "main" : "usage",
            });
        }
        if (added.length) {
            updateState((prev) => ({ ...prev, images: [...prev.images, ...added] }));
        }
    };

    const handleDropOnImageZone = async (e: ReactDragEvent<HTMLDivElement>) => {
        e.preventDefault();
        e.stopPropagation();
        setDropActive(false);
        const assetId = e.dataTransfer.getData("text/muse-asset-id");
        if (assetId) {
            const asset = useAssetStore.getState().assets.find((a) => a.id === assetId);
            if (!asset || asset.kind !== "image") {
                message.warning("请拖入图片类型的资产");
                return;
            }
            const dataUrl = asset.data.storageKey ? await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl) : asset.data.dataUrl;
            updateState((prev) => ({
                ...prev,
                images: [
                    ...prev.images,
                    {
                        id: nanoid(),
                        name: asset.title || `资产图 ${prev.images.length + 1}`,
                        dataUrl,
                        storageKey: asset.data.storageKey,
                        tag: prev.images.length === 0 ? "main" : "usage",
                    },
                ],
            }));
            message.success(`已从资产库拖入：${asset.title}`);
            return;
        }
        if (e.dataTransfer.files?.length) {
            await handleUploadImages(e.dataTransfer.files);
        }
    };

    const handleAddFromCanvasNode = (nodeId: string) => {
        const node = canvasImageNodes.find((n) => n.id === nodeId);
        if (!node?.metadata?.content) return;
        if (state.images.some((img) => img.sourceNodeId === nodeId)) {
            message.info("这张画布图片已在商品图列表中");
            return;
        }
        updateState((prev) => ({
            ...prev,
            images: [
                ...prev.images,
                {
                    id: nanoid(),
                    name: node.title || `画布图片 ${prev.images.length + 1}`,
                    dataUrl: node.metadata?.content || "",
                    storageKey: node.metadata?.storageKey,
                    tag: prev.images.length === 0 ? "main" : "usage",
                    sourceNodeId: node.id,
                },
            ],
        }));
    };

    const handleUploadBgm = async (files: FileList | null) => {
        const file = files?.[0];
        if (!file) return;
        const dataUrl = await readFileAsDataUrl(file);
        updateState((prev) => ({ ...prev, bgmUrl: dataUrl, bgmName: file.name }));
    };

    const handleAnalyzeProduct = async () => {
        if (state.images.length === 0) {
            message.warning("请至少添加 1 张商品图");
            return null;
        }
        setAnalyzing(true);
        try {
            const analysis = await analyzeEcommerceProduct(config, {
                productName: state.productName.trim() || state.images[0]?.name || "商品",
                sellingPoints: state.sellingPoints.trim(),
                images: state.images,
            });
            updateState((prev) => ({ ...prev, productAnalysis: analysis }));
            message.success("产品分析已完成，已存入项目可随时查看");
            return analysis;
        } catch (err) {
            message.error(err instanceof Error ? err.message : "产品分析失败");
            return null;
        } finally {
            setAnalyzing(false);
        }
    };

    const handleGenerateStoryboard = async (forceReanalyze = false) => {
        if (state.images.length === 0) {
            message.warning("请至少添加 1 张商品图");
            return;
        }
        let analysis = state.productAnalysis;
        if (!analysis || forceReanalyze) {
            const fresh = await handleAnalyzeProduct();
            if (!fresh) return;
            analysis = fresh;
        }
        setPlanning(true);
        try {
            const shots = await generateEcommerceStoryboard(config, {
                productName: state.productName.trim() || state.images[0]?.name || "商品",
                sellingPoints: state.sellingPoints.trim(),
                productAnalysis: analysis,
                targetDuration: state.targetDuration,
                aspectRatio: state.aspectRatio,
                images: state.images,
            });
            updateState((prev) => ({ ...prev, productAnalysis: analysis, shots }));
            const hitCount = shots.filter((s) => auditVoiceover(s.voiceover, state.sellingPoints).length > 0).length;
            if (hitCount > 0) {
                message.warning(`分镜表已生成（共 ${shots.length} 镜，有长有短），护栏自查发现 ${hitCount} 镜口播存在标黄提示，请先核对修改`);
            } else {
                message.success(`分镜表已生成（共 ${shots.length} 镜），可「一键拆成画布节点链」自由连线`);
            }
        } catch (err) {
            message.error(err instanceof Error ? err.message : "生成分镜表失败");
        } finally {
            setPlanning(false);
        }
    };

    const handleDeployNodesToCanvas = () => {
        if (!state.shots.length) return;
        const updated = onDeployToCanvas(state);
        setState(updated);
        onDraftChange?.(updated);
        message.success(`已将 ${updated.shots.length} 个分镜拆分为画布节点链并自动连线！你可以自由连入更多参考图或逐镜生成，完成后再回到「带货视频」一键合成成片。`);
        onClose();
    };

    // 方案 D：单镜 / 批量先出首帧定妆图（几秒出图，肉眼确认一致后再转视频）
    const generateSingleKeyframe = async (shotIndex: number) => {
        const shot = state.shots[shotIndex];
        if (!shot) return;
        const refImg = state.images.find((i) => i.id === shot.refImageId) || state.images[0];
        if (!refImg) {
            message.warning(`第 ${shotIndex + 1} 镜缺少参考图`);
            return;
        }
        updateShot(shot.id, { keyframeStatus: "generating" });
        try {
            const res = await generateShotKeyframeImage(config, {
                visualPrompt: shot.visualPrompt,
                visualBible: state.productAnalysis?.visualBible,
                refImage: refImg,
                aspectRatio: state.aspectRatio,
            });
            updateShot(shot.id, { keyframeStatus: "done", keyframeUrl: res.url, keyframeStorageKey: res.storageKey });
        } catch (err) {
            updateShot(shot.id, { keyframeStatus: "error" });
            message.error(`第 ${shotIndex + 1} 镜首帧定妆图生成失败：${err instanceof Error ? err.message : "未知错误"}`);
        }
    };

    const handleGenerateAllKeyframes = async () => {
        if (!state.shots.length || batchKeyframing) return;
        setBatchKeyframing(true);
        try {
            for (let i = 0; i < state.shots.length; i += 1) {
                if (state.shots[i].keyframeUrl) continue;
                await generateSingleKeyframe(i);
            }
            message.success("全部首帧定妆图已生成，请肉眼核对产品与色调一致后再生成视频");
        } finally {
            setBatchKeyframing(false);
        }
    };

    const generateSingleShot = async (
        shotIndex: number,
        latestShotsRef?: EcommerceShot[],
        sharedThreadRef?: { threadUrl?: string; accountId?: string },
    ): Promise<EcommerceShot | null> => {
        const list = latestShotsRef || state.shots;
        const shot = list[shotIndex];
        if (!shot) return null;
        const refImg = state.images.find((i) => i.id === shot.refImageId) || state.images[0];
        if (!refImg) {
            message.warning(`第 ${shotIndex + 1} 镜缺少参考图`);
            return null;
        }
        if (shot.sameSceneAsPrev && shotIndex > 0) {
            const prevShot = list[shotIndex - 1];
            if (!prevShot?.videoUrl || prevShot.status !== "done") {
                message.warning(`第 ${shotIndex + 1} 镜已开启「承接上一镜尾帧」，请先等第 ${shotIndex} 镜生成完成后再生成本镜`);
                return null;
            }
        }
        // 若已拆成画布节点，直接驱动画布节点生成（完整带上画布新连入的参考图/模特图）
        if (shot.canvasNodeId && onTriggerCanvasShotGenerate && canvasNodes.some((n) => n.id === shot.canvasNodeId)) {
            onTriggerCanvasShotGenerate(shot.canvasNodeId, shot.visualPrompt);
            message.info(`已触发画布第 ${shotIndex + 1} 镜节点生成，完成后将自动同步到工作台`);
            return null;
        }
        updateShot(shot.id, { status: "generating", error: undefined });
        try {
            const refs: Array<{ id: string; name: string; type: string; dataUrl: string }> = [];
            // 方案 D + C：优先用已确认的首帧定妆图作[图1]首帧；否则同场景用上一镜尾帧作[图1]；[图2]永远锚定原始商品主图
            if (shot.keyframeUrl) {
                refs.push({ id: `kf-${shot.id}`, name: "keyframe.png", type: "image/png", dataUrl: shot.keyframeUrl });
            } else if (shot.sameSceneAsPrev && shotIndex > 0) {
                const prevShot = list[shotIndex - 1];
                if (prevShot?.videoUrl) {
                    try {
                        const tailBlob = await captureVideoFrame(prevShot.videoUrl, "last", 0);
                        const tailDataUrl = await readFileAsDataUrl(new File([tailBlob], "prev_tail.png", { type: "image/png" }));
                        refs.push({ id: `tail-${Date.now()}`, name: "prev_tail.png", type: "image/png", dataUrl: tailDataUrl });
                    } catch {
                        // fallback
                    }
                }
            }
            refs.push({ id: refImg.id, name: `${refImg.name}.png`, type: "image/png", dataUrl: refImg.dataUrl });

            const shotConfig = {
                ...config,
                model: config.videoModel || "muse-video",
                size: state.aspectRatio,
                videoSeconds: String(Math.min(10, Math.max(3, shot.duration || 5))),
                vquality: config.vquality || "720",
                videoFps: "30",
                videoMode: "frames_strict",
                videoGenerateAudio: "off",
            };
            const biblePrefix = state.productAnalysis?.visualBible ? `【全片统一视觉锚点】${state.productAnalysis.visualBible}\n` : "";
            const frameGuide = shot.keyframeUrl
                ? "请严格以[图1]首帧定妆图作为起始画面，产品外观细节严格以[图2]原始商品主图为准："
                : shot.sameSceneAsPrev && refs.length > 1
                  ? "请严格以[图1]上一镜结尾画面作为本镜首帧承接，产品外观细节严格以[图2]原始商品主图为准："
                  : "";
            const promptText = `${biblePrefix}${frameGuide}${shot.visualPrompt}`;

            const useShared = state.useSharedThread !== false;
            const threadUrlToUse = useShared ? sharedThreadRef?.threadUrl || state.sharedThreadUrl : undefined;
            const accountIdToUse = useShared ? sharedThreadRef?.accountId || state.sharedAccountId : undefined;

            const task = await createVideoGenerationTask(shotConfig, promptText, refs, {
                threadUrl: threadUrlToUse,
                accountId: accountIdToUse,
            });
            const rawRes = await waitForVideoGenerationTask(shotConfig, task);
            if (useShared && rawRes.museThreadUrl) {
                if (sharedThreadRef) {
                    sharedThreadRef.threadUrl = rawRes.museThreadUrl;
                    sharedThreadRef.accountId = rawRes.museAccountId || sharedThreadRef.accountId;
                }
                updateState((prev) => ({
                    ...prev,
                    sharedThreadUrl: rawRes.museThreadUrl || prev.sharedThreadUrl,
                    sharedAccountId: rawRes.museAccountId || prev.sharedAccountId,
                }));
            }
            const stored = await storeGeneratedVideo(rawRes);
            const updated: EcommerceShot = {
                ...shot,
                status: "done",
                error: undefined,
                videoUrl: rawRes.url || stored.url,
                videoStorageKey: stored.storageKey,
            };
            updateShot(shot.id, {
                status: "done",
                error: undefined,
                videoUrl: updated.videoUrl,
                videoStorageKey: updated.videoStorageKey,
            });
            return updated;
        } catch (err) {
            const msg = err instanceof Error ? err.message : "单镜生成失败";
            updateShot(shot.id, { status: "error", error: msg });
            message.error(`第 ${shotIndex + 1} 镜生成失败：${msg}`);
            return null;
        }
    };

    const handleGenerateAllShots = async () => {
        if (!state.shots.length || batchGenerating) return;
        setBatchGenerating(true);
        try {
            const working = [...state.shots];
            const sharedRef = { threadUrl: state.sharedThreadUrl, accountId: state.sharedAccountId };
            for (let i = 0; i < working.length; i += 1) {
                if (working[i].status === "done" && working[i].videoUrl) continue;
                const result = await generateSingleShot(i, working, sharedRef);
                if (result) working[i] = result;
            }
            message.success("分镜队列处理完成");
        } finally {
            setBatchGenerating(false);
        }
    };

    const synthesizeSingleVoice = async (shot: EcommerceShot): Promise<{ audioUrl: string; audioDuration: number } | null> => {
        if (!shot.voiceover.trim()) return null;
        setActiveAudioShotId(shot.id);
        try {
            const res = await synthesizeShotVoiceover(config, {
                text: shot.voiceover.trim(),
                voice: state.voice,
            });
            updateShot(shot.id, { audioUrl: res.url, audioDuration: res.durationSec });
            return { audioUrl: res.url, audioDuration: res.durationSec };
        } catch (err) {
            message.error(`第 ${shot.index} 镜配音失败：${err instanceof Error ? err.message : "未知错误"}`);
            return null;
        } finally {
            setActiveAudioShotId(null);
        }
    };

    const handleSynthesizeAllVoices = async () => {
        if (!state.shots.length || synthesizingAudio) return;
        setSynthesizingAudio(true);
        try {
            for (const shot of state.shots) {
                if (!shot.voiceover.trim()) continue;
                await synthesizeSingleVoice(shot);
            }
            message.success("全部口播配音合成完成，已量出各镜真实时长");
        } finally {
            setSynthesizingAudio(false);
        }
    };

    const handleComposeFinal = async () => {
        const readyShots = state.shots.filter((s) => s.status === "done" && s.videoUrl);
        if (readyShots.length === 0) {
            message.warning("请至少先生成 1 个分镜视频");
            return;
        }
        setComposing(true);
        try {
            const finalShots: EcommerceShot[] = [];
            for (const shot of readyShots) {
                if (shot.voiceover.trim() && !shot.audioUrl) {
                    const tts = await synthesizeSingleVoice(shot);
                    finalShots.push(tts ? { ...shot, audioUrl: tts.audioUrl, audioDuration: tts.audioDuration } : shot);
                } else {
                    finalShots.push(shot);
                }
            }

            const composed = await composeEcommerceFinalVideo(config, {
                shots: finalShots.map((s) => ({
                    videoUrl: s.videoUrl || "",
                    audioUrl: s.audioUrl,
                    audioDuration: s.audioDuration,
                    duration: s.duration,
                    subtitle: s.voiceover,
                })),
                aspectRatio: state.aspectRatio,
                transition: state.transition,
                bgmUrl: state.bgmUrl,
                bgmVolume: state.bgmVolume,
            });

            const nextState: EcommerceProjectState = {
                ...state,
                shots: state.shots.map((s) => finalShots.find((f) => f.id === s.id) || s),
            };
            await onComplete({
                title: `带货成片：${state.productName || "未命名商品"}`,
                videoUrl: composed.url,
                videoBlob: composed.blob,
                aspectRatio: state.aspectRatio,
                projectState: nextState,
                editingNodeId: editingNode?.id,
            });
            message.success(`带货成片合成完成（约 ${composed.durationSec}s），已落入画布！`);
            onClose();
        } catch (err) {
            message.error(err instanceof Error ? err.message : "合成成片失败");
        } finally {
            setComposing(false);
        }
    };

    const handleDragStart = (e: ReactMouseEvent<HTMLDivElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement)?.closest("button")) return;
        e.preventDefault();
        e.stopPropagation();
        const cur = pos || { x: 320, y: 60 };
        dragRef.current = { startX: e.clientX, startY: e.clientY, origX: cur.x, origY: cur.y };
    };

    if (!open) return null;

    const content = (
        <>
            <div
                data-canvas-no-zoom
                data-muse-chat-window="true"
                style={{
                    position: "fixed",
                    left: pos?.x ?? 320,
                    top: pos?.y ?? 60,
                    width: WINDOW_WIDTH,
                    maxWidth: "calc(100vw - 32px)",
                    maxHeight: "calc(100vh - 80px)",
                    zIndex: 1050,
                }}
                className="flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#1b1917]/95 text-stone-100 shadow-2xl backdrop-blur-md"
                onMouseDown={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onWheelCapture={(e) => e.stopPropagation()}
            >
                {/* 可自由拖动标题栏（不遮挡左侧资产库，可直接拖资产进来） */}
                <div
                    onMouseDown={handleDragStart}
                    className="flex cursor-grab select-none items-center justify-between gap-2 border-b border-white/10 bg-white/[0.03] px-4 py-3 active:cursor-grabbing"
                    title="按住拖动窗口位置"
                >
                    <div className="flex items-center gap-2">
                        <GripHorizontal className="size-4 text-stone-500" />
                        <ShoppingBag className="size-4 text-emerald-400" />
                        <span className="text-sm font-semibold">带货视频工作台</span>
                        <Tag color="gold" className="!m-0 !rounded-full !text-[11px]">
                            支持直接从左侧资产库拖入商品图 · 分镜可一键拆成画布节点链
                        </Tag>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-stone-400 transition hover:bg-white/10 hover:text-white"
                        aria-label="关闭"
                    >
                        <X className="size-4" />
                    </button>
                </div>

                <div className="thin-scrollbar flex flex-1 flex-col gap-4 overflow-y-auto p-4">
                    {/* STEP 1: 输入 */}
                    <div
                        className={`rounded-xl border p-3.5 transition ${
                            dropActive ? "border-emerald-400 bg-emerald-500/10" : "border-white/10 bg-white/[0.02]"
                        }`}
                        onDragOver={(e) => {
                            e.preventDefault();
                            setDropActive(true);
                        }}
                        onDragLeave={() => setDropActive(false)}
                        onDrop={(e) => void handleDropOnImageZone(e)}
                    >
                        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-stone-200">① 输入商品图、卖点与规格</span>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button size="small" icon={<FolderOpen className="size-3.5 text-amber-400" />} onClick={() => setAssetPickerOpen(true)}>
                                    从资产库选择
                                </Button>
                                {canvasImageNodes.length > 0 ? (
                                    <Select
                                        size="small"
                                        placeholder="+ 从画布导入图片节点"
                                        style={{ width: 165 }}
                                        value={null}
                                        onChange={(val) => val && handleAddFromCanvasNode(val)}
                                        options={canvasImageNodes.map((n) => ({ value: n.id, label: n.title || n.id.slice(0, 8) }))}
                                    />
                                ) : null}
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept="image/*"
                                    multiple
                                    className="hidden"
                                    onChange={(e) => {
                                        void handleUploadImages(e.target.files);
                                        e.target.value = "";
                                    }}
                                />
                                <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                                    本地上传
                                </Button>
                            </div>
                        </div>

                        {state.images.length > 0 ? (
                            <div className="mb-3 flex flex-wrap gap-2.5">
                                {state.images.map((img, idx) => (
                                    <div key={img.id} className="flex w-[112px] flex-col gap-1 rounded-lg border border-white/10 bg-black/25 p-1.5">
                                        <div className="relative h-20 w-full overflow-hidden rounded">
                                            <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                                            <button
                                                type="button"
                                                onClick={() => updateState((prev) => ({ ...prev, images: prev.images.filter((x) => x.id !== img.id) }))}
                                                className="absolute right-1 top-1 flex size-5 cursor-pointer items-center justify-center rounded-full bg-black/70 text-stone-200 hover:bg-red-500"
                                            >
                                                <Trash2 className="size-3" />
                                            </button>
                                            <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 text-[10px] text-white">图{idx + 1}</span>
                                        </div>
                                        <Select
                                            size="small"
                                            value={img.tag}
                                            onChange={(tag: ProductImageTag) =>
                                                updateState((prev) => ({
                                                    ...prev,
                                                    images: prev.images.map((x) => (x.id === img.id ? { ...x, tag } : x)),
                                                }))
                                            }
                                            options={[
                                                { value: "main", label: "主图" },
                                                { value: "usage", label: "使用图" },
                                                { value: "bundle", label: "套装图" },
                                            ]}
                                        />
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div className="mb-3 rounded-lg border border-dashed border-white/20 py-4 text-center text-xs text-stone-400">
                                直接从左侧「资产」栏拖图片到这里，或点右上角「从资产库选择 / 从画布导入 / 本地上传」（支持打标签：主图 / 使用图 / 套装图）
                            </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2.5">
                            <Input
                                style={{ width: 220 }}
                                placeholder="商品名（如：碳纤维弧形筋膜刀）"
                                value={state.productName}
                                onChange={(e) => updateState((prev) => ({ ...prev, productName: e.target.value }))}
                            />
                            <div className="flex items-center gap-1.5">
                                <span className="shrink-0 text-xs text-stone-400">时长</span>
                                {[15, 30, 60].map((sec) => {
                                    const active = customDuration === null && state.targetDuration === sec;
                                    return (
                                        <button
                                            key={sec}
                                            type="button"
                                            onClick={() => {
                                                setCustomDuration(null);
                                                updateState((prev) => ({ ...prev, targetDuration: sec }));
                                            }}
                                            className={`h-6 cursor-pointer rounded-md border px-2 text-xs transition ${
                                                active
                                                    ? "border-emerald-400 bg-emerald-500/20 font-semibold text-emerald-300"
                                                    : "border-white/15 bg-white/5 text-stone-300 hover:border-white/30 hover:text-white"
                                            }`}
                                        >
                                            {sec}秒
                                        </button>
                                    );
                                })}
                                <InputNumber
                                    size="small"
                                    min={5}
                                    max={180}
                                    placeholder="自定义"
                                    value={customDuration}
                                    onChange={(val) => {
                                        if (val === null || val === undefined) {
                                            setCustomDuration(null);
                                            return;
                                        }
                                        const clamped = Math.max(5, Math.min(180, Number(val) || 15));
                                        setCustomDuration(clamped);
                                        updateState((prev) => ({ ...prev, targetDuration: clamped }));
                                    }}
                                    style={{ width: 82 }}
                                    suffix="秒"
                                />
                            </div>
                            <Segmented
                                size="small"
                                value={state.aspectRatio}
                                onChange={(val) => updateState((prev) => ({ ...prev, aspectRatio: val as "9:16" | "16:9" | "1:1" }))}
                                options={[
                                    { label: "9:16", value: "9:16" },
                                    { label: "16:9", value: "16:9" },
                                    { label: "1:1", value: "1:1" },
                                ]}
                            />
                            <Select
                                size="small"
                                style={{ width: 195 }}
                                value={state.voice}
                                onChange={(voice) => updateState((prev) => ({ ...prev, voice }))}
                                options={ECOMMERCE_VOICES}
                            />
                        </div>

                        <Input.TextArea
                            className="mt-2.5"
                            rows={2}
                            placeholder="核心卖点（选填：可留空由 Muse 按商品名与图片自动提炼客观卖点；若填写则严格按你的原话写口播，不编造价格/赠品/销量/功效）"
                            value={state.sellingPoints}
                            onChange={(e) => updateState((prev) => ({ ...prev, sellingPoints: e.target.value }))}
                        />

                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-stone-400">
                                导演流程：先产产品分析 → 按功能位拆有长有短分镜（3~10秒）→ 一键拆画布节点链
                            </span>
                            <div className="flex items-center gap-2">
                                <Button
                                    size="small"
                                    icon={analyzing ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5 text-amber-400" />}
                                    disabled={analyzing || planning}
                                    onClick={() => void handleAnalyzeProduct()}
                                >
                                    {analyzing ? "正在分析产品..." : state.productAnalysis ? "重新分析产品" : "② 先分析产品"}
                                </Button>
                                <Button
                                    type="primary"
                                    icon={planning ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                                    disabled={analyzing || planning}
                                    onClick={() => void handleGenerateStoryboard(false)}
                                >
                                    {planning ? "正在拆解分镜..." : state.shots.length ? "按分析重拆分镜表" : "② 分析并拆解分镜表"}
                                </Button>
                            </div>
                        </div>
                    </div>

                    {/* 产品分析卡片（随项目持久化可查） */}
                    {state.productAnalysis ? (
                        <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3.5">
                            <div className="mb-2 flex items-center justify-between">
                                <span className="text-xs font-semibold text-amber-200">② 产品可视化拍摄分析（已存入项目，分镜严格据此拆解）</span>
                                <Tag color="gold" className="!m-0 !rounded-full !text-[10px]">
                                    不套用其他品类动作
                                </Tag>
                            </div>
                            <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
                                <div className="rounded-lg border border-white/10 bg-black/25 p-2.5">
                                    <div className="mb-1 text-[11px] text-stone-400">品类与核心结构</div>
                                    <div className="text-stone-200">{state.productAnalysis.category}</div>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-black/25 p-2.5">
                                    <div className="mb-1 text-[11px] text-stone-400">谁在什么场景下怎么用</div>
                                    <div className="text-stone-200">{state.productAnalysis.targetUserAndScenario}</div>
                                </div>
                            </div>
                            <div className="mt-2 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-2.5 text-xs">
                                <div className="mb-1 flex items-center justify-between text-[11px] text-emerald-300">
                                    <span>全片视觉锚点（自动注入每一镜，锁死台面材质、统一光线色温与产品硬结构）</span>
                                    <Checkbox
                                        checked={state.useSharedThread !== false}
                                        onChange={(e) => updateState((prev) => ({ ...prev, useSharedThread: e.target.checked }))}
                                    >
                                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-200">
                                            <Link2 className="size-3" />
                                            全片同线程连跑{state.sharedThreadUrl ? "（已绑定）" : ""}
                                        </span>
                                    </Checkbox>
                                </div>
                                <Input.TextArea
                                    rows={2}
                                    value={state.productAnalysis.visualBible || ""}
                                    onChange={(e) =>
                                        updateState((prev) =>
                                            prev.productAnalysis
                                                ? { ...prev, productAnalysis: { ...prev.productAnalysis, visualBible: e.target.value } }
                                                : prev,
                                        )
                                    }
                                    placeholder="例如：深灰磨砂石台，统一柔和自然暖光（禁止冷蓝偏色），产品保持黑色碳纤维弧形握把+橙色螺丝+左端圆球+右端弯刃"
                                />
                            </div>
                            {state.productAnalysis.visualEvidenceMap.length > 0 ? (
                                <div className="mt-2 rounded-lg border border-white/10 bg-black/25 p-2.5 text-xs">
                                    <div className="mb-1.5 text-[11px] text-stone-400">卖点 → 可拍画面「演」法对照</div>
                                    <div className="flex flex-col gap-1">
                                        {state.productAnalysis.visualEvidenceMap.map((ev, i) => (
                                            <div key={i} className="flex flex-wrap items-baseline gap-1.5 text-stone-200">
                                                <span className="font-medium text-amber-300">· {ev.sellingPoint}</span>
                                                <span className="text-stone-500">→</span>
                                                <span>{ev.visualAction}</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    {/* STEP 2 & 3 & 4 & 5 */}
                    {state.shots.length > 0 ? (
                        <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5">
                            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-xs font-semibold text-stone-200">
                                        ③ 分镜表（共 {state.shots.length} 镜 · 约 {totalShotDuration} 秒 · 已出片 {doneShotCount}/{state.shots.length}）
                                    </span>
                                    {flaggedShotCount > 0 ? (
                                        <Tag color="warning" className="!m-0 !rounded-full !text-[11px]">
                                            <AlertTriangle className="mr-1 inline size-3" />
                                            {flaggedShotCount} 镜口播命中护栏（已标黄，请修改）
                                        </Tag>
                                    ) : (
                                        <Tag color="success" className="!m-0 !rounded-full !text-[11px]">
                                            <CheckCircle2 className="mr-1 inline size-3" />
                                            口播护栏自查通过
                                        </Tag>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <Button
                                        size="small"
                                        icon={<Plus className="size-3.5" />}
                                        onClick={() =>
                                            updateState((prev) => ({
                                                ...prev,
                                                shots: [
                                                    ...prev.shots,
                                                    {
                                                        id: nanoid(),
                                                        index: prev.shots.length + 1,
                                                        visualPrompt: "",
                                                        voiceover: "",
                                                        refImageId: prev.images[0]?.id || "",
                                                        duration: 6,
                                                        sameSceneAsPrev: prev.shots.length > 0,
                                                        status: "idle",
                                                    },
                                                ],
                                            }))
                                        }
                                    >
                                        加一镜
                                    </Button>
                                    <Tooltip title="方案D（高配一致）：先几秒钟出齐全部首帧定妆图，肉眼核对产品与色调统一后再转视频">
                                        <Button
                                            size="small"
                                            icon={batchKeyframing ? <LoaderCircle className="size-3.5 animate-spin" /> : <ImageIcon className="size-3.5 text-amber-400" />}
                                            disabled={batchKeyframing}
                                            onClick={() => void handleGenerateAllKeyframes()}
                                        >
                                            {batchKeyframing ? "生成首帧图中..." : "先出全部首帧图"}
                                        </Button>
                                    </Tooltip>
                                    <Tooltip title="把分镜表拆成画布上的独立视频节点并自动连线参考图与尾帧，可自由连入更多节点、和 Muse 对话改稿，生成完再回这里合成成片">
                                        <Button
                                            size="small"
                                            type="primary"
                                            icon={<GitBranch className="size-3.5" />}
                                            onClick={handleDeployNodesToCanvas}
                                        >
                                            一键拆成画布节点链
                                        </Button>
                                    </Tooltip>
                                    <Button
                                        size="small"
                                        icon={synthesizingAudio ? <LoaderCircle className="size-3.5 animate-spin" /> : <Volume2 className="size-3.5" />}
                                        disabled={synthesizingAudio}
                                        onClick={() => void handleSynthesizeAllVoices()}
                                    >
                                        逐镜合成配音
                                    </Button>
                                    <Button
                                        size="small"
                                        icon={batchGenerating ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                        disabled={batchGenerating}
                                        onClick={() => void handleGenerateAllShots()}
                                    >
                                        {batchGenerating ? "排队生成中..." : "窗口内直接生成全部"}
                                    </Button>
                                </div>
                            </div>

                            {state.shots.some((s) => Boolean(s.canvasNodeId)) ? (
                                <div className="mb-3 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[11px] leading-5 text-sky-200">
                                    已与画布视频节点双向联动：画布节点先生成纯画面，生成状态与成片会自动同步到这里；你选的配音音色（{ECOMMERCE_VOICES.find((v) => v.value === state.voice)?.label || state.voice}）与口播字幕已完整保留，各镜出片后直接点下方「合成带货成片」即可自动配音拉齐并烧录字幕。
                                </div>
                            ) : null}

                            <div className="flex flex-col gap-3">
                                {state.shots.map((shot, idx) => {
                                    const refImg = state.images.find((i) => i.id === shot.refImageId);
                                    const isBundle = refImg?.tag === "bundle";
                                    const prevShotReady = idx === 0 || (state.shots[idx - 1]?.status === "done" && Boolean(state.shots[idx - 1]?.videoUrl));
                                    const blockedByPrevTail = idx > 0 && shot.sameSceneAsPrev && !prevShotReady;
                                    const voWarnings = voiceoverAuditMap.get(shot.id) || [];
                                    const styleWarnings = auditVisualPrompt(shot.visualPrompt);
                                    return (
                                        <div key={shot.id} className="rounded-xl border border-white/10 bg-black/25 p-3">
                                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <Tag color="blue" className="!m-0 !font-semibold">
                                                        第 {idx + 1} 镜
                                                    </Tag>
                                                    <Select
                                                        size="small"
                                                        style={{ width: 92 }}
                                                        value={shot.role || "demo"}
                                                        onChange={(role: EcommerceShotRole) => updateShot(shot.id, { role })}
                                                        options={(Object.keys(SHOT_ROLE_META) as EcommerceShotRole[]).map((r) => ({
                                                            value: r,
                                                            label: SHOT_ROLE_META[r].label,
                                                        }))}
                                                    />
                                                    {shot.canvasNodeId ? (
                                                        <Tag color="cyan" className="!m-0 !rounded-full !text-[10px]">
                                                            已关联画布节点
                                                        </Tag>
                                                    ) : null}
                                                    <Select
                                                        size="small"
                                                        style={{ width: 145 }}
                                                        value={shot.refImageId || undefined}
                                                        placeholder="选 1 张参考图"
                                                        onChange={(refImageId) => updateShot(shot.id, { refImageId })}
                                                        options={state.images.map((img, i) => ({
                                                            value: img.id,
                                                            label: `图${i + 1} · ${PRODUCT_IMAGE_TAG_LABELS[img.tag]}`,
                                                        }))}
                                                    />
                                                    <div className="flex items-center gap-1 text-xs text-stone-400">
                                                        <span>时长</span>
                                                        <InputNumber
                                                            size="small"
                                                            min={3}
                                                            max={10}
                                                            value={shot.duration}
                                                            onChange={(v) => updateShot(shot.id, { duration: Math.min(10, Math.max(3, Number(v) || 6)) })}
                                                            style={{ width: 56 }}
                                                        />
                                                        <span>秒</span>
                                                    </div>
                                                    {idx > 0 ? (
                                                        <Checkbox
                                                            checked={shot.sameSceneAsPrev}
                                                            onChange={(e) => updateShot(shot.id, { sameSceneAsPrev: e.target.checked })}
                                                        >
                                                            <span className="text-xs text-stone-300">同场景承接上一镜尾帧</span>
                                                        </Checkbox>
                                                    ) : null}
                                                    {isBundle ? (
                                                        <Tag color="warning" className="!m-0 !rounded-full !text-[11px]">
                                                            <AlertTriangle className="mr-1 inline size-3" />
                                                            套装图：构图复杂，生成可能串品
                                                        </Tag>
                                                    ) : null}
                                                </div>
                                                <div className="flex items-center gap-1.5">
                                                    <Button
                                                        size="small"
                                                        disabled={shot.keyframeStatus === "generating" || batchKeyframing}
                                                        icon={shot.keyframeStatus === "generating" ? <LoaderCircle className="size-3 animate-spin" /> : <ImageIcon className="size-3 text-amber-400" />}
                                                        onClick={() => void generateSingleKeyframe(idx)}
                                                    >
                                                        {shot.keyframeUrl ? "重刷首帧" : "出首帧图"}
                                                    </Button>
                                                    <Button
                                                        size="small"
                                                        disabled={activeAudioShotId === shot.id || !shot.voiceover.trim()}
                                                        icon={activeAudioShotId === shot.id ? <LoaderCircle className="size-3 animate-spin" /> : <Volume2 className="size-3" />}
                                                        onClick={() => void synthesizeSingleVoice(shot)}
                                                    >
                                                        {shot.audioDuration ? `配音 ${shot.audioDuration}s` : "合成配音"}
                                                    </Button>
                                                    <Tooltip title={blockedByPrevTail ? `已开启尾帧承接，请先生成第 ${idx} 镜视频后再生成本镜` : ""}>
                                                        <Button
                                                            size="small"
                                                            type={shot.status === "done" ? "default" : "primary"}
                                                            disabled={shot.status === "generating" || batchGenerating || blockedByPrevTail}
                                                            icon={shot.status === "generating" ? <LoaderCircle className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                                                            onClick={() => void generateSingleShot(idx)}
                                                        >
                                                            {shot.status === "generating" ? "生成中..." : blockedByPrevTail ? "需先出上一镜" : shot.status === "done" ? "重做本镜" : "生成本镜"}
                                                        </Button>
                                                    </Tooltip>
                                                    <Button
                                                        size="small"
                                                        danger
                                                        type="text"
                                                        icon={<Trash2 className="size-3.5" />}
                                                        onClick={() =>
                                                            updateState((prev) => ({
                                                                ...prev,
                                                                shots: prev.shots.filter((s) => s.id !== shot.id).map((s, i) => ({ ...s, index: i + 1 })),
                                                            }))
                                                        }
                                                    />
                                                </div>
                                            </div>

                                            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-12">
                                                <div className="flex flex-col gap-2 md:col-span-8">
                                                    <div>
                                                        <div className="mb-1 flex items-center justify-between text-[11px] text-stone-400">
                                                            <span>画面提示词（一句话，简单直白：拍什么 + 产品动作 + 镜头怎么走 + 光线）</span>
                                                            {styleWarnings.length > 0 ? (
                                                                <span className="text-amber-400">建议去掉多余风格词：{styleWarnings.join("、")}</span>
                                                            ) : null}
                                                        </div>
                                                        <Input.TextArea
                                                            rows={2}
                                                            value={shot.visualPrompt}
                                                            onChange={(e) => updateShot(shot.id, { visualPrompt: e.target.value })}
                                                            placeholder="例如：女模特单手拿起筋膜刀向镜头展示，镜头缓慢推进，自然窗光"
                                                        />
                                                    </div>
                                                    <div>
                                                        <div className="mb-1 flex items-center justify-between text-[11px] text-stone-400">
                                                            <span>
                                                                口播文案（一镜只讲一个点 · 建议约 {Math.round((shot.duration || 5) * 4.5)} 字，当前 {shot.voiceover.replace(/\s+/g, "").length} 字）
                                                            </span>
                                                            {shot.audioDuration ? (
                                                                <span className="text-emerald-400">
                                                                    实测配音 {shot.audioDuration}s → 画面自动拉齐至 {(shot.audioDuration + 0.3).toFixed(1)}s
                                                                </span>
                                                            ) : null}
                                                        </div>
                                                        <Input.TextArea
                                                            rows={2}
                                                            value={shot.voiceover}
                                                            onChange={(e) => updateShot(shot.id, { voiceover: e.target.value, audioUrl: undefined, audioDuration: undefined })}
                                                            style={
                                                                voWarnings.length > 0
                                                                    ? { background: "rgba(245, 158, 11, 0.16)", borderColor: "#f59e0b" }
                                                                    : undefined
                                                            }
                                                            placeholder="只能写用户提供的卖点与画面可见事实"
                                                        />
                                                        {voWarnings.length > 0 ? (
                                                            <div className="mt-1 flex flex-wrap gap-1.5">
                                                                {voWarnings.map((w, wi) => (
                                                                    <span key={wi} className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] text-amber-300">
                                                                        ⚠ {w.reason}
                                                                    </span>
                                                                ))}
                                                            </div>
                                                        ) : null}
                                                        {shot.audioUrl ? <audio src={shot.audioUrl} controls className="mt-1.5 h-8 w-full" /> : null}
                                                    </div>
                                                </div>

                                                <div className="flex flex-col items-center justify-center rounded-lg border border-white/10 bg-black/40 p-2 md:col-span-4">
                                                    {shot.videoUrl ? (
                                                        <video src={shot.videoUrl} controls muted className="max-h-40 w-full rounded object-contain" />
                                                    ) : shot.status === "generating" ? (
                                                        <div className="flex flex-col items-center gap-1.5 py-6 text-xs text-sky-300">
                                                            <LoaderCircle className="size-5 animate-spin" />
                                                            <span>正在排队生成本镜视频...</span>
                                                        </div>
                                                    ) : shot.status === "error" ? (
                                                        <div className="px-2 py-4 text-center text-xs text-red-400">
                                                            <div>生成失败：{shot.error}</div>
                                                            <div className="mt-1 text-stone-400">可点击右上角「生成本镜」单独重试</div>
                                                        </div>
                                                    ) : shot.keyframeUrl ? (
                                                        <div className="flex flex-col items-center gap-1">
                                                            <img src={shot.keyframeUrl} alt="" className="max-h-32 rounded object-contain" />
                                                            <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300">
                                                                ✓ 首帧定妆图已锁定（将与商品主图双传生成）
                                                            </span>
                                                        </div>
                                                    ) : refImg ? (
                                                        <div className="flex flex-col items-center gap-1">
                                                            <img src={refImg.dataUrl} alt="" className="max-h-28 rounded object-contain opacity-80" />
                                                            <span className="text-[11px] text-stone-500">
                                                                {shot.canvasNodeId ? "已在画布建节点，生成后自动同步" : "待生成（参考图预览）"}
                                                            </span>
                                                        </div>
                                                    ) : (
                                                        <span className="text-xs text-stone-500">待生成</span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ) : null}

                    {/* STEP 6 */}
                    {state.shots.length > 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3.5">
                            <div className="flex flex-wrap items-center gap-4">
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="text-stone-400">转场：</span>
                                    <Segmented
                                        size="small"
                                        value={state.transition}
                                        onChange={(v) => updateState((prev) => ({ ...prev, transition: v as "cut" | "xfade" }))}
                                        options={[
                                            { label: "硬切（默认）", value: "cut" },
                                            { label: "短交叉淡化", value: "xfade" },
                                        ]}
                                    />
                                </div>
                                <div className="flex items-center gap-2 text-xs">
                                    <input
                                        ref={bgmInputRef}
                                        type="file"
                                        accept="audio/*"
                                        className="hidden"
                                        onChange={(e) => {
                                            void handleUploadBgm(e.target.files);
                                            e.target.value = "";
                                        }}
                                    />
                                    <Button size="small" icon={<Music className="size-3.5" />} onClick={() => bgmInputRef.current?.click()}>
                                        {state.bgmName ? `BGM：${state.bgmName.slice(0, 12)}` : "添加 BGM（可选）"}
                                    </Button>
                                    {state.bgmUrl ? (
                                        <>
                                            <span className="text-stone-400">音量</span>
                                            <div className="w-20">
                                                <Slider
                                                    min={0.04}
                                                    max={0.35}
                                                    step={0.02}
                                                    value={state.bgmVolume}
                                                    onChange={(v) => updateState((prev) => ({ ...prev, bgmVolume: v }))}
                                                />
                                            </div>
                                            <Button size="small" type="text" danger onClick={() => updateState((prev) => ({ ...prev, bgmUrl: undefined, bgmName: undefined }))}>
                                                清除
                                            </Button>
                                        </>
                                    ) : null}
                                </div>
                            </div>

                            <Tooltip title="自动补齐未合成配音，按配音时长+0.3s慢放拉齐(≤2倍+≤1s末帧定格)，烧录加粗白字黑边整句字幕并落回画布">
                                <Button
                                    type="primary"
                                    size="large"
                                    icon={composing ? <LoaderCircle className="size-4 animate-spin" /> : <Film className="size-4" />}
                                    disabled={composing || doneShotCount === 0}
                                    onClick={() => void handleComposeFinal()}
                                    className="!rounded-xl"
                                >
                                    {composing ? "正在合成成片并烧录字幕..." : `⑥ 合成带货成片并落回画布（${doneShotCount}/${state.shots.length}镜）`}
                                </Button>
                            </Tooltip>
                        </div>
                    ) : null}
                </div>
            </div>

            <AssetPickerModal
                open={assetPickerOpen}
                defaultTab="image"
                onClose={() => setAssetPickerOpen(false)}
                onInsert={(payload) => {
                    if (payload.kind !== "image") {
                        message.warning("请选择图片类型的资产作为商品图");
                        return;
                    }
                    updateState((prev) => ({
                        ...prev,
                        images: [
                            ...prev.images,
                            {
                                id: nanoid(),
                                name: payload.title || `资产图 ${prev.images.length + 1}`,
                                dataUrl: payload.dataUrl,
                                storageKey: payload.storageKey,
                                tag: prev.images.length === 0 ? "main" : "usage",
                            },
                        ],
                    }));
                    setAssetPickerOpen(false);
                }}
            />
        </>
    );

    return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
