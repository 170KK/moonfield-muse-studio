import { GROUP_WRAP_PADDING, GROUP_WRAP_TOP_PADDING, getGroupWrapRect, nodeBounds } from "@/lib/canvas/canvas-node-geometry";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";

const COL_GAP = 96;
const ROW_GAP = 72;
const BLOCK_GAP_X = 220;
const BLOCK_GAP_Y = 180;
const MAX_SHELF_WIDTH = 2800;

type PlacedBlock = {
    groupId?: string;
    memberIds: string[];
    positions: Map<string, { x: number; y: number }>;
    width: number;
    height: number;
    origTop: number;
    origLeft: number;
};

function naturalTitleOrder(a: CanvasNodeData, b: CanvasNodeData): number {
    return (a.title || "").localeCompare(b.title || "", "zh-CN", { numeric: true });
}

/**
 * 对单个独立任务块（或单个分组内部）执行 DAG 分列 + 同镜同行对齐排版，返回相对 (0, 0) 的坐标及宽高。
 */
function layoutTaskCluster(
    nodes: CanvasNodeData[],
    allConnections: CanvasConnection[],
): { positions: Map<string, { x: number; y: number }>; width: number; height: number } {
    const positions = new Map<string, { x: number; y: number }>();
    if (nodes.length === 0) return { positions, width: 0, height: 0 };
    if (nodes.length === 1) {
        positions.set(nodes[0].id, { x: 0, y: 0 });
        return { positions, width: nodes[0].width, height: nodes[0].height };
    }

    const idSet = new Set(nodes.map((n) => n.id));
    const conns = allConnections.filter(
        (c) => idSet.has(c.fromNodeId) && idSet.has(c.toNodeId) && c.fromNodeId !== c.toNodeId,
    );

    // 分组内全是无连线的素材卡片时，按紧凑网格排列
    if (conns.length === 0) {
        const sorted = [...nodes].sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        const cols = Math.min(4, Math.max(2, Math.ceil(Math.sqrt(sorted.length))));
        let rowY = 0;
        let maxW = 0;
        for (let i = 0; i < sorted.length; i += cols) {
            const slice = sorted.slice(i, i + cols);
            let rowX = 0;
            let rowMaxH = 0;
            for (const n of slice) {
                positions.set(n.id, { x: Math.round(rowX), y: Math.round(rowY) });
                rowX += n.width + COL_GAP;
                rowMaxH = Math.max(rowMaxH, n.height);
            }
            maxW = Math.max(maxW, rowX - COL_GAP);
            rowY += rowMaxH + ROW_GAP;
        }
        return { positions, width: Math.max(0, maxW), height: Math.max(0, rowY - ROW_GAP) };
    }

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const outMap = new Map<string, string[]>();
    const inMap = new Map<string, string[]>();
    for (const n of nodes) {
        outMap.set(n.id, []);
        inMap.set(n.id, []);
    }
    for (const c of conns) {
        outMap.get(c.fromNodeId)?.push(c.toNodeId);
        inMap.get(c.toNodeId)?.push(c.fromNodeId);
    }

    // 1. DAG 分列：
    // - Video -> Video（尾帧接力）保持在同一纵向视频列（step = 0）
    // - Image -> Video 且该视频同时连有单镜提示词 Text 时，预留中间提示词列（step = 2）
    const layer = new Map<string, number>();
    for (const n of nodes) layer.set(n.id, 0);

    const maxPasses = Math.min(nodes.length + 2, 32);
    for (let pass = 0; pass < maxPasses; pass += 1) {
        let changed = false;
        for (const c of conns) {
            const fromNode = nodeById.get(c.fromNodeId);
            const toNode = nodeById.get(c.toNodeId);
            let step = 1;
            if (fromNode?.type === CanvasNodeType.Video && toNode?.type === CanvasNodeType.Video) {
                step = 0;
            } else if (fromNode?.type === CanvasNodeType.Image && toNode?.type === CanvasNodeType.Video) {
                const videoInputs = inMap.get(toNode.id) || [];
                const hasSingleShotPrompt = videoInputs.some((id) => {
                    const up = nodeById.get(id);
                    return (
                        up?.type === CanvasNodeType.Text &&
                        up.metadata?.ecommerceRole !== "visual_bible" &&
                        (outMap.get(id)?.length || 0) <= 1
                    );
                });
                if (hasSingleShotPrompt) step = 2;
            }
            const uLayer = layer.get(c.fromNodeId) || 0;
            const vLayer = layer.get(c.toNodeId) || 0;
            if (vLayer < uLayer + step) {
                layer.set(c.toNodeId, uLayer + step);
                changed = true;
            }
        }
        if (!changed) break;
    }

    // 仅将「单镜专属提示词（无入边、只服务 1 个下游节点、非全局视觉锚点）」贴近下游前一列；
    // 全局共享母图和全片视觉锚点保持在第 0 列，绝不混进分镜提示词列。
    for (const n of nodes) {
        const ins = inMap.get(n.id) || [];
        const outs = outMap.get(n.id) || [];
        const isGlobalShared =
            outs.length >= 2 ||
            n.metadata?.ecommerceRole === "visual_bible" ||
            n.metadata?.ecommerceRole === "product_master";
        if (ins.length === 0 && outs.length === 1 && !isGlobalShared) {
            const targetLayer = layer.get(outs[0]) || 0;
            if (targetLayer > 1) {
                layer.set(n.id, targetLayer - 1);
            }
        }
    }

    const connectedNodes: CanvasNodeData[] = [];
    const looseInGroup: CanvasNodeData[] = [];
    for (const n of nodes) {
        const deg = (inMap.get(n.id)?.length || 0) + (outMap.get(n.id)?.length || 0);
        if (deg > 0) connectedNodes.push(n);
        else looseInGroup.push(n);
    }

    const colGroups = new Map<number, CanvasNodeData[]>();
    for (const n of connectedNodes) {
        const col = layer.get(n.id) || 0;
        const list = colGroups.get(col) || [];
        list.push(n);
        colGroups.set(col, list);
    }
    const sortedCols = Array.from(colGroups.keys()).sort((a, b) => a - b);
    const maxCol = sortedCols[sortedCols.length - 1] ?? 0;

    // 计算每一列的 X 起点与列宽
    const colX = new Map<number, number>();
    let cursorX = 0;
    for (const col of sortedCols) {
        colX.set(col, cursorX);
        const colW = Math.max(...colGroups.get(col)!.map((n) => n.width));
        cursorX += colW + COL_GAP;
    }
    let totalWidth = Math.max(0, cursorX - COL_GAP);

    // 2. 对最右侧主产出列（如分镜视频列）按尾帧链路拓扑 + 标题序号 + 原 Y 排序，建立「分镜行基线」
    const sinkColNodes = [...(colGroups.get(maxCol) || [])];
    const orderedSinks: CanvasNodeData[] = [];
    if (sinkColNodes.length > 0) {
        const sinkSet = new Set(sinkColNodes.map((n) => n.id));
        const sinkInDeg = new Map<string, number>();
        const sinkNext = new Map<string, string[]>();
        for (const n of sinkColNodes) {
            sinkInDeg.set(n.id, 0);
            sinkNext.set(n.id, []);
        }
        for (const c of conns) {
            if (sinkSet.has(c.fromNodeId) && sinkSet.has(c.toNodeId)) {
                sinkNext.get(c.fromNodeId)!.push(c.toNodeId);
                sinkInDeg.set(c.toNodeId, (sinkInDeg.get(c.toNodeId) || 0) + 1);
            }
        }
        const ready = sinkColNodes
            .filter((n) => (sinkInDeg.get(n.id) || 0) === 0)
            .sort((a, b) => a.position.y - b.position.y || naturalTitleOrder(a, b));
        const visited = new Set<string>();
        while (ready.length > 0) {
            const cur = ready.shift()!;
            if (visited.has(cur.id)) continue;
            visited.add(cur.id);
            orderedSinks.push(cur);
            const nextIds = sinkNext.get(cur.id) || [];
            const newlyReady: CanvasNodeData[] = [];
            for (const nid of nextIds) {
                const deg = (sinkInDeg.get(nid) || 1) - 1;
                sinkInDeg.set(nid, deg);
                if (deg <= 0 && !visited.has(nid)) {
                    const target = nodeById.get(nid);
                    if (target) newlyReady.push(target);
                }
            }
            newlyReady.sort((a, b) => a.position.y - b.position.y || naturalTitleOrder(a, b));
            ready.push(...newlyReady);
        }
        for (const n of sinkColNodes) {
            if (!visited.has(n.id)) orderedSinks.push(n);
        }
    }

    // 反向追踪每个上游节点主要服务哪一个分镜行（若只服务单一分镜行，则与该分镜同行水平对齐！）
    const rowIndexByNodeId = new Map<string, number>();
    orderedSinks.forEach((sink, idx) => rowIndexByNodeId.set(sink.id, idx));

    for (let cIdx = sortedCols.length - 2; cIdx >= 0; cIdx -= 1) {
        const col = sortedCols[cIdx];
        for (const n of colGroups.get(col)!) {
            const outs = outMap.get(n.id) || [];
            const isShared =
                outs.length >= 2 ||
                n.metadata?.ecommerceRole === "visual_bible" ||
                n.metadata?.ecommerceRole === "product_master";
            if (isShared || outs.length === 0) continue;
            const downstreamRows = new Set<number>();
            for (const oid of outs) {
                const r = rowIndexByNodeId.get(oid);
                if (r !== undefined) downstreamRows.add(r);
            }
            if (downstreamRows.size === 1) {
                rowIndexByNodeId.set(n.id, Array.from(downstreamRows)[0]);
            }
        }
    }

    // 计算每个分镜行的行高与起始 Y，使同一镜的「提示词 → 首帧图 → 视频」严格水平对齐
    const rowTopY = new Map<number, number>();
    let runningRowY = 0;
    for (let r = 0; r < orderedSinks.length; r += 1) {
        rowTopY.set(r, runningRowY);
        let rowMaxH = orderedSinks[r].height;
        for (const n of connectedNodes) {
            if (rowIndexByNodeId.get(n.id) === r) {
                rowMaxH = Math.max(rowMaxH, n.height);
            }
        }
        runningRowY += rowMaxH + ROW_GAP;
    }

    let maxBottom = 0;
    for (const col of sortedCols) {
        const x = colX.get(col) || 0;
        const colNodes = [...colGroups.get(col)!];
        colNodes.sort((a, b) => {
            const ra = rowIndexByNodeId.get(a.id);
            const rb = rowIndexByNodeId.get(b.id);
            if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
            // 第 0 列里商品母图排在视觉锚点上方
            const roleOrder = (n: CanvasNodeData) =>
                n.metadata?.ecommerceRole === "product_master" ? 0 : n.metadata?.ecommerceRole === "visual_bible" ? 1 : 0.5;
            const ro = roleOrder(a) - roleOrder(b);
            if (ro !== 0) return ro;
            return a.position.y - b.position.y || naturalTitleOrder(a, b);
        });

        let colCursorY = 0;
        for (const n of colNodes) {
            const assignedRow = rowIndexByNodeId.get(n.id);
            const desiredY = assignedRow !== undefined ? (rowTopY.get(assignedRow) ?? colCursorY) : colCursorY;
            const finalY = Math.max(colCursorY, desiredY);
            positions.set(n.id, { x: Math.round(x), y: Math.round(finalY) });
            colCursorY = finalY + n.height + ROW_GAP;
            maxBottom = Math.max(maxBottom, finalY + n.height);
        }
    }

    // 分组内若有未连线的散落补充节点，整齐排在该组底部
    if (looseInGroup.length > 0) {
        looseInGroup.sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y);
        let rowY = maxBottom > 0 ? maxBottom + ROW_GAP : 0;
        const cols = 4;
        for (let i = 0; i < looseInGroup.length; i += cols) {
            const slice = looseInGroup.slice(i, i + cols);
            let rowX = 0;
            let rowMaxH = 0;
            for (const n of slice) {
                positions.set(n.id, { x: Math.round(rowX), y: Math.round(rowY) });
                rowX += n.width + COL_GAP;
                rowMaxH = Math.max(rowMaxH, n.height);
            }
            totalWidth = Math.max(totalWidth, rowX - COL_GAP);
            rowY += rowMaxH + ROW_GAP;
            maxBottom = Math.max(maxBottom, rowY - ROW_GAP);
        }
    }

    return { positions, width: totalWidth, height: maxBottom };
}

export function autoArrangeCanvasNodes(
    allNodes: CanvasNodeData[],
    connections: CanvasConnection[],
    selectedIds?: Set<string>,
): CanvasNodeData[] {
    if (allNodes.length === 0) return allNodes;

    const rawSel = selectedIds || new Set<string>();
    const selectedGroupIds = new Set(
        allNodes.filter((n) => rawSel.has(n.id) && n.type === CanvasNodeType.Group).map((n) => n.id),
    );
    const singleGroupSelected = rawSel.size === 1 && selectedGroupIds.size === 1;
    const isPartialSelection = singleGroupSelected || rawSel.size >= 2;

    // 展开选中的 Group -> 包含其全部组内成员节点
    const targetNonGroupIds = new Set<string>();
    if (isPartialSelection) {
        for (const n of allNodes) {
            if (n.type === CanvasNodeType.Group) continue;
            if (rawSel.has(n.id) || (n.metadata?.groupId && selectedGroupIds.has(n.metadata.groupId))) {
                targetNonGroupIds.add(n.id);
            }
        }
    } else {
        for (const n of allNodes) {
            if (n.type !== CanvasNodeType.Group) targetNonGroupIds.add(n.id);
        }
    }

    const targetNodes = allNodes.filter((n) => targetNonGroupIds.has(n.id));
    if (targetNodes.length === 0) return allNodes;

    // 单选某一个 Group 点「整理」时，就在该 Group 原地整理内部节点并收紧外框，不乱跳位置
    let anchorX: number;
    let anchorY: number;
    if (singleGroupSelected) {
        const g = allNodes.find((n) => selectedGroupIds.has(n.id))!;
        anchorX = g.position.x + GROUP_WRAP_PADDING;
        anchorY = g.position.y + GROUP_WRAP_TOP_PADDING;
    } else {
        const b = nodeBounds(targetNodes);
        anchorX = b.left;
        anchorY = b.top;
    }

    const groupNodeById = new Map(
        allNodes.filter((n) => n.type === CanvasNodeType.Group).map((g) => [g.id, g]),
    );
    const groupByWorkflowId = new Map<string, string>();
    for (const g of groupNodeById.values()) {
        if (g.metadata?.workflowGroupId) {
            groupByWorkflowId.set(g.metadata.workflowGroupId, g.id);
        }
    }

    // 1. 先按显式 Group（及同 workflowGroupId 归属的现存 Group）聚合：组内节点永远锁在自己的组框里，绝不与外部混排！
    const membersByGroupId = new Map<string, CanvasNodeData[]>();
    const reunitedGroupByNodeId = new Map<string, string>();
    const ungroupedNodes: CanvasNodeData[] = [];
    for (const n of targetNodes) {
        const directGid = n.metadata?.groupId;
        const wfGid = !directGid && n.metadata?.workflowGroupId ? groupByWorkflowId.get(n.metadata.workflowGroupId) : undefined;
        const gid = directGid && groupNodeById.has(directGid) ? directGid : wfGid;
        if (gid && groupNodeById.has(gid)) {
            if (gid !== directGid) reunitedGroupByNodeId.set(n.id, gid);
            const list = membersByGroupId.get(gid) || [];
            list.push(n);
            membersByGroupId.set(gid, list);
        } else {
            ungroupedNodes.push(n);
        }
    }

    // 2. 对未打组的节点按「连通子图（连线关系 + workflowGroupId）」拆分为互不干扰的独立任务块
    const ungroupedIds = new Set(ungroupedNodes.map((n) => n.id));
    const parent = new Map<string, string>();
    const find = (x: string): string => {
        let cur = x;
        while (parent.get(cur) !== cur) {
            cur = parent.get(cur)!;
        }
        let walk = x;
        while (walk !== cur) {
            const next = parent.get(walk)!;
            parent.set(walk, cur);
            walk = next;
        }
        return cur;
    };
    const union = (a: string, b: string) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(rb, ra);
    };
    for (const n of ungroupedNodes) parent.set(n.id, n.id);

    for (const c of connections) {
        if (ungroupedIds.has(c.fromNodeId) && ungroupedIds.has(c.toNodeId)) {
            union(c.fromNodeId, c.toNodeId);
        }
    }
    const firstByWf = new Map<string, string>();
    for (const n of ungroupedNodes) {
        const wf = n.metadata?.workflowGroupId;
        if (!wf) continue;
        const prev = firstByWf.get(wf);
        if (prev) union(prev, n.id);
        else firstByWf.set(wf, n.id);
    }

    const compMap = new Map<string, CanvasNodeData[]>();
    for (const n of ungroupedNodes) {
        const root = find(n.id);
        const list = compMap.get(root) || [];
        list.push(n);
        compMap.set(root, list);
    }

    const blocks: PlacedBlock[] = [];
    const isolatedLooseNodes: CanvasNodeData[] = [];

    // 构造显式分组任务块（包含组外框的内边距尺寸）
    for (const [gid, members] of membersByGroupId.entries()) {
        const mb = nodeBounds(members);
        const local = layoutTaskCluster(members, connections);
        blocks.push({
            groupId: gid,
            memberIds: members.map((m) => m.id),
            positions: local.positions,
            width: local.width + GROUP_WRAP_PADDING * 2,
            height: local.height + GROUP_WRAP_TOP_PADDING + GROUP_WRAP_PADDING,
            origTop: mb.top,
            origLeft: mb.left,
        });
    }

    // 构造未打组的连通任务块 vs 完全孤立的单节点
    for (const compNodes of compMap.values()) {
        const hasInternalEdge =
            compNodes.length > 1 ||
            connections.some((c) => c.fromNodeId === compNodes[0].id || c.toNodeId === compNodes[0].id);
        if (!hasInternalEdge && compNodes.length === 1) {
            isolatedLooseNodes.push(compNodes[0]);
            continue;
        }
        const cb = nodeBounds(compNodes);
        const local = layoutTaskCluster(compNodes, connections);
        blocks.push({
            memberIds: compNodes.map((m) => m.id),
            positions: local.positions,
            width: local.width,
            height: local.height,
            origTop: cb.top,
            origLeft: cb.left,
        });
    }

    // 按原有视觉上下/左右顺序排列各个独立任务块，彼此留出充足间距，绝不混排
    blocks.sort((a, b) => {
        const bandA = Math.round(a.origTop / 240);
        const bandB = Math.round(b.origTop / 240);
        if (bandA !== bandB) return bandA - bandB;
        return a.origLeft - b.origLeft;
    });

    const nextPositions = new Map<string, { x: number; y: number }>();
    let shelfX = anchorX;
    let shelfY = anchorY;
    let shelfMaxH = 0;

    for (const block of blocks) {
        if (shelfX > anchorX && shelfX + block.width - anchorX > MAX_SHELF_WIDTH) {
            shelfX = anchorX;
            shelfY += shelfMaxH + BLOCK_GAP_Y;
            shelfMaxH = 0;
        }
        const innerOffsetX = block.groupId ? shelfX + GROUP_WRAP_PADDING : shelfX;
        const innerOffsetY = block.groupId ? shelfY + GROUP_WRAP_TOP_PADDING : shelfY;
        for (const [nid, relPos] of block.positions.entries()) {
            nextPositions.set(nid, {
                x: Math.round(innerOffsetX + relPos.x),
                y: Math.round(innerOffsetY + relPos.y),
            });
        }
        shelfX += block.width + BLOCK_GAP_X;
        shelfMaxH = Math.max(shelfMaxH, block.height);
    }

    let bottomAfterBlocks = blocks.length > 0 ? shelfY + shelfMaxH : anchorY;

    // 3. 完全独立的散落单节点整齐排在任务区下方网格
    if (isolatedLooseNodes.length > 0) {
        isolatedLooseNodes.sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        const colsPerRow = 5;
        let rowY = blocks.length > 0 ? bottomAfterBlocks + BLOCK_GAP_Y : anchorY;
        for (let i = 0; i < isolatedLooseNodes.length; i += colsPerRow) {
            const slice = isolatedLooseNodes.slice(i, i + colsPerRow);
            let rowX = anchorX;
            let rowMaxH = 0;
            for (const node of slice) {
                nextPositions.set(node.id, { x: Math.round(rowX), y: Math.round(rowY) });
                rowX += node.width + COL_GAP;
                rowMaxH = Math.max(rowMaxH, node.height);
            }
            rowY += rowMaxH + ROW_GAP;
        }
    }

    // 4. 先应用所有普通节点的新坐标（并补回曾被旧版排版拆散的 groupId），再把所有关联 Group 的外框紧贴重算包裹其组员！
    const movedNodes = allNodes.map((n) => {
        const pos = nextPositions.get(n.id);
        const reunitedGid = reunitedGroupByNodeId.get(n.id);
        if (!pos && !reunitedGid) return n;
        return {
            ...n,
            ...(pos ? { position: pos } : {}),
            ...(reunitedGid ? { metadata: { ...n.metadata, groupId: reunitedGid } } : {}),
        };
    });

    const affectedGroupIds = new Set<string>(membersByGroupId.keys());
    if (!isPartialSelection) {
        for (const g of groupNodeById.values()) affectedGroupIds.add(g.id);
    }

    return movedNodes.map((n) => {
        if (n.type !== CanvasNodeType.Group || !affectedGroupIds.has(n.id)) return n;
        const allMembers = movedNodes.filter((m) => m.type !== CanvasNodeType.Group && m.metadata?.groupId === n.id);
        if (allMembers.length === 0) return n;
        const rect = getGroupWrapRect(allMembers);
        return {
            ...n,
            position: { x: Math.round(rect.x), y: Math.round(rect.y) },
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        };
    });
}
