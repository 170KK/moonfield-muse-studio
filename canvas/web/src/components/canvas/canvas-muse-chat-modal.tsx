import {
    useEffect,
    useRef,
    useState,
    type ChangeEvent as ReactChangeEvent,
    type ClipboardEvent as ReactClipboardEvent,
    type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import {
    CheckCircle2,
    ExternalLink,
    GripHorizontal,
    ImagePlus,
    LoaderCircle,
    LocateFixed,
    MessageSquare,
    Music2,
    PlusCircle,
    RefreshCw,
    Send,
    Sparkles,
    X,
} from "lucide-react";
import { Button, Input, Tag, Tooltip } from "antd";

import { readFileAsDataUrl } from "@/lib/image-utils";
import type { CanvasNodeData } from "@/types/canvas";

type CanvasMuseChatModalProps = {
    node: CanvasNodeData | null;
    open: boolean;
    sending: boolean;
    syncing?: boolean;
    stageProgress?: { progress?: number; stageText?: string };
    onClose: () => void;
    onSend: (nodeId: string, text: string, images?: string[]) => Promise<void>;
    onSyncThread?: (nodeId: string) => Promise<void>;
    onResetThread?: (nodeId: string) => void;
    onInspectWindow?: (nodeId: string) => Promise<void>;
    onFocusCanvasNode?: (nodeId: string) => void;
};

const QUICK_REPLIES = [
    "按你刚才指出的偏差，直接重做一版",
    "产品变形了，请先分析产品结构细节，再重新生成一版",
    "先帮我出 2 张不同角度的首帧参考图给我挑一下",
    "人物五官、穿搭和物品道具请严格与参考图保持一致，重新生成",
];

const PANEL_WIDTH = 560;

export function CanvasMuseChatModal({
    node,
    open,
    sending,
    syncing = false,
    stageProgress,
    onClose,
    onSend,
    onSyncThread,
    onResetThread,
    onInspectWindow,
    onFocusCanvasNode,
}: CanvasMuseChatModalProps) {
    const [input, setInput] = useState("");
    const [pendingImages, setPendingImages] = useState<string[]>([]);
    const [errorText, setErrorText] = useState("");
    const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

    const history = node?.metadata?.museChatHistory || [];
    const threadUrl = node?.metadata?.museThreadUrl || "";
    const hasThread = Boolean(threadUrl);

    useEffect(() => {
        if (!open) return;
        setPos((prev) => {
            if (prev) return prev;
            const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
            const vh = typeof window !== "undefined" ? window.innerHeight : 800;
            return {
                x: Math.max(24, vw - PANEL_WIDTH - 36),
                y: Math.max(40, Math.round((vh - 640) / 2)),
            };
        });
    }, [open]);

    useEffect(() => {
        if (!open) return;
        setErrorText("");
        const scrollToBottom = () => {
            const el = listRef.current;
            if (el) el.scrollTop = el.scrollHeight;
        };
        scrollToBottom();
        const raf = requestAnimationFrame(scrollToBottom);
        const timer = setTimeout(scrollToBottom, 90);
        return () => {
            cancelAnimationFrame(raf);
            clearTimeout(timer);
        };
    }, [open, node?.id, history.length, sending, stageProgress?.stageText]);

    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            const drag = dragRef.current;
            if (!drag) return;
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const nextX = Math.max(-PANEL_WIDTH + 180, Math.min(vw - 160, drag.origX + (e.clientX - drag.startX)));
            const nextY = Math.max(8, Math.min(vh - 64, drag.origY + (e.clientY - drag.startY)));
            setPos({ x: nextX, y: nextY });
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

    const handleDragStart = (e: ReactMouseEvent<HTMLDivElement>) => {
        if (e.button !== 0 || (e.target as HTMLElement)?.closest("button")) return;
        e.preventDefault();
        e.stopPropagation();
        const current = pos || { x: 100, y: 80 };
        dragRef.current = { startX: e.clientX, startY: e.clientY, origX: current.x, origY: current.y };
    };

    const appendImageFiles = async (files: File[]) => {
        const imgFiles = files.filter((f) => f.type.startsWith("image/")).slice(0, 6);
        if (!imgFiles.length) return;
        const urls = await Promise.all(imgFiles.map((f) => readFileAsDataUrl(f)));
        setPendingImages((prev) => [...prev, ...urls].slice(0, 6));
    };

    const handleFileChange = async (e: ReactChangeEvent<HTMLInputElement>) => {
        const files = Array.from(e.target.files || []);
        e.target.value = "";
        await appendImageFiles(files);
    };

    const handlePaste = async (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
        const items = Array.from(e.clipboardData?.items || []);
        const files = items
            .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
            .map((it) => it.getAsFile())
            .filter((f): f is File => Boolean(f));
        if (files.length > 0) {
            e.preventDefault();
            await appendImageFiles(files);
        }
    };

    const handleSubmit = async (textOverride?: string) => {
        if (!node || sending) return;
        const rawText = (textOverride ?? input).trim();
        const text = rawText || (pendingImages.length > 0 ? "请结合我上传的参考图片进行分析或生成" : "");
        if (!text) return;
        const attached = textOverride ? undefined : pendingImages.length > 0 ? [...pendingImages] : undefined;
        setErrorText("");
        if (!textOverride) {
            setInput("");
            setPendingImages([]);
        }
        try {
            await onSend(node.id, text, attached);
        } catch (err) {
            setErrorText(err instanceof Error ? err.message : "发送失败，请稍后重试");
        }
    };

    if (!open || !node) return null;

    const pct = typeof stageProgress?.progress === "number" && stageProgress.progress > 0 ? Math.min(99, Math.round(stageProgress.progress)) : undefined;

    const content = (
        <div
            data-canvas-no-zoom
            data-muse-chat-window="true"
            style={{
                position: "fixed",
                left: pos?.x ?? 100,
                top: pos?.y ?? 64,
                width: PANEL_WIDTH,
                maxWidth: "calc(100vw - 24px)",
                zIndex: 1100,
            }}
            className="flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#1b1917]/95 text-stone-100 shadow-2xl backdrop-blur-md"
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onWheelCapture={(e) => e.stopPropagation()}
        >
            {/* 可自由拖拽的标题栏 */}
            <div
                onMouseDown={handleDragStart}
                className="flex cursor-grab select-none items-center justify-between gap-2 border-b border-white/10 bg-white/[0.03] px-3.5 py-2.5 active:cursor-grabbing"
                title="按住拖动窗口位置"
            >
                <div className="flex min-w-0 items-center gap-2">
                    <GripHorizontal className="size-4 shrink-0 text-stone-500" />
                    <MessageSquare className="size-4 shrink-0 text-sky-400" />
                    <span className="truncate text-sm font-semibold">Muse 实时对话小窗</span>
                    {hasThread ? (
                        <Tag color="success" className="!m-0 shrink-0 !rounded-full !text-[11px]">
                            已连原线程
                        </Tag>
                    ) : (
                        <Tag color="processing" className="!m-0 shrink-0 !rounded-full !text-[11px]">
                            自由新对话
                        </Tag>
                    )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    {hasThread && onSyncThread ? (
                        <Tooltip title="从 Muse 原线程完整拉取所有多段对话气泡（防止历史漏句）">
                            <button
                                type="button"
                                disabled={sending || syncing}
                                onClick={() => void onSyncThread(node.id)}
                                className="flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 text-[11px] text-stone-300 transition hover:bg-white/15 hover:text-white disabled:opacity-45"
                            >
                                <RefreshCw className={`size-3 ${syncing ? "animate-spin text-sky-400" : ""}`} />
                                <span>同步记录</span>
                            </button>
                        </Tooltip>
                    ) : null}
                    {hasThread && onInspectWindow ? (
                        <Tooltip title="打开号池隔离浏览器中的原 Muse 网页窗口对照查看">
                            <button
                                type="button"
                                onClick={() => void onInspectWindow(node.id)}
                                className="flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 text-[11px] text-stone-300 transition hover:bg-white/15 hover:text-white"
                            >
                                <ExternalLink className="size-3" />
                                <span>原窗口</span>
                            </button>
                        </Tooltip>
                    ) : null}
                    {(hasThread || history.length > 0) && onResetThread ? (
                        <Tooltip title="清空当前绑定，开启一个全新的 Muse 对话话题">
                            <button
                                type="button"
                                disabled={sending}
                                onClick={() => onResetThread(node.id)}
                                className="flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2 text-[11px] text-stone-300 transition hover:bg-white/15 hover:text-white disabled:opacity-45"
                            >
                                <PlusCircle className="size-3" />
                                <span>新话题</span>
                            </button>
                        </Tooltip>
                    ) : null}
                    <button
                        type="button"
                        onClick={onClose}
                        className="flex size-7 cursor-pointer items-center justify-center rounded-lg text-stone-400 transition hover:bg-white/10 hover:text-white"
                        aria-label="关闭"
                    >
                        <X className="size-4" />
                    </button>
                </div>
            </div>

            <div className="flex flex-col gap-2.5 p-3.5">
                <div className="flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-[11px] text-stone-400">
                    <span className="truncate">
                        当前锚点：<strong className="text-stone-200">{node.title || "画布节点"}</strong>
                    </span>
                    <span className="shrink-0 text-emerald-300/90">对话产出的视频 / 图片均自动上画布</span>
                </div>

                <div
                    ref={listRef}
                    className="thin-scrollbar flex max-h-[440px] min-h-[260px] flex-col gap-2.5 overflow-y-auto rounded-xl border border-white/10 bg-black/30 p-3"
                >
                    {history.length === 0 ? (
                        <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center text-xs text-stone-400">
                            <Sparkles className="size-5 text-sky-400/80" />
                            <div className="font-medium text-stone-200">像在 Muse 网页里一样自由多轮对话</div>
                            <div className="max-w-[400px] leading-5 opacity-80">
                                无论是讨论脚本、贴图让它先分析产品、让它出几张参考图挑选，还是连续改稿出视频——Muse 回复的所有气泡都会完整展示，生成的图片与视频也会自动落到画布空白区。
                            </div>
                        </div>
                    ) : (
                        history.map((msg) => {
                            const isUser = msg.role === "user";
                            return (
                                <div key={msg.id} className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}>
                                    <div
                                        className={`max-w-[90%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-xs leading-5 ${
                                            isUser ? "bg-sky-600/85 text-white" : "border border-white/10 bg-white/[0.06] text-stone-200"
                                        }`}
                                    >
                                        {msg.attachedImages && msg.attachedImages.length > 0 ? (
                                            <div className="mb-2 flex flex-wrap gap-1.5">
                                                {msg.attachedImages.map((imgUrl, idx) => (
                                                    <img
                                                        key={idx}
                                                        src={imgUrl}
                                                        alt=""
                                                        className="size-14 rounded-lg border border-white/20 object-cover"
                                                    />
                                                ))}
                                            </div>
                                        ) : null}

                                        {msg.text ? <div>{msg.text}</div> : null}

                                        {!isUser && msg.options && msg.options.length > 0 ? (
                                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                                                {msg.options.map((opt) => (
                                                    <Button
                                                        key={opt}
                                                        size="small"
                                                        type="primary"
                                                        ghost
                                                        disabled={sending}
                                                        onClick={() => void handleSubmit(opt)}
                                                        className="!h-auto !whitespace-normal !rounded-xl !px-2.5 !py-1 !text-left !text-[11px]"
                                                    >
                                                        {opt}
                                                    </Button>
                                                ))}
                                            </div>
                                        ) : null}

                                        {msg.mediaUrl && msg.mediaKind === "video" ? (
                                            <div className={`${msg.text ? "mt-2" : ""} space-y-1.5`}>
                                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                                                        <CheckCircle2 className="size-3" />
                                                        <span>已自动显示到画布视频节点</span>
                                                    </span>
                                                    {msg.targetCanvasNodeId && onFocusCanvasNode ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => onFocusCanvasNode(msg.targetCanvasNodeId!)}
                                                            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-sky-400/35 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300 transition hover:bg-sky-500/25"
                                                        >
                                                            <LocateFixed className="size-3" />
                                                            <span>定位画布节点</span>
                                                        </button>
                                                    ) : null}
                                                </div>
                                                <video
                                                    src={msg.mediaUrl}
                                                    controls
                                                    playsInline
                                                    className="max-h-52 w-full rounded-lg bg-black object-contain"
                                                    onLoadedMetadata={(e) => {
                                                        e.currentTarget.muted = false;
                                                        if (e.currentTarget.volume === 0) e.currentTarget.volume = 1;
                                                    }}
                                                />
                                            </div>
                                        ) : null}

                                        {msg.mediaUrl && msg.mediaKind === "image" ? (
                                            <div className={`${msg.text ? "mt-2" : ""} space-y-1.5`}>
                                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                                                        <CheckCircle2 className="size-3" />
                                                        <span>已自动显示到画布图片节点</span>
                                                    </span>
                                                    {msg.targetCanvasNodeId && onFocusCanvasNode ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => onFocusCanvasNode(msg.targetCanvasNodeId!)}
                                                            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-sky-400/35 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300 transition hover:bg-sky-500/25"
                                                        >
                                                            <LocateFixed className="size-3" />
                                                            <span>定位画布节点</span>
                                                        </button>
                                                    ) : null}
                                                </div>
                                                <img
                                                    src={msg.mediaUrl}
                                                    alt=""
                                                    onClick={() => msg.targetCanvasNodeId && onFocusCanvasNode?.(msg.targetCanvasNodeId)}
                                                    className="max-h-52 w-full cursor-pointer rounded-lg bg-black/40 object-contain"
                                                />
                                            </div>
                                        ) : null}

                                        {msg.mediaUrl && msg.mediaKind === "audio" ? (
                                            <div className={`${msg.text ? "mt-2" : ""} space-y-1.5`}>
                                                <div className="inline-flex items-center gap-1 rounded-full bg-indigo-500/20 px-2 py-0.5 text-[11px] text-indigo-300">
                                                    <Music2 className="size-3" />
                                                    <span>Muse 返回的音频附件（可直接播放）</span>
                                                </div>
                                                <audio
                                                    src={msg.mediaUrl}
                                                    controls
                                                    className="h-9 w-full min-w-[240px]"
                                                    onLoadedMetadata={(e) => {
                                                        e.currentTarget.muted = false;
                                                        if (e.currentTarget.volume === 0) e.currentTarget.volume = 1;
                                                    }}
                                                />
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            );
                        })
                    )}
                    {sending ? (
                        <div className="flex w-full max-w-[88%] flex-col gap-1.5 self-start rounded-2xl border border-white/10 bg-white/[0.06] px-3.5 py-2.5 text-xs text-stone-300">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2">
                                    <LoaderCircle className="size-3.5 shrink-0 animate-spin text-sky-400" />
                                    <span>{stageProgress?.stageText || "Muse 正在思考与回复中..."}</span>
                                </div>
                                {pct !== undefined ? <span className="shrink-0 text-[11px] font-semibold text-sky-300 tabular-nums">{pct}%</span> : null}
                            </div>
                            {pct !== undefined ? (
                                <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                                    <div className="h-full rounded-full bg-sky-400 transition-all duration-500" style={{ width: `${pct}%` }} />
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>

                {errorText ? (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{errorText}</div>
                ) : null}

                <div className="flex flex-wrap gap-1.5">
                    {QUICK_REPLIES.map((item) => (
                        <button
                            key={item}
                            type="button"
                            disabled={sending}
                            onClick={() => void handleSubmit(item)}
                            className="cursor-pointer rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-stone-300 transition hover:border-sky-400/50 hover:bg-sky-500/15 hover:text-white disabled:opacity-50"
                        >
                            {item}
                        </button>
                    ))}
                </div>

                {pendingImages.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] p-2">
                        {pendingImages.map((imgUrl, idx) => (
                            <div key={idx} className="group relative size-14 overflow-hidden rounded-lg border border-white/15">
                                <img src={imgUrl} alt="" className="size-full object-cover" />
                                <button
                                    type="button"
                                    onClick={() => setPendingImages((prev) => prev.filter((_, i) => i !== idx))}
                                    className="absolute right-0.5 top-0.5 flex size-4 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white hover:bg-red-500"
                                >
                                    <X className="size-2.5" />
                                </button>
                            </div>
                        ))}
                    </div>
                ) : null}

                <div className="flex items-end gap-2">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*"
                        multiple
                        className="hidden"
                        onChange={(e) => void handleFileChange(e)}
                    />
                    <Tooltip title="上传参考图片发给 Muse（也支持在输入框直接 Ctrl+V 粘贴截图）">
                        <Button
                            type="default"
                            disabled={sending}
                            icon={<ImagePlus className="size-4 text-stone-300" />}
                            onClick={() => fileInputRef.current?.click()}
                            className="!h-10 !w-10 shrink-0 !rounded-xl !border-white/15 !bg-white/5 hover:!border-sky-400/50"
                        />
                    </Tooltip>
                    <Input.TextArea
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onPaste={(e) => void handlePaste(e)}
                        disabled={sending}
                        autoSize={{ minRows: 2, maxRows: 5 }}
                        placeholder="直接和 Muse 自由聊天、讨论分镜、让它出图或出视频（支持 Ctrl+V 粘贴图片，Enter 发送，Shift+Enter 换行）"
                        onPressEnter={(e) => {
                            if (!e.shiftKey) {
                                e.preventDefault();
                                void handleSubmit();
                            }
                        }}
                    />
                    <Button
                        type="primary"
                        icon={sending ? <LoaderCircle className="size-4 animate-spin" /> : <Send className="size-4" />}
                        disabled={sending || (!input.trim() && pendingImages.length === 0)}
                        onClick={() => void handleSubmit()}
                        className="!h-10 shrink-0 !rounded-xl !px-4"
                    >
                        发送
                    </Button>
                </div>
            </div>
        </div>
    );

    return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
