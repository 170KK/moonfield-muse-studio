import { useEffect, useState } from "react";
import { ArrowUp, LoaderCircle, Maximize2, MessageSquare, RefreshCw, ShoppingBag, Square } from "lucide-react";
import { Button, Input, Modal, Select, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { defaultConfig, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { CanvasNodeType, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import type { InsertAssetPayload } from "./asset-picker-modal";
import { CanvasNodeReferenceBar } from "./canvas-node-reference-bar";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    node: CanvasNodeData;
    isRunning: boolean;
    onPromptChange: (nodeId: string, prompt: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => void;
    onGenerate: (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => void;
    onRegenerateInPlace?: (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => void;
    onOpenMuseChat?: (nodeId: string) => void;
    onEditEcommerceVideo?: (nodeId: string) => void;
    onStop: (nodeId: string) => void;
    mentionReferences?: CanvasResourceReference[];
    nodes: CanvasNodeData[];
    connectedNodes?: CanvasNodeData[];
    onDisconnectReference?: (fromNodeId: string, toNodeId: string) => void;
    onStartReferenceSelection?: (nodeId: string) => void;
    onPickReferenceFromAssets?: (nodeId: string) => void;
    onAttachAsset?: (payload: InsertAssetPayload) => void;
    onImageSettingsOpenChange?: (open: boolean) => void;
    modeOverride?: CanvasNodeGenerationMode; // Plugin nodes set their generation type through useBuiltinPanel.mode.
};

export function CanvasNodePromptPanel({ node, nodes, isRunning, onPromptChange, onConfigChange, onGenerate, onRegenerateInPlace, onOpenMuseChat, onEditEcommerceVideo, onStop, mentionReferences = [], connectedNodes = [], onDisconnectReference, onStartReferenceSelection, onPickReferenceFromAssets, onAttachAsset, onImageSettingsOpenChange, modeOverride }: CanvasNodePromptPanelProps) {
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const mode = modeOverride ?? defaultMode(node.type);
    const config = buildNodeConfig(globalConfig, node, mode);
    const hasTextContent = node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim());
    const hasImageContent = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content);
    const hasVideoContent = node.type === CanvasNodeType.Video && Boolean(node.metadata?.content);
    const isEditingExistingContent = hasTextContent || hasImageContent;
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
    const [expanded, setExpanded] = useState(false);

    // Restore prompts only when switching nodes; preserve the current input after generation on the same node.
    useEffect(() => {
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id]);

    const updatePrompt = (value: string) => {
        setPrompt(value);
        if (isEditingExistingContent) onConfigChange(node.id, { composerContent: value });
        else onPromptChange(node.id, value);
    };

    const hasReferenceContext = connectedNodes.length > 0 || mentionReferences.length > 0;
    const upstreamVideoNodes = connectedNodes.filter((item) => item.type === CanvasNodeType.Video);
    const hasUpstreamVideo = upstreamVideoNodes.length > 0;
    const hasReadyUpstreamVideo = upstreamVideoNodes.some((item) => Boolean(item.metadata?.content) && item.metadata?.status !== "loading");
    const continuityMode = node.metadata?.continuityMode || "ref-only";
    const blockedByUpstreamTail = mode === "video" && hasUpstreamVideo && (continuityMode === "tail-frame" || continuityMode === "both") && !hasReadyUpstreamVideo;
    const canSubmit = (Boolean(prompt.trim()) || hasReferenceContext) && !blockedByUpstreamTail;

    const submit = () => {
        const text = prompt.trim();
        if (!canSubmit || isRunning) return;
        onGenerate(node.id, mode, text);
    };

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    return (
        <div
            data-canvas-no-zoom
            className="rounded-2xl border p-3 shadow-2xl backdrop-blur"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    <CanvasNodeReferenceBar nodeId={node.id} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={onStartReferenceSelection} onPickFromAssets={onPickReferenceFromAssets} />
                </div>
                {((mode === "video" && (hasVideoContent || Boolean(node.metadata?.museThreadUrl))) || (mode === "image" && (hasImageContent || Boolean(node.metadata?.museThreadUrl)))) ? (
                    <div className="mt-5 flex shrink-0 items-center gap-1.5">
                        {mode === "video" && node.metadata?.ecommerceProject && onEditEcommerceVideo ? (
                            <Tooltip title="打开带货分镜工作台，可单独改镜并重新合成成片">
                                <Button
                                    size="small"
                                    type="default"
                                    onClick={() => onEditEcommerceVideo(node.id)}
                                    icon={<ShoppingBag className="size-3.5 text-amber-400" />}
                                    className="!rounded-full !px-3 !text-xs font-medium"
                                >
                                    续改带货分镜
                                </Button>
                            </Tooltip>
                        ) : null}
                        {(mode === "video" || mode === "image") && onOpenMuseChat ? (
                            <Tooltip title={node.metadata?.museThreadUrl ? "在当前 Muse 原线程里继续对话/选择选项，新成果自动回填到画布" : "打开 Muse 对话改稿面板"}>
                                <Button
                                    size="small"
                                    type="default"
                                    onClick={() => onOpenMuseChat(node.id)}
                                    icon={<MessageSquare className="size-3.5 text-sky-400" />}
                                    className="!rounded-full !px-3 !text-xs font-medium"
                                >
                                    和 Muse 对话
                                </Button>
                            </Tooltip>
                        ) : null}
                        {((mode === "video" && hasVideoContent) || (mode === "image" && hasImageContent)) && onRegenerateInPlace ? (
                            <Tooltip title={mode === "video" ? "在当前视频卡上重新生成一版并叠加保留原视频（可设为主视频或创建副本）" : "不带原图参考，仅按当前提示词与上游参考图重新生成一版并叠加保留原图"}>
                                <Button
                                    size="small"
                                    type="default"
                                    disabled={isRunning || !canSubmit}
                                    onClick={() => {
                                        const text = prompt.trim();
                                        if (canSubmit && !isRunning) onRegenerateInPlace(node.id, mode, text);
                                    }}
                                    icon={<RefreshCw className={`size-3.5 ${isRunning ? "animate-spin" : ""}`} />}
                                    className="!rounded-full !px-3 !text-xs font-medium"
                                >
                                    {isRunning ? "生成中..." : "重新生成"}
                                </Button>
                            </Tooltip>
                        ) : null}
                    </div>
                ) : null}
            </div>
            <CanvasPromptChipInput
                value={prompt}
                references={mentionReferences}
                onAttachAsset={onAttachAsset}
                onChange={updatePrompt}
                onSubmit={submit}
                className="thin-scrollbar h-36 w-full cursor-text resize-none rounded-xl px-3 py-2 text-sm leading-5 outline-none"
                style={{ background: "transparent", color: theme.node.text }}
                placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
            />
            {mode === "image" || mode === "video" ? (
                <div className="mt-1.5 flex items-center gap-2 rounded-lg border px-2.5 py-1" style={{ borderColor: theme.node.stroke }}>
                    <span className="shrink-0 text-[11px] font-medium" style={{ color: theme.node.muted }}>
                        负面排除
                    </span>
                    <Input
                        size="small"
                        variant="borderless"
                        value={node.metadata?.negativePrompt || ""}
                        onChange={(e) => onConfigChange(node.id, { negativePrompt: e.target.value })}
                        placeholder="不想出现的元素（如：no people, no text, 不要水印/畸变）"
                        className="min-w-0 flex-1 !px-0 !text-xs"
                        style={{ color: theme.node.text }}
                    />
                    {mode === "video" && hasUpstreamVideo ? (
                        <>
                            <span className="h-3.5 w-px shrink-0 opacity-25" style={{ background: theme.node.text }} />
                            <Select
                                size="small"
                                value={node.metadata?.continuityMode || "ref-only"}
                                onChange={(continuityMode) => onConfigChange(node.id, { continuityMode })}
                                className="!w-[118px] shrink-0"
                                popupMatchSelectWidth={false}
                                options={[
                                    { label: "纯设定参考", value: "ref-only" },
                                    { label: "尾帧当首帧", value: "tail-frame" },
                                    { label: "尾帧+设定叠加", value: "both" },
                                ]}
                            />
                        </>
                    ) : null}
                </div>
            ) : null}

            {blockedByUpstreamTail ? (
                <div className="mt-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-300">
                    当前为尾帧续接模式，请先等上游视频节点生成完成后再生成（否则无法抽取尾帧）；或将右侧切换为「纯设定参考」。
                </div>
            ) : null}

            <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                    <Tooltip title={t("canvas.promptPanel.expandEditor")}>
                        <Button type="text" className="!h-8 !w-8 !min-w-8 shrink-0 !rounded-full !bg-transparent !p-0" style={{ color: theme.node.text }} icon={<Maximize2 className="size-3.5" />} onClick={openExpandedEditor} aria-label={t("canvas.promptPanel.expandEditor")} />
                    </Tooltip>
                    <CanvasPromptLibrary onSelect={updatePrompt} />
                    {mode === "image" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="image" onMissingConfig={() => openConfigDialog(true)} className="max-w-[160px]" />
                            <CanvasImageSettingsPopover
                                config={config}
                                placement="topLeft"
                                buttonClassName="!h-10 !max-w-[175px] !justify-start !rounded-full !px-3"
                                onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })}
                                onMissingConfig={() => openConfigDialog(true)}
                                onOpenChange={onImageSettingsOpenChange}
                            />
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="video" onMissingConfig={() => openConfigDialog(true)} className="max-w-[130px] shrink-0" />
                            <CanvasVideoSettingsPopover config={config} buttonClassName="!h-10 !max-w-[290px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="audio" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasAudioSettingsPopover config={config} buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                        </>
                    ) : (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="text" onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount || 1} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                        </>
                    )}
                </div>
                <Button
                    type="primary"
                    className="!h-10 !min-w-16 shrink-0 !rounded-full !px-3"
                    danger={isRunning}
                    disabled={!isRunning && !canSubmit}
                    onClick={() => (isRunning ? onStop(node.id) : submit())}
                    aria-label={t(isRunning ? "canvas.promptPanel.stopGeneration" : "canvas.promptPanel.generate")}
                >
                    <span className="flex items-center gap-1.5">
                        {isRunning ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                <Square className="size-3.5 fill-current" />
                                <span className="text-xs font-medium">{t("canvas.promptPanel.stop")}</span>
                            </>
                        ) : (
                            <ArrowUp className="size-4" />
                        )}
                    </span>
                </Button>
            </div>
            <Modal title={t("canvas.promptPanel.editorTitle")} open={expanded} centered width={760} footer={null} onCancel={() => setExpanded(false)} destroyOnHidden>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasNodeReferenceBar nodeId={node.id} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={(nodeId) => { setExpanded(false); onStartReferenceSelection?.(nodeId); }} onPickFromAssets={onPickReferenceFromAssets} />
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        onAttachAsset={onAttachAsset}
                        onChange={updatePrompt}
                        className="thin-scrollbar h-[52dvh] min-h-80 w-full cursor-text overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
                    />
                </div>
            </Modal>
        </div>
    );
}

function defaultMode(type: CanvasNodeData["type"]): CanvasNodeGenerationMode {
    return type === CanvasNodeType.Text ? "text" : type === CanvasNodeType.Video ? "video" : type === CanvasNodeType.Audio ? "audio" : "image";
}

function buildNodeConfig(globalConfig: AiConfig, node: CanvasNodeData, mode: CanvasNodeGenerationMode): AiConfig {
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, node.metadata?.model, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        size: node.metadata?.size || globalConfig.size || defaultConfig.size,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoFps: node.metadata?.fps || globalConfig.videoFps || defaultConfig.videoFps,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node.metadata?.videoMode || globalConfig.videoMode || defaultConfig.videoMode,
        audioVoice: node.metadata?.audioVoice || globalConfig.audioVoice || defaultConfig.audioVoice,
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        count: String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoFps") return { fps: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return { audioInstructions: value };
}
