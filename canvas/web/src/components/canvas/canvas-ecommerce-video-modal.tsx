import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Film, LoaderCircle, Music, Play, Plus, RefreshCw, ShoppingBag, Sparkles, Trash2, Upload, Volume2 } from "lucide-react";
import { App, Button, Checkbox, Input, InputNumber, Modal, Segmented, Select, Slider, Tag, Tooltip } from "antd";
import { nanoid } from "nanoid";

import {
    auditVisualPrompt,
    auditVoiceover,
    ECOMMERCE_VOICES,
    PRODUCT_IMAGE_TAG_LABELS,
    type EcommerceProductImage,
    type EcommerceProjectState,
    type EcommerceShot,
    type ProductImageTag,
} from "@/lib/ecommerce-guardrails";
import { composeEcommerceFinalVideo, generateEcommerceStoryboard, synthesizeShotVoiceover } from "@/services/api/ecommerce";
import { createVideoGenerationTask, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { captureVideoFrame } from "@/lib/canvas/canvas-video-frame";
import { readFileAsDataUrl } from "@/lib/image-utils";
import { useEffectiveConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

type Props = {
    open: boolean;
    canvasNodes: CanvasNodeData[];
    initialSelectedNodeIds: string[];
    editingNode?: CanvasNodeData | null;
    onClose: () => void;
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
    targetDuration: 30,
    aspectRatio: "9:16",
    voice: "xiaoxiao",
    transition: "cut",
    bgmVolume: 0.12,
    images: [],
    shots: [],
};

export function CanvasEcommerceVideoModal({ open, canvasNodes, initialSelectedNodeIds, editingNode, onClose, onComplete }: Props) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const bgmInputRef = useRef<HTMLInputElement>(null);

    const [state, setState] = useState<EcommerceProjectState>(DEFAULT_STATE);
    const [planning, setPlanning] = useState(false);
    const [batchGenerating, setBatchGenerating] = useState(false);
    const [synthesizingAudio, setSynthesizingAudio] = useState(false);
    const [composing, setComposing] = useState(false);
    const [activeAudioShotId, setActiveAudioShotId] = useState<string | null>(null);

    const canvasImageNodes = useMemo(
        () => canvasNodes.filter((n) => n.type === CanvasNodeType.Image && Boolean(n.metadata?.content)),
        [canvasNodes],
    );

    // 打开时初始化：若编辑已有带货视频节点则回填状态，否则自动带入当前选中的画布图片节点
    useEffect(() => {
        if (!open) return;
        if (editingNode?.metadata?.ecommerceProject) {
            setState(editingNode.metadata.ecommerceProject);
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

    const updateShot = (shotId: string, patch: Partial<EcommerceShot>) => {
        setState((prev) => ({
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
            setState((prev) => ({ ...prev, images: [...prev.images, ...added] }));
        }
    };

    const handleAddFromCanvasNode = (nodeId: string) => {
        const node = canvasImageNodes.find((n) => n.id === nodeId);
        if (!node?.metadata?.content) return;
        if (state.images.some((img) => img.sourceNodeId === nodeId)) {
            message.info("这张画布图片已在商品图列表中");
            return;
        }
        setState((prev) => ({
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
        setState((prev) => ({ ...prev, bgmUrl: dataUrl, bgmName: file.name }));
    };

    // Step 2: 让 Muse 生成分镜表并自动执行护栏自查
    const handleGenerateStoryboard = async () => {
        if (!state.productName.trim()) {
            message.warning("请先填写商品名");
            return;
        }
        if (!state.sellingPoints.trim()) {
            message.warning("请先填写卖点（用户原话）");
            return;
        }
        if (state.images.length === 0) {
            message.warning("请至少添加 1 张商品图");
            return;
        }
        setPlanning(true);
        try {
            const shots = await generateEcommerceStoryboard(config, {
                productName: state.productName.trim(),
                sellingPoints: state.sellingPoints.trim(),
                targetDuration: state.targetDuration,
                aspectRatio: state.aspectRatio,
                images: state.images,
            });
            setState((prev) => ({ ...prev, shots }));
            const hitCount = shots.filter((s) => auditVoiceover(s.voiceover, state.sellingPoints).length > 0).length;
            if (hitCount > 0) {
                message.warning(`分镜表已生成（共 ${shots.length} 镜），护栏自查发现 ${hitCount} 镜口播存在标黄提示，请先核对修改`);
            } else {
                message.success(`分镜表已生成（共 ${shots.length} 镜），护栏自查全部通过，确认后即可开始逐镜生成`);
            }
        } catch (err) {
            message.error(err instanceof Error ? err.message : "生成分镜表失败");
        } finally {
            setPlanning(false);
        }
    };

    // Step 3 & 4: 单镜生成（带同场景上一镜尾帧衔接）
    const generateSingleShot = async (shotIndex: number, latestShotsRef?: EcommerceShot[]): Promise<EcommerceShot | null> => {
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
        updateShot(shot.id, { status: "generating", error: undefined });
        try {
            const refs: Array<{ id: string; name: string; type: string; dataUrl: string }> = [];
            // 收尾衔接：同场景相邻镜，带上上一镜的最后一帧作参考，承接结尾画面继续
            if (shot.sameSceneAsPrev && shotIndex > 0) {
                const prevShot = list[shotIndex - 1];
                if (prevShot?.videoUrl) {
                    try {
                        const tailBlob = await captureVideoFrame(prevShot.videoUrl, "last", 0);
                        const tailDataUrl = await readFileAsDataUrl(new File([tailBlob], "prev_tail.png", { type: "image/png" }));
                        refs.push({ id: `tail-${Date.now()}`, name: "prev_tail.png", type: "image/png", dataUrl: tailDataUrl });
                    } catch {
                        // 若尾帧抽取失败，继续用本镜商品参考图
                    }
                }
            }
            refs.push({ id: refImg.id, name: `${refImg.name}.png`, type: "image/png", dataUrl: refImg.dataUrl });

            const shotConfig = {
                ...config,
                model: config.videoModel || "muse-video",
                size: state.aspectRatio,
                videoSeconds: String(Math.min(8, Math.max(4, shot.duration || 5))),
                vquality: config.vquality || "720",
                videoFps: "30",
                videoMode: "strict",
                videoGenerateAudio: "off",
            };
            const promptText =
                shot.sameSceneAsPrev && refs.length > 1
                    ? `承接第一张上一镜结尾画面继续拍摄，产品外观严格保持第二张商品参考图一致：${shot.visualPrompt}`
                    : shot.visualPrompt;

            const task = await createVideoGenerationTask(shotConfig, promptText, refs);
            const rawRes = await waitForVideoGenerationTask(shotConfig, task);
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
            for (let i = 0; i < working.length; i += 1) {
                if (working[i].status === "done" && working[i].videoUrl) continue;
                const result = await generateSingleShot(i, working);
                if (result) working[i] = result;
            }
            message.success("分镜队列处理完成");
        } finally {
            setBatchGenerating(false);
        }
    };

    // Step 5: 逐镜合成配音并量出真实时长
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

    // Step 6: 合成成片并落回画布
    const handleComposeFinal = async () => {
        const readyShots = state.shots.filter((s) => s.status === "done" && s.videoUrl);
        if (readyShots.length === 0) {
            message.warning("请至少先生成 1 个分镜视频");
            return;
        }
        if (readyShots.length < state.shots.length) {
            message.warning(`还有 ${state.shots.length - readyShots.length} 个分镜未生成，将仅合成已完成的 ${readyShots.length} 镜`);
        }
        setComposing(true);
        try {
            // 自动补齐未合成配音的镜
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

    return (
        <Modal
            open={open}
            onCancel={onClose}
            footer={null}
            width={980}
            centered
            destroyOnHidden={false}
            title={
                <div className="flex items-center gap-2">
                    <ShoppingBag className="size-4 text-amber-400" />
                    <span>带货视频工作台</span>
                    <Tag color="gold" className="!m-0 !rounded-full !text-[11px]">
                        商品图 + 卖点 → 分镜 → 逐镜生成 → 配音拉齐 → 合成成片
                    </Tag>
                </div>
            }
        >
            <div data-canvas-no-zoom className="thin-scrollbar flex max-h-[78vh] flex-col gap-4 overflow-y-auto pr-1 pt-1" onWheelCapture={(e) => e.stopPropagation()}>
                {/* STEP 1: 输入 */}
                <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5">
                    <div className="mb-2.5 flex items-center justify-between">
                        <span className="text-xs font-semibold text-stone-200">① 输入商品图、卖点与规格</span>
                        <div className="flex items-center gap-2">
                            {canvasImageNodes.length > 0 ? (
                                <Select
                                    size="small"
                                    placeholder="+ 从画布导入图片节点"
                                    style={{ width: 175 }}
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
                                上传商品图
                            </Button>
                        </div>
                    </div>

                    {/* 商品图与标签 */}
                    {state.images.length > 0 ? (
                        <div className="mb-3 flex flex-wrap gap-2.5">
                            {state.images.map((img, idx) => (
                                <div key={img.id} className="flex w-[112px] flex-col gap-1 rounded-lg border border-white/10 bg-black/25 p-1.5">
                                    <div className="relative h-20 w-full overflow-hidden rounded">
                                        <img src={img.dataUrl} alt={img.name} className="h-full w-full object-cover" />
                                        <button
                                            type="button"
                                            onClick={() => setState((prev) => ({ ...prev, images: prev.images.filter((x) => x.id !== img.id) }))}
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
                                            setState((prev) => ({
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
                        <div className="mb-3 rounded-lg border border-dashed border-white/15 py-4 text-center text-xs text-stone-400">
                            请上传商品图，或直接从画布已有图片节点导入（支持打标签：主图 / 使用图 / 套装图）
                        </div>
                    )}

                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                        <Input
                            placeholder="商品名（如：碳纤维弧形筋膜刀）"
                            value={state.productName}
                            onChange={(e) => setState((prev) => ({ ...prev, productName: e.target.value }))}
                        />
                        <div className="flex items-center gap-2">
                            <span className="shrink-0 text-xs text-stone-400">时长</span>
                            <Segmented
                                size="small"
                                value={state.targetDuration}
                                onChange={(val) => setState((prev) => ({ ...prev, targetDuration: val as 15 | 30 | 60 }))}
                                options={[
                                    { label: "15秒", value: 15 },
                                    { label: "30秒", value: 30 },
                                    { label: "60秒", value: 60 },
                                ]}
                            />
                            <Segmented
                                size="small"
                                value={state.aspectRatio}
                                onChange={(val) => setState((prev) => ({ ...prev, aspectRatio: val as "9:16" | "16:9" | "1:1" }))}
                                options={[
                                    { label: "9:16", value: "9:16" },
                                    { label: "16:9", value: "16:9" },
                                    { label: "1:1", value: "1:1" },
                                ]}
                            />
                        </div>
                        <Select
                            value={state.voice}
                            onChange={(voice) => setState((prev) => ({ ...prev, voice }))}
                            options={ECOMMERCE_VOICES}
                        />
                    </div>

                    <Input.TextArea
                        className="mt-2.5"
                        rows={2}
                        placeholder="核心卖点（请填写真实卖点原话，口播严格只用这里的内容 + 商品图可见事实，不编造价格/赠品/销量/功效）"
                        value={state.sellingPoints}
                        onChange={(e) => setState((prev) => ({ ...prev, sellingPoints: e.target.value }))}
                    />

                    <div className="mt-2.5 flex items-center justify-between">
                        <span className="text-[11px] text-stone-400">
                            护栏已启用：禁止编造价格/赠品/销量/认证与广告法敏感词 · 画面提示词保持简单直白 · 套装图串品提醒
                        </span>
                        <Button type="primary" icon={planning ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />} disabled={planning} onClick={() => void handleGenerateStoryboard()}>
                            {state.shots.length ? "重新生成分镜表" : "② 让 Muse 写分镜表"}
                        </Button>
                    </div>
                </div>

                {/* STEP 2 & 3 & 4 & 5: 分镜表 + 逐镜生成 + 配音拉齐 */}
                {state.shots.length > 0 ? (
                    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-stone-200">
                                    ③ 分镜表与逐镜生成（已完成 {doneShotCount}/{state.shots.length} 镜）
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
                                        setState((prev) => ({
                                            ...prev,
                                            shots: [
                                                ...prev.shots,
                                                {
                                                    id: nanoid(),
                                                    index: prev.shots.length + 1,
                                                    visualPrompt: "",
                                                    voiceover: "",
                                                    refImageId: prev.images[0]?.id || "",
                                                    duration: 5,
                                                    sameSceneAsPrev: prev.shots.length > 0,
                                                    status: "idle",
                                                },
                                            ],
                                        }))
                                    }
                                >
                                    加一镜
                                </Button>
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
                                    type="primary"
                                    icon={batchGenerating ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                    disabled={batchGenerating}
                                    onClick={() => void handleGenerateAllShots()}
                                >
                                    {batchGenerating ? "逐镜排队生成中..." : "开始逐镜生成全部"}
                                </Button>
                            </div>
                        </div>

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
                                                    style={{ width: 150 }}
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
                                                        max={8}
                                                        value={shot.duration}
                                                        onChange={(v) => updateShot(shot.id, { duration: Math.min(8, Math.max(3, Number(v) || 5)) })}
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
                                                        setState((prev) => ({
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
                                                        <span>口播文案（同时作为整句字幕烧录）</span>
                                                        {shot.audioDuration ? (
                                                            <span className="text-emerald-400">
                                                                实测配音 {shot.audioDuration}s → 画面将自动慢放拉齐至 {(shot.audioDuration + 0.3).toFixed(1)}s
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
                                                    {shot.audioUrl ? (
                                                        <audio src={shot.audioUrl} controls className="mt-1.5 h-8 w-full" />
                                                    ) : null}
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
                                                ) : refImg ? (
                                                    <div className="flex flex-col items-center gap-1">
                                                        <img src={refImg.dataUrl} alt="" className="max-h-28 rounded object-contain opacity-80" />
                                                        <span className="text-[11px] text-stone-500">待生成（参考图预览）</span>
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

                {/* STEP 6: 合成成片 */}
                {state.shots.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] p-3.5">
                        <div className="flex flex-wrap items-center gap-4">
                            <div className="flex items-center gap-2 text-xs">
                                <span className="text-stone-400">转场：</span>
                                <Segmented
                                    size="small"
                                    value={state.transition}
                                    onChange={(v) => setState((prev) => ({ ...prev, transition: v as "cut" | "xfade" }))}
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
                                                onChange={(v) => setState((prev) => ({ ...prev, bgmVolume: v }))}
                                            />
                                        </div>
                                        <Button size="small" type="text" danger onClick={() => setState((prev) => ({ ...prev, bgmUrl: undefined, bgmName: undefined }))}>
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
        </Modal>
    );
}
