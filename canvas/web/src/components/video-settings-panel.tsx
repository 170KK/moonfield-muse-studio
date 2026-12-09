import { type ReactNode } from "react";
import { Slider } from "antd";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio, parseVideoResolution, readVideoDimensions, VIDEO_SECONDS_MAX, VIDEO_SECONDS_MIN, videoRatioOptions } from "@/lib/media-size";
import { type AiConfig } from "@/stores/use-config-store";

const resolutionOptions = [
    { value: "480", label: "480p" },
    { value: "720", label: "720p" },
    { value: "1080", label: "1080p" },
];
const videoModeOptions = [
    { value: "frames", labelKey: "frames" },
    { value: "reference", labelKey: "reference" },
];
const fpsOptions = ["30", "48", "60"];
const durationPresets = [5, 10, 15, 30, 45, 60] as const;

export const videoResolutionOptions = resolutionOptions.map((item) => ({ value: item.value, label: item.label }));
export const videoSizeOptions = videoRatioOptions.map((item) => ({ value: item.value, get label() { return item.value === "auto" ? i18n.t("settingsPanels.common.auto") : item.value; } }));
export const videoSecondsRange = { min: VIDEO_SECONDS_MIN, max: VIDEO_SECONDS_MAX };

type VideoSettingsPanelProps = {
    config: AiConfig;
    onConfigChange: (key: "vquality" | "size" | "videoSeconds" | "videoFps" | "videoGenerateAudio" | "videoWatermark" | "videoMode", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function VideoSettingsPanel({ config, onConfigChange, theme, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: VideoSettingsPanelProps) {
    const { i18n: i18nCtx, t } = useTranslation();
    const isEn = i18nCtx.resolvedLanguage?.startsWith("en") ?? false;
    const seconds = Number(clampVideoSeconds(config.videoSeconds || "6"));
    const fps = String(Math.max(30, Math.min(60, Math.floor(Number(config.videoFps) || 30))));
    const audioEnabled = !["false", "off", "0", "no"].includes(String(config.videoGenerateAudio ?? "true").trim().toLowerCase());
    const videoMode = normalizeVideoModeValue(config.videoMode);
    const resolution = parseVideoResolution(config.vquality);
    const selectedRatio = inferVideoRatio(config.size || "auto");
    const dimensions = readVideoDimensions(config.size || "auto", resolution, selectedRatio);
    const applySize = (nextResolution: string, ratio: string) => {
        onConfigChange("vquality", nextResolution);
        onConfigChange("size", computeVideoSize(nextResolution, ratio));
    };
    const selectResolution = (nextResolution: string) => {
        if (selectedRatio === "auto") onConfigChange("vquality", nextResolution);
        else applySize(nextResolution, selectedRatio);
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.video.title")}</div> : null}
                <SettingGroup title={t("settingsPanels.video.quality")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {resolutionOptions.map((item) => (
                            <OptionPill key={item.value} selected={resolution === item.value} theme={theme} onClick={() => selectResolution(item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                        <ResolutionInput value={resolution} theme={theme} onChange={selectResolution} />
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.size")} color={theme.node.muted}>
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                        <DimensionInput prefix="W" value={dimensions.width} disabled={selectedRatio === "auto"} theme={theme} onChange={(value) => updateDimension("width", value, dimensions, onConfigChange)} />
                        <span className="text-lg opacity-45">↔</span>
                        <DimensionInput prefix="H" value={dimensions.height} disabled={selectedRatio === "auto"} theme={theme} onChange={(value) => updateDimension("height", value, dimensions, onConfigChange)} />
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.ratio")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {videoRatioOptions.map((item) => {
                            const active = selectedRatio === item.value;
                            return (
                                <button
                                    key={item.value}
                                    type="button"
                                    className="flex h-[72px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border text-sm transition hover:opacity-85"
                                    style={{
                                        borderColor: active ? theme.node.text : theme.node.stroke,
                                        background: active ? theme.node.text : "transparent",
                                        color: active ? theme.node.panel : theme.node.text,
                                        fontWeight: active ? 600 : 400,
                                    }}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={() => applySize(resolution, item.value)}
                                >
                                    <SizePreview width={item.width} height={item.height} color={active ? theme.node.panel : theme.node.text} />
                                    <span>{item.value === "auto" ? t("settingsPanels.common.auto") : item.value}</span>
                                </button>
                            );
                        })}
                    </div>
                </SettingGroup>
                <SettingGroup title={isEn ? `${t("settingsPanels.video.seconds")} (1–60s)` : `${t("settingsPanels.video.seconds")}（最长支持 60s / 1分钟）`} color={theme.node.muted}>
                    <div className="flex items-center gap-3" onMouseDown={(event) => event.stopPropagation()}>
                        <Slider className="min-w-0 flex-1" min={VIDEO_SECONDS_MIN} max={VIDEO_SECONDS_MAX} step={1} value={seconds} onChange={(value) => onConfigChange("videoSeconds", String(Array.isArray(value) ? value[0] : value))} />
                        <SecondsInput value={seconds} theme={theme} onCommit={(value) => onConfigChange("videoSeconds", String(value))} />
                        <span className="shrink-0 text-sm" style={{ color: theme.node.muted }}>s</span>
                    </div>
                    <div className="grid grid-cols-6 gap-1.5 pt-0.5" onMouseDown={(event) => event.stopPropagation()}>
                        {durationPresets.map((preset) => {
                            const active = seconds === preset;
                            return (
                                <button
                                    key={preset}
                                    type="button"
                                    className="h-7 cursor-pointer rounded-lg border text-xs transition hover:opacity-85"
                                    style={{
                                        background: active ? theme.node.text : "transparent",
                                        borderColor: active ? theme.node.text : theme.node.stroke,
                                        color: active ? theme.node.panel : theme.node.text,
                                        fontWeight: active ? 600 : 400,
                                    }}
                                    onMouseDown={(event) => event.stopPropagation()}
                                    onClick={() => onConfigChange("videoSeconds", String(preset))}
                                >
                                    {preset === 60 ? (isEn ? "1m" : "1分钟") : `${preset}s`}
                                </button>
                            );
                        })}
                    </div>
                    {seconds > 10 ? (
                        <div
                            className="rounded-xl border px-2.5 py-2 text-[11px] leading-relaxed"
                            style={{
                                borderColor: "rgba(245, 158, 11, 0.38)",
                                background: "rgba(245, 158, 11, 0.10)",
                                color: "#fbbf24",
                            }}
                        >
                            {isEn
                                ? `⏳ Long video (${seconds}s): cloud multi-segment rendering and large-file return transfer are slower. Live stage progress will be shown on the node — it is actively working.`
                                : `⏳ 已选 ${seconds}s 长视频：Muse 云端分段合成及大体积成片回传速度较慢，生成时节点会实时展示阶段进度，后台正在持续干活，请耐心等待。`}
                        </div>
                    ) : null}
                </SettingGroup>
                <SettingGroup title={isEn ? "Frame Rate (30–60 fps)" : "帧率（最低 30fps · 最高 60fps）"} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {fpsOptions.map((item) => (
                            <OptionPill key={item} selected={fps === item} theme={theme} onClick={() => onConfigChange("videoFps", item)}>
                                {item}fps
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.mode")} color={theme.node.muted}>
                    <div className="grid grid-cols-2 gap-2.5">
                        {videoModeOptions.map((item) => {
                            const baseMode = videoMode === "reference" || videoMode === "reference_strict" || videoMode === "strict" ? "reference" : "frames";
                            const strictOn = videoMode === "strict" || videoMode === "frames_strict" || videoMode === "reference_strict";
                            return (
                                <OptionPill
                                    key={item.value}
                                    selected={baseMode === item.value}
                                    theme={theme}
                                    onClick={() => onConfigChange("videoMode", strictOn ? `${item.value}_strict` : item.value)}
                                >
                                    {t(`settingsPanels.video.modes.${item.labelKey}`)}
                                </OptionPill>
                            );
                        })}
                    </div>
                    <div className="mt-2">
                        {(() => {
                            const baseMode = videoMode === "reference" || videoMode === "reference_strict" || videoMode === "strict" ? "reference" : "frames";
                            const strictOn = videoMode === "strict" || videoMode === "frames_strict" || videoMode === "reference_strict";
                            return (
                                <OptionPill
                                    selected={strictOn}
                                    theme={theme}
                                    onClick={() => onConfigChange("videoMode", strictOn ? baseMode : `${baseMode}_strict`)}
                                >
                                    {isEn ? "🔒 Strict consistency lock (character/product/scene)" : "🔒 严格一致锁（可与首尾帧叠加，锁人物/产品/色温）"}
                                </OptionPill>
                            );
                        })()}
                    </div>
                </SettingGroup>
                <SettingGroup title={isEn ? "Audio Output" : "原生声音（环境音 / 动作音效 / 人声）"} color={theme.node.muted}>
                    <div className="grid grid-cols-1">
                        <OptionPill
                            selected={audioEnabled}
                            theme={theme}
                            onClick={() => onConfigChange("videoGenerateAudio", audioEnabled ? "false" : "true")}
                        >
                            {audioEnabled
                                ? isEn
                                    ? "🔊 Generate synchronized audio (ON)"
                                    : "🔊 同步生成原生声音（已开启）"
                                : isEn
                                  ? "🔇 Silent video (Audio OFF)"
                                  : "🔇 静音无声视频（已关闭，点击开启声音）"}
                        </OptionPill>
                    </div>
                </SettingGroup>
            </div>
        </ImageSettingsTheme>
    );
}

export function videoResolutionLabel(value: string) {
    return `${parseVideoResolution(value)}p`;
}

export function videoSizeLabel(value: string) {
    const ratio = inferVideoRatio(value);
    return ratio === "auto" ? i18n.t("settingsPanels.video.adaptive") : ratio;
}

export function videoSecondsLabel(value: string) {
    if (String(value).trim() === "-1") return i18n.t("settingsPanels.video.smart");
    return `${value || "6"}s`;
}

export function videoModeLabel(value: string) {
    return i18n.t(`settingsPanels.video.modes.${normalizeVideoModeValue(value)}`);
}

export function normalizeVideoModeValue(value: string | undefined) {
    if (value === "frames_strict" || value === "reference_strict" || value === "strict" || value === "reference") return value;
    return "frames";
}

export function normalizeVideoSizeValue(value: string, resolution = "720") {
    if (value === "auto") return "auto";
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value);
    return ratio === "auto" ? "auto" : computeVideoSize(resolution, ratio);
}

export function normalizeVideoResolutionValue(value: string) {
    return parseVideoResolution(value);
}

function updateDimension(key: "width" | "height", value: number | null, dimensions: { width: number; height: number }, onConfigChange: VideoSettingsPanelProps["onConfigChange"]) {
    const next = Math.max(1, Math.floor(value || dimensions[key] || 720));
    onConfigChange("size", `${key === "width" ? next : dimensions.width}x${key === "height" ? next : dimensions.height}`);
}

function OptionPill({ selected, disabled = false, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" disabled={disabled} className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: selected ? theme.node.text : "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: selected ? theme.node.panel : theme.node.text, fontWeight: selected ? 600 : 400 }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}

function ResolutionInput({ value, theme, onChange }: { value: string; theme: CanvasTheme; onChange: (value: string) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-full border text-sm" style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
            <input type="number" min={1} className="min-w-0 flex-1 bg-transparent px-3 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value} onChange={(event) => onChange(event.target.value)} onMouseDown={(event) => event.stopPropagation()} />
            <span className="grid w-7 place-items-center pr-1" style={{ color: theme.node.muted }}>
                p
            </span>
        </label>
    );
}

function SecondsInput({ value, theme, onCommit }: { value: number; theme: CanvasTheme; onCommit: (value: number) => void }) {
    const commit = (input: HTMLInputElement) => {
        const next = Number(clampVideoSeconds(input.value));
        input.value = String(next);
        onCommit(next);
    };

    return (
        <label className="flex h-9 w-[68px] shrink-0 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text }}>
            <input
                type="number"
                min={VIDEO_SECONDS_MIN}
                max={VIDEO_SECONDS_MAX}
                className="min-w-0 flex-1 bg-transparent px-2 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                defaultValue={value}
                key={value}
                onBlur={(event) => commit(event.currentTarget)}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                onMouseDown={(event) => event.stopPropagation()}
            />
        </label>
    );
}

function DimensionInput({ prefix, value, disabled, theme, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; onChange: (value: number | null) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input type="number" min={1} disabled={disabled} className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value || ""} onChange={(event) => onChange(Number(event.target.value) || null)} onMouseDown={(event) => event.stopPropagation()} />
        </label>
    );
}

function SizePreview({ width, height, color }: { width: number; height: number; color: string }) {
    if (!width || !height) return null;
    const longSide = Math.max(width, height);
    const previewWidth = Math.max(10, Math.round((width / longSide) * 26));
    const previewHeight = Math.max(10, Math.round((height / longSide) * 26));
    return <span className="rounded-[3px] border-2" style={{ width: previewWidth, height: previewHeight, borderColor: color }} />;
}
