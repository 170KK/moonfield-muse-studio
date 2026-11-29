import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, GripHorizontal, LoaderCircle, MessageSquare, Send, Sparkles, X } from "lucide-react";
import { Button, Input, Tag } from "antd";

import type { CanvasNodeData } from "@/types/canvas";

type CanvasMuseChatModalProps = {
    node: CanvasNodeData | null;
    open: boolean;
    sending: boolean;
    onClose: () => void;
    onSend: (nodeId: string, text: string) => Promise<void>;
};

const QUICK_REPLIES = [
    "产品变形了，请先分析产品造型，再重新生成一版",
    "按你刚才指出的偏差，直接重做一版",
    "人物五官、穿搭和物品道具请严格与参考图保持一致，重新生成",
];

const PANEL_WIDTH = 560;

export function CanvasMuseChatModal({ node, open, sending, onClose, onSend }: CanvasMuseChatModalProps) {
    const [input, setInput] = useState("");
    const [errorText, setErrorText] = useState("");
    const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

    const history = node?.metadata?.museChatHistory || [];
    const threadUrl = node?.metadata?.museThreadUrl || "";
    const hasThread = Boolean(threadUrl);

    // 首次打开定位到右侧舒适位置，之后保留用户拖拽过的位置
    useEffect(() => {
        if (!open) return;
        setPos((prev) => {
            if (prev) return prev;
            const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
            const vh = typeof window !== "undefined" ? window.innerHeight : 800;
            return {
                x: Math.max(24, vw - PANEL_WIDTH - 48),
                y: Math.max(48, Math.round((vh - 580) / 2)),
            };
        });
    }, [open]);

    // 每次打开、切换节点或有新消息时，强制滚动到最新消息（底部）
    useEffect(() => {
        if (!open) return;
        setErrorText("");
        const scrollToBottom = () => {
            const el = listRef.current;
            if (el) el.scrollTop = el.scrollHeight;
        };
        scrollToBottom();
        const raf = requestAnimationFrame(scrollToBottom);
        const timer = setTimeout(scrollToBottom, 80);
        return () => {
            cancelAnimationFrame(raf);
            clearTimeout(timer);
        };
    }, [open, node?.id, history.length, sending]);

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

    const handleSubmit = async (textOverride?: string) => {
        if (!node || sending) return;
        const text = (textOverride ?? input).trim();
        if (!text) return;
        setErrorText("");
        if (!textOverride) setInput("");
        try {
            await onSend(node.id, text);
        } catch (err) {
            setErrorText(err instanceof Error ? err.message : "发送失败，请稍后重试");
        }
    };

    if (!open || !node) return null;

    const content = (
        <div
            data-canvas-no-zoom
            data-muse-chat-window="true"
            style={{
                position: "fixed",
                left: pos?.x ?? 100,
                top: pos?.y ?? 80,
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
                className="flex cursor-grab select-none items-center justify-between gap-2 border-b border-white/10 bg-white/[0.03] px-4 py-3 active:cursor-grabbing"
                title="按住拖动窗口位置"
            >
                <div className="flex items-center gap-2">
                    <GripHorizontal className="size-4 text-stone-500" />
                    <MessageSquare className="size-4 text-sky-400" />
                    <span className="text-sm font-semibold">和 Muse 对话改稿</span>
                    {hasThread ? (
                        <Tag color="success" className="!m-0 !rounded-full !text-[11px]">
                            已连接原 Muse 线程
                        </Tag>
                    ) : (
                        <Tag color="warning" className="!m-0 !rounded-full !text-[11px]">
                            未绑定线程
                        </Tag>
                    )}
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

            <div className="flex flex-col gap-3 p-4">
                {!hasThread ? (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-5 text-amber-200">
                        当前节点还没有关联 Muse 对话线程（可能是旧版本生成或非 Muse 号池生成）。请先用当前版本重新生成一次，生成完成后就会自动绑定 Muse 原线程，之后即可直接在这里对话改稿、自动回填画布。
                    </div>
                ) : null}

                <div ref={listRef} className="thin-scrollbar flex max-h-[380px] min-h-[220px] flex-col gap-3 overflow-y-auto rounded-xl border border-white/10 bg-black/25 p-3">
                    {history.length === 0 ? (
                        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-10 text-center text-xs text-stone-400">
                            <Sparkles className="size-5 opacity-60" />
                            <div>直接告诉 Muse 哪里不满意（例如产品变形、动作不对、人物走样）</div>
                            <div className="opacity-75">Muse 会在原对话线程里分析并重做，新视频会自动叠加到当前画布卡片</div>
                        </div>
                    ) : (
                        history.map((msg) => {
                            const isUser = msg.role === "user";
                            return (
                                <div key={msg.id} className={`flex flex-col ${isUser ? "items-end" : "items-start"}`}>
                                    <div
                                        className={`max-w-[88%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-xs leading-5 ${
                                            isUser ? "bg-sky-600/85 text-white" : "border border-white/10 bg-white/5 text-stone-200"
                                        }`}
                                    >
                                        {msg.text}
                                        {!isUser && msg.options && msg.options.length > 0 ? (
                                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                                                {msg.options.map((opt) => (
                                                    <Button
                                                        key={opt}
                                                        size="small"
                                                        type="primary"
                                                        ghost
                                                        disabled={!hasThread || sending}
                                                        onClick={() => void handleSubmit(opt)}
                                                        className="!h-auto !whitespace-normal !rounded-xl !px-2.5 !py-1 !text-left !text-[11px]"
                                                    >
                                                        {opt}
                                                    </Button>
                                                ))}
                                            </div>
                                        ) : null}
                                        {msg.mediaUrl && msg.mediaKind === "video" ? (
                                            <div className="mt-2 space-y-1.5">
                                                <div className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                                                    <CheckCircle2 className="size-3" />
                                                    <span>已自动叠加为画布新视频版本</span>
                                                </div>
                                                <video src={msg.mediaUrl} controls muted className="max-h-44 w-full rounded-lg bg-black object-contain" />
                                            </div>
                                        ) : null}
                                        {msg.mediaUrl && msg.mediaKind === "image" ? (
                                            <div className="mt-2 space-y-1.5">
                                                <div className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                                                    <CheckCircle2 className="size-3" />
                                                    <span>已自动叠加为画布新图片</span>
                                                </div>
                                                <img src={msg.mediaUrl} alt="" className="max-h-44 w-full rounded-lg bg-black/40 object-contain" />
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            );
                        })
                    )}
                    {sending ? (
                        <div className="flex items-center gap-2 self-start rounded-2xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs text-stone-300">
                            <LoaderCircle className="size-3.5 animate-spin text-sky-400" />
                            <span>Muse 正在原线程思考/重做中，生成完成后会自动叠加到画布（视频通常需 1~2 分钟）...</span>
                        </div>
                    ) : null}
                </div>

                {errorText ? (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{errorText}</div>
                ) : null}

                {hasThread ? (
                    <div className="flex flex-wrap gap-1.5">
                        {QUICK_REPLIES.map((item) => (
                            <button
                                key={item}
                                type="button"
                                disabled={sending}
                                onClick={() => void handleSubmit(item)}
                                className="rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-stone-300 transition hover:border-sky-400/50 hover:bg-sky-500/15 hover:text-white disabled:opacity-50"
                            >
                                {item}
                            </button>
                        ))}
                    </div>
                ) : null}

                <div className="flex items-end gap-2">
                    <Input.TextArea
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        disabled={!hasThread || sending}
                        autoSize={{ minRows: 2, maxRows: 4 }}
                        placeholder={hasThread ? "告诉 Muse 哪里不满意，比如：这个产品完全变了，你先分析产品再重新生成（Enter 发送，Shift+Enter 换行）" : "需先生成一次以绑定 Muse 线程"}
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
                        disabled={!hasThread || sending || !input.trim()}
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
