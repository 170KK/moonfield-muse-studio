import { useEffect, useRef, useState } from "react";
import { LoaderCircle, MessageSquare, Send, Sparkles, CheckCircle2 } from "lucide-react";
import { Button, Input, Modal, Tag } from "antd";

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

export function CanvasMuseChatModal({ node, open, sending, onClose, onSend }: CanvasMuseChatModalProps) {
    const [input, setInput] = useState("");
    const [errorText, setErrorText] = useState("");
    const listRef = useRef<HTMLDivElement>(null);

    const history = node?.metadata?.museChatHistory || [];
    const threadUrl = node?.metadata?.museThreadUrl || "";
    const hasThread = Boolean(threadUrl);

    useEffect(() => {
        if (!open) return;
        setErrorText("");
        const el = listRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [open, history.length, sending]);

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

    return (
        <Modal
            open={open && Boolean(node)}
            onCancel={onClose}
            footer={null}
            width={640}
            centered
            destroyOnHidden={false}
            title={
                <div className="flex items-center gap-2">
                    <MessageSquare className="size-4 text-sky-400" />
                    <span>和 Muse 对话改稿</span>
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
            }
        >
            <div data-canvas-no-zoom className="flex flex-col gap-3 pt-1" onWheelCapture={(e) => e.stopPropagation()}>
                {!hasThread ? (
                    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-5 text-amber-200">
                        当前节点还没有关联 Muse 对话线程（可能是旧版本生成或非 Muse 号池生成）。请先用当前版本重新生成一次，生成完成后就会自动绑定 Muse 原线程，之后即可直接在这里对话改稿、自动回填画布。
                    </div>
                ) : null}

                <div ref={listRef} className="thin-scrollbar flex max-h-[380px] min-h-[220px] flex-col gap-3 overflow-y-auto rounded-xl border border-white/10 bg-black/20 p-3">
                    {history.length === 0 ? (
                        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-10 text-center text-xs text-stone-400">
                            <Sparkles className="size-5 opacity-60" />
                            <div>直接告诉 Muse 哪里不满意（例如产品变形、动作不对、人物走样）</div>
                            <div className="opacity-75">Muse 会在原对话线程里分析并重做，新视频会自动更新到当前画布卡片</div>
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
                                                    <span>已自动更新为画布最新视频版本</span>
                                                </div>
                                                <video src={msg.mediaUrl} controls muted className="max-h-44 w-full rounded-lg bg-black object-contain" />
                                            </div>
                                        ) : null}
                                        {msg.mediaUrl && msg.mediaKind === "image" ? (
                                            <div className="mt-2 space-y-1.5">
                                                <div className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                                                    <CheckCircle2 className="size-3" />
                                                    <span>已自动更新为画布最新图片</span>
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
                            <span>Muse 正在原线程思考/重做中，生成完成后会自动更新到画布（视频通常需 1~2 分钟）...</span>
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
        </Modal>
    );
}
