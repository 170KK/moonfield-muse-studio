import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, Group, Video } from "lucide-react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { requestEdit, requestGeneration, requestImageQuestion } from "@/services/api/image";
import { requestAudioGeneration, storeGeneratedAudio } from "@/services/api/audio";
import { createVideoGenerationTask, isMuseNeedInputError, isVideoTaskFailed, openMuseInspectWindow, sendMuseFollowup, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { defaultConfig, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { ensureImagePreview, imageToDataUrl, uploadImage } from "@/services/image-storage";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { computeMediaSize } from "@/lib/media-size";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { cropDataUrl, splitDataUrl, upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { captureVideoFrame, type VideoFramePosition } from "@/lib/canvas/canvas-video-frame";
import { App, Button, Input, Modal } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath, ConnectionPath } from "@/components/canvas/canvas-connections";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import { CanvasNodeAngleDialog, type CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasNodeCropDialog, type CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import { CanvasNodeSplitDialog, type CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import { CanvasNodeUpscaleDialog, type CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { buildNodeGenerationContext, buildNodeGenerationInputs, buildNodeResponseMessages, hydrateNodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import { CanvasSelectionToolbar } from "@/components/canvas/canvas-selection-toolbar";
import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { CanvasNodePromptPanel, type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { VideoBatchDownloadModal } from "@/components/canvas/video-batch-download-modal";
import { MuseVideoPromptModal } from "@/components/canvas/muse-video-prompt-modal";
import { CanvasMuseChatModal } from "@/components/canvas/canvas-muse-chat-modal";
import { CanvasEcommerceVideoModal } from "@/components/canvas/canvas-ecommerce-video-modal";
import { SHOT_ROLE_META, type EcommerceProjectState } from "@/lib/ecommerce-guardrails";
import { VideoDirectorDrawer } from "@/components/canvas/video-director-drawer";
import { extractAiPromptForGeneration, type DirectorStructuredWorkflow } from "@/lib/video-director-prompt";
import { CanvasSidePanel } from "@/components/canvas/canvas-side-panel";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useAgentStore } from "@/stores/use-agent-store";
import { agentReferenceMarker } from "@/components/agent/agent-chat-inline-tokens";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAgentBridge } from "@/pages/canvas/hooks/use-agent-bridge";
import { usePluginHost } from "@/pages/canvas/hooks/use-plugin-host";
import { buildCanvasResourceReferences, buildNodeMentionReferences, getGroupResourceNodes, isCanvasReferenceNode, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { autoArrangeCanvasNodes } from "@/lib/canvas/canvas-auto-layout";
import { applyGroupSelection, applyUngroupSelection, canGroupSelectedNodes, canUngroupSelectedNodes, collectGroupMemberNodes, expandedVideoOffset, findBlankCanvasRect, findContainingGroupId, findGroupDropTarget, focusViewportForNode, getConnectionTargetAnchor, getGroupWrapRect, nodeBounds, normalizeConnection, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";
import {
    applyPromptParameters,
    audioExtension,
    buildAngleLabel,
    buildAnglePrompt,
    buildGenerationConfig,
    findRetrySourceNode,
    generationReferenceUrls,
    getGenerationCount,
    getInputSummary,
    hasResumableVideoTask,
    hydrateAssistantImages,
    hydrateCanvasImages,
    imageExtension,
    isAudioFile,
    isGenerationCanceled,
    resetInterruptedGeneration,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasPluginManagerModal } from "@/components/canvas/canvas-plugin-manager-modal";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { ConnectionCreateMenu, NodeCreateMenu, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasAssistantSession,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeImage,
    type CanvasNodeText,
    type CanvasNodeVideo,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

// Register built-in nodes in the shared registry once when the module loads.
registerBuiltinNodes();

type CanvasClipboard = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

type CanvasHistoryEntry = Pick<CanvasClipboard, "nodes" | "connections"> & {
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
// Stable empty reference array prevents `... || []` from invalidating CanvasNode's React.memo on every render.
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;

function fillVideoSlot(videos: CanvasNodeVideo[], slotId: string, video: UploadedFile, source?: Pick<CanvasNodeVideo, "museAccountId" | "museThreadUrl">): CanvasNodeVideo[] {
    return videos.map((v) => v.id !== slotId ? v : {
        ...v,
        ...source,
        status: NODE_STATUS_SUCCESS,
        waitingThreadUrl: undefined,
        content: video.url,
        storageKey: video.storageKey,
        naturalWidth: video.width || v.naturalWidth,
        naturalHeight: video.height || v.naturalHeight,
        bytes: video.bytes,
        mimeType: video.mimeType || "video/mp4",
    });
}

function applyGeneratedVideo(item: CanvasNodeData, video: UploadedFile, extra: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    const videoSize = fitNodeSize(video.width || item.width, video.height || item.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
    return {
        ...item,
        width: videoSize.width,
        height: videoSize.height,
        position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
        metadata: { ...item.metadata, ...videoMetadata(video), progress: undefined, stageText: undefined, ...extra },
    };
}

export default function CanvasPage() {
    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    if (!mounted) return <CanvasRefreshShell />;

    return <InfiniteCanvasPage />;
}

function measureFocusFrame(container: HTMLDivElement | null, nodeId: string) {
    if (!container) return {};
    const nodeRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"]`)?.getBoundingClientRect();
    const panelRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"] [data-node-panel]`)?.getBoundingClientRect();
    const toolbarRect = document.querySelector<HTMLElement>(`[data-node-toolbar="${nodeId}"]`)?.getBoundingClientRect();
    const dockRect = document.querySelector<HTMLElement>("[data-canvas-bottom-toolbar]")?.getBoundingClientRect();
    const below = nodeRect && panelRect ? panelRect.bottom - nodeRect.bottom : 0;
    const above = nodeRect && toolbarRect ? nodeRect.top - toolbarRect.top : 0;
    return { above, below, bottomInset: dockRect && below > 0 ? Math.max(0, container.getBoundingClientRect().bottom - dockRect.top) : 0 };
}

function InfiniteCanvasPage() {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    // Subscribe to the registry version so plugin registration changes rerender the canvas.
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const params = useParams<{ id: string }>();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const projectId = params.id || "";
    const localAgentConnected = useAgentStore((state) => state.connected);
    const localAgentActivity = useAgentStore((state) => state.activity);
    const localAgentEnabled = useAgentStore((state) => state.enabled);
    const fragmentBootstrap = useAgentStore((state) => state.fragmentBootstrap);
    const agentPanelOpen = useAgentStore((state) => state.panelOpen);
    const toggleAgentPanel = useAgentStore((state) => state.togglePanel);
    const openAgentPanel = useAgentStore((state) => state.openPanel);
    const containerRef = useRef<HTMLDivElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const historyRef = useRef<{ past: CanvasHistoryEntry[]; future: CanvasHistoryEntry[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistoryEntry | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const rafRef = useRef<number | null>(null);
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        startX: number;
        startY: number;
        // Keyed by node id so drag frames look positions up in O(1) instead of scanning the array per node.
        initialSelectedNodes: Map<string, { x: number; y: number }>;
        movedIds: Set<string>;
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        initialSelectedNodes: new Map(),
        movedIds: new Set(),
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const cleanupAssetImages = useAssetStore((state) => state.cleanupImages);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const openProject = useCanvasStore((state) => state.openProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const currentProject = useCanvasStore((state) => state.projects.find((project) => project.id === projectId));
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">("pan");
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [museChatNodeId, setMuseChatNodeId] = useState<string | null>(null);
    const [museChatSending, setMuseChatSending] = useState(false);
    const [museChatSyncing, setMuseChatSyncing] = useState(false);
    const [museChatStage, setMuseChatStage] = useState<{ progress?: number; stageText?: string }>({});
    const [ecommerceModalOpen, setEcommerceModalOpen] = useState(false);
    const [ecommerceEditingNodeId, setEcommerceEditingNodeId] = useState<string | null>(null);
    const [ecommerceDraftProject, setEcommerceDraftProject] = useState<EcommerceProjectState | null>(null);
    const [assetPickerTargetNodeId, setAssetPickerTargetNodeId] = useState<string | null>(null);
    const [directorOpen, setDirectorOpen] = useState(false);
    const [promptLibraryOpen, setPromptLibraryOpen] = useState(false);
    const [directorSourceNodeId, setDirectorSourceNodeId] = useState<string | undefined>(undefined);
    const [directorInitialText, setDirectorInitialText] = useState<string | undefined>(undefined);
    const [batchDownloadOpen, setBatchDownloadOpen] = useState(false);
    const [projectLoaded, setProjectLoaded] = useState(false);
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [toolbarVideoId, setToolbarVideoId] = useState<string | null>(null);
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const [remarkNodeId, setRemarkNodeId] = useState<string | null>(null);
    const [remarkDraft, setRemarkDraft] = useState("");
    const [pluginManagerOpen, setPluginManagerOpen] = useState(false);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [superResolveNodeId, setSuperResolveNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [hoverPreviewNodeId, setHoverPreviewNodeId] = useState<string | null>(null);
    const [previewImageId, setPreviewImageId] = useState<string | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const [expandedBatchNodeIds, setExpandedBatchNodeIds] = useState<Set<string>>(new Set());
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
    const [referencePickerNodeId, setReferencePickerNodeId] = useState<string | null>(null);

    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const viewportRef = useRef(viewport);
    const focusAnimRef = useRef<number | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const selectionBoxRef = useRef(selectionBox);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const videoPollIdsRef = useRef(new Set<string>());

    const createHistoryEntry = useCallback(
        (): CanvasHistoryEntry => ({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            chatSessions,
            activeChatId,
            backgroundMode,
            showImageInfo,
        }),
        [activeChatId, backgroundMode, chatSessions, showImageInfo],
    );

    const cleanupCanvasFiles = useCallback(
        (extra?: unknown) => {
            cleanupAssetImages({ extra, history: historyRef.current, lastHistory: lastHistoryRef.current });
        },
        [cleanupAssetImages],
    );

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) previous?.controller.abort();
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        return controller;
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
    }, []);

    // Only attach the background cache to the exact task still displayed.
    const cacheVideo = useCallback((nodeId: string, taskId: string, url?: string) => (file: UploadedFile) => {
        setNodes((prev) => prev.map((item) => {
            const m = item.metadata;
            if (item.id !== nodeId || !m || !url) return item;
            const cached = { storageKey: file.storageKey, bytes: file.bytes, ...(file.width && file.height ? { naturalWidth: file.width, naturalHeight: file.height } : {}), durationMs: file.durationMs };
            const main = m.videoTaskId === taskId && m.content === url;
            if (!main && !m.videos?.some((v) => v.videoTaskId === taskId && v.content === url)) return item;
            const videos = m.videos?.map((v) => v.videoTaskId === taskId && v.content === url ? { ...v, ...cached } : v);
            return { ...item, metadata: { ...m, ...(main ? cached : {}), videos } };
        }));
    }, []);

    const completeVideoNodeTask = useCallback(
        async (nodeId: string, config: Parameters<typeof buildGenerationConfig>[0], prompt: string, images: Parameters<typeof createVideoGenerationTask>[2], signal: AbortSignal, extra: CanvasNodeData["metadata"] = {}, videos: ReferenceVideo[] = [], audios: ReferenceAudio[] = []) => {
            // 同链节点自动继承共享 Muse 线程（优先同 workflowGroupId 兄弟节点，其次上游视频节点）
            const curNode = nodesRef.current.find((n) => n.id === nodeId);
            const wfGroupId = curNode?.metadata?.workflowGroupId || extra.workflowGroupId;
            let inheritedThreadUrl = extra.museThreadUrl || curNode?.metadata?.museThreadUrl;
            let inheritedAccountId = extra.museAccountId || curNode?.metadata?.museAccountId;
            if (!inheritedThreadUrl && wfGroupId) {
                const siblingWithThread = nodesRef.current.find(
                    (n) => n.id !== nodeId && n.metadata?.workflowGroupId === wfGroupId && Boolean(n.metadata?.museThreadUrl),
                );
                if (siblingWithThread?.metadata?.museThreadUrl) {
                    inheritedThreadUrl = siblingWithThread.metadata.museThreadUrl;
                    inheritedAccountId = siblingWithThread.metadata.museAccountId || inheritedAccountId;
                }
            }
            if (!inheritedThreadUrl) {
                const upWithThread = connectionsRef.current
                    .filter((c) => c.toNodeId === nodeId)
                    .map((c) => nodesRef.current.find((n) => n.id === c.fromNodeId))
                    .find((n) => Boolean(n?.metadata?.museThreadUrl));
                if (upWithThread?.metadata?.museThreadUrl) {
                    inheritedThreadUrl = upWithThread.metadata.museThreadUrl;
                    inheritedAccountId = upWithThread.metadata.museAccountId || inheritedAccountId;
                }
            }

            setNodes((prev) =>
                prev.map((item) =>
                    item.id === nodeId
                        ? { ...item, metadata: { ...item.metadata, progress: 8, stageText: "正在打包参考素材并提交至号池..." } }
                        : item,
                ),
            );
            const task = await createVideoGenerationTask(config, prompt, images, {
                signal,
                videos,
                audios,
                threadUrl: inheritedThreadUrl,
                accountId: inheritedAccountId,
            });
            if (task.provider !== "plugin") {
                setNodes((prev) => prev.map((item) => (item.id === nodeId ? { ...item, metadata: { ...item.metadata, videoTaskId: task.id, videoTaskProvider: task.provider === "gemini" ? "gemini" : "openai", model: config.model, progress: 12, stageText: "任务已入队，等待 Muse 账号响应..." } } : item)));
            }
            const rawResult = await waitForVideoGenerationTask(config, task, {
                signal,
                directPlayback: true,
                onProgress: ({ progress, stageText }) => {
                    setNodes((prev) =>
                        prev.map((item) => {
                            if (item.id !== nodeId) return item;
                            const nextProg = typeof progress === "number" ? progress : item.metadata?.progress;
                            const nextStage = stageText || item.metadata?.stageText;
                            if (nextProg === item.metadata?.progress && nextStage === item.metadata?.stageText) return item;
                            return { ...item, metadata: { ...item.metadata, progress: nextProg, stageText: nextStage } };
                        }),
                    );
                },
            });
            const video = await storeGeneratedVideo(rawResult, cacheVideo(nodeId, task.id, rawResult.url));
            const resolvedThreadUrl = rawResult.museThreadUrl || inheritedThreadUrl;
            const resolvedAccountId = rawResult.museAccountId || inheritedAccountId;
            setNodes((prev) =>
                prev.map((item) => {
                    if (item.id === nodeId) {
                        const now = new Date().toISOString();
                        const prevHistory = item.metadata?.museChatHistory || [];
                        const nextHistory =
                            resolvedThreadUrl || rawResult.museReplyText
                                ? [
                                      ...prevHistory,
                                      { id: nanoid(), role: "user" as const, text: prompt || "生成视频", createdAt: now },
                                      {
                                          id: nanoid(),
                                          role: "muse" as const,
                                          text: rawResult.museReplyText || "视频已生成，如有不满意的地方可以直接在这里告诉我哪里需要修改。",
                                          mediaUrl: video.url,
                                          mediaKind: "video" as const,
                                          createdAt: now,
                                      },
                                  ]
                                : prevHistory;
                        return applyGeneratedVideo(item, video, {
                            prompt,
                            model: config.model,
                            ...extra,
                            ...(rawResult.url ? { poolMediaUrl: rawResult.url } : {}),
                            ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                            ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                            ...(rawResult.museReplyText ? { museReplyText: rawResult.museReplyText } : {}),
                            ...(nextHistory.length ? { museChatHistory: nextHistory } : {}),
                        });
                    }
                    // 把同一条带货/导演工作流的 Muse 线程同步给同组所有下游节点，保证画布任意逐镜点击都复用同一线程
                    if (wfGroupId && resolvedThreadUrl && item.metadata?.workflowGroupId === wfGroupId && !item.metadata?.museThreadUrl) {
                        return {
                            ...item,
                            metadata: {
                                ...item.metadata,
                                museThreadUrl: resolvedThreadUrl,
                                ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                            },
                        };
                    }
                    return item;
                }),
            );
        },
        [],
    );

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const rect = containerRef.current?.getBoundingClientRect();
        return screenToCanvas((rect?.left || 0) + (rect?.width || size.width) / 2, (rect?.top || 0) + (rect?.height || size.height) / 2);
    }, [screenToCanvas, size.height, size.width]);

    const panViewportToRect = useCallback(
        (rect: { x: number; y: number; width: number; height: number }, hasPanelBelow = true) => {
            if (!size.width || !size.height) return;
            const cur = viewportRef.current;
            const panelReserveScreen = hasPanelBelow ? 240 : 64;
            const screenLeft = rect.x * cur.k + cur.x;
            const screenTop = rect.y * cur.k + cur.y;
            const screenRight = (rect.x + rect.width) * cur.k + cur.x;
            const screenBottom = (rect.y + rect.height) * cur.k + cur.y + panelReserveScreen;

            if (
                screenLeft >= 64 &&
                screenTop >= 68 &&
                screenRight <= size.width - 64 &&
                screenBottom <= size.height - 84
            ) {
                return;
            }

            const fitK = Math.min(
                cur.k,
                (size.width * 0.82) / Math.max(1, rect.width),
                Math.max(220, size.height - panelReserveScreen - 120) / Math.max(1, rect.height),
            );
            const nextK = Math.max(0.15, Math.min(1, fitK));
            const centerX = rect.x + rect.width / 2;
            const centerY = rect.y + rect.height / 2;
            const usableCenterY = hasPanelBelow ? (size.height - panelReserveScreen) * 0.48 + 36 : size.height * 0.48;
            const target = {
                x: size.width / 2 - centerX * nextK,
                y: usableCenterY - centerY * nextK,
                k: nextK,
            };

            if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
            const start = { ...cur };
            const duration = 380;
            const easeOutCubic = (p: number) => 1 - Math.pow(1 - p, 3);
            let startTime: number | null = null;
            const step = (now: number) => {
                if (startTime === null) startTime = now;
                const progress = Math.min((now - startTime) / duration, 1);
                const e = easeOutCubic(progress);
                setViewport({
                    x: start.x + (target.x - start.x) * e,
                    y: start.y + (target.y - start.y) * e,
                    k: start.k + (target.k - start.k) * e,
                });
                focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            focusAnimRef.current = requestAnimationFrame(step);
        },
        [setViewport, size.height, size.width],
    );

    const handleMuseFollowup = useCallback(
        async (nodeId: string, text: string, chatImages?: string[]) => {
            const targetNode = nodesRef.current.find((n) => n.id === nodeId);
            if (!targetNode) {
                throw new Error("未找到当前关联的画布节点");
            }
            const threadUrl = targetNode.metadata?.museThreadUrl || "";
            const userMsg = {
                id: nanoid(),
                role: "user" as const,
                text,
                ...(chatImages?.length ? { attachedImages: chatImages } : {}),
                createdAt: new Date().toISOString(),
            };
            setNodes((prev) =>
                prev.map((item) =>
                    item.id === nodeId
                        ? { ...item, metadata: { ...item.metadata, museChatHistory: [...(item.metadata?.museChatHistory || []), userMsg] } }
                        : item,
                ),
            );
            setMuseChatSending(true);
            setMuseChatStage({ progress: 10, stageText: threadUrl ? "正在连接原 Muse 对话线程..." : "正在新建 Muse 对话线程..." });
            try {
                // 若是尚未建线程的全新对话且用户未手动附图，自动把当前节点或上游关联的图片带给 Muse
                const outboundImages: string[] = [...(chatImages || [])];
                if (!threadUrl && outboundImages.length === 0) {
                    const candidateImgNodes: CanvasNodeData[] = [];
                    if (targetNode.type === CanvasNodeType.Image && targetNode.metadata?.content) {
                        candidateImgNodes.push(targetNode);
                    }
                    connectionsRef.current
                        .filter((c) => c.toNodeId === nodeId)
                        .map((c) => nodesRef.current.find((n) => n.id === c.fromNodeId))
                        .filter((n): n is CanvasNodeData => n?.type === CanvasNodeType.Image && Boolean(n.metadata?.content))
                        .forEach((n) => candidateImgNodes.push(n));
                    for (const imgNode of candidateImgNodes.slice(0, 4)) {
                        try {
                            const dUrl = await imageToDataUrl({
                                dataUrl: imgNode.metadata?.content || "",
                                storageKey: imgNode.metadata?.storageKey,
                            });
                            if (dUrl) outboundImages.push(dUrl);
                        } catch {
                            // ignore failed ref hydration
                        }
                    }
                }

                const generationConfig = buildGenerationConfig(effectiveConfig, targetNode, targetNode.type === CanvasNodeType.Image ? "image" : "video");
                const result = await sendMuseFollowup(
                    generationConfig,
                    {
                        threadUrl: threadUrl || undefined,
                        accountId: targetNode.metadata?.museAccountId,
                        prompt: text,
                        expect: "any",
                        images: outboundImages.length ? outboundImages : undefined,
                    },
                    {
                        onProgress: (info) => setMuseChatStage(info),
                    },
                );

                const resolvedThreadUrl = result.threadUrl || threadUrl;
                const resolvedAccountId = result.accountId || targetNode.metadata?.museAccountId;

                // 逐项落盘 Muse 本轮产生的所有媒体，并将视频/图片自动展示到画布上！
                const currentTarget = nodesRef.current.find((n) => n.id === nodeId) || targetNode;
                const slots = currentTarget.metadata?.videos || [];
                const pending = threadUrl && slots.find((v) => v.waitingThreadUrl === threadUrl);
                let targetFilled = Boolean(currentTarget.metadata?.content);
                let patchedTarget: CanvasNodeData | null = null;
                const spawnedNodes: CanvasNodeData[] = [];
                const spawnedConns: CanvasConnection[] = [];
                let workingNodes = [...nodesRef.current];

                const storedMediaByIdx = new Map<
                    number,
                    { url: string; kind: "video" | "image" | "audio"; canvasNodeId?: string }
                >();

                for (let idx = 0; idx < result.mediaItems.length; idx += 1) {
                    const m = result.mediaItems[idx];
                    const anchor = spawnedNodes[spawnedNodes.length - 1] || patchedTarget || currentTarget;
                    const preferredRightCenter = {
                        x: anchor.position.x + anchor.width + 180 + 180,
                        y: anchor.position.y + anchor.height / 2,
                    };

                    if (m.kind === "video") {
                        const stored = await storeGeneratedVideo({ blob: m.blob, url: m.url, mimeType: m.mimeType });
                        if (pending && !patchedTarget && currentTarget.metadata?.content) {
                            const videos = fillVideoSlot(slots, pending.id, stored, { museAccountId: resolvedAccountId, museThreadUrl: resolvedThreadUrl });
                            patchedTarget = { ...currentTarget, metadata: { ...currentTarget.metadata, videos } };
                            storedMediaByIdx.set(idx, { url: stored.url, kind: "video", canvasNodeId: nodeId });
                        } else if (currentTarget.type === CanvasNodeType.Video && !targetFilled) {
                            const slotId = nanoid();
                            patchedTarget = applyGeneratedVideo(currentTarget, stored, {
                                prompt: currentTarget.metadata?.prompt || text,
                                model: generationConfig.model,
                                videos: [
                                    {
                                        id: slotId,
                                        status: NODE_STATUS_SUCCESS,
                                        museThreadUrl: resolvedThreadUrl,
                                        museAccountId: resolvedAccountId,
                                        content: stored.url,
                                        storageKey: stored.storageKey,
                                        naturalWidth: stored.width || currentTarget.width,
                                        naturalHeight: stored.height || currentTarget.height,
                                        bytes: stored.bytes,
                                        mimeType: stored.mimeType || "video/mp4",
                                    },
                                ],
                                primaryVideoId: slotId,
                                ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                                ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                                ...(result.replyText ? { museReplyText: result.replyText } : {}),
                            });
                            targetFilled = true;
                            workingNodes = workingNodes.map((n) => (n.id === nodeId ? patchedTarget! : n));
                            storedMediaByIdx.set(idx, { url: stored.url, kind: "video", canvasNodeId: nodeId });
                        } else {
                            const vidSize = fitNodeSize(
                                stored.width || m.width || NODE_DEFAULT_SIZE[CanvasNodeType.Video].width,
                                stored.height || m.height || NODE_DEFAULT_SIZE[CanvasNodeType.Video].height,
                                VIDEO_NODE_MAX_WIDTH,
                                VIDEO_NODE_MAX_HEIGHT,
                            );
                            const blank = findBlankCanvasRect(workingNodes, vidSize.width, vidSize.height, preferredRightCenter);
                            const newVidId = `video-muse-${Date.now()}-${idx}-${nanoid(4)}`;
                            const slotId = nanoid();
                            const newVidNode: CanvasNodeData = {
                                id: newVidId,
                                type: CanvasNodeType.Video,
                                title: `Muse 对话生成视频 · ${text.slice(0, 18) || currentTarget.title}`,
                                position: { x: blank.x, y: blank.y },
                                width: vidSize.width,
                                height: vidSize.height,
                                metadata: {
                                    ...videoMetadata(stored),
                                    prompt: text,
                                    model: generationConfig.model,
                                    videos: [
                                        {
                                            id: slotId,
                                            status: NODE_STATUS_SUCCESS,
                                            museThreadUrl: resolvedThreadUrl,
                                            museAccountId: resolvedAccountId,
                                            content: stored.url,
                                            storageKey: stored.storageKey,
                                            naturalWidth: stored.width || vidSize.width,
                                            naturalHeight: stored.height || vidSize.height,
                                            bytes: stored.bytes,
                                            mimeType: stored.mimeType || "video/mp4",
                                        },
                                    ],
                                    primaryVideoId: slotId,
                                    ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                                    ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                                    ...(result.replyText ? { museReplyText: result.replyText } : {}),
                                },
                            };
                            spawnedNodes.push(newVidNode);
                            workingNodes.push(newVidNode);
                            spawnedConns.push({ id: nanoid(), fromNodeId: nodeId, toNodeId: newVidId });
                            storedMediaByIdx.set(idx, { url: stored.url, kind: "video", canvasNodeId: newVidId });
                        }
                    } else if (m.kind === "image") {
                        const stored = await uploadImage(m.dataUrl || m.url);
                        await ensureImagePreview(stored.storageKey);
                        const imgSize = fitNodeSize(stored.width || m.width || 340, stored.height || m.height || 340);
                        if (currentTarget.type === CanvasNodeType.Image && !targetFilled) {
                            const slotId = nanoid();
                            patchedTarget = {
                                ...currentTarget,
                                width: imgSize.width,
                                height: imgSize.height,
                                position: {
                                    x: currentTarget.position.x + currentTarget.width / 2 - imgSize.width / 2,
                                    y: currentTarget.position.y + currentTarget.height / 2 - imgSize.height / 2,
                                },
                                metadata: {
                                    ...currentTarget.metadata,
                                    ...imageMetadata(stored),
                                    prompt: currentTarget.metadata?.prompt || text,
                                    images: [
                                        {
                                            id: slotId,
                                            status: NODE_STATUS_SUCCESS,
                                            content: stored.url,
                                            storageKey: stored.storageKey,
                                            bytes: stored.bytes,
                                            mimeType: stored.mimeType,
                                            naturalWidth: stored.width,
                                            naturalHeight: stored.height,
                                        },
                                    ],
                                    primaryImageId: slotId,
                                    ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                                    ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                                    ...(result.replyText ? { museReplyText: result.replyText } : {}),
                                },
                            };
                            targetFilled = true;
                            workingNodes = workingNodes.map((n) => (n.id === nodeId ? patchedTarget! : n));
                            storedMediaByIdx.set(idx, { url: stored.url, kind: "image", canvasNodeId: nodeId });
                        } else {
                            const blank = findBlankCanvasRect(workingNodes, imgSize.width, imgSize.height, preferredRightCenter);
                            const newImgId = `image-muse-${Date.now()}-${idx}-${nanoid(4)}`;
                            const slotId = nanoid();
                            const newImgNode: CanvasNodeData = {
                                id: newImgId,
                                type: CanvasNodeType.Image,
                                title: `Muse 对话生成图片 · ${text.slice(0, 18) || currentTarget.title}`,
                                position: { x: blank.x, y: blank.y },
                                width: imgSize.width,
                                height: imgSize.height,
                                metadata: {
                                    ...imageMetadata(stored),
                                    prompt: text,
                                    images: [
                                        {
                                            id: slotId,
                                            status: NODE_STATUS_SUCCESS,
                                            content: stored.url,
                                            storageKey: stored.storageKey,
                                            bytes: stored.bytes,
                                            mimeType: stored.mimeType,
                                            naturalWidth: stored.width,
                                            naturalHeight: stored.height,
                                        },
                                    ],
                                    primaryImageId: slotId,
                                    ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                                    ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                                    ...(result.replyText ? { museReplyText: result.replyText } : {}),
                                },
                            };
                            spawnedNodes.push(newImgNode);
                            workingNodes.push(newImgNode);
                            spawnedConns.push({ id: nanoid(), fromNodeId: nodeId, toNodeId: newImgId });
                            storedMediaByIdx.set(idx, { url: stored.url, kind: "image", canvasNodeId: newImgId });
                        }
                    } else if (m.kind === "audio") {
                        const stored = await uploadMediaFile(m.blob || m.url, "audio");
                        storedMediaByIdx.set(idx, { url: stored.url, kind: "audio" });
                    }
                }

                // 按 Muse 真实气泡与附件顺序生成多条聊天消息，绝不合并截断成单条！
                const nowIso = new Date().toISOString();
                const appendedMessages: NonNullable<CanvasNodeData["metadata"]>["museChatHistory"] = [];
                const lastTextStepIdx = (() => {
                    for (let i = result.steps.length - 1; i >= 0; i -= 1) {
                        if (result.steps[i].type === "text") return i;
                    }
                    return -1;
                })();

                result.steps.forEach((step, sIdx) => {
                    if (step.type === "text") {
                        appendedMessages.push({
                            id: nanoid(),
                            role: "muse",
                            text: step.text,
                            ...(sIdx === lastTextStepIdx && result.options?.length ? { options: result.options } : {}),
                            createdAt: nowIso,
                        });
                    } else {
                        const mediaEntry = storedMediaByIdx.get(step.mediaIndex);
                        if (mediaEntry) {
                            appendedMessages.push({
                                id: nanoid(),
                                role: "muse",
                                text: "",
                                mediaUrl: mediaEntry.url,
                                mediaKind: mediaEntry.kind,
                                targetCanvasNodeId: mediaEntry.canvasNodeId,
                                createdAt: nowIso,
                            });
                        }
                    }
                });

                if (appendedMessages.length === 0) {
                    appendedMessages.push({
                        id: nanoid(),
                        role: "muse",
                        text: result.replyText || "Muse 已回复。",
                        ...(result.options?.length ? { options: result.options } : {}),
                        createdAt: nowIso,
                    });
                } else if (lastTextStepIdx === -1 && result.options?.length) {
                    appendedMessages[appendedMessages.length - 1] = {
                        ...appendedMessages[appendedMessages.length - 1],
                        options: result.options,
                    };
                }

                const baseHistory = nodesRef.current.find((n) => n.id === nodeId)?.metadata?.museChatHistory || [];
                const mergedHistory = [...baseHistory, ...appendedMessages];
                const spawnedWithHistory = spawnedNodes.map((sn) => ({
                    ...sn,
                    metadata: { ...sn.metadata, museChatHistory: mergedHistory },
                }));

                setNodes((prev) => {
                    const updated = prev.map((item) => {
                        if (item.id === nodeId) {
                            const baseItem = patchedTarget || item;
                            return {
                                ...baseItem,
                                metadata: {
                                    ...baseItem.metadata,
                                    status: baseItem.metadata?.content ? NODE_STATUS_SUCCESS : baseItem.metadata?.status,
                                    errorDetails: undefined,
                                    ...(resolvedThreadUrl ? { museThreadUrl: resolvedThreadUrl } : {}),
                                    ...(resolvedAccountId ? { museAccountId: resolvedAccountId } : {}),
                                    ...(result.replyText ? { museReplyText: result.replyText } : {}),
                                    museChatHistory: mergedHistory,
                                },
                            };
                        }
                        return item;
                    });
                    const nextAll = [...updated, ...spawnedWithHistory];
                    nodesRef.current = nextAll;
                    return nextAll;
                });

                if (spawnedConns.length > 0) {
                    setConnections((prev) => [...prev, ...spawnedConns]);
                }

                const createdVisual = spawnedWithHistory[spawnedWithHistory.length - 1];
                if (createdVisual) {
                    panViewportToRect(
                        {
                            x: createdVisual.position.x,
                            y: createdVisual.position.y,
                            width: createdVisual.width,
                            height: createdVisual.height,
                        },
                        false,
                    );
                    const vCnt = result.mediaItems.filter((x) => x.kind === "video").length;
                    const iCnt = result.mediaItems.filter((x) => x.kind === "image").length;
                    const summary = [vCnt ? `${vCnt} 个视频` : "", iCnt ? `${iCnt} 张图片` : ""].filter(Boolean).join("、");
                    if (summary) message.success(`Muse 对话生成的 ${summary} 已自动创建并显示到画布空白区！`);
                } else if (patchedTarget) {
                    message.success("Muse 对话生成的内容已自动填入当前画布节点！");
                }
            } finally {
                setMuseChatSending(false);
                setMuseChatStage({});
            }
        },
        [effectiveConfig, message, panViewportToRect],
    );

    const handleSyncMuseThread = useCallback(
        async (nodeId: string) => {
            const targetNode = nodesRef.current.find((n) => n.id === nodeId);
            const threadUrl = targetNode?.metadata?.museThreadUrl;
            if (!targetNode || !threadUrl) {
                message.warning("当前对话尚未绑定 Muse 线程，发送第一条消息后即可建立");
                return;
            }
            setMuseChatSyncing(true);
            try {
                const generationConfig = buildGenerationConfig(effectiveConfig, targetNode, "video");
                const res = await sendMuseFollowup(generationConfig, {
                    threadUrl,
                    accountId: targetNode.metadata?.museAccountId,
                    syncOnly: true,
                });
                const remoteHist = res.history || [];
                if (!remoteHist.length) {
                    message.info("原线程暂未读取到更多历史文本气泡");
                    return;
                }
                const nowIso = new Date().toISOString();
                setNodes((prev) =>
                    prev.map((item) => {
                        if (item.id !== nodeId) return item;
                        // 保留本地已有的媒体气泡（视频/图片/音频预览），并用原线程完整多气泡记录刷新文本对话
                        const existingMediaMsgs = (item.metadata?.museChatHistory || []).filter((m) => Boolean(m.mediaUrl));
                        const syncedMsgs = remoteHist.map((h) => ({
                            id: nanoid(),
                            role: h.role,
                            text: h.text,
                            ...(h.options?.length ? { options: h.options } : {}),
                            createdAt: nowIso,
                        }));
                        return {
                            ...item,
                            metadata: {
                                ...item.metadata,
                                museThreadUrl: res.threadUrl || threadUrl,
                                ...(res.accountId ? { museAccountId: res.accountId } : {}),
                                museChatHistory: [...syncedMsgs, ...existingMediaMsgs],
                            },
                        };
                    }),
                );
                message.success(`已从原 Muse 线程同步完整 ${remoteHist.length} 条对话气泡`);
            } catch (err) {
                message.error(err instanceof Error ? err.message : "同步原线程记录失败");
            } finally {
                setMuseChatSyncing(false);
            }
        },
        [effectiveConfig, message],
    );

    const handleResetMuseThread = useCallback(
        (nodeId: string) => {
            setNodes((prev) =>
                prev.map((item) =>
                    item.id === nodeId
                        ? {
                              ...item,
                              metadata: {
                                  ...item.metadata,
                                  museThreadUrl: undefined,
                                  museReplyText: undefined,
                                  museChatHistory: [],
                              },
                          }
                        : item,
                ),
            );
            message.success("已切换为全新 Muse 对话，下一条消息将自动开启新线程");
        },
        [message],
    );

    const handleInspectMuseThread = useCallback(
        async (nodeId: string) => {
            const targetNode = nodesRef.current.find((n) => n.id === nodeId);
            if (!targetNode) return;
            const hide = message.loading("正在打开号池隔离 Muse 浏览器原窗口...", 0);
            try {
                await openMuseInspectWindow(effectiveConfig, {
                    taskId: targetNode.metadata?.museThreadUrl && targetNode.metadata.museAccountId ? undefined : targetNode.metadata?.videoTaskId,
                    accountId: targetNode.metadata?.museAccountId,
                    threadUrl: targetNode.metadata?.museThreadUrl,
                });
                hide();
                message.success("已打开 Muse 隔离窗口");
            } catch (err) {
                hide();
                message.error(err instanceof Error ? err.message : "打开 Muse 窗口失败");
            }
        },
        [effectiveConfig, message],
    );

    const handleOpenQuickMuseChat = useCallback(() => {
        const selectedId = Array.from(selectedNodeIdsRef.current)[0];
        if (selectedId) {
            const selNode = nodesRef.current.find((n) => n.id === selectedId);
            if (selNode && selNode.type !== CanvasNodeType.Group) {
                setMuseChatNodeId(selNode.id);
                return;
            }
        }
        const recentChatNode = [...nodesRef.current]
            .reverse()
            .find((n) => Boolean(n.metadata?.museThreadUrl || n.metadata?.museChatHistory?.length));
        if (recentChatNode) {
            setMuseChatNodeId(recentChatNode.id);
            return;
        }
        // 画布上尚未选中节点时，在空白区自动建一个对话锚点节点，生成的图片/视频会自动连线生长在它旁边
        const spec = getNodeSpec(CanvasNodeType.Text);
        const blank = findBlankCanvasRect(nodesRef.current, spec.width, spec.height, getCanvasCenter(), { padBottom: 140 });
        const anchorNode = createCanvasNode(
            CanvasNodeType.Text,
            { x: blank.x + spec.width / 2, y: blank.y + spec.height / 2 },
            { content: "Muse 实时对话工作区（在右侧对话小窗拿到的视频和图片会自动生成并连线到画布）", status: NODE_STATUS_SUCCESS },
        );
        anchorNode.title = "Muse 实时对话锚点";
        nodesRef.current = [...nodesRef.current, anchorNode];
        setNodes((prev) => [...prev, anchorNode]);
        setSelectedNodeIds(new Set([anchorNode.id]));
        panViewportToRect({ x: blank.x, y: blank.y, width: spec.width, height: spec.height }, false);
        setMuseChatNodeId(anchorNode.id);
    }, [getCanvasCenter, panViewportToRect]);

    const retrieveVideoSlot = useCallback(async (node: CanvasNodeData, slot: CanvasNodeVideo, manual = false) => {
        const taskId = slot.videoTaskId;
        if (!taskId || slot.content || generationRequestsRef.current.has(slot.id)) return;
        const controller = startGenerationRequest(slot.id, node.id, node.id);
        const update = (patch: Partial<CanvasNodeVideo>) => setNodes((prev) => prev.map((item) => {
            if (item.id !== node.id) return item;
            const videos = item.metadata?.videos?.map((v) => v.id === slot.id && v.videoTaskId === taskId && !v.content ? { ...v, ...patch } : v);
            return { ...item, metadata: { ...item.metadata, videos } };
        }));
        try {
            const config = buildGenerationConfig(effectiveConfig, node, "video");
            const model = slot.videoTaskModel || config.model;
            if (!isAiConfigReady(config, model)) throw new Error(t("workbench.configFirst"));
            update({ status: NODE_STATUS_LOADING, stageText: "正在查询原视频任务…", errorDetails: undefined });
            const result = await waitForVideoGenerationTask(config, { id: taskId, model, provider: "openai" }, {
                signal: controller.signal, directPlayback: true, retrieve: manual, onProgress: update,
            });
            const file = await storeGeneratedVideo(result, cacheVideo(node.id, taskId, result.url));
            if (!controller.signal.aborted) update({
                status: NODE_STATUS_SUCCESS, content: file.url, storageKey: file.storageKey, bytes: file.bytes,
                mimeType: file.mimeType, naturalWidth: file.width || slot.naturalWidth, naturalHeight: file.height || slot.naturalHeight,
                museThreadUrl: result.museThreadUrl, museAccountId: result.museAccountId, progress: undefined, stageText: undefined,
            });
        } catch (error) {
            if (!controller.signal.aborted) update({ status: NODE_STATUS_ERROR, errorDetails: error instanceof Error ? error.message : t("canvas.node.failed") });
        } finally {
            finishGenerationRequest(slot.id, controller);
        }
    }, [cacheVideo, effectiveConfig, finishGenerationRequest, isAiConfigReady, startGenerationRequest, t]);

    const pollVideoNodeTask = useCallback(
        async (node: CanvasNodeData, silent = false) => {
            const taskId = node.metadata?.videoTaskId;
            if (!taskId || node.metadata?.content || generationRequestsRef.current.has(node.id) || videoPollIdsRef.current.has(node.id)) return;
            videoPollIdsRef.current.add(node.id);
            let controller: AbortController | undefined;
            try {
                const generationConfig = buildGenerationConfig(effectiveConfig, node, "video");
                if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                    if (silent) {
                        setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: t("workbench.configFirst") } } : item)));
                        return;
                    }
                    openConfigDialog(true);
                    return;
                }
                setRunningNodeId(node.id);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : item)));
                controller = startGenerationRequest(node.id, node.id, node.id);
                const rawResult = await waitForVideoGenerationTask(
                    generationConfig,
                    { id: taskId, provider: node.metadata?.videoTaskProvider === "gemini" ? "gemini" : "openai", model: generationConfig.model },
                    {
                        signal: controller.signal,
                        directPlayback: true,
                        retrieve: !silent,
                        onProgress: ({ progress, stageText }) => {
                            setNodes((prev) =>
                                prev.map((item) => {
                                    if (item.id !== node.id) return item;
                                    const nextProg = typeof progress === "number" ? progress : item.metadata?.progress;
                                    const nextStage = stageText || item.metadata?.stageText;
                                    if (nextProg === item.metadata?.progress && nextStage === item.metadata?.stageText) return item;
                                    return { ...item, metadata: { ...item.metadata, progress: nextProg, stageText: nextStage } };
                                }),
                            );
                        },
                    },
                );
                const video = await storeGeneratedVideo(rawResult, cacheVideo(node.id, taskId, rawResult.url));
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? applyGeneratedVideo(item, video, {
                                  prompt: item.metadata?.prompt,
                                  model: generationConfig.model,
                                  size: generationConfig.size,
                                  seconds: generationConfig.videoSeconds,
                                  vquality: generationConfig.vquality,
                                  generateAudio: generationConfig.videoGenerateAudio,
                                  watermark: generationConfig.videoWatermark,
                                  videoMode: generationConfig.videoMode,
                                  ...(rawResult.url ? { poolMediaUrl: rawResult.url } : {}),
                                  ...(rawResult.museThreadUrl ? { museThreadUrl: rawResult.museThreadUrl } : {}),
                                  ...(rawResult.museAccountId ? { museAccountId: rawResult.museAccountId } : {}),
                                  ...(rawResult.museReplyText ? { museReplyText: rawResult.museReplyText } : {}),
                              })
                            : item,
                    ),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                if (isMuseNeedInputError(error)) {
                    const targetId = node.id;
                    const now = new Date().toISOString();
                    setNodes((prev) =>
                        prev.map((node) => {
                            if (node.id !== targetId) return node;
                            const prevHistory = node.metadata?.museChatHistory || [];
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    status: node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                    errorDetails: undefined,
                                    videoTaskId: undefined,
                                    museThreadUrl: error.threadUrl || node.metadata?.museThreadUrl,
                                    museAccountId: error.accountId || node.metadata?.museAccountId,
                                    museReplyText: error.replyText,
                                    museChatHistory: [
                                        ...prevHistory,
                                        {
                                            id: nanoid(),
                                            role: "muse" as const,
                                            text: error.replyText,
                                            ...(error.options?.length ? { options: error.options } : {}),
                                            createdAt: now,
                                        },
                                    ],
                                },
                            };
                        }),
                    );
                    setMuseChatNodeId(targetId);
                    message.info("Muse 返回了选项/确认提示，请在弹窗中选择后继续生成");
                    return;
                }
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : errorDetails,
                                      ...(isVideoTaskFailed(error) && !/超时|timeout|未出现新的生成结果/i.test(errorDetails) ? { videoTaskId: undefined } : {}),
                                  },
                              }
                            : item,
                    ),
                );
            } finally {
                videoPollIdsRef.current.delete(node.id);
                if (controller) {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId((current) => (current === node.id ? null : current));
                }
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const isNodeGenerating = useCallback(
        (node: CanvasNodeData) =>
            runningNodeId === node.id ||
            node.metadata?.status === NODE_STATUS_LOADING ||
            Boolean(node.metadata?.images?.some((img) => img.status === NODE_STATUS_LOADING)) ||
            Boolean(node.metadata?.videos?.some((vid) => vid.status === NODE_STATUS_LOADING)) ||
            Boolean(node.metadata?.texts?.some((txt) => txt.status === NODE_STATUS_LOADING)),
        [runningNodeId],
    );

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        const affectedNodeIds = new Set<string>([runningId]);
        generationRequestsRef.current.forEach((request) => {
            if (request.runningNodeId !== runningId && request.targetNodeId !== runningId && request.originNodeId !== runningId) return;
            request.controller.abort();
            generationRequestsRef.current.delete(request.targetNodeId);
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        setNodes((prev) =>
            prev.map((node) => {
                if (!affectedNodeIds.has(node.id)) return node;
                const hasLoadingImages = Boolean(node.metadata?.images?.some((img) => img.status === NODE_STATUS_LOADING));
                const hasLoadingVideos = Boolean(node.metadata?.videos?.some((vid) => vid.status === NODE_STATUS_LOADING));
                const hasLoadingTexts = Boolean(node.metadata?.texts?.some((txt) => txt.status === NODE_STATUS_LOADING));
                if (node.metadata?.status !== NODE_STATUS_LOADING && !hasLoadingImages && !hasLoadingVideos && !hasLoadingTexts) {
                    return node;
                }
                const nextStatus = node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE;
                return {
                    ...node,
                    metadata: {
                        ...node.metadata,
                        status: nextStatus,
                        errorDetails: undefined,
                        images: node.metadata?.images?.map((image) => (image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image)),
                        videos: node.metadata?.videos?.map((video) => (video.status === NODE_STATUS_LOADING ? { ...video, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : video)),
                        texts: node.metadata?.texts?.map((text) => (text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : text)),
                    },
                };
            }),
        );
    }, [t]);

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId, t],
    );

    useEffect(() => {
        if (!hydrated) return;
        setProjectLoaded(false);
        const project = openProject(projectId);
        if (!project) {
            navigate("/canvas", { replace: true });
            return;
        }

        const restore = async () => {
            let restoredNodes = await hydrateCanvasImages(resetInterruptedGeneration(project.nodes));
            if (typeof window !== "undefined") {
                const nodeMigKey = `muse_studio_nodes_2k_migrated_${projectId}`;
                if (!window.localStorage.getItem(nodeMigKey)) {
                    restoredNodes = restoredNodes.map((n) => {
                        if (n.type !== CanvasNodeType.Image) return n;
                        const curSize = n.metadata?.size || "16:9";
                        const nextSize = curSize === "auto" || /^\d+:\d+$/.test(curSize) ? computeMediaSize("2k", curSize === "auto" ? "16:9" : curSize) : curSize;
                        const nextQuality = !n.metadata?.quality || n.metadata.quality === "auto" ? "high" : n.metadata.quality;
                        return { ...n, metadata: { ...n.metadata, size: nextSize, quality: nextQuality } };
                    });
                    window.localStorage.setItem(nodeMigKey, "1");
                }
            }
            const restoredSessions = await hydrateAssistantImages(project.chatSessions || []);
            setNodes(restoredNodes);
            setConnections(project.connections);
            setChatSessions(restoredSessions);
            setActiveChatId(project.activeChatId || null);
            setBackgroundMode(project.backgroundMode);
            setShowImageInfo(project.showImageInfo || false);
            setViewport(project.viewport);
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: restoredNodes,
                connections: project.connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            setHistoryState({ canUndo: false, canRedo: false });
            setProjectLoaded(true);
        };
        void restore();
    }, [hydrated, navigate, openProject, projectId]);

    useEffect(() => {
        if (!projectLoaded) return;
        for (const node of nodesRef.current) {
            if (hasResumableVideoTask(node)) void pollVideoNodeTask(node, true);
            for (const slot of node.metadata?.videos || []) {
                if (slot.status === NODE_STATUS_LOADING && slot.videoTaskId && !slot.content && slot.videoTaskId !== node.metadata?.videoTaskId) {
                    void retrieveVideoSlot(node, slot);
                }
            }
        }
        // Resume once after the current canvas is restored, not on later config identity changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectLoaded]);

    useEffect(() => {
        if (!projectLoaded || !["new", "recent", "choose"].includes(searchParams.get("mode") || "")) return;
        if (!searchParams.has("agentUrl") && !localAgentEnabled && !fragmentBootstrap) openAgentPanel();
    }, [fragmentBootstrap, localAgentEnabled, openAgentPanel, projectLoaded, searchParams]);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current) return;
        const next = createHistoryEntry();
        const previous = lastHistoryRef.current;
        if (
            previous?.nodes === next.nodes &&
            previous.connections === next.connections &&
            previous.chatSessions === next.chatSessions &&
            previous.activeChatId === next.activeChatId &&
            previous.backgroundMode === next.backgroundMode &&
            previous.showImageInfo === next.showImageInfo
        )
            return;

        if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = setTimeout(() => {
            const current = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (!last) return;
            historyRef.current.past = [...historyRef.current.past.slice(-49), last];
            historyRef.current.future = [];
            setHistoryState({ canUndo: true, canRedo: false });
            lastHistoryRef.current = current;
            historyCommitTimerRef.current = null;
        }, 180);

        return () => {
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
        };
    }, [activeChatId, backgroundMode, chatSessions, connections, createHistoryEntry, nodes, projectLoaded, showImageInfo]);

    useEffect(() => {
        if (!projectLoaded || historyPausedRef.current) return;
        updateProject(projectId, { nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo });
    }, [activeChatId, backgroundMode, chatSessions, connections, nodes, projectId, projectLoaded, showImageInfo, updateProject]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        if (!projectLoaded) return;
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = setTimeout(() => {
            updateProject(projectId, { viewport: viewportRef.current });
            viewportSaveTimerRef.current = null;
        }, 500);
        return () => {
            if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        };
    }, [projectId, projectLoaded, updateProject, viewport]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        viewportRef.current = viewport;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, viewport, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
    }, [selectionBox]);

    useEffect(() => {
        if (!projectLoaded) return;
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            setSize({ width: rect.width, height: rect.height });
        };

        updateSize();
        const resizeObserver = new ResizeObserver(updateSize);
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, [projectLoaded]);

    const handleInsertDirectorText = useCallback(
        (text: string, title = "导演视频提示词") => {
            const center = getCanvasCenter();
            const textSpec = getNodeSpec(CanvasNodeType.Text);
            const blank = findBlankCanvasRect(nodesRef.current, textSpec.width, textSpec.height, center, { padBottom: 140 });
            const textNode = createCanvasNode(CanvasNodeType.Text, { x: blank.x + textSpec.width / 2, y: blank.y + textSpec.height / 2 }, { content: text });
            textNode.title = title;
            nodesRef.current = [...nodesRef.current, textNode];
            setNodes((prev) => [...prev, textNode]);
            setSelectedNodeIds(new Set([textNode.id]));
            panViewportToRect({ x: blank.x, y: blank.y, width: textSpec.width, height: textSpec.height }, false);
        },
        [getCanvasCenter, panViewportToRect, setNodes, setSelectedNodeIds],
    );

    const handleCreateDirectorFlow = useCallback(
        ({ prompt, firstFramePrompt, aspectRatio }: { prompt: string; firstFramePrompt?: string; aspectRatio: "16:9" | "9:16" }) => {
            const center = getCanvasCenter();
            const textSpec = getNodeSpec(CanvasNodeType.Text);
            const videoSpec = getNodeSpec(CanvasNodeType.Video);
            const imgSpec = getNodeSpec(CanvasNodeType.Image);
            const colGap = 100;
            const rowGap = 80;
            const topRowHeight = firstFramePrompt ? Math.max(textSpec.height, imgSpec.height) + rowGap : 0;
            const bottomRowHeight = Math.max(textSpec.height, videoSpec.height);
            const totalW = textSpec.width + colGap + Math.max(videoSpec.width, imgSpec.width);
            const totalH = topRowHeight + bottomRowHeight;
            const blank = findBlankCanvasRect(nodesRef.current, totalW, totalH, center);

            const vidRowY = blank.y + topRowHeight;
            const textNode = createCanvasNode(
                CanvasNodeType.Text,
                { x: blank.x + textSpec.width / 2, y: vidRowY + textSpec.height / 2 },
                { content: prompt },
            );
            textNode.title = "视频提示词";
            const videoNode = createCanvasNode(
                CanvasNodeType.Video,
                { x: blank.x + textSpec.width + colGap + videoSpec.width / 2, y: vidRowY + videoSpec.height / 2 },
                {
                    model: effectiveConfig.videoModel || effectiveConfig.model,
                    size: aspectRatio,
                    prompt,
                },
            );
            const newNodes = [textNode, videoNode];
            const newConns = [{ id: `conn-${Date.now()}-tv`, fromNodeId: textNode.id, toNodeId: videoNode.id }];
            if (firstFramePrompt) {
                const ffTextNode = createCanvasNode(
                    CanvasNodeType.Text,
                    { x: blank.x + textSpec.width / 2, y: blank.y + textSpec.height / 2 },
                    { content: firstFramePrompt },
                );
                ffTextNode.title = "首帧提示词";
                const ffImgNode = createCanvasNode(
                    CanvasNodeType.Image,
                    { x: blank.x + textSpec.width + colGap + imgSpec.width / 2, y: blank.y + imgSpec.height / 2 },
                    {
                        model: effectiveConfig.imageModel || effectiveConfig.model,
                        size: aspectRatio,
                        prompt: firstFramePrompt,
                    },
                );
                newNodes.push(ffTextNode, ffImgNode);
                newConns.push(
                    { id: `conn-${Date.now()}-ft`, fromNodeId: ffTextNode.id, toNodeId: ffImgNode.id },
                    { id: `conn-${Date.now()}-fv`, fromNodeId: ffImgNode.id, toNodeId: videoNode.id },
                );
            }
            nodesRef.current = [...nodesRef.current, ...newNodes];
            setNodes((prev) => [...prev, ...newNodes]);
            setConnections((prev) => [...prev, ...newConns]);
            setSelectedNodeIds(new Set([videoNode.id]));
            panViewportToRect({ x: blank.x, y: blank.y, width: totalW, height: totalH }, true);
        },
        [effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.videoModel, getCanvasCenter, panViewportToRect, setConnections, setNodes, setSelectedNodeIds],
    );

    const handleOpenDirectorFromText = useCallback((node: CanvasNodeData) => {
        setDirectorSourceNodeId(node.id);
        setDirectorInitialText(node.metadata?.content || node.metadata?.prompt || "");
        setDirectorOpen(true);
    }, []);

    const handleWriteToSourceNode = useCallback(
        (nodeId: string, text: string) => {
            setNodes((prev) =>
                prev.map((n) => (n.id === nodeId ? { ...n, metadata: { ...n.metadata, content: text } } : n)),
            );
        },
        [setNodes],
    );

    const handleArrangeLayout = useCallback(() => {
        const sel = selectedNodeIdsRef.current;
        const singleGroup = sel.size === 1 && nodesRef.current.find((n) => sel.has(n.id))?.type === CanvasNodeType.Group;
        const arranged = autoArrangeCanvasNodes(nodesRef.current, connectionsRef.current, sel);
        setNodes(arranged);
        if (!singleGroup && sel.size < 2 && arranged.length > 0) {
            const b = nodeBounds(arranged);
            if (Number.isFinite(b.left) && Number.isFinite(b.top)) {
                const overallBox: CanvasNodeData = {
                    id: "__arrange_bounds__",
                    type: CanvasNodeType.Group,
                    title: "",
                    position: { x: b.left, y: b.top },
                    width: Math.max(400, b.right - b.left),
                    height: Math.max(300, b.bottom - b.top),
                };
                setViewport(focusViewportForNode(overallBox, size));
            }
        }
        if (singleGroup) {
            message.success("已整理当前分组内节点并收紧外框");
        } else if (sel.size >= 2) {
            message.success("已按分组与任务整理选中节点");
        } else {
            message.success("已按分组与独立任务分区整理画布");
        }
    }, [message, setNodes, setViewport, size]);

    const handleBuildFullWorkflow = useCallback(
        ({ sourceNodeId, scriptText, workflow, aspectRatio, imageCount = 1 }: { sourceNodeId?: string; scriptText: string; workflow: DirectorStructuredWorkflow; aspectRatio: "16:9" | "9:16"; imageCount?: number }) => {
            const existingSource = sourceNodeId ? nodesRef.current.find((n) => n.id === sourceNodeId) : undefined;
            const center = getCanvasCenter();
            const existingOthers = nodesRef.current.filter((n) => n.id !== existingSource?.id);
            const estWidth = 2680;
            const estHeight = Math.max(1, workflow.segments.length, workflow.characters.length + workflow.scenes.length + workflow.props.length) * 340;
            let origin = existingSource ? existingSource.position : { x: center.x - estWidth / 2, y: center.y - estHeight / 2 };
            if (!existingSource && existingOthers.length > 0) {
                const pad = 160;
                const overlaps = existingOthers.some(
                    (n) =>
                        origin.x < n.position.x + n.width + pad &&
                        origin.x + estWidth + pad > n.position.x &&
                        origin.y < n.position.y + n.height + pad &&
                        origin.y + estHeight + pad > n.position.y,
                );
                if (overlaps) {
                    const b = nodeBounds(existingOthers);
                    origin = { x: b.right + 220, y: b.top };
                }
            }
            const wfGroupId = `dir-wf-${nanoid(8)}`;
            const groupNodeId = `group-dir-${Date.now()}-${nanoid(4)}`;
            const newNodes: CanvasNodeData[] = [];
            const newConns: CanvasConnection[] = [];

            let scriptId = existingSource?.id;
            if (existingSource) {
                setNodes((prev) =>
                    prev.map((n) =>
                        n.id === existingSource.id
                            ? { ...n, title: "总脚本与分镜", metadata: { ...n.metadata, content: scriptText, groupId: groupNodeId, workflowGroupId: wfGroupId } }
                            : n,
                    ),
                );
            } else {
                const scriptNode = createCanvasNode(CanvasNodeType.Text, { x: origin.x, y: origin.y }, { content: scriptText, groupId: groupNodeId, workflowGroupId: wfGroupId });
                scriptNode.title = "总脚本与分镜";
                scriptId = scriptNode.id;
                newNodes.push(scriptNode);
            }

            const assetEntries: Array<{ name: string; kind: "人物资产" | "场景资产" | "道具资产"; label: string; prompt: string; aiPrompt: string; size: string }> = [
                ...workflow.characters.map((c) => ({ name: c.name, kind: "人物资产" as const, label: `角色定妆照 · ${c.name}`, prompt: c.prompt, aiPrompt: extractAiPromptForGeneration(c.prompt), size: "3:4" })),
                ...workflow.scenes.map((s) => ({ name: s.name, kind: "场景资产" as const, label: `场景空镜照 · ${s.name}`, prompt: s.prompt, aiPrompt: extractAiPromptForGeneration(s.prompt), size: aspectRatio })),
                ...workflow.props.map((p) => ({ name: p.name, kind: "道具资产" as const, label: `道具实拍照 · ${p.name}`, prompt: p.prompt, aiPrompt: extractAiPromptForGeneration(p.prompt), size: "1:1" })),
            ];

            // 第 2-3 列：全局资产拆解（人物三视图+表情 / 场景空镜 / 道具三视图）
            const sharedNegativePrompt = workflow.negativePrompt || workflow.segments.find((s) => s.negativePrompt)?.negativePrompt || "";
            const assetImageByName = new Map<string, string>();
            const assetImageIds: string[] = [];
            assetEntries.forEach((item, idx) => {
                const y = origin.y + idx * 320;
                const cardNode = createCanvasNode(CanvasNodeType.Text, { x: origin.x + 390, y }, { content: item.prompt, remark: item.kind, groupId: groupNodeId, workflowGroupId: wfGroupId });
                cardNode.title = item.label;
                const imgNode = createCanvasNode(CanvasNodeType.Image, { x: origin.x + 800, y }, {
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: computeMediaSize("2k", item.size),
                    quality: effectiveConfig.quality && effectiveConfig.quality !== "auto" ? effectiveConfig.quality : "high",
                    count: imageCount,
                    prompt: item.aiPrompt,
                    negativePrompt: item.kind === "人物资产" ? [sharedNegativePrompt, "no weapons, no swords, no scabbards, no handheld props"].filter(Boolean).join(", ") : sharedNegativePrompt,
                    remark: item.kind,
                    groupId: groupNodeId,
                    workflowGroupId: wfGroupId,
                });
                imgNode.title = item.label;
                newNodes.push(cardNode, imgNode);
                if (scriptId) newConns.push({ id: nanoid(), fromNodeId: scriptId, toNodeId: cardNode.id });
                newConns.push({ id: nanoid(), fromNodeId: cardNode.id, toNodeId: imgNode.id });
                assetImageIds.push(imgNode.id);
                assetImageByName.set(item.name, imgNode.id);
            });

            // 第 4-7 列：分镜参考图提示词 -> 分镜首帧/参考图 -> 分镜视频提示词 -> 分镜视频（S01 -> S02 连续接力）
            let prevVideoId: string | undefined;
            workflow.segments.forEach((seg, idx) => {
                const y = origin.y + idx * 350;
                const matchedAssetIds = (seg.assetRefs || [])
                    .map((refName) => assetImageByName.get(refName) || [...assetImageByName.entries()].find(([k]) => k.includes(refName) || refName.includes(k))?.[1])
                    .filter((id): id is string => Boolean(id));
                const segAssetIds = matchedAssetIds.length ? Array.from(new Set(matchedAssetIds)) : assetImageIds;

                const refPromptText = seg.firstFramePrompt?.trim() || `【${seg.id} 分镜首帧参考图】根据关联的人物、场景与道具资产生成 ${seg.title} 首帧参考画面`;
                const segRefTextNode = createCanvasNode(CanvasNodeType.Text, { x: origin.x + 1220, y }, { content: refPromptText, remark: `${seg.id} 参考图提示词`, groupId: groupNodeId, workflowGroupId: wfGroupId });
                segRefTextNode.title = `${seg.id} 参考图提示词 · ${seg.title}`;

                const segRefImgNode = createCanvasNode(CanvasNodeType.Image, { x: origin.x + 1630, y }, {
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: computeMediaSize("2k", aspectRatio),
                    quality: effectiveConfig.quality && effectiveConfig.quality !== "auto" ? effectiveConfig.quality : "high",
                    count: imageCount,
                    prompt: extractAiPromptForGeneration(refPromptText),
                    negativePrompt: seg.negativePrompt || sharedNegativePrompt,
                    remark: `${seg.id} 首帧参考图`,
                    groupId: groupNodeId,
                    workflowGroupId: wfGroupId,
                });
                segRefImgNode.title = `${seg.id} 首帧参考图 · ${seg.title}`;

                const segTextNode = createCanvasNode(CanvasNodeType.Text, { x: origin.x + 2040, y }, { content: seg.prompt, remark: `${seg.id} 视频提示词`, groupId: groupNodeId, workflowGroupId: wfGroupId });
                segTextNode.title = `${seg.id} 视频提示词 · ${seg.title}`;

                const segVideoNode = createCanvasNode(CanvasNodeType.Video, { x: origin.x + 2450, y }, {
                    model: effectiveConfig.videoModel || effectiveConfig.model,
                    size: aspectRatio,
                    seconds: String(seg.duration || 10),
                    continuityMode: idx === 0 ? "ref-only" : "both",
                    prompt: extractAiPromptForGeneration(seg.prompt),
                    negativePrompt: seg.negativePrompt || sharedNegativePrompt,
                    remark: `${seg.id} 视频`,
                    groupId: groupNodeId,
                    workflowGroupId: wfGroupId,
                });
                segVideoNode.title = `${seg.id} 视频 · ${seg.title}`;

                newNodes.push(segRefTextNode, segRefImgNode, segTextNode, segVideoNode);
                newConns.push({ id: nanoid(), fromNodeId: segRefTextNode.id, toNodeId: segRefImgNode.id });
                for (const assetId of segAssetIds) {
                    newConns.push({ id: nanoid(), fromNodeId: assetId, toNodeId: segRefImgNode.id });
                    newConns.push({ id: nanoid(), fromNodeId: assetId, toNodeId: segVideoNode.id });
                }
                newConns.push({ id: nanoid(), fromNodeId: segRefImgNode.id, toNodeId: segVideoNode.id });
                newConns.push({ id: nanoid(), fromNodeId: segTextNode.id, toNodeId: segVideoNode.id });
                if (prevVideoId) {
                    newConns.push({ id: nanoid(), fromNodeId: prevVideoId, toNodeId: segVideoNode.id });
                }
                prevVideoId = segVideoNode.id;
            });

            const membersForRect = existingSource ? [existingSource, ...newNodes] : newNodes;
            const rect = getGroupWrapRect(membersForRect);
            const groupNode: CanvasNodeData = {
                id: groupNodeId,
                type: CanvasNodeType.Group,
                title: "导演分镜工作流（拖动标题栏可整组移动）",
                position: { x: rect.x, y: rect.y },
                width: rect.width,
                height: rect.height,
                metadata: { status: NODE_STATUS_SUCCESS, workflowGroupId: wfGroupId },
            };

            setNodes((prev) => [...prev, groupNode, ...newNodes]);
            setConnections((prev) => [...prev, ...newConns]);
            setSelectedNodeIds(new Set([groupNodeId]));
            setViewport(focusViewportForNode(groupNode, size));
            setDirectorOpen(false);
        },
        [effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.quality, effectiveConfig.videoModel, getCanvasCenter, setConnections, setNodes, setSelectedNodeIds, setViewport, size],
    );

    const setConnecting = useCallback((next: ConnectionHandle | null) => {
        connectingParamsRef.current = next;
        setConnectingParams(next);
        if (!next) {
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
        }
    }, []);

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
                const fromNode = nodesRef.current.find((n) => n.id === fromNodeId);
                const toNode = nodesRef.current.find((n) => n.id === toNodeId);
                if (fromNode?.type === CanvasNodeType.Video && toNode?.type === CanvasNodeType.Video) {
                    const curMode = toNode.metadata?.continuityMode;
                    if (!curMode || curMode === "ref-only") {
                        setNodes((prev) =>
                            prev.map((n) => (n.id === toNodeId ? { ...n, metadata: { ...n.metadata, continuityMode: "both" } } : n)),
                        );
                        message.info("已连接上游视频：下游节点已自动开启「尾帧+设定叠加」，生成时自动抽上一镜尾帧作首帧");
                    }
                }
            }
            setContextMenu(null);
        },
        [message, t],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count) } : undefined;
            const newNode = createCanvasNode(type, pending.position, metadata);
            const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const fromNode = nodesRef.current.find((n) => n.id === connection.fromNodeId);
            const finalNewNode =
                fromNode?.type === CanvasNodeType.Video && newNode.type === CanvasNodeType.Video
                    ? { ...newNode, metadata: { ...newNode.metadata, continuityMode: "both" as const } }
                    : newNode;
            setNodes((prev) => [...prev, finalNewNode]);
            setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, setConnecting, t],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): ConnectionDropTarget => {
            const world = screenToCanvas(clientX, clientY);
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            [...nodesRef.current]
                .reverse()
                .forEach((node) => {
                    const anchor = getConnectionTargetAnchor(node, current);
                    const dx = world.x - anchor.x;
                    const dy = world.y - anchor.y;
                    const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                    const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                    const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                    if (!hitsHandle && !hitsInside && !hitsExpanded) return;
                    isNearNode = true;
                    if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType)) return;

                    const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                    if (priority < bestPriority) {
                        bestNodeId = node.id;
                        bestPriority = priority;
                    }
                });

            return { nodeId: bestNodeId, isNearNode };
        },
        [screenToCanvas],
    );

    const viewBounds = useMemo(() => {
        const padding = 280;
        const rect = containerRef.current?.getBoundingClientRect();
        const width = rect?.width || size.width;
        const height = rect?.height || size.height;
        const left = -viewport.x / viewport.k - padding;
        const top = -viewport.y / viewport.k - padding;
        return { left, top, right: left + width / viewport.k + padding * 2, bottom: top + height / viewport.k + padding * 2 };
        // `nodes` keeps the container rect re-read on node changes, matching the previous behaviour when the container resizes without a size update.
    }, [nodes, size.height, size.width, viewport.k, viewport.x, viewport.y]);

    const visibleNodes = useMemo(
        () => nodes.filter((node) => node.position.x + node.width > viewBounds.left && node.position.x < viewBounds.right && node.position.y + node.height > viewBounds.top && node.position.y < viewBounds.bottom),
        [nodes, viewBounds],
    );

    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);

    // Connections are culled like nodes; a cubic curve stays inside its control-point hull, so endpoint bounds widened by the curvature is a safe test.
    const visibleConnections = useMemo(
        () =>
            connections.flatMap((connection) => {
                const from = nodeById.get(connection.fromNodeId);
                const to = nodeById.get(connection.toNodeId);
                if (!from || !to) return [];
                const startX = from.position.x + from.width;
                const startY = from.position.y + from.height / 2;
                const endX = to.position.x;
                const endY = to.position.y + to.height / 2;
                const curvature = Math.max(Math.abs(endX - startX) * 0.5, 50);
                const inView =
                    Math.max(startX + curvature, endX) > viewBounds.left && Math.min(startX, endX - curvature) < viewBounds.right && Math.max(startY, endY) > viewBounds.top && Math.min(startY, endY) < viewBounds.bottom;
                return inView ? [{ connection, from, to }] : [];
            }),
        [connections, nodeById, viewBounds],
    );
    // The toolbar follows a single selected node selected by click, creation, marquee, or keyboard.
    // It stays hidden for multi-selection and while isNodeDragging is true.
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const toolbarRoot = (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || (singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null);
    const expandedVideo = toolbarRoot?.type === CanvasNodeType.Video && expandedBatchNodeIds.has(toolbarRoot.id);
    const otherVideos = expandedVideo ? toolbarRoot.metadata?.videos?.filter((v) => v.id !== (toolbarRoot.metadata?.primaryVideoId || toolbarRoot.metadata?.videos?.[0]?.id)) : undefined;
    const toolbarVideo = otherVideos?.find((v) => v.id === toolbarVideoId);
    let toolbarNode = toolbarRoot;
    if (toolbarRoot && otherVideos && toolbarVideo) {
        const offset = expandedVideoOffset(toolbarRoot, otherVideos.indexOf(toolbarVideo));
        toolbarNode = {
            ...toolbarRoot,
            position: { x: toolbarRoot.position.x + offset.x, y: toolbarRoot.position.y + offset.y },
            metadata: { ...toolbarVideo },
        };
    }
    const batch = toolbarRoot?.metadata?.videos;
    const inspectSource = toolbarVideo ?? (batch && batch.length > 1
        ? batch.find((v) => v.id === (toolbarRoot?.metadata?.primaryVideoId || batch[0].id))
        : toolbarRoot?.metadata);
    const inspectSourceRef = useRef(inspectSource);
    const inspection = useRef<{ controller: AbortController; taskId?: string } | null>(null);
    useLayoutEffect(() => {
        inspectSourceRef.current = inspectSource;
        const pending = inspection.current;
        if (pending?.taskId && inspectSource?.videoTaskId && pending.taskId !== inspectSource.videoTaskId) {
            pending.controller.abort();
        }
    }, [inspectSource]);
    useLayoutEffect(() => () => inspection.current?.controller.abort(), [
        toolbarRoot?.id, toolbarVideo?.id, toolbarRoot?.metadata?.primaryVideoId,
    ]);

    const inspectToolbarCard = async (node: CanvasNodeData) => {
        if (inspection.current) return;
        const controller = new AbortController();
        const { signal } = controller;
        const pending = { controller, taskId: inspectSourceRef.current?.videoTaskId };
        inspection.current = pending;
        const key = "canvas-muse-inspect";
        const show = (text: string, cancellable = true) => {
            if (signal.aborted) return;
            void message.loading({ key, duration: 0, content: <span data-node-toolbar="">
                {text}
                {cancellable && <button type="button" className="ml-3 text-blue-500" onClick={() => controller.abort()}>取消等待</button>}
            </span> });
        };
        const cleanup = () => {
            if (inspection.current !== pending) return;
            inspection.current = null;
            message.destroy(key);
        };
        signal.addEventListener("abort", cleanup, { once: true });
        try {
            let source = inspectSourceRef.current;
            if (node.type === CanvasNodeType.Video && !source?.videoTaskId && source?.status === "loading") {
                show("正在创建视频任务，对话就绪后自动打开");
                while (!source?.videoTaskId && source?.status === "loading") {
                    await new Promise((resolve) => setTimeout(resolve, 400));
                    signal.throwIfAborted();
                    source = inspectSourceRef.current;
                }
            }
            if (node.type === CanvasNodeType.Video && !source?.videoTaskId && (!source?.museAccountId || !source.museThreadUrl)) {
                throw new Error("这张视频卡片没有保存对应的 Muse 对话");
            }
            pending.taskId = source?.videoTaskId;
            show("正在查询 Muse 对话…");
            await openMuseInspectWindow(effectiveConfig, {
                taskId: source?.museThreadUrl && source.museAccountId && source.status !== "loading" ? undefined : source?.videoTaskId,
                accountId: source?.museAccountId,
                threadUrl: source?.museThreadUrl,
            }, {
                signal,
                onProgress: (progress) => show(`正在等待 Muse 创建对话${progress ? `（${progress}%）` : ""}，就绪后自动打开`),
                onOpening: () => show("正在打开 Muse 窗口…", false),
            });
            if (!signal.aborted) message.success("已打开 Muse 窗口，可直接查看实时生成进度与对话");
        } catch (err) {
            if (!signal.aborted) message.error(err instanceof Error ? err.message : "打开 Muse 窗口失败");
        } finally {
            cleanup();
        }
    };
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const contextMenuNode = contextMenu?.type === "node" ? nodeById.get(contextMenu.nodeId) || null : null;
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const isPreviewVideo = previewNode?.type === CanvasNodeType.Video;
    const previewBatchImages = useMemo(() => {
        if (isPreviewVideo) return (previewNode?.metadata?.videos || []).filter((video) => Boolean(video.content));
        return (previewNode?.metadata?.images || []).filter((image) => Boolean(image.content));
    }, [isPreviewVideo, previewNode]);
    const previewBatchIndex = useMemo(() => {
        if (!previewBatchImages.length) return -1;
        const primaryId = isPreviewVideo ? previewNode?.metadata?.primaryVideoId : previewNode?.metadata?.primaryImageId;
        const targetId = previewImageId || primaryId || previewBatchImages[0]?.id;
        const idx = previewBatchImages.findIndex((item) => item.id === targetId);
        return idx >= 0 ? idx : 0;
    }, [isPreviewVideo, previewBatchImages, previewImageId, previewNode]);
    const previewContent = previewBatchImages.length > 0 ? previewBatchImages[previewBatchIndex]?.content : previewImageId ? (isPreviewVideo ? previewNode?.metadata?.videos : previewNode?.metadata?.images)?.find((item) => item.id === previewImageId)?.content : previewNode?.metadata?.content;
    const [previewZoom, setPreviewZoom] = useState(1);
    const [previewPan, setPreviewPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
    const previewDragRef = useRef<{ active: boolean; startX: number; startY: number; originX: number; originY: number }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });
    const previewVideoRef = useRef<HTMLVideoElement | null>(null);
    useEffect(() => {
        if (!previewNodeId) {
            previewVideoRef.current?.pause();
            return;
        }
        containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]").forEach((el) => {
            if (!el.paused) el.pause();
        });
    }, [previewNodeId]);
    useEffect(() => {
        if (!expandedBatchNodeIds.size) return;
        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-batch-root='true'], [data-node-toolbar], .ant-modal-wrap, [data-muse-chat-window='true']")) return;
            setToolbarVideoId(null);
            setExpandedBatchNodeIds(new Set());
        };
        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [expandedBatchNodeIds.size]);
    useEffect(() => {
        setPreviewZoom(1);
        setPreviewPan({ x: 0, y: 0 });
    }, [previewNodeId, previewImageId, previewContent]);
    const stepPreviewImage = useCallback(
        (delta: number) => {
            if (previewBatchImages.length <= 1) return;
            const nextIdx = (previewBatchIndex + delta + previewBatchImages.length) % previewBatchImages.length;
            const nextImg = previewBatchImages[nextIdx];
            if (nextImg) setPreviewImageId(nextImg.id);
        },
        [previewBatchImages, previewBatchIndex],
    );
    useEffect(() => {
        if (!previewNodeId || previewBatchImages.length <= 1) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "ArrowLeft") {
                event.preventDefault();
                stepPreviewImage(-1);
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                stepPreviewImage(1);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [previewNodeId, previewBatchImages.length, stepPreviewImage]);
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const selectedNodes = useMemo(() => nodes.filter((node) => selectedNodeIds.has(node.id)), [nodes, selectedNodeIds]);
    const canGroupSelection = canGroupSelectedNodes(selectedNodeIds, nodes);
    const canUngroupSelection = canUngroupSelectedNodes(selectedNodeIds, nodes);
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const groupChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        nodes.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId) map.set(groupId, (map.get(groupId) || 0) + 1);
        });
        return map;
    }, [nodes]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        const addNode = (nodeId: string) => {
            nodeIds.add(nodeId);
            if (nodeById.get(nodeId)?.type === CanvasNodeType.Group) nodes.forEach((node) => node.metadata?.groupId === nodeId && nodeIds.add(node.id));
        };
        addNode(activeNodeId);
        connections.forEach((connection) => {
            if (connection.fromNodeId !== activeNodeId && connection.toNodeId !== activeNodeId) return;
            connectionIds.add(connection.id);
            addNode(connection.fromNodeId);
            addNode(connection.toNodeId);
        });

        return { nodeIds, connectionIds };
    }, [activeNodeId, connections, nodeById, nodes]);

    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        nodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, nodes, connections));
        });
        return map;
    }, [connections, nodes]);
    const mentionReferencesByNodeId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
        nodes.forEach((node) => map.set(node.id, buildNodeMentionReferences(node, nodes, connections)));
        return map;
    }, [connections, nodes]);
    const connectedNodesByNodeId = useMemo(() => {
        const map = new Map<string, CanvasNodeData[]>();
        connections.forEach((connection) => {
            const source = nodeById.get(connection.fromNodeId);
            if (!source) return;
            const connected = map.get(connection.toNodeId);
            if (connected) connected.push(source);
            else map.set(connection.toNodeId, [source]);
        });
        return map;
    }, [connections, nodeById]);
    const referenceConnectedNodeIds = useMemo(() => new Set([referencePickerNodeId, ...(referencePickerNodeId ? connectedNodesByNodeId.get(referencePickerNodeId)?.flatMap((node) => node.type === CanvasNodeType.Group ? [node.id, ...getGroupResourceNodes(node.id, nodes).map((child) => child.id)] : [node.id]) || [] : [])].filter((id): id is string => Boolean(id))), [connectedNodesByNodeId, nodes, referencePickerNodeId]);
    const { applyAgentOps } = useAgentBridge({
        projectId,
        title: currentProject?.title,
        nodes,
        connections,
        selectedNodeIds,
        viewport,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        viewportRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionId,
        setViewport,
        setContextMenu,
    });

    const { pluginHost, renderPluginPanel, buildNodeToolbarItems } = usePluginHost({
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        applyAgentOps,
    });
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const spec = getNodeSpec(type);
            const definition = getNodeDefinition(type);
            // Display-only plugin nodes with hidePanel do not open a panel; custom Panels require autoOpenPanel on creation.
            // Plugin nodes declaring useBuiltinPanel open the built-in generation panel on creation, like image nodes.
            // Built-in image, video, and config nodes retain their existing open-on-create behavior.
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group;

            let targetPosition: Position;
            let autoBlankRect: { x: number; y: number; width: number; height: number } | null = null;
            if (position) {
                targetPosition = position;
            } else {
                const blank = findBlankCanvasRect(
                    nodesRef.current,
                    spec.width,
                    spec.height,
                    getCanvasCenter(),
                    wantsPanel ? undefined : { padBottom: 140 },
                );
                targetPosition = { x: blank.x + spec.width / 2, y: blank.y + spec.height / 2 };
                autoBlankRect = { x: blank.x, y: blank.y, width: spec.width, height: spec.height };
            }

            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                      }
                    : undefined;
            const newNode = createCanvasNode(type, targetPosition, configMetadata);

            nodesRef.current = [...nodesRef.current, newNode];
            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (wantsPanel) setDialogNodeId(newNode.id);
            if (autoBlankRect) panViewportToRect(autoBlankRect, wantsPanel);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, getCanvasCenter, panViewportToRect],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const allIds = new Set(ids);
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id));
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId)) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    return node;
                });
            });
            setConnections((prev) => prev.filter((conn) => !allIds.has(conn.fromNodeId) && !allIds.has(conn.toNodeId)));
            setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setReferencePickerNodeId((current) => (current && allIds.has(current) ? null : current));
            setExpandedBatchNodeIds((current) => new Set([...current].filter((nodeId) => !allIds.has(nodeId))));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
            cleanupCanvasFiles({ projectId, nodes: nodesRef.current.filter((node) => !allIds.has(node.id)), chatSessions });
        },
        [chatSessions, cleanupCanvasFiles, projectId],
    );

    const groupSelection = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        const members = collectGroupMemberNodes(selectedIds, nodesRef.current);
        if (members.length < 2) return;
        const rect = getGroupWrapRect(members);
        const created = createCanvasNode(CanvasNodeType.Group, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
        const result = applyGroupSelection(selectedIds, nodesRef.current, connectionsRef.current, { ...created, position: { x: rect.x, y: rect.y }, width: rect.width, height: rect.height });
        if (!result) return;
        setNodes(result.nodes);
        setConnections(result.connections);
        setSelectedNodeIds(new Set(result.selectedIds));
        setSelectedConnectionId(null);
        setToolbarNodeId(result.selectedIds[0] || null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, []);

    const ungroupSelection = useCallback((ids?: Set<string>) => {
        const result = applyUngroupSelection(ids || selectedNodeIdsRef.current, nodesRef.current, connectionsRef.current);
        if (!result) return;
        setNodes(result.nodes);
        setConnections(result.connections);
        setSelectedNodeIds(new Set(result.selectedIds));
        setSelectedConnectionId(null);
        setToolbarNodeId(result.selectedIds.length === 1 ? result.selectedIds[0] : null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, []);

    const deleteConnection = useCallback((connectionId: string) => {
        setConnections((prev) => prev.filter((conn) => conn.id !== connectionId));
        setSelectedConnectionId((current) => (current === connectionId ? null : current));
        setContextMenu((current) => (current?.type === "connection" && current.connectionId === connectionId ? null : current));
    }, []);

    const disconnectNodeReference = useCallback((fromNodeId: string, toNodeId: string) => {
        setConnections((prev) => prev.filter((connection) => connection.fromNodeId !== fromNodeId || connection.toNodeId !== toNodeId));
    }, []);

    const startNodeReferenceSelection = useCallback((nodeId: string) => {
        setReferencePickerNodeId(nodeId);
        setSelectedNodeIds(new Set([nodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, []);

    const exitNodeReferenceSelection = useCallback(() => {
        if (!referencePickerNodeId) return;
        setSelectedNodeIds(new Set([referencePickerNodeId]));
        setDialogNodeId(referencePickerNodeId);
        setReferencePickerNodeId(null);
    }, [referencePickerNodeId]);

    const selectNodeReference = useCallback((fromNodeId: string) => {
        if (!referencePickerNodeId || referenceConnectedNodeIds.has(fromNodeId)) return;
        const source = nodesRef.current.find((node) => node.id === fromNodeId);
        if (!source || !isCanvasReferenceNode(source, nodesRef.current)) return;
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId, toNodeId: referencePickerNodeId }]);
    }, [referenceConnectedNodeIds, referencePickerNodeId]);

    useEffect(() => {
        if (!referencePickerNodeId) return;
        const exit = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitNodeReferenceSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitNodeReferenceSelection, referencePickerNodeId]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const clearCanvas = useCallback(() => {
        setNodes([]);
        setConnections([]);
        setInfoNodeId(null);
        setCropNodeId(null);
        setMaskEditNodeId(null);
        setAngleNodeId(null);
        setPreviewNodeId(null);
        setRunningNodeId(null);
        deselectCanvas();
        setClearConfirmOpen(false);
        cleanupCanvasFiles({ projectId, nodes: [], chatSessions: [] });
    }, [cleanupCanvasFiles, deselectCanvas, projectId]);

    const duplicateNode = useCallback((nodeId: string) => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position: { x: source.position.x + 36, y: source.position.y + 36 },
        };
        const referenceConnections = connectionsRef.current.filter((connection) => connection.toNodeId === nodeId).map((connection) => ({ ...connection, id: nanoid(), toNodeId: id }));

        setNodes((prev) => [...prev, next]);
        setConnections((prev) => [...prev, ...referenceConnections]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, []);

    const copySelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            }));

        if (!copiedNodes.length) return;

        clipboardRef.current = {
            nodes: copiedNodes,
            connections: connectionsRef.current.filter((connection) => selectedIds.has(connection.toNodeId)).map((connection) => ({ ...connection })),
        };
    }, []);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const center = getCanvasCenter();
        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            return { ...node, metadata: { ...node.metadata, groupId: idMap.get(groupId) } };
        });

        const nextConnections = clipboard.connections.flatMap((connection, index) => {
            const toNodeId = idMap.get(connection.toNodeId);
            if (!toNodeId) return [];
            return [
                {
                    ...connection,
                    id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                    fromNodeId: idMap.get(connection.fromNodeId) ?? connection.fromNodeId,
                    toNodeId,
                },
            ];
        });

        setNodes((prev) => [...prev, ...pastedNodes]);
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [getCanvasCenter]);

    const resetViewport = useCallback(() => {
        setViewport({ x: size.width / 2, y: size.height / 2, k: 1 });
        setContextMenu(null);
    }, [size.height, size.width]);

    const focusNode = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            setHoverPreviewNodeId(null);
            const target = focusViewportForNode(node, size, measureFocusFrame(containerRef.current, nodeId));
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setContextMenu(null);

            if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
            const start = { ...viewportRef.current };
            const duration = 450;
            const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
            let startTime: number | null = null;
            const step = (now: number) => {
                if (startTime === null) startTime = now;
                const progress = Math.min((now - startTime) / duration, 1);
                const t = easeOutCubic(progress);
                setViewport({ x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t, k: start.k + (target.k - start.k) * t });
                focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            focusAnimRef.current = requestAnimationFrame(step);
        },
        [size.height, size.width],
    );

    const focusNodeRef = useRef(focusNode);
    useEffect(() => {
        focusNodeRef.current = focusNode;
    }, [focusNode]);

    const focusSelectedNode = useCallback(() => {
        const nodeId = selectedNodeIdsRef.current.values().next().value;
        if (nodeId) focusNode(nodeId);
    }, [focusNode]);

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    const setZoomScale = useCallback(
        (scale: number) => {
            const nextScale = Math.min(Math.max(scale, 0.05), 5);
            setViewport((prev) => ({
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            }));
            setContextMenu(null);
        },
        [size.height, size.width],
    );

    const applyHistory = useCallback((entry: CanvasHistoryEntry) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        }
        applyingHistoryRef.current = true;
        setNodes(entry.nodes);
        setConnections(entry.connections);
        setChatSessions(entry.chatSessions);
        setActiveChatId(entry.activeChatId);
        setBackgroundMode(entry.backgroundMode);
        setShowImageInfo(entry.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setTimeout(() => {
            lastHistoryRef.current = entry;
            applyingHistoryRef.current = false;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, []);

    const undoCanvas = useCallback(() => {
        const previous = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!previous || !current) return;
        historyRef.current.future.push(current);
        applyHistory(previous);
    }, [applyHistory]);

    const redoCanvas = useCallback(() => {
        const next = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!next || !current) return;
        historyRef.current.past.push(current);
        applyHistory(next);
    }, [applyHistory]);

    const createAndOpenProject = useCallback(() => {
        const id = createProject(t("canvas.defaultTitle", { count: useCanvasStore.getState().projects.length + 1 }));
        navigate(`/canvas/${id}`);
    }, [createProject, navigate, t]);

    const deleteCurrentProject = useCallback(() => {
        deleteProjects([projectId]);
        cleanupAssetImages();
        navigate("/canvas");
    }, [cleanupAssetImages, deleteProjects, navigate, projectId]);

    const exportCurrentProject = useCallback(async () => {
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        const hide = message.loading(t("canvas.projectPage.exporting"), 0);
        try {
            await exportCanvasProjects([project], project.title || t("canvas.title"));
            message.success(t("canvas.projectPage.exported"));
        } catch (error) {
            console.error(error);
            message.error(t("canvas.sidePanel.exportFailed"));
        } finally {
            hide();
        }
    }, [message, projectId, t]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setHoveredNodeId(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            setExpandedBatchNodeIds((current) => (current.size ? new Set() : current));
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            if (event.button !== 0) return;

            const world = screenToCanvas(event.clientX, event.clientY);
            const nextSelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive: event.shiftKey,
                initialSelectedNodeIds: event.shiftKey ? Array.from(selectedNodeIdsRef.current) : [],
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!event.shiftKey) {
                setSelectedNodeIds(new Set());
            }

            setSelectedConnectionId(null);
        },
        [cancelPendingConnectionCreate, screenToCanvas],
    );

    // Selection-only logic shared by the bubbling drag entry point and outer capture handler.
    // Returns the single target ID after the click, or null for multi-selection or deselection, to sync the toolbar.
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        const nextSelected = new Set(selectedNodeIdsRef.current);
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, []);

    // Capture-phase selection lets any inner element, including textarea or iframe, select the node and show its toolbar.
    // It only selects; body onMouseDown still starts dragging, so text selection inside editors does not drag the node.
    // Cache the capture result for the following bubbling drag handler to avoid applying shift-selection twice.
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            setContextMenu(null);
            setHoveredNodeId(null);
            setSelectedConnectionId(null);
            setExpandedBatchNodeIds((current) => (current.size && (!current.has(nodeId) || current.size > 1) ? new Set(current.has(nodeId) ? [nodeId] : []) : current));
            const slot = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-video-slot]") : null;
            setToolbarVideoId(slot?.dataset.videoSlot || null);
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.stopPropagation();
        // Capture already selected the node; this only starts dragging, with a fallback selection if capture did not run.
        const currentNodes = nodesRef.current;
        const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
        pendingSelectionRef.current = null;
        const dragIds = new Set(nextSelected);
        currentNodes.forEach((node) => {
            if (!nextSelected.has(node.id)) return;
            if (node.type === CanvasNodeType.Group) {
                currentNodes.forEach((child) => {
                    if (child.metadata?.groupId === node.id) dragIds.add(child.id);
                });
            }
        });
        const initialSelectedNodes = new Map(currentNodes.filter((node) => dragIds.has(node.id)).map((node): [string, { x: number; y: number }] => [node.id, { x: node.position.x, y: node.position.y }]));
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            startX: event.clientX,
            startY: event.clientY,
            initialSelectedNodes,
            movedIds: new Set(initialSelectedNodes.keys()),
        };
        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        setIsNodeDragging(true);
    }, []);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (!dragRef.current.isDraggingNode) return;

        const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.size === 1;
        const clickedNodeId = dragRef.current.initialSelectedNodes.keys().next().value;
        const currentViewport = viewportRef.current;
        const dx = clientX == null ? 0 : (clientX - dragRef.current.startX) / currentViewport.k;
        const dy = clientY == null ? 0 : (clientY - dragRef.current.startY) / currentViewport.k;
        const initialPositions = dragRef.current.initialSelectedNodes;
        const movedIds = dragRef.current.movedIds;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        setIsNodeDragging(false);
        setDropTargetGroupId(null);
        if (dragRef.current.hasMoved && clientX != null && clientY != null) {
            setNodes((prev) => {
                const moved = prev.map((node) => {
                    const initial = initialPositions.get(node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetGroup = findGroupDropTarget(movedIds, moved);
                if (targetGroup) return snapNodesIntoGroup(movedIds, moved, targetGroup);
                return moved.map((node) => {
                    if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
                    const groupId = findContainingGroupId(node, moved);
                    if (node.metadata?.groupId === groupId) return node;
                    return { ...node, metadata: { ...node.metadata, groupId } };
                });
            });
        }

        dragRef.current.isDraggingNode = false;
        dragRef.current.hasMoved = false;
        dragRef.current.initialSelectedNodes = new Map();
        dragRef.current.movedIds = new Set();
        if (wasClick && clickedNodeId) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
            if (clickedDefinition?.hidePanel) {
                // Clicking a display-only plugin node selects it without opening a lower panel.
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedNode?.type !== CanvasNodeType.Group) {
                setDialogNodeId(clickedNodeId);
                if (useConfigStore.getState().config.autoFocusOnSelect) {
                    // Wait for the generation panel to render so centering accounts for it.
                    requestAnimationFrame(() => focusNodeRef.current(clickedNodeId));
                }
            }
        }
    }, []);

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            const currentViewport = viewportRef.current;

            if (dragRef.current.isDraggingNode) {
                const dx = (event.clientX - dragRef.current.startX) / currentViewport.k;
                const dy = (event.clientY - dragRef.current.startY) / currentViewport.k;
                const initialPositions = dragRef.current.initialSelectedNodes;
                const movedIds = dragRef.current.movedIds;
                if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) {
                    dragRef.current.hasMoved = true;
                }

                // Drop-target detection and node updates both run once per frame; mousemove can fire far more often than the display refreshes.
                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    const previewNodes = nodesRef.current.map((node) => {
                        const initial = initialPositions.get(node.id);
                        return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                    });
                    setDropTargetGroupId(findGroupDropTarget(movedIds, previewNodes)?.id || null);
                    setNodes((prev) =>
                        prev.map((node) => {
                            const initial = initialPositions.get(node.id);
                            return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                        }),
                    );
                    rafRef.current = null;
                });
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, connectingParamsRef.current);
                connectionTargetNodeIdRef.current = dropTarget.nodeId;
                setConnectionTargetNodeId(dropTarget.nodeId);
                setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            }
        },
        [finishNodeDrag, getConnectionDropTarget, screenToCanvas],
    );

    const handleGlobalPointerMove = useCallback(
        (event: PointerEvent) => {
            const currentSelection = selectionBoxRef.current;
            if (!currentSelection) return;

            if (event.buttons === 0) {
                selectionBoxRef.current = null;
                setSelectionBox(null);
                return;
            }

            const world = screenToCanvas(event.clientX, event.clientY);
            const rectX = Math.min(currentSelection.startWorldX, world.x);
            const rectY = Math.min(currentSelection.startWorldY, world.y);
            const rectW = Math.abs(world.x - currentSelection.startWorldX);
            const rectH = Math.abs(world.y - currentSelection.startWorldY);
            const nextSelected = new Set<string>(currentSelection.additive ? currentSelection.initialSelectedNodeIds : []);

            nodesRef.current
                .forEach((node) => {
                    const intersects = rectX < node.position.x + node.width && rectX + rectW > node.position.x && rectY < node.position.y + node.height && rectY + rectH > node.position.y;

                    if (intersects) nextSelected.add(node.id);
                });

            const nextSelectionBox = { ...currentSelection, currentWorldX: world.x, currentWorldY: world.y };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            setSelectedNodeIds(nextSelected);
        },
        [screenToCanvas],
    );

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);

            selectionBoxRef.current = null;
            setSelectionBox(null);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    setMouseWorld(screenToCanvas(event.clientX, event.clientY));
                    setPendingConnectionCreate({ connection: currentConnection, position: screenToCanvas(event.clientX, event.clientY) });
                }
            }
        },
        [connectNodes, finishNodeDrag, getConnectionDropTarget, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const handlePointerUp = (event: PointerEvent) => finishNodeDrag(event.clientX, event.clientY);
        const cancelNodeDrag = () => finishNodeDrag();
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancelNodeDrag);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancelNodeDrag);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
        };
    }, [finishNodeDrag, handleGlobalMouseMove, handleGlobalMouseUp, handleGlobalPointerMove]);

    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        const image = await uploadImage(file);
        const size = fitNodeSize(image.width, image.height);
        const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const newNode: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: file.name,
            position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
            width: size.width,
            height: size.height,
            metadata: imageMetadata(image),
        };

        setNodes((prev) => [...prev, newNode]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Video,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: videoMetadata(video),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio");
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Audio,
                title: file.name,
                position: { x: position.x - spec.width / 2, y: position.y - spec.height / 2 },
                width: spec.width,
                height: spec.height,
                metadata: audioMetadata(audio),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, []);

    const createTextNodeFromClipboard = useCallback(
        (text: string) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const node = {
                ...createCanvasNode(CanvasNodeType.Text, getCanvasCenter(), { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || t("canvas.projectPage.clipboardText"),
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [getCanvasCenter, t],
    );

    const pasteSystemClipboard = useCallback(async () => {
        if (!navigator.clipboard) return;

        const items = await navigator.clipboard.read();
        const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
        if (imageItem) {
            const imageType = imageItem.types.find((type) => type.startsWith("image/"));
            if (!imageType) return;
            const blob = await imageItem.getType(imageType);
            const file = new File([blob], "clipboard-image.png", { type: imageType });
            void createImageFileNode(file, getCanvasCenter());
            message.success(t("canvas.projectPage.clipboardImageAdded"));
            return;
        }

        const text = await navigator.clipboard.readText();
        if (createTextNodeFromClipboard(text)) message.success(t("canvas.projectPage.clipboardTextAdded"));
    }, [createImageFileNode, createTextNodeFromClipboard, getCanvasCenter, message, t]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) return;

            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;

            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "g") {
                if (event.shiftKey) {
                    if (canUngroupSelectedNodes(selectedNodeIdsRef.current, nodesRef.current)) {
                        event.preventDefault();
                        ungroupSelection();
                    }
                    return;
                }
                if (canGroupSelectedNodes(selectedNodeIdsRef.current, nodesRef.current)) {
                    event.preventDefault();
                    groupSelection();
                }
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "c") {
                event.preventDefault();
                copySelectedNodes();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "v") {
                event.preventDefault();
                if (!pasteCopiedNodes()) void pasteSystemClipboard();
                return;
            }

            if (event.key === "Delete" || event.key === "Backspace") {
                if (selectedNodeIdsRef.current.size) {
                    event.preventDefault();
                    deleteNodes(new Set(selectedNodeIdsRef.current));
                } else if (selectedConnectionId) {
                    event.preventDefault();
                    deleteConnection(selectedConnectionId);
                }
            }

            if (event.key === "Escape") {
                setSelectedNodeIds(new Set());
                setSelectedConnectionId(null);
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setToolbarNodeId(null);
                setDialogNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        window.addEventListener("keydown", handleKeyDown);
        return () => window.removeEventListener("keydown", handleKeyDown);
    }, [copySelectedNodes, deleteConnection, deleteNodes, groupSelection, pasteCopiedNodes, pasteSystemClipboard, redoCanvas, selectedConnectionId, setConnecting, undoCanvas, ungroupSelection]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            event.stopPropagation();
            setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionId(null);
        },
        [screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, width, height, position: position || node.position } : node)));
    }, []);

    const handleNodeResizeStart = useCallback(() => {
        setIsNodeResizing(true);
    }, []);
    const handleNodeResizeEnd = useCallback(() => setIsNodeResizing(false), []);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((prev) =>
            prev.map((node) =>
                node.id === nodeId
                    ? { ...node, metadata: { ...node.metadata, content, texts: node.metadata?.texts?.map((text) => (text.id === node.metadata?.primaryTextId ? { ...text, content } : text)) } }
                    : node,
            ),
        );
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, []);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        setToolbarVideoId(null);
        setExpandedBatchNodeIds((current) => {
            const next = new Set(current);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
        });
    }, []);

    const setBatchPrimary = useCallback((nodeId: string, itemId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                if (node.type === CanvasNodeType.Text) {
                    const text = node.metadata?.texts?.find((item) => item.id === itemId);
                    return text?.content ? { ...node, metadata: { ...node.metadata, content: text.content, primaryTextId: text.id } } : node;
                }
                if (node.type === CanvasNodeType.Video) {
                    const video = node.metadata?.videos?.find((item) => item.id === itemId);
                    if (!video?.content) return node;
                    const size = fitNodeSize(video.naturalWidth || node.width, video.naturalHeight || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    return {
                        ...node,
                        position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                        ...size,
                        metadata: {
                            ...node.metadata,
                            content: video.content,
                            storageKey: video.storageKey,
                            naturalWidth: video.naturalWidth,
                            naturalHeight: video.naturalHeight,
                            bytes: video.bytes,
                            mimeType: video.mimeType,
                            primaryVideoId: video.id,
                            videoTaskId: video.videoTaskId,
                            museAccountId: video.museAccountId,
                            museThreadUrl: video.museThreadUrl,
                        },
                    };
                }
                const image = node.metadata?.images?.find((item) => item.id === itemId);
                if (!image?.content) return node;
                const edge = Math.max(node.width, node.height);
                const size = node.metadata?.freeResize ? { width: node.width, height: node.height } : fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
                return {
                    ...node,
                    position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                    ...size,
                    metadata: {
                        ...node.metadata,
                        content: image.content,
                        storageKey: image.storageKey,
                        naturalWidth: image.naturalWidth,
                        naturalHeight: image.naturalHeight,
                        bytes: image.bytes,
                        mimeType: image.mimeType,
                        primaryImageId: image.id,
                    },
                };
            }),
        );
    }, []);

    const duplicateBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        if (node.type === CanvasNodeType.Video) {
            const video = node.metadata?.videos?.find((item) => item.id === imageId);
            if (!video?.content) return;
            const id = nanoid();
            const size = fitNodeSize(video.naturalWidth || node.width, video.naturalHeight || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
            const copy: CanvasNodeData = {
                id,
                type: CanvasNodeType.Video,
                title: node.title,
                position: { x: node.position.x + node.width * 2 + 96, y: node.position.y + node.height / 2 - size.height / 2 },
                ...size,
                metadata: {
                    content: video.content,
                    storageKey: video.storageKey,
                    naturalWidth: video.naturalWidth,
                    naturalHeight: video.naturalHeight,
                    bytes: video.bytes,
                    mimeType: video.mimeType,
                    status: NODE_STATUS_SUCCESS,
                    prompt: node.metadata?.prompt,
                    negativePrompt: node.metadata?.negativePrompt,
                    model: node.metadata?.model,
                    size: node.metadata?.size,
                    seconds: node.metadata?.seconds,
                    vquality: node.metadata?.vquality,
                    fps: node.metadata?.fps,
                    videoMode: node.metadata?.videoMode,
                    continuityMode: node.metadata?.continuityMode,
                    references: node.metadata?.references,
                },
            };
            setNodes((prev) => [...prev, copy]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
            return;
        }
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        const id = nanoid();
        const edge = Math.max(node.width, node.height);
        const size = fitNodeSize(image.naturalWidth, image.naturalHeight, edge, edge);
        const copy: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: node.title,
            position: { x: node.position.x + node.width * 2 + 96, y: node.position.y + node.height / 2 - size.height / 2 },
            ...size,
            metadata: {
                content: image.content,
                storageKey: image.storageKey,
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                bytes: image.bytes,
                mimeType: image.mimeType,
                status: NODE_STATUS_SUCCESS,
                prompt: node.metadata?.prompt,
                generationType: node.metadata?.generationType,
                model: node.metadata?.model,
                size: node.metadata?.size,
                quality: node.metadata?.quality,
                background: node.metadata?.background,
                references: node.metadata?.references,
            },
        };
        setNodes((prev) => [...prev, copy]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, []);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt } } : node)));
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
    }, []);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if ((node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) || !node.metadata?.content) return;
        saveAs(node.metadata.content, `canvas-${node.type}-${node.id}.${node.type === CanvasNodeType.Video ? "mp4" : node.type === CanvasNodeType.Audio ? audioExtension(node.metadata.mimeType) : imageExtension(node.metadata.content)}`);
    }, []);

    const downloadBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        if (node.type === CanvasNodeType.Video) {
            const video = node.metadata?.videos?.find((item) => item.id === imageId);
            if (!video?.content) return;
            saveAs(video.content, `canvas-video-${node.id}-${video.id}.mp4`);
            return;
        }
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content) return;
        saveAs(image.content, `canvas-image-${node.id}-${image.id}.${imageExtension(image.content)}`);
    }, []);

    const captureVideoNodeFrame = useCallback(
        async (nodeId: string, position: VideoFramePosition) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const video = containerRef.current ? Array.from(containerRef.current.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]")).find((item) => item.dataset.canvasVideo === nodeId) : undefined;
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content || (position !== "last" && !video)) return message.error(t("canvas.videoFrames.failed"));
            try {
                const image = await uploadImage(await captureVideoFrame(node.metadata.content, position, video?.currentTime ?? 0));
                const size = fitNodeSize(image.width, image.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const id = nanoid();
                const x = node.position.x + node.width + 96;
                let y = node.position.y + node.height / 2 - size.height / 2;
                while (nodesRef.current.some((item) => item.id !== node.id && item.position.x < x + size.width && item.position.x + item.width > x && item.position.y < y + size.height && item.position.y + item.height > y)) y += size.height + 24;
                const child: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: t(`canvas.videoFrames.${position}Title`, { name: node.title || t("assets.kinds.video") }),
                    position: { x, y },
                    ...size,
                    metadata: imageMetadata(image),
                };
                const downstreamVideoIds =
                    position === "last"
                        ? connectionsRef.current
                              .filter((conn) => conn.fromNodeId === node.id)
                              .map((conn) => conn.toNodeId)
                              .filter((toId) => nodesRef.current.some((item) => item.id === toId && item.type === CanvasNodeType.Video))
                        : [];
                setNodes((prev) => [...prev, child]);
                setConnections((prev) => [
                    ...prev,
                    { id: nanoid(), fromNodeId: node.id, toNodeId: id },
                    ...downstreamVideoIds.map((toId) => ({ id: nanoid(), fromNodeId: id, toNodeId: toId })),
                ]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                setDialogNodeId(id);
                message.success(downstreamVideoIds.length > 0 ? "已抽取尾帧并自动连接到下一段分镜" : t("canvas.videoFrames.captured"));
            } catch {
                message.error(t("canvas.videoFrames.failed"));
            }
        },
        [message, t],
    );

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
            const dataUrl = node.metadata.storageKey ? "" : node.metadata.content;
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            message.success(t("common.addedToAssets"));
        },
        [addAsset, message, t],
    );

    const createImageReversePromptNodes = useCallback(
        (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                message.warning(t("canvas.projectPage.emptyReverse"));
                return;
            }

            const gap = 96;
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const configSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const centerY = node.position.y + node.height / 2;
            const textNode = {
                ...createCanvasNode(CanvasNodeType.Text, { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY }, { content: t("canvas.projectPage.reversePreset"), prompt: t("canvas.projectPage.reversePreset"), status: NODE_STATUS_SUCCESS, fontSize: 14 }),
                title: t("canvas.projectPage.reverseTitle"),
            };
            const configNode = {
                ...createCanvasNode(
                    CanvasNodeType.Config,
                    { x: textNode.position.x + textNode.width + gap + configSpec.width / 2, y: centerY },
                    {
                        generationMode: "text",
                        model: effectiveConfig.textModel || effectiveConfig.model || defaultConfig.textModel,
                        count: 1,
                        composerContent: t("canvas.reverseComposer", { imageId: node.id, textId: textNode.id }),
                    },
                ),
                title: t("canvas.projectPage.reverseConfigTitle"),
            };

            setNodes((prev) => [...prev, textNode, configNode]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: configNode.id }, { id: nanoid(), fromNodeId: textNode.id, toNodeId: configNode.id }]);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
            setContextMenu(null);
        },
        [effectiveConfig.model, effectiveConfig.textModel, message, t],
    );

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        if (!node.metadata?.content) return;
        const cropped = await cropDataUrl(node.metadata.content, crop);
        const image = await uploadImage(cropped);
        const width = Math.min(node.width, Math.max(220, image.width));
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Cropped Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width,
            height: width * (image.height / image.width),
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
        setCropNodeId(null);
    }, []);

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (!node.metadata?.content) return;
            setSplitNodeId(null);
            const pieces = await splitDataUrl(node.metadata.content, params);
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl);
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: t("canvas.projectPage.splitTitle", { name: node.title || t("assets.kinds.image"), row: piece.row + 1, column: piece.column + 1 }),
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => [...prev, ...childNodes]);
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            message.success(t("canvas.projectPage.splitSuccess", { count: childNodes.length }));
        },
        [message, t],
    );

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
            if (payload.generate && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = t("canvas.projectPage.maskPrompt", { source: imageReferenceLabel(0), mask: imageReferenceLabel(1), prompt: userPrompt });
            setMaskEditNodeId(null);
            const maskImage = await uploadImage(payload.maskDataUrl);
            const maskNodeId = nanoid();
            const childId = nanoid();
            const source = { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey };
            const maskSource = { id: maskNodeId, name: "mask.png", type: maskImage.mimeType || "image/png", dataUrl: maskImage.url, storageKey: maskImage.storageKey };
            const references = [source, maskSource];
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, references);
            const childMetadata = payload.generate ? { prompt, status: NODE_STATUS_LOADING, ...generationMetadata } : { prompt };
            setNodes((prev) => [
                ...prev,
                {
                    id: maskNodeId,
                    type: CanvasNodeType.Image,
                    title: t("canvas.projectPage.maskNodeTitle"),
                    position: { x: node.position.x, y: node.position.y + node.height + 96 },
                    width: node.width,
                    height: node.height,
                    metadata: imageMetadata(maskImage),
                },
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: node.width,
                    height: node.height,
                    metadata: childMetadata,
                },
            ]);
            setConnections((prev) => [
                ...prev,
                { id: nanoid(), fromNodeId: node.id, toNodeId: childId },
                { id: nanoid(), fromNodeId: maskNodeId, toNodeId: childId },
            ]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            if (!payload.generate) return;
            setRunningNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const image = await requestEdit(generationConfig, prompt, references, { signal: controller.signal }).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.maskFailed");
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        if (!node.metadata?.content) return;
        setUpscaleNodeId(null);
        const upscaled = await upscaleDataUrl(node.metadata.content, params);
        const image = await uploadImage(upscaled);
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Upscaled Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, []);

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const title = buildAngleLabel(params);
            const prompt = buildAnglePrompt(params);
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [
                { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey },
            ]);
            setAngleNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const image = await requestEdit(
                    generationConfig,
                    prompt,
                    [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }],
                    { signal: controller.signal },
                ).then((items) => items[0]);
                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                const size = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                if (isMuseNeedInputError(error)) {
                    const targetId = childId;
                    const now = new Date().toISOString();
                    setNodes((prev) =>
                        prev.map((node) => {
                            if (node.id !== targetId) return node;
                            const prevHistory = node.metadata?.museChatHistory || [];
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    status: node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                    errorDetails: undefined,
                                    videoTaskId: undefined,
                                    museThreadUrl: error.threadUrl || node.metadata?.museThreadUrl,
                                    museAccountId: error.accountId || node.metadata?.museAccountId,
                                    museReplyText: error.replyText,
                                    museChatHistory: [
                                        ...prevHistory,
                                        {
                                            id: nanoid(),
                                            role: "muse" as const,
                                            text: error.replyText,
                                            ...(error.options?.length ? { options: error.options } : {}),
                                            createdAt: now,
                                        },
                                    ],
                                },
                            };
                        }),
                    );
                    setMuseChatNodeId(targetId);
                    message.info("Muse 返回了选项/确认提示，请在弹窗中选择后继续生成");
                    return;
                }
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, openConfigDialog, startGenerationRequest, t],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        uploadTargetRef.current = { nodeId, position };
        imageInputRef.current?.click();
    }, []);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const files = Array.from(event.target.files || []).filter(
                (f) => f.type.startsWith("image/") || f.type.startsWith("video/") || isAudioFile(f),
            );
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition =
                target?.position ||
                screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
            const STAGGER = 40; // Offset between multiple imported files.

            // When replacing a target node, use the first file as the replacement and create the rest nearby.
            if (target?.nodeId) {
                const [first, ...rest] = files;

                // Replace the target node with the first file.
                if (isAudioFile(first)) {
                    const audio = await uploadMediaFile(first, "audio");
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Audio,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - spec.width / 2, y: node.position.y + node.height / 2 - spec.height / 2 },
                                      width: spec.width,
                                      height: spec.height,
                                      metadata: { ...node.metadata, ...audioMetadata(audio), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else if (first.type.startsWith("video/")) {
                    const video = await uploadMediaFile(first, "video");
                    const nextSize = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Video,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - nextSize.width / 2, y: node.position.y + node.height / 2 - nextSize.height / 2 },
                                      width: nextSize.width,
                                      height: nextSize.height,
                                      metadata: { ...node.metadata, ...videoMetadata(video), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else {
                    const image = await uploadImage(first);
                    const s = fitNodeSize(image.width, image.height);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Image,
                                      title: first.name,
                                      width: s.width,
                                      height: s.height,
                                      metadata: {
                                          ...node.metadata,
                                          ...imageMetadata(image),
                                          errorDetails: undefined,
                                          freeResize: false,
                                          images: undefined,
                                          generationType: undefined,
                                          model: undefined,
                                          size: undefined,
                                          quality: undefined,
                                          count: undefined,
                                          references: undefined,
                                          primaryImageId: undefined,
                                      },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                }

                // Create the remaining files near the target node.
                for (let i = 0; i < rest.length; i++) {
                    const offsetPos = { x: basePosition.x + (i + 1) * STAGGER, y: basePosition.y + (i + 1) * STAGGER };
                    const f = rest[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            } else {
                // Without a replacement target, create all files near the canvas center.
                for (let i = 0; i < files.length; i++) {
                    const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                    const f = files[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas, size.height, size.width],
    );

    const insertAssistantImageRef = useRef<((asset: CanvasAssistantImage, options?: { position?: Position; keepSelection?: boolean }) => Promise<string>) | null>(null);

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            const assetId = event.dataTransfer.getData("text/muse-asset-id");
            if (assetId) {
                const asset = useAssetStore.getState().assets.find((item) => item.id === assetId);
                if (asset) {
                    const dropPos = screenToCanvas(event.clientX, event.clientY);
                    if (asset.kind === "video") {
                        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                        const nextSize = fitNodeSize(asset.data.width || spec.width, asset.data.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                        setNodes((prev) => [
                            ...prev,
                            {
                                id,
                                type: CanvasNodeType.Video,
                                title: asset.title || asset.id,
                                position: { x: dropPos.x - nextSize.width / 2, y: dropPos.y - nextSize.height / 2 },
                                width: nextSize.width,
                                height: nextSize.height,
                                metadata: {
                                    content: asset.data.url,
                                    storageKey: asset.data.storageKey,
                                    status: NODE_STATUS_SUCCESS,
                                    naturalWidth: asset.data.width,
                                    naturalHeight: asset.data.height,
                                },
                            },
                        ]);
                        setSelectedNodeIds(new Set([id]));
                    } else if (asset.kind === "image") {
                        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                        const nextSize = fitNodeSize(asset.data.width || spec.width, asset.data.height || spec.height, spec.width, spec.height);
                        void insertAssistantImageRef.current?.(
                            { id: `asset-${Date.now()}`, prompt: asset.title || asset.id, dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey },
                            { position: { x: dropPos.x - nextSize.width / 2, y: dropPos.y - nextSize.height / 2 } },
                        );
                    }
                    return;
                }
            }

            const files = Array.from(event.dataTransfer.files).filter(
                (item) => item.type.startsWith("image/") || item.type.startsWith("video/") || isAudioFile(item),
            );
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos);
                } else {
                    void createImageFileNode(f, pos);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(currentProject?.title || t("canvas.projectPage.untitledCanvas"));
        setTitleEditing(true);
    }, [currentProject?.title, t]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) renameProject(projectId, nextTitle);
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    const preventCanvasContextMenu = useCallback((event: ReactMouseEvent) => {
        if ((event.target as HTMLElement).closest("[data-node-id]")) return;
        event.preventDefault();
        setContextMenu(null);
    }, []);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const generationConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    const context = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt));
                    const refs = context.referenceImages;
                    const image = refs.length
                        ? await requestEdit({ ...generationConfig, count: "1" }, context.prompt, refs, { signal: controller.signal }).then((items) => items[0])
                        : await requestGeneration({ ...generationConfig, count: "1" }, context.prompt, { signal: controller.signal }).then((items) => items[0]);
                    const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)),
                    );
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
                }
                return;
            }

            setRunningNodeId(nodeId);
            const overwriteExisting = effectiveConfig.nodeRegenerateBehavior === "overwrite";
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
            const editingTextNode = mode === "text" && Boolean(sourceTextContent);
            const upstreamPromptNode = connectionsRef.current
                .filter((c) => c.toNodeId === nodeId)
                .map((c) => nodesRef.current.find((n) => n.id === c.fromNodeId))
                .find((n) => n?.type === CanvasNodeType.Text && (n.metadata?.ecommerceRole === "video_prompt" || n.metadata?.ecommerceRole === "keyframe_prompt"));
            const effectiveInputPrompt =
                upstreamPromptNode && (upstreamPromptNode.metadata?.content || "").trim() === (prompt || "").trim()
                    ? ""
                    : editingTextNode
                      ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt })
                      : prompt;
            const generationContext = await hydrateNodeGenerationContext(
                buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, effectiveInputPrompt),
            );
            const rawNeg = (sourceNode?.metadata?.negativePrompt || "").trim();
            let basePrompt = extractAiPromptForGeneration(generationContext.prompt.trim());
            if (!basePrompt && (generationContext.referenceImages.length > 0 || generationContext.referenceVideos.length > 0 || generationContext.textCount > 0)) {
                basePrompt =
                    mode === "image"
                        ? "请基于已提供的参考图片或视频画面，延续其中的主体人物外貌、服装、场景氛围与光影质感，生成自然、符合意境与逻辑的写实画面。"
                        : mode === "video"
                          ? "请基于已提供的参考图片或视频画面，延续其中的主体人物外貌、服装、场景、光线与整体意境，生成动作自然流畅、符合画面逻辑的写实动态视频。"
                          : mode === "audio"
                            ? "请根据已提供的参考内容意境与氛围，生成匹配的配音或音效。"
                            : "请分析并总结已提供的参考内容，给出符合其意境与逻辑的详细描述与创作建议。";
            }
            const effectivePrompt = rawNeg
                ? `${basePrompt}\n\n[Negative / Avoid]: ${extractAiPromptForGeneration(rawNeg)}`
                : basePrompt;
            const resolvedGenConfig = applyPromptParameters(generationConfig, prompt, mode);
            if (runController.signal.aborted) {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
                return;
            }
            const markSourceStatus = sourceNode?.type !== CanvasNodeType.Image && !editingTextNode;
            if (!effectivePrompt && (mode === "text" || mode === "audio")) {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
                return;
            }
            let pendingChildIds: string[] = [];
            if (markSourceStatus) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...(node.type === CanvasNodeType.Config ? {} : { prompt }), status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));

            try {
                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
                    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
                    const isEmptyImageNode = isImageNode && !sourceNode?.metadata?.content;
                    const downstreamEmptyImage =
                        sourceNode?.type === CanvasNodeType.Text
                            ? nodesRef.current.find(
                                  (n) =>
                                      n.type === CanvasNodeType.Image &&
                                      !n.metadata?.content &&
                                      n.metadata?.status !== NODE_STATUS_LOADING &&
                                      connectionsRef.current.some((c) => c.fromNodeId === nodeId && c.toNodeId === n.id),
                              )
                            : undefined;
                    const reuseImageNode = isImageNode && (overwriteExisting || isEmptyImageNode);
                    const reuseDownstreamImage = Boolean(downstreamEmptyImage);
                    const sourceReference =
                        isImageNode && sourceNode?.metadata?.content && !overwriteExisting
                            ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata.mimeType || "image/png", dataUrl: sourceNode.metadata.content, storageKey: sourceNode.metadata.storageKey }]
                            : [];
                    let videoDerivedRefs: typeof generationContext.referenceImages = [];
                    if (!generationContext.referenceImages.length && generationContext.referenceVideos.length > 0) {
                        const firstVidUrl = generationContext.referenceVideos[0]?.url;
                        if (firstVidUrl) {
                            try {
                                const frameBlob = await captureVideoFrame(firstVidUrl, "last", 0);
                                const frameDataUrl = await new Promise<string>((resolve, reject) => {
                                    const reader = new FileReader();
                                    reader.onload = () => resolve(String(reader.result || ""));
                                    reader.onerror = () => reject(new Error("读取参考视频画面失败"));
                                    reader.readAsDataURL(frameBlob);
                                });
                                if (frameDataUrl) {
                                    videoDerivedRefs = [{ id: `vid-ref-${Date.now()}`, name: "video-ref-frame.png", type: "image/png", dataUrl: frameDataUrl }];
                                }
                            } catch {
                                // ignore if video frame cannot be captured
                            }
                        }
                    }
                    const referenceImages = [...new Map([...sourceReference, ...generationContext.referenceImages, ...videoDerivedRefs].map((image) => [image.id, image])).values()];
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
                    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : isImageNode ? CanvasNodeType.Image : CanvasNodeType.Text];
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                    const rootId = reuseImageNode ? nodeId : downstreamEmptyImage ? downstreamEmptyImage.id : nanoid();
                    const imageIds = Array.from({ length: count }, () => nanoid());
                    pendingChildIds = [rootId];
                    const rootNode: CanvasNodeData = {
                        id: rootId,
                        type: CanvasNodeType.Image,
                        title: downstreamEmptyImage?.title || effectivePrompt.slice(0, 32) || "Generated Image",
                        position: downstreamEmptyImage
                            ? downstreamEmptyImage.position
                            : {
                                  x: reuseImageNode ? parentPosition.x : parentPosition.x + parentConfig.width + 96,
                                  y: parentPosition.y + parentConfig.height / 2 - imageConfig.height / 2,
                              },
                        width: reuseImageNode ? sourceNode?.width || imageConfig.width : downstreamEmptyImage?.width || imageConfig.width,
                        height: reuseImageNode ? sourceNode?.height || imageConfig.height : downstreamEmptyImage?.height || imageConfig.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            images: imageIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" })),
                            primaryImageId: undefined,
                            ...generationMetadata,
                        },
                    };

                    setNodes((prev) => [
                        ...prev.map((node) =>
                            node.id === nodeId
                                ? isConfigNode
                                    ? {
                                          ...node,
                                          metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined },
                                      }
                                    : reuseImageNode
                                      ? {
                                            ...node,
                                            position: rootNode.position,
                                            width: rootNode.width,
                                            height: rootNode.height,
                                            title: rootNode.title,
                                            metadata: { ...node.metadata, ...rootNode.metadata, content: undefined, storageKey: undefined, naturalWidth: undefined, naturalHeight: undefined, bytes: undefined, mimeType: undefined, errorDetails: undefined },
                                        }
                                      : isImageNode
                                        ? {
                                              ...node,
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                          }
                                        : {
                                              ...node,
                                              type: CanvasNodeType.Text,
                                              title: prompt.slice(0, 32) || "Prompt",
                                              width: parentConfig.width,
                                              height: parentConfig.height,
                                              metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined },
                                          }
                                : reuseDownstreamImage && node.id === rootId
                                  ? {
                                        ...node,
                                        metadata: { ...node.metadata, ...rootNode.metadata, content: undefined, storageKey: undefined, errorDetails: undefined },
                                    }
                                  : node,
                        ),
                        ...(reuseImageNode || reuseDownstreamImage ? [] : [rootNode]),
                    ]);
                    if (!reuseImageNode && !reuseDownstreamImage) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]);
                    setSelectedNodeIds(new Set([nodeId]));
                    setSelectedConnectionId(null);
                    setDialogNodeId(nodeId);

                    const controller = rootId === nodeId ? runController : startGenerationRequest(rootId, nodeId, nodeId, runController);
                    let hasSuccess = false;
                    let hasFailure = false;
                    let firstError = "";
                    await Promise.all(
                        imageIds.map(async (imageId) => {
                            try {
                                const image = referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, effectivePrompt, referenceImages, { signal: controller.signal }).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, effectivePrompt, { signal: controller.signal }).then((items) => items[0]);
                                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                                const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                const item: CanvasNodeImage = { id: imageId, status: NODE_STATUS_SUCCESS, content: uploaded.url, storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                                setNodes((prev) =>
                                    prev.map((node) => {
                                        if (node.id !== rootId) return node;
                                        const images = node.metadata?.images?.map((image) => (image.id === imageId ? item : image)) || [];
                                        if (node.metadata?.primaryImageId) return { ...node, metadata: { ...node.metadata, images } };
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        return {
                                            ...node,
                                            position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                            ...imageSize,
                                            metadata: {
                                                ...node.metadata,
                                                content: item.content,
                                                storageKey: item.storageKey,
                                                naturalWidth: item.naturalWidth,
                                                naturalHeight: item.naturalHeight,
                                                bytes: item.bytes,
                                                mimeType: item.mimeType,
                                                images,
                                                primaryImageId: imageId,
                                            },
                                        };
                                    }),
                                );
                                hasSuccess = true;
                                if (isConfigNode) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)));
                                return true;
                            } catch (error) {
                                if (isGenerationCanceled(error)) return false;
                                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                setNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, images: node.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)) } } : node)));
                            }
                            return false;
                        }),
                    );
                    if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                    if (controller.signal.aborted) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && isConfigNode && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node)));
                        return;
                    }
                    if (hasFailure) {
                        message.error(hasSuccess ? t("canvas.projectPage.partialFailed") : firstError || t("canvas.projectPage.generationFailed"));
                    }
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId && isConfigNode
                                ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.generationFailed") } }
                                : node.id === rootId
                                  ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : t("canvas.projectPage.allFailed") } }
                                    : node,
                        ),
                    );
                    return;
                }

                if (mode === "video") {
                    const spec = nodeSizeFromRatio(resolvedGenConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    const isEmptyVideoNode = sourceNode?.type === CanvasNodeType.Video && !sourceNode.metadata?.content;
                    const reuseVideoNode = sourceNode?.type === CanvasNodeType.Video && (overwriteExisting || isEmptyVideoNode);
                    const videoId = reuseVideoNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const videoNode: CanvasNodeData = {
                        id: videoId,
                        type: CanvasNodeType.Video,
                        title: reuseVideoNode && sourceNode?.title ? sourceNode.title : effectivePrompt.slice(0, 32) || "Generated Video",
                        position: reuseVideoNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y },
                        width: reuseVideoNode ? sourceNode.width : spec.width,
                        height: reuseVideoNode ? sourceNode.height : spec.height,
                        metadata: {
                            ...(reuseVideoNode ? sourceNode.metadata : {}),
                            prompt: prompt || sourceNode?.metadata?.prompt || effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            errorDetails: undefined,
                            model: resolvedGenConfig.model,
                            size: resolvedGenConfig.size,
                            seconds: resolvedGenConfig.videoSeconds,
                            vquality: resolvedGenConfig.vquality,
                            fps: resolvedGenConfig.videoFps,
                            generateAudio: resolvedGenConfig.videoGenerateAudio,
                            watermark: resolvedGenConfig.videoWatermark,
                            videoMode: resolvedGenConfig.videoMode,
                            references: generationReferenceUrls(generationContext),
                        },
                    };
                    pendingChildIds = [videoId];
                    setNodes((prev) =>
                        reuseVideoNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...videoNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), videoNode],
                    );
                    if (!reuseVideoNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: videoId }]);
                    const controller = startGenerationRequest(videoId, nodeId, nodeId, runController);
                    try {
                        // 双图参考顺序锁定：[图1]首帧定妆图/上一镜尾帧 + [图2]原始商品母图 + 其余用户手动连入参考图
                        const roleByNodeId = new Map(nodesRef.current.map((n) => [n.id, n.metadata?.ecommerceRole]));
                        const keyframeRefs = generationContext.referenceImages.filter((img) => roleByNodeId.get(img.id) === "keyframe_image");
                        const masterRefs = generationContext.referenceImages.filter((img) => roleByNodeId.get(img.id) === "product_master");
                        const otherRefs = generationContext.referenceImages.filter((img) => {
                            const r = roleByNodeId.get(img.id);
                            return r !== "keyframe_image" && r !== "product_master";
                        });
                        let videoRefImages = [...keyframeRefs, ...masterRefs, ...otherRefs];
                        let dualRefPrefix = "";
                        let tailSourceVideoId = "";
                        const continuityMode = sourceNode?.metadata?.continuityMode || "ref-only";
                        const upstreamVideoNodes = connectionsRef.current
                            .filter((conn) => conn.toNodeId === nodeId)
                            .map((conn) => nodesRef.current.find((n) => n.id === conn.fromNodeId))
                            .filter((up): up is CanvasNodeData => up?.type === CanvasNodeType.Video);
                        if (continuityMode === "tail-frame" || continuityMode === "both") {
                            const readyUpstream = upstreamVideoNodes.find((up) => Boolean(up.metadata?.content) && up.metadata?.status !== NODE_STATUS_LOADING);
                            if (upstreamVideoNodes.length > 0 && !readyUpstream) {
                                throw new Error("尾帧续接模式下，请先等上游视频生成完成后再生成（当前无法抽取尾帧）");
                            }
                            if (readyUpstream?.metadata?.content) {
                                tailSourceVideoId = readyUpstream.id;
                                const tailBlob = await captureVideoFrame(readyUpstream.metadata.content, "last", 0);
                                const tailDataUrl = await new Promise<string>((resolve, reject) => {
                                    const reader = new FileReader();
                                    reader.onload = () => resolve(String(reader.result || ""));
                                    reader.onerror = () => reject(new Error("读取尾帧失败"));
                                    reader.readAsDataURL(tailBlob);
                                });
                                const tailRef = { id: `tail-${Date.now()}`, name: "tail-frame.png", type: "image/png", dataUrl: tailDataUrl };
                                videoRefImages = continuityMode === "tail-frame" ? [tailRef] : [tailRef, ...masterRefs, ...keyframeRefs, ...otherRefs];
                                if (continuityMode === "tail-frame") {
                                    dualRefPrefix = "请严格以[图1]上一镜结尾画面作为本镜首帧平滑延续，保持主体结构、场景光线与动作连贯自然：\n";
                                } else if (continuityMode === "both" && (masterRefs.length > 0 || otherRefs.length > 0)) {
                                    dualRefPrefix = "请严格以[图1]上一镜结尾画面作为本镜首帧承接，商品外形结构、比例与材质细节严格以[图2]原始商品主图为准：\n";
                                }
                            }
                        } else if (keyframeRefs.length > 0 && masterRefs.length > 0) {
                            dualRefPrefix = "请严格以[图1]首帧定妆图作为起始画面，商品外形结构、比例与材质细节严格以[图2]原始商品主图为准：\n";
                        }
                        // 尾帧模式已抽取上一镜尾帧图作为[图1]，或工作流内单镜切为「纯设定参考」时，不再把整段上游 MP4 错传给模型
                        const siblingChainVideoIds = new Set(
                            upstreamVideoNodes
                                .filter((up) => up.id === tailSourceVideoId || (continuityMode === "ref-only" && Boolean(sourceNode?.metadata?.workflowGroupId) && up.metadata?.workflowGroupId === sourceNode?.metadata?.workflowGroupId))
                                .map((up) => up.id),
                        );
                        const filteredReferenceVideos = generationContext.referenceVideos.filter((v) => !siblingChainVideoIds.has(v.id));
                        const finalVideoPrompt = dualRefPrefix && !effectivePrompt.includes("[图1]") ? `${dualRefPrefix}${effectivePrompt}` : effectivePrompt;
                        await completeVideoNodeTask(videoId, resolvedGenConfig, finalVideoPrompt, videoRefImages, controller.signal, {
                            size: resolvedGenConfig.size,
                            seconds: resolvedGenConfig.videoSeconds,
                            vquality: resolvedGenConfig.vquality,
                            generateAudio: resolvedGenConfig.videoGenerateAudio,
                            watermark: resolvedGenConfig.videoWatermark,
                            videoMode: resolvedGenConfig.videoMode,
                            references: generationReferenceUrls(generationContext),
                        }, filteredReferenceVideos, generationContext.referenceAudios);
                    } finally {
                        finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                if (mode === "audio") {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                    const reuseAudioNode = sourceNode?.type === CanvasNodeType.Audio && (overwriteExisting || isEmptyAudioNode);
                    const audioId = reuseAudioNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: reuseAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: reuseAudioNode ? sourceNode.width : spec.width,
                        height: reuseAudioNode ? sourceNode.height : spec.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, ...buildAudioGenerationMetadata(generationConfig) },
                    };
                    pendingChildIds = [audioId];
                    setNodes((prev) =>
                        reuseAudioNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...audioNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), audioNode],
                    );
                    if (!reuseAudioNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId }]);
                    const controller = startGenerationRequest(audioId, nodeId, nodeId, runController);
                    try {
                        const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, effectivePrompt, { signal: controller.signal }), generationConfig.audioFormat);
                        setNodes((prev) => prev.map((node) => (node.id === audioId ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio), prompt: effectivePrompt, ...buildAudioGenerationMetadata(generationConfig) } } : node)));
                    } finally {
                        finishGenerationRequest(audioId, controller);
                    }
                    return;
                }

                const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                const textCount = getGenerationCount(String(sourceNode?.metadata?.textCount || 1));
                const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
                const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                const isEmptyTextNode = sourceNode?.type === CanvasNodeType.Text && !sourceTextContent;
                const reuseTextNode = sourceNode?.type === CanvasNodeType.Text && (overwriteExisting || isEmptyTextNode);
                const rootId = reuseTextNode ? nodeId : nanoid();
                const textIds = Array.from({ length: textCount }, () => nanoid());
                const rootNode: CanvasNodeData = {
                    id: rootId,
                    type: CanvasNodeType.Text,
                    title: effectivePrompt.slice(0, 32) || "Generated Text",
                    position: reuseTextNode ? sourceNode.position : { x: parentPosition.x + parentConfig.width + 96, y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 },
                    width: reuseTextNode ? sourceNode.width : textConfig.width,
                    height: reuseTextNode ? sourceNode.height : textConfig.height,
                    metadata: {
                        prompt: effectivePrompt,
                        status: NODE_STATUS_LOADING,
                        fontSize: 14,
                        model: generationConfig.model,
                        reasoningEffort: generationConfig.reasoningEffort,
                        textCount,
                        texts: textIds.map((id) => ({ id, status: NODE_STATUS_LOADING, content: "" })),
                        primaryTextId: textIds[0],
                    },
                };
                pendingChildIds = [rootId];
                setNodes((prev) =>
                    reuseTextNode
                        ? prev.map((node) => (node.id === nodeId ? { ...node, ...rootNode } : node))
                        : [...prev.map((node) => (node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)), rootNode],
                );
                if (!reuseTextNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]);
                setSelectedNodeIds(new Set([nodeId]));
                setSelectedConnectionId(null);
                setDialogNodeId(nodeId);

                const controller = rootId === nodeId ? runController : startGenerationRequest(rootId, nodeId, nodeId, runController);
                const results = await Promise.all(
                    textIds.map(async (textId): Promise<CanvasNodeText | null> => {
                        let streamed = "";
                        try {
                            const textGenerationPrompt = [
                                "【纯文本生成模式】请直接输出完整的文本内容本身；严禁调用生图或生视频功能，也不要反问或只回复后续建议。",
                                effectivePrompt,
                            ]
                                .filter(Boolean)
                                .join("\n\n");
                            const answer = await requestImageQuestion(
                                generationConfig,
                                buildNodeResponseMessages({ ...generationContext, prompt: textGenerationPrompt }),
                                (text) => {
                                    streamed = text;
                                    setNodes((prev) =>
                                        prev.map((node) =>
                                            node.id === rootId
                                                ? {
                                                      ...node,
                                                      metadata: {
                                                          ...node.metadata,
                                                          ...(node.metadata?.primaryTextId === textId ? { content: text } : {}),
                                                          texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content: text } : item)),
                                                      },
                                                  }
                                                : node,
                                        ),
                                    );
                                },
                                { signal: controller.signal },
                            );
                            const content = answer || streamed;
                            setNodes((prev) =>
                                prev.map((node) =>
                                    node.id === rootId
                                        ? {
                                              ...node,
                                              metadata: {
                                                  ...node.metadata,
                                                  ...(node.metadata?.primaryTextId === textId ? { content } : {}),
                                                  texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, content, status: NODE_STATUS_SUCCESS } : item)),
                                              },
                                          }
                                        : node,
                                ),
                            );
                            return { id: textId, status: NODE_STATUS_SUCCESS, content } satisfies CanvasNodeText;
                        } catch (error) {
                            if (isGenerationCanceled(error)) return null;
                            const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                            setNodes((prev) => prev.map((node) => (node.id === rootId ? { ...node, metadata: { ...node.metadata, texts: node.metadata?.texts?.map((item) => (item.id === textId ? { ...item, status: NODE_STATUS_ERROR, errorDetails } : item)) } } : node)));
                            return { id: textId, status: NODE_STATUS_ERROR, content: "", errorDetails } satisfies CanvasNodeText;
                        }
                    }),
                );
                if (rootId !== nodeId) finishGenerationRequest(rootId, controller);
                if (controller.signal.aborted) return;
                const completedTexts = results.flatMap((item) => (item?.status === NODE_STATUS_SUCCESS ? [item] : []));
                const failedTexts = results.filter((item) => item?.status === NODE_STATUS_ERROR);
                const firstText = completedTexts[0];
                if (completedTexts.length <= 1) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== rootId)));
                if (failedTexts.length) message.error(firstText ? t("canvas.projectPage.partialTextFailed") : failedTexts[0]?.errorDetails || t("canvas.projectPage.generationFailed"));
                setNodes((prev) =>
                    prev.map((node) => {
                        if (node.id === rootId) {
                            const primaryText = completedTexts.find((text) => text.id === node.metadata?.primaryTextId) || firstText;
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    content: primaryText?.content || "",
                                    texts: completedTexts,
                                    primaryTextId: primaryText?.id,
                                    status: primaryText ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                    errorDetails: primaryText ? undefined : t("canvas.projectPage.generationFailed"),
                                },
                            };
                        }
                        return node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, status: firstText ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: firstText ? undefined : t("canvas.projectPage.generationFailed") } } : node;
                    }),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                if (isMuseNeedInputError(error)) {
                    const targetId = pendingChildIds[0] || nodeId;
                    const now = new Date().toISOString();
                    setNodes((prev) =>
                        prev.map((node) => {
                            if (node.id !== targetId) return node;
                            const prevHistory = node.metadata?.museChatHistory || [];
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    status: node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                    errorDetails: undefined,
                                    videoTaskId: undefined,
                                    museThreadUrl: error.threadUrl || node.metadata?.museThreadUrl,
                                    museAccountId: error.accountId || node.metadata?.museAccountId,
                                    museReplyText: error.replyText,
                                    museChatHistory: [
                                        ...prevHistory,
                                        {
                                            id: nanoid(),
                                            role: "muse" as const,
                                            text: error.replyText,
                                            ...(error.options?.length ? { options: error.options } : {}),
                                            createdAt: now,
                                        },
                                    ],
                                },
                            };
                        }),
                    );
                    setMuseChatNodeId(targetId);
                    message.info("Muse 返回了选项/确认提示，请在弹窗中选择后继续生成");
                    return;
                }
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) =>
                        node.id === nodeId || pendingChildIds.includes(node.id)
                            ? node.id === nodeId && !markSourceStatus
                                ? node
                                : {
                                      ...node,
                                      metadata: {
                                          ...node.metadata,
                                          status: node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                          errorDetails,
                                          ...(isVideoTaskFailed(error) && node.type === CanvasNodeType.Video && !/超时|timeout|未出现新的生成结果/i.test(errorDetails) ? { videoTaskId: undefined } : {}),
                                      },
                                  }
                            : node,
                    ),
                );
            } finally {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId(null);
            }
        },
        [completeVideoNodeTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );
    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    const handleRegenerateVideoInPlace = useCallback(
        async (nodeId: string, _mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((item) => item.id === nodeId);
            if (!sourceNode || (sourceNode.type !== CanvasNodeType.Video && sourceNode.type !== CanvasNodeType.Image)) return;

            if (sourceNode.type === CanvasNodeType.Image) {
                const generationConfig = applyPromptParameters(buildGenerationConfig(effectiveConfig, sourceNode, "image"), prompt, "image");
                if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                    openConfigDialog(true);
                    return;
                }
                const rawNeg = (sourceNode.metadata?.negativePrompt || "").trim();
                const basePrompt = extractAiPromptForGeneration(prompt.trim());
                const effectivePrompt = rawNeg
                    ? `${basePrompt}\n\n[Negative / Avoid]: ${extractAiPromptForGeneration(rawNeg)}`
                    : basePrompt;
                const count = getGenerationCount(generationConfig.count);
                const existingImages: CanvasNodeImage[] = sourceNode.metadata?.images?.length
                    ? sourceNode.metadata.images
                    : sourceNode.metadata?.content
                      ? [
                            {
                                id: sourceNode.metadata.primaryImageId || nanoid(),
                                status: NODE_STATUS_SUCCESS,
                                content: sourceNode.metadata.content,
                                storageKey: sourceNode.metadata.storageKey,
                                naturalWidth: sourceNode.metadata.naturalWidth || sourceNode.width,
                                naturalHeight: sourceNode.metadata.naturalHeight || sourceNode.height,
                                bytes: sourceNode.metadata.bytes || 0,
                                mimeType: sourceNode.metadata.mimeType || "image/png",
                            },
                        ]
                      : [];
                const newImageIds = Array.from({ length: count }, () => nanoid());
                const loadingSlots: CanvasNodeImage[] = newImageIds.map((id) => ({
                    id,
                    status: NODE_STATUS_LOADING,
                    content: "",
                    naturalWidth: 0,
                    naturalHeight: 0,
                    bytes: 0,
                    mimeType: "",
                }));
                const nextImages = [...existingImages, ...loadingSlots];
                const primaryImageId = sourceNode.metadata?.primaryImageId || existingImages[0]?.id;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setExpandedBatchNodeIds((current) => new Set(current).add(nodeId));
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === nodeId
                            ? { ...item, metadata: { ...item.metadata, prompt, images: nextImages, primaryImageId } }
                            : item,
                    ),
                );
                try {
                    // Build context strictly from upstream connected references + mentions (never include this node's own previous image)
                    const generationContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, effectivePrompt));
                    let firstSuccessId = "";
                    let firstError = "";
                    await Promise.all(
                        newImageIds.map(async (imageId) => {
                            try {
                                const image = generationContext.referenceImages.length
                                    ? await requestEdit({ ...generationConfig, count: "1" }, generationContext.prompt, generationContext.referenceImages, { signal: controller.signal }).then((items) => items[0])
                                    : await requestGeneration({ ...generationConfig, count: "1" }, generationContext.prompt, { signal: controller.signal }).then((items) => items[0]);
                                const uploaded = await uploadImage(image.dataUrl, { signal: controller.signal });
                                if (!firstSuccessId) firstSuccessId = imageId;
                                setNodes((prev) =>
                                    prev.map((item) => {
                                        if (item.id !== nodeId) return item;
                                        const images = (item.metadata?.images || []).map((img) =>
                                            img.id === imageId
                                                ? {
                                                      ...img,
                                                      status: NODE_STATUS_SUCCESS,
                                                      content: uploaded.url,
                                                      storageKey: uploaded.storageKey,
                                                      naturalWidth: uploaded.width,
                                                      naturalHeight: uploaded.height,
                                                      bytes: uploaded.bytes,
                                                      mimeType: uploaded.mimeType,
                                                  }
                                                : img,
                                        );
                                        const makePrimary = !item.metadata?.content && firstSuccessId === imageId;
                                        return {
                                            ...item,
                                            metadata: {
                                                ...item.metadata,
                                                images,
                                                ...(makePrimary
                                                    ? {
                                                          content: uploaded.url,
                                                          storageKey: uploaded.storageKey,
                                                          naturalWidth: uploaded.width,
                                                          naturalHeight: uploaded.height,
                                                          bytes: uploaded.bytes,
                                                          mimeType: uploaded.mimeType,
                                                          primaryImageId: imageId,
                                                          status: NODE_STATUS_SUCCESS,
                                                      }
                                                    : {}),
                                            },
                                        };
                                    }),
                                );
                            } catch (err) {
                                if (isGenerationCanceled(err)) return;
                                const errMsg = err instanceof Error ? err.message : t("canvas.projectPage.generationFailed");
                                if (!firstError) firstError = errMsg;
                                setNodes((prev) =>
                                    prev.map((item) =>
                                        item.id === nodeId
                                            ? {
                                                  ...item,
                                                  metadata: {
                                                      ...item.metadata,
                                                      images: (item.metadata?.images || []).map((img) =>
                                                          img.id === imageId ? { ...img, status: NODE_STATUS_ERROR, errorDetails: errMsg } : img,
                                                      ),
                                                  },
                                              }
                                            : item,
                                    ),
                                );
                            }
                        }),
                    );
                    if (firstSuccessId) {
                        setExpandedBatchNodeIds((current) => new Set(current).add(nodeId));
                    }
                    if (!firstSuccessId && firstError && !controller.signal.aborted) {
                        message.error(firstError);
                    }
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
                    setRunningNodeId((current) => (current === nodeId ? null : current));
                }
                return;
            }

            const generationConfig = applyPromptParameters(buildGenerationConfig(effectiveConfig, sourceNode, "video"), prompt, "video");
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const rawNeg = (sourceNode.metadata?.negativePrompt || "").trim();
            const basePrompt = extractAiPromptForGeneration(prompt.trim());
            const effectivePrompt = rawNeg
                ? `${basePrompt}\n\n[Negative / Avoid]: ${extractAiPromptForGeneration(rawNeg)}`
                : basePrompt;
            const newSlotId = nanoid();
            const existingVideos = sourceNode.metadata?.videos?.length
                ? sourceNode.metadata.videos
                : sourceNode.metadata?.content
                  ? [
                        {
                            id: sourceNode.metadata.primaryVideoId || nanoid(),
                            status: NODE_STATUS_SUCCESS,
                            videoTaskId: sourceNode.metadata.videoTaskId,
                            museThreadUrl: sourceNode.metadata.museThreadUrl,
                            museAccountId: sourceNode.metadata.museAccountId,
                            content: sourceNode.metadata.content,
                            storageKey: sourceNode.metadata.storageKey,
                            naturalWidth: sourceNode.metadata.naturalWidth || sourceNode.width,
                            naturalHeight: sourceNode.metadata.naturalHeight || sourceNode.height,
                            bytes: sourceNode.metadata.bytes || 0,
                            mimeType: sourceNode.metadata.mimeType || "video/mp4",
                        },
                    ]
                  : [];
            const primaryVideoId = sourceNode.metadata?.primaryVideoId || existingVideos[0]?.id;
            const nextVideos = [
                ...existingVideos,
                { id: newSlotId, status: NODE_STATUS_LOADING, content: "", naturalWidth: sourceNode.width, naturalHeight: sourceNode.height, bytes: 0, mimeType: "video/mp4" },
            ];
            setRunningNodeId(nodeId);
            const controller = startGenerationRequest(nodeId, nodeId, nodeId);
            setExpandedBatchNodeIds((current) => new Set(current).add(nodeId));
            setNodes((prev) =>
                prev.map((item) =>
                    item.id === nodeId
                        ? { ...item, metadata: { ...item.metadata, prompt, videos: nextVideos, primaryVideoId } }
                        : item,
                ),
            );
            try {
                const generationContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, effectivePrompt));
                let videoRefImages = generationContext.referenceImages;
                let retryDualRefPrefix = "";
                let retryTailSourceVideoId = "";
                const continuityMode = sourceNode.metadata?.continuityMode || "ref-only";
                const retryUpstreamVideos = connectionsRef.current
                    .filter((conn) => conn.toNodeId === nodeId)
                    .map((conn) => nodesRef.current.find((n) => n.id === conn.fromNodeId))
                    .filter((up): up is CanvasNodeData => up?.type === CanvasNodeType.Video);
                if (continuityMode === "tail-frame" || continuityMode === "both") {
                    const upstreamVideo = retryUpstreamVideos.find((up) => Boolean(up.metadata?.content));
                    if (upstreamVideo?.metadata?.content) {
                        retryTailSourceVideoId = upstreamVideo.id;
                        const tailBlob = await captureVideoFrame(upstreamVideo.metadata.content, "last", 0);
                        const tailDataUrl = await new Promise<string>((resolve, reject) => {
                            const reader = new FileReader();
                            reader.onload = () => resolve(String(reader.result || ""));
                            reader.onerror = () => reject(new Error("读取尾帧失败"));
                            reader.readAsDataURL(tailBlob);
                        });
                        const tailRef = { id: `tail-${Date.now()}`, name: "tail-frame.png", type: "image/png", dataUrl: tailDataUrl };
                        videoRefImages = continuityMode === "tail-frame" ? [tailRef] : [tailRef, ...generationContext.referenceImages];
                        if (continuityMode === "tail-frame") {
                            retryDualRefPrefix = "请严格以[图1]上一镜结尾画面作为本镜首帧平滑延续，保持主体结构、场景光线与动作连贯自然：\n";
                        } else if (continuityMode === "both" && generationContext.referenceImages.length > 0) {
                            retryDualRefPrefix = "请严格以[图1]上一镜结尾画面作为本镜首帧承接，商品外形结构、比例与材质细节严格以[图2]原始商品主图为准：\n";
                        }
                    }
                }
                const retrySkipVideoIds = new Set(
                    retryUpstreamVideos
                        .filter((up) => up.id === retryTailSourceVideoId || (continuityMode === "ref-only" && Boolean(sourceNode.metadata?.workflowGroupId) && up.metadata?.workflowGroupId === sourceNode.metadata?.workflowGroupId))
                        .map((up) => up.id),
                );
                const retryRefVideos = generationContext.referenceVideos.filter((v) => !retrySkipVideoIds.has(v.id));
                const retryFinalPrompt =
                    retryDualRefPrefix && !generationContext.prompt.includes("[图1]")
                        ? `${retryDualRefPrefix}${generationContext.prompt}`
                        : generationContext.prompt;
                const task = await createVideoGenerationTask(generationConfig, retryFinalPrompt, videoRefImages, {
                    signal: controller.signal,
                    videos: retryRefVideos,
                    audios: generationContext.referenceAudios,
                });
                if (task.provider === "openai") {
                    setNodes((prev) => prev.map((item) => item.id !== nodeId ? item : {
                        ...item,
                        metadata: { ...item.metadata, videos: item.metadata?.videos?.map((v) => v.id === newSlotId ? { ...v, videoTaskId: task.id, videoTaskModel: task.model } : v) },
                    }));
                }
                const rawResult = await waitForVideoGenerationTask(generationConfig, task, {
                    signal: controller.signal,
                    directPlayback: true,
                    onProgress: ({ progress, stageText }) => {
                        setNodes((prev) =>
                            prev.map((item) => {
                                if (item.id !== nodeId) return item;
                                const nextVideos = (item.metadata?.videos || []).map((v) =>
                                    v.id === newSlotId
                                        ? {
                                              ...v,
                                              progress: typeof progress === "number" ? progress : v.progress,
                                              stageText: stageText || v.stageText,
                                          }
                                        : v,
                                );
                                return {
                                    ...item,
                                    metadata: {
                                        ...item.metadata,
                                        ...(!item.metadata?.content
                                            ? {
                                                  progress: typeof progress === "number" ? progress : item.metadata?.progress,
                                                  stageText: stageText || item.metadata?.stageText,
                                              }
                                            : {}),
                                        videos: nextVideos,
                                    },
                                };
                            }),
                        );
                    },
                });
                const video = await storeGeneratedVideo(rawResult, cacheVideo(nodeId, task.id, rawResult.url));
                setNodes((prev) =>
                    prev.map((item) => {
                        if (item.id !== nodeId) return item;
                        const now = new Date().toISOString();
                        const prevHistory = item.metadata?.museChatHistory || [];
                        const nextHistory =
                            rawResult.museThreadUrl || rawResult.museReplyText
                                ? [
                                      ...prevHistory,
                                      { id: nanoid(), role: "user" as const, text: prompt || "重新生成视频", createdAt: now },
                                      {
                                          id: nanoid(),
                                          role: "muse" as const,
                                          text: rawResult.museReplyText || "视频已生成，如有不满意的地方可以直接在这里告诉我哪里需要修改。",
                                          mediaUrl: video.url,
                                          mediaKind: "video" as const,
                                          createdAt: now,
                                      },
                                  ]
                                : prevHistory;
                        const source = { museThreadUrl: rawResult.museThreadUrl, museAccountId: rawResult.museAccountId };
                        const videos = fillVideoSlot(item.metadata?.videos || [], newSlotId, video, source);
                        const shouldPromote = !item.metadata?.content;
                        return {
                            ...item,
                            metadata: {
                                ...item.metadata,
                                ...(shouldPromote ? videoMetadata(video) : { status: NODE_STATUS_SUCCESS }),
                                prompt,
                                model: generationConfig.model,
                                videos,
                                primaryVideoId: shouldPromote ? newSlotId : item.metadata?.primaryVideoId || videos[0]?.id,
                                ...(shouldPromote ? { ...source, videoTaskId: task.id, museReplyText: rawResult.museReplyText, museChatHistory: nextHistory } : {}),
                            },
                        };
                    }),
                );
                setExpandedBatchNodeIds((current) => new Set(current).add(nodeId));
            } catch (error) {
                if (isMuseNeedInputError(error)) {
                    const now = new Date().toISOString();
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === nodeId
                                ? {
                                      ...item,
                                      metadata: {
                                          ...item.metadata,
                                          videos: item.metadata?.videos?.map((v) =>
                                              v.id === newSlotId
                                                  ? { ...v, status: NODE_STATUS_IDLE, progress: undefined, stageText: undefined, waitingThreadUrl: error.threadUrl, museThreadUrl: error.threadUrl, museAccountId: error.accountId }
                                                  : v,
                                          ),
                                          museThreadUrl: error.threadUrl || item.metadata?.museThreadUrl,
                                          museAccountId: error.accountId || item.metadata?.museAccountId,
                                          museReplyText: error.replyText,
                                          museChatHistory: [
                                              ...(item.metadata?.museChatHistory || []),
                                              {
                                                  id: nanoid(),
                                                  role: "muse" as const,
                                                  text: error.replyText,
                                                  ...(error.options?.length ? { options: error.options } : {}),
                                                  createdAt: now,
                                              },
                                          ],
                                      },
                                  }
                                : item,
                        ),
                    );
                    setMuseChatNodeId(nodeId);
                    message.info("Muse 返回了选项/确认提示，请在弹窗中选择后继续生成");
                    return;
                }
                if (!isGenerationCanceled(error)) {
                    const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                    message.error(errorDetails);
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === nodeId
                                ? {
                                      ...item,
                                      metadata: {
                                          ...item.metadata,
                                          videos: (item.metadata?.videos || []).map((v) =>
                                              v.id === newSlotId ? { ...v, status: NODE_STATUS_ERROR, errorDetails } : v,
                                          ),
                                      },
                                  }
                                : item,
                        ),
                    );
                }
            } finally {
                finishGenerationRequest(nodeId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, message, openConfigDialog, startGenerationRequest, t],
    );

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData, imageId?: string) => {
            if (hasResumableVideoTask(node)) {
                await pollVideoNodeTask(node);
                return;
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const savedImageMetadata = node.type === CanvasNodeType.Image ? node.metadata : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : { ...buildGenerationConfig(effectiveConfig, sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const rawPrompt = (savedImageMetadata?.prompt || sourceNode.metadata?.prompt || node.metadata?.prompt || "").trim();
            const rawNeg = (node.metadata?.negativePrompt || "").trim();
            const basePromptForCtx = node.type === CanvasNodeType.Image ? extractAiPromptForGeneration(rawPrompt) : rawPrompt;
            const effectiveBasePrompt =
                node.type === CanvasNodeType.Image && rawNeg
                    ? `${basePromptForCtx}\n\n[Negative / Avoid]: ${extractAiPromptForGeneration(rawNeg)}`
                    : basePromptForCtx;

            const isBatchImageRetry = node.type === CanvasNodeType.Image && Boolean(imageId);
            const context =
                hasSavedImageMetadata && !isBatchImageRetry
                    ? null
                    : await hydrateNodeGenerationContext(
                          buildNodeGenerationContext(isBatchImageRetry ? node.id : sourceNode.id, nodesRef.current, connectionsRef.current, effectiveBasePrompt),
                      );
            const prompt = ((isBatchImageRetry ? context?.prompt : savedImageMetadata?.prompt || context?.prompt) || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.retryPromptMissing"));
                return;
            }
            const resolvedRetryConfig = applyPromptParameters(generationConfig, rawPrompt || prompt, node.type === CanvasNodeType.Video ? "video" : "image");
            const generationType = isBatchImageRetry ? undefined : savedImageMetadata?.generationType;
            const useReferenceImages = isBatchImageRetry
                ? Boolean(context?.referenceImages.length)
                : generationType
                  ? generationType === "edit"
                  : Boolean(context?.referenceImages.length);
            const retryReferenceImages =
                !isBatchImageRetry && hasSavedImageMetadata && savedImageMetadata
                    ? await resolveMetadataReferences(savedImageMetadata)
                    : useReferenceImages
                      ? context?.referenceImages.length
                          ? context.referenceImages
                          : sourceNodeReferenceImages(sourceNode)
                      : [];
            if (useReferenceImages && !retryReferenceImages) {
                message.error(t("canvas.projectPage.referenceMissing"));
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing"), images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("canvas.projectPage.referenceMissing") } : image)) } } : item)));
                return;
            }
            const retryImages = retryReferenceImages || [];

            setRunningNodeId(node.id);
            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined, images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_LOADING, errorDetails: undefined } : image)) } } : item)));
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);

            try {
                if (node.type === CanvasNodeType.Text) {
                    if (!context) return;
                    let streamed = "";
                    const answer = await requestImageQuestion(
                        generationConfig,
                        buildNodeResponseMessages({ ...context, prompt }),
                        (text) => {
                            streamed = text;
                            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING } } : item)));
                        },
                        { signal: controller.signal },
                    );
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: answer || streamed, prompt, status: NODE_STATUS_SUCCESS } } : item)));
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    await completeVideoNodeTask(node.id, resolvedRetryConfig, prompt, retryImages, controller.signal, {
                        size: resolvedRetryConfig.size,
                        seconds: resolvedRetryConfig.videoSeconds,
                        vquality: resolvedRetryConfig.vquality,
                        fps: resolvedRetryConfig.videoFps,
                        generateAudio: resolvedRetryConfig.videoGenerateAudio,
                        watermark: resolvedRetryConfig.videoWatermark,
                        videoMode: resolvedRetryConfig.videoMode,
                    }, context?.referenceVideos || [], context?.referenceAudios || []);
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    const audio = await storeGeneratedAudio(await requestAudioGeneration(generationConfig, prompt, { signal: controller.signal }), generationConfig.audioFormat);
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                const image = useReferenceImages
                    ? await requestEdit(resolvedRetryConfig, prompt, retryImages, { signal: controller.signal }).then((items) => items[0])
                    : await requestGeneration(resolvedRetryConfig, prompt, { signal: controller.signal }).then((items) => items[0]);
                const uploadedImage = await uploadImage(image.dataUrl, { signal: controller.signal });
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const retryImage: CanvasNodeImage = {
                    id: imageId || node.metadata?.primaryImageId || nanoid(),
                    status: NODE_STATUS_SUCCESS,
                    content: uploadedImage.url,
                    storageKey: uploadedImage.storageKey,
                    naturalWidth: uploadedImage.width,
                    naturalHeight: uploadedImage.height,
                    bytes: uploadedImage.bytes,
                    mimeType: uploadedImage.mimeType,
                };
                const generationMetadata = savedImageMetadata?.generationType
                    ? {
                          generationType: savedImageMetadata.generationType,
                          model: generationConfig.model,
                          size: generationConfig.size,
                          quality: generationConfig.quality,
                          ...(generationConfig.background ? { background: generationConfig.background } : {}),
                          count: savedImageMetadata.count || 1,
                          references: savedImageMetadata.references,
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) =>
                    prev.map((item) => {
                        if (item.id !== node.id) return item;
                        const makePrimary = !imageId || !item.metadata?.content;
                        const edge = imageId ? Math.max(item.width, item.height) : 0;
                        const imageSize = imageId && item.metadata?.freeResize ? { width: item.width, height: item.height } : imageId ? fitNodeSize(uploadedImage.width, uploadedImage.height, edge, edge) : fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
                        return {
                            ...item,
                            type: CanvasNodeType.Image,
                            ...(makePrimary ? { width: imageSize.width, height: imageSize.height, ...(imageId ? { position: { x: item.position.x + item.width / 2 - imageSize.width / 2, y: item.position.y + item.height / 2 - imageSize.height / 2 } } : {}) } : {}),
                            metadata: {
                                ...item.metadata,
                                ...(makePrimary ? imageMetadata(uploadedImage) : { status: NODE_STATUS_SUCCESS }),
                                images: item.metadata?.images?.map((current) => (current.id === retryImage.id ? retryImage : current)),
                                primaryImageId: makePrimary ? retryImage.id : item.metadata?.primaryImageId,
                                prompt: isBatchImageRetry ? item.metadata?.prompt || rawPrompt : prompt,
                                ...generationMetadata,
                            },
                        };
                    }),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                if (isMuseNeedInputError(error)) {
                    const targetId = node.id;
                    const now = new Date().toISOString();
                    setNodes((prev) =>
                        prev.map((node) => {
                            if (node.id !== targetId) return node;
                            const prevHistory = node.metadata?.museChatHistory || [];
                            return {
                                ...node,
                                metadata: {
                                    ...node.metadata,
                                    status: node.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                    errorDetails: undefined,
                                    videoTaskId: undefined,
                                    museThreadUrl: error.threadUrl || node.metadata?.museThreadUrl,
                                    museAccountId: error.accountId || node.metadata?.museAccountId,
                                    museReplyText: error.replyText,
                                    museChatHistory: [
                                        ...prevHistory,
                                        {
                                            id: nanoid(),
                                            role: "muse" as const,
                                            text: error.replyText,
                                            ...(error.options?.length ? { options: error.options } : {}),
                                            createdAt: now,
                                        },
                                    ],
                                },
                            };
                        }),
                    );
                    setMuseChatNodeId(targetId);
                    message.info("Muse 返回了选项/确认提示，请在弹窗中选择后继续生成");
                    return;
                }
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : errorDetails,
                                      images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails } : image)),
                                      ...(isVideoTaskFailed(error) && item.type === CanvasNodeType.Video && !/超时|timeout|未出现新的生成结果/i.test(errorDetails) ? { videoTaskId: undefined } : {}),
                                  },
                              }
                            : item,
                    ),
                );
            } finally {
                finishGenerationRequest(node.id, controller);
                setRunningNodeId(null);
            }
        },
        [completeVideoNodeTask, effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, pollVideoNodeTask, startGenerationRequest, t],
    );

    const deleteBatchImage = useCallback((nodeId: string, imageId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if (node?.type === CanvasNodeType.Video) {
            if ((node.metadata?.videos?.length || 0) <= 2) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== nodeId)));
            setNodes((prev) =>
                prev.map((item) => {
                    if (item.id !== nodeId) return item;
                    const videos = item.metadata?.videos?.filter((v) => v.id !== imageId) || [];
                    const nextPrimary = item.metadata?.primaryVideoId === imageId ? videos[0] : videos.find((v) => v.id === item.metadata?.primaryVideoId) || videos[0];
                    return {
                        ...item,
                        metadata: {
                            ...item.metadata,
                            videos,
                            primaryVideoId: nextPrimary?.id,
                            videoTaskId: nextPrimary?.videoTaskId,
                            museAccountId: nextPrimary?.museAccountId,
                            museThreadUrl: nextPrimary?.museThreadUrl,
                            ...(nextPrimary?.content ? { content: nextPrimary.content, storageKey: nextPrimary.storageKey } : {}),
                        },
                    };
                }),
            );
            return;
        }
        if ((node?.metadata?.images?.length || 0) <= 2) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== nodeId)));
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== nodeId) return item;
                const images = item.metadata?.images?.filter((image) => image.id !== imageId) || [];
                return { ...item, metadata: { ...item.metadata, images, count: images.length, primaryImageId: item.metadata?.primaryImageId === imageId ? images[0]?.id : item.metadata?.primaryImageId } };
            }),
        );
    }, []);

    const retryBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        if (node.type === CanvasNodeType.Video) {
            const slot = node.metadata?.videos?.find((v) => v.id === imageId);
            if (slot) void retrieveVideoSlot(node, slot, true);
            return;
        }
        void handleRetryNode(node, imageId);
    }, [handleRetryNode, retrieveVideoSlot]);

    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData) => {
            const prompt = (node.metadata?.content || node.metadata?.prompt || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.emptyTextImage"));
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)).concat(configNode);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, t],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage, options?: { position?: { x: number; y: number }; keepSelection?: boolean }) => {
            const storedImage = image.storageKey ? { url: image.dataUrl, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            await ensureImagePreview(storedImage.storageKey);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const resolvedPos = options?.position
                ? options.position
                : findBlankCanvasRect(nodesRef.current, config.width, config.height, center);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: resolvedPos.x, y: resolvedPos.y },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            nodesRef.current = [...nodesRef.current, node];
            setNodes((prev) => [...prev, node]);
            if (!options?.keepSelection) {
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                setDialogNodeId(id);
                if (!options?.position) {
                    panViewportToRect({ x: resolvedPos.x, y: resolvedPos.y, width: config.width, height: config.height }, true);
                }
            }
            return id;
        },
        [panViewportToRect, screenToCanvas, size.height, size.width],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string, options?: { position?: { x: number; y: number }; keepSelection?: boolean }) => {
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const textSpec = getNodeSpec(CanvasNodeType.Text);
            const blank = options?.position
                ? { x: options.position.x, y: options.position.y, moved: false }
                : findBlankCanvasRect(nodesRef.current, textSpec.width, textSpec.height, center, { padBottom: 140 });
            const node = {
                ...createCanvasNode(
                    CanvasNodeType.Text,
                    { x: blank.x + textSpec.width / 2, y: blank.y + textSpec.height / 2 },
                    { content: text, status: NODE_STATUS_SUCCESS },
                ),
                position: { x: blank.x, y: blank.y },
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            nodesRef.current = [...nodesRef.current, node];
            setNodes((prev) => [...prev, node]);
            if (!options?.keepSelection) {
                setSelectedNodeIds(new Set([node.id]));
                setSelectedConnectionId(null);
                if (!options?.position) {
                    panViewportToRect({ x: blank.x, y: blank.y, width: textSpec.width, height: textSpec.height }, false);
                }
            }
            return node.id;
        },
        [panViewportToRect, screenToCanvas, size.height, size.width],
    );

    insertAssistantImageRef.current = insertAssistantImage;

    const handleAssetInsert = useCallback(
        async (payload: InsertAssetPayload, explicitTargetNodeId?: string | null) => {
            const effectiveTargetId = explicitTargetNodeId === null ? undefined : (explicitTargetNodeId ?? assetPickerTargetNodeId);
            const targetNode = effectiveTargetId ? nodesRef.current.find((n) => n.id === effectiveTargetId) : undefined;
            const insertPos = targetNode ? { x: targetNode.position.x - 360, y: targetNode.position.y } : undefined;
            const keepSelection = Boolean(targetNode);
            let createdId: string | undefined;

            if (payload.kind === "text") {
                createdId = insertAssistantText(payload.content, payload.title, { position: insertPos, keepSelection });
            } else if (payload.kind === "video-prompt") {
                const spec = nodeSizeFromRatio(payload.aspect || "16:9", NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const imgSpec = payload.needsRef
                    ? nodeSizeFromRatio(payload.aspect || "16:9", NODE_DEFAULT_SIZE[CanvasNodeType.Image].width, NODE_DEFAULT_SIZE[CanvasNodeType.Image].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Image]
                    : null;
                const refGap = 100;
                const blockWidth = imgSpec ? imgSpec.width + refGap + spec.width : spec.width;
                const blockHeight = imgSpec ? Math.max(imgSpec.height, spec.height) : spec.height;
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const blank = insertPos
                    ? { x: insertPos.x, y: insertPos.y, moved: false }
                    : findBlankCanvasRect(nodesRef.current, blockWidth, blockHeight, center);
                const videoPos = imgSpec
                    ? { x: blank.x + imgSpec.width + refGap, y: blank.y }
                    : { x: blank.x, y: blank.y };
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const newNodes: CanvasNodeData[] = [];
                const newConns: CanvasConnection[] = [];
                let focusId = id;
                if (imgSpec) {
                    const refId = `image-${Date.now()}-ref-${Math.random().toString(36).slice(2, 6)}`;
                    newNodes.push({
                        id: refId,
                        type: CanvasNodeType.Image,
                        title: `参考图（请先生成或上传）：${payload.title}`,
                        position: { x: blank.x, y: blank.y },
                        width: imgSpec.width,
                        height: imgSpec.height,
                        metadata: {
                            prompt: `请根据以下视频描述先生成一张高清晰度的人物/主体与场景静态首帧参考图（单张照片，无文字水印）：\n${payload.prompt.slice(0, 600)}`,
                            status: NODE_STATUS_IDLE,
                            model: effectiveConfig.imageModel || "muse-image",
                            size: payload.aspect || effectiveConfig.size || "16:9",
                        },
                    });
                    newConns.push({ id: nanoid(), fromNodeId: refId, toNodeId: id });
                    focusId = refId;
                }
                newNodes.push({
                    id,
                    type: CanvasNodeType.Video,
                    title: payload.title,
                    position: videoPos,
                    width: spec.width,
                    height: spec.height,
                    metadata: {
                        prompt: payload.prompt,
                        status: NODE_STATUS_IDLE,
                        model: effectiveConfig.videoModel || "muse-video",
                        size: payload.aspect || effectiveConfig.size || "16:9",
                        seconds: String(payload.seconds || effectiveConfig.videoSeconds || "10"),
                        vquality: effectiveConfig.vquality || "720p",
                        fps: effectiveConfig.videoFps || "30",
                        generateAudio: effectiveConfig.videoGenerateAudio || "on",
                        watermark: effectiveConfig.videoWatermark || "off",
                        videoMode: payload.needsRef ? "strict" : effectiveConfig.videoMode || "frames",
                    },
                });
                nodesRef.current = [...nodesRef.current, ...newNodes];
                setNodes((prev) => [...prev, ...newNodes]);
                if (newConns.length) setConnections((prev) => [...prev, ...newConns]);
                if (!keepSelection) {
                    setSelectedNodeIds(new Set([focusId]));
                    setDialogNodeId(focusId);
                    if (!insertPos) {
                        panViewportToRect({ x: blank.x, y: blank.y, width: blockWidth, height: blockHeight }, true);
                    }
                }
                createdId = focusId;
                message.success(payload.needsRef ? `该模板需要参考图，已在空白区创建前置参考图节点并连线（请先生成或上传参考图）` : `已在画布空白区新建视频节点：${payload.title}`);
            } else if (payload.kind === "video-chain") {
                const spec = nodeSizeFromRatio(payload.aspect || "16:9", NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const imgSpec = payload.needsRef
                    ? nodeSizeFromRatio(payload.aspect || "16:9", NODE_DEFAULT_SIZE[CanvasNodeType.Image].width, NODE_DEFAULT_SIZE[CanvasNodeType.Image].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Image]
                    : null;
                const refOffset = imgSpec ? imgSpec.width + 100 : 0;
                const segStep = spec.width + 110;
                const blockWidth = refOffset + payload.segments.length * spec.width + Math.max(0, payload.segments.length - 1) * 110;
                const blockHeight = imgSpec ? Math.max(imgSpec.height, spec.height) : spec.height;
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const blank = insertPos
                    ? { x: insertPos.x, y: insertPos.y, moved: false }
                    : findBlankCanvasRect(nodesRef.current, blockWidth, blockHeight, center);
                const baseX = blank.x + refOffset;
                const baseY = blank.y;
                const newNodes: CanvasNodeData[] = [];
                const newConns: CanvasConnection[] = [];
                let refId = "";
                if (imgSpec) {
                    refId = `image-${Date.now()}-ref-${Math.random().toString(36).slice(2, 6)}`;
                    newNodes.push({
                        id: refId,
                        type: CanvasNodeType.Image,
                        title: `参考图（请先生成或上传）：${payload.title}`,
                        position: { x: blank.x, y: baseY },
                        width: imgSpec.width,
                        height: imgSpec.height,
                        metadata: {
                            prompt: `请根据以下视频脚本先生成一张高清晰度的人物/主体与场景静态参考图（单张照片，无文字水印）：\n${(payload.rawPrompt || payload.segments[0]?.prompt || "").slice(0, 600)}`,
                            status: NODE_STATUS_IDLE,
                            model: effectiveConfig.imageModel || "muse-image",
                            size: payload.aspect || effectiveConfig.size || "16:9",
                        },
                    });
                }
                let prevId = "";
                for (let idx = 0; idx < payload.segments.length; idx += 1) {
                    const seg = payload.segments[idx];
                    const id = `video-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
                    newNodes.push({
                        id,
                        type: CanvasNodeType.Video,
                        title: seg.title,
                        position: { x: baseX + idx * segStep, y: baseY },
                        width: spec.width,
                        height: spec.height,
                        metadata: {
                            prompt: seg.prompt,
                            status: NODE_STATUS_IDLE,
                            model: effectiveConfig.videoModel || "muse-video",
                            size: payload.aspect || effectiveConfig.size || "16:9",
                            seconds: String(seg.duration || 10),
                            vquality: effectiveConfig.vquality || "720p",
                            fps: effectiveConfig.videoFps || "30",
                            generateAudio: effectiveConfig.videoGenerateAudio || "on",
                            watermark: effectiveConfig.videoWatermark || "off",
                            videoMode: payload.needsRef ? "strict" : effectiveConfig.videoMode || "frames",
                            continuityMode: idx === 0 ? "ref-only" : payload.needsRef ? "both" : "tail-frame",
                            remark: `${seg.id}${idx > 0 ? "（尾帧接力）" : ""}`,
                        },
                    });
                    if (idx === 0 && refId) newConns.push({ id: nanoid(), fromNodeId: refId, toNodeId: id });
                    if (prevId) newConns.push({ id: nanoid(), fromNodeId: prevId, toNodeId: id });
                    prevId = id;
                }
                nodesRef.current = [...nodesRef.current, ...newNodes];
                setNodes((prev) => [...prev, ...newNodes]);
                if (newConns.length) setConnections((prev) => [...prev, ...newConns]);
                const focusId = refId || newNodes[0]?.id;
                if (focusId && !keepSelection) {
                    setSelectedNodeIds(new Set([focusId]));
                    setDialogNodeId(focusId);
                    if (!insertPos) {
                        panViewportToRect({ x: blank.x, y: blank.y, width: blockWidth, height: blockHeight }, true);
                    }
                }
                createdId = focusId;
                message.success(payload.needsRef ? `已在空白区创建参考图节点 + ${payload.segments.length} 段尾帧接力链（请先生成或上传参考图）` : `已在画布空白区拆分为 ${newNodes.length} 段尾帧接力视频链：${payload.title}`);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const blank = insertPos
                    ? { x: insertPos.x, y: insertPos.y, moved: false }
                    : findBlankCanvasRect(nodesRef.current, nextSize.width, nextSize.height, center, { padBottom: 160 });
                const newVideoNode: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Video,
                    title: payload.title,
                    position: { x: blank.x, y: blank.y },
                    width: nextSize.width,
                    height: nextSize.height,
                    metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                };
                nodesRef.current = [...nodesRef.current, newVideoNode];
                setNodes((prev) => [...prev, newVideoNode]);
                if (!keepSelection) {
                    setSelectedNodeIds(new Set([id]));
                    if (!insertPos) {
                        panViewportToRect({ x: blank.x, y: blank.y, width: nextSize.width, height: nextSize.height }, false);
                    }
                }
                createdId = id;
            } else {
                createdId = await insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey }, { position: insertPos, keepSelection });
            }

            if (targetNode && createdId) {
                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: createdId!, toNodeId: targetNode.id }]);
                setDialogNodeId(targetNode.id);
                message.success("已从资产库插入并关联到当前提示词");
            }
            setAssetPickerTargetNodeId(null);
            setAssetPickerOpen(false);
        },
        [assetPickerTargetNodeId, effectiveConfig, insertAssistantImage, insertAssistantText, message, panViewportToRect, screenToCanvas, size.height, size.width],
    );

    // Memoize every callback and render function passed to CanvasNode.
    // CanvasNode uses React.memo, but new prop references would invalidate it on every render and rerender every node
    // during click, hover, or viewport changes, which is especially expensive for Markdown. These useCallback values
    // and their memoized map/handler dependencies remain stable during interaction, so unchanged nodes do not rerender.
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeViewImage = useCallback((node: CanvasNodeData, imageId?: string) => {
        setPreviewNodeId(node.id);
        setPreviewImageId(imageId || null);
    }, []);
    const handleNodeRetry = useCallback(
        (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Text && (node.metadata?.textCount || 1) > 1) {
                void generateNodeRef.current?.(node.id, "text", node.metadata?.prompt || "");
                return;
            }
            void handleRetryNode(node);
        },
        [handleRetryNode],
    );
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        setSelectedNodeIds((current) => (current.has(nodeId) ? current : new Set([nodeId])));
        setSelectedConnectionId(null);
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) =>
            getNodeDefinition(panelNode.type)?.Panel ? (
                renderPluginPanel(panelNode)
            ) : panelNode.type === CanvasNodeType.Config ? (
                <CanvasConfigComposer
                    nodeId={panelNode.id}
                    nodes={nodes}
                    value={panelNode.metadata?.composerContent ?? panelNode.metadata?.prompt ?? ""}
                    inputs={configInputsById.get(panelNode.id) || []}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    onChange={(composerContent) => handleConfigNodeChange(panelNode.id, { composerContent })}
                    onClose={() => setDialogNodeId(null)}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    onPickReferenceFromAssets={(nodeId) => {
                        setAssetPickerTargetNodeId(nodeId);
                        setAssetPickerOpen(true);
                    }}
                />
            ) : (
                <CanvasNodePromptPanel
                    node={panelNode}
                    nodes={nodes}
                    isRunning={isNodeGenerating(panelNode)}
                    mentionReferences={mentionReferencesByNodeId.get(panelNode.id) || EMPTY_REFERENCES}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    onPromptChange={handleNodePromptChange}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={handleGenerateNode}
                    onRegenerateInPlace={handleRegenerateVideoInPlace}
                    onOpenMuseChat={(nodeId) => setMuseChatNodeId(nodeId)}
                    onEditEcommerceVideo={(nodeId) => {
                        setEcommerceEditingNodeId(nodeId);
                        setEcommerceModalOpen(true);
                    }}
                    onStop={confirmStopGeneration}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    onPickReferenceFromAssets={(nodeId) => {
                        setAssetPickerTargetNodeId(nodeId);
                        setAssetPickerOpen(true);
                    }}
                    onAttachAsset={(payload) => void handleAssetInsert(payload, panelNode.id)}
                    modeOverride={getNodeDefinition(panelNode.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                />
            ),
        [configInputsById, confirmStopGeneration, connectedNodesByNodeId, disconnectNodeReference, handleConfigNodeChange, handleGenerateNode, handleNodePromptChange, handleRegenerateVideoInPlace, isNodeGenerating, mentionReferencesByNodeId, nodes, renderPluginPanel, startNodeReferenceSelection],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => (
            <CanvasConfigNodePanel
                node={contentNode}
                isRunning={isNodeGenerating(contentNode)}
                inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                onConfigChange={handleConfigNodeChange}
                onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                onStop={confirmStopGeneration}
                onGenerate={(nodeId) => {
                    const target = nodesRef.current.find((item) => item.id === nodeId);
                    void handleGenerateNode(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                }}
            />
        ),
        [configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, isNodeGenerating],
    );

    const hoverPreviewNode = hoverPreviewNodeId ? nodeById.get(hoverPreviewNodeId) || null : null;
    const hoverPreviewMedia =
        hoverPreviewNode && (hoverPreviewNode.type === CanvasNodeType.Image || hoverPreviewNode.type === CanvasNodeType.Video) && hoverPreviewNode.metadata?.content
            ? {
                  video: hoverPreviewNode.type === CanvasNodeType.Video,
                  src: hoverPreviewNode.metadata.content,
                  width: hoverPreviewNode.metadata.naturalWidth || hoverPreviewNode.width,
                  height: hoverPreviewNode.metadata.naturalHeight || hoverPreviewNode.height,
              }
            : null;
    const showHoverPreview = Boolean(hoverPreviewMedia);
    const retainedPreviewRef = useRef<{ video: boolean; src: string; title: string; width: number; height: number } | null>(null);
    // Written during render on purpose: the overlay stays mounted while it fades out, so the last preview has to be
    // retained after the hovered node clears. Sizing reuses the measured container size instead of reading layout here.
    if (hoverPreviewMedia) {
        const previewSize = fitNodeSize(hoverPreviewMedia.width, hoverPreviewMedia.height, size.width * 0.9, size.height * 0.9);
        retainedPreviewRef.current = { video: hoverPreviewMedia.video, src: hoverPreviewMedia.src, title: hoverPreviewNode?.title || "", width: previewSize.width, height: previewSize.height };
    }
    const retainedPreview = retainedPreviewRef.current;

    if (!projectLoaded) return <CanvasRefreshShell />;

    return (
        <main className="flex h-full min-h-0 overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
            <CanvasSidePanel nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={setPreviewNodeId} onHoverNode={setHoverPreviewNodeId} onInsertAsset={(payload) => handleAssetInsert(payload, null)} />
            <section className="relative min-w-0 flex-1 overflow-hidden">
                <CanvasTopBar
                    title={currentProject?.title || t("canvas.projectPage.untitledCanvas")}
                    titleDraft={titleDraft}
                    isTitleEditing={titleEditing}
                    onTitleDraftChange={setTitleDraft}
                    onStartTitleEditing={startTitleEditing}
                    onFinishTitleEditing={finishTitleEditing}
                    onCancelTitleEditing={() => setTitleEditing(false)}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    onHome={() => navigate("/")}
                    onProjects={() => navigate("/canvas")}
                    onCreateProject={createAndOpenProject}
                    onDeleteProject={deleteCurrentProject}
                    onExportProject={exportCurrentProject}
                    onImportImage={() => handleUploadRequest()}
                    onOpenPlugins={() => setPluginManagerOpen(true)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    agentOpen={agentPanelOpen}
                    compactAgentStatus={{ connected: localAgentConnected, enabled: localAgentEnabled, activity: localAgentActivity }}
                    onToggleAgent={toggleAgentPanel}
                    onOpenDirector={() => {
                        setDirectorSourceNodeId(undefined);
                        setDirectorInitialText(undefined);
                        setDirectorOpen(true);
                    }}
                    onOpenPromptLibrary={() => setPromptLibraryOpen(true)}
                    onOpenMuseChat={handleOpenQuickMuseChat}
                    onOpenEcommerceVideo={() => {
                        setEcommerceEditingNodeId(null);
                        setEcommerceModalOpen(true);
                    }}
                    onOpenBatchDownload={() => setBatchDownloadOpen(true)}
                />

                <InfiniteCanvas
                    containerRef={containerRef}
                    viewport={viewport}
                    tool={canvasTool}
                    backgroundMode={backgroundMode}
                    onViewportChange={(next) => {
                        setViewport(next);
                        setContextMenu(null);
                    }}
                    onCanvasMouseDown={(event) => {
                        if (!referencePickerNodeId) handleCanvasMouseDown(event);
                    }}
                    onCanvasDeselect={referencePickerNodeId ? undefined : deselectCanvas}
                    onCanvasDoubleClick={(event) => {
                        if (referencePickerNodeId) return;
                        setContextMenu(null);
                        setNodeCreatePosition(screenToCanvas(event.clientX, event.clientY));
                    }}
                    onContextMenu={preventCanvasContextMenu}
                    onDrop={handleDrop}
                >
                    <svg className="absolute left-0 top-0 h-[10000px] w-[10000px] overflow-visible" style={{ pointerEvents: "none", transform: "translateZ(0)", zIndex: 0 }}>
                        {visibleConnections.map(({ connection, from, to }) => (
                            <ConnectionPath
                                key={connection.id}
                                connection={connection}
                                from={from}
                                to={to}
                                active={selectedConnectionId === connection.id || relatedHighlight.connectionIds.has(connection.id)}
                                onSelect={() => {
                                    setSelectedConnectionId(connection.id);
                                    setSelectedNodeIds(new Set());
                                    setContextMenu(null);
                                }}
                                onContextMenu={(event) => {
                                    setSelectedConnectionId(connection.id);
                                    setSelectedNodeIds(new Set());
                                    setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId: connection.id });
                                }}
                            />
                        ))}
                        {connectingParams ? <ActiveConnectionPath node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                    </svg>

                    {visibleNodes.map((node) => (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            scale={viewport.k}
                            isSelected={selectedNodeIds.has(node.id)}
                            isRelated={relatedHighlight.nodeIds.has(node.id)}
                            isFocusRelated={activeNodeId === node.id}
                            isConnectionTarget={connectionTargetNodeId === node.id}
                            isConnecting={Boolean(connectingParams)}
                            referenceSelectionState={!referencePickerNodeId ? undefined : node.id === referencePickerNodeId ? "target" : referenceConnectedNodeIds.has(node.id) || !isCanvasReferenceNode(node, nodes) ? "disabled" : "available"}
                            showPanel={!isNodeResizing && dialogNodeId === node.id && !selectionBox && !getNodeDefinition(node.type)?.hidePanel}
                            groupChildCount={groupChildCountById.get(node.id) || 0}
                            isGroupDropTarget={dropTargetGroupId === node.id}
                            batchExpanded={expandedBatchNodeIds.has(node.id)}
                            showImageInfo={showImageInfo}
                            mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                            pluginHost={pluginHost}
                            registryVersion={nodeRegistryVersion}
                            renderPanel={renderNodePanel}
                            renderNodeContent={renderNodeContentPanel}
                            onMouseDown={handleNodeMouseDown}
                            onSelectCapture={handleNodeSelectCapture}
                            onHoverStart={handleNodeHoverStart}
                            onHoverEnd={handleNodeHoverEnd}
                            onConnectStart={handleConnectStart}
                            onResizeStart={handleNodeResizeStart}
                            onResize={handleNodeResize}
                            onResizeEnd={handleNodeResizeEnd}
                            onContentChange={handleNodeContentChange}
                            onTitleChange={handleNodeTitleChange}
                            onToggleBatch={toggleBatchExpanded}
                            onSetBatchPrimary={setBatchPrimary}
                            onDuplicateBatchImage={duplicateBatchImage}
                            onDownloadBatchImage={downloadBatchImage}
                            onRetryBatchImage={retryBatchImage}
                            onDeleteBatchImage={deleteBatchImage}
                            onRetry={handleNodeRetry}
                            onViewImage={handleNodeViewImage}
                            onSelectReference={selectNodeReference}
                            onContextMenu={handleNodeContextMenu}
                        />
                    ))}

                    {selectionBox ? (
                        <svg
                            className="pointer-events-none absolute z-[100] overflow-visible"
                            style={{
                                left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                                top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                                width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                                height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                            }}
                        >
                            <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.55} strokeWidth={1 / viewport.k} strokeDasharray={`${6 / viewport.k} ${4 / viewport.k}`} />
                        </svg>
                    ) : null}
                    {pendingConnectionCreate ? <ConnectionCreateMenu pending={pendingConnectionCreate} scale={viewport.k} onCreate={(type) => createConnectedNode(type, pendingConnectionCreate)} onClose={cancelPendingConnectionCreate} /> : null}
                    {nodeCreatePosition ? (
                        <NodeCreateMenu
                            position={nodeCreatePosition}
                            scale={viewport.k}
                            onCreate={(type) => {
                                createNode(type, nodeCreatePosition);
                                setNodeCreatePosition(null);
                            }}
                            onClose={() => setNodeCreatePosition(null)}
                        />
                    ) : null}
                </InfiniteCanvas>

                {referencePickerNodeId ? <button type="button" className="absolute left-1/2 top-4 z-[90] -translate-x-1/2 rounded-full border px-4 py-2 text-sm font-medium shadow-lg backdrop-blur" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitNodeReferenceSelection}>{t("canvas.references.selectingHint")}</button> : null}

                <div
                    className="pointer-events-none absolute inset-0 z-[80] flex items-center justify-center transition-opacity duration-200 ease-out"
                    style={{ background: `color-mix(in srgb, ${theme.canvas.background} 76%, transparent)`, opacity: showHoverPreview ? 1 : 0 }}
                >
                    <div
                        className="flex flex-col overflow-hidden rounded-2xl border transition-transform duration-200 ease-out"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, boxShadow: "0 24px 60px rgba(0,0,0,.32)", transform: showHoverPreview ? "scale(1)" : "scale(0.95)" }}
                    >
                        {retainedPreview ? (
                            <>
                                <div className="max-w-full truncate px-3.5 py-2 text-sm font-medium" style={{ color: theme.node.text }}>
                                    {retainedPreview.title || t(retainedPreview.video ? "assets.kinds.video" : "assets.kinds.image")}
                                </div>
                                <div className="overflow-hidden" style={{ width: retainedPreview.width, height: retainedPreview.height }}>
                                    {retainedPreview.video ? <video src={retainedPreview.src} muted playsInline preload="metadata" className="size-full object-contain" /> : <img src={retainedPreview.src} alt={retainedPreview.title} className="size-full object-contain" />}
                                </div>
                            </>
                        ) : null}
                    </div>
                </div>

                <CanvasNodeHoverToolbar
                    node={isNodeDragging || isNodeResizing || nodeImageSettingsOpen || Boolean(referencePickerNodeId) || (!expandedVideo && expandedBatchNodeIds.has(toolbarNode?.id || "")) ? null : toolbarNode}
                    videoSlot={Boolean(toolbarVideo)}
                    viewport={viewport}
                    extraTools={toolbarNode ? buildNodeToolbarItems(toolbarNode) : undefined}
                    onKeep={keepNodeToolbar}
                    onLeave={hideNodeToolbar}
                    onInfo={(node) => setInfoNodeId(node.id)}
                    onRemark={(node) => {
                        setRemarkNodeId(node.id);
                        setRemarkDraft(node.metadata?.remark || "");
                    }}
                    onAddToChat={(node) => {
                        const reference = buildCanvasResourceReferences(nodesRef.current).find((item) => item.nodeId === node.id);
                        if (!reference) {
                            message.warning("该节点暂无可添加到对话的内容");
                            return;
                        }
                        const store = useAgentStore.getState();
                        const nextRefs = store.canvasReferences.some((item) => item.nodeId === reference.nodeId)
                            ? store.canvasReferences
                            : [...store.canvasReferences, reference];
                        const marker = agentReferenceMarker(reference);
                        const prevPrompt = store.prompt || "";
                        const needsSpace = prevPrompt.length > 0 && !/\s$/.test(prevPrompt);
                        const nextPrompt = prevPrompt.includes(marker) ? prevPrompt : `${prevPrompt}${needsSpace ? " " : ""}${marker} `;
                        store.setAgentState({ canvasReferences: nextRefs, prompt: nextPrompt });
                        store.openPanel();
                    }}
                    onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                    onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                    onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
                    onGenerateImage={generateImageFromTextNode}
                    onDirectorFromText={handleOpenDirectorFromText}
                    onCaptureLastFrame={(node) => void captureVideoNodeFrame(node.id, "last")}
                    onOpenMuseWindow={inspectToolbarCard}
                    onUpload={(node) => handleUploadRequest(node.id)}
                    onDownload={toolbarVideo && toolbarRoot ? () => downloadBatchImage(toolbarRoot, toolbarVideo.id) : downloadNodeImage}
                    onSaveAsset={(node) => void saveNodeAsset(node)}
                    onMaskEdit={(node) => setMaskEditNodeId(node.id)}
                    onCrop={(node) => setCropNodeId(node.id)}
                    onSplit={(node) => setSplitNodeId(node.id)}
                    onUpscale={(node) => setUpscaleNodeId(node.id)}
                    onSuperResolve={(node) => setSuperResolveNodeId(node.id)}
                    onAngle={(node) => setAngleNodeId(node.id)}
                    onViewImage={(node) => handleNodeViewImage(node, toolbarVideo?.id)}
                    onReversePrompt={createImageReversePromptNodes}
                    onRetry={(node) => void handleRetryNode(node)}
                    onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                    onDelete={(node) => deleteNodes(new Set([node.id]))}
                    onUngroup={(node) => ungroupSelection(new Set([node.id]))}
                />

                {hasMultipleSelectedNodes && !selectionBox ? (
                    <CanvasSelectionToolbar
                        nodes={selectedNodes}
                        viewport={viewport}
                        showToolbar={!isNodeDragging && !isNodeResizing}
                        canGroup={canGroupSelection}
                        canUngroup={canUngroupSelection}
                        onGroup={groupSelection}
                        onUngroup={ungroupSelection}
                        onBatchDownloadVideos={() => setBatchDownloadOpen(true)}
                    />
                ) : null}

                <CanvasToolbar
                    selectedCount={selectedNodeIds.size}
                    canvasTool={canvasTool}
                    onFocusSelected={focusSelectedNode}
                    onArrangeLayout={handleArrangeLayout}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    backgroundMode={backgroundMode}
                    showImageInfo={showImageInfo}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                    onOpenEcommerceVideo={() => {
                        setEcommerceEditingNodeId(null);
                        setEcommerceModalOpen(true);
                    }}
                    onAddAudio={() => createNode(CanvasNodeType.Audio)}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddConfig={() => createNode(CanvasNodeType.Config)}
                    onAddGroup={() => createNode(CanvasNodeType.Group)}
                    onAddExtensionNode={(type) => createNode(type)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    onUpload={() => handleUploadRequest()}
                    onDelete={() => deleteNodes(new Set(selectedNodeIds))}
                    onClear={() => setClearConfirmOpen(true)}
                    onCanvasToolChange={setCanvasTool}
                    onBackgroundModeChange={setBackgroundMode}
                    onShowImageInfoChange={setShowImageInfo}
                />

                {isMiniMapOpen ? <Minimap nodes={nodes} viewport={viewport} viewportSize={size} onViewportChange={setViewport} /> : null}

                <CanvasZoomControls scale={viewport.k} onScaleChange={setZoomScale} onReset={resetViewport} isMiniMapOpen={isMiniMapOpen} onToggleMiniMap={() => setIsMiniMapOpen((value) => !value)} />

                {contextMenu ? (
                    <CanvasNodeContextMenu
                        menu={contextMenu}
                        canCaptureVideoFrame={contextMenuNode?.type === CanvasNodeType.Video && Boolean(contextMenuNode.metadata?.content)}
                        canGroup={contextMenu.type === "node" && canGroupSelection}
                        canUngroup={contextMenu.type === "node" && canUngroupSelection}
                        onClose={() => setContextMenu(null)}
                        onCaptureVideoFrame={(position) => {
                            if (contextMenu.type !== "node") return;
                            void captureVideoNodeFrame(contextMenu.nodeId, position);
                        }}
                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onGroup={groupSelection}
                        onUngroup={ungroupSelection}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteConnection(contextMenu.connectionId);
                            }
                            setContextMenu(null);
                        }}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />

                <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} />
                <Modal
                    title="设置节点备注名"
                    open={Boolean(remarkNodeId)}
                    centered
                    width={380}
                    okText="保存"
                    cancelText="取消"
                    onCancel={() => setRemarkNodeId(null)}
                    onOk={() => {
                        if (remarkNodeId) {
                            const val = remarkDraft.trim();
                            handleConfigNodeChange(remarkNodeId, { remark: val || undefined });
                        }
                        setRemarkNodeId(null);
                    }}
                    destroyOnHidden
                >
                    <div className="space-y-2 pt-2">
                        <Input
                            autoFocus
                            maxLength={40}
                            value={remarkDraft}
                            placeholder="例如：分镜一、S01 主角特写（留空则清除备注）"
                            onChange={(e) => setRemarkDraft(e.target.value)}
                            onPressEnter={() => {
                                if (remarkNodeId) {
                                    const val = remarkDraft.trim();
                                    handleConfigNodeChange(remarkNodeId, { remark: val || undefined });
                                }
                                setRemarkNodeId(null);
                            }}
                        />
                        <div className="flex flex-wrap gap-1.5 pt-1">
                            {["分镜一", "分镜二", "分镜三", "分镜四", "主角设定", "场景设定"].map((preset) => (
                                <button
                                    key={preset}
                                    type="button"
                                    onClick={() => setRemarkDraft(preset)}
                                    className="cursor-pointer rounded-full border border-stone-200 px-2.5 py-0.5 text-xs text-stone-600 transition hover:border-indigo-400 hover:text-indigo-600 dark:border-stone-700 dark:text-stone-300"
                                >
                                    {preset}
                                </button>
                            ))}
                        </div>
                    </div>
                </Modal>
                <CanvasPluginManagerModal open={pluginManagerOpen} onClose={() => setPluginManagerOpen(false)} />

                {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open={Boolean(cropNode)} onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode!, crop)} /> : null}

                {maskEditNode?.metadata?.content ? (
                    <CanvasNodeMaskEditDialog dataUrl={maskEditNode.metadata.content} open={Boolean(maskEditNode)} onClose={() => setMaskEditNodeId(null)} onConfirm={(payload) => void maskEditImageNode(maskEditNode!, payload)} />
                ) : null}

                {splitNode?.metadata?.content ? <CanvasNodeSplitDialog dataUrl={splitNode.metadata.content} open={Boolean(splitNode)} onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode!, params)} /> : null}

                {upscaleNode?.metadata?.content ? (
                    <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open={Boolean(upscaleNode)} onClose={() => setUpscaleNodeId(null)} onConfirm={(params) => void upscaleImageNode(upscaleNode!, params)} />
                ) : null}

                <Modal title={t("canvas.projectPage.superResolve")} open={Boolean(superResolveNode?.metadata?.content)} centered footer={null} onCancel={() => setSuperResolveNodeId(null)}>
                    <div className="py-8 text-center text-base font-medium">{t("canvas.projectPage.notImplemented")}</div>
                </Modal>

                {angleNode?.metadata?.content ? <CanvasNodeAngleDialog dataUrl={angleNode.metadata.content} open={Boolean(angleNode)} onClose={() => setAngleNodeId(null)} onConfirm={(params) => void generateAngleNode(angleNode!, params)} /> : null}

                <Modal
                    title={
                        <div className="flex items-center gap-2 pr-6">
                            <span className="truncate">{previewNode?.type === CanvasNodeType.Video ? previewNode.title || "视频详情" : previewNode?.title || t("canvas.projectPage.imageDetails")}</span>
                            {previewBatchImages.length > 1 ? (
                                <span className="shrink-0 rounded-full bg-black/8 px-2.5 py-0.5 text-xs font-semibold dark:bg-white/12">
                                    {previewBatchIndex + 1} / {previewBatchImages.length}
                                </span>
                            ) : null}
                        </div>
                    }
                    open={Boolean(previewContent)}
                    centered
                    destroyOnHidden
                    onCancel={() => {
                        previewVideoRef.current?.pause();
                        setPreviewNodeId(null);
                    }}
                    footer={null}
                    width="fit-content"
                    style={{ maxWidth: "90vw" }}
                    styles={{ body: { padding: "8px 0 0", display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center" } }}
                >
                    {previewContent ? (
                        isPreviewVideo ? (
                            <div className="relative flex flex-col items-center">
                                <div className="relative flex items-center justify-center overflow-hidden rounded-lg bg-black select-none">
                                    {previewBatchImages.length > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => stepPreviewImage(-1)}
                                            aria-label="上一个"
                                            title="上一个 (←)"
                                            className="absolute left-3 z-10 flex size-11 cursor-pointer items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition hover:scale-105 hover:bg-white/35"
                                            style={{
                                                background: "rgba(255, 255, 255, 0.22)",
                                                borderColor: "rgba(255, 255, 255, 0.45)",
                                                color: "#ffffff",
                                            }}
                                        >
                                            <ChevronLeft className="size-6" />
                                        </button>
                                    ) : null}
                                    <video
                                        ref={previewVideoRef}
                                        key={previewContent}
                                        src={previewContent}
                                        controls
                                        controlsList="nodownload"
                                        autoPlay
                                        playsInline
                                        onLoadedMetadata={(e) => {
                                            e.currentTarget.muted = false;
                                            if (e.currentTarget.volume === 0) e.currentTarget.volume = 1;
                                        }}
                                        style={{
                                            display: "block",
                                            maxWidth: "86vw",
                                            maxHeight: previewBatchImages.length > 1 ? "75vh" : "82vh",
                                            width: "auto",
                                            height: "auto",
                                            objectFit: "contain",
                                            borderRadius: 8,
                                        }}
                                    />
                                    {previewBatchImages.length > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => stepPreviewImage(1)}
                                            aria-label="下一个"
                                            title="下一个 (→)"
                                            className="absolute right-3 z-10 flex size-11 cursor-pointer items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition hover:scale-105 hover:bg-white/35"
                                            style={{
                                                background: "rgba(255, 255, 255, 0.22)",
                                                borderColor: "rgba(255, 255, 255, 0.45)",
                                                color: "#ffffff",
                                            }}
                                        >
                                            <ChevronRight className="size-6" />
                                        </button>
                                    ) : null}
                                </div>
                                {previewBatchImages.length > 1 ? (
                                    <div className="mt-2.5 flex max-w-[84vw] items-center gap-2 overflow-x-auto pb-1">
                                        {previewBatchImages.map((vid, idx) => {
                                            const active = idx === previewBatchIndex;
                                            return (
                                                <button
                                                    key={vid.id}
                                                    type="button"
                                                    onClick={() => setPreviewImageId(vid.id)}
                                                    className={`relative h-12 w-16 shrink-0 cursor-pointer overflow-hidden rounded-lg border-2 bg-black transition ${active ? "border-indigo-500 ring-2 ring-indigo-500/40" : "border-transparent opacity-60 hover:opacity-100"}`}
                                                >
                                                    <video src={vid.content} muted preload="metadata" className="pointer-events-none size-full object-cover" />
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>
                        ) : (
                            <div className="relative flex flex-col items-center">
                                <div
                                    className="relative flex items-center justify-center overflow-hidden rounded-lg select-none"
                                    onWheel={(event) => {
                                        event.preventDefault();
                                        event.stopPropagation();
                                        const factor = event.deltaY < 0 ? 1.18 : 1 / 1.18;
                                        setPreviewZoom((prev) => {
                                            const next = Math.min(5, Math.max(1, Number((prev * factor).toFixed(3))));
                                            if (next <= 1.01) {
                                                setPreviewPan({ x: 0, y: 0 });
                                                return 1;
                                            }
                                            return next;
                                        });
                                    }}
                                    onPointerDown={(event) => {
                                        if (previewZoom <= 1 || (event.target as HTMLElement).closest("button")) return;
                                        event.preventDefault();
                                        event.currentTarget.setPointerCapture(event.pointerId);
                                        previewDragRef.current = {
                                            active: true,
                                            startX: event.clientX,
                                            startY: event.clientY,
                                            originX: previewPan.x,
                                            originY: previewPan.y,
                                        };
                                    }}
                                    onPointerMove={(event) => {
                                        if (!previewDragRef.current.active) return;
                                        const dx = event.clientX - previewDragRef.current.startX;
                                        const dy = event.clientY - previewDragRef.current.startY;
                                        setPreviewPan({
                                            x: previewDragRef.current.originX + dx,
                                            y: previewDragRef.current.originY + dy,
                                        });
                                    }}
                                    onPointerUp={(event) => {
                                        if (previewDragRef.current.active) {
                                            previewDragRef.current.active = false;
                                            try {
                                                event.currentTarget.releasePointerCapture(event.pointerId);
                                            } catch {
                                                // ignore
                                            }
                                        }
                                    }}
                                    onDoubleClick={() => {
                                        setPreviewZoom(1);
                                        setPreviewPan({ x: 0, y: 0 });
                                    }}
                                    style={{ cursor: previewZoom > 1 ? "grab" : "zoom-in" }}
                                >
                                    {previewBatchImages.length > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => stepPreviewImage(-1)}
                                            aria-label="上一张"
                                            title="上一张 (←)"
                                            className="absolute left-3 z-10 flex size-11 cursor-pointer items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition hover:scale-105 hover:bg-white/35"
                                            style={{
                                                background: "rgba(255, 255, 255, 0.22)",
                                                borderColor: "rgba(255, 255, 255, 0.45)",
                                                color: "#ffffff",
                                            }}
                                        >
                                            <ChevronLeft className="size-6" />
                                        </button>
                                    ) : null}
                                    <img
                                        src={previewContent}
                                        alt={previewNode?.title || t("assets.kinds.image")}
                                        draggable={false}
                                        style={{
                                            display: "block",
                                            maxWidth: "86vw",
                                            maxHeight: previewBatchImages.length > 1 ? "75vh" : "82vh",
                                            width: "auto",
                                            height: "auto",
                                            objectFit: "contain",
                                            borderRadius: 8,
                                            transform: `translate3d(${previewPan.x}px, ${previewPan.y}px, 0) scale(${previewZoom})`,
                                            transformOrigin: "center center",
                                            transition: previewDragRef.current.active ? "none" : "transform 0.1s ease-out",
                                        }}
                                    />
                                    {previewZoom > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setPreviewZoom(1);
                                                setPreviewPan({ x: 0, y: 0 });
                                            }}
                                            className="absolute bottom-3 right-3 z-10 cursor-pointer rounded-full border border-white/25 bg-black/65 px-3 py-1 text-xs font-medium text-white backdrop-blur-md transition hover:bg-black/85"
                                            title="点击或双击画面还原 100%"
                                        >
                                            {Math.round(previewZoom * 100)}% · 点击还原
                                        </button>
                                    ) : null}
                                    {previewBatchImages.length > 1 ? (
                                        <button
                                            type="button"
                                            onClick={() => stepPreviewImage(1)}
                                            aria-label="下一张"
                                            title="下一张 (→)"
                                            className="absolute right-3 z-10 flex size-11 cursor-pointer items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition hover:scale-105 hover:bg-white/35"
                                            style={{
                                                background: "rgba(255, 255, 255, 0.22)",
                                                borderColor: "rgba(255, 255, 255, 0.45)",
                                                color: "#ffffff",
                                            }}
                                        >
                                            <ChevronRight className="size-6" />
                                        </button>
                                    ) : null}
                                </div>
                                {previewBatchImages.length > 1 ? (
                                    <div className="mt-2.5 flex max-w-[84vw] items-center gap-2 overflow-x-auto pb-1">
                                        {previewBatchImages.map((img, idx) => {
                                            const active = idx === previewBatchIndex;
                                            return (
                                                <button
                                                    key={img.id}
                                                    type="button"
                                                    onClick={() => setPreviewImageId(img.id)}
                                                    className={`relative h-12 w-16 shrink-0 cursor-pointer overflow-hidden rounded-lg border-2 transition ${active ? "border-indigo-500 ring-2 ring-indigo-500/40" : "border-transparent opacity-60 hover:opacity-100"}`}
                                                >
                                                    <img src={img.content} alt="" className="size-full object-cover" />
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : null}
                            </div>
                        )
                    ) : null}
                </Modal>

                <Modal
                    title={t("canvas.projectPage.clearTitle")}
                    open={clearConfirmOpen}
                    centered
                    onCancel={() => setClearConfirmOpen(false)}
                    footer={
                        <>
                            <Button onClick={() => setClearConfirmOpen(false)}>{t("common.cancel")}</Button>
                            <Button danger type="primary" onClick={clearCanvas}>
                                {t("canvas.projectPage.clear")}
                            </Button>
                        </>
                    }
                >
                    <p className="text-sm opacity-60">{t("canvas.projectPage.clearDescription")}</p>
                </Modal>

                <AssetPickerModal
                    open={assetPickerOpen}
                    onInsert={(payload) => void handleAssetInsert(payload)}
                    onClose={() => {
                        setAssetPickerOpen(false);
                        setAssetPickerTargetNodeId(null);
                    }}
                />
                <VideoDirectorDrawer
                    open={directorOpen}
                    initialText={directorInitialText}
                    sourceNodeId={directorSourceNodeId}
                    onClose={() => setDirectorOpen(false)}
                    onInsertTextNode={handleInsertDirectorText}
                    onWriteToSourceNode={handleWriteToSourceNode}
                    onCreateVideoFlow={handleCreateDirectorFlow}
                    onBuildFullWorkflow={handleBuildFullWorkflow}
                />
                <VideoBatchDownloadModal
                    open={batchDownloadOpen}
                    nodes={nodes}
                    initialSelectedIds={selectedNodeIds}
                    onClose={() => setBatchDownloadOpen(false)}
                />
                <MuseVideoPromptModal
                    open={promptLibraryOpen}
                    onClose={() => setPromptLibraryOpen(false)}
                    onCreateVideoNode={(item) => void handleAssetInsert({ kind: "video-prompt", ...item }, null)}
                    onCreateVideoChain={(item) => void handleAssetInsert({ kind: "video-chain", ...item }, null)}
                    onInsertTextNode={(item) => void handleAssetInsert({ kind: "text", content: item.prompt, title: item.title }, null)}
                />
                <CanvasMuseChatModal
                    node={museChatNodeId ? nodes.find((n) => n.id === museChatNodeId) || null : null}
                    open={Boolean(museChatNodeId)}
                    sending={museChatSending}
                    syncing={museChatSyncing}
                    stageProgress={museChatStage}
                    onClose={() => setMuseChatNodeId(null)}
                    onSend={handleMuseFollowup}
                    onSyncThread={handleSyncMuseThread}
                    onResetThread={handleResetMuseThread}
                    onInspectWindow={handleInspectMuseThread}
                    onFocusCanvasNode={(targetId) => {
                        focusNode(targetId);
                    }}
                />
                <CanvasEcommerceVideoModal
                    open={ecommerceModalOpen}
                    canvasNodes={nodes}
                    initialSelectedNodeIds={Array.from(selectedNodeIds)}
                    editingNode={ecommerceEditingNodeId ? nodes.find((n) => n.id === ecommerceEditingNodeId) || null : null}
                    draftProject={ecommerceDraftProject}
                    onDraftChange={setEcommerceDraftProject}
                    onClose={() => {
                        setEcommerceModalOpen(false);
                        setEcommerceEditingNodeId(null);
                    }}
                    onFocusCanvasNode={(targetId) => {
                        setSelectedNodeIds(new Set([targetId]));
                        setDialogNodeId(targetId);
                    }}
                    onRunCanvasKeyframes={async (nodeIds) => {
                        for (const nid of nodeIds) {
                            const cur = nodesRef.current.find((n) => n.id === nid);
                            if (!cur || (cur.metadata?.content && cur.metadata?.status !== NODE_STATUS_ERROR)) continue;
                            await handleGenerateNode(nid, "image", cur.metadata?.prompt || "");
                        }
                        message.success("画布首帧定妆图序列已跑完，请在画布中肉眼核对外观与色温后再生成视频");
                    }}
                    onRunCanvasVideos={async (nodeIds) => {
                        for (const nid of nodeIds) {
                            const cur = nodesRef.current.find((n) => n.id === nid);
                            if (!cur || (cur.metadata?.content && cur.metadata?.status !== NODE_STATUS_ERROR)) continue;
                            await handleGenerateNode(nid, "video", cur.metadata?.prompt || "");
                            const after = nodesRef.current.find((n) => n.id === nid);
                            if (after?.metadata?.status === NODE_STATUS_ERROR) {
                                message.warning(`节点「${after.title}」生成失败，已停在该镜，修改提示词后可继续`);
                                break;
                            }
                        }
                    }}
                    onExportCanvasVideos={async (nodeIds, productName) => {
                        const ready = nodeIds
                            .map((id) => nodesRef.current.find((n) => n.id === id))
                            .filter((n): n is CanvasNodeData => Boolean(n?.metadata?.content));
                        if (!ready.length) {
                            message.warning("还没有已生成的视频分镜可导出");
                            return;
                        }
                        ready.forEach((node, idx) => {
                            const url = node.metadata?.content || "";
                            if (!url) return;
                            const a = document.createElement("a");
                            a.href = url;
                            const safeName = (productName || "ecom").replace(/[\\/:*?"<>|]/g, "_");
                            a.download = `${safeName}_S0${idx + 1}.mp4`;
                            document.body.appendChild(a);
                            a.click();
                            document.body.removeChild(a);
                        });
                        message.success(`已触发下载 ${ready.length} 段干净分镜视频，可直接拖入剪映剪辑`);
                    }}
                    onDeployToCanvas={(projectState) => {
                        const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                        const videoSpec = nodeSizeFromRatio(projectState.aspectRatio || "9:16", NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                        const imgSpec = nodeSizeFromRatio(projectState.aspectRatio || "9:16", NODE_DEFAULT_SIZE[CanvasNodeType.Image].width, NODE_DEFAULT_SIZE[CanvasNodeType.Image].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                        const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                        const wfGroupId = projectState.workflowGroupId || `ecom-wf-${nanoid(8)}`;
                        const existingGroup = projectState.canvasGroupId ? nodesRef.current.find((n) => n.id === projectState.canvasGroupId && n.type === CanvasNodeType.Group) : undefined;
                        const groupNodeId = existingGroup ? existingGroup.id : `group-ecom-${Date.now()}-${nanoid(4)}`;

                        const useAiKeyframes = Boolean(projectState.useAiKeyframes);
                        const col1W = Math.max(imgSpec.width, 320);
                        const textW = Math.max(textSpec.width, 280);
                        const colGap = 100;
                        const rowGap = Math.max(videoSpec.height, imgSpec.height, 260) + 96;
                        const colKfPromptOffset = col1W + colGap;
                        const colKfImgOffset = colKfPromptOffset + textW + colGap;
                        const colVidPromptOffset = useAiKeyframes ? colKfImgOffset + imgSpec.width + colGap : col1W + colGap;
                        const colVidOffset = colVidPromptOffset + textW + colGap;
                        const totalBlockWidth = colVidOffset + videoSpec.width;
                        const totalBlockHeight = Math.max(
                            projectState.shots.length * rowGap,
                            projectState.images.length * (imgSpec.height + 50) + 280,
                        );

                        // 零重叠定位：若视口中心附近已有其他节点，自动排到现有画布最右侧空白区，绝不压在旧节点上
                        const unrelatedNodes = nodesRef.current.filter((n) => n.id !== groupNodeId && n.metadata?.workflowGroupId !== wfGroupId);
                        let originX = existingGroup ? existingGroup.position.x + 28 : center.x - totalBlockWidth / 2;
                        let originY = existingGroup ? existingGroup.position.y + 56 : center.y - totalBlockHeight / 2;
                        if (!existingGroup && unrelatedNodes.length > 0) {
                            const pad = 160;
                            const overlaps = unrelatedNodes.some(
                                (n) =>
                                    originX < n.position.x + n.width + pad &&
                                    originX + totalBlockWidth + pad > n.position.x &&
                                    originY < n.position.y + n.height + pad &&
                                    originY + totalBlockHeight + pad > n.position.y,
                            );
                            if (overlaps) {
                                const b = nodeBounds(unrelatedNodes);
                                originX = b.right + 220;
                                originY = b.top + 56;
                            }
                        }

                        const newNodes: CanvasNodeData[] = [];
                        const newConns: CanvasConnection[] = [];
                        const removeConnPairs = new Set<string>();
                        const imageNodeIdByRefId = new Map<string, string>();
                        let createdImgIdx = 0;

                        // 第 1 列：在当前 Group 内放独立自包含的商品母图节点（不把旧画布别处的图片扯进来，整组可一键打包移动）
                        const updatedImages = projectState.images.map((img) => {
                            const existingInGroup = img.sourceNodeId
                                ? nodesRef.current.find((n) => n.id === img.sourceNodeId && n.metadata?.groupId === groupNodeId)
                                : undefined;
                            if (existingInGroup) {
                                imageNodeIdByRefId.set(img.id, existingInGroup.id);
                                return img;
                            }
                            const refNodeId = `image-ecom-master-${Date.now()}-${createdImgIdx}-${nanoid(4)}`;
                            newNodes.push({
                                id: refNodeId,
                                type: CanvasNodeType.Image,
                                title: `商品母图 · ${img.name || `图${createdImgIdx + 1}`}`,
                                position: { x: originX, y: originY + createdImgIdx * (imgSpec.height + 50) },
                                width: imgSpec.width,
                                height: imgSpec.height,
                                metadata: {
                                    status: NODE_STATUS_SUCCESS,
                                    content: img.dataUrl,
                                    storageKey: img.storageKey,
                                    size: projectState.aspectRatio,
                                    groupId: groupNodeId,
                                    workflowGroupId: wfGroupId,
                                    ecommerceRole: "product_master",
                                },
                            });
                            imageNodeIdByRefId.set(img.id, refNodeId);
                            createdImgIdx += 1;
                            return { ...img, sourceNodeId: refNodeId };
                        });

                        let bibleNodeId = projectState.bibleNodeId && nodesRef.current.some((n) => n.id === projectState.bibleNodeId) ? projectState.bibleNodeId : "";
                        const bibleContent = [
                            projectState.productAnalysis?.visualBible ? `【全片统一视觉锚点】\n${projectState.productAnalysis.visualBible}` : "",
                            projectState.productAnalysis?.category ? `【产品硬结构】${projectState.productAnalysis.category}` : "",
                            projectState.productAnalysis?.targetUserAndScenario ? `【使用场景】${projectState.productAnalysis.targetUserAndScenario}` : "",
                        ]
                            .filter(Boolean)
                            .join("\n\n");
                        if (bibleContent) {
                            if (bibleNodeId) {
                                setNodes((prev) =>
                                    prev.map((n) =>
                                        n.id === bibleNodeId
                                            ? { ...n, metadata: { ...n.metadata, content: bibleContent, groupId: groupNodeId, workflowGroupId: wfGroupId, ecommerceRole: "visual_bible" } }
                                            : n,
                                    ),
                                );
                            } else {
                                bibleNodeId = `text-ecom-bible-${Date.now()}-${nanoid(4)}`;
                                newNodes.push({
                                    id: bibleNodeId,
                                    type: CanvasNodeType.Text,
                                    title: `全片视觉锚点 · ${projectState.productName || "带货商品"}`,
                                    position: { x: originX, y: originY + Math.max(1, createdImgIdx) * (imgSpec.height + 50) + 24 },
                                    width: col1W,
                                    height: Math.max(textSpec.height, 240),
                                    metadata: {
                                        status: NODE_STATUS_SUCCESS,
                                        content: bibleContent,
                                        groupId: groupNodeId,
                                        workflowGroupId: wfGroupId,
                                        ecommerceRole: "visual_bible",
                                        remark: "修改本卡全局影响所有分镜",
                                    },
                                });
                            }
                        }

                        // 默认 3 列（商品母图+锚点 → 视频提示词 → S01→S02 尾帧串联视频，不强行 AI 重画产品防变形）；勾选「先出 AI 首帧图」时才加中间列
                        const colKfPromptX = originX + colKfPromptOffset;
                        const colKfImgX = originX + colKfImgOffset;
                        const colVidPromptX = originX + colVidPromptOffset;
                        const colVidX = originX + colVidOffset;

                        let prevVideoNodeId = "";
                        const updatedShots = projectState.shots.map((shot, idx) => {
                            const y = originY + idx * rowGap;
                            const roleLabel = shot.role ? SHOT_ROLE_META[shot.role]?.label : "";
                            const refNodeId = imageNodeIdByRefId.get(shot.refImageId) || imageNodeIdByRefId.values().next().value;
                            const kfPromptText = (shot.keyframePrompt || "").trim() || `静态首帧构图：${shot.visualPrompt}，产品完整入画不变形，单画面无拼图无文字水印`;

                            let kfPromptNodeId = "";
                            let kfNodeId = "";
                            if (useAiKeyframes) {
                                // 可选列：首帧定妆图提示词 Text 节点
                                kfPromptNodeId = shot.keyframePromptNodeId && nodesRef.current.some((n) => n.id === shot.keyframePromptNodeId) ? shot.keyframePromptNodeId : "";
                                if (kfPromptNodeId) {
                                    setNodes((prev) => prev.map((n) => (n.id === kfPromptNodeId ? { ...n, metadata: { ...n.metadata, content: kfPromptText, groupId: groupNodeId } } : n)));
                                } else {
                                    kfPromptNodeId = `text-ecom-kfp-${Date.now()}-${idx}-${nanoid(4)}`;
                                    newNodes.push({
                                        id: kfPromptNodeId,
                                        type: CanvasNodeType.Text,
                                        title: `S0${idx + 1} 首帧提示词 · ${roleLabel || "分镜"}`,
                                        position: { x: colKfPromptX, y },
                                        width: textW,
                                        height: Math.min(textSpec.height, 210),
                                        metadata: {
                                            status: NODE_STATUS_SUCCESS,
                                            content: kfPromptText,
                                            groupId: groupNodeId,
                                            workflowGroupId: wfGroupId,
                                            ecommerceRole: "keyframe_prompt",
                                        },
                                    });
                                }

                                // 可选列：首帧定妆图 Image 节点
                                kfNodeId = shot.keyframeNodeId && nodesRef.current.some((n) => n.id === shot.keyframeNodeId) ? shot.keyframeNodeId : "";
                                if (!kfNodeId) {
                                    kfNodeId = `image-ecom-kf-${Date.now()}-${idx}-${nanoid(4)}`;
                                    newNodes.push({
                                        id: kfNodeId,
                                        type: CanvasNodeType.Image,
                                        title: `S0${idx + 1} 首帧定妆图 · ${roleLabel || "分镜"}`,
                                        position: { x: colKfImgX, y },
                                        width: imgSpec.width,
                                        height: imgSpec.height,
                                        metadata: {
                                            status: shot.keyframeUrl ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                            ...(shot.keyframeUrl ? { content: shot.keyframeUrl, storageKey: shot.keyframeStorageKey } : {}),
                                            model: effectiveConfig.imageModel || effectiveConfig.model,
                                            size: computeMediaSize("2k", projectState.aspectRatio),
                                            quality: effectiveConfig.quality && effectiveConfig.quality !== "auto" ? effectiveConfig.quality : "high",
                                            count: 1,
                                            prompt: kfPromptText,
                                            groupId: groupNodeId,
                                            workflowGroupId: wfGroupId,
                                            ecommerceRole: "keyframe_image",
                                            remark: "可选：先出图核对产品外观与色温一致",
                                        },
                                    });
                                    newConns.push({ id: nanoid(), fromNodeId: kfPromptNodeId, toNodeId: kfNodeId });
                                    if (refNodeId) newConns.push({ id: nanoid(), fromNodeId: refNodeId, toNodeId: kfNodeId });
                                    if (bibleNodeId) newConns.push({ id: nanoid(), fromNodeId: bibleNodeId, toNodeId: kfNodeId });
                                }
                            }

                            // 视频动作提示词 Text 节点
                            let vidPromptNodeId = shot.videoPromptNodeId && nodesRef.current.some((n) => n.id === shot.videoPromptNodeId) ? shot.videoPromptNodeId : "";
                            if (vidPromptNodeId) {
                                setNodes((prev) => prev.map((n) => (n.id === vidPromptNodeId ? { ...n, metadata: { ...n.metadata, content: shot.visualPrompt, groupId: groupNodeId } } : n)));
                            } else {
                                vidPromptNodeId = `text-ecom-vp-${Date.now()}-${idx}-${nanoid(4)}`;
                                newNodes.push({
                                    id: vidPromptNodeId,
                                    type: CanvasNodeType.Text,
                                    title: `S0${idx + 1} 视频提示词 · ${shot.duration}s`,
                                    position: { x: colVidPromptX, y },
                                    width: textW,
                                    height: Math.min(textSpec.height, 210),
                                    metadata: {
                                        status: NODE_STATUS_SUCCESS,
                                        content: shot.visualPrompt,
                                        groupId: groupNodeId,
                                        workflowGroupId: wfGroupId,
                                        ecommerceRole: "video_prompt",
                                        remark: shot.voiceover ? `剪辑口播参考：${shot.voiceover}` : undefined,
                                    },
                                });
                            }

                            // 分镜视频 Video 节点：同场景勾选「尾帧接力」才连上一镜并开「尾帧+原图叠加」；跨场景直接用对应真实单图直起，全片共享同一 Muse 线程保色温
                            const existingVid = shot.canvasNodeId ? nodesRef.current.find((n) => n.id === shot.canvasNodeId) : undefined;
                            const vidId = existingVid ? existingVid.id : `video-ecom-shot-${Date.now()}-${idx}-${nanoid(4)}`;
                            const desiredContinuity = idx > 0 && shot.sameSceneAsPrev ? ("both" as const) : ("ref-only" as const);
                            const modeBadge = desiredContinuity === "both" ? `尾帧接力 S0${idx}` : "真图直起";
                            const vidRemark = shot.voiceover
                                ? `${modeBadge} · 口播参考(${shot.duration}s)：${shot.voiceover}`
                                : `${modeBadge} · 第${idx + 1}镜 ${shot.duration}s`;
                            if (!existingVid) {
                                newNodes.push({
                                    id: vidId,
                                    type: CanvasNodeType.Video,
                                    title: `S0${idx + 1} [${roleLabel || "分镜"}] · ${shot.duration}s`,
                                    position: { x: colVidX, y },
                                    width: videoSpec.width,
                                    height: videoSpec.height,
                                    metadata: {
                                        prompt: shot.visualPrompt,
                                        status: shot.videoUrl ? NODE_STATUS_SUCCESS : NODE_STATUS_IDLE,
                                        ...(shot.videoUrl ? { content: shot.videoUrl, storageKey: shot.videoStorageKey } : {}),
                                        model: effectiveConfig.videoModel || "muse-video",
                                        size: projectState.aspectRatio,
                                        seconds: String(Math.min(60, Math.max(3, shot.duration || 6))),
                                        vquality: effectiveConfig.vquality || "720p",
                                        fps: effectiveConfig.videoFps || "30",
                                        generateAudio: effectiveConfig.videoGenerateAudio || "true",
                                        watermark: effectiveConfig.videoWatermark || "off",
                                        videoMode: "frames_strict",
                                        continuityMode: desiredContinuity,
                                        groupId: groupNodeId,
                                        workflowGroupId: wfGroupId,
                                        ecommerceRole: "video_shot",
                                        remark: vidRemark,
                                    },
                                });
                                if (kfNodeId) newConns.push({ id: nanoid(), fromNodeId: kfNodeId, toNodeId: vidId });
                                newConns.push({ id: nanoid(), fromNodeId: vidPromptNodeId, toNodeId: vidId });
                                if (refNodeId) newConns.push({ id: nanoid(), fromNodeId: refNodeId, toNodeId: vidId });
                                if (bibleNodeId) newConns.push({ id: nanoid(), fromNodeId: bibleNodeId, toNodeId: vidId });
                            } else {
                                setNodes((prev) =>
                                    prev.map((n) =>
                                        n.id === vidId
                                            ? {
                                                  ...n,
                                                  metadata: {
                                                      ...n.metadata,
                                                      prompt: shot.visualPrompt,
                                                      seconds: String(Math.min(60, Math.max(3, shot.duration || 6))),
                                                      continuityMode: desiredContinuity,
                                                      remark: vidRemark,
                                                      groupId: groupNodeId,
                                                  },
                                              }
                                            : n,
                                    ),
                                );
                                // 同步换图：用户在策划台改了本镜选用的商品原图后，同步切换连线
                                if (refNodeId) {
                                    for (const otherRefNodeId of imageNodeIdByRefId.values()) {
                                        if (otherRefNodeId !== refNodeId) {
                                            removeConnPairs.add(`${otherRefNodeId}->${vidId}`);
                                        }
                                    }
                                    const hasRefLink =
                                        connectionsRef.current.some((c) => c.fromNodeId === refNodeId && c.toNodeId === vidId) ||
                                        newConns.some((c) => c.fromNodeId === refNodeId && c.toNodeId === vidId);
                                    if (!hasRefLink) {
                                        newConns.push({ id: nanoid(), fromNodeId: refNodeId, toNodeId: vidId });
                                    }
                                }
                            }
                            if (idx > 0 && prevVideoNodeId) {
                                if (shot.sameSceneAsPrev) {
                                    const hasLink =
                                        connectionsRef.current.some((c) => c.fromNodeId === prevVideoNodeId && c.toNodeId === vidId) ||
                                        newConns.some((c) => c.fromNodeId === prevVideoNodeId && c.toNodeId === vidId);
                                    if (!hasLink) {
                                        newConns.push({ id: nanoid(), fromNodeId: prevVideoNodeId, toNodeId: vidId });
                                    }
                                } else {
                                    removeConnPairs.add(`${prevVideoNodeId}->${vidId}`);
                                }
                            }
                            prevVideoNodeId = vidId;
                            return {
                                ...shot,
                                keyframePromptNodeId: kfPromptNodeId || undefined,
                                keyframeNodeId: kfNodeId || undefined,
                                videoPromptNodeId: vidPromptNodeId,
                                canvasNodeId: vidId,
                            };
                        });

                        // 打包进同一个原生 Group 分组容器，可直接拖动标题栏整组移动，并自动缩放居中到新分组
                        const existingMembers = nodesRef.current.filter((n) => n.type !== CanvasNodeType.Group && n.metadata?.groupId === groupNodeId);
                        const allGroupMembers = [...existingMembers, ...newNodes];
                        const wrapRect = allGroupMembers.length ? getGroupWrapRect(allGroupMembers) : null;
                        let targetGroupForFocus: CanvasNodeData | undefined = existingGroup;
                        if (wrapRect) {
                            if (existingGroup) {
                                targetGroupForFocus = { ...existingGroup, position: { x: wrapRect.x, y: wrapRect.y }, width: wrapRect.width, height: wrapRect.height };
                                setNodes((prev) => [
                                    ...prev.map((n) => (n.id === groupNodeId ? targetGroupForFocus! : n)),
                                    ...newNodes,
                                ]);
                            } else {
                                const groupNode: CanvasNodeData = {
                                    id: groupNodeId,
                                    type: CanvasNodeType.Group,
                                    title: `带货工作流 · ${projectState.productName || "未命名商品"}（拖动可整组移动）`,
                                    position: { x: wrapRect.x, y: wrapRect.y },
                                    width: wrapRect.width,
                                    height: wrapRect.height,
                                    metadata: { status: NODE_STATUS_SUCCESS, workflowGroupId: wfGroupId },
                                };
                                targetGroupForFocus = groupNode;
                                setNodes((prev) => [...prev, groupNode, ...newNodes]);
                            }
                        } else if (newNodes.length) {
                            setNodes((prev) => [...prev, ...newNodes]);
                        }
                        if (newConns.length || removeConnPairs.size) {
                            setConnections((prev) => [
                                ...prev.filter((c) => !removeConnPairs.has(`${c.fromNodeId}->${c.toNodeId}`)),
                                ...newConns,
                            ]);
                        }
                        if (targetGroupForFocus) {
                            setSelectedNodeIds(new Set([groupNodeId]));
                            // 视口自动聚焦到新打包的工作流分组（为右侧 600px 抽屉留出空间）
                            const usableWidth = Math.max(400, size.width - 620);
                            const vp = focusViewportForNode(targetGroupForFocus, { width: usableWidth, height: size.height });
                            setViewport(vp);
                        }
                        return { ...projectState, workflowGroupId: wfGroupId, canvasGroupId: groupNodeId, bibleNodeId, images: updatedImages, shots: updatedShots };
                    }}
                    onComplete={async ({ title, videoUrl, videoBlob, aspectRatio, projectState, editingNodeId }) => {
                        const stored = await storeGeneratedVideo({ blob: videoBlob, url: videoUrl, mimeType: "video/mp4" });
                        if (editingNodeId) {
                            const newSlotId = nanoid();
                            setNodes((prev) =>
                                prev.map((item) => {
                                    if (item.id !== editingNodeId) return item;
                                    const existingVideos = item.metadata?.videos?.length
                                        ? item.metadata.videos
                                        : item.metadata?.content
                                          ? [
                                                {
                                                    id: item.metadata.primaryVideoId || nanoid(),
                                                    status: NODE_STATUS_SUCCESS,
                                                    content: item.metadata.content,
                                                    storageKey: item.metadata.storageKey,
                                                    naturalWidth: item.metadata.naturalWidth || item.width,
                                                    naturalHeight: item.metadata.naturalHeight || item.height,
                                                    bytes: item.metadata.bytes || 0,
                                                    mimeType: item.metadata.mimeType || "video/mp4",
                                                },
                                            ]
                                          : [];
                                    const newEntry = {
                                        id: newSlotId,
                                        status: NODE_STATUS_SUCCESS,
                                        content: stored.url,
                                        storageKey: stored.storageKey,
                                        naturalWidth: stored.width || item.width,
                                        naturalHeight: stored.height || item.height,
                                        bytes: stored.bytes,
                                        mimeType: stored.mimeType || "video/mp4",
                                    };
                                    return {
                                        ...item,
                                        title,
                                        metadata: {
                                            ...item.metadata,
                                            ...videoMetadata(stored),
                                            videos: [...existingVideos, newEntry],
                                            primaryVideoId: newSlotId,
                                            ecommerceProject: projectState,
                                        },
                                    };
                                }),
                            );
                            setExpandedBatchNodeIds((current) => new Set(current).add(editingNodeId));
                            return;
                        }
                        const spec = nodeSizeFromRatio(aspectRatio, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                        const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                        const blank = findBlankCanvasRect(nodesRef.current, spec.width, spec.height, center);
                        const newId = `video-ecom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
                        const slotId = nanoid();
                        const newNode: CanvasNodeData = {
                            id: newId,
                            type: CanvasNodeType.Video,
                            title,
                            position: { x: blank.x, y: blank.y },
                            width: spec.width,
                            height: spec.height,
                            metadata: {
                                ...videoMetadata(stored),
                                prompt: projectState.sellingPoints,
                                size: aspectRatio,
                                videos: [
                                    {
                                        id: slotId,
                                        status: NODE_STATUS_SUCCESS,
                                        content: stored.url,
                                        storageKey: stored.storageKey,
                                        naturalWidth: stored.width || spec.width,
                                        naturalHeight: stored.height || spec.height,
                                        bytes: stored.bytes,
                                        mimeType: stored.mimeType || "video/mp4",
                                    },
                                ],
                                primaryVideoId: slotId,
                                ecommerceProject: projectState,
                            },
                        };
                        const sourceConns: CanvasConnection[] = projectState.images
                            .map((img) => img.sourceNodeId)
                            .filter((sid): sid is string => Boolean(sid))
                            .map((sid) => ({ id: nanoid(), fromNodeId: sid, toNodeId: newId }));
                        setNodes((prev) => [...prev, newNode]);
                        if (sourceConns.length) setConnections((prev) => [...prev, ...sourceConns]);
                        setSelectedNodeIds(new Set([newId]));
                        setDialogNodeId(newId);
                    }}
                />
            </section>
        </main>
    );
}
