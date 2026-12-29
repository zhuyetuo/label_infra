import dayjs from "dayjs";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { recentLabels, rememberLabel } from "@/utils/recentLabels";
import LabelTreeSelect from "@/components/LabelTreeSelect";
import { Button, Checkbox, Dropdown, Input, InputNumber, Modal, Popconfirm, Popover, Select, Space, Table, Tag, Tooltip, Typography, message, type MenuProps } from "antd";
import request, { errMsg } from "@/utils/request";
import InlineGateControl, { GATE_PRESETS, evalInlineGate, type GatePresetKey, type InlineGateCfg, type SegPhysMetrics } from "@/components/InlineGateControl";
import { BarChartOutlined, CheckOutlined, DownOutlined, QuestionCircleOutlined, PauseCircleOutlined, PlayCircleOutlined, RetweetOutlined, WarningOutlined } from "@ant-design/icons";
import type { LabelDefinition, LabelItem } from "@/types";
import { TRACK_NAME, byId, descendantIds, isBehaviorTrack, trackOf } from "@/utils/labelTree";
import { REASON_LABEL, candTitle } from "@/utils/candReason";
import BoundaryEditsTag from "@/components/BoundaryEditsTag";
import { OVERLAP_KIND_NAME, computeOverlaps, type OverlapHit } from "@/utils/overlaps";

// 已标注片段列表：筛选、统计、AI 片段的人工确认/纠正都在这里。
// 标注和审核共用（审核 readOnly，只能看不能改）。

type SplitRow = LabelItem & {
  __isGroup?: boolean;
  __groupKey?: string;
  __depth?: number;
  __count?: number;
  __summary?: string;
  __collapsed?: boolean;
  __childIds?: number[];
  __pendingIds?: number[];
  __level?: number;
};

function parseSplitPath(lbl?: string | null): string[] | null {
  if (!lbl || !lbl.startsWith("S:")) return null;
  const parts = lbl.slice(2).split(">").map((s) => s.trim()).filter(Boolean);
  return parts.length ? parts : null;
}

function parseSpanTagMs(tag: string): [number, number] | null {
  const m = /^(\d+)-(\d+)$/.exec(tag);
  if (!m) return null;
  return [Number(m[1]) * 1000, Number(m[2]) * 1000];
}

function hashNegId(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return -((Math.abs(h) % 900000000) + 1000);
}

type SourceFilter =
  | "all"
  | "mark"
  | "mark_compound"
  | "mark_boundary"
  | "mark_unclear"
  | "mark_av_mismatch"
  | "mark_other"
  | "ai"
  | "ai_pending"
  | "ai_confirmed"
  | "ai_modified"
  | "ai_relabeled"
  | "from_cand"
  | "flagged"
  | "seg_approved"
  | "seg_unreviewed"
  /** 某个人审核通过的（项目页按「谁审核通过的」点进来） */
  | `seg_approved_by_${number}`
  | "human"
  | "uncertain"
  | "uncertain_no_view"
  | "uncertain_ambiguous"
  | "uncertain_needs_split"
  | "overlap";

const SOURCE_OPTIONS: { value: SourceFilter; label: string }[] = [
  { value: "all", label: "全部来源" },
  { value: "overlap", label: "⚠ 有重叠的" },
  { value: "flagged", label: "审核：退回（有问题）" },
  { value: "seg_approved", label: "审核：已通过" },
  { value: "seg_unreviewed", label: "审核：还没审" },
  { value: "ai", label: "AI 全部" },
  { value: "ai_pending", label: "AI 待确认" },
  { value: "ai_confirmed", label: "AI 已确认" },
  { value: "ai_modified", label: "AI 已纠正" },
  { value: "ai_relabeled", label: "AI 改了类别" },
  { value: "from_cand", label: "来自疑似片段" },
  { value: "human", label: "人工" },
  { value: "uncertain", label: "待定（全部）" },
  { value: "mark", label: "🔖 有备忘（全部）" },
  { value: "mark_compound", label: "备忘 · 复合类别要拆" },
  { value: "mark_boundary", label: "备忘 · 边界拿不准" },
  { value: "mark_unclear", label: "备忘 · 看不清狗" },
  { value: "mark_av_mismatch", label: "备忘 · 画面跟 IMU 对不上" },
  { value: "mark_other", label: "备忘 · 其它" },
  { value: "uncertain_no_view", label: "待定·没画面" },
  { value: "uncertain_ambiguous", label: "待定·看不清" },
  { value: "uncertain_needs_split", label: "待定·要细切" },
];

// 待定的三种情况。都不进训练集，但后续该怎么办完全不同，所以必须分开记、
// 而且每个界面上都要写明是哪一种，不然复看的人得逐条点进去才知道哪些还值得看：
//   没画面 —— 除非补拍否则永远定不了，可以直接跳过不用再看
//   看不清 —— 换个人、换个视角、放慢也许还能定，值得再看一遍
//   要细切 —— 已经确定是抓挠了，只是这一段里混了甩身体/走路，起止要调、要拆细，
//            纯粹是没时间做，不是判断不了。有空回来弄就行
const UNCERTAIN_KINDS = [
  { value: "no_view", short: "没画面", label: "画面里没拍到狗", hint: "镜头里根本没有狗，无从判断" },
  { value: "ambiguous", short: "看不清", label: "拍到了但看不准", hint: "像抓挠又不太像，定不下来" },
  {
    value: "needs_split",
    short: "要细切",
    label: "是抓挠，但起止要调 / 要拆细",
    hint: "确实是抓挠，只是这段里还混了甩身体、走路之类，起止要调、要拆成几段——暂时没时间，先挂着",
  },
] as const;
const kindOf = (v: string | null) => UNCERTAIN_KINDS.find((k) => k.value === v);

// 比这个短的空白不算"漏预测"（模型按窗口出结果，窗口边界处零点几秒的缝很正常）
const GAP_MIN_MS = 500;

export function formatMs(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const msPart = total % 1000;
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(msPart, 3)}`;
}

const fmtDur = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}min` : `${(ms / 1000).toFixed(2)}s`);

// 审核标「有问题」时的常见原因，点一下就行；不在里面的选「其他原因…」自己写
export const REVIEW_NOTE_PRESETS = ["类别错了", "起止不准", "混了别的动作", "不是这个动作", "附近还有漏标", "应该拆成几段"];

const isAi = (i: LabelItem) => i.source_type === "ai_generated";
// 「待定」压过 AI 的确认状态：人已经看过并给了结论（只是结论是"拿不准"），
// 不该再算进「AI 待确认」里催人确认
const aiState = (i: LabelItem): "pending" | "confirmed" | "modified" | null =>
  i.uncertain || !isAi(i) ? null : i.is_modified ? "modified" : (i.ai_confirmed || i.seg_status === "approved") ? "confirmed" : "pending";

function confColor(c: number): string {
  if (c >= 0.8) return "green";
  if (c >= 0.6) return "orange";
  return "red";
}

/** 合并区间算覆盖率和空白段，用来回答"整段都预测到了吗，漏了哪里" */
function coverage(items: LabelItem[], durationMs: number | null, focusWin?: { s: number; e: number } | null) {
  const lo = focusWin ? Math.max(0, focusWin.s) : 0;
  const hi = focusWin ? focusWin.e : durationMs;
  const sorted = items
    .map((i) => [Math.max(lo, i.start_time_ms), hi != null ? Math.min(hi, i.end_time_ms) : i.end_time_ms] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const covered = merged.reduce((acc, [s, e]) => acc + (e - s), 0);
  const gaps: { start: number; end: number }[] = [];
  let cursor = lo;
  for (const [s, e] of merged) {
    if (s - cursor >= GAP_MIN_MS) gaps.push({ start: cursor, end: s });
    cursor = Math.max(cursor, e);
  }
  if (hi != null && hi - cursor >= GAP_MIN_MS) gaps.push({ start: cursor, end: hi });
  return { covered, gaps };
}

/**
 * 🔖 备忘：看的时候发现、但暂时没空处理的问题（复合要拆太费时间、边界拿不准…），过很久回来也能按备忘找回来。可以打好几个。
 * 跟「待定」不是一回事——待定是「拿不准，不进训练集」，备忘只是记号，不影响导出。
 * 跟「有问题」也不是一回事——有问题是审核退回给标注员改，备忘不退回、不挡「通过」：全部通过了照样可以留几段备忘以后处理。
 */
export const MARK_KINDS = [
  { value: "compound", short: "复合", label: "复合类别：一段里混了好几个类别，要拆（切分费时间，先放着）", color: "purple" },
  { value: "boundary", short: "边界", label: "边界拿不准：在两个类别之间，很纠结", color: "gold" },
  { value: "unclear", short: "看不清", label: "看不清狗：太暗 / 被挡住 / 跑出画面，回头再看（还进训练集；不想让它进训练集就用「待定」）", color: "cyan" },
  { value: "av_mismatch", short: "画面≠IMU", label: "画面跟 IMU 对不上：可能戴错了 / 还没戴上 / 时间没对齐", color: "red" },
  { value: "other", short: "其它", label: "其它（写在备注里）", color: "default" },
] as const;
/** 上一次备忘勾了哪些（存在这台电脑上），下一条默认就是它 */
const LAST_MARKS_KEY = "segment-last-marks";
export const marksOf = (i: { marks?: string | null }) => (i.marks ? i.marks.split(",").filter(Boolean) : []);

/**
 * 改类别的记录（按项目记在本机）：最近 30 次「从什么改成什么」。
 * 猜这一条最可能改成什么：同一个原类别被改过的，取改得最多的那个；没有就取最近常改成的那个
 */
const RELABEL_KEY = (pk: number | string | null | undefined) => `smart-label:relabel-history:${pk ?? "-"}`;
function relabelHistory(pk: number | string | null | undefined): { from: number; to: number }[] {
  try { const v = JSON.parse(localStorage.getItem(RELABEL_KEY(pk)) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function rememberRelabel(pk: number | string | null | undefined, from: number, to: number) {
  if (from === to) return;
  try { localStorage.setItem(RELABEL_KEY(pk), JSON.stringify([...relabelHistory(pk), { from, to }].slice(-30))); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("smart-label:relabel-hist"));
}
export function guessRelabel(hist: { from: number; to: number }[], from: number): number | null {
  // 直接取「最近一次」改成的目标类别（先按同原类别找最近一次，没有就取全局最近一次），点完新类别立刻跟着换
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].from === from && hist[i].to !== from) return hist[i].to;
  }
  for (let i = hist.length - 1; i >= 0; i--) {
    if (hist[i].to !== from) return hist[i].to;
  }
  return null;
}

interface Props {
  items: LabelItem[];
  labels: LabelDefinition[];
  /** 这个任务属于哪个项目：「最近用过的类别」按项目分开记（不同项目标签模板不同） */
  projectKey?: number | string | null;
  readOnly?: boolean;
  /** 当前标注窗口（只标其中一段时）：跨出窗口的长片段主显窗内有效时长，跳转/循环也自动限制在窗内 */
  focusWin?: { s: number; e: number } | null;
  /** IMU 总时长，算覆盖率用；没有 CSV 时为 null */
  durationMs: number | null;
  colorOf: (labelId: number) => string;
  nameOf: (labelId: number) => string;
  onSeek: (ms: number) => void;
  /** 区间循环播放某段（反复看起止对不对）；传 null 停止。当前循环的区间用 loopRange 传回来高亮 */
  onLoop?: (range: { startMs: number; endMs: number } | null) => void;
  loopRange?: { startMs: number; endMs: number } | null;
  isPlaying?: boolean;
  /** 改类别/起止/确认状态。改类别或起止时调用方负责把 AI 片段标成"已纠正"并清掉确认 */
  onUpdate: (
    ids: number[],
    patch: Partial<
      Pick<LabelItem, "label_id" | "start_time_ms" | "end_time_ms" | "ai_confirmed" | "uncertain" | "uncertain_reason" | "marks" | "mark_note">
    >
  ) => void;
  onDelete: (id: number) => void;
  /** 一键去重（给了才显示按钮）：同类重叠并成一条、父子压在一起删粗的、活动压在具体行为下挖空切分 */
  onDedupe?: () => Promise<void>;
  /** 挖空活动：把压在具体行为下面的「活动 / 静止/休息」按重叠处切成多段 */
  onCarveMotion?: () => Promise<void>;
  /** 合并相邻同类别片段：传入要合并的多组片段 id */
  onMergeAdjacent?: (groups: number[][]) => Promise<void>;
  /** 智能切无信号：自动检测三轴全零断流区间，切开片段并自动标出「无信号」 */
  onTrimZeroSignal?: () => Promise<void>;
  /** 冲突/重叠解决：由 winner 覆盖 loser（自动裁剪/拆分/删除 loser 的重叠部分） */
  onResolveOverlap?: (winnerId: number, loserId: number) => Promise<void>;
  /** 训练集抽检模式：属于当前数据集的片段 id 集合、已抽检的 id 集合，以及切换回调 */
  datasetSegIds?: Set<number>;
  checkedSegIds?: Set<number>;
  onToggleCheckedSeg?: (itemId: number, checked: boolean) => void;
  /** 只读时也能删（管理员 / 审核员直接删到服务器，不用认领）。删前都要确认 */
  canDeleteReadOnly?: boolean;
  /** 拆开这一段：播放线压在这段上就从播放线拆，否则对半拆 */
  onSplit?: (id: number) => void;
  /** AI 自动把超长脏片段细分成 抓挠 + 活动 子段 */
  onAiSplit?: (id: number, mode?: "auto" | "bark") => void | Promise<void>;
  /** 把 AI细分 目录下的子段合回原来的 1 条原段 */
  onAiSplitRevert?: (itemIds: number[]) => void | Promise<void>;
  /** 夜视增强：把这一段黑得看不见的画面捞出来看清楚（夜里那几路才用得上）。
   *  给的是整段起止，不是中点——抓挠是动作，单帧判不出来，得能循环播放 */
  onLowlight?: (startMs: number, endMs: number) => void;
  /** 从候选确认上来的片段：退回去重新判断（删掉这条 + 那条候选回到待确认） */
  onReturnToCandidate?: (i: LabelItem) => void | Promise<void>;
  /** 刚重跑出来、跟人工已定片段撞上的那些：标个「疑似重复」好逐条对比 */
  dupIds?: Set<number>;
  /** 在"未预测片段"视图里给一段空白补上标签，直接生成一条人工片段 */
  onCreate?: (startMs: number, endMs: number, labelId: number) => void;
  /** 打开时默认只看这几个标签（皮肤评估的跟踪表跳过来复看抓挠时用），之后用户可以自己改 */
  initialFilterLabels?: number[];
  /** 给了就把这里的类别 / 来源筛选记在 sessionStorage（按任务）：刷新回来还是刚才那个筛选；
   *  换个标签页 / 下次从别的筛选点进来不受影响 */
  persistKey?: string | null;
  /** 审核标「有问题」/ 清掉。不给就不显示那个按钮（没权限的人）。note=null 是清掉 */
  onReviewNote?: (item: LabelItem, note: string | null) => void;
  /** 只有清掉的权限（标注员改好了）：不显示「有问题」，只显示「已改好」 */
  reviewNoteClearOnly?: boolean;
  /** 片段级「通过」（审核员 / 管理员）。ok = false 是撤销通过。给了才显示按钮 */
  onSegApprove?: (item: LabelItem, ok: boolean) => void;
  /** 管理员复查：别人通过的这条有问题，退回给原来通过它的人重审（note = 为什么） */
  onSendBackReviewer?: (item: LabelItem, note: string | null) => void;
  /** 只看模式下改类别（直接落库）。不给就只能在编辑模式改 */
  onRelabelRemote?: (item: LabelItem, labelId: number) => void | Promise<void>;
  /** 只看模式下打标记（直接落库）。编辑模式走 onUpdate 跟着草稿存 */
  onMarksRemote?: (item: LabelItem, marks: string[], note: string | null) => void | Promise<void>;
  /** 打开时先只看被标有问题的（标注员拿到被退回的任务） */
  initialFlaggedOnly?: boolean;
  /**
   * 筛选那一排渲染到哪儿。给了就 portal 到折叠面板的标题行上，跟
   * 「已标注片段（38）」拼一行——工作台里高度是最紧的资源，这排单独占一行不值当
   */
  controlsPortalTarget?: HTMLElement | null;
  /**
   * 从别处点「去修」进来时定位到的时刻（相对样本起点的毫秒）。
   * 命中它的那条片段排到最前并高亮——不然人得在几十上百条里自己找刚点的是哪条。
   */
  focusMs?: number | null;
  taskId?: number | null;
  /** 筛选（类别 / 来源 / 置信度）变了告诉外面：列表里留下的这些片段 id，工作台让波形图也只画它们；null = 没筛 */
  onFilterChange?: (itemIds: Set<number> | null) => void;
  /** 人工标注模式：没选类别时 AI 的片段先藏起来（列表和波形都不显示），从零自己标；
   *  选了类别（比如抓挠）就把这几类的 AI 片段拿出来当参考——半自动 */
  manualMode?: boolean;
  /** 外部（如波形浮窗、只读快捷改类别）刚改过的片段 id，同样无视筛选保留显示 */
  externalJustEditedIds?: Set<number>;
  onClearExternalJustEdited?: () => void;
}

export default function SegmentPanel({
  onFilterChange,
  manualMode,
  items,
  labels,
  readOnly,
  focusWin,
  durationMs,
  colorOf,
  nameOf,
  onSeek,
  onLoop,
  loopRange,
  isPlaying,
  onUpdate,
  onDelete,
  datasetSegIds,
  checkedSegIds,
  onToggleCheckedSeg,
  canDeleteReadOnly,
  onRelabelRemote,
  onMarksRemote,
  onDedupe,
  onCarveMotion,
  onMergeAdjacent,
  onTrimZeroSignal,
  onResolveOverlap,
  onSplit,
  onAiSplit,
  onAiSplitRevert,
  onLowlight,
  onReturnToCandidate,
  dupIds,
  onCreate,
  initialFilterLabels,
  persistKey,
  onReviewNote,
  onSegApprove,
  onSendBackReviewer,
  reviewNoteClearOnly,
  initialFlaggedOnly,
  controlsPortalTarget,
  focusMs,
  taskId,
  projectKey,
  externalJustEditedIds,
  onClearExternalJustEdited,
}: Props) {
  const labelMap = useMemo(() => byId(labels), [labels]);
  const usedTracks = useMemo(() => new Set(labels.map((l) => trackOf(labelMap, l.id)).filter(Boolean)), [labels, labelMap]);
  // 统计当前列表里压在具体行为（抓挠/舔/啃…）下面的「活动 / 静止/休息」段数，方便一键挖空拆段
  const nMotionOverlap = useMemo(() => {
    const behaviors = items.filter((i) => isBehaviorTrack(labelMap, i.label_id));
    if (!behaviors.length) return 0;
    let n = 0;
    for (const m of items) {
      if (trackOf(labelMap, m.label_id) !== "motion") continue;
      if (behaviors.some((b) => Math.min(m.end_time_ms, b.end_time_ms) - Math.max(m.start_time_ms, b.start_time_ms) >= 200)) {
        n += 1;
      }
    }
    return n;
  }, [items, labelMap]);
  // 相邻同类别合并推荐：默认间隔 ≤ 1.5s（含首尾紧挨着 / 轻微重叠），与后端 _merge_adjacent_task 规则一致：
  // 1) 跳过存疑片段（uncertain）；
  // 2) 中间不能夹着「未佩戴 / 无信号」（device 轨）、同轨异类片段，或运动轨与具体行为轨互相隔断。
  const [mergeGapMs, setMergeGapMs] = useState(1500);
  const [mergePopOpen, setMergePopOpen] = useState(false);
  const adjacentGroups = useMemo(() => {
    const byLabel = new Map<number, LabelItem[]>();
    for (const it of items) {
      if (it.uncertain) continue;
      const arr = byLabel.get(it.label_id) ?? [];
      arr.push(it);
      byLabel.set(it.label_id, arr);
    }
    const groups: {
      key: string;
      labelId: number;
      ids: number[];
      count: number;
      startMs: number;
      endMs: number;
      maxGapMs: number;
    }[] = [];
    for (const [lid, list] of byLabel.entries()) {
      if (list.length < 2) continue;
      const sorted = [...list].sort((a, b) => a.start_time_ms - b.start_time_ms || a.end_time_ms - b.end_time_ms);
      const tr = trackOf(labelMap, lid);
      const myIsBeh = isBehaviorTrack(labelMap, lid);
      let cluster: LabelItem[] = [sorted[0]];
      let clusterEnd = sorted[0].end_time_ms;
      let clusterMaxGap = 0;
      const flush = () => {
        if (cluster.length >= 2) {
          groups.push({
            key: `${lid}:${cluster[0].id}`,
            labelId: lid,
            ids: cluster.map((x) => x.id),
            count: cluster.length,
            startMs: cluster[0].start_time_ms,
            endMs: clusterEnd,
            maxGapMs: clusterMaxGap,
          });
        }
      };
      for (let idx = 1; idx < sorted.length; idx++) {
        const cur = sorted[idx];
        const gap = cur.start_time_ms - clusterEnd;
        let blocked = false;
        if (gap > mergeGapMs) {
          blocked = true;
        } else if (gap > 0) {
          blocked = items.some((o) => {
            if (o.label_id === lid) return false;
            if (Math.min(o.end_time_ms, cur.start_time_ms) <= Math.max(o.start_time_ms, clusterEnd)) {
              return false;
            }
            const oTr = trackOf(labelMap, o.label_id);
            const oIsBeh = isBehaviorTrack(labelMap, o.label_id);
            return (
              oTr === "device" ||
              oTr === tr ||
              (tr === "motion" && oIsBeh) ||
              (myIsBeh && oTr === "motion")
            );
          });
        }
        if (!blocked) {
          cluster.push(cur);
          clusterEnd = Math.max(clusterEnd, cur.end_time_ms);
          clusterMaxGap = Math.max(clusterMaxGap, Math.max(0, gap));
        } else {
          flush();
          cluster = [cur];
          clusterEnd = cur.end_time_ms;
          clusterMaxGap = 0;
        }
      }
      flush();
    }
    return groups.sort((a, b) => a.startMs - b.startMs);
  }, [items, labelMap, mergeGapMs]);
  const adjGroupByItemId = useMemo(() => {
    const m = new Map<number, (typeof adjacentGroups)[number]>();
    for (const g of adjacentGroups) {
      for (const id of g.ids) m.set(id, g);
    }
    return m;
  }, [adjacentGroups]);
  const isLooping = (startMs: number, endMs: number) =>
    loopRange != null && loopRange.startMs === startMs && loopRange.endMs === endMs;
  // 每行的"循环播放"按钮：只有真正在播放且处于该段循环时才显示红色「停止播放」；
  // 预览/暂停态显示显眼的蓝色「▶ 循环播放」，点一下直接开播
  const loopButton = (startMs: number, endMs: number) =>
    onLoop ? (
      isLooping(startMs, endMs) && isPlaying ? (
        <Button
          size="small"
          type="primary"
          danger
          style={{ paddingInline: 8, height: 22, fontSize: 12 }}
          icon={<PauseCircleOutlined />}
          onClick={() => onLoop(null)}
        >
          停止
        </Button>
      ) : (
        <Button
          size="small"
          type="primary"
          style={{ paddingInline: 8, height: 22, fontSize: 12 }}
          icon={<PlayCircleOutlined />}
          onClick={() => onLoop({ startMs, endMs })}
        >
          循环播放
        </Button>
      )
    ) : null;
  const saved = useMemo<{ labels?: number[]; source?: SourceFilter } | null>(() => {
    if (!persistKey) return null;
    try {
      return JSON.parse(sessionStorage.getItem(persistKey) || "null");
    } catch {
      return null;
    }
  }, [persistKey]);
  // 从哪个类别点进来的（项目页筛了饮水 / 点了饮水标签）就看哪一类；没带类别进来时才用记住的（刷新回来那份）。
  // 原来记住的优先，结果上回在这个任务里看的是「全部类别」，这回从「饮水」点进来还是全部，饮水那几段淹在里面
  const [filterLabels, setFilterLabels] = useState<number[]>(
    initialFilterLabels?.length ? initialFilterLabels : saved?.labels ?? []);
  // 层级：筛「舔」把「舔-前爪」「舔-前左爪」一起带上（标了细的也算上级）
  const filterLabelSet = useMemo(() => descendantIds(labels, filterLabels), [labels, filterLabels]);
  // 换任务（比如从跟踪表连着看好几条）时把默认筛选重新套上；这个任务记过自己的筛选（刷新回来）就用记的
  useEffect(() => {
    if (initialFilterLabels?.length) setFilterLabels(initialFilterLabels);
    else if (saved?.labels) setFilterLabels(saved.labels);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialFilterLabels]);
  // "未预测片段"不是模型的类别，单独一个视图：打开后表格列的是空白段而不是标注
  const [viewGaps, setViewGaps] = useState(false);
  const [filterSource, setFilterSource] = useState<SourceFilter>(initialFlaggedOnly ? "flagged" : saved?.source ?? "all");
  useEffect(() => {
    if (!persistKey) return;
    try {
      sessionStorage.setItem(persistKey, JSON.stringify({ labels: filterLabels, source: filterSource }));
    } catch {
      /* 存不了就算了 */
    }
  }, [persistKey, filterLabels, filterSource]);
  useEffect(() => {
    if (initialFlaggedOnly) setFilterSource("flagged");
  }, [initialFlaggedOnly]);
  // 「其他原因…」时弹框写一句
  const [noteFor, setNoteFor] = useState<LabelItem | null>(null);
  const [noteText, setNoteText] = useState("");
  const [minConf, setMinConf] = useState<number | null>(null);
  const [maxConf, setMaxConf] = useState<number | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [editing, setEditing] = useState<LabelItem | null>(null);
  const [editStart, setEditStart] = useState(0);
  const [editEnd, setEditEnd] = useState(0);

  // 刚在这一屏改过的片段（改了类别、或标了待定）。筛选着「抓挠」时把一条改成
  // 「甩身体」，它立刻就不满足筛选条件了——要是直接消失，人根本确认不了自己
  // 刚才改成了什么。这里把这些 id 记下来，无视筛选一直显示，直到手动收起。
  const [justEditedLocal, setJustEdited] = useState<Set<number>>(new Set());
  const justEdited = useMemo(() => {
    if (!externalJustEditedIds || externalJustEditedIds.size === 0) return justEditedLocal;
    const merged = new Set(justEditedLocal);
    for (const id of externalJustEditedIds) merged.add(id);
    return merged;
  }, [justEditedLocal, externalJustEditedIds]);
  const update: Props["onUpdate"] = (ids, patch) => {
    // 只有"会让它从当前筛选里掉出去"的改动才需要留住；确认/取消确认不算
    if (patch.label_id != null || patch.uncertain != null) {
      setJustEdited((prev) => new Set([...prev, ...ids]));
    }
    onUpdate(ids, patch);
  };
  // 勾选里不能留着已经不存在的片段（删掉的、退回候选的）——留着的话
  // 「已选 12 条」点下去只改到 9 条，人以为改全了
  useEffect(() => {
    setPicked((prev) => {
      const alive = new Set(items.map((i) => i.id));
      const next = prev.filter((id) => alive.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [items]);

  // 换任务时工作台会先把 items 清空再灌新的，借这个时机清掉，别把上一个任务的
  // id 带过来（片段 id 是全局唯一的，串不了行，但计数会不对）
  const empty = items.length === 0;
  useEffect(() => {
    if (empty) setJustEdited(new Set());
  }, [empty]);

  // 从别处点「去修」进来时，focusMs 是那一条片段的起点。把命中它的那条排到最前，
  // 不然人得在几十上百条里自己找刚才点的是哪一条——而这一步恰恰是"就地改"这件事
  // 唯一的意义。命中的定义放宽到"包含这一刻"，导出时被挖过洞的片段起点会有几十
  // 毫秒偏差，严格相等匹配不上。
  // 完全重复的那几条（同类别 + 同起 + 同止）：第一条不标，后面的标出来。
  // 只认"完全一样"——差一毫秒也可能真是连着的两次动作，该不该并只有人知道
  const exactDupIds = useMemo(() => {
    const seen = new Set<string>();
    const out = new Set<number>();
    for (const i of [...items].sort((a, b) => a.id - b.id)) {
      const k = `${i.label_id}@${i.start_time_ms}-${i.end_time_ms}`;
      if (seen.has(k)) out.add(i.id);
      else seen.add(k);
    }
    return out;
  }, [items]);

  const sorted = useMemo(() => {
    const base = [...items].sort((a, b) => a.start_time_ms - b.start_time_ms);
    if (focusMs == null) return base;
    const hit = (i: LabelItem) => i.start_time_ms - 1500 <= focusMs && focusMs <= i.end_time_ms + 1500;
    const near = (i: LabelItem) => Math.abs(i.start_time_ms - focusMs);
    const hits = base.filter(hit).sort((a, b) => near(a) - near(b));
    if (hits.length === 0) return base;
    const ids = new Set(hits.map((h) => h.id));
    return [...hits, ...base.filter((i) => !ids.has(i.id))];
  }, [items, focusMs]);

  // 同一轨上互相重叠的片段（同类重复 / 父子 / 类别冲突）：每行标出来跟谁重叠、重叠多少
  const overlaps = useMemo(() => computeOverlaps(items, labelMap), [items, labelMap]);
  const nOverlap = overlaps.size;
  // 行里的「重叠」标：鼠标放上去列出跟哪几段重叠、重叠几秒、各占多少；点某一条就循环那一段
  const overlapTag = (i: LabelItem, hits: OverlapHit[]) => {
    const worst = hits.some((h) => h.kind === "conflict") ? "conflict" : hits.some((h) => h.kind === "dup") ? "dup" : "nested";
    const color = worst === "conflict" ? "error" : worst === "dup" ? "volcano" : "warning";
    const maxMs = Math.max(...hits.map((h) => h.ms));
    return (
      <Popover
        title={`跟 ${hits.length} 段重叠`}
        content={
          <div style={{ fontSize: 12, lineHeight: 1.9, maxWidth: 460 }}>
            {hits.map((h) => {
              const o = items.find((x) => x.id === h.other);
              if (!o) return null;
              return (
                <div key={h.other}>
                  <Tag color={h.kind === "conflict" ? "error" : h.kind === "dup" ? "volcano" : "warning"} style={{ marginRight: 4 }}>
                    {OVERLAP_KIND_NAME[h.kind]}
                  </Tag>
                  与 <Tag color={colorOf(o.label_id)} style={{ marginRight: 4 }}>{nameOf(o.label_id)}</Tag>
                  {formatMs(o.start_time_ms)} ~ {formatMs(o.end_time_ms)}，重叠 <b>{(h.ms / 1000).toFixed(2)}s</b>
                  （占本段 {Math.round(h.pctSelf * 100)}%、对方 {Math.round(h.pctOther * 100)}%）
                  {onLoop && (
                    <Button size="small" type="link" style={{ padding: "0 4px" }}
                      onClick={() => onLoop({ startMs: o.start_time_ms, endMs: o.end_time_ms })}>
                      看对方
                    </Button>
                  )}
                  {onResolveOverlap && (
                    <Space size={4} style={{ marginTop: 2, marginBottom: 4, display: "flex", flexWrap: "wrap" }}>
                      <Button
                        size="small"
                        style={{ fontSize: 11, height: 22, paddingInline: 7 }}
                        onClick={() => void onResolveOverlap(i.id, o.id)}
                      >
                        本段覆盖对方（留{nameOf(i.label_id)}）
                      </Button>
                      <Button
                        size="small"
                        style={{ fontSize: 11, height: 22, paddingInline: 7 }}
                        onClick={() => void onResolveOverlap(o.id, i.id)}
                      >
                        对方覆盖本段（留{nameOf(o.label_id)}）
                      </Button>
                    </Space>
                  )}
                </div>
              );
            })}
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              同类重复 = 同一类标了两遍，删一条；父子重叠 = 粗类和细类压在一起，一般留细的；类别冲突 = 同一时刻标了两种互斥的类别
            </Typography.Text>
          </div>
        }
      >
        <Tag color={color} style={{ marginLeft: 4, marginRight: 0, cursor: "help" }}>
          ⚠ 重叠{hits.length > 1 ? ` ×${hits.length}` : ""} {(maxMs / 1000).toFixed(1)}s
        </Tag>
      </Popover>
    );
  };

  // 工作台内一键 6 轴物理门控即时预览
  const [gatePreset, setGatePreset] = useState<GatePresetKey>("off");
  const [gateCfg, setGateCfg] = useState<InlineGateCfg>(GATE_PRESETS.off);
  const [gateHideBlocked, setGateHideBlocked] = useState(false);
  const [gateMetrics, setGateMetrics] = useState<Record<string, SegPhysMetrics>>({});
  const [gateMetricsTaskId, setGateMetricsTaskId] = useState<number | null>(null);
  const [gateSizeGroup, setGateSizeGroup] = useState<"small" | "medlarge">("medlarge");
  const [gateLiveFull, setGateLiveFull] = useState<{ small: InlineGateCfg; medlarge: InlineGateCfg } | null>(null);
  const [gateLoading, setGateLoading] = useState(false);
  const [gateSaving, setGateSaving] = useState(false);

  const loadGateMetrics = async (force = false) => {
    if (!taskId) return;
    if (!force && gateMetricsTaskId === taskId && Object.keys(gateMetrics).length > 0) return;
    setGateLoading(true);
    try {
      const data = await request.get<
        never,
        {
          size_group?: "small" | "medlarge";
          live_config?: { small?: Partial<InlineGateCfg>; medlarge?: Partial<InlineGateCfg> };
          metrics?: Record<string, SegPhysMetrics>;
        }
      >(`/tasks/${taskId}/gate-metrics`);
      const sz = data.size_group === "small" ? "small" : "medlarge";
      setGateSizeGroup(sz);
      setGateMetrics(data.metrics || {});
      setGateMetricsTaskId(taskId);
      if (data.live_config) {
        setGateLiveFull({
          small: { ...GATE_PRESETS.strict, ...(data.live_config.small || {}) },
          medlarge: { ...GATE_PRESETS.strict, ...(data.live_config.medlarge || {}) },
        });
      }
    } catch (e) {
      message.error(`拉取门控物理指标失败：${errMsg(e)}`);
    } finally {
      setGateLoading(false);
    }
  };

  useEffect(() => {
    setGateMetrics({});
    setGateMetricsTaskId(null);
    if (taskId && gateCfg.enabled) {
      loadGateMetrics(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  const handleSelectGatePreset = (k: GatePresetKey) => {
    setGatePreset(k);
    if (k === "live" && gateLiveFull) {
      setGateCfg({ ...gateLiveFull[gateSizeGroup], enabled: true });
    } else if (k !== "live" && k !== "custom") {
      setGateCfg({ ...GATE_PRESETS[k] });
    }
    if (k !== "off") loadGateMetrics(false);
  };

  const handlePatchGateCfg = (patch: Partial<InlineGateCfg>) => {
    setGatePreset("custom");
    setGateCfg((prev) => ({ ...prev, ...patch }));
    loadGateMetrics(false);
  };

  const handleSaveGateLive = async () => {
    setGateSaving(true);
    try {
      const payload = {
        small: gateSizeGroup === "small" ? gateCfg : (gateLiveFull?.small ?? GATE_PRESETS.strict),
        medlarge: gateSizeGroup === "medlarge" ? gateCfg : (gateLiveFull?.medlarge ?? GATE_PRESETS.strict),
      };
      const saved = await request.put<never, { small: InlineGateCfg; medlarge: InlineGateCfg }>(
        "/model-versions/gate-tuner/config",
        payload
      );
      setGateLiveFull(saved);
      message.success(`已保存为线上「${gateSizeGroup === "small" ? "小型犬" : "中大型犬"}」默认门控（无需重启立即生效）`);
    } catch (e) {
      message.error(`保存线上门控失败：${errMsg(e)}`);
    } finally {
      setGateSaving(false);
    }
  };

  const gateEvalMap = useMemo(() => {
    const m = new Map<number, { pass: boolean; reasons: string[] }>();
    if (!gateCfg.enabled) return m;
    for (const [sid, feat] of Object.entries(gateMetrics)) {
      m.set(Number(sid), evalInlineGate(feat, gateCfg));
    }
    return m;
  }, [gateMetrics, gateCfg]);

  const gateStats = useMemo(() => {
    let total = 0;
    let blocked = 0;
    gateEvalMap.forEach((v) => {
      total++;
      if (!v.pass) blocked++;
    });
    return { total, blocked };
  }, [gateEvalMap]);

  const filtered = useMemo(
    () =>
      sorted.filter((i) => {
        // 刚改过的一律留着，好让人核对自己改成了什么
        if (justEdited.has(i.id)) return true;
        const matchLabel = (item: LabelItem) =>
          filterLabelSet.has(item.label_id) ||
          (item.ai_label_id != null && filterLabelSet.has(item.ai_label_id));
        if (filterSource === "overlap") {
          if (!overlaps.has(i.id)) return false;
          if (filterLabels.length && !matchLabel(i)) return false;
          return true;
        }
        if (filterLabels.length && !matchLabel(i)) return false;
        const st = aiState(i);
        if (manualMode && !filterLabels.length && filterSource === "all" && st) return false;
        if (filterSource === "ai" && !st) return false;
        if (filterSource === "human" && st) return false;
        // 打了备忘的「先放着」：不算 AI 待确认、也不算还没审（项目页的数字也是这么算的），要看就选「有备忘」
        if (filterSource === "ai_pending" && (st !== "pending" || i.marks)) return false;
        if (filterSource === "ai_confirmed" && st !== "confirmed") return false;
        if (filterSource === "ai_modified" && st !== "modified") return false;
        if (filterSource === "ai_relabeled" && !(st === "modified" && i.ai_label_id != null && i.ai_label_id !== i.label_id)) return false;
        if (filterSource === "from_cand" && !i.cand_label_name) return false;
        if (filterSource === "flagged" && !i.review_note) return false;
        if (filterSource === "seg_approved" && i.seg_status !== "approved") return false;
        if (filterSource.startsWith("seg_approved_by_")
          && !(i.seg_status === "approved" && String(i.seg_reviewed_by) === filterSource.slice("seg_approved_by_".length))) return false;
        if (filterSource === "seg_unreviewed" && (i.seg_status === "approved" || i.review_note || i.marks)) return false;
        if (filterSource === "uncertain" && !i.uncertain) return false;
        if (filterSource === "uncertain_no_view" && i.uncertain_reason !== "no_view") return false;
        if (filterSource === "uncertain_ambiguous" && i.uncertain_reason !== "ambiguous") return false;
        if (filterSource === "uncertain_needs_split" && i.uncertain_reason !== "needs_split") return false;
        if (filterSource === "mark" && !i.marks) return false;
        if (filterSource.startsWith("mark_") && !marksOf(i).includes(filterSource.slice(5))) return false;
        // 「待定」是单独一类，别混进别的来源的筛选结果里
        if (!filterSource.startsWith("uncertain") && !filterSource.startsWith("mark") && filterSource !== "all" && filterSource !== "flagged" && i.uncertain) return false;
        if (filterSource.startsWith("seg_") && i.uncertain) return false;
        if (minConf != null && (i.ai_confidence == null || i.ai_confidence * 100 < minConf)) return false;
        if (maxConf != null && (i.ai_confidence == null || i.ai_confidence * 100 > maxConf)) return false;
        if (gateCfg.enabled && gateHideBlocked) {
          const ev = gateEvalMap.get(i.id);
          if (ev && !ev.pass) return false;
        }
        return true;
      }),
    [sorted, filterLabelSet, filterSource, minConf, maxConf, justEdited, overlaps, manualMode, gateCfg.enabled, gateHideBlocked, gateEvalMap]
  );
  const filterActive = !!manualMode || filterLabels.length > 0 || filterSource !== "all" || minConf != null || maxConf != null;
  useEffect(() => {
    onFilterChange?.(filterActive ? new Set(filtered.map((i) => i.id)) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, filterActive]);

  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [tableSort, setTableSort] = useState<{ field: "dur" | "conf" | null; order: "ascend" | "descend" | null }>({ field: null, order: null });
  const toggleGroup = (gKey: string) =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(gKey)) next.delete(gKey);
      else next.add(gKey);
      return next;
    });

  // 把带多级 AI细分 谱系（S:18-52 / S:18-52>33-52）的子段组织成可折叠的二级/三级目录
  const displayRows = useMemo<SplitRow[]>(() => {
    const hasAnySplit = filtered.some((i) => parseSplitPath(i.ai_model_label) !== null);
    if (!hasAnySplit) {
      if (!tableSort.field || !tableSort.order) return filtered;
      const mul = tableSort.order === "ascend" ? 1 : -1;
      const durOf = (i: LabelItem) =>
        focusWin ? Math.min(i.end_time_ms, focusWin.e) - Math.max(i.start_time_ms, focusWin.s) : i.end_time_ms - i.start_time_ms;
      return [...filtered].sort((a, b) =>
        tableSort.field === "dur"
          ? (durOf(a) - durOf(b)) * mul
          : ((a.ai_confidence ?? -1) - (b.ai_confidence ?? -1)) * mul
      );
    }

    const rootMap = new Map<string, LabelItem[]>();
    for (const i of filtered) {
      const p = parseSplitPath(i.ai_model_label);
      if (p) {
        const rk = p[0];
        const arr = rootMap.get(rk);
        if (arr) arr.push(i);
        else rootMap.set(rk, [i]);
      }
    }
    // 把落在 AI细分原段 时间区间内的其它片段（如去重/消重叠切出来的中间「活动」段）也归入该目录按时间穿插显示
    const rootBounds = new Map<string, [number, number]>();
    for (const [rk, members] of rootMap.entries()) {
      const parsed = parseSpanTagMs(rk);
      const minS = parsed ? parsed[0] : Math.min(...members.map((m) => m.start_time_ms));
      const maxE = parsed ? parsed[1] : Math.max(...members.map((m) => m.end_time_ms));
      rootBounds.set(rk, [minS, maxE]);
    }
    const absorbedIds = new Set<number>();
    const existingInRoot = new Set<number>(filtered.filter((x) => parseSplitPath(x.ai_model_label) !== null).map((x) => x.id));
    for (const i of sorted) {
      if (existingInRoot.has(i.id) || parseSplitPath(i.ai_model_label)) continue;
      for (const [rk, [minS, maxE]] of rootBounds.entries()) {
        if (i.start_time_ms >= minS - 500 && i.end_time_ms <= maxE + 500) {
          rootMap.get(rk)!.push(i);
          absorbedIds.add(i.id);
          break;
        }
      }
    }

    const emitNode = (prefixParts: string[], members: LabelItem[], out: SplitRow[]) => {
      const gKey = prefixParts.join(">");
      const level = prefixParts.length;
      const collapsed = collapsedGroups.has(gKey);
      const spanTag = prefixParts[prefixParts.length - 1];
      const parsedSpan = parseSpanTagMs(spanTag);
      const minS = parsedSpan ? parsedSpan[0] : Math.min(...members.map((m) => m.start_time_ms));
      const maxE = parsedSpan ? parsedSpan[1] : Math.max(...members.map((m) => m.end_time_ms));
      const cntByLbl = new Map<string, number>();
      const pendingIds: number[] = [];
      for (const m of members) {
        const nm = nameOf(m.label_id);
        cntByLbl.set(nm, (cntByLbl.get(nm) ?? 0) + 1);
        if (aiState(m) === "pending") pendingIds.push(m.id);
      }
      const summary = Array.from(cntByLbl.entries())
        .map(([k, v]) => `${k} ${v}`)
        .join(" · ");

      out.push({
        ...(members[0] as LabelItem),
        id: hashNegId(gKey),
        start_time_ms: minS,
        end_time_ms: maxE,
        __isGroup: true,
        __groupKey: gKey,
        __depth: level - 1,
        __level: level,
        __count: members.length,
        __summary: summary,
        __collapsed: collapsed,
        __childIds: members.filter((m) => parseSplitPath(m.ai_model_label) !== null).map((m) => m.id),
        __pendingIds: pendingIds,
      });
      if (collapsed) return;

      // 直接子段 + 更深一层子目录，按时间先后交错排列
      const subMap = new Map<string, LabelItem[]>();
      const direct: LabelItem[] = [];
      for (const m of members) {
        const p = parseSplitPath(m.ai_model_label) || [];
        if (p.length > level) {
          const nextSeg = p[level];
          const arr = subMap.get(nextSeg);
          if (arr) arr.push(m);
          else subMap.set(nextSeg, [m]);
        } else {
          direct.push(m);
        }
      }
      type Entry = { t: number; kind: "item"; item: LabelItem } | { t: number; kind: "sub"; seg: string; list: LabelItem[] };
      const entries: Entry[] = direct.map((item) => ({ t: item.start_time_ms, kind: "item", item }));
      for (const [seg, list] of subMap.entries()) {
        entries.push({ t: Math.min(...list.map((x) => x.start_time_ms)), kind: "sub", seg, list });
      }
      entries.sort((a, b) => a.t - b.t);
      for (const e of entries) {
        if (e.kind === "item") {
          out.push({ ...e.item, __depth: level });
        } else {
          emitNode([...prefixParts, e.seg], e.list, out);
        }
      }
    };

    // 先组装顶层节点（普通段 + 根目录），按当前列排序后再展开子段，保证子段永远紧跟在父目录下面不被拆散
    type TopEntry =
      | { kind: "item"; item: LabelItem; dur: number; conf: number; origIdx: number }
      | { kind: "root"; rootKey: string; members: LabelItem[]; dur: number; conf: number; origIdx: number };
    const tops: TopEntry[] = [];
    const emittedRoots = new Set<string>();
    let seq = 0;
    const durOf = (i: LabelItem) =>
      focusWin ? Math.min(i.end_time_ms, focusWin.e) - Math.max(i.start_time_ms, focusWin.s) : i.end_time_ms - i.start_time_ms;

    for (const i of filtered) {
      const p = parseSplitPath(i.ai_model_label);
      if (!p) {
        if (absorbedIds.has(i.id)) continue;
        tops.push({ kind: "item", item: i, dur: durOf(i), conf: i.ai_confidence ?? -1, origIdx: seq++ });
      } else if (!emittedRoots.has(p[0])) {
        emittedRoots.add(p[0]);
        const members = rootMap.get(p[0])!;
        const parsed = parseSpanTagMs(p[0]);
        const minS = parsed ? parsed[0] : Math.min(...members.map((m) => m.start_time_ms));
        const maxE = parsed ? parsed[1] : Math.max(...members.map((m) => m.end_time_ms));
        const maxConf = Math.max(...members.map((m) => m.ai_confidence ?? -1));
        tops.push({ kind: "root", rootKey: p[0], members, dur: maxE - minS, conf: maxConf, origIdx: seq++ });
      }
    }

    if (tableSort.field && tableSort.order) {
      const mul = tableSort.order === "ascend" ? 1 : -1;
      tops.sort((a, b) => {
        const d = tableSort.field === "dur" ? a.dur - b.dur : a.conf - b.conf;
        return d !== 0 ? d * mul : a.origIdx - b.origIdx;
      });
    }

    const out: SplitRow[] = [];
    for (const t of tops) {
      if (t.kind === "item") out.push(t.item);
      else emitNode([t.rootKey], t.members, out);
    }
    return out;
  }, [filtered, collapsedGroups, labelMap, tableSort, focusWin]);

  // 按类别统计：数量、总时长、置信度范围、待确认/已确认/已纠正/人工各多少
  const stats = useMemo(() => {
    const by = new Map<
      number,
      {
        label_id: number;
        count: number;
        totalMs: number;
        minMs: number;
        maxMs: number;
        confs: number[];
        pending: number;
        confirmed: number;
        modified: number;
        human: number;
      }
    >();
    for (const i of items) {
      let s = by.get(i.label_id);
      if (!s) {
        s = { label_id: i.label_id, count: 0, totalMs: 0, minMs: Infinity, maxMs: 0, confs: [], pending: 0, confirmed: 0, modified: 0, human: 0 };
        by.set(i.label_id, s);
      }
      const dur = Math.max(0, i.end_time_ms - i.start_time_ms);
      s.count += 1;
      s.totalMs += dur;
      s.minMs = Math.min(s.minMs, dur);
      s.maxMs = Math.max(s.maxMs, dur);
      if (i.ai_confidence != null) s.confs.push(i.ai_confidence);
      const st = aiState(i);
      if (st === "pending") s.pending += 1;
      else if (st === "confirmed") s.confirmed += 1;
      else if (st === "modified") s.modified += 1;
      else s.human += 1;
    }
    // 层级：每个类别再算一份"含子类"的数（标了「舔-前左爪」也算「舔」）
    const rows = [...by.values()].map((r) => {
      const ids = descendantIds(labels, [r.label_id]);
      let rollCount = 0;
      let rollMs = 0;
      for (const id of ids) {
        const x = by.get(id);
        if (x) {
          rollCount += x.count;
          rollMs += x.totalMs;
        }
      }
      return { ...r, rollCount, rollMs, hasKids: ids.size > 1 && rollCount > r.count };
    });
    return rows.sort((a, b) => b.rollCount - a.rollCount || b.count - a.count);
  }, [items, labels]);

  const cov = useMemo(() => coverage(items, durationMs, focusWin), [items, durationMs, focusWin?.s, focusWin?.e]);
  const pendingTotal = items.filter((i) => aiState(i) === "pending").length;
  const uncertainTotal = items.filter((i) => i.uncertain).length;
  // 待定按原因拆开写，「待定 5」看不出哪些还值得回头看
  const uncertainBreakdown = UNCERTAIN_KINDS.map((k) => ({
    short: k.short,
    n: items.filter((i) => i.uncertain && i.uncertain_reason === k.value).length,
  })).filter((x) => x.n > 0);
  const pendingInView = filtered.filter((i) => aiState(i) === "pending");

  const openEditor = (i: LabelItem) => {
    setEditing(i);
    setEditStart(i.start_time_ms / 1000);
    setEditEnd(i.end_time_ms / 1000);
  };

  const applyEditor = () => {
    if (!editing) return;
    const s = Math.round(editStart * 1000);
    const e = Math.round(editEnd * 1000);
    if (e <= s) return;
    update([editing.id], { start_time_ms: s, end_time_ms: e });
    setEditing(null);
  };

  // 改类别/补标用：项目下全部标签
  // 按层级排、子类缩进：舔 › 舔-前爪 › 舔-前左爪 挨在一起，好找
  // 批量改类别用的勾选。**标注一轮往往是同一个二级标签连点几十次**——
  // 一条条改，光翻标签树就比判断动作还费时间
  const [picked, setPicked] = useState<number[]>([]);
  // 选中的里面还没确认的那几条。「通过」只对这些有意义——已经确认过的、
  // 人工加的再点一次什么也不会变，把它们算进数字里只会让人以为自己漏了几条
  const pickedPending = useMemo(() => {
    const set = new Set(picked);
    return items.filter((i) => set.has(i.id) && aiState(i) === "pending");
  }, [items, picked]);
  // 最近用过的类别（按项目记）。既用来置顶下拉，也用来给批量那个框填默认值
  const [recent, setRecent] = useState<number[]>(() => recentLabels(projectKey));
  const noteLabel = (id: number) => {
    rememberLabel(projectKey, id);
    setRecent(recentLabels(projectKey));
  };
  const [relabelHist, setRelabelHist] = useState(() => relabelHistory(projectKey));
  useEffect(() => {
    setRelabelHist(relabelHistory(projectKey));
    const onUpd = () => setRelabelHist(relabelHistory(projectKey));
    window.addEventListener("smart-label:relabel-hist", onUpd);
    return () => window.removeEventListener("smart-label:relabel-hist", onUpd);
  }, [projectKey]);
  const canRelabel = !readOnly || !!onRelabelRemote;
  /** 改一条的类别：编辑模式改草稿，只看模式直接落库；都记一笔「从什么改成什么」，下次好猜 */
  const relabel = (i: LabelItem, to: number) => {
    if (to === i.label_id) return;
    rememberRelabel(projectKey, i.label_id, to);
    setRelabelHist(relabelHistory(projectKey));
    noteLabel(to);
    setJustEdited((prev) => new Set([...prev, i.id]));
    if (readOnly) void onRelabelRemote?.(i, to);
    else update([i.id], { label_id: to });
  };
  const canMark = !readOnly || !!onMarksRemote;
  const setMarks = (i: LabelItem, marks: string[], note: string | null) => {
    // 记住这次勾的：下一条还没备忘的片段打开时默认就是它（连着几条都是「看不清」，不用每次重选）
    if (marks.length) {
      try { localStorage.setItem(LAST_MARKS_KEY, marks.join(",")); } catch { /* 隐私模式 */ }
    }
    if (readOnly) void onMarksRemote?.(i, marks, note);
    else update([i.id], { marks: marks.join(","), mark_note: note ?? "" });
  };
  // 标记的弹窗：哪一条、勾了哪些、备注
  const [markFor, setMarkFor] = useState<LabelItem | null>(null);
  const [markSel, setMarkSel] = useState<string[]>([]);
  const [markNote, setMarkNote] = useState("");
  const openMarks = (i: LabelItem) => {
    setMarkFor(i);
    // 已经有备忘的照原样；还没有的默认上一次的选择（备注不带，每段不一样）
    let sel = marksOf(i);
    if (!sel.length) {
      try {
        const known = new Set<string>(MARK_KINDS.map((k) => k.value));
        sel = (localStorage.getItem(LAST_MARKS_KEY) ?? "").split(",").filter((x) => known.has(x));
      } catch { sel = []; }
    }
    setMarkSel(sel);
    setMarkNote(i.mark_note ?? "");
  };
  // 换任务就重读一次，并把上一个任务的勾选清掉（片段 id 不一样，留着是错的）
  useEffect(() => {
    setRecent(recentLabels(projectKey));
    setPicked([]);
  }, [projectKey]);

  // 筛选用：只列当前片段里实际出现过的类别（带数量），项目里配了但一段都没有的不出现
  const usedCounts = useMemo(() => {
    const m = new Map<number, number>();
    for (const i of items) m.set(i.label_id, (m.get(i.label_id) ?? 0) + 1);
    return m;
  }, [items]);
  const filterLabelOptions = labels
    .filter((l) => usedCounts.has(l.id))
    .map((l) => ({
      value: l.id,
      label: (
        <span>
          <Tag color={l.color || colorOf(l.id)} style={{ marginRight: 4 }}>{l.display_name}</Tag>
          <span style={{ fontSize: 12, color: "#999" }}>{usedCounts.get(l.id)}</span>
        </span>
      ),
    }));

  // 筛选那一排：给了 portal 目标就挂到折叠面板标题行上，跟「已标注片段（38）」
  // 拼一行。工作台里高度最紧，这一排单独占一行不值当
  const toolbar = (
    <Space wrap size={8} onClick={(e) => e.stopPropagation()}>
        <Select
          mode="multiple"
          allowClear
          size="small"
          placeholder="全部类别"
          style={{ width: 200 }}
          maxTagCount="responsive"
          value={filterLabels}
          onChange={setFilterLabels}
          options={filterLabelOptions}
          optionFilterProp="value"
          // 下拉里那一项是「彩色标签 + 这类有几段」，选中之后 antd 默认把整段
          // 原样塞进选择框里——于是变成"标签套标签"，后面还跟着一个没头没尾的
          // 数字，×  也被挤得贴上去。选中态只要那个彩色标签就够了
          tagRender={({ value, closable, onClose }) => {
            const l = labels.find((x) => x.id === value);
            return (
              <Tag
                color={l ? l.color || colorOf(l.id) : undefined}
                closable={closable}
                onClose={onClose}
                // 点 × 时别让下拉跟着展开
                onMouseDown={(e) => e.stopPropagation()}
                style={{ marginInlineEnd: 4 }}
              >
                {l?.display_name ?? value}
              </Tag>
            );
          }}
        />
        <Select size="small" style={{ width: 120 }} value={filterSource} onChange={setFilterSource}
          options={filterSource.startsWith("seg_approved_by_")
            ? [...SOURCE_OPTIONS, { value: filterSource, label: "审核：指定的人通过的" }] : SOURCE_OPTIONS} />
        <Space size={4}>
          <span style={{ fontSize: 12, color: "#666" }}>置信度</span>
          <InputNumber size="small" min={0} max={100} placeholder="最低%" style={{ width: 80 }} value={minConf} onChange={setMinConf} />
          <span style={{ color: "#999" }}>~</span>
          <InputNumber size="small" min={0} max={100} placeholder="最高%" style={{ width: 80 }} value={maxConf} onChange={setMaxConf} />
        </Space>
        <Button size="small" icon={<BarChartOutlined />} type={showStats ? "primary" : "default"} onClick={() => setShowStats((v) => !v)}>
          统计
        </Button>
        {nOverlap > 0 && (
          <Tooltip title={`${nOverlap} 段跟同一轨上别的片段重叠（同类重复 / 父子 / 类别冲突），点一下只看这些`}>
            <Button size="small" danger={filterSource !== "overlap"} type={filterSource === "overlap" ? "primary" : "default"}
              onClick={() => setFilterSource(filterSource === "overlap" ? "all" : "overlap")}>
              ⚠ 重叠 {nOverlap}
            </Button>
          </Tooltip>
        )}
        {nOverlap > 0 && onDedupe && (
          <Popconfirm
            title="一键去重？"
            description={
              <div style={{ maxWidth: 340, fontSize: 12 }}>
                · 同一类别重叠的：并成一条（起止取并集），留审核通过 / 人确认过 / 更长的那条<br />
                · 父子压在一起（抓挠 + 抓挠-躯干）：合并或删粗留细<br />
                · 活动/静止压在具体行为下面：按重叠处自动挖空切成多段<br />
                · 静止/休息与活动重叠：重叠部分归活动（自动裁剪休息段）<br />
                · 其余不同类别冲突不动，要看画面判断
              </div>
            }
            okText="去重"
            onConfirm={onDedupe}
          >
            <Button size="small">一键去重</Button>
          </Popconfirm>
        )}
        {onTrimZeroSignal && (
          <Popconfirm
            title="智能切分并标出「无信号」？"
            description={
              <div style={{ maxWidth: 320, fontSize: 12 }}>
                自动扫描三轴加速度全为 0（信号中断 ≥0.25s）的区间：<br />
                · 将覆盖到零信号的片段自动切开（原已通过状态保留）<br />
                · 在断流处自动标上「无信号」（不进模型训练，方便一眼识别）
              </div>
            }
            okText="智能处理"
            onConfirm={() => onTrimZeroSignal()}
          >
            <Button size="small" style={{ borderColor: "#607d8b", color: "#90a4ae" }}>
              ⚡ 切无信号
            </Button>
          </Popconfirm>
        )}
        {nMotionOverlap > 0 && onCarveMotion && (
          <Tooltip title={`有 ${nMotionOverlap} 段「活动 / 静止/休息」与具体行为重叠，点一下按重叠处自动挖空切成多段，方便逐段核对和调边界`}>
            <Button size="small" onClick={() => void onCarveMotion()}>
              ✂ 挖空活动 {nMotionOverlap}
            </Button>
          </Tooltip>
        )}
        {adjacentGroups.length > 0 && onMergeAdjacent && (
          <Popover
            trigger="click"
            open={mergePopOpen}
            onOpenChange={setMergePopOpen}
            placement="bottomLeft"
            content={
              <div style={{ width: 420 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <span style={{ fontWeight: 500, fontSize: 13 }}>
                    合并相邻同类推荐（{adjacentGroups.length} 组）
                  </span>
                  <Space size={4}>
                    <span style={{ fontSize: 12, color: "#888" }}>最大间隔</span>
                    {[500, 1500, 3000].map((ms) => (
                      <Button
                        key={ms}
                        size="small"
                        type={mergeGapMs === ms ? "primary" : "default"}
                        style={{ paddingInline: 6, height: 22, fontSize: 11 }}
                        onClick={() => setMergeGapMs(ms)}
                      >
                        {ms / 1000}s
                      </Button>
                    ))}
                  </Space>
                </div>
                <div style={{ maxHeight: 240, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
                  {adjacentGroups.map((g) => (
                    <div
                      key={g.key}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "5px 8px",
                        borderRadius: 4,
                        background: "rgba(128,128,128,0.08)",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <Tag color={colorOf(g.labelId)} style={{ marginInlineEnd: 6 }}>{nameOf(g.labelId)}</Tag>
                        <span>{g.count} 段 → 1 段</span>
                        <div style={{ color: "#888", fontSize: 11, marginTop: 2 }}>
                          {formatMs(g.startMs)} ~ {formatMs(g.endMs)}（合后 {((g.endMs - g.startMs) / 1000).toFixed(2)}s，最大间隔 {(g.maxGapMs / 1000).toFixed(2)}s）
                        </div>
                      </div>
                      <Button
                        size="small"
                        type="link"
                        style={{ paddingInline: 4, flexShrink: 0 }}
                        onClick={async () => {
                          await onMergeAdjacent([g.ids]);
                          if (adjacentGroups.length <= 1) setMergePopOpen(false);
                        }}
                      >
                        合并这组
                      </Button>
                    </div>
                  ))}
                </div>
                <div style={{ marginTop: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: 11, color: "#888" }}>中间夹有其他异类片段的不会跨段合并</span>
                  <Button
                    size="small"
                    type="primary"
                    onClick={async () => {
                      setMergePopOpen(false);
                      await onMergeAdjacent(adjacentGroups.map((g) => g.ids));
                    }}
                  >
                    一键合并全部 {adjacentGroups.length} 组
                  </Button>
                </div>
              </div>
            }
          >
            <Button size="small" style={{ borderColor: "#13c2c2", color: "#13c2c2" }}>
              🔗 合并相邻同类 {adjacentGroups.length} 组
            </Button>
          </Popover>
        )}
        {cov.gaps.length > 0 && (
          <Tooltip title={`还有 ${cov.gaps.length} 段 ≥${GAP_MIN_MS / 1000}s 的时间既没有 AI 预测也没有人工标注，点开单独查看`}>
            <Button
              size="small"
              icon={<WarningOutlined />}
              type={viewGaps ? "primary" : "default"}
              danger={!viewGaps}
              onClick={() => setViewGaps((v) => !v)}
            >
              未预测片段 {cov.gaps.length}
            </Button>
          </Tooltip>
        )}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {viewGaps ? (
            <>未预测空白 {cov.gaps.length} 段，合计 {fmtDur(cov.gaps.reduce((a, g) => a + (g.end - g.start), 0))}</>
          ) : (
            <>
              显示 {filtered.length} / 共 {items.length}
              {pendingTotal > 0 && <>，AI 待确认 {pendingTotal}</>}
              {uncertainTotal > 0 && (
                <>
                  ，待定 {uncertainTotal}
                  {uncertainBreakdown.length > 0 && (
                    <>（{uncertainBreakdown.map((x) => `${x.short} ${x.n}`).join(" / ")}）</>
                  )}
                  （不进训练集）
                </>
              )}
              {justEdited.size > 0 && <>，刚改 {justEdited.size}</>}
            </>
          )}
        </Typography.Text>
        {taskId != null && (
          <InlineGateControl
            preset={gatePreset}
            onSelectPreset={handleSelectGatePreset}
            cfg={gateCfg}
            onPatchCfg={handlePatchGateCfg}
            hideBlocked={gateHideBlocked}
            onHideBlockedChange={setGateHideBlocked}
            sizeGroup={gateSizeGroup}
            totalScratch={gateStats.total}
            blockedCount={gateStats.blocked}
            loading={gateLoading}
            onOpenLoad={() => loadGateMetrics(false)}
            onSaveLive={handleSaveGateLive}
            saving={gateSaving}
          />
        )}
        {justEdited.size > 0 && (
          <Tooltip title="改过类别/标了待定的那几条现在无视筛选一直显示，核对完可以收起来">
            <Button size="small" onClick={() => { setJustEdited(new Set()); onClearExternalJustEdited?.(); }}>
              收起刚改的 {justEdited.size} 条
            </Button>
          </Tooltip>
        )}
        {/* 批量改类别。**这是标注里最重复的一件事**：一整段「抓挠」逐条细化
            成「抓挠-头颈耳」，一条条改光翻标签树就比判断动作还费时间 */}
        {!readOnly && picked.length > 0 && (
          <>
            {/* 加个竖线把"只管选中的"这一组跟前面的筛选控件分开——
                不分的话一整排看着是平级的，人分不清哪个按钮动的是哪些行 */}
            <span style={{ color: "#555" }}>|</span>
            <Typography.Text strong>已选 {picked.length} 条</Typography.Text>
            <LabelTreeSelect
              labels={labels}
              style={{ width: 160 }}
              placeholder="全部改成…"
              value={null}
              recent={recent}
              onChange={(id) => {
                noteLabel(id);
                update(picked, { label_id: id });
                setPicked([]);
              }}
            />
            {/* 上一次用的那个给个一键——连着改几十条时，连下拉都不用开 */}
            {recent[0] != null && labels.some((l) => l.id === recent[0]) && (
              <Tooltip title="上次用的那个类别，连着改同一类时不用再开下拉">
                <Button
                  size="small"
                  onClick={() => { update(picked, { label_id: recent[0] }); setPicked([]); }}
                >
                  改成 <Tag color={colorOf(recent[0])} style={{ marginInlineEnd: 0 }}>{nameOf(recent[0])}</Tag>
                </Button>
              </Tooltip>
            )}
            <Button size="small" type="text" onClick={() => setPicked([])}>取消选择</Button>
          </>
        )}
        {!readOnly && picked.length === 0 && filtered.length > 0 && (
          <Tooltip title="把当前筛出来的这些全勾上，然后一次改掉类别">
            <Button size="small" onClick={() => setPicked(filtered.map((i) => i.id))}>
              选中筛出的 {filtered.length} 条
            </Button>
          </Tooltip>
        )}
        {/* 勾了东西就只管勾的那些。**两种作用范围不能混在一排**：选了 2 条，
            旁边的按钮却去动筛出来的 21 条，点下去的后果差十倍，而按钮上
            看不出这个区别 */}
        {!readOnly && pickedPending.length > 0 && (
          <Popconfirm
            title={`把选中的 ${pickedPending.length} 段 AI 预测标为"确认正确"？`}
            onConfirm={() => { update(pickedPending.map((i) => i.id), { ai_confirmed: true }); setPicked([]); }}
          >
            <Button size="small" icon={<CheckOutlined />}>
              通过选中的 {pickedPending.length} 条
            </Button>
          </Popconfirm>
        )}
        {!readOnly && picked.length === 0 && pendingInView.length > 0 && (
          <Popconfirm
            title={`把当前筛出来的 ${pendingInView.length} 段 AI 预测全部标为"确认正确"？`}
            onConfirm={() => update(pendingInView.map((i) => i.id), { ai_confirmed: true })}
          >
            <Button size="small" icon={<CheckOutlined />}>
              当前筛选全部通过
            </Button>
          </Popconfirm>
        )}
    </Space>
  );

  return (
    <div>
      {controlsPortalTarget ? createPortal(toolbar, controlsPortalTarget) : <div style={{ marginBottom: 8 }}>{toolbar}</div>}

      {showStats && (
        <div style={{ marginBottom: 8, padding: 8, background: "var(--sl-fill)", borderRadius: 4 }}>
          <div style={{ fontSize: 12, marginBottom: 6 }}>
            覆盖：{fmtDur(cov.covered)}
            {durationMs != null && durationMs > 0 && (
              <>
                {" / "}
                {fmtDur(durationMs)}（{((cov.covered / durationMs) * 100).toFixed(1)}%）
              </>
            )}
            {cov.gaps.length > 0 ? (
              <>
                ，未预测空白 {cov.gaps.length} 段（≥{GAP_MIN_MS / 1000}s），
                <a onClick={() => setViewGaps(true)}>查看</a>
              </>
            ) : (
              <>，没有 ≥{GAP_MIN_MS / 1000}s 的未预测空白</>
            )}
          </div>
          <Table
            size="small"
            rowKey="label_id"
            pagination={false}
            dataSource={stats}
            onRow={(s) => ({
              style: { cursor: "pointer" },
              onClick: () => setFilterLabels((prev) => (prev.length === 1 && prev[0] === s.label_id ? [] : [s.label_id])),
            })}
            columns={[
              { title: "类别", render: (_, s) => <Tag color={colorOf(s.label_id)}>{nameOf(s.label_id)}</Tag> },
              {
                title: "片段数",
                width: 110,
                sorter: (a, b) => a.count - b.count,
                render: (_, s) => (
                  <span>
                    {s.count}
                    {s.hasKids && (
                      <Tooltip title="含子类：标成它下面细分类别的也算进来">
                        <span style={{ color: "#999", fontSize: 12 }}>（含子类 {s.rollCount}）</span>
                      </Tooltip>
                    )}
                  </span>
                ),
              },
              {
                title: "总时长",
                width: 150,
                sorter: (a, b) => a.totalMs - b.totalMs,
                render: (_, s) => (
                  <span>
                    {fmtDur(s.totalMs)}
                    {s.hasKids && <span style={{ color: "#999", fontSize: 12 }}>（含子类 {fmtDur(s.rollMs)}）</span>}
                  </span>
                ),
              },
              {
                title: "单段时长 最短 / 平均 / 最长",
                width: 200,
                render: (_, s) =>
                  s.count ? `${fmtDur(s.minMs)} / ${fmtDur(s.totalMs / s.count)} / ${fmtDur(s.maxMs)}` : "—",
              },
              {
                title: "置信度 最低 / 均值 / 最高",
                width: 190,
                sorter: (a, b) =>
                  (a.confs.length ? a.confs.reduce((x, y) => x + y, 0) / a.confs.length : -1) -
                  (b.confs.length ? b.confs.reduce((x, y) => x + y, 0) / b.confs.length : -1),
                render: (_, s) =>
                  s.confs.length
                    ? `${(Math.min(...s.confs) * 100).toFixed(0)}% / ${((s.confs.reduce((a, b) => a + b, 0) / s.confs.length) * 100).toFixed(0)}% / ${(Math.max(...s.confs) * 100).toFixed(0)}%`
                    : "—",
              },
              { title: "待确认", dataIndex: "pending", width: 80, render: (v: number) => (v ? <span style={{ color: "#fa8c16" }}>{v}</span> : 0) },
              { title: "已确认", dataIndex: "confirmed", width: 80 },
              { title: "已纠正", dataIndex: "modified", width: 80 },
              { title: "人工", dataIndex: "human", width: 70 },
            ]}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            点某一行只看该类别，再点一次取消
          </Typography.Text>
        </div>
      )}

      {viewGaps ? (
        <Table
          size="small"
          rowKey="start"
          dataSource={cov.gaps}
          pagination={false}
          virtual
          scroll={{ x: 700, y: 220 }}
          locale={{ emptyText: "没有未预测的空白段" }}
          columns={[
            { title: "开始", width: 130, render: (_, g) => formatMs(g.start) },
            { title: "结束", width: 130, render: (_, g) => formatMs(g.end) },
            {
              title: "时长",
              width: 100,
              defaultSortOrder: "descend",
              sorter: (a, b) => a.end - a.start - (b.end - b.start),
              render: (_, g) => fmtDur(g.end - g.start),
            },
            {
              title: "操作",
              render: (_, g) => (
                <Space size={4}>
                  <Button size="small" type="link" onClick={() => onSeek(g.start)}>
                    跳转
                  </Button>
                  {loopButton(g.start, g.end)}
                  {!readOnly && onCreate && (
                    <LabelTreeSelect
                      labels={labels}
                      placeholder="补标为…"
                      style={{ width: 140 }}
                      value={null}
                      recent={recent}
                      onChange={(v) => { noteLabel(v); onCreate(g.start, g.end, v); }}
                    />
                  )}
                </Space>
              ),
            },
          ]}
        />
      ) : (
      <Table
        size="small"
        rowKey="id"
        dataSource={displayRows}
        pagination={false}
        onChange={(_pag, _flt, sorter) => {
          const st = Array.isArray(sorter) ? sorter[0] : sorter;
          const k = st?.columnKey === "dur" || st?.columnKey === "conf" ? st.columnKey : null;
          setTableSort({ field: st?.order ? k : null, order: (st?.order as "ascend" | "descend" | null) ?? null });
        }}
        // 勾选是为了批量改类别。只读时不给——看的人改不了，多一列白占宽度
        rowSelection={readOnly ? undefined : {
          selectedRowKeys: picked,
          onChange: (keys) => setPicked((keys as number[]).filter((k) => k > 0)),
          getCheckboxProps: (r: SplitRow) => ({ disabled: !!r.__isGroup }),
          columnWidth: 36,
          // 表头那个全选只管**当前筛出来的**，跟人看到的一致；想连没筛出来的
          // 一起改，先把筛选清掉
          fixed: true,
        }}
        // 上千行时只渲染可视区那十来行（每行还带一个 Select），否则整页都跟着卡
        virtual
        scroll={{ x: 900, y: 220 }}
        locale={{ emptyText: items.length ? "没有符合筛选条件的片段" : "还没有标注片段" }}
        rowClassName={(i: SplitRow) =>
          [
            i.__isGroup ? "seg-row--split-group" : "",
            !i.__isGroup && aiState(i) === "pending" ? "seg-row--pending" : "",
            // 点「去修」进来的那一条：排在最前还不够，几十行里第一行也未必显眼
            !i.__isGroup && focusMs != null && i.start_time_ms - 1500 <= focusMs && focusMs <= i.end_time_ms + 1500
              ? "seg-row--focus"
              : "",
          ]
            .filter(Boolean)
            .join(" ")
        }
        columns={[
          ...(datasetSegIds && datasetSegIds.size > 0
            ? [{
                title: <Tooltip title="播放看完这段会自动标「已抽检」，也可手动点切换，避免重复看">抽检</Tooltip>,
                width: 82,
                render: (_: unknown, raw: LabelItem) => {
                  const i = raw as SplitRow;
                  if (i.__isGroup) {
                    return (
                      <Button
                        size="small"
                        type="text"
                        style={{ padding: "0 4px", color: "#fa8c16", fontWeight: 700 }}
                        onClick={() => toggleGroup(i.__groupKey!)}
                      >
                        {i.__collapsed ? "▸ 展开" : "▾ 收起"}
                      </Button>
                    );
                  }
                  if (!datasetSegIds.has(i.id)) {
                    const gDone = !!checkedSegIds?.has(i.id);
                    return (
                      <Tooltip
                        title={
                          gDone
                            ? "不在当前训练集中，但已看过并记入「全局已核」，别的数据集无需重复看（点击可取消）"
                            : "不在当前训练集中（常见原因：落在测试集保护窗口内被自动隔离），播放看完或点击也会记入「全局已核」"
                        }
                      >
                        <Tag
                          color={gDone ? "cyan" : undefined}
                          style={{
                            margin: 0,
                            fontSize: 11,
                            color: gDone ? undefined : "#777",
                            borderStyle: gDone ? "solid" : "dashed",
                            cursor: onToggleCheckedSeg ? "pointer" : "default",
                          }}
                          onClick={() => onToggleCheckedSeg?.(i.id, !gDone)}
                        >
                          {gDone ? "✓ 全局已核" : "非本集"}
                        </Tag>
                      </Tooltip>
                    );
                  }
                  const done = !!checkedSegIds?.has(i.id);
                  return (
                    <Tag
                      color={done ? "green" : "default"}
                      style={{ margin: 0, cursor: onToggleCheckedSeg ? "pointer" : "default", fontSize: 11 }}
                      onClick={() => onToggleCheckedSeg?.(i.id, !done)}
                    >
                      {done ? "✓ 已抽检" : "未抽检"}
                    </Tag>
                  );
                },
              }]
            : []),
          // 分了互斥轨的项目：一列灰字写这段在哪条轨（同轨互斥、跨轨可同时标），没分轨的项目不出这列
          ...(usedTracks.size
            ? [{
                title: <Tooltip title="互斥轨：同一轨的片段时间上互斥，不同轨的可以同时存在（卧着 + 静止 + 舔前爪）">轨</Tooltip>,
                width: 46,
                render: (_: unknown, raw: LabelItem) => {
                  const i = raw as SplitRow;
                  if (i.__isGroup) return <span style={{ fontSize: 12, color: "#fa8c16" }}>目录</span>;
                  const t = trackOf(labelMap, i.label_id);
                  return <span style={{ fontSize: 12, color: "#999" }}>{t ? TRACK_NAME[t] : "—"}</span>;
                },
              }]
            : []),
          {
            title: "标签",
            // 「抓挠-头颈耳-右眼周/颊」这种三级标签就有 12 个字，150px 装不下
            width: 220,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              const depth = i.__depth ?? 0;
              if (i.__isGroup) {
                const lvlTitle = (i.__level ?? 1) === 1 ? "AI细分原段" : `L${i.__level} 二次细分`;
                return (
                  <div
                    style={{ paddingLeft: depth * 14, cursor: "pointer", display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
                    onClick={() => toggleGroup(i.__groupKey!)}
                  >
                    <span style={{ color: "#fa8c16", fontWeight: 700 }}>{i.__collapsed ? "▸" : "▾"}</span>
                    <Tag color="orange" style={{ margin: 0 }}>{lvlTitle} ({i.__count}段)</Tag>
                  </div>
                );
              }
              return (
              <div style={{ paddingLeft: depth > 0 ? depth * 14 : 0, display: "flex", alignItems: "center", flexWrap: "wrap" }}>
                {depth > 0 && <span style={{ color: "#fa8c16", marginRight: 4, fontSize: 12, opacity: 0.85 }}>└</span>}
                {/* 同类别、起止一模一样的两行：界面上分毫不差，人根本不知道该删哪条。
                    而这些片段是原样送去算「抓了几次、共多久」的，同一次会被算成两次。
                    新的重复已经在保存时挡掉了，库里的老数据挡不住——至少让它显出来 */}
                {exactDupIds.has(i.id) && (
                  <Tooltip title="跟另一条完全重复（同类别、起止一模一样）。统计会把同一次动作算成两次，删掉其中一条就行，留哪条都一样">
                    <Tag color="red" style={{ marginRight: 4 }}>重复</Tag>
                  </Tooltip>
                )}
                {readOnly ? (
                  <Tag color={colorOf(i.label_id)}>{nameOf(i.label_id)}</Tag>
                ) : (
                  // 层级下拉：默认只展开到当前类别那一层（抓挠 → 头颈耳 / 肩胸 / 躯干），
                  // 更细的部位点开才有；收起来框里只显示带颜色的类别名
                  <LabelTreeSelect
                    labels={labels}
                    variant="borderless"
                    tagLabel
                    value={i.label_id}
                    style={{ width: 180 }}
                    recent={recent}
                    onChange={(v) => relabel(i, v)}
                    title="改类别"
                  />
                )}
                {i.uncertain && (
                  <Tooltip title="画面看不清，跳过不参与训练和测试打分（在「更多」里可取消）">
                    <Tag color="purple" style={{ marginLeft: 4, marginInlineEnd: 0 }}>👁 看不清</Tag>
                  </Tooltip>
                )}
                {marksOf(i).filter((m) => !(i.uncertain && m === "unclear")).map((m) => {
                  const k = MARK_KINDS.find((x) => x.value === m);
                  return k ? (
                    <Tooltip key={m} title={<>{k.label}{i.mark_note ? <><br />备注：{i.mark_note}</> : null}</>}>
                      <Tag color={k.color} style={{ marginLeft: 4, cursor: canMark ? "pointer" : undefined }} onClick={() => canMark && openMarks(i)}>🔖{k.short}</Tag>
                    </Tooltip>
                  ) : null;
                })}
              </div>
              );
            },
          },
          {
            title: "开始",
            width: 120,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) return <span style={{ color: "#fa8c16" }}>{formatMs(i.start_time_ms)}</span>;
              const s = focusWin ? Math.max(i.start_time_ms, focusWin.s) : i.start_time_ms;
              const clippedL = !!focusWin && i.start_time_ms < focusWin.s;
              const label = clippedL ? (
                <Tooltip title={`原起点 ${formatMs(i.start_time_ms)}（在标注窗口之前，已按窗口起点截断显示）`}>
                  <span style={{ color: "#69b1ff" }}>{formatMs(s)}</span>
                </Tooltip>
              ) : formatMs(s);
              return readOnly ? label : (
                <Button size="small" type="link" style={{ padding: 0 }} onClick={() => openEditor(i)} title="改起止时间">
                  {label}
                </Button>
              );
            },
          },
          {
            title: "结束",
            width: 120,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) return <span style={{ color: "#fa8c16" }}>{formatMs(i.end_time_ms)}</span>;
              const e = focusWin ? Math.min(i.end_time_ms, focusWin.e) : i.end_time_ms;
              const clippedR = !!focusWin && i.end_time_ms > focusWin.e;
              const label = clippedR ? (
                <Tooltip title={`原终点 ${formatMs(i.end_time_ms)}（超出标注窗口，已按窗口终点截断显示）`}>
                  <span style={{ color: "#69b1ff" }}>{formatMs(e)}</span>
                </Tooltip>
              ) : formatMs(e);
              return readOnly ? label : (
                <Button size="small" type="link" style={{ padding: 0 }} onClick={() => openEditor(i)} title="改起止时间">
                  {label}
                </Button>
              );
            },
          },
          {
            title: "时长",
            key: "dur",
            width: 145,
            sorter: true,
            sortOrder: tableSort.field === "dur" ? tableSort.order : null,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) {
                return <span style={{ color: "#fa8c16", fontWeight: 600 }}>{`${((i.end_time_ms - i.start_time_ms) / 1000).toFixed(2)}s`}</span>;
              }
              const s = focusWin ? Math.max(i.start_time_ms, focusWin.s) : i.start_time_ms;
              const e = focusWin ? Math.min(i.end_time_ms, focusWin.e) : i.end_time_ms;
              const clipped = !!focusWin && (i.start_time_ms < focusWin.s || i.end_time_ms > focusWin.e);
              const fullSec = (i.end_time_ms - i.start_time_ms) / 1000;
              const fullText = fullSec >= 60 ? `${(fullSec / 60).toFixed(1)}m` : `${fullSec.toFixed(1)}s`;
              return (
                <span style={{ whiteSpace: "nowrap" }}>
                  {`${(Math.max(0, e - s) / 1000).toFixed(2)}s`}
                  {clipped && (
                    <Tooltip title={`原片段 ${formatMs(i.start_time_ms)} ~ ${formatMs(i.end_time_ms)}（共 ${fullText}），跨出当前标注窗口。点「通过」或「改类别」会自动按窗口边界切分，只处理窗内这 ${(Math.max(0, e - s) / 1000).toFixed(1)}s，窗外保持原样。`}>
                      <Tag color="geekblue" style={{ marginLeft: 4, marginInlineEnd: 0, fontSize: 11 }}>跨窗·原{fullText}</Tag>
                    </Tooltip>
                  )}
                  {overlaps.has(i.id) && overlapTag(i, overlaps.get(i.id)!)}
                  {onMergeAdjacent && adjGroupByItemId.has(i.id) && (() => {
                    const g = adjGroupByItemId.get(i.id)!;
                    return (
                      <Tooltip title={`与相邻同类共 ${g.count} 段间隔 ≤ ${(g.maxGapMs / 1000).toFixed(2)}s（合并后 ${formatMs(g.startMs)} ~ ${formatMs(g.endMs)}），点此一键合并`}>
                        <Tag
                          color="cyan"
                          style={{ marginLeft: 4, marginInlineEnd: 0, fontSize: 11, cursor: "pointer" }}
                          onClick={(e) => {
                            e.stopPropagation();
                            void onMergeAdjacent([g.ids]);
                          }}
                        >
                          可合并({g.count})
                        </Tag>
                      </Tooltip>
                    );
                  })()}
                </span>
              );
            },
          },
          {
            title: "置信度",
            key: "conf",
            width: 90,
            sorter: true,
            sortOrder: tableSort.field === "conf" ? tableSort.order : null,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) return <span style={{ color: "#888" }}>—</span>;
              return i.ai_confidence == null ? (
                <span style={{ color: "#bbb" }}>—</span>
              ) : (
                <Tag color={confColor(i.ai_confidence)} style={{ marginRight: 0 }}>
                  {(i.ai_confidence * 100).toFixed(0)}%
                </Tag>
              );
            },
          },
          {
            title: (
              <Tooltip title="这一段怎么来的：AI 判的、人确认了还是改成了别的；从疑似片段确认上来的写着当初猜的是什么">
                来历
              </Tooltip>
            ),
            width: 190,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) {
                return <span style={{ fontSize: 12, color: "#d9d9d9" }}>{i.__summary}</span>;
              }
              if (i.ai_model_label === "__snapshot__") {
                return <Tag color="blue" style={{ margin: 0 }}>模型快照（未入标注库）</Tag>;
              }
              const st = aiState(i);
              // 刚改过的：说清楚它为什么还留在这儿（已经不符合当前筛选了）
              // 重跑之后跟人工已定片段重叠的：多半是同一段被这一版又标了一遍，
              // 但起止/置信度可能不同，值得摆在一起看，所以标出来而不是自动删
              const dupTag = dupIds?.has(i.id) ? (
                <Tooltip title="跟一段人工已确认/已修改的片段重叠——同一段被这一版又标了一遍，对比一下起止和置信度，留一条就好">
                  <Tag color="volcano" style={{ marginLeft: 4 }}>疑似重复</Tag>
                </Tooltip>
              ) : null;
              const spPath = parseSplitPath(i.ai_model_label);
              const modelTag = spPath ? (
                <Tooltip title={`AI 细分第 ${spPath.length} 级子段（谱系：${spPath.join(" → ")}s）`}>
                  <Tag color="orange" style={{ marginRight: 4, fontSize: 11, lineHeight: "17px", padding: "0 5px" }}>
                    AI细分·L{spPath.length}
                  </Tag>
                </Tooltip>
              ) : i.ai_model_label ? (
                <Tooltip title={`该片段由模型 ${i.ai_model_label} 预测生成`}>
                  <Tag color="geekblue" style={{ marginRight: 4, fontSize: 11, lineHeight: "17px", padding: "0 5px" }}>
                    {i.ai_model_label}
                  </Tag>
                </Tooltip>
              ) : null;
              const okTag = i.seg_status === "approved" ? (
                <Tooltip title={`片段审核通过：起止、类别都确认过${i.seg_reviewed_at ? `（${dayjs(i.seg_reviewed_at).format("YYYY-MM-DD HH:mm")} 审的）` : ""}。导出训练集选「只要片段审核通过的」就只要这些`}>
                  <Tag color="success">✓ 已通过{i.seg_reviewed_at ? ` ${dayjs(i.seg_reviewed_at).format("MM-DD HH:mm")}` : ""}</Tag>
                </Tooltip>
              ) : null;
              const flagTag = i.review_note ? (
                <Tooltip title={`审核标的问题：${i.review_note}。改了这条（类别或起止）就自动算处理过；没改也确认没问题的，点右边「已改好」`}>
                  <Tag color="red" style={{ maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", verticalAlign: "middle" }}>
                    有问题：{i.review_note}
                  </Tag>
                </Tooltip>
              ) : null;
              // 起止被人调过几次：鼠标停上去看每一次从哪改到哪、谁改的
              const editsTag = <BoundaryEditsTag edits={i.boundary_edits} />;
              const justTag = justEdited.has(i.id) ? (
                <Tooltip title="刚改过，暂时不受筛选影响，方便你核对">
                  <Tag color="gold" style={{ marginLeft: 4 }}>刚改</Tag>
                </Tooltip>
              ) : null;
              if (i.uncertain) {
                const k = kindOf(i.uncertain_reason);
                return (
                  <>
                    {modelTag}
                    {okTag}
                    {flagTag}
                    <Tooltip title={`${k?.hint ?? "画面看不清"}；留着当记录，不参与训练和测试打分`}>
                      <Tag color="purple">看不清</Tag>
                    </Tooltip>
                    {editsTag}
                    {justTag}
                    {dupTag}
                  </>
                );
              }
              const gateEv = gateCfg.enabled ? gateEvalMap.get(i.id) : undefined;
              const gateTag = gateEv ? (
                gateEv.pass ? (
                  <Tag color="green" style={{ fontSize: 11 }}>✓ 门控过</Tag>
                ) : (
                  <Tooltip title={`将被物理门控拦截原因：${gateEv.reasons.join(" · ")}`}>
                    <Tag color="error" style={{ fontSize: 11 }}>🚫 门控拦: {gateEv.reasons.slice(0, 2).join("·")}</Tag>
                  </Tooltip>
                )
              ) : null;
              return (
                <>
                  {modelTag}
                  {gateTag}
                  {okTag}
                  {flagTag}
                  {st === "pending" ? (
                    <Tooltip title="AI 标的，你还没表态。点右边「通过」认可它，或者直接改标签/拖起止——改了就算你的结论，不用再点通过">
                      <Tag color="orange">AI 待确认</Tag>
                    </Tooltip>
                  ) : st === "confirmed" ? (
                    <Tooltip title="你点过「通过」，这条按 AI 原样算数，会进训练集">
                      <Tag color="green">AI 已确认</Tag>
                    </Tooltip>
                  ) : st === "modified" ? (
                    // 改过之后「通过」按钮就没了，这是对的——已经是人的结论了。
                    // 但界面上不说的话，看起来像"按钮怎么没了"，人会退出去重进
                    i.ai_label_id != null && i.ai_label_id !== i.label_id ? (
                      <Tooltip title={`AI 判的是「${nameOf(i.ai_label_id)}」，人改成了「${nameOf(i.label_id)}」。已经算人的结论，会进训练集`}>
                        <Tag color="blue">AI {nameOf(i.ai_label_id)} → {nameOf(i.label_id)}</Tag>
                      </Tooltip>
                    ) : i.ai_label_id != null ? (
                      <Tooltip title={`类别没改，起止从 ${formatMs(i.ai_start_ms ?? 0)} ~ ${formatMs(i.ai_end_ms ?? 0)} 调成了现在这样`}>
                        <Tag color="blue">AI ✓ 改了起止</Tag>
                      </Tooltip>
                    ) : (
                      <Tooltip title="你改过这条（换了标签或拖过起止），已经算你的结论，会进训练集。这条是记录 AI 原始判断之前改的，原来是什么已经查不到">
                        <Tag color="blue">AI 已纠正</Tag>
                      </Tooltip>
                    )
                  ) : i.cand_label_name ? (
                    <Tooltip title={`从「疑似片段」确认上来的：${REASON_LABEL[i.cand_reason as keyof typeof REASON_LABEL] ?? i.cand_reason ?? ""}，当初猜的是「${i.cand_label_name}」`}>
                      <Tag color="cyan">
                        {candTitle(i.cand_label_name)} {nameOf(i.label_id) === i.cand_label_name ? "✓" : `→ ${nameOf(i.label_id)}`}
                      </Tag>
                    </Tooltip>
                  ) : (
                    <Tooltip title="你自己画的，不是 AI 标的">
                      <Tag>人工</Tag>
                    </Tooltip>
                  )}
                  {editsTag}
                  {justTag}
                  {dupTag}
                </>
              );
            },
          },
          {
            // 行里这些按钮天天点，悬停就弹说明太烦：说明都收进表头的问号
            title: (
              <span>操作 <Tooltip overlayStyle={{ maxWidth: 460 }} title={
                <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                  <div><b>循环播放</b>：只循环播放这一段，反复看起止对不对</div>
                  <div><b>改成 X</b>：照你最近的习惯猜的（同一个原类别以前改成什么最多），点一下直接改；不对就点 ▾ 选别的</div>
                  <div><b>🔖备忘</b>：留着以后处理的——复合要拆 / 边界拿不准 / 画面跟 IMU 对不上 / 其它，可以打好几个。不退回、不挡通过、不影响导出，项目行上能看到有几段，回头按「有备忘」筛</div>
                  <div><b>通过</b>：起止、类别都没问题，片段审核通过（导出可以只要通过的）；AI 片段的「通过」= 确认 AI 预测正确</div>
                  <div><b>有问题</b>：标出这条哪里不对，退回时标注员只改这几条</div>
                  <div><b>待定</b>：拿不准，留着但不进训练集</div>
                  <div><b>✂ 拆开</b>：播放线压在这段上就从播放线拆，否则对半拆；也可以在波形上 Alt+点，或 Alt+S</div>
                  <div><b>夜视</b>：太黑看不清时，原样 / 拉伸 / 多帧堆栈三张并排</div>
                </div>}>
                <QuestionCircleOutlined style={{ color: "#999", cursor: "help" }} />
              </Tooltip></span>
            ),
            // 高频操作保留在行内（跳转 / 循环 / 改类别 / 通过 / 更多 / 删除），低频项收进「更多」下拉，避免挤出右边界
            width: 340,
            render: (_, raw: LabelItem) => {
              const i = raw as SplitRow;
              if (i.__isGroup) {
                const pendingIds = i.__pendingIds ?? [];
                return (
                  <Space size={4}>
                    <Button size="small" type="link" style={{ paddingInline: 4, color: "#fa8c16" }} onClick={() => toggleGroup(i.__groupKey!)}>
                      {i.__collapsed ? `展开 (${i.__count})` : "收起目录"}
                    </Button>
                    <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => onSeek(i.start_time_ms)}>
                      跳转
                    </Button>
                    {loopButton(i.start_time_ms, i.end_time_ms)}
                    {!readOnly && pendingIds.length > 0 && (
                      <Button size="small" type="link" style={{ paddingInline: 4, color: "#52c41a" }} onClick={() => update(pendingIds, { ai_confirmed: true })}>
                        全部通过 ({pendingIds.length})
                      </Button>
                    )}
                    {onAiSplitRevert && (i.__childIds?.length ?? 0) > 0 && (
                      <Popconfirm
                        title={`把这 ${i.__childIds!.length} 条子段还原合回原段？`}
                        description="会合并回拆分前的 1 条片段，方便重新处理。"
                        okText="确认还原"
                        cancelText="取消"
                        onConfirm={() => onAiSplitRevert(i.__childIds!)}
                      >
                        <Button size="small" type="link" style={{ paddingInline: 4, color: "#999" }}>
                          还原原段
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                );
              }
              const st = aiState(i);
              const showSegApprove = !!(onSegApprove && i.id > 0 && !i.review_note);
              const moreItems: NonNullable<MenuProps["items"]> = [];
              if (!readOnly) {
                moreItems.push(
                  i.uncertain
                    ? {
                        key: "uncertain-off",
                        label: <span style={{ color: "#52c41a" }}>✓ 取消看不清</span>,
                        onClick: () => { const left = marksOf(i).filter((m) => m !== "unclear").join(","); update([i.id], { uncertain: false, uncertain_reason: null, marks: left || null }); },
                      }
                    : {
                        key: "uncertain-on",
                        label: <span style={{ color: "#faad14" }}>👁 看不清（跳过不计分）</span>,
                        onClick: () => { const left = marksOf(i).filter((m) => m !== "unclear").join(","); update([i.id], { uncertain: true, uncertain_reason: "no_view", marks: left || null }); },
                      },
                );
              }
              if (canMark && (i.id > 0 || !readOnly)) {
                moreItems.push({
                  key: "mark",
                  label: `🔖 写备忘${i.marks ? `（${marksOf(i).length}）` : ""}`,
                  onClick: () => openMarks(i),
                });
              }
              if (onReviewNote && i.id > 0) {
                if (i.review_note) {
                  moreItems.push({
                    key: "clear-note",
                    label: reviewNoteClearOnly ? "已改好" : "清除问题",
                    onClick: () => onReviewNote(i, null),
                  });
                } else if (!reviewNoteClearOnly) {
                  moreItems.push({
                    key: "review-note",
                    label: <span style={{ color: "#ff4d4f" }}>有问题</span>,
                    children: [
                      ...REVIEW_NOTE_PRESETS.map((t) => ({
                        key: `note:${t}`,
                        label: t,
                        onClick: () => onReviewNote(i, t),
                      })),
                      {
                        key: "note:__other",
                        label: "其他原因…",
                        onClick: () => { setNoteFor(i); setNoteText(""); },
                      },
                    ],
                  });
                }
              }
              if (showSegApprove && i.seg_status === "approved" && onSendBackReviewer && i.seg_reviewed_by != null) {
                moreItems.push({
                  key: "send-back",
                  label: <span style={{ color: "#ff4d4f" }}>退回给通过人</span>,
                  children: [
                    ...REVIEW_NOTE_PRESETS.map((t) => ({
                      key: `sb:${t}`,
                      label: t,
                      onClick: () => onSendBackReviewer(i, t),
                    })),
                    {
                      key: "sb:__none",
                      label: "不写原因，直接退回",
                      onClick: () => onSendBackReviewer(i, null),
                    },
                  ],
                });
              }
              if (!readOnly && showSegApprove && st === "pending") {
                moreItems.push({
                  key: "ai-confirm",
                  label: "✓ 仅确认 AI 预测",
                  onClick: () => update([i.id], { ai_confirmed: true }),
                });
              }
              if (!readOnly && showSegApprove && st === "confirmed") {
                moreItems.push({
                  key: "ai-unconfirm",
                  label: "撤销 AI 确认",
                  onClick: () => update([i.id], { ai_confirmed: false }),
                });
              }

              if (!readOnly && onSplit) {
                moreItems.push({
                  key: "split",
                  label: "✂ 拆开",
                  onClick: () => onSplit(i.id),
                });
              }
              if (onAiSplit && (i.end_time_ms - i.start_time_ms) >= 4000 && i.ai_model_label !== "__snapshot__") {
                moreItems.push({
                  key: "ai-split",
                  label: "✨ AI自动细分（抓挠/甩头/活动）",
                  onClick: () => {
                    Modal.confirm({
                      title: "用 AI 专模自动细分这段片段？",
                      content: "会自动切分里面的抓挠、甩头/抖身和非抓挠（活动），拆成独立子段供你核对微调起止。",
                      okText: "开始 AI 细分",
                      cancelText: "取消",
                      onOk: () => onAiSplit(i.id, "auto"),
                    });
                  },
                });
              }
              if (onAiSplit && (i.end_time_ms - i.start_time_ms) >= 2500 && i.ai_model_label !== "__snapshot__") {
                moreItems.push({
                  key: "ai-split-bark",
                  label: "🔊 AI切分吠叫（按停顿自动切）",
                  onClick: () => {
                    Modal.confirm({
                      title: "按波形脉冲与停顿自动切分「吠叫」？",
                      content: "会自动按 0.25s 3轴加速度脉冲把每次吠叫切分成独立「吠叫」片段，较长停顿标为静止/活动，并收纳在目录里（随时可还原原段）。",
                      okText: "开始切分吠叫",
                      cancelText: "取消",
                      onOk: () => onAiSplit(i.id, "bark"),
                    });
                  },
                });
              }
              if (!readOnly && i.from_candidate_id != null && onReturnToCandidate) {
                moreItems.push({
                  key: "return-cand",
                  label: "退回候选重新判断",
                  onClick: () => {
                    Modal.confirm({
                      title: "退回候选重新判断？",
                      content: "删掉这条片段，对应的「疑似片段」回到待确认",
                      onOk: () => onReturnToCandidate(i),
                    });
                  },
                });
              }
              if (onLowlight) {
                moreItems.push({
                  key: "lowlight",
                  label: "夜视对比",
                  onClick: () => onLowlight(i.start_time_ms, i.end_time_ms),
                });
              }

              const playS = focusWin ? Math.max(i.start_time_ms, focusWin.s) : i.start_time_ms;
              const playE = focusWin ? Math.min(i.end_time_ms, focusWin.e) : i.end_time_ms;

              if (i.ai_model_label === "__snapshot__") {
                return (
                  <Space size={0} wrap={false}>
                    <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => onSeek(playS)}>
                      跳转
                    </Button>
                    {loopButton(playS, playE)}
                  </Space>
                );
              }
              return (
                <Space size={0} wrap={false}>
                  <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => onSeek(playS)}>
                    跳转
                  </Button>
                  {loopButton(playS, playE)}
                  {canRelabel && (() => {
                    const g = guessRelabel(relabelHist, i.label_id);
                    const ok = g != null && labels.some((l) => l.id === g);
                    return (
                      <Space.Compact size="small">
                        {ok && (
                          <Button size="small" type="link" style={{ color: colorOf(g!), paddingInline: "4px 2px" }} onClick={() => relabel(i, g!)}>
                            改成{nameOf(g!)}
                          </Button>
                        )}
                        <Popover trigger="click" placement="bottomRight" destroyTooltipOnHide
                          title="改成哪个类别" content={
                            <LabelTreeSelect labels={labels} value={i.label_id} style={{ width: 240 }} recent={recent}
                              onChange={(v) => relabel(i, v)} title="改类别" />
                          }>
                          <Button size="small" type="link" style={{ paddingInline: ok ? "2px 4px" : 4 }}>
                            {ok ? <DownOutlined style={{ fontSize: 10 }} /> : <>改类别 <DownOutlined style={{ fontSize: 10 }} /></>}
                          </Button>
                        </Popover>
                      </Space.Compact>
                    );
                  })()}
                  {showSegApprove ? (
                    i.seg_status === "approved" ? (
                      <Button size="small" type="link" style={{ color: "#999", paddingInline: 4 }} onClick={() => onSegApprove!(i, false)}>
                        撤销通过
                      </Button>
                    ) : (
                      <Button size="small" type="link" style={{ color: "#52c41a", paddingInline: 4 }} onClick={() => onSegApprove!(i, true)}>
                        通过
                      </Button>
                    )
                  ) : !readOnly && st === "pending" ? (
                    <Button size="small" type="link" style={{ paddingInline: 4 }} icon={<CheckOutlined />} onClick={() => update([i.id], { ai_confirmed: true })}>
                      通过
                    </Button>
                  ) : !readOnly && st === "confirmed" ? (
                    <Button size="small" type="link" style={{ color: "#999", paddingInline: 4 }} onClick={() => update([i.id], { ai_confirmed: false })}>
                      撤销
                    </Button>
                  ) : null}
                  {onAiSplit && (i.end_time_ms - i.start_time_ms) >= 6000 && i.ai_model_label !== "__snapshot__" && (
                    <Popconfirm
                      title="用 AI 专模自动细分这段片段？"
                      description="会自动切分里面的抓挠、甩头/抖身和非抓挠（活动），拆成独立子段供你核对微调起止。"
                      okText="开始 AI 细分"
                      cancelText="取消"
                      onConfirm={() => onAiSplit(i.id)}
                    >
                      <Button size="small" type="link" style={{ paddingInline: 4, color: "#fa8c16" }}>
                        AI细分
                      </Button>
                    </Popconfirm>
                  )}
                  {moreItems.length > 0 && (
                    <Dropdown menu={{ items: moreItems }} trigger={["click"]}>
                      <Button size="small" type="link" style={{ paddingInline: 4, color: (i.review_note || i.marks) ? "#faad14" : undefined }}>
                        更多 <DownOutlined style={{ fontSize: 10 }} />
                      </Button>
                    </Dropdown>
                  )}
                  {readOnly && canDeleteReadOnly && (
                    <Popconfirm
                      title="删掉这一段？"
                      description={i.from_candidate_id != null ? "直接从库里删（不用认领）。它是从疑似片段确认来的，那条候选会一起标成「排除」" : "直接从库里删（不用认领），标注员那边会同步"}
                      okText="删除"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => onDelete(i.id)}
                    >
                      <Button size="small" danger type="link" style={{ paddingInline: 4 }}>删除</Button>
                    </Popconfirm>
                  )}
                  {!readOnly &&
                    (i.from_candidate_id != null ? (
                      <Popconfirm
                        title="确定直接删？"
                        description={
                          <div style={{ maxWidth: 320 }}>
                            这条是从候选确认上来的。直接删只删片段，那条候选仍留在「已确认」，
                            之后「找相似 / 一句话找画面」再找到同一段会当成写过了而跳过，
                            这一段就写不回来了。
                            <br />
                            想重新判断的话，点「更多 → 退回候选重新判断」。
                          </div>
                        }
                        okText="还是直接删"
                        cancelText="算了"
                        okButtonProps={{ danger: true }}
                        onConfirm={() => onDelete(i.id)}
                      >
                        <Button size="small" danger type="link" style={{ paddingInline: 4 }}>删除</Button>
                      </Popconfirm>
                    ) : (
                      <Button size="small" danger type="link" style={{ paddingInline: 4 }} onClick={() => onDelete(i.id)}>
                        删除
                      </Button>
                    ))}
                </Space>
              );
            },
          },
        ]}
      />

      )}

      <Modal
        open={markFor != null}
        title={markFor ? `备忘这一段（${formatMs(markFor.start_time_ms)} ${nameOf(markFor.label_id)}）` : ""}
        okText="保存"
        onCancel={() => setMarkFor(null)}
        onOk={() => { if (markFor) setMarks(markFor, markSel, markNote.trim() || null); setMarkFor(null); }}
        footer={(_, { OkBtn, CancelBtn }) => (
          <>
            {markFor?.marks && (
              <Button style={{ float: "left" }} onClick={() => { if (markFor) setMarks(markFor, [], null); setMarkFor(null); }}>清掉备忘</Button>
            )}
            <CancelBtn /><OkBtn />
          </>
        )}
      >
        <Checkbox.Group value={markSel} onChange={(v) => setMarkSel(v as string[])} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {MARK_KINDS.map((k) => <Checkbox key={k.value} value={k.value}><Tag color={k.color}>{k.short}</Tag>{k.label}</Checkbox>)}
        </Checkbox.Group>
        <Input.TextArea style={{ marginTop: 12 }} rows={2} maxLength={300} showCount value={markNote} onChange={(e) => setMarkNote(e.target.value)}
          placeholder="备注（可选）：比如「前半段在走、后半段在甩」「画面里狗在睡，IMU 一直在动」" />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>只是记号，不影响导出训练集；要排除出训练集用「待定」</Typography.Text>
      </Modal>
      <Modal
        title="调整起止时间"
        open={editing != null}
        onCancel={() => setEditing(null)}
        onOk={applyEditor}
        okButtonProps={{ disabled: editEnd <= editStart }}
        width={420}
        destroyOnClose
      >
        {editing && (
          <Space direction="vertical" style={{ width: "100%" }}>
            <Typography.Text type="secondary">
              <Tag color={colorOf(editing.label_id)}>{nameOf(editing.label_id)}</Tag>
              单位：秒（相对 IMU 起点），也可以直接在波形上拖色块的左右边缘。
            </Typography.Text>
            <Space>
              <span style={{ width: 36, display: "inline-block" }}>开始</span>
              <InputNumber
                min={0}
                max={durationMs != null ? durationMs / 1000 : undefined}
                step={0.1}
                precision={3}
                value={editStart}
                onChange={(v) => setEditStart(v ?? 0)}
                style={{ width: 140 }}
              />
              <span style={{ color: "#999" }}>{formatMs(editStart * 1000)}</span>
              <Button size="small" type="link" onClick={() => onSeek(editStart * 1000)}>
                跳到这里
              </Button>
            </Space>
            <Space>
              <span style={{ width: 36, display: "inline-block" }}>结束</span>
              <InputNumber
                min={0}
                max={durationMs != null ? durationMs / 1000 : undefined}
                step={0.1}
                precision={3}
                value={editEnd}
                onChange={(v) => setEditEnd(v ?? 0)}
                style={{ width: 140 }}
              />
              <span style={{ color: "#999" }}>{formatMs(editEnd * 1000)}</span>
              <Button size="small" type="link" onClick={() => onSeek(editEnd * 1000)}>
                跳到这里
              </Button>
            </Space>
            {editEnd <= editStart && <Typography.Text type="danger">结束必须晚于开始</Typography.Text>}
          </Space>
        )}
      </Modal>
      <Modal
        title="这条片段有什么问题？"
        open={noteFor != null}
        okText="标为有问题"
        okButtonProps={{ disabled: !noteText.trim() }}
        onOk={() => { if (noteFor && onReviewNote) onReviewNote(noteFor, noteText.trim()); setNoteFor(null); }}
        onCancel={() => setNoteFor(null)}
        destroyOnClose
      >
        <Input.TextArea
          autoFocus
          maxLength={300}
          rows={3}
          value={noteText}
          onChange={(e) => setNoteText(e.target.value)}
          placeholder="写给标注员看的一句话，比如：12 秒后是在走路，不是抓挠"
        />
      </Modal>
    </div>
  );
}
