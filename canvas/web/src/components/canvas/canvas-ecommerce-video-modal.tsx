import { useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    Download,
    ExternalLink,
    FolderOpen,
    GitBranch,
    Grid2x2,
    Image as ImageIcon,
    Link2,
    LoaderCircle,
    Play,
    Plus,
    ShoppingBag,
    Sparkles,
    Trash2,
    Upload,
} from "lucide-react";
import { App, Button, Checkbox, Drawer, Input, InputNumber, Segmented, Select, Tag, Tooltip } from "antd";
import { nanoid } from "nanoid";

import {
    auditVisualPrompt,
    auditVoiceover,
    PRODUCT_IMAGE_TAG_LABELS,
    SHOT_ROLE_META,
    type EcommerceProductImage,
    type EcommerceProjectState,
    type EcommerceShot,
    type EcommerceShotRole,
    type ProductImageTag,
} from "@/lib/ecommerce-guardrails";
import { AssetPickerModal } from "@/components/canvas/asset-picker-modal";
import { analyzeEcommerceProduct, generateEcommerceStoryboard } from "@/services/api/ecommerce";
import { openMuseInspectWindow } from "@/services/api/video";
import { imageToDataUrl, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { splitDataUrl } from "@/lib/canvas/canvas-image-data";
import { useAssetStore } from "@/stores/use-asset-store";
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
    onRunCanvasKeyframes?: (nodeIds: string[]) => Promise<void>;
    onRunCanvasVideos?: (nodeIds: string[]) => Promise<void>;
    onExportCanvasVideos?: (nodeIds: string[], productName: string) => Promise<void>;
    onFocusCanvasNode?: (nodeId: string) => void;
    // 兼容旧调用签名（已回归无限画布路线，不再在抽屉内黑盒拼接成片）
    onTriggerCanvasShotGenerate?: (canvasNodeId: string, prompt: string) => void;
    onComplete?: (payload: {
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
    useAiKeyframes: false,
    targetDuration: 30,
    aspectRatio: "9:16",
    voice: "xiaoxiao",
    transition: "cut",
    bgmVolume: 0.12,
    images: [],
    shots: [],
};

export function CanvasEcommerceVideoModal({
    open,
    canvasNodes,
    initialSelectedNodeIds,
    editingNode,
    draftProject,
    onDraftChange,
    onClose,
    onDeployToCanvas,
    onRunCanvasKeyframes,
    onRunCanvasVideos,
    onExportCanvasVideos,
    onFocusCanvasNode,
}: Props) {
    const { message } = App.useApp();
    const config = useEffectiveConfig();
    const fileInputRef = useRef<HTMLInputElement>(null);

    const [state, setState] = useState<EcommerceProjectState>(DEFAULT_STATE);
    const [customDuration, setCustomDuration] = useState<number | null>(null);
    const [dropActive, setDropActive] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [analyzing, setAnalyzing] = useState(false);
    const [planning, setPlanning] = useState(false);
    const [runningKeyframes, setRunningKeyframes] = useState(false);
    const [runningVideos, setRunningVideos] = useState(false);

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

    // 打开时初始化：回填草稿或自动导入画布当前选中的图片节点
    useEffect(() => {
        if (!open) return;
        const base = editingNode?.metadata?.ecommerceProject || draftProject;
        if (base) {
            setState(base);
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

    // 实时同步画布上已铺出的首帧图节点与视频节点状态 + 共享 Muse 线程信息
    const deployedInfo = useMemo(() => {
        const keyframeIds: string[] = [];
        const videoIds: string[] = [];
        let keyframeDone = 0;
        let videoDone = 0;
        let sharedThreadUrl = state.sharedThreadUrl || "";
        let sharedAccountId = state.sharedAccountId || "";

        for (const shot of state.shots) {
            if (shot.keyframeNodeId) {
                const kfNode = canvasNodes.find((n) => n.id === shot.keyframeNodeId);
                if (kfNode) {
                    keyframeIds.push(kfNode.id);
                    if (kfNode.metadata?.content && kfNode.metadata?.status !== "loading") keyframeDone += 1;
                    if (!sharedThreadUrl && kfNode.metadata?.museThreadUrl) sharedThreadUrl = kfNode.metadata.museThreadUrl;
                    if (!sharedAccountId && kfNode.metadata?.museAccountId) sharedAccountId = kfNode.metadata.museAccountId;
                }
            }
            if (shot.canvasNodeId) {
                const vidNode = canvasNodes.find((n) => n.id === shot.canvasNodeId);
                if (vidNode) {
                    videoIds.push(vidNode.id);
                    if (vidNode.metadata?.content && vidNode.metadata?.status !== "loading") videoDone += 1;
                    if (!sharedThreadUrl && vidNode.metadata?.museThreadUrl) sharedThreadUrl = vidNode.metadata.museThreadUrl;
                    if (!sharedAccountId && vidNode.metadata?.museAccountId) sharedAccountId = vidNode.metadata.museAccountId;
                }
            }
        }
        return {
            deployed: videoIds.length > 0,
            keyframeIds,
            videoIds,
            keyframeDone,
            videoDone,
            sharedThreadUrl,
            sharedAccountId,
        };
    }, [canvasNodes, state.shots, state.sharedThreadUrl, state.sharedAccountId]);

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

    const handleSplitFourGrid = async (target: EcommerceProductImage) => {
        const hide = message.loading("正在将四宫格拆分为 4 张真实商品单图...", 0);
        try {
            const srcDataUrl = await imageToDataUrl({ dataUrl: target.dataUrl, storageKey: target.storageKey });
            const pieces = await splitDataUrl(srcDataUrl, { rows: 2, columns: 2 });
            const labels = ["左上主图", "右上细节", "左下使用", "右下套装"];
            const tags: ProductImageTag[] = ["main", "main", "usage", "bundle"];
            const splitImages: EcommerceProductImage[] = [];
            for (let i = 0; i < pieces.length; i += 1) {
                const stored = await uploadImage(pieces[i].dataUrl);
                splitImages.push({
                    id: nanoid(),
                    name: `${target.name || "商品"}-${labels[i] || `图${i + 1}`}`,
                    dataUrl: stored.url,
                    storageKey: stored.storageKey,
                    tag: tags[i] || "usage",
                });
            }
            updateState((prev) => {
                const idx = prev.images.findIndex((x) => x.id === target.id);
                if (idx < 0) return prev;
                const nextImages = [...prev.images.slice(0, idx), ...splitImages, ...prev.images.slice(idx + 1)];
                const firstId = splitImages[0]?.id || "";
                const nextShots = prev.shots.map((s) => (s.refImageId === target.id && firstId ? { ...s, refImageId: firstId } : s));
                return { ...prev, images: nextImages, shots: nextShots };
            });
            hide();
            message.success("已拆成 4 张真实单图（零 AI 重绘），可直接分别指定到各分镜");
        } catch (err) {
            hide();
            message.error(err instanceof Error ? err.message : "拆分四宫格失败");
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

    const handleAnalyzeProduct = async () => {
        if (state.images.length === 0) {
            message.warning("请至少添加 1 张干净的商品单图");
            return null;
        }
        setAnalyzing(true);
        try {
            const analysis = await analyzeEcommerceProduct(config, {
                productName: state.productName.trim() || state.images[0]?.name || "",
                sellingPoints: state.sellingPoints.trim(),
                images: state.images,
            });
            updateState((prev) => ({
                ...prev,
                productAnalysis: analysis,
                ...(!prev.productName.trim() && analysis.productName ? { productName: analysis.productName } : {}),
            }));
            message.success("产品分析与全片视觉锚点已生成，铺入画布时将作为全局节点连线生效");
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
            message.warning("请至少添加 1 张干净的商品单图");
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
            const resolvedProductName = state.productName.trim() || analysis?.productName || state.images[0]?.name || "商品";
            const shots = await generateEcommerceStoryboard(config, {
                productName: resolvedProductName,
                sellingPoints: state.sellingPoints.trim(),
                productAnalysis: analysis,
                targetDuration: state.targetDuration,
                aspectRatio: state.aspectRatio,
                images: state.images,
            });
            updateState((prev) => ({
                ...prev,
                productAnalysis: analysis,
                ...(!prev.productName.trim() && analysis?.productName ? { productName: analysis.productName } : {}),
                shots,
            }));
            message.success(`分镜控词表已生成（共 ${shots.length} 镜 · 约 ${shots.reduce((a, b) => a + b.duration, 0)} 秒），核对后点底部「一键铺入无限画布」`);
        } catch (err) {
            message.error(err instanceof Error ? err.message : "拆解分镜表失败");
        } finally {
            setPlanning(false);
        }
    };

    const handleDeployNodesToCanvas = () => {
        if (!state.shots.length) {
            message.warning("请先分析并拆解分镜表");
            return;
        }
        const updated = onDeployToCanvas(state);
        setState(updated);
        onDraftChange?.(updated);
        message.success(
            state.useAiKeyframes
                ? "已铺入无限画布（含可选 AI 首帧定妆列 + 视频尾帧串联）"
                : "已铺入无限画布（3 列直连：商品原图＋视觉锚点 → 视频提示词 → S01→S02 尾帧串联视频，不二次重画产品）",
        );
    };

    const handleRunKeyframes = async () => {
        if (!onRunCanvasKeyframes || !deployedInfo.keyframeIds.length || runningKeyframes) return;
        setRunningKeyframes(true);
        try {
            await onRunCanvasKeyframes(deployedInfo.keyframeIds);
        } finally {
            setRunningKeyframes(false);
        }
    };

    const handleRunVideos = async () => {
        if (!onRunCanvasVideos || !deployedInfo.videoIds.length || runningVideos) return;
        setRunningVideos(true);
        try {
            await onRunCanvasVideos(deployedInfo.videoIds);
        } finally {
            setRunningVideos(false);
        }
    };

    return (
        <>
            <Drawer
                open={open}
                onClose={onClose}
                placement="right"
                width={600}
                mask={false}
                rootClassName="muse-ecommerce-director-drawer"
                styles={{
                    header: { background: "#1b1917", borderBottom: "1px solid rgba(255,255,255,0.1)", padding: "12px 16px" },
                    body: { background: "#171513", padding: "14px 16px 88px 16px", color: "#e7e5e4" },
                    footer: { background: "#1b1917", borderTop: "1px solid rgba(255,255,255,0.1)", padding: "10px 16px" },
                }}
                title={
                    <div className="flex flex-wrap items-center gap-2 text-stone-100">
                        <ShoppingBag className="size-4 text-emerald-400" />
                        <span className="text-sm font-semibold">带货导演策划台</span>
                        <Tag color="green" className="!m-0 !rounded-full !text-[11px]">
                            控词 · 锁一致 · 铺入无限画布
                        </Tag>
                    </div>
                }
                footer={
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="text-[11px] text-stone-400">
                            {deployedInfo.deployed
                                ? deployedInfo.keyframeIds.length > 0
                                    ? `画布已铺入：首帧 ${deployedInfo.keyframeDone}/${deployedInfo.keyframeIds.length} · 视频 ${deployedInfo.videoDone}/${deployedInfo.videoIds.length}`
                                    : `画布已铺入：视频 ${deployedInfo.videoDone}/${deployedInfo.videoIds.length}（原图直连 + 尾帧串联）`
                                : state.shots.length
                                  ? `已拆 ${state.shots.length} 镜（约 ${totalShotDuration}s），铺入画布后直接生成`
                                  : "先放入干净商品单图并拆解分镜"}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                type="primary"
                                icon={<GitBranch className="size-3.5" />}
                                disabled={!state.shots.length}
                                onClick={handleDeployNodesToCanvas}
                            >
                                {deployedInfo.deployed ? "同步/补齐画布工作流" : "一键铺入无限画布"}
                            </Button>
                        </div>
                    </div>
                }
            >
                <div className="flex flex-col gap-3.5">
                    {/* 画布原生驱动条（铺入画布后显示，直接操作画布真实节点，不走弹窗黑盒） */}
                    {deployedInfo.deployed ? (
                        <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/[0.08] p-3">
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-200">
                                    <Link2 className="size-3.5" />
                                    <span>画布带货工作流已就位（同线程锁定）</span>
                                </div>
                                {deployedInfo.sharedAccountId || deployedInfo.sharedThreadUrl ? (
                                    <Button
                                        size="small"
                                        type="link"
                                        className="!h-auto !p-0 !text-[11px] !text-sky-300"
                                        icon={<ExternalLink className="size-3" />}
                                        onClick={async () => {
                                            const hide = message.loading("正在打开号池 Muse 窗口...", 0);
                                            try {
                                                await openMuseInspectWindow(config, {
                                                    accountId: deployedInfo.sharedAccountId || undefined,
                                                    threadUrl: deployedInfo.sharedThreadUrl || undefined,
                                                });
                                                hide();
                                            } catch (err) {
                                                hide();
                                                message.error(err instanceof Error ? err.message : "打开号池窗口失败");
                                            }
                                        }}
                                    >
                                        看号池 Muse 窗口
                                    </Button>
                                ) : null}
                            </div>
                            <div className="mb-2.5 text-[11px] leading-5 text-stone-300">
                                {deployedInfo.keyframeIds.length > 0
                                    ? "当前包含可选首帧列：先核对首帧图产品外观无误，再顺序跑视频；也可直接点画布单个视频节点调整尾帧接力模式。"
                                    : "当前为「真图直起 + 同场景尾帧接力」模式（不让 AI 二次重画产品）：跨场景自动绑定对应真实单图直起，同场景续拍自动连上一镜尾帧并叠加原图锁外观，全片共享同一 Muse 线程锁色温。"}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                {deployedInfo.keyframeIds.length > 0 ? (
                                    <Button
                                        size="small"
                                        icon={runningKeyframes ? <LoaderCircle className="size-3.5 animate-spin" /> : <ImageIcon className="size-3.5 text-amber-400" />}
                                        disabled={runningKeyframes || runningVideos}
                                        onClick={() => void handleRunKeyframes()}
                                    >
                                        {runningKeyframes
                                            ? "生成首帧图中..."
                                            : `① 顺序生成首帧图 (${deployedInfo.keyframeDone}/${deployedInfo.keyframeIds.length})`}
                                    </Button>
                                ) : null}
                                <Button
                                    size="small"
                                    type="primary"
                                    icon={runningVideos ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                    disabled={runningVideos || runningKeyframes || !deployedInfo.videoIds.length}
                                    onClick={() => void handleRunVideos()}
                                >
                                    {runningVideos
                                        ? "同线程顺序生视频中..."
                                        : `${deployedInfo.keyframeIds.length > 0 ? "② " : ""}顺序生成画布视频 (${deployedInfo.videoDone}/${deployedInfo.videoIds.length})`}
                                </Button>
                                {deployedInfo.videoDone > 0 && onExportCanvasVideos ? (
                                    <Button
                                        size="small"
                                        icon={<Download className="size-3.5" />}
                                        onClick={() => void onExportCanvasVideos(deployedInfo.videoIds, state.productName || "带货分镜")}
                                    >
                                        导出干净分镜 ({deployedInfo.videoDone})
                                    </Button>
                                ) : null}
                            </div>
                        </div>
                    ) : null}

                    {/* STEP 1: 商品母图与规格 */}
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
                            <span className="text-xs font-semibold text-stone-200">① 放入干净商品单图（勿直接塞四宫格）</span>
                            <div className="flex flex-wrap items-center gap-1.5">
                                <Button size="small" icon={<FolderOpen className="size-3.5 text-amber-400" />} onClick={() => setAssetPickerOpen(true)}>
                                    资产库
                                </Button>
                                {canvasImageNodes.length > 0 ? (
                                    <Select
                                        size="small"
                                        placeholder="+ 画布图片"
                                        style={{ width: 120 }}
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
                            <div className="mb-3 flex flex-wrap gap-2">
                                {state.images.map((img, idx) => (
                                    <div key={img.id} className="flex w-[104px] flex-col gap-1 rounded-lg border border-white/10 bg-black/30 p-1.5">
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
                                            <Tooltip title="若这是 2×2 四宫格拼图，点此一键裁剪拆成 4 张真实单图（不做 AI 重绘）">
                                                <button
                                                    type="button"
                                                    onClick={() => void handleSplitFourGrid(img)}
                                                    className="absolute bottom-1 right-1 flex cursor-pointer items-center gap-0.5 rounded bg-black/75 px-1 py-0.5 text-[10px] text-amber-300 hover:bg-amber-500 hover:text-black"
                                                >
                                                    <Grid2x2 className="size-2.5" />
                                                    <span>拆4宫格</span>
                                                </button>
                                            </Tooltip>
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
                            <div className="mb-3 rounded-lg border border-dashed border-white/20 px-3 py-4 text-center text-xs text-stone-400">
                                直接从左侧「资产」栏拖商品单图到这里，或点右上角导入（建议主图 + 手持使用图各 1 张干净单图）
                            </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2">
                            <Input
                                style={{ width: 200 }}
                                placeholder="商品名（如：磁吸无线充电宝）"
                                value={state.productName}
                                onChange={(e) => updateState((prev) => ({ ...prev, productName: e.target.value }))}
                            />
                            <div className="flex items-center gap-1">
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
                                            className={`h-7 cursor-pointer rounded-md border px-2 text-xs transition ${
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
                                    min={6}
                                    max={180}
                                    placeholder="自定义"
                                    value={customDuration}
                                    onChange={(val) => {
                                        if (val === null || val === undefined) {
                                            setCustomDuration(null);
                                            return;
                                        }
                                        const clamped = Math.max(6, Math.min(180, Number(val) || 30));
                                        setCustomDuration(clamped);
                                        updateState((prev) => ({ ...prev, targetDuration: clamped }));
                                    }}
                                    style={{ width: 76 }}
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
                        </div>

                        <Input.TextArea
                            className="mt-2.5"
                            rows={2}
                            placeholder="核心卖点（选填：留空则由 Muse 按商品图客观提炼；填写则严格按你的原话控制画面与口播参考）"
                            value={state.sellingPoints}
                            onChange={(e) => updateState((prev) => ({ ...prev, sellingPoints: e.target.value }))}
                        />

                        <div className="mt-2.5 flex items-center justify-end gap-2">
                            <Button
                                icon={analyzing ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5 text-amber-400" />}
                                disabled={analyzing || planning}
                                onClick={() => void handleAnalyzeProduct()}
                            >
                                {analyzing ? "分析产品中..." : state.productAnalysis ? "重新分析产品" : "② 先分析产品"}
                            </Button>
                            <Button
                                type="primary"
                                icon={planning ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                                disabled={analyzing || planning}
                                onClick={() => void handleGenerateStoryboard(false)}
                            >
                                {planning ? "拆解控词分镜..." : state.shots.length ? "重拆分镜控词" : "② 分析并拆解分镜"}
                            </Button>
                        </div>
                    </div>

                    {/* STEP 2: 产品分析与全片视觉锚点（落入画布第1列全局文本节点） */}
                    {state.productAnalysis ? (
                        <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3">
                            <div className="mb-2 flex items-center justify-between">
                                <span className="text-xs font-semibold text-amber-200">② 产品结构分析 & 全片视觉锚点</span>
                                <Tag color="gold" className="!m-0 !rounded-full !text-[10px]">
                                    铺入画布后改一处全局生效
                                </Tag>
                            </div>
                            <div className="mb-2 grid grid-cols-1 gap-2 text-xs">
                                <div className="rounded-lg border border-white/10 bg-black/25 p-2">
                                    <span className="text-[11px] text-stone-400">品类与硬结构：</span>
                                    <span className="text-stone-200">{state.productAnalysis.category}</span>
                                </div>
                                <div className="rounded-lg border border-white/10 bg-black/25 p-2">
                                    <span className="text-[11px] text-stone-400">人群与场景动作：</span>
                                    <span className="text-stone-200">{state.productAnalysis.targetUserAndScenario}</span>
                                </div>
                            </div>
                            <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] p-2">
                                <div className="mb-1 flex items-center justify-between text-[11px] text-emerald-300">
                                    <span>全片视觉锚点（锁死产品硬结构、统一暖光与台面基调）</span>
                                    <Checkbox
                                        checked={state.useSharedThread !== false}
                                        onChange={(e) => updateState((prev) => ({ ...prev, useSharedThread: e.target.checked }))}
                                    >
                                        <span className="text-[11px] text-emerald-200">同链共享 Muse 线程</span>
                                    </Checkbox>
                                </div>
                                <Input.TextArea
                                    rows={3}
                                    value={state.productAnalysis.visualBible || ""}
                                    onChange={(e) =>
                                        updateState((prev) =>
                                            prev.productAnalysis
                                                ? { ...prev, productAnalysis: { ...prev.productAnalysis, visualBible: e.target.value } }
                                                : prev,
                                        )
                                    }
                                    placeholder="写清统一环境材质、柔和自然暖光（禁止冷蓝偏色）、产品3~4个不可变形硬结构及绝不可变成的错误形态"
                                />
                            </div>
                            {state.productAnalysis.visualEvidenceMap.length > 0 ? (
                                <div className="mt-2 rounded-lg border border-white/10 bg-black/25 p-2 text-[11px]">
                                    <div className="mb-1 text-stone-400">卖点 → 可拍画面「演」法</div>
                                    {state.productAnalysis.visualEvidenceMap.map((ev, i) => (
                                        <div key={i} className="leading-5 text-stone-200">
                                            <span className="font-medium text-amber-300">· {ev.sellingPoint}</span> → {ev.visualAction}
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    {/* STEP 3: 分镜控词表（首帧词 + 视频词 + 剪辑口播备注） */}
                    {state.shots.length > 0 ? (
                        <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
                            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-xs font-semibold text-stone-200">
                                        ③ 分镜控词表（{state.shots.length} 镜 · 约 {totalShotDuration}s）
                                    </span>
                                    {flaggedShotCount > 0 ? (
                                        <Tag color="warning" className="!m-0 !rounded-full !text-[10px]">
                                            <AlertTriangle className="mr-1 inline size-3" />
                                            {flaggedShotCount} 镜口播参考有敏感词提醒
                                        </Tag>
                                    ) : (
                                        <Tag color="success" className="!m-0 !rounded-full !text-[10px]">
                                            <CheckCircle2 className="mr-1 inline size-3" />
                                            控词自查通过
                                        </Tag>
                                    )}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <Tooltip title="默认关闭：直接用你的真实商品图生视频 + 视频间尾帧串联，避免 AI 二次重画把产品画歪画错；仅在只有纯白底图、想让 AI 先补拍场景首帧时再勾选">
                                        <Checkbox
                                            checked={Boolean(state.useAiKeyframes)}
                                            onChange={(e) => updateState((prev) => ({ ...prev, useAiKeyframes: e.target.checked }))}
                                        >
                                            <span className="text-[11px] text-stone-300">先出AI首帧图(可选)</span>
                                        </Checkbox>
                                    </Tooltip>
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
                                                        role: "proof",
                                                        keyframePrompt: "",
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
                                </div>
                            </div>

                            <div className="flex flex-col gap-2.5">
                                {state.shots.map((shot, idx) => {
                                    const refImg = state.images.find((i) => i.id === shot.refImageId);
                                    const voWarnings = voiceoverAuditMap.get(shot.id) || [];
                                    const styleWarnings = auditVisualPrompt(shot.visualPrompt);
                                    const kfNode = shot.keyframeNodeId ? canvasNodes.find((n) => n.id === shot.keyframeNodeId) : undefined;
                                    const vidNode = shot.canvasNodeId ? canvasNodes.find((n) => n.id === shot.canvasNodeId) : undefined;
                                    return (
                                        <div key={shot.id} className="rounded-xl border border-white/10 bg-black/30 p-2.5">
                                            <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <Tag color="blue" className="!m-0 !font-semibold">
                                                        S0{idx + 1}
                                                    </Tag>
                                                    <Select
                                                        size="small"
                                                        style={{ width: 84 }}
                                                        value={shot.role || "demo"}
                                                        onChange={(role: EcommerceShotRole) => updateShot(shot.id, { role })}
                                                        options={(Object.keys(SHOT_ROLE_META) as EcommerceShotRole[]).map((r) => ({
                                                            value: r,
                                                            label: SHOT_ROLE_META[r].label,
                                                        }))}
                                                    />
                                                    <Select
                                                        size="small"
                                                        style={{ width: 120 }}
                                                        value={shot.refImageId || undefined}
                                                        placeholder="选商品母图"
                                                        onChange={(refImageId) => updateShot(shot.id, { refImageId })}
                                                        options={state.images.map((img, i) => ({
                                                            value: img.id,
                                                            label: `图${i + 1}·${PRODUCT_IMAGE_TAG_LABELS[img.tag]}`,
                                                        }))}
                                                    />
                                                    <InputNumber
                                                        size="small"
                                                        min={3}
                                                        max={10}
                                                        value={shot.duration}
                                                        onChange={(v) => updateShot(shot.id, { duration: Math.min(10, Math.max(3, Number(v) || 6)) })}
                                                        style={{ width: 58 }}
                                                        suffix="s"
                                                    />
                                                    {idx > 0 ? (
                                                        <Tooltip title="勾选后：画布生成本镜时自动抽取上一镜视频的最后一帧作首帧，并叠加所选商品原图锁外观；取消勾选则本镜直接用所选商品原图独立起镜">
                                                            <Checkbox
                                                                checked={shot.sameSceneAsPrev}
                                                                onChange={(e) => updateShot(shot.id, { sameSceneAsPrev: e.target.checked })}
                                                            >
                                                                <span className="text-[11px] text-emerald-300">尾帧接力上一镜</span>
                                                            </Checkbox>
                                                        </Tooltip>
                                                    ) : null}
                                                </div>
                                                <div className="flex items-center gap-1">
                                                    {kfNode?.metadata?.content ? (
                                                        <Tag
                                                            color="gold"
                                                            className="!m-0 cursor-pointer !text-[10px]"
                                                            onClick={() => onFocusCanvasNode?.(kfNode.id)}
                                                        >
                                                            首帧已出
                                                        </Tag>
                                                    ) : null}
                                                    {vidNode ? (
                                                        <Tag
                                                            color={
                                                                vidNode.metadata?.status === "loading"
                                                                    ? "processing"
                                                                    : vidNode.metadata?.content
                                                                      ? "success"
                                                                      : vidNode.metadata?.status === "error"
                                                                        ? "error"
                                                                        : "default"
                                                            }
                                                            className="!m-0 cursor-pointer !text-[10px]"
                                                            onClick={() => onFocusCanvasNode?.(vidNode.id)}
                                                        >
                                                            {vidNode.metadata?.status === "loading"
                                                                ? "画布生成中"
                                                                : vidNode.metadata?.content
                                                                  ? "画布已出片"
                                                                  : vidNode.metadata?.status === "error"
                                                                    ? "生成失败"
                                                                    : "已在画布"}
                                                        </Tag>
                                                    ) : null}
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

                                            <div className="flex flex-col gap-2">
                                                {state.useAiKeyframes ? (
                                                    <div>
                                                        <div className="mb-1 flex items-center justify-between text-[11px] text-amber-300/90">
                                                            <span>可选 AI 首帧定妆图提示词（先出静态首帧图）</span>
                                                            {refImg?.tag === "bundle" ? <span className="text-amber-400">⚠ 套装图易串品</span> : null}
                                                        </div>
                                                        <Input.TextArea
                                                            rows={2}
                                                            value={shot.keyframePrompt || ""}
                                                            onChange={(e) => updateShot(shot.id, { keyframePrompt: e.target.value })}
                                                            placeholder="写清景别、环境、产品完整入画位置、手部姿态、柔和自然暖光、无拼图无文字"
                                                        />
                                                    </div>
                                                ) : null}
                                                <div>
                                                    <div className="mb-1 flex items-center justify-between text-[11px] text-sky-300/90">
                                                        <span>
                                                            {idx > 0 && shot.sameSceneAsPrev
                                                                ? "视频动作与运镜提示词（承接上一镜尾帧 + 商品原图锁外观）"
                                                                : "视频动作与运镜提示词（直接以所选商品原图起动）"}
                                                        </span>
                                                        {styleWarnings.length > 0 ? (
                                                            <span className="text-amber-400">去空词：{styleWarnings.join("、")}</span>
                                                        ) : null}
                                                    </div>
                                                    <Input.TextArea
                                                        rows={2}
                                                        value={shot.visualPrompt}
                                                        onChange={(e) => updateShot(shot.id, { visualPrompt: e.target.value })}
                                                        placeholder="一句话写清：产品具体动作 + 手部动作 + 缓慢平稳运镜 + 统一暖光"
                                                    />
                                                </div>
                                                <div>
                                                    <div className="mb-1 flex items-center justify-between text-[11px] text-stone-400">
                                                        <span>后期剪辑口播参考（仅作节点备注，不做 AI 配音 · 约 {Math.round(shot.duration * 4.2)} 字）</span>
                                                    </div>
                                                    <Input
                                                        size="small"
                                                        value={shot.voiceover}
                                                        onChange={(e) => updateShot(shot.id, { voiceover: e.target.value })}
                                                        style={voWarnings.length > 0 ? { borderColor: "#f59e0b" } : undefined}
                                                        placeholder="导出进剪映后配真人音的文案参考"
                                                    />
                                                    {voWarnings.length > 0 ? (
                                                        <div className="mt-1 flex flex-wrap gap-1">
                                                            {voWarnings.map((w, wi) => (
                                                                <span key={wi} className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-300">
                                                                    ⚠ {w.reason}
                                                                </span>
                                                            ))}
                                                        </div>
                                                    ) : null}
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ) : null}
                </div>
            </Drawer>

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
}
