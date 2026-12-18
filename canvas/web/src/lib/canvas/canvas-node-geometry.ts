import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type ConnectionHandle, type ViewportTransform } from "@/types/canvas";

export function expandedVideoOffset(node: CanvasNodeData, index: number) {
    const count = node.metadata?.videos?.length || 1;
    const columns = Math.min(count, 4);
    const rows = Math.ceil(count / columns);
    const slot = index >= (rows - 1) * columns ? index + 1 : index;
    return { x: (slot % columns) * (node.width + 18), y: (Math.floor(slot / columns) - rows + 1) * (node.height + 18) };
}

export function nodeBounds(nodes: CanvasNodeData[]) {
    return nodes.reduce(
        (acc, node) => ({
            left: Math.min(acc.left, node.position.x),
            top: Math.min(acc.top, node.position.y),
            right: Math.max(acc.right, node.position.x + node.width),
            bottom: Math.max(acc.bottom, node.position.y + node.height),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
}

function containsCenter(group: CanvasNodeData, node: CanvasNodeData) {
    const centerX = node.position.x + node.width / 2;
    const centerY = node.position.y + node.height / 2;
    return centerX >= group.position.x && centerX <= group.position.x + group.width && centerY >= group.position.y && centerY <= group.position.y + group.height;
}

export function findGroupDropTarget(movedIds: Set<string>, nodes: CanvasNodeData[]) {
    if (nodes.some((node) => movedIds.has(node.id) && node.type === CanvasNodeType.Group)) return null;
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return null;
    // Walk backwards instead of copying and reversing; this runs on every drag frame.
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const group = nodes[index];
        if (group.type !== CanvasNodeType.Group || movedIds.has(group.id)) continue;
        if (movingNodes.some((node) => containsCenter(group, node))) return group;
    }
    return null;
}

export function snapNodesIntoGroup(movedIds: Set<string>, nodes: CanvasNodeData[], group: CanvasNodeData) {
    const movingNodes = nodes.filter((node) => movedIds.has(node.id) && node.type !== CanvasNodeType.Group);
    if (!movingNodes.length) return nodes;
    const pad = 24;
    const bounds = nodeBounds(movingNodes);
    const left = group.position.x + pad;
    const top = group.position.y + pad;
    const right = group.position.x + group.width - pad;
    const bottom = group.position.y + group.height - pad;
    const dx = bounds.right - bounds.left > right - left ? left - bounds.left : bounds.left < left ? left - bounds.left : bounds.right > right ? right - bounds.right : 0;
    const dy = bounds.bottom - bounds.top > bottom - top ? top - bounds.top : bounds.top < top ? top - bounds.top : bounds.bottom > bottom ? bottom - bounds.bottom : 0;
    return nodes.map((node) => {
        if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
        return { ...node, position: { x: node.position.x + dx, y: node.position.y + dy }, metadata: { ...node.metadata, groupId: group.id } };
    });
}

export const GROUP_WRAP_PADDING = 24;
export const GROUP_WRAP_TOP_PADDING = 52;

function selectedGroupIds(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    return new Set(nodes.filter((node) => selectedIds.has(node.id) && node.type === CanvasNodeType.Group).map((node) => node.id));
}

export function collectGroupMemberNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    const groups = selectedGroupIds(selectedIds, nodes);
    return nodes.filter((node) => node.type !== CanvasNodeType.Group && (selectedIds.has(node.id) || (node.metadata?.groupId != null && groups.has(node.metadata.groupId))));
}

export function getGroupWrapRect(members: CanvasNodeData[]) {
    const bounds = nodeBounds(members);
    return {
        x: bounds.left - GROUP_WRAP_PADDING,
        y: bounds.top - GROUP_WRAP_TOP_PADDING,
        width: bounds.right - bounds.left + GROUP_WRAP_PADDING * 2,
        height: bounds.bottom - bounds.top + GROUP_WRAP_TOP_PADDING + GROUP_WRAP_PADDING,
    };
}

export function canGroupSelectedNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    const members = collectGroupMemberNodes(selectedIds, nodes);
    if (members.length < 2) return false;
    const groupId = members[0].metadata?.groupId;
    return !groupId || members.some((node) => node.metadata?.groupId !== groupId);
}

export function canUngroupSelectedNodes(selectedIds: Set<string>, nodes: CanvasNodeData[]) {
    return nodes.some((node) => selectedIds.has(node.id) && (node.type === CanvasNodeType.Group || Boolean(node.metadata?.groupId)));
}

function emptyGroupIds(nodes: CanvasNodeData[], keepId?: string) {
    const used = new Set(nodes.flatMap((node) => (node.type !== CanvasNodeType.Group && node.metadata?.groupId ? [node.metadata.groupId] : [])));
    return new Set(nodes.filter((node) => node.type === CanvasNodeType.Group && node.id !== keepId && !used.has(node.id)).map((node) => node.id));
}

function withoutRemoved(nodes: CanvasNodeData[], connections: CanvasConnection[], removedIds: Set<string>) {
    return {
        nodes: nodes.filter((node) => !removedIds.has(node.id)),
        connections: connections.filter((connection) => !removedIds.has(connection.fromNodeId) && !removedIds.has(connection.toNodeId)),
    };
}

export function applyGroupSelection(selectedIds: Set<string>, nodes: CanvasNodeData[], connections: CanvasConnection[], group: CanvasNodeData) {
    const members = collectGroupMemberNodes(selectedIds, nodes);
    if (members.length < 2) return null;
    const memberIds = new Set(members.map((node) => node.id));
    const flattenedGroupIds = selectedGroupIds(selectedIds, nodes);
    const updated = nodes.filter((node) => !flattenedGroupIds.has(node.id)).map((node) => (memberIds.has(node.id) ? { ...node, metadata: { ...node.metadata, groupId: group.id } } : node));
    const insertAt = updated.findIndex((node) => memberIds.has(node.id));
    const withGroup = insertAt < 0 ? [...updated, group] : [...updated.slice(0, insertAt), group, ...updated.slice(insertAt)];
    const next = withoutRemoved(withGroup, connections, new Set([...flattenedGroupIds, ...emptyGroupIds(withGroup, group.id)]));
    return { ...next, selectedIds: [group.id] };
}

export function applyUngroupSelection(selectedIds: Set<string>, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const flattenedGroupIds = selectedGroupIds(selectedIds, nodes);
    if (!flattenedGroupIds.size && !nodes.some((node) => selectedIds.has(node.id) && node.metadata?.groupId)) return null;
    const releasedIds = new Set<string>();
    const updated = nodes
        .filter((node) => !flattenedGroupIds.has(node.id))
        .map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            if (!flattenedGroupIds.has(groupId) && !selectedIds.has(node.id)) return node;
            releasedIds.add(node.id);
            return { ...node, metadata: { ...node.metadata, groupId: undefined } };
        });
    const next = withoutRemoved(updated, connections, new Set([...flattenedGroupIds, ...emptyGroupIds(updated)]));
    return { ...next, selectedIds: next.nodes.filter((node) => selectedIds.has(node.id) || releasedIds.has(node.id)).map((node) => node.id) };
}

export function findContainingGroupId(node: CanvasNodeData, nodes: CanvasNodeData[]) {
    // Called once per moved node when a drag ends, so avoid copying the node list each time.
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const group = nodes[index];
        if (group.type === CanvasNodeType.Group && group.id !== node.id && containsCenter(group, node)) return group.id;
    }
    return undefined;
}

export function getConnectionTargetAnchor(node: CanvasNodeData, current: ConnectionHandle) {
    return {
        x: current.handleType === "source" ? node.position.x : node.position.x + node.width,
        y: node.position.y + node.height / 2,
    };
}

export function normalizeConnection(firstNodeId: string, secondNodeId: string, nodes: CanvasNodeData[], firstHandleType: "source" | "target") {
    const first = nodes.find((node) => node.id === firstNodeId);
    const second = nodes.find((node) => node.id === secondNodeId);
    if (!first || !second || first.id === second.id) return null;
    if (second.type === CanvasNodeType.Group) return null;
    if (first.type === CanvasNodeType.Config && second.type === CanvasNodeType.Config) return null;
    if (second.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id };
    if (first.type === CanvasNodeType.Config && firstHandleType === "target") return { fromNodeId: second.id, toNodeId: first.id };
    if (first.type === CanvasNodeType.Config) return { fromNodeId: first.id, toNodeId: second.id };
    return { fromNodeId: first.id, toNodeId: second.id };
}

export type FocusFrame = {
    // Screen-space room taken above/below the node by open overlays (hover toolbar, prompt panel), gaps included.
    above?: number;
    below?: number;
    // Fixed chrome covering the bottom edge of the canvas (dock), excluded from the usable area.
    bottomInset?: number;
};

// Viewport that centers the node (plus any open overlay above/below) in the usable canvas area, zoomed so the
// whole thing fits (the node itself is kept within 60% of the viewport). When an overlay is open below the node,
// the remaining space is split 3:1 so the panel sits closer to the bottom dock (half the usual bottom gap).
export function focusViewportForNode(node: Pick<CanvasNodeData, "position" | "width" | "height">, size: { width: number; height: number }, frame: FocusFrame = {}): ViewportTransform {
    const above = frame.above ?? 0;
    const below = frame.below ?? 0;
    const usableBottom = Math.max(0, size.height - (frame.bottomInset ?? 0));
    const nodeCenterX = node.position.x + node.width / 2;
    const nodeCenterY = node.position.y + node.height / 2;
    const verticalRoom = usableBottom * 0.92 - above - below;
    const k = Math.min(Math.max(Math.min((size.width * 0.6) / node.width, (size.height * 0.6) / node.height, verticalRoom / node.height), 0.05), 1);
    const groupHeight = above + node.height * k + below;
    const slack = usableBottom - groupHeight;
    const groupTop = slack * (below > 0 && slack > 0 ? 0.75 : 0.5);
    return { x: size.width / 2 - nodeCenterX * k, y: groupTop + groupHeight / 2 - nodeCenterY * k - (below - above) / 2, k };
}

export type BlankPlacementOptions = {
    padX?: number;
    padTop?: number;
    padBottom?: number;
};

type ObstacleRect = { left: number; top: number; right: number; bottom: number };

function buildNodeObstacleRect(node: CanvasNodeData): ObstacleRect {
    let left = node.position.x;
    let top = node.position.y - 48; // 预留节点顶部标题胶囊与 Group 标题栏高度
    let right = node.position.x + node.width;
    const bottom = node.position.y + node.height;

    const batchCount = Math.max(
        node.metadata?.images?.length || 0,
        node.metadata?.videos?.length || 0,
        node.metadata?.texts?.length || 0,
    );
    if (batchCount > 1) {
        const cols = Math.min(batchCount, 4);
        const rows = Math.ceil(batchCount / cols);
        right = Math.max(right, node.position.x + cols * (node.width + 18) - 18);
        top = Math.min(top, node.position.y - (rows - 1) * (node.height + 18) - 48);
    }
    return { left, top, right, bottom };
}

/**
 * 在无限画布上为新节点/节点链寻找真正无遮挡的空白区域左上角坐标。
 * 同时避让已有节点、Group 分组框、批量展开卡片，并为节点下方弹出的提示词输入面板预留缓冲空间。
 */
export function findBlankCanvasRect(
    existingNodes: CanvasNodeData[],
    blockWidth: number,
    blockHeight: number,
    preferredCenter: { x: number; y: number },
    options?: BlankPlacementOptions,
): { x: number; y: number; moved: boolean } {
    const cand0 = {
        x: Math.round(preferredCenter.x - blockWidth / 2),
        y: Math.round(preferredCenter.y - blockHeight / 2),
    };
    if (!existingNodes.length) {
        return { ...cand0, moved: false };
    }

    const padX = options?.padX ?? 160;
    const padTop = options?.padTop ?? 130;
    const padBottom = options?.padBottom ?? 260;

    const obstacles = existingNodes.map(buildNodeObstacleRect);

    const isFree = (x: number, y: number) => {
        const cLeft = x - padX;
        const cRight = x + blockWidth + padX;
        const cTop = y - padTop;
        const cBottom = y + blockHeight + padBottom;
        for (let i = 0; i < obstacles.length; i += 1) {
            const obs = obstacles[i];
            if (cRight > obs.left && cLeft < obs.right && cBottom > obs.top && cTop < obs.bottom) {
                return false;
            }
        }
        return true;
    };

    if (isFree(cand0.x, cand0.y)) {
        return { ...cand0, moved: false };
    }

    const candidates: Array<{ x: number; y: number }> = [];

    // 1. 优先尝试当前视野附近节点簇的右侧与下方整齐对齐空白位
    const nearbyRadiusX = 1800;
    const nearbyRadiusY = 1400;
    const nearbyObs = obstacles.filter(
        (o) =>
            o.right >= preferredCenter.x - nearbyRadiusX &&
            o.left <= preferredCenter.x + nearbyRadiusX &&
            o.bottom >= preferredCenter.y - nearbyRadiusY &&
            o.top <= preferredCenter.y + nearbyRadiusY,
    );
    if (nearbyObs.length > 0) {
        const local = nearbyObs.reduce(
            (acc, o) => ({
                left: Math.min(acc.left, o.left),
                top: Math.min(acc.top, o.top),
                right: Math.max(acc.right, o.right),
                bottom: Math.max(acc.bottom, o.bottom),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const rightX = Math.round(local.right + padX + 40);
        const clampedCenterY = Math.round(
            Math.max(local.top + 48, Math.min(Math.max(local.top + 48, local.bottom - blockHeight), cand0.y)),
        );
        candidates.push(
            { x: rightX, y: clampedCenterY },
            { x: rightX, y: Math.round(local.top + 48) },
            { x: Math.round(Math.max(local.left, cand0.x)), y: Math.round(local.bottom + padTop + 60) },
            { x: Math.round(local.left), y: Math.round(local.bottom + padTop + 60) },
        );
    }

    // 2. 围绕当前视口中心向外逐圈扫描最近的空白区域
    const stepX = Math.max(240, Math.round((blockWidth + padX) * 0.65));
    const stepY = Math.max(240, Math.round((blockHeight + padBottom) * 0.65));
    for (let ring = 1; ring <= 8; ring += 1) {
        for (let dy = -ring; dy <= ring; dy += 1) {
            for (let dx = -ring; dx <= ring; dx += 1) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
                candidates.push({
                    x: cand0.x + dx * stepX,
                    y: cand0.y + dy * stepY,
                });
            }
        }
    }

    // 3. 全局画布边界右侧与下方兜底位（数学上 100% 不与任何现有节点重叠）
    const global = obstacles.reduce(
        (acc, o) => ({
            left: Math.min(acc.left, o.left),
            top: Math.min(acc.top, o.top),
            right: Math.max(acc.right, o.right),
            bottom: Math.max(acc.bottom, o.bottom),
        }),
        { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
    );
    const globalRightX = Math.round(global.right + padX + 60);
    candidates.push(
        {
            x: globalRightX,
            y: Math.round(Math.max(global.top + 48, Math.min(global.bottom, cand0.y))),
        },
        { x: globalRightX, y: Math.round(global.top + 48) },
        { x: Math.round(global.left), y: Math.round(global.bottom + padTop + 80) },
    );

    let best = { x: globalRightX, y: Math.round(global.top + 48) };
    let bestScore = Infinity;

    for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i];
        if (!isFree(c.x, c.y)) continue;
        const cx = c.x + blockWidth / 2;
        const cy = c.y + blockHeight / 2;
        const dist = Math.hypot(cx - preferredCenter.x, cy - preferredCenter.y);
        // 轻微偏向向右或向下自然排布，避免默认跑到既有工作流左侧上游后方
        const dirFactor =
            cx >= preferredCenter.x - 40 && cy >= preferredCenter.y - 140
                ? 0.85
                : cx < preferredCenter.x - 220
                  ? 1.25
                  : 1.0;
        const score = dist * dirFactor;
        if (score < bestScore) {
            bestScore = score;
            best = c;
        }
    }

    return { x: best.x, y: best.y, moved: true };
}
