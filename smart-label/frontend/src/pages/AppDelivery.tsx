import { useSearchParams } from "react-router-dom";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Alert, Badge, Button, Card, Checkbox, Col, Collapse, Drawer, Empty, Input, Modal, Popover, Progress, Row, Segmented, Select, Space, Spin, Statistic, Switch, Table, Tag, Tooltip, Typography, message, theme,
} from "antd";
import { CalendarOutlined, CheckCircleFilled, CheckCircleOutlined, CloseCircleFilled, CloudDownloadOutlined, CopyOutlined, PlayCircleOutlined, QuestionCircleFilled, ReloadOutlined, SettingOutlined, StepBackwardOutlined, StepForwardOutlined, ThunderboltOutlined, VideoCameraOutlined } from "@ant-design/icons";
import request, { errMsg } from "@/utils/request";
import { useAuthStore } from "@/stores/authStore";
import DeliveryImuWave, { ImuTag, loadImuWindow } from "@/components/DeliveryImuWave";
import ItchAnalyticsPanel, { type ItchMetricKey } from "@/components/ItchAnalyticsPanel";
import CareAnalyticsPanel, { type CareEngineView } from "@/components/CareAnalyticsPanel";

interface LocateCam {
  video_url: string; filename: string; camera: string; label?: string; imu: string;
  offset_s: number; event_offset_s: number; end_offset_s: number; clip_base_s?: number;
  clip_len_s?: number | null; stitched_files?: number;
  health?: { verdict: string; dark_frames?: number; sampled?: number; error?: string | null } | null;
}
interface LocateInfo extends LocateCam {
  cameras?: LocateCam[];
}

// 睡眠：附加在静止/休息上的标志。筛选用一个不会跟 0x09 类别冲突的值
const SLEEP_FILTER = 99;
// 单项圈视图里「无数据」行用的类别号（只在页面上，不是 0x09 类别）
const NODATA_CLS = -1;
// 「无数据」筛选项的值（-1 已经是「全部」）和时间轴上的颜色
const NODATA_FILTER = 98;
// 项圈视图里的「对比」选项值（"" = 融合，"IMUn" = 只看某个项圈）
const CMP_VIEW = "__cmp";
const NODATA_COLOR = "#1f1f1f";
const SLEEP_COLOR = "#9254de";
function SleepTag({ text }: { text: string }) {
  return (
    <span
      style={{
        display: "inline-block", padding: "0 8px", marginLeft: 4, lineHeight: "20px", fontSize: 12, fontWeight: 700,
        color: "#fff", background: SLEEP_COLOR, border: "2px solid #d3adf7", borderRadius: 4, whiteSpace: "nowrap",
        verticalAlign: "middle",
      }}
    >
      {text}
    </span>
  );
}
const LOOP_KEY = "smart-label:app-delivery-loop-seg";
const RATE_KEY = "smart-label:app-delivery-play-rate";

const { Title, Text } = Typography;

interface DayDogInfo {
  dog_name: string;
  imus: string[];
  csv_count?: number;
  cached?: boolean;
}

interface DayOption {
  date: string;
  site: string;
  dir_name: string;
  csv_count: number;
  cached_dogs?: number;
  dogs: DayDogInfo[];
}

interface MergedDogInfo extends DayDogInfo {
  site: string;
  key: string; // `${site}::${dog_name}`
}

interface MergedDayCard {
  key: string; // `${date}::${site}` (site is "__all" when merged)
  date: string;
  site: string;
  sites: string[];
  csv_count: number;
  cached_dogs: number;
  dogs: MergedDogInfo[];
}

interface DeliveryEvent {
  seq: number;
  start_ts: number;
  start_time: string;
  duration_s: number;
  class_id: number;
  class_name: string;
  confidence: number;
  flags: number;
  interpolated: boolean;
  source_imu: string;
  /** 静止/休息里判成睡眠（连续 ≥3 min、只剩呼吸起伏且头不动）；附加标志，不是 0x09 类别 */
  sleep?: boolean;
}

interface DogDelivery {
  device_id: string;
  dog_name: string;
  site?: string;
  source_imus: string[];
  coverage: {
    raw_covered_s: number;
    raw_coverage_pct: number;
    gap_count: number;
    gap_total_s: number;
  };
  summary: {
    event_count: number;
    scratch_count: number;
    scratch_s: number;
    active_s: number;
    rest_s: number;
    unworn_s: number;
    sleep_s?: number;
  };
  events: DeliveryEvent[];
  /** 两个项圈的狗：每个项圈单独一份（不融合、断档不补），页面查问题用，不导出 */
  per_imu?: Record<string, Pick<DogDelivery, "coverage" | "summary" | "events">>;
}

interface DeliveryPayload {
  schema_version: string;
  date: string;
  site: string;
  model: string;
  gap_mode: string;
  slice_checkpoints: boolean;
  generated_at: string;
  elapsed_s: number;
  source_files: { total: number; ok: number; error: number };
  dogs: DogDelivery[];
}

interface BatchStatus {
  running: boolean;
  status: string;
  total: number;
  done: number;
  current: string;
  started_at: number;
  finished_at: number;
  errors: string[];
}

export interface EventReviewItem {
  key: string;
  date: string;
  site: string;
  dog_name: string;
  start_ts: number;
  start_time: string;
  duration_s: number;
  source_imu: string;
  pred_class_id: number;
  pred_class_name: string;
  pred_confidence: number;
  seq: number;
  model: string;
  verdict: ReviewVerdict;
  tags: string[];
  note: string;
  reviewer?: string;
  updated_at?: string;
}

interface DogDoneRecord {
  site: string;
  dog_name: string;
  model?: string;
  done: boolean;
  note?: string;
  reviewer?: string;
  updated_at?: string;
}

interface DateReviewsPayload {
  date: string;
  updated_at: string;
  items: Record<string, EventReviewItem>;
  dogs_done: Record<string, DogDoneRecord>;
}

type ReviewVerdict = "scratch" | "not_scratch" | "rest" | "sleep" | "active" | "not_active" | "unworn" | "worn" | "unsure";
type ReviewFilterKey = "all" | "pending" | "reviewed" | ReviewVerdict;

interface DogReviewSummaryStat {
  site: string;
  dog_name: string;
  total_scratches: number;
  reviewed_scratches: number;
  true_scratches: number;
  false_scratches: number;
  unsure_scratches?: number;
  explicit_done: boolean;
  done: boolean;
  by_cls?: Record<string, [number, number]>;
}

interface ReviewsSummaryPayload {
  dog_sizes?: Record<string, string>;
  by_date: Record<string, {
    date: string;
    total_items_saved: number;
    dogs: Record<string, DogReviewSummaryStat>;
  }>;
}

interface ImuBindingRow {
  imu: string;
  csv_count: number;
  sample_count: number;
  bound_sample_count: number;
  mixed_samples?: boolean;
  dog_id: number | null;
  dog_name: string | null;
  display_name: string;
  unbound: boolean;
  source: "override" | "unbound" | "samples" | "legacy_default" | "profile_default";
  default_dog_id: number | null;
  default_dog_name: string | null;
}

interface ImuCandidateDog {
  id: number;
  dog_code: string;
  name: string;
  imu: string;
  site_name: string;
  site_key: string;
}

interface DayImuBindingsResp {
  date: string;
  site: string;
  items: ImuBindingRow[];
  dogs: ImuCandidateDog[];
}

interface ImuBindingUpdateResp {
  bindings: DayImuBindingsResp;
  updated_samples: number;
  migrated_reviews: number;
  resolved_dog_name: string;
  delivery: DeliveryPayload | null;
}

const NOT_SCRATCH_QUICK_TAGS = [
  "走路/小跑",
  "舔毛/啃咬自身",
  "甩头/抖身",
  "扒笼/扒门",
  "吠叫",
  "人狗互动/抱拍",
  "原地转圈",
  "蹲坐/静止微动",
  "睡觉伸懒腰",
  "未佩戴/摘戴",
  "画面遮挡/复杂情况",
];

const SCRATCH_QUICK_TAGS = [
  "起止精准",
  "前面偏长(含非抓挠)",
  "后面偏长",
  "漏前抓挠(偏晚)",
  "漏后抓挠(偏早)",
  "抓挠偏轻/短暂",
  "蹭痒/啃痒(算抓挠)",
];

const UNSURE_QUICK_TAGS = [
  "不在画面",
  "被遮挡/背对镜头",
  "距离太远/看不清",
  "暗光/夜视模糊",
  "两只狗混一起",
  "无对应视频",
  "动作模糊难判断",
];

const REST_QUICK_TAGS = [
  "趴卧清醒",
  "端坐/站立不动",
  "抬头张望",
  "舔毛/理毛",
  "刚躺下未睡",
  "其实在活动",
  "其实是抓挠(漏检)",
  "未佩戴静置",
];

const SLEEP_QUICK_TAGS = [
  "侧卧熟睡",
  "趴睡闭眼",
  "蜷缩熟睡",
  "呼吸平稳",
  "浅睡偶有微动",
  "睡中翻身/抽动",
  "入睡/醒来边界偏宽",
];

const ACTIVE_QUICK_TAGS = [
  "走动/小跑",
  "进食/喝水",
  "玩闹/互动",
  "嗅闻/探索",
  "扒笼/转圈",
  "甩头/抖身",
];

const NOT_ACTIVE_QUICK_TAGS = [
  "其实是抓挠(漏检)",
  "其实是静止",
  "其实是睡眠",
  "未佩戴搬动/晃动",
];

const UNWORN_QUICK_TAGS = [
  "摘下静置桌面",
  "充电中",
  "人工手持/更换",
];

const WORN_QUICK_TAGS = [
  "佩戴熟睡(极静误判)",
  "佩戴静止",
  "项圈佩戴过松",
];

const BUILTIN_TAGS_BY_VERDICT: Record<ReviewVerdict, string[]> = {
  scratch: SCRATCH_QUICK_TAGS,
  not_scratch: NOT_SCRATCH_QUICK_TAGS,
  rest: REST_QUICK_TAGS,
  sleep: SLEEP_QUICK_TAGS,
  active: ACTIVE_QUICK_TAGS,
  not_active: NOT_ACTIVE_QUICK_TAGS,
  unworn: UNWORN_QUICK_TAGS,
  worn: WORN_QUICK_TAGS,
  unsure: UNSURE_QUICK_TAGS,
};

const VERDICT_META: Record<ReviewVerdict, {
  label: string;
  full: string;
  tip: string;
  tagColor: string;
  capHex: string;
  borderHex: string;
  activeBg: string;
  activeBorder: string;
  idleBorder: string;
  idleText: string;
  kind: "pos" | "neg" | "unsure" | "sleep" | "rest";
}> = {
  scratch: {
    label: "抓挠", full: "✓ 已确认：抓挠", tip: "✅ 已确认:抓挠",
    tagColor: "success", capHex: "#52c41a", borderHex: "#52c41a",
    activeBg: "#389e0d", activeBorder: "#52c41a", idleBorder: "rgba(82,196,26,0.55)", idleText: "#73d13d", kind: "pos",
  },
  not_scratch: {
    label: "非抓挠", full: "✗ 已确认：非抓挠", tip: "❌ 已确认:非抓挠",
    tagColor: "error", capHex: "#faad14", borderHex: "#ff7875",
    activeBg: "#cf1322", activeBorder: "#ff4d4f", idleBorder: "rgba(255,77,79,0.55)", idleText: "#ff7875", kind: "neg",
  },
  rest: {
    label: "静止", full: "🛋️ 已确认：静止", tip: "🛋️ 已确认:静止",
    tagColor: "geekblue", capHex: "#69b1ff", borderHex: "#4096ff",
    activeBg: "#1d39c4", activeBorder: "#597ef7", idleBorder: "rgba(89,126,247,0.55)", idleText: "#85a5ff", kind: "rest",
  },
  sleep: {
    label: "睡眠", full: "😴 已确认：睡眠", tip: "😴 已确认:睡眠",
    tagColor: "purple", capHex: "#b37feb", borderHex: "#9254de",
    activeBg: "#722ed1", activeBorder: "#b37feb", idleBorder: "rgba(146,84,222,0.6)", idleText: "#d3adf7", kind: "sleep",
  },
  active: {
    label: "活动", full: "✓ 已确认：活动", tip: "✅ 已确认:活动",
    tagColor: "success", capHex: "#52c41a", borderHex: "#52c41a",
    activeBg: "#389e0d", activeBorder: "#52c41a", idleBorder: "rgba(82,196,26,0.55)", idleText: "#73d13d", kind: "pos",
  },
  not_active: {
    label: "非活动", full: "✗ 已确认：非活动", tip: "❌ 已确认:非活动",
    tagColor: "error", capHex: "#faad14", borderHex: "#ff7875",
    activeBg: "#cf1322", activeBorder: "#ff4d4f", idleBorder: "rgba(255,77,79,0.55)", idleText: "#ff7875", kind: "neg",
  },
  unworn: {
    label: "未佩戴", full: "✓ 已确认：未佩戴", tip: "✅ 已确认:未佩戴",
    tagColor: "success", capHex: "#52c41a", borderHex: "#52c41a",
    activeBg: "#389e0d", activeBorder: "#52c41a", idleBorder: "rgba(82,196,26,0.55)", idleText: "#73d13d", kind: "pos",
  },
  worn: {
    label: "已佩戴", full: "✗ 已确认：已佩戴", tip: "❌ 已确认:已佩戴",
    tagColor: "error", capHex: "#faad14", borderHex: "#ff7875",
    activeBg: "#cf1322", activeBorder: "#ff4d4f", idleBorder: "rgba(255,77,79,0.55)", idleText: "#ff7875", kind: "neg",
  },
  unsure: {
    label: "不确定", full: "? 已标记：不确定", tip: "❓ 已标记:不确定",
    tagColor: "processing", capHex: "#1677ff", borderHex: "#1677ff",
    activeBg: "#0958d9", activeBorder: "#4096ff", idleBorder: "rgba(22,119,255,0.55)", idleText: "#69b1ff", kind: "unsure",
  },
};

function verdictOptionsForEvent(ev: DeliveryEvent | null | undefined): [ReviewVerdict, ReviewVerdict, ReviewVerdict] {
  const cid = ev?.class_id ?? 3;
  if (cid === 1) return ["rest", "sleep", "unsure"];
  if (cid === 2) return ["active", "not_active", "unsure"];
  if (cid === 0) return ["unworn", "worn", "unsure"];
  return ["scratch", "not_scratch", "unsure"];
}

function defaultDraftVerdictForEvent(ev: DeliveryEvent | null | undefined): ReviewVerdict {
  const cid = ev?.class_id ?? 3;
  if (cid === 1) return ev?.sleep ? "sleep" : "rest";
  if (cid === 2) return "active";
  if (cid === 0) return "unworn";
  return "not_scratch";
}

const _REVIEW_MATCH_CACHE = new WeakMap<
  EventReviewItem[],
  { byCls: Record<number, EventReviewItem[]>; memo: WeakMap<DeliveryEvent, EventReviewItem | null> }
>();

function matchEventReview(ev: DeliveryEvent, dogItems: EventReviewItem[]): EventReviewItem | null {
  if (!dogItems || dogItems.length === 0 || ev.class_id === NODATA_CLS) return null;
  let entry = _REVIEW_MATCH_CACHE.get(dogItems);
  if (!entry) {
    const byCls: Record<number, EventReviewItem[]> = { 0: [], 1: [], 2: [], 3: [] };
    for (const it of dogItems) {
      const c = it.pred_class_id ?? 3;
      (byCls[c] ?? (byCls[c] = [])).push(it);
    }
    entry = { byCls, memo: new WeakMap() };
    _REVIEW_MATCH_CACHE.set(dogItems, entry);
  }
  if (entry.memo.has(ev)) {
    return entry.memo.get(ev) ?? null;
  }
  const evCls = ev.class_id;
  const cand = entry.byCls[evCls];
  if (!cand || cand.length === 0) {
    entry.memo.set(ev, null);
    return null;
  }

  const evS = ev.start_ts;
  const evD = Math.max(1, ev.duration_s || 1);
  const evE = evS + evD;

  for (const it of cand) {
    if (Math.abs(it.start_ts - evS) <= 0.6) {
      entry.memo.set(ev, it);
      return it;
    }
  }
  if (evCls === 3) {
    let best: EventReviewItem | null = null;
    let bestScore = -1e9;
    for (const it of cand) {
      const rs = it.start_ts;
      const rd = Math.max(1, it.duration_s || 1);
      const ov = Math.min(evE, rs + rd) - Math.max(evS, rs);
      if (ov >= 0.8 || Math.abs(rs - evS) <= 1.5) {
        const sc = ov - 0.1 * Math.abs(rs - evS);
        if (!best || sc > bestScore) {
          best = it;
          bestScore = sc;
        }
      }
    }
    entry.memo.set(ev, best);
    return best;
  }
  for (const it of cand) {
    const rs = it.start_ts;
    const rd = Math.max(1, it.duration_s || 1);
    if (Math.abs(rs - evS) <= 1.0 && Math.abs(rd - evD) <= Math.max(2.0, 0.25 * evD)) {
      entry.memo.set(ev, it);
      return it;
    }
  }
  entry.memo.set(ev, null);
  return null;
}

const CLS_COLORS: Record<number, string> = {
  0: "#8c8c8c",
  1: "#4c72b0",
  2: "#55a868",
  3: "#c44e52",
};

const SITE_LABEL: Record<string, string> = { bolangwang: "博朗旺", yingpeng: "影棚", gouchang: "深圳狗场", __all: "全部场地" };
const SITE_SHORT: Record<string, string> = { bolangwang: "博", yingpeng: "影", gouchang: "深" };
const SITE_COLOR: Record<string, string> = { bolangwang: "#1677ff", yingpeng: "#9254de", gouchang: "#13c2c2" };
const SITE_ORDER: Record<string, number> = { bolangwang: 0, yingpeng: 1, gouchang: 2 };

const fmtDur = (sec: number) => {
  if (sec < 60) return `${sec.toFixed(0)}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

const minImuNum = (imus?: string[]): number => {
  if (!imus || !imus.length) return 9999;
  let mn = 9999;
  for (const s of imus) {
    const m = String(s).match(/(\d+)/);
    if (m) {
      const n = Number(m[1]);
      if (n < mn) mn = n;
    }
  }
  return mn;
};

/** 佛山博朗旺：IMU9/10→1号(cam1) … IMU19/20→6号(cam6) */
const bolangwangCageNum = (site?: string, imus?: string[]): number | null => {
  if (site !== "bolangwang") return null;
  const n = minImuNum(imus);
  if (n >= 9 && n <= 20) return Math.floor((n - 9) / 2) + 1;
  return null;
};

const compareBySiteAndImu = (
  aSite: string | undefined,
  aImus: string[] | undefined,
  aName: string,
  bSite: string | undefined,
  bImus: string[] | undefined,
  bName: string,
): number => {
  const so = (SITE_ORDER[aSite ?? ""] ?? 9) - (SITE_ORDER[bSite ?? ""] ?? 9);
  if (so !== 0) return so;
  const io = minImuNum(aImus) - minImuNum(bImus);
  if (io !== 0) return io;
  return aName.localeCompare(bName, "zh-CN");
};

function SitePill({ site }: { site?: string }) {
  if (!site || !SITE_SHORT[site]) return null;
  return (
    <span
      style={{
        display: "inline-block",
        fontSize: 10,
        lineHeight: "14px",
        padding: "0 4px",
        borderRadius: 3,
        fontWeight: 600,
        color: "#fff",
        background: SITE_COLOR[site] ?? "#666",
        marginRight: 3,
      }}
    >
      {SITE_SHORT[site]}
    </span>
  );
}

/** 当天 [lo, hi) 里没有任何片段覆盖的时间段 → 「无数据」伪片段（只在页面上用，不是 0x09 类别） */
const gapEvents = (events: DeliveryEvent[], lo: number, hi: number, imu: string): DeliveryEvent[] => {
  const out: DeliveryEvent[] = [];
  const sorted = [...events].sort((a, b) => a.start_ts - b.start_ts);
  let cur = lo;
  const push = (a: number, b: number) => {
    if (b - a >= 1) out.push({
      seq: -(out.length + 1), start_ts: Math.round(a), start_time: new Date(a * 1000 + 8 * 3600e3).toISOString().slice(0, 19),
      duration_s: Math.round(b - a), class_id: NODATA_CLS, class_name: "无数据", confidence: 0, flags: 0,
      interpolated: false, source_imu: imu,
    });
  };
  for (const ev of sorted) {
    if (ev.start_ts + ev.duration_s <= lo) continue;
    if (ev.start_ts >= hi) break;
    push(cur, Math.min(ev.start_ts, hi));
    cur = Math.max(cur, ev.start_ts + ev.duration_s);
  }
  push(cur, hi);
  return out;
};

const hms = (ts: number) => new Date(ts * 1000 + 8 * 3600e3).toISOString().slice(11, 19);

const Timeline24h = memo(function Timeline24h({
  dateStr, events, onPick, label, activeKey, filterSpec, reviewOf,
}: {
  dateStr: string;
  events: DeliveryEvent[];
  onPick?: (ev: DeliveryEvent) => void;
  label?: ReactNode;
  activeKey?: string;
  filterSpec?: { cls: number; minDur: number; hFrom: number; hTo: number };
  reviewOf?: (ev: DeliveryEvent) => EventReviewItem | null;
}) {
  const { token } = theme.useToken();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [cssW, setCssW] = useState<number>(0);
  const [hoverIdx, setHoverIdx] = useState<number>(-1);
  const [hoverX, setHoverX] = useState<number>(0);

  const dayStart = useMemo(() => new Date(`${dateStr}T00:00:00+08:00`).getTime() / 1000, [dateStr]);
  const gaps = useMemo(() => gapEvents(events, dayStart, dayStart + 86400, ""), [events, dayStart]);

  const fCls = filterSpec?.cls ?? -1;
  const fMinDur = filterSpec?.minDur ?? 0;
  const fHFrom = filterSpec?.hFrom ?? 0;
  const fHTo = filterSpec?.hTo ?? 24;
  const hasFilter = !!filterSpec && (fCls !== -1 || fMinDur > 0 || fHFrom !== 0 || fHTo !== 24);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setCssW((prev) => (prev === w ? prev : w));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const bars = useMemo(() => {
    const matchEv = (ev: DeliveryEvent) => {
      if (!filterSpec) return true;
      if (ev.duration_s < fMinDur) return false;
      if (fHFrom !== 0 || fHTo !== 24) {
        if (!(ev.start_ts < dayStart + fHTo * 3600 && ev.start_ts + ev.duration_s > dayStart + fHFrom * 3600)) return false;
      }
      if (fCls === -1) return true;
      if (fCls === NODATA_FILTER) return ev.class_id === NODATA_CLS;
      if (fCls === SLEEP_FILTER) return !!ev.sleep;
      return ev.class_id === fCls;
    };

    type BarItem = {
      ev: DeliveryEvent;
      isGap: boolean;
      leftFrac: number;
      durFrac: number;
      isHit: boolean;
      isDim: boolean;
      color: string;
      rev: EventReviewItem | null;
      prio: number;
    };

    const list: BarItem[] = [];
    for (const g of gaps) {
      const isHit = hasFilter && matchEv(g);
      const isDim = hasFilter && !isHit;
      const lf = Math.max(0, Math.min(1, (g.start_ts - dayStart) / 86400));
      const df = Math.max(0, Math.min(1 - lf, g.duration_s / 86400));
      list.push({
        ev: g,
        isGap: true,
        leftFrac: lf,
        durFrac: df,
        isHit,
        isDim,
        color: isHit ? "#666666" : NODATA_COLOR,
        rev: null,
        prio: isHit ? 3 : 0,
      });
    }
    for (const ev of events) {
      const isHit = hasFilter && matchEv(ev);
      const isDim = hasFilter && !isHit;
      const lf = Math.max(0, Math.min(1, (ev.start_ts - dayStart) / 86400));
      const df = Math.max(0, Math.min(1 - lf, ev.duration_s / 86400));
      const color = fCls === SLEEP_FILTER && isHit
        ? SLEEP_COLOR
        : (CLS_COLORS[ev.class_id] ?? "#dd8452");
      const rev = reviewOf ? reviewOf(ev) : null;
      list.push({
        ev,
        isGap: false,
        leftFrac: lf,
        durFrac: df,
        isHit,
        isDim,
        color,
        rev,
        prio: isHit ? 4 : (ev.class_id === 3 ? 2 : 1),
      });
    }
    return list;
  }, [events, gaps, dayStart, hasFilter, fCls, fMinDur, fHFrom, fHTo, filterSpec, reviewOf]);

  useEffect(() => {
    const cvs = canvasRef.current;
    if (!cvs || cssW <= 0) return;
    const H = 36; // y=9..35 为 26px 轨道，y=0..9 留给凸起高亮片段与选中框
    const TRACK_Y = 9;
    const TRACK_H = 26;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(H * dpr);
    if (cvs.width !== pw || cvs.height !== ph) {
      cvs.width = pw;
      cvs.height = ph;
    }
    const ctx = cvs.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, H);

    // 轨道圆角背景
    ctx.fillStyle = token.colorFillQuaternary;
    ctx.beginPath();
    ctx.roundRect(0, TRACK_Y, cssW, TRACK_H, 4);
    ctx.fill();

    let hitCount = 0;
    for (let i = 0; i < bars.length; i++) {
      if (bars[i].isHit) hitCount++;
    }
    const sparseHits = hitCount > 0 && hitCount <= 90;

    // Pass 1: 普通与置灰片段
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const isAct = activeKey === `${b.ev.seq}:${b.ev.start_ts}`;
      if (b.isHit || isAct) continue;
      const x = b.leftFrac * cssW;
      const w = Math.min(cssW - x, Math.max(cssW * 0.0018, b.durFrac * cssW));
      const y = b.isDim ? TRACK_Y + 4 : (b.isGap ? TRACK_Y : TRACK_Y + 2);
      const h = b.isDim ? TRACK_H - 4 : (b.isGap ? TRACK_H : TRACK_H - 4);
      ctx.globalAlpha = b.isDim ? 0.14 : (b.ev.interpolated ? 0.45 : 0.9);
      ctx.fillStyle = b.color;
      ctx.fillRect(x, y, w, h);
      if (b.isGap && !b.isDim && w >= 4) {
        ctx.fillStyle = "rgba(255,255,255,0.07)";
        for (let sx = x + 2; sx < x + w - 1; sx += 6) {
          ctx.fillRect(sx, y, 1.5, h);
        }
      }
      if (!b.isGap && b.ev.class_id === 3 && !b.isDim) {
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(x + w - 1, y, 1, h);
      }
      if (b.rev) {
        const vm = VERDICT_META[b.rev.verdict];
        ctx.globalAlpha = b.isDim ? 0.35 : 1;
        ctx.fillStyle = vm?.capHex ?? "#52c41a";
        ctx.fillRect(x, y, Math.max(2, w), 3);
      }
    }

    // Pass 2: 命中高亮片段（单次 Canvas 批量绘制，无千级 DOM 阴影合成卡顿）
    ctx.globalAlpha = 1;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (!b.isHit) continue;
      const isAct = activeKey === `${b.ev.seq}:${b.ev.start_ts}`;
      if (isAct) continue;
      const x = b.leftFrac * cssW;
      const w = Math.min(cssW - x, Math.max(3, cssW * 0.0032, b.durFrac * cssW));
      const y = TRACK_Y - 6;
      const h = TRACK_H + 6;
      ctx.fillStyle = b.color;
      ctx.fillRect(x, y, w, h);
      if (b.isGap) {
        ctx.fillStyle = "rgba(255,255,255,0.26)";
        for (let sx = x + 2; sx < x + w - 1; sx += 6) {
          ctx.fillRect(sx, y + 2, 1.5, h - 2);
        }
      }
      if (b.rev) {
        const vm = VERDICT_META[b.rev.verdict];
        ctx.fillStyle = vm?.capHex ?? "#52c41a";
        ctx.fillRect(x, y, w, 3);
      } else {
        ctx.fillStyle = "rgba(255,255,255,0.88)";
        ctx.fillRect(x, y, w, 2);
      }
      if (sparseHits) {
        ctx.strokeStyle = "rgba(255,255,255,0.35)";
        ctx.lineWidth = 0.75;
        ctx.strokeRect(x + 0.4, y + 0.4, Math.max(1, w - 0.8), h - 0.8);
      }
    }

    // Pass 3: 悬停与当前选中片段描边
    const drawFocus = (idx: number, isSelected: boolean) => {
      if (idx < 0 || idx >= bars.length) return;
      const b = bars[idx];
      const x = b.leftFrac * cssW;
      const minW = b.isHit || isSelected ? 3.5 : 2.5;
      const w = Math.min(cssW - x, Math.max(minW, cssW * (b.isHit ? 0.0032 : 0.002), b.durFrac * cssW));
      const y = isSelected ? 0 : (b.isHit ? TRACK_Y - 7 : TRACK_Y - 2);
      const h = H - 1 - y;
      ctx.globalAlpha = 1;
      ctx.fillStyle = b.color;
      ctx.fillRect(x, y, w, h);
      if (b.rev) {
        const vm = VERDICT_META[b.rev.verdict];
        ctx.fillStyle = vm?.capHex ?? "#52c41a";
        ctx.fillRect(x, y, w, 3);
      }
      ctx.strokeStyle = isSelected ? "#faad14" : "rgba(255,255,255,0.92)";
      ctx.lineWidth = isSelected ? 2 : 1.5;
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1.5, w - 1), Math.max(2, h - 1));
    };

    if (hoverIdx >= 0 && hoverIdx < bars.length) {
      const hb = bars[hoverIdx];
      if (activeKey !== `${hb.ev.seq}:${hb.ev.start_ts}`) {
        drawFocus(hoverIdx, false);
      }
    }
    if (activeKey) {
      const actIdx = bars.findIndex((b) => `${b.ev.seq}:${b.ev.start_ts}` === activeKey);
      if (actIdx >= 0) drawFocus(actIdx, true);
    }
  }, [bars, cssW, activeKey, hoverIdx, token.colorFillQuaternary]);

  const pickAtX = (mx: number): number => {
    if (cssW <= 0 || bars.length === 0) return -1;
    const pad = 4;
    let bestIdx = -1;
    let bestPrio = -1;
    let bestDist = 1e9;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const x0 = b.leftFrac * cssW;
      const w = Math.min(cssW - x0, Math.max(b.isHit ? 3 : 2, cssW * (b.isHit ? 0.0032 : 0.0018), b.durFrac * cssW));
      const x1 = x0 + w;
      if (mx >= x0 - pad && mx <= x1 + pad) {
        const inside = mx >= x0 && mx <= x1;
        const effPrio = b.prio + (inside ? 0.4 : 0);
        const dist = Math.abs(mx - (x0 + x1) * 0.5);
        if (effPrio > bestPrio || (effPrio === bestPrio && dist < bestDist)) {
          bestPrio = effPrio;
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    return bestIdx;
  };

  const hoveredBar = hoverIdx >= 0 && hoverIdx < bars.length ? bars[hoverIdx] : null;
  const tooltipText = useMemo(() => {
    if (!hoveredBar) return "";
    const ev = hoveredBar.ev;
    if (hoveredBar.isGap) {
      return `无数据 · ${hms(ev.start_ts)}–${hms(ev.start_ts + ev.duration_s)}（${fmtDur(ev.duration_s)}）：这段时间未采到项圈数据（点击定位列表）`;
    }
    const rev = hoveredBar.rev;
    const vm = rev ? VERDICT_META[rev.verdict] : null;
    const revTip = rev
      ? ` · ${vm?.tip ?? rev.verdict}${rev.tags?.length ? `[${rev.tags.join("/")}]` : ""}${rev.note ? `(${rev.note})` : ""}`
      : (ev.class_id === 3 || hoveredBar.isHit ? " · ⏳ 待确认" : "");
    return `#${ev.seq} ${ev.class_name}${ev.sleep ? " · 睡眠" : ""} ${ev.confidence}% · ${ev.start_time.slice(11, 19)} (${ev.duration_s}s)${ev.interpolated ? " [断档桥接]" : ""}${revTip} · 点击定位列表`;
  }, [hoveredBar]);

  return (
    <div style={label ? { display: "flex", alignItems: "flex-start", gap: 8 } : undefined}>
      {label && <div style={{ width: 150, flex: "none", paddingTop: 4, fontSize: 12 }}>{label}</div>}
      <div style={label ? { flex: 1, minWidth: 0 } : undefined}>
        <div
          ref={wrapRef}
          style={{ position: "relative", height: 36, marginTop: 0, cursor: onPick && hoverIdx >= 0 ? "pointer" : "default" }}
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const idx = pickAtX(mx);
            setHoverIdx((prev) => (prev === idx ? prev : idx));
            if (idx >= 0) setHoverX(mx);
          }}
          onMouseLeave={() => setHoverIdx(-1)}
          onClick={(e) => {
            if (!onPick) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const idx = pickAtX(e.clientX - rect.left);
            if (idx >= 0 && bars[idx]) onPick(bars[idx].ev);
          }}
        >
          <canvas ref={canvasRef} style={{ width: "100%", height: 36, display: "block" }} />
          {hoveredBar && tooltipText && (
            <div
              style={{
                position: "absolute",
                bottom: 39,
                left: Math.max(8, Math.min(Math.max(8, cssW - 16), hoverX)),
                transform: hoverX > cssW * 0.72 ? "translateX(-92%)" : hoverX < cssW * 0.22 ? "translateX(-8%)" : "translateX(-50%)",
                background: "rgba(0, 0, 0, 0.88)",
                color: "#fff",
                fontSize: 12,
                lineHeight: 1.45,
                padding: "5px 10px",
                borderRadius: 6,
                whiteSpace: "nowrap",
                pointerEvents: "none",
                zIndex: 1050,
                boxShadow: "0 4px 12px rgba(0,0,0,0.35)",
                border: "1px solid rgba(255,255,255,0.14)",
              }}
            >
              {tooltipText}
            </div>
          )}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: token.colorTextTertiary, marginTop: 1 }}>
          <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
        </div>
      </div>
    </div>
  );
});


interface TriStageContext {
  winStartTs: number;
  winEndTs: number;
  prePadS: number;
  postPadS: number;
  stage1StartTs: number;
  stage2StartTs: number;
  stage3StartTs: number;
  stage1Title: string;
  stage1Sub: string;
  stage1Hint: string;
  stage2Title: string;
  stage2Sub: string;
  stage2Hint: string;
  stage3Title: string;
  stage3Sub: string;
  stage3Hint: string;
  stage3Color: string;
  zones: Array<{ startTs: number; endTs: number; fill: string; border?: string; label?: string; textColor?: string; isCurrent?: boolean }>;
}

function buildZonesWithCurrent(
  evs: DeliveryEvent[],
  ev: DeliveryEvent,
  winStartTs: number,
  winEndTs: number,
): TriStageContext["zones"] {
  const rawZones: TriStageContext["zones"] = [];
  for (const item of evs) {
    const iEnd = item.start_ts + item.duration_s;
    if (iEnd <= winStartTs) continue;
    if (item.start_ts >= winEndTs) break;
    const zs = Math.max(winStartTs, item.start_ts);
    const ze = Math.min(winEndTs, iEnd);
    if (ze <= zs) continue;
    if (item.seq === ev.seq) {
      rawZones.push({
        startTs: zs,
        endTs: ze,
        fill: item.class_id === 3
          ? "rgba(255,77,79,0.30)"
          : item.sleep
            ? "rgba(146,84,222,0.30)"
            : item.class_id === 2
              ? "rgba(82,196,26,0.24)"
              : "rgba(54,207,201,0.24)",
        border: "#fadb14",
        label: `★ 当前段 #${ev.seq}`,
        textColor: "#fff1b8",
        isCurrent: true,
      });
    } else if (item.class_id === 3) {
      rawZones.push({
        startTs: zs,
        endTs: ze,
        fill: "rgba(250,140,22,0.24)",
        border: "rgba(255,187,102,0.85)",
        label: `🐾 邻近抓挠 #${item.seq}`,
        textColor: "#ffd591",
      });
    } else if (item.sleep) {
      rawZones.push({
        startTs: zs,
        endTs: ze,
        fill: "rgba(146,84,222,0.20)",
        label: "🛌 睡眠",
        textColor: "#efdbff",
      });
    } else if (item.class_id === 2) {
      rawZones.push({
        startTs: zs,
        endTs: ze,
        fill: "rgba(250,173,20,0.12)",
        label: "🏃 活动",
        textColor: "#ffe58f",
      });
    } else if (item.class_id === 1) {
      rawZones.push({
        startTs: zs,
        endTs: ze,
        fill: "rgba(54,207,201,0.12)",
        label: "😌 静息",
        textColor: "#b5f5ec",
      });
    }
  }
  const zones: TriStageContext["zones"] = [];
  for (const z of rawZones) {
    const prev = zones[zones.length - 1];
    if (prev && !z.isCurrent && !prev.isCurrent && !z.border && !prev.border && prev.label === z.label && z.startTs - prev.endTs <= 1.5) {
      prev.endTs = z.endTs;
    } else {
      zones.push({ ...z });
    }
  }
  return zones;
}

function summarizeSpanMix(evs: DeliveryEvent[], s0: number, s1: number): string {
  let slp = 0, rst = 0, act = 0, scr = 0;
  for (const item of evs) {
    const ie = item.start_ts + item.duration_s;
    if (ie <= s0) continue;
    if (item.start_ts >= s1) break;
    const ov = Math.max(0, Math.min(ie, s1) - Math.max(item.start_ts, s0));
    if (item.class_id === 3) scr += ov;
    else if (item.sleep) slp += ov;
    else if (item.class_id === 2) act += ov;
    else if (item.class_id === 1) rst += ov;
  }
  const parts: string[] = [];
  if (slp >= 1) parts.push(`睡眠 ${Math.round(slp)}s`);
  if (rst >= 1) parts.push(`静止 ${Math.round(rst)}s`);
  if (act >= 1) parts.push(`活动 ${Math.round(act)}s`);
  if (scr >= 1) parts.push(`抓挠 ${Math.round(scr)}s`);
  return parts.length > 0 ? parts.join(" + ") : "无相邻事件";
}

function buildTriStageContext(
  allEvents: DeliveryEvent[],
  ev: DeliveryEvent,
  mode: "pad" | "std" | "wide",
): TriStageContext {
  const evs = [...allEvents].sort((a, b) => a.start_ts - b.start_ts);
  const evEnd = ev.start_ts + ev.duration_s;
  const curClsShort = ev.sleep ? "睡眠" : ev.class_name;

  if (mode === "pad") {
    const padS = 15;
    const winStartTs = ev.start_ts - padS;
    const winEndTs = evEnd + padS;
    return {
      winStartTs,
      winEndTs,
      prePadS: padS,
      postPadS: padS,
      stage1StartTs: winStartTs,
      stage2StartTs: ev.start_ts,
      stage3StartTs: evEnd,
      stage1Title: `◀ ① 前序参考（前 ${padS}s）`,
      stage1Sub: summarizeSpanMix(evs, winStartTs, ev.start_ts),
      stage1Hint: "点此跳前序",
      stage2Title: `★ ② 当前段 #${ev.seq}（${curClsShort} ${Math.round(ev.duration_s)}s）`,
      stage2Sub: `0s ~ ${Math.round(ev.duration_s)}s · 置信度 ${ev.confidence}%`,
      stage2Hint: "点此跳当前段",
      stage3Title: `③ 后序参考（后 ${padS}s） ▶`,
      stage3Sub: summarizeSpanMix(evs, evEnd, winEndTs),
      stage3Hint: "点此跳后序",
      stage3Color: "#ffc53d",
      zones: buildZonesWithCurrent(evs, ev, winStartTs, winEndTs),
    };
  }

  const preSpan = mode === "wide" ? 60 : 25;
  const postSpan = mode === "wide" ? 60 : 25;

  // 非抓挠事件（如静止/睡眠/活动/未佩戴）使用通用「前序参考 → ★当前段 → 后序参考」说明，绝不误写「抓挠打断」
  if (ev.class_id !== 3) {
    const winStartTs = ev.start_ts - preSpan;
    const winEndTs = evEnd + postSpan;
    return {
      winStartTs,
      winEndTs,
      prePadS: preSpan,
      postPadS: postSpan,
      stage1StartTs: winStartTs,
      stage2StartTs: ev.start_ts,
      stage3StartTs: evEnd,
      stage1Title: `◀ ① 前序参考（前 ${preSpan}s）`,
      stage1Sub: summarizeSpanMix(evs, winStartTs, ev.start_ts),
      stage1Hint: "点此跳前序",
      stage2Title: `★ ② 当前段 #${ev.seq}（${curClsShort} ${Math.round(ev.duration_s)}s）`,
      stage2Sub: `0s ~ ${Math.round(ev.duration_s)}s · 置信度 ${ev.confidence}%`,
      stage2Hint: "点此跳当前段",
      stage3Title: `③ 后序参考（后 ${postSpan}s） ▶`,
      stage3Sub: summarizeSpanMix(evs, evEnd, winEndTs),
      stage3Hint: "点此跳后序",
      stage3Color: "#5cdbd3",
      zones: buildZonesWithCurrent(evs, ev, winStartTs, winEndTs),
    };
  }

  const idx = evs.findIndex((e) => e.seq === ev.seq);

  // 1) 向前合并同一次连挠簇的最早抓挠（间隔 ≤60s、中间无睡眠 ≥20s 且活动 ≤45s）
  let firstScStart = ev.start_ts;
  let firstScIdx = idx;
  if (idx >= 0) {
    let betweenAct = 0;
    for (let j = idx - 1; j >= 0; j--) {
      const pe = evs[j];
      const peEnd = pe.start_ts + pe.duration_s;
      if (firstScStart - peEnd > 60) break;
      if (pe.sleep && pe.duration_s >= 20) break;
      if (pe.class_id === 2) betweenAct += pe.duration_s;
      if (betweenAct > 45) break;
      if (pe.class_id === 3) {
        firstScStart = pe.start_ts;
        firstScIdx = j;
        betweenAct = 0;
      }
    }
  }

  // 检查 firstScStart 前是否为真实「睡眠被痒醒」（唤醒间隔 ≤45s 且唤醒活动 ≤35s，且前序连续睡眠 ≥5min）
  let preSleepEnd: number | null = null;
  let preSleepBlockStart: number | null = null;
  let preSleepTotalS = 0;
  let preActBetweenS = 0;
  let preAwakeActRunS = 0;
  if (firstScIdx >= 0) {
    for (let j = firstScIdx - 1; j >= 0; j--) {
      const pe = evs[j];
      const peEnd = pe.start_ts + pe.duration_s;
      if (pe.sleep) {
        preSleepEnd = peEnd;
        preSleepBlockStart = pe.start_ts;
        preSleepTotalS = pe.duration_s;
        let lastSlStart = pe.start_ts;
        for (let k = j - 1; k >= 0; k--) {
          const ke = evs[k];
          const keEnd = ke.start_ts + ke.duration_s;
          if (ke.class_id === 3) break;
          if (lastSlStart - keEnd > 60) break;
          if (ke.sleep) {
            preSleepTotalS += ke.duration_s;
            preSleepBlockStart = ke.start_ts;
            lastSlStart = ke.start_ts;
          } else if (ke.duration_s > 60) {
            break;
          }
        }
        break;
      }
      const ov = Math.max(0, Math.min(peEnd, firstScStart) - pe.start_ts);
      if (pe.class_id === 2) {
        preActBetweenS += ov;
        preAwakeActRunS += ov;
      }
      if (firstScStart - pe.start_ts > 240) break;
    }
  }

  const wakeGapS = preSleepEnd !== null ? Math.max(0, firstScStart - preSleepEnd) : 9999;
  const isTrueSleepAwakening =
    preSleepEnd !== null &&
    wakeGapS <= 45 &&
    preActBetweenS <= 35 &&
    preSleepTotalS >= 300;

  // 2) 向后合并同一簇 ≤60s 紧邻的连续抓挠
  let lastScEnd = evEnd;
  let clusterScCnt = 1;
  let clusterScDur = ev.duration_s;
  const clusterSeqs: number[] = [ev.seq];
  if (idx >= 0) {
    for (let j = idx - 1; j >= firstScIdx && j >= 0; j--) {
      const pe = evs[j];
      if (pe.class_id === 3 && pe.seq !== ev.seq) {
        clusterScCnt++;
        clusterScDur += pe.duration_s;
        clusterSeqs.unshift(pe.seq);
      }
    }
    let postBetweenAct = 0;
    for (let j = idx + 1; j < evs.length; j++) {
      const ne = evs[j];
      if (ne.start_ts - lastScEnd > 60) break;
      if (ne.sleep && ne.duration_s >= 20) break;
      if (ne.class_id === 2) postBetweenAct += ne.duration_s;
      if (postBetweenAct > 45) break;
      if (ne.class_id === 3) {
        lastScEnd = ne.start_ts + ne.duration_s;
        clusterScCnt++;
        clusterScDur += ne.duration_s;
        clusterSeqs.push(ne.seq);
        postBetweenAct = 0;
      }
    }
  }

  const winStartTs = isTrueSleepAwakening && preSleepEnd !== null
    ? Math.max(preSleepBlockStart ?? (preSleepEnd - preSpan), preSleepEnd - preSpan)
    : Math.min(ev.start_ts - preSpan, firstScStart - preSpan);
  const winEndTs = Math.min(evEnd + 260, lastScEnd + postSpan);
  const prePadS = Math.max(0, Math.ceil(ev.start_ts - winStartTs));
  const postPadS = Math.max(0, Math.ceil(winEndTs - evEnd));

  // 3) 统计挠后 60s 内的真实去向
  let postRestS = 0;
  let postActS = 0;
  let postActBeforeSleep = 0;
  let firstResumeSleepGap: number | null = null;
  const postCheckWin = Math.max(postSpan, 60);
  for (const ne of evs) {
    const neEnd = ne.start_ts + ne.duration_s;
    if (neEnd <= lastScEnd) continue;
    if (ne.start_ts >= lastScEnd + postCheckWin) break;
    const ov = Math.max(0, Math.min(neEnd, lastScEnd + postCheckWin) - Math.max(ne.start_ts, lastScEnd));
    if (ne.sleep) {
      if (firstResumeSleepGap === null && ne.duration_s >= 30 && (ne.start_ts - lastScEnd) <= 60 && postActBeforeSleep <= 30) {
        firstResumeSleepGap = Math.max(0, Math.round(ne.start_ts - lastScEnd));
      } else {
        postRestS += ov;
      }
    } else if (ne.class_id === 1) {
      postRestS += ov;
    } else if (ne.class_id === 2) {
      postActS += ov;
      if (firstResumeSleepGap === null) postActBeforeSleep += ov;
    }
  }

  const shownPreS = Math.max(1, Math.round(firstScStart - winStartTs));
  let stage1Title: string;
  let stage1Sub: string;
  if (isTrueSleepAwakening && preSleepEnd !== null) {
    const shownSleepS = Math.max(1, Math.round(preSleepEnd - winStartTs));
    stage1Title = `🛌 ① 睡前状态：连续熟睡 ${(preSleepTotalS / 60).toFixed(1)}min`;
    stage1Sub = wakeGapS > 1
      ? `含睡末 ${shownSleepS}s + 唤醒过渡 ${Math.round(wakeGapS)}s`
      : `含睡末 ${shownSleepS}s（睡中直接抓挠）`;
  } else if (preAwakeActRunS >= 20) {
    stage1Title = `🏃 ① 挠前状态：已清醒活动（非睡中痒醒）`;
    stage1Sub = `挠前已连续活动 ${Math.round(preAwakeActRunS)}s，非睡眠痒醒`;
  } else {
    stage1Title = `😌 ① 挠前状态：清醒静息（前 ${shownPreS}s）`;
    stage1Sub = `挠前未处于连续熟睡（展示前 ${shownPreS}s）`;
  }

  const stage2Title = clusterScCnt > 1
    ? `★ ② 当前段 #${ev.seq}（抓挠 ${Math.round(ev.duration_s)}s · 同簇${clusterScCnt}段共${Math.round(clusterScDur)}s）`
    : `★ ② 当前段 #${ev.seq}（${isTrueSleepAwakening ? "抓挠打断" : "抓挠"} ${Math.round(ev.duration_s)}s）`;
  const stage2Sub = clusterScCnt > 1
    ? `0s ~ ${Math.round(ev.duration_s)}s 为当前段（同簇 ${clusterSeqs.map((s) => `#${s}`).join("+")}）`
    : `0s ~ ${Math.round(ev.duration_s)}s · 置信度 ${ev.confidence}%`;

  let stage3Title = "🏃 ③ 挠后去向：清醒活动";
  let stage3Sub = `挠后活动 ${Math.round(postActS)}s，未立即入睡`;
  let stage3Color = "#faad14";
  if (firstResumeSleepGap !== null) {
    stage3Title = "🛌 ③ 挠后去向：重新入睡";
    stage3Sub = firstResumeSleepGap > 3
      ? `过渡 ${firstResumeSleepGap}s 后趴回继续睡觉`
      : "挠完直接趴回继续睡觉";
    stage3Color = "#95de64";
  } else if (postRestS > postActS && postRestS >= 12) {
    stage3Title = "😌 ③ 挠后去向：清醒趴卧休息";
    stage3Sub = `安静休息 ${Math.round(postRestS)}s（未进入熟睡）`;
    stage3Color = "#5cdbd3";
  }

  return {
    winStartTs,
    winEndTs,
    prePadS,
    postPadS,
    stage1StartTs: winStartTs,
    stage2StartTs: ev.start_ts,
    stage3StartTs: evEnd,
    stage1Title,
    stage1Sub,
    stage1Hint: isTrueSleepAwakening ? "点此跳睡前" : "点此跳前序",
    stage2Title,
    stage2Sub,
    stage2Hint: "点此跳当前段",
    stage3Title,
    stage3Sub,
    stage3Hint: "点此跳后序",
    stage3Color,
    zones: buildZonesWithCurrent(evs, ev, winStartTs, winEndTs),
  };
}

export default function AppDelivery() {
  const { token } = theme.useToken();
  const [searchParams, setSearchParams] = useSearchParams();
  const [days, setDays] = useState<DayOption[]>([]);
  const [loadingDays, setLoadingDays] = useState(false);
  const [siteFilter, setSiteFilter] = useState<string>(() => searchParams.get("site") || "__all");
  const [selectedDate, setSelectedDate] = useState<string>(() => searchParams.get("date") || "");
  const [selectedDogs, setSelectedDogs] = useState<string[]>([]); // `${site}::${dog_name}`
  const [gapMode, setGapMode] = useState<"strict" | "bridge_short" | "smooth_demo">(() => {
    const g = searchParams.get("gap");
    return g === "strict" || g === "smooth_demo" ? g : "bridge_short";
  });
  const DEFAULT_MODEL = "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict";
  const [edgeModel, setEdgeModel] = useState<string>(() => searchParams.get("model") || DEFAULT_MODEL);
  const PROD_MODEL = "v11_micro_kd61_b045";
  const isTestModel = edgeModel !== PROD_MODEL;
  const [cmpOpen, setCmpOpen] = useState<Record<string, boolean>>({});
  const [cmpLoading, setCmpLoading] = useState<Record<string, boolean>>({});
  const [cmpProdDog, setCmpProdDog] = useState<Record<string, DogDelivery | null>>({});
  const [cmpTab, setCmpTab] = useState<Record<string, "dropped" | "added" | "matched">>({});

  const loadProdForCompare = async (dKey: string, dog: DogDelivery) => {
    if (!data?.date) return;
    if (cmpOpen[dKey] && cmpProdDog[dKey]) {
      setCmpOpen((o) => ({ ...o, [dKey]: false }));
      return;
    }
    setCmpOpen((o) => ({ ...o, [dKey]: true }));
    if (cmpProdDog[dKey]) return;
    setCmpLoading((o) => ({ ...o, [dKey]: true }));
    try {
      const resp = (await request.post("/app-delivery/generate", {
        date: data.date,
        site: dog.site || data.site,
        dog_names: [dog.dog_name],
        model: PROD_MODEL,
        gap_mode: gapMode,
        slice_checkpoints: sliceCkpt,
        force: false,
      })) as unknown as DeliveryPayload;
      const found = (resp.dogs || []).find((x: DogDelivery) => x.dog_name === dog.dog_name) || null;
      setCmpProdDog((o) => ({ ...o, [dKey]: found }));
    } catch (e: unknown) {
      message.error(`拉取正式版对照失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCmpLoading((o) => ({ ...o, [dKey]: false }));
    }
  };
  const [sliceCkpt, setSliceCkpt] = useState(true);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<DeliveryPayload | null>(null);
  const [clsFilter, setClsFilter] = useState<number>(() => {
    const urlCls = searchParams.get("cls");
    if (urlCls !== null && urlCls !== "" && Number.isFinite(Number(urlCls))) {
      return Number(urlCls);
    }
    try {
      const saved = localStorage.getItem("ad_cls_filter");
      return saved !== null ? Number(saved) : -1;
    } catch { return -1; }
  });
  const updateClsFilter = (v: number) => {
    setClsFilter(v);
    try { localStorage.setItem("ad_cls_filter", String(v)); } catch {}
  };
  const [activeDog, setActiveDog] = useState<string>(() => searchParams.get("dog") || ""); // `${site}::${dog_name}`
  const pendingSeqRef = useRef<number | null>(
    searchParams.get("seq") ? Number(searchParams.get("seq")) : null
  );
  const copyClipUrl = (seq: number) => {
    const u = new URL(window.location.href);
    if (selectedDate) u.searchParams.set("date", selectedDate);
    if (activeDog) u.searchParams.set("dog", activeDog);
    if (edgeModel) u.searchParams.set("model", edgeModel);
    if (gapMode !== "bridge_short") u.searchParams.set("gap", gapMode);
    else u.searchParams.delete("gap");
    u.searchParams.set("seq", String(seq));
    if (triCtxMode !== "off") u.searchParams.set("ctx", triCtxMode);
    else u.searchParams.delete("ctx");
    if (vidModal.activeCam) u.searchParams.set("cam", vidModal.activeCam);
    const urlStr = u.toString();
    if (navigator.clipboard && window.isSecureContext) {
      void navigator.clipboard.writeText(urlStr).then(
        () => message.success(`已复制片段链接 (#${seq})`),
        () => message.info(urlStr)
      );
    } else {
      const ta = document.createElement("textarea");
      ta.value = urlStr;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        message.success(`已复制片段链接 (#${seq})`);
      } catch {
        message.info(urlStr);
      }
      document.body.removeChild(ta);
    }
  };
  const [minDurFilter, setMinDurFilter] = useState<Record<string, number>>({});
  // 按时段筛选（小时，[起, 止)），默认整天；跟片段有重叠就显示
  const [hourRange, setHourRange] = useState<Record<string, [number, number]>>({});
  // 每只狗看融合还是只看某个项圈（"" = 融合）
  const [imuViewMap, setImuViewMap] = useState<Record<string, string>>(() => {
    const d = searchParams.get("dog");
    const im = searchParams.get("imu");
    return d && im ? { [d]: im } : {};
  });
  // 表格分页受控 & 时间轴点击定位高亮（不直接弹播放）
  const [tablePageMap, setTablePageMap] = useState<Record<string, number>>({});
  const [tablePageSize, setTablePageSize] = useState<number>(50);
  const [calExpanded, setCalExpanded] = useState<boolean>(() => searchParams.get("cal") !== "0");
  const [highlightKeyMap, setHighlightKeyMap] = useState<Record<string, string>>({});
  const tableWrapRef = useRef<HTMLDivElement | null>(null);

  // 热力日历视图模式：按月 | 全部 | 准确率 | 瘙痒分析 | 日常护理
  const [calMode, setCalMode] = useState<"month" | "all" | "accuracy" | "itch" | "care">(() => {
    const v = searchParams.get("view");
    return v === "all" || v === "accuracy" || v === "itch" || v === "care" ? v : "month";
  });
  const [careCategory, setCareCategory] = useState<string>(() => searchParams.get("care_cat") || "all");
  const [careEngine, setCareEngine] = useState<CareEngineView>(() => {
    const eg = searchParams.get("care_eng");
    return eg === "rule" || eg === "context" ? eg : "fused";
  });
  const calModeRef = useRef(calMode);
  calModeRef.current = calMode;
  const [activeMonth, setActiveMonth] = useState<string>(() => searchParams.get("month") || (searchParams.get("date")?.slice(0, 7) ?? ""));
  const [itchMetric, setItchMetric] = useState<ItchMetricKey>(() => {
    const m = searchParams.get("metric");
    return m === "scratch_count" || m === "scratch_duration_s" || m === "max_scratch_duration_s" || m === "sleep_interrupt_count"
      ? m
      : "rate_per_hour";
  });
  const [itchBarScope, setItchBarScope] = useState<"day" | "all">(() =>
    searchParams.get("scope") === "all" ? "all" : "day",
  );
  const [itchLines, setItchLines] = useState<{ self: boolean; pop: boolean; ema3: boolean }>(() => {
    const raw = searchParams.get("lines");
    if (!raw) return { self: true, pop: true, ema3: true };
    if (raw === "none") return { self: false, pop: false, ema3: false };
    const set = new Set(raw.split(","));
    return { self: set.has("self"), pop: set.has("pop"), ema3: set.has("ema3") };
  });

  // 批量推理 & 批量导出状态
  const [batchStart, setBatchStart] = useState<string>("");
  const [batchEnd, setBatchEnd] = useState<string>("");
  const [batchStatus, setBatchStatus] = useState<BatchStatus | null>(null);
  const [batchExporting, setBatchExporting] = useState<boolean>(false);
  const prevBatchRunningRef = useRef<boolean>(false);
  interface AutoDailyStatus {
    enabled: boolean;
    run_hour: number;
    run_minute: number;
    running: boolean;
    trigger?: string;
    target_date?: string;
    default_target_date?: string;
    total_models: number;
    done_models: number;
    current_model?: string;
    current_detail?: string;
    last_run_date?: string;
    last_target_date?: string;
    last_run_at?: string;
    last_status?: string;
    last_summary?: string;
    last_errors?: string[];
  }
  const [autoDaily, setAutoDaily] = useState<AutoDailyStatus | null>(null);
  const [autoDailySaving, setAutoDailySaving] = useState<boolean>(false);
  const prevAutoDailyRunningRef = useRef<boolean>(false);
  const loadDaysReqRef = useRef<number>(0);
  const [revFilter, setRevFilter] = useState<ReviewFilterKey>(() => {
    const r = searchParams.get("rev") as ReviewFilterKey | null;
    const allowed: ReviewFilterKey[] = ["all", "pending", "reviewed", "scratch", "not_scratch", "rest", "sleep", "active", "not_active", "unworn", "worn", "unsure"];
    return r && allowed.includes(r) ? r : "all";
  });
  const [toolsDrawerOpen, setToolsDrawerOpen] = useState<boolean>(() => searchParams.get("drawer") === "tools");
  const [pendingByModel, setPendingByModel] = useState<Record<string, { model: string; label: string; pending: number; total: number }[]>>({});

  const userRole = useAuthStore((s) => s.userInfo?.role);
  const isSuper = userRole === "super_admin";
  const canCalibrateCam = userRole === "admin" || userRole === "super_admin";
  const [analyticsRefreshSeq, setAnalyticsRefreshSeq] = useState<number>(0);
  const [imuBindMap, setImuBindMap] = useState<Record<string, DayImuBindingsResp>>({});
  const [imuBindLoadingKey, setImuBindLoadingKey] = useState<string>("");
  const [imuBindSavingKey, setImuBindSavingKey] = useState<string>("");

  const fetchDayImuBindings = async (dt: string, st: string) => {
    if (!dt || !st || st === "__all") return;
    const ck = `${dt}|${st}`;
    setImuBindLoadingKey(ck);
    try {
      const res = await request.get<never, DayImuBindingsResp>("/app-delivery/imu-bindings", {
        params: { date: dt, site: st },
        silent: true,
      } as never);
      if (res?.items) {
        setImuBindMap((prev) => ({ ...prev, [ck]: res }));
      }
    } catch (e) {
      message.error(`读取当日项圈关联失败：${errMsg(e)}`);
    } finally {
      setImuBindLoadingKey((cur) => (cur === ck ? "" : cur));
    }
  };

  const applyImuBinding = async (
    dt: string,
    st: string,
    imu: string,
    dogId: number | null,
    resetDefault = false,
  ) => {
    if (!dt || !st || !imu) return;
    const saveKey = `${dt}|${st}|${imu.toUpperCase()}`;
    setImuBindSavingKey(saveKey);
    const hide = message.loading(`正在同步 ${dt} ${imu} 关联并重算当日数据...`, 0);
    try {
      const res = await request.post<never, ImuBindingUpdateResp>(
        "/app-delivery/imu-bindings",
        {
          date: dt,
          site: st,
          imu,
          dog_id: dogId,
          reset_default: resetDefault,
          regenerate: true,
          model: edgeModel,
          gap_mode: gapMode,
          slice_checkpoints: sliceCkpt,
        },
        { timeout: 180_000 },
      );
      if (res?.bindings) {
        setImuBindMap((prev) => ({ ...prev, [`${dt}|${st}`]: res.bindings }));
      }
      locCacheRef.current.clear();
      setCmpProdDog({});

      if (res?.delivery) {
        const newSiteDogs = (res.delivery.dogs || []).map((d) => ({ ...d, site: st }));
        setData((prev) => {
          if (!prev || prev.date !== dt) {
            return { ...res.delivery!, site: st, dogs: newSiteDogs };
          }
          const otherSiteDogs = prev.dogs.filter((d) => (d.site || prev.site) !== st);
          const mergedDogs = [...otherSiteDogs, ...newSiteDogs].sort((a, b) =>
            compareBySiteAndImu(a.site, a.source_imus, a.dog_name, b.site, b.source_imus, b.dog_name),
          );
          return { ...prev, dogs: mergedDogs };
        });

        // 若视频复核弹窗正打开在同一天同一场地，无缝更新当前弹窗归属狗名与事件列表，不打断视频观看
        const imuU = imu.toUpperCase();
        setVidModal((old) => {
          if (!old.open || !old.dog || !old.ev) return old;
          const oldDt = old.ev.start_time?.slice(0, 10) || data?.date || "";
          const oldSt = old.dog.site || data?.site || "";
          if (oldDt !== dt || oldSt !== st) return old;
          const curEvImu = (old.ev.source_imu || old.info?.imu || "").toUpperCase();
          const nextDog =
            curEvImu === imuU
              ? newSiteDogs.find((d) => d.dog_name === res.resolved_dog_name) ??
                newSiteDogs.find((d) => d.source_imus.some((x) => x.toUpperCase() === imuU))
              : newSiteDogs.find((d) => d.dog_name === old.dog?.dog_name) ??
                newSiteDogs.find((d) => d.source_imus.some((x) => x.toUpperCase() === curEvImu));
          if (!nextDog) return old;
          const oldEv = old.ev;
          const nextEv =
            nextDog.events.find((e) => e.class_id === oldEv.class_id && Math.abs(e.start_ts - oldEv.start_ts) <= 2) ??
            nextDog.events.find((e) => Math.abs(e.start_ts - oldEv.start_ts) <= 5) ??
            oldEv;
          const wasSingleCls = old.list.length > 0 && old.list.every((e) => e.class_id === oldEv.class_id);
          const nextList = wasSingleCls
            ? nextDog.events.filter((e) => e.class_id === nextEv.class_id)
            : nextDog.events;
          const effList = nextList.length > 0 ? nextList : [nextEv];
          const nextIdx = effList.findIndex((e) => e.seq === nextEv.seq && e.start_ts === nextEv.start_ts);
          return {
            ...old,
            dog: nextDog,
            ev: nextEv,
            list: effList,
            idx: nextIdx >= 0 ? nextIdx : 0,
          };
        });

        const targetDogKey = `${st}::${res.resolved_dog_name}`;
        if (newSiteDogs.some((d) => `${st}::${d.dog_name}` === targetDogKey)) {
          setActiveDog(targetDogKey);
        }
      }

      const smpTip = res.updated_samples > 0 ? `，同步更新样本列表 ${res.updated_samples} 个样本` : "";
      if (resetDefault) {
        message.success(`已恢复 ${dt} ${imu.toUpperCase()} 默认关联 → ${res.resolved_dog_name}${smpTip}`);
      } else if (dogId == null) {
        message.success(`已解除 ${dt} ${imu.toUpperCase()} 的狗狗关联（设为 ${res.resolved_dog_name}${smpTip}）`);
      } else {
        message.success(`已将 ${dt} ${imu.toUpperCase()} 关联到 ${res.resolved_dog_name}${smpTip}`);
      }
      void loadDays(false);
      void loadDateReviews(dt);
      void loadReviewsSummary(edgeModel, gapMode, sliceCkpt);
      setAnalyticsRefreshSeq((s) => s + 1);
    } catch (e) {
      message.error(`调整项圈关联失败：${errMsg(e)}`);
    } finally {
      hide();
      setImuBindSavingKey("");
    }
  };

  const renderImuBindingPopover = (
    dt: string,
    st: string,
    highlightImu: string | undefined,
    triggerNode: ReactNode,
  ) => {
    if (!dt || !st || st === "__all") return <>{triggerNode}</>;
    const ck = `${dt}|${st}`;
    const info = imuBindMap[ck];
    const isLoading = imuBindLoadingKey === ck && !info;
    const hlUpper = (highlightImu || "").trim().toUpperCase();
    const dogOpts = (info?.dogs ?? []).map((dg) => {
      const sameSite = dg.site_key === st;
      const siteTag = SITE_SHORT[dg.site_key] || dg.site_name || "";
      return {
        value: dg.id,
        label: `${dg.dog_code || dg.id} (${dg.name})${siteTag ? ` · ${siteTag}${sameSite ? "" : " [跨场]"}` : ""}`,
      };
    });
    const srcLabelMap: Record<ImuBindingRow["source"], { text: string; color: string }> = {
      override: { text: "手动关联", color: "blue" },
      samples: { text: "样本已关联", color: "blue" },
      legacy_default: { text: "早期4圈默认", color: "cyan" },
      profile_default: { text: "档案默认", color: "default" },
      unbound: { text: "未关联", color: "warning" },
    };

    return (
      <Popover
        trigger="click"
        placement="bottomLeft"
        onOpenChange={(vis) => {
          if (vis) void fetchDayImuBindings(dt, st);
        }}
        content={
          <div style={{ width: 510, maxWidth: "90vw" }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <Space size={6}>
                <SitePill site={st} />
                <Text strong style={{ fontSize: 13 }}>
                  {dt} · {SITE_LABEL[st] || st} 项圈↔狗狗关联
                </Text>
              </Space>
              <Button
                size="small"
                type="text"
                icon={<ReloadOutlined />}
                loading={imuBindLoadingKey === ck}
                onClick={() => void fetchDayImuBindings(dt, st)}
              />
            </div>
            <div style={{ fontSize: 11.5, color: token.colorTextSecondary, marginBottom: 8 }}>
              修改或解除后自动同步至「样本」列表，并立即重算当日交付、瘙痒分析与日常护理数据。
            </div>
            {isLoading ? (
              <div style={{ padding: "18px 0", textAlign: "center" }}>
                <Spin size="small" tip="读取当日项圈关联..." />
              </div>
            ) : !info || info.items.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未扫描到当日项圈数据" />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 340, overflowY: "auto" }}>
                {info.items.map((it) => {
                  const isHl = hlUpper && it.imu.toUpperCase() === hlUpper;
                  const rowSaving = imuBindSavingKey === `${dt}|${st}|${it.imu.toUpperCase()}`;
                  const anySaving = Boolean(imuBindSavingKey);
                  const sm = srcLabelMap[it.source] || srcLabelMap.profile_default;
                  return (
                    <div
                      key={it.imu}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        padding: "5px 8px",
                        borderRadius: 6,
                        background: isHl ? "rgba(250, 173, 20, 0.14)" : token.colorFillQuaternary,
                        border: isHl ? "1.5px solid #faad14" : `1px solid ${token.colorBorderSecondary}`,
                      }}
                    >
                      <Space size={6} wrap style={{ minWidth: 0 }}>
                        <ImuTag imu={it.imu} />
                        <Text type="secondary" style={{ fontSize: 11.5 }}>
                          {it.sample_count > 0 ? `${it.sample_count}样本` : `${it.csv_count}文件`}
                        </Text>
                        {it.unbound ? (
                          <Tag color="warning" style={{ margin: 0, borderStyle: "dashed" }}>
                            未关联
                          </Tag>
                        ) : (
                          <Tag color={sm.color} style={{ margin: 0 }}>
                            {it.dog_id ? `${it.dog_id} (${it.dog_name})` : it.dog_name}
                            {it.source === "profile_default" || it.source === "legacy_default" ? ` · ${sm.text}` : ""}
                          </Tag>
                        )}
                        {isHl && (
                          <Tag color="gold" style={{ margin: 0, fontSize: 10.5, lineHeight: "16px", padding: "0 4px" }}>
                            当前
                          </Tag>
                        )}
                      </Space>
                      {canCalibrateCam ? (
                        <Space size={4} style={{ flex: "none" }}>
                          {!it.unbound && (
                            <Button
                              size="small"
                              type="link"
                              danger
                              loading={rowSaving}
                              disabled={anySaving && !rowSaving}
                              style={{ padding: "0 4px", fontSize: 12 }}
                              onClick={() => void applyImuBinding(dt, st, it.imu, null, false)}
                            >
                              解除
                            </Button>
                          )}
                          <Select
                            size="small"
                            style={{ width: 168 }}
                            placeholder={`整组关联到...`}
                            value={null}
                            options={dogOpts}
                            showSearch
                            optionFilterProp="label"
                            disabled={anySaving}
                            getPopupContainer={(n) => n.parentElement || document.body}
                            onChange={(val) => {
                              if (val != null) void applyImuBinding(dt, st, it.imu, Number(val), false);
                            }}
                          />
                          {(it.source === "override" || it.source === "unbound") && it.default_dog_name && (
                            <Tooltip title={`恢复默认归属：${it.default_dog_name}`}>
                              <Button
                                size="small"
                                type="link"
                                disabled={anySaving}
                                style={{ padding: "0 2px", fontSize: 11 }}
                                onClick={() => void applyImuBinding(dt, st, it.imu, null, true)}
                              >
                                默认
                              </Button>
                            </Tooltip>
                          )}
                        </Space>
                      ) : (
                        <Text type="secondary" style={{ fontSize: 11 }}>仅管理员可改</Text>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        }
      >
        <span style={{ display: "inline-flex", alignItems: "center", cursor: "pointer" }} onClick={(e) => e.stopPropagation()}>
          {triggerNode}
        </span>
      </Popover>
    );
  };
  type CamCalPreview = { raw_cam: string; filename: string; video_url: string; offset_s: number; event_offset_s: number; end_offset_s: number; health?: { verdict: string; dark_frames?: number; sampled?: number } | null };
  const [camCal, setCamCal] = useState<{ open: boolean; saving: boolean; loading: boolean; sessionKey: string; groupCams: number[]; mapping: Record<string, number>; previews: CamCalPreview[] }>({
    open: false, saving: false, loading: false, sessionKey: "", groupCams: [], mapping: {}, previews: [],
  });
  const openCamCalFor = (curCam: { session_key?: string; raw_cam?: string; cam_map?: Record<string, number> }) => {
    const skey = curCam.session_key || "";
    if (!skey) { message.warning("当前视频未解析到场次 session_key"); return; }
    const rawNum = Number((curCam.raw_cam || "").replace("cam", ""));
    const grp = rawNum >= 4 && rawNum <= 6 ? [4, 5, 6] : rawNum >= 1 && rawNum <= 3 ? [1, 2, 3] : [rawNum || 1];
    const base: Record<string, number> = {};
    for (const c of grp) {
      base[String(c)] = curCam.cam_map?.[String(c)] ?? c;
    }
    if (videoRef.current) videoRef.current.pause();
    camCalWaveRef.current = null;
    setCamCal({ open: true, saving: false, loading: true, sessionKey: skey, groupCams: grp, mapping: base, previews: [] });
    const dt = curDay?.date || data?.date || "";
    const st = vidModal.dog?.site || data?.site || "";
    const ts = vidModal.ev?.start_ts ?? 0;
    const dur = vidModal.ev?.duration_s ?? 5;
    if (dt && st && ts) {
      request.get<never, { cameras: CamCalPreview[] }>("/app-delivery/session-cam-previews", {
        params: { date: dt, site: st, session_key: skey, start_ts: ts, duration_s: dur, group_cams: grp.join(",") },
      }).then((r) => {
        setCamCal((o) => (o.open && o.sessionKey === skey ? { ...o, loading: false, previews: r.cameras || [] } : o));
      }).catch(() => {
        setCamCal((o) => ({ ...o, loading: false }));
      });
    } else {
      setCamCal((o) => ({ ...o, loading: false }));
    }
  };
  const camCalRefs = useRef<Record<number, HTMLVideoElement | null>>({});
  const camCalWaveRef = useRef<HTMLVideoElement | null>(null);
  const [camCalSpeed, setCamCalSpeed] = useState<number>(1);
  const applyCamCalSpeed = (spd: number) => {
    setCamCalSpeed(spd);
    for (const c of camCal.groupCams) {
      const el = camCalRefs.current[c];
      if (el) el.playbackRate = spd;
    }
  };
  const CAGE_LABEL: Record<number, string> = {
    1: "1号笼（奥迪）", 2: "2号笼（大黑/小黄）", 3: "3号笼（平安）",
    4: "4号笼（富贵）", 5: "5号笼（旺财1）", 6: "6号笼（小白1）",
  };
  const currentRoomOfDog = (imuStr?: string) => {
    const n = Number((imuStr || "").replace(/\D+/g, ""));
    if (n === 9 || n === 10) return 1;
    if (n === 11 || n === 12) return 2;
    if (n === 13 || n === 14) return 3;
    if (n === 15 || n === 16) return 4;
    if (n === 17 || n === 18) return 5;
    if (n === 19 || n === 20) return 6;
    return null;
  };
  const pickCamForCurrentDog = (rawCamNum: number, targetRoom: number) => {
    setCamCal((o) => {
      const next = { ...o.mapping };
      const oldRoom = next[String(rawCamNum)] ?? rawCamNum;
      const otherKey = Object.keys(next).find((k) => Number(k) !== rawCamNum && next[k] === targetRoom);
      next[String(rawCamNum)] = targetRoom;
      if (otherKey) next[otherKey] = oldRoom;
      if (camCalRefs.current[rawCamNum]) camCalWaveRef.current = camCalRefs.current[rawCamNum];
      return { ...o, mapping: next };
    });
  };
  const playAllCamCal = () => {
    for (const c of camCal.groupCams) {
      const el = camCalRefs.current[c];
      const pv = camCal.previews.find((x) => x.raw_cam === `cam${c}`);
      if (el) {
        el.playbackRate = camCalSpeed;
        const _s0 = pv ? pv.event_offset_s : 0;
        const _s1 = pv ? pv.event_offset_s + (vidModal.ev?.duration_s || 0) : 0;
        if (pv && Number.isFinite(el.duration) && (el.currentTime < _s0 || (_s1 > _s0 && el.currentTime >= _s1))) {
          el.currentTime = _s0;
        }
        void el.play().catch(() => {});
      }
    }
  };
  const pauseAllCamCal = () => {
    for (const c of camCal.groupCams) {
      const el = camCalRefs.current[c];
      if (el) el.pause();
    }
  };
  const saveCamCal = async () => {
    const vals = Object.values(camCal.mapping);
    if (new Set(vals).size !== vals.length) {
      message.warning("不同文件名机位不能指向同一个房间，请调整后保存");
      return;
    }
    setCamCal((o) => ({ ...o, saving: true }));
    try {
      const payload: Record<number, number> = {};
      for (const [k, v] of Object.entries(camCal.mapping)) payload[Number(k)] = Number(v);
      await request.put(`/cam-map/sessions/${encodeURIComponent(camCal.sessionKey)}`, { mapping: payload });
      message.success(`已全局保存机位校准（${camCal.sessionKey}），正在刷新画面...`);
      locCacheRef.current.clear();
      blobUrlRef.current.clear();
      setHealthReloadTick((n) => n + 1);
      setCamCal((o) => ({ ...o, open: false, saving: false }));
      if (vidModal.dog && vidModal.ev) {
        void openVideoFor(vidModal.dog, vidModal.ev, vidModal.list);
      }
    } catch (e) {
      message.error(`保存校准失败：${errMsg(e)}`);
      setCamCal((o) => ({ ...o, saving: false }));
    }
  };
  const [hiddenClips, setHiddenClips] = useState<{ key: string; date: string; site: string; dog_name: string; start_ts: number; start_time?: string; duration_s: number; reason?: string; hidden_at?: string; hidden_by?: string }[]>([]);
  const [hiddenModalOpen, setHiddenModalOpen] = useState<boolean>(false);
  type DayHealthIssue = { site: string; filename: string; verdict: string; dark_frames?: number; sampled?: number; start_ts?: number; end_ts?: number; raw_cam?: string; real_cam?: string; imu?: string; error?: string | null };
  type DayHealthCov = { site: string; real_cam: string; imu?: string; start_ts: number; end_ts: number; verdict: string };
  const [healthReloadTick, setHealthReloadTick] = useState<number>(0);
  const [dayHealth, setDayHealth] = useState<{ date?: string; counts: { blank: number; partial: number; broken: number; ok: number }; issues: DayHealthIssue[]; coverage?: DayHealthCov[] } | null>(null);
  const activeHealthDate = data?.date || selectedDate;
  useEffect(() => {
    if (!activeHealthDate) { setDayHealth(null); return; }
    let dead = false;
    request.get<never, { date?: string; counts: { blank: number; partial: number; broken: number; ok: number }; issues: DayHealthIssue[]; coverage?: DayHealthCov[] }>(
      `/app-delivery/day-video-health?date=${encodeURIComponent(activeHealthDate)}&site=${encodeURIComponent(siteFilter || "__all")}`
    ).then((r) => {
      if (!dead) setDayHealth(r ? { ...r, date: r.date || activeHealthDate } : null);
    }).catch(() => {
      if (!dead) setDayHealth(null);
    });
    return () => { dead = true; };
  }, [activeHealthDate, siteFilter, healthReloadTick]);
  const videoIssueOf = (site: string, imuStr: string | undefined, startTs: number, fallbackImus?: string[]): DayHealthIssue | undefined => {
    // 严格校验 dayHealth 与当前展示的 data.date 完全同日，杜绝切日或从瘙痒分析返回时跨日期误标「未录制」
    if (!dayHealth || !data?.date || dayHealth.date !== data.date) return undefined;
    const room = currentRoomOfDog(imuStr) ?? currentRoomOfDog(fallbackImus?.[0]);
    const targetCam = room != null ? `cam${room}` : null;
    const dogImus = new Set<string>();
    if (imuStr) dogImus.add(imuStr.toUpperCase());
    for (const fi of fallbackImus ?? []) {
      if (fi) dogImus.add(fi.toUpperCase());
    }
    if (!targetCam && dogImus.size === 0) return undefined;

    const matchTarget = (realCam?: string, imuTag?: string) => {
      if (targetCam && realCam === targetCam) return true;
      if (!targetCam && imuTag && dogImus.has(imuTag.toUpperCase())) return true;
      return false;
    };

    const siteCov = (dayHealth.coverage ?? []).filter((c) => c.site === site);
    const hasHealthyCover = siteCov.some((c) =>
      matchTarget(c.real_cam, c.imu) &&
      (c.verdict === "ok" || c.verdict === "unscanned") &&
      startTs >= c.start_ts - 5 && startTs <= c.end_ts + 15
    );
    if (hasHealthyCover) return undefined;

    const hit = dayHealth.issues?.find((it) =>
      it.site === site &&
      matchTarget(it.real_cam, it.imu) &&
      it.start_ts != null && it.end_ts != null &&
      startTs >= it.start_ts - 5 && startTs <= it.end_ts + 15
    );
    if (hit) return hit;

    if (siteCov.length > 0) {
      const anyCovered = siteCov.some((c) =>
        matchTarget(c.real_cam, c.imu) &&
        startTs >= c.start_ts - 5 && startTs <= c.end_ts + 15
      );
      if (!anyCovered) {
        return { site, filename: "", verdict: "missing", real_cam: targetCam || Array.from(dogImus)[0] || "", start_ts: startTs, end_ts: startTs };
      }
    }
    return undefined;
  };
  const loadHiddenClips = async () => {
    try {
      const r = await request.get<never, { items: typeof hiddenClips }>("/app-delivery/hidden-clips");
      setHiddenClips(r.items || []);
    } catch { /* ignore */ }
  };
  useEffect(() => { loadHiddenClips(); }, []);
  const findHiddenMatch = (dateStr: string, site: string, startTs: number, durS: number) => {
    const e0 = startTs + Math.max(0, durS);
    return hiddenClips.find((h) => {
      if (h.date !== dateStr || h.site !== site) return false;
      const he = h.start_ts + Math.max(0, h.duration_s || 0);
      return Math.abs(startTs - h.start_ts) <= 3 || (startTs < he && h.start_ts < e0);
    });
  };
  const toggleHideClip = async (ev: { start_ts: number; duration_s: number; seq: number }, dogName: string, site: string, currentlyHidden: boolean) => {
    const dt = curDay?.date || data?.date || "";
    if (!dt) return;
    if (!currentlyHidden && !window.confirm(`确定屏蔽片段 #${ev.seq}？\n屏蔽后所有普通账号（跨所有模型）都将无法播放此画面。`)) return;
    try {
      const r = await request.post<never, { items: typeof hiddenClips }>("/app-delivery/hidden-clips", {
        date: dt,
        site,
        dog_name: dogName,
        start_ts: ev.start_ts,
        duration_s: ev.duration_s,
        reason: "敏感画面（超级管理员屏蔽）",
        action: currentlyHidden ? "unhide" : "hide",
      });
      setHiddenClips(r.items || []);
      message.success(currentlyHidden ? `已取消屏蔽 #${ev.seq}` : `已屏蔽 #${ev.seq}（普通账号不可见/不可播放）`);
    } catch (e) {
      message.error(`操作失败：${errMsg(e)}`);
    }
  };
  const unhideByItem = async (h: { date: string; site: string; dog_name: string; start_ts: number; duration_s: number; reason?: string }) => {
    try {
      const r = await request.post<never, { items: typeof hiddenClips }>("/app-delivery/hidden-clips", {
        date: h.date,
        site: h.site,
        dog_name: h.dog_name,
        start_ts: h.start_ts,
        duration_s: h.duration_s,
        reason: h.reason || "",
        action: "unhide",
      });
      setHiddenClips(r.items || []);
      message.success(`已恢复显示：${h.date} ${h.dog_name}`);
    } catch (e) {
      message.error(`恢复失败：${errMsg(e)}`);
    }
  };
  const [vidModal, setVidModal] = useState<{
    open: boolean;
    loading: boolean;
    dog: DogDelivery | null;
    ev: DeliveryEvent | null;
    list: DeliveryEvent[];
    idx: number;
    activeCam: string;
    info: {
      video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number; clip_base_s?: number; clip_len_s?: number | null; stitched_files?: number;
      cameras?: Array<{ video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number; clip_base_s?: number; clip_len_s?: number | null; stitched_files?: number }>;
    } | null;
    err: string | null;
  }>({ open: false, loading: false, dog: null, ev: null, list: [], idx: -1, activeCam: "", info: null, err: null });
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoWrapRef = useRef<HTMLDivElement | null>(null);
  const initCtxParam = searchParams.get("ctx");
  const savedCtxMode = (() => {
    try {
      const v = localStorage.getItem("ad_tri_ctx_mode");
      return v === "off" || v === "pad" || v === "std" || v === "wide" ? v : "off";
    } catch { return "off"; }
  })();
  const initTriMode: "off" | "pad" | "std" | "wide" =
    initCtxParam === "off" || initCtxParam === "pad" || initCtxParam === "std" || initCtxParam === "wide"
      ? initCtxParam
      : savedCtxMode;
  const [triCtxMode, setTriCtxMode] = useState<"off" | "pad" | "std" | "wide">(initTriMode);
  const segHudRef = useRef<HTMLDivElement | null>(null);
  const stageCard1Ref = useRef<HTMLDivElement | null>(null);
  const stageCard2Ref = useRef<HTMLDivElement | null>(null);
  const stageCard3Ref = useRef<HTMLDivElement | null>(null);
  const curSegMetaRef = useRef<{ videoT0: number; evStartTs: number; evDurS: number; seq: number; label: string } | null>(null);
  const triCtxModeRef = useRef<"off" | "pad" | "std" | "wide">(initTriMode);
  const pendingCamRef = useRef<string>(searchParams.get("cam") || "");
  const updateTriCtxMode = (m: "off" | "pad" | "std" | "wide", persist = true) => {
    triCtxModeRef.current = m;
    setTriCtxMode(m);
    if (persist) {
      try { localStorage.setItem("ad_tri_ctx_mode", m); } catch {}
    }
  };
  const [vidZoom, setVidZoom] = useState<number>(1);
  // 看视频默认循环本段（事件前后各 3s），关掉的话记住
  const [loopSeg, setLoopSeg] = useState(() => localStorage.getItem(LOOP_KEY) !== "0");
  // 倍速：长片段（几分钟的活动 / 半小时的休息）1 倍速看太慢。记住上次选的，切上一条/下一条不用重选
  const [playRate, setPlayRate] = useState<number>(() => {
    const v = Number(localStorage.getItem(RATE_KEY));
    return [0.5, 1, 2, 4, 8, 16].includes(v) ? v : 1;
  });
  // 暗部增强（SVG 伽马曲线实时提亮暗部、不爆亮高光，纯前端 GPU 渲染、零延迟）
  const [darkBoost, setDarkBoost] = useState<"off" | "mid" | "high">("off");
  const [sharpenOn, setSharpenOn] = useState<boolean>(false);
  // 按需后端增强对比：原片 / 物理增强(零脑补) / AI 超分(Real-ESRGAN)，支持只增强当前局部放大视野
  type EnhMode = "orig" | "phys" | "sr";
  type EnhRoi = { x: number; y: number; w: number; h: number };
  type EnhEntry = { video_url: string; mode: "phys" | "sr"; roi?: boolean; cached: boolean; elapsed_s: number; width?: number; height?: number; size_kb?: number };
  const [enhMode, setEnhMode] = useState<EnhMode>("orig");
  const [enhLoading, setEnhLoading] = useState<boolean>(false);
  const [enhInfo, setEnhInfo] = useState<EnhEntry | null>(null);
  const enhCacheRef = useRef<Map<string, EnhEntry>>(new Map());
  const enhRoiRef = useRef<EnhRoi | null>(null);
  const zoomStateRef = useRef<{ scale: number; tx: number; ty: number; w: number; h: number }>({ scale: 1, tx: 0, ty: 0, w: 0, h: 0 });
  const pendingSeekRelRef = useRef<number | null>(null);
  const requestEnhance = async (
    targetMode: EnhMode,
    curCam: { video_url: string; clip_base_s?: number; event_offset_s: number; end_offset_s: number },
    segStart: number,
    segEnd: number,
  ) => {
    // 切换前记住当前事件内相对秒数，切过去保持同一帧对比
    const v = videoRef.current;
    if (v && Number.isFinite(v.currentTime)) {
      const curBase = enhMode !== "orig" && enhInfo ? 0 : segStart;
      pendingSeekRelRef.current = Math.max(0, v.currentTime - curBase);
    } else {
      pendingSeekRelRef.current = null;
    }
    if (targetMode === "orig") {
      setEnhMode("orig");
      setEnhInfo(null);
      enhRoiRef.current = null;
      return;
    }
    // 如果当前在「原片」且已经局部放大，就只裁剪并增强当前放大视野 ROI；
    // 如果已经在看局部增强片段，phys <-> sr 互切时沿用同一块 ROI 方便同框对比！
    let useRoi: EnhRoi | null = enhRoiRef.current;
    if (enhMode === "orig") {
      const zs = zoomStateRef.current;
      if (zs.scale > 1.08 && zs.w > 20 && zs.h > 20) {
        const rw = Math.min(1, Math.max(0.08, 1 / zs.scale));
        const rh = Math.min(1, Math.max(0.08, 1 / zs.scale));
        const rx = Math.max(0, Math.min(1 - rw, 0.5 - zs.tx / (zs.w * zs.scale) - rw / 2));
        const ry = Math.max(0, Math.min(1 - rh, 0.5 - zs.ty / (zs.h * zs.scale) - rh / 2));
        useRoi = {
          x: Math.round(rx * 1000) / 1000,
          y: Math.round(ry * 1000) / 1000,
          w: Math.round(rw * 1000) / 1000,
          h: Math.round(rh * 1000) / 1000,
        };
      } else {
        useRoi = null;
      }
      enhRoiRef.current = useRoi;
    }
    const qsIdx = curCam.video_url.indexOf("?");
    const rel = qsIdx >= 0 ? new URLSearchParams(curCam.video_url.slice(qsIdx + 1)).get("rel") || "" : "";
    if (!rel) {
      message.warning("无法解析视频路径");
      return;
    }
    const winStart = Math.max(0, Number(((curCam.clip_base_s || 0) + segStart).toFixed(2)));
    const winLen = Math.min(40, Math.max(2, Number((segEnd - segStart).toFixed(2))));
    const roiTag = useRoi ? `${useRoi.x},${useRoi.y},${useRoi.w},${useRoi.h}` : "full";
    const ckey = `${targetMode}|${roiTag}|${rel}|${winStart}|${winLen}`;
    const hit = enhCacheRef.current.get(ckey);
    if (hit) {
      setEnhInfo(hit);
      setEnhMode(targetMode);
      return;
    }
    setEnhLoading(true);
    try {
      const res = await request.post<never, EnhEntry>(
        "/app-delivery/video-enhance",
        { rel, ss: winStart, t: winLen, mode: targetMode, roi: useRoi },
        { timeout: 180_000 },
      );
      enhCacheRef.current.set(ckey, res);
      setEnhInfo(res);
      setEnhMode(targetMode);
      const scopeTxt = res.roi ? "局部" : "全画面";
      message.success(
        targetMode === "phys"
          ? `${scopeTxt}物理增强完成（零脑补${res.cached ? " · 命中缓存" : ` · ${res.elapsed_s}s`}）`
          : `${scopeTxt} AI 超分完成（${res.width ?? ""}×${res.height ?? ""}${res.cached ? " · 命中缓存" : ` · ${res.elapsed_s}s`}）`,
      );
    } catch (e) {
      message.error(`视频增强失败：${errMsg(e)}`);
    } finally {
      setEnhLoading(false);
    }
  };
  useEffect(() => {
    setEnhMode("orig");
    setEnhInfo(null);
    enhRoiRef.current = null;
    pendingSeekRelRef.current = null;
  }, [vidModal.ev?.seq, vidModal.activeCam, vidModal.dog?.dog_name, vidModal.open]);
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playRate;
  }, [playRate]);

  // 视频局部点击放大 3× / 拖拽平移 / 滚轮缩放（与标注页 SyncedVideoGroup 保持一致）
  useEffect(() => {
    if (!vidModal.open || vidModal.loading) return;
    const wrapper = videoWrapRef.current;
    const video = videoRef.current;
    if (!wrapper || !video) return;

    const ZOOM_MIN = 1;
    const ZOOM_MAX = 6;
    const state = { scale: 1, tx: 0, ty: 0 };
    const clamp = () => {
      const maxX = ((state.scale - 1) * wrapper.clientWidth) / 2;
      const maxY = ((state.scale - 1) * wrapper.clientHeight) / 2;
      state.tx = Math.max(-maxX, Math.min(maxX, state.tx));
      state.ty = Math.max(-maxY, Math.min(maxY, state.ty));
    };
    const apply = (smooth = false) => {
      clamp();
      const cur = state.scale > ZOOM_MIN + 0.05 ? "zoom-out" : "zoom-in";
      video.style.transition = smooth ? "transform 0.16s ease-out" : "none";
      video.style.transform = `translate(${state.tx}px, ${state.ty}px) scale(${state.scale})`;
      wrapper.style.cursor = cur;
      video.style.cursor = cur;
      zoomStateRef.current = {
        scale: state.scale,
        tx: state.tx,
        ty: state.ty,
        w: wrapper.clientWidth,
        h: wrapper.clientHeight,
      };
      setVidZoom(Math.round(state.scale * 10) / 10);
    };
    apply(false);

    let dragging = false;
    let downX = 0, downY = 0, lastX = 0, lastY = 0;
    let moved = false;

    const isControlZone = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest("button, a, input, .ant-btn")) return true;
      const rect = wrapper.getBoundingClientRect();
      // 避开底部 48px 原生 <video> 播放控制栏
      if (e.clientY > rect.bottom - 48) return true;
      return false;
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.shiftKey && state.scale <= ZOOM_MIN + 0.05) return;
      e.preventDefault();
      const prevScale = state.scale;
      const next = e.deltaY < 0 ? prevScale * 1.18 : prevScale / 1.18;
      state.scale = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
      if (state.scale <= ZOOM_MIN + 0.05) {
        state.scale = 1;
        state.tx = 0;
        state.ty = 0;
      } else {
        const rect = wrapper.getBoundingClientRect();
        const px = e.clientX - rect.left - rect.width / 2;
        const py = e.clientY - rect.top - rect.height / 2;
        const k = state.scale / prevScale;
        state.tx = px - (px - state.tx) * k;
        state.ty = py - (py - state.ty) * k;
      }
      apply(false);
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0 || isControlZone(e)) return;
      downX = lastX = e.clientX;
      downY = lastY = e.clientY;
      moved = false;
      if (state.scale > ZOOM_MIN + 0.05) {
        dragging = true;
        wrapper.style.cursor = "grabbing";
        video.style.cursor = "grabbing";
        e.preventDefault();
      }
    };
    const onMouseMove = (e: MouseEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) moved = true;
      if (!dragging) return;
      state.tx += e.clientX - lastX;
      state.ty += e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      apply(false);
    };
    const onMouseUp = () => {
      if (!dragging) return;
      dragging = false;
      apply(false);
    };
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || moved || isControlZone(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (state.scale <= ZOOM_MIN + 0.05) {
        const rect = wrapper.getBoundingClientRect();
        const px = e.clientX - rect.left - rect.width / 2;
        const py = e.clientY - rect.top - rect.height / 2;
        state.scale = 3;
        state.tx = -px * state.scale;
        state.ty = -py * state.scale;
      } else {
        state.scale = 1;
        state.tx = 0;
        state.ty = 0;
      }
      apply(true);
    };
    const onDblClick = (e: MouseEvent) => {
      if (isControlZone(e)) return;
      state.scale = 1;
      state.tx = 0;
      state.ty = 0;
      apply(true);
    };

    wrapper.addEventListener("wheel", onWheel, { passive: false });
    wrapper.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    wrapper.addEventListener("click", onClick, true);
    wrapper.addEventListener("dblclick", onDblClick, true);
    return () => {
      wrapper.removeEventListener("wheel", onWheel);
      wrapper.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      wrapper.removeEventListener("click", onClick, true);
      wrapper.removeEventListener("dblclick", onDblClick, true);
      video.style.transform = "";
      video.style.transition = "";
      video.style.cursor = "";
    };
  }, [vidModal.open, vidModal.loading, vidModal.activeCam, vidModal.idx, vidModal.ev?.seq, vidModal.info, enhMode, enhInfo?.video_url]);
  // 循环本段：逐帧检查（timeupdate 只有 ~4 次/秒，16× 时会冲出去好几秒），
  // 到事件结束就跳回事件开始；拖到事件外面也拉回来
  const segRef = useRef<{ s: number; e: number } | null>(null);
  useEffect(() => {
    if (!loopSeg || !vidModal.open) return;
    let raf = 0;
    const tick = () => {
      const v = videoRef.current, g = segRef.current;
      if (v && g && g.e > g.s && !v.seeking && v.readyState >= 1) {
        const end = Number.isFinite(v.duration) ? Math.min(g.e, v.duration) : g.e;
        const hitEnd = v.ended || v.currentTime >= end - 0.04;
        if (hitEnd || v.currentTime < g.s - 0.05) {
          v.currentTime = g.s;
          if (hitEnd && v.paused) void v.play().catch(() => {});
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [loopSeg, vidModal.open]);

  const buildMergedDays = (rawDays: DayOption[], sf: string): MergedDayCard[] => {
    if (sf !== "__all") {
      return rawDays
        .filter((d) => d.site === sf)
        .map((d) => ({
          key: `${d.date}::${d.site}`,
          date: d.date,
          site: d.site,
          sites: [d.site],
          csv_count: d.csv_count,
          cached_dogs: d.cached_dogs ?? 0,
          dogs: d.dogs
            .map((dg) => ({ ...dg, site: d.site, key: `${d.site}::${dg.dog_name}` }))
            .sort((a, b) => compareBySiteAndImu(a.site, a.imus, a.dog_name, b.site, b.imus, b.dog_name)),
        }));
    }
    const byDate = new Map<string, DayOption[]>();
    for (const d of rawDays) {
      const arr = byDate.get(d.date) ?? [];
      arr.push(d);
      byDate.set(d.date, arr);
    }
    const out: MergedDayCard[] = [];
    for (const [date, items] of byDate.entries()) {
      items.sort((a, b) => (SITE_ORDER[a.site] ?? 9) - (SITE_ORDER[b.site] ?? 9));
      const mergedDogs: MergedDogInfo[] = [];
      let csvTotal = 0;
      let cachedTotal = 0;
      const sites: string[] = [];
      for (const it of items) {
        sites.push(it.site);
        csvTotal += it.csv_count;
        cachedTotal += it.cached_dogs ?? 0;
        for (const dg of it.dogs) {
          mergedDogs.push({ ...dg, site: it.site, key: `${it.site}::${dg.dog_name}` });
        }
      }
      mergedDogs.sort((a, b) => compareBySiteAndImu(a.site, a.imus, a.dog_name, b.site, b.imus, b.dog_name));
      out.push({
        key: `${date}::__all`,
        date,
        site: "__all",
        sites,
        csv_count: csvTotal,
        cached_dogs: cachedTotal,
        dogs: mergedDogs,
      });
    }
    return out;
  };

  const visibleDays = useMemo(() => buildMergedDays(days, siteFilter), [days, siteFilter]);

  const allUniqueDates = useMemo(
    () => Array.from(new Set(days.map((d) => d.date))).sort(),
    [days],
  );

  const curDay = useMemo(
    () => (selectedDate ? visibleDays.find((d) => d.date === selectedDate) ?? null : null),
    [visibleDays, selectedDate],
  );

  // 统计当前场地与模型下，所有尚未推理完成（含新增日期与部分已推理日期）的待补增数据
  const pendingSummary = useMemo(() => {
    const pending = visibleDays
      .filter((d) => d.dogs.length > 0 && d.cached_dogs < d.dogs.length)
      .sort((a, b) => a.date.localeCompare(b.date));
    const dogDays = pending.reduce((s, d) => s + (d.dogs.length - d.cached_dogs), 0);
    const partialCount = pending.filter((d) => d.cached_dogs > 0).length;
    const freshCount = pending.length - partialCount;
    const minDate = pending[0]?.date ?? "";
    const maxDate = pending[pending.length - 1]?.date ?? "";
    const label =
      pending.length === 0
        ? ""
        : pending.length <= 5
          ? pending.map((d) => d.date).join("、")
          : `${minDate} ～ ${maxDate}`;
    return { days: pending, dogDays, partialCount, freshCount, minDate, maxDate, label };
  }, [visibleDays]);

  const [backfillModalOpen, setBackfillModalOpen] = useState(false);
  const [backfillForce, setBackfillForce] = useState(false);
  const [pickedDates, setPickedDates] = useState<string[]>([]);

  // 定位结果缓存 + 预取：看一条视频时，后台把下一条的定位、视频小片段（~1MB）、波形都先拿好，
  // 点「下一条」/下一行看视频就不用再等（第一次播放慢主要是网速 + NAS 冷读）
  const locCacheRef = useRef(new Map<string, { at: number; pr: Promise<LocateInfo> }>());
  const blobUrlRef = useRef(new Map<string, string>());
  const locateEv = (dog: DogDelivery, ev: DeliveryEvent, prePadS = 0, postPadS = 0): Promise<LocateInfo> => {
    const date = ev.start_time?.slice(0, 10) || data?.date || "";
    const site = dog.site || data?.site || "";
    const key = `${date}|${site}|${dog.dog_name}|${ev.start_ts}|${ev.duration_s}|${ev.source_imu || ""}|${prePadS}|${postPadS}`;
    const hit = locCacheRef.current.get(key);
    // 视频链接签名 30 分钟过期，缓存只用 20 分钟内的
    let pr = hit && Date.now() - hit.at < 20 * 60 * 1000 ? hit.pr : undefined;
    if (!pr) {
      pr = request.get<never, LocateInfo>("/app-delivery/video-locate", {
        params: {
          date,
          site,
          start_ts: ev.start_ts,
          duration_s: ev.duration_s,
          imu: ev.source_imu || "",
          fallback_imus: dog.source_imus.join(","),
          ...(prePadS > 0 ? { pre_pad_s: prePadS } : {}),
          ...(postPadS > 0 ? { post_pad_s: postPadS } : {}),
        },
        silent: true,
      } as never);
      pr.catch(() => locCacheRef.current.delete(key));
      locCacheRef.current.delete(key);
      locCacheRef.current.set(key, { at: Date.now(), pr });
      // 链接 30 分钟过期，缓存不留太多
      while (locCacheRef.current.size > 30) locCacheRef.current.delete(locCacheRef.current.keys().next().value as string);
    }
    return pr;
  };
  const prefetchEv = (dog: DogDelivery, ev: DeliveryEvent | undefined) => {
    if (!ev || !data) return;
    const pMode = triCtxModeRef.current;
    const pTri = pMode !== "off" ? buildTriStageContext(dog.events || [], ev, pMode) : null;
    locateEv(dog, ev, pTri ? pTri.prePadS : 0, pTri ? pTri.postPadS : 0)
      .then((info) => {
        const u = info.video_url;
        if (u.includes("/video-clip") && (ev.duration_s || 0) <= 90 && !blobUrlRef.current.has(u)) {
          blobUrlRef.current.set(u, "");
          fetch(u)
            .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
            .then((b) => {
              blobUrlRef.current.set(u, URL.createObjectURL(b));
              // 最多留 8 段在内存里
              const keys = [...blobUrlRef.current.keys()];
              for (const k of keys.slice(0, Math.max(0, keys.length - 8))) {
                const old = blobUrlRef.current.get(k);
                if (old) URL.revokeObjectURL(old);
                blobUrlRef.current.delete(k);
              }
            })
            .catch(() => blobUrlRef.current.delete(u));
        }
        void loadImuWindow({
          date: ev.start_time?.slice(0, 10) || data.date,
          site: dog.site || data.site,
          imu: ev.source_imu || info.imu,
          start_ts: ev.start_ts,
          end_ts: Math.min(ev.start_ts + ev.duration_s, ev.start_ts + 1800),
        }).catch(() => {});
      })
      .catch(() => {});
  };

  const openVideoFor = async (
    dog: DogDelivery,
    ev: DeliveryEvent,
    filteredList: DeliveryEvent[],
    hasPayload = false,
    ctxModeOverride?: "off" | "pad" | "std" | "wide",
  ) => {
    if (!data && !hasPayload) return;
    const effMode = ctxModeOverride !== undefined
      ? ctxModeOverride
      : triCtxModeRef.current;
    if (effMode !== triCtxModeRef.current) {
      updateTriCtxMode(effMode, ctxModeOverride !== "std");
    }
    const tri = effMode !== "off" ? buildTriStageContext(dog.events || [], ev, effMode) : null;
    const idx = filteredList.findIndex((x) => x.seq === ev.seq);
    const sameDogOpen = vidModal.open && vidModal.dog?.dog_name === dog.dog_name && (vidModal.dog?.site || "") === (dog.site || "");
    setVidModal((old) => ({ open: true, loading: true, dog, ev, list: filteredList, idx, activeCam: sameDogOpen ? old.activeCam : "", info: null, err: null }));
    try {
      const info = await locateEv(dog, ev, tri ? tri.prePadS : 0, tri ? tri.postPadS : 0);
      // 这条拿到后，预取下一条（和上一条）
      prefetchEv(dog, filteredList[idx + 1]);
      prefetchEv(dog, filteredList[idx - 1]);
      setVidModal((old) => {
        const siteKey = dog.site || "";
        const dogKey = `${siteKey}:${dog.dog_name || ""}`;
        const savedDog = localStorage.getItem(`app_delivery_cam_dog:${dogKey}`) || "";
        const savedSite = localStorage.getItem(`app_delivery_cam_site:${siteKey}`) || "";
        const urlCam = pendingCamRef.current;
        pendingCamRef.current = "";
        const candidates = [urlCam, sameDogOpen ? old.activeCam : "", savedDog, savedSite];
        const matched = candidates.find((c) => c && info.cameras?.some((x) => x.camera === c));
        const keepCam = matched || info.camera;
        return { ...old, loading: false, activeCam: keepCam, info, err: null };
      });
    } catch (e) {
      setVidModal((old) => ({ ...old, loading: false, info: null, err: errMsg(e) }));
    }
  };

  const curActiveImu = activeDog ? (imuViewMap[activeDog] || "") : "";
  useEffect(() => {
    const next = new URLSearchParams();
    if (calMode !== "month") next.set("view", calMode);
    if (calMode === "care") {
      if (careCategory && careCategory !== "all") next.set("care_cat", careCategory);
      if (careEngine !== "fused") next.set("care_eng", careEngine);
    } else if (calMode === "itch") {
      if (itchMetric !== "rate_per_hour") next.set("metric", itchMetric);
      if (itchBarScope !== "day") next.set("scope", itchBarScope);
      if (!(itchLines.self && itchLines.pop && itchLines.ema3)) {
        const on = [itchLines.self ? "self" : "", itchLines.pop ? "pop" : "", itchLines.ema3 ? "ema3" : ""].filter(Boolean);
        next.set("lines", on.length > 0 ? on.join(",") : "none");
      }
    } else {
      if (calMode === "month") {
        if (activeMonth) next.set("month", activeMonth);
        if (!calExpanded) next.set("cal", "0");
      }
      if (calMode !== "accuracy") {
        if (clsFilter !== -1) next.set("cls", String(clsFilter));
        if (revFilter !== "all") next.set("rev", revFilter);
        if (curActiveImu) next.set("imu", curActiveImu);
      }
    }
    if (selectedDate) next.set("date", selectedDate);
    if (siteFilter && siteFilter !== "__all") next.set("site", siteFilter);
    if (activeDog) next.set("dog", activeDog);
    if (edgeModel) next.set("model", edgeModel);
    if (gapMode !== "bridge_short") next.set("gap", gapMode);
    if (toolsDrawerOpen) next.set("drawer", "tools");
    const openSeq = vidModal.open && vidModal.ev ? vidModal.ev.seq : pendingSeqRef.current;
    if (openSeq != null && Number.isFinite(openSeq)) {
      next.set("seq", String(openSeq));
      if (triCtxMode !== "off") next.set("ctx", triCtxMode);
      const curCamVal = vidModal.open ? vidModal.activeCam : pendingCamRef.current;
      if (curCamVal) next.set("cam", curCamVal);
    }
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
  }, [
    calMode,
    careCategory,
    careEngine,
    itchMetric,
    itchBarScope,
    itchLines,
    activeMonth,
    calExpanded,
    clsFilter,
    revFilter,
    curActiveImu,
    selectedDate,
    siteFilter,
    activeDog,
    edgeModel,
    gapMode,
    toolsDrawerOpen,
    vidModal.open,
    vidModal.ev,
    vidModal.activeCam,
    triCtxMode,
    searchParams,
    setSearchParams,
  ]);

  // URL 带 ?seq=xxx 时，数据加载完自动弹出对应片段视频（含三段联看 ctx 模式与视角恢复）
  const urlSeqParam = searchParams.get("seq");
  useEffect(() => {
    if (urlSeqParam && Number.isFinite(Number(urlSeqParam)) && !(vidModal.open && vidModal.ev?.seq === Number(urlSeqParam))) {
      pendingSeqRef.current = Number(urlSeqParam);
    }
  }, [urlSeqParam]);
  useEffect(() => {
    const targetSeq = pendingSeqRef.current;
    if (targetSeq == null || !data || !data.dogs?.length) return;
    if (selectedDate && data.date && data.date !== selectedDate) return;
    const dog = activeDog
      ? data.dogs.find((d) => `${d.site || data.site || ""}::${d.dog_name}` === activeDog)
      : data.dogs[0];
    if (!dog) return;
    const ev = dog.events.find((e) => e.seq === targetSeq);
    pendingSeqRef.current = null;
    if (ev) {
      const sameCls = dog.events.filter((e) => e.class_id === ev.class_id);
      void openVideoFor(dog, ev, sameCls.length > 0 ? sameCls : dog.events, true, triCtxModeRef.current);
    } else {
      message.info(`当前模型中未找到片段 #${targetSeq}`);
    }
  }, [data, activeDog, selectedDate]);

  const runGenerateFor = async (
    targetDay: MergedDayCard,
    dogKeys: string[] | undefined,
    force = false,
    silent = false,
  ) => {
    setBusy(true);
    try {
      const chosen = dogKeys && dogKeys.length > 0
        ? targetDay.dogs.filter((dg) => dogKeys.includes(dg.key))
        : targetDay.dogs;
      if (chosen.length === 0) {
        setBusy(false);
        return;
      }
      // 按场地分组，分别调用后端 /generate 并合并
      const bySite = new Map<string, string[]>();
      for (const dg of chosen) {
        const arr = bySite.get(dg.site) ?? [];
        arr.push(dg.dog_name);
        bySite.set(dg.site, arr);
      }
      const results: DeliveryPayload[] = [];
      for (const [st, names] of bySite.entries()) {
        const siteTotalDogs = targetDay.dogs.filter((x) => x.site === st).length;
        const sendDogs = names.length < siteTotalDogs ? names : undefined;
        const res = await request.post<never, DeliveryPayload>(
          "/app-delivery/generate",
          {
            date: targetDay.date,
            site: st,
            model: edgeModel,
            gap_mode: gapMode,
            dog_names: sendDogs,
            slice_checkpoints: sliceCkpt,
            force,
          },
          { timeout: 180_000 },
        );
        results.push({
          ...res,
          dogs: res.dogs.map((d) => ({ ...d, site: st })),
        });
      }
      const mergedDogs = results
        .flatMap((r) => r.dogs)
        .sort((a, b) => compareBySiteAndImu(a.site, a.source_imus, a.dog_name, b.site, b.source_imus, b.dog_name));
      const totalElapsed = Number(results.reduce((s, r) => s + r.elapsed_s, 0).toFixed(2));
      const base = results[0];
      const merged: DeliveryPayload = {
        ...base,
        site: targetDay.site,
        elapsed_s: totalElapsed,
        source_files: {
          total: results.reduce((s, r) => s + (r.source_files?.total ?? 0), 0),
          ok: results.reduce((s, r) => s + (r.source_files?.ok ?? 0), 0),
          error: results.reduce((s, r) => s + (r.source_files?.error ?? 0), 0),
        },
        dogs: mergedDogs,
      };
      setData(merged);
      const firstKey = mergedDogs[0] ? `${mergedDogs[0].site || merged.site}::${mergedDogs[0].dog_name}` : "";
      setActiveDog((prev) => {
        if ((calModeRef.current === "itch" || calModeRef.current === "care") && prev) return prev;
        return mergedDogs.some((d) => `${d.site || merged.site}::${d.dog_name}` === prev) ? prev : firstKey;
      });
      if (!silent) {
        message.success(
          merged.elapsed_s <= 0.15
            ? `已从缓存秒开 ${merged.date}（${merged.dogs.length} 只狗）`
            : `已用板端同款 C 模型生成 ${merged.dogs.length} 只狗的事件流（耗时 ${merged.elapsed_s}s）`,
        );
        void loadDays(false);
      }
      return merged;
    } catch (e) {
      if (!silent) message.error(`生成失败：${errMsg(e)}`);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const loadDays = async (autoPreview = false, modelOverride?: string) => {
    const reqId = ++loadDaysReqRef.current;
    setLoadingDays(true);
    try {
      const m = modelOverride ?? edgeModel;
      const list = await request.get<never, DayOption[]>("/app-delivery/days", { params: { limit: 365, model: m } });
      if (reqId !== loadDaysReqRef.current) return;
      setDays(list);
      // 初始化批量起止日期（优先 12-01 到 12-07 或最近 7 天）
      const uniqDates = Array.from(new Set(list.map((d) => d.date))).sort();
      if (uniqDates.length > 0 && !batchStart && !batchEnd) {
        const defEnd = uniqDates.includes("2026-12-07") ? "2026-12-07" : uniqDates[uniqDates.length - 1];
        const endIdx = uniqDates.indexOf(defEnd);
        const defStart = uniqDates.includes("2026-12-01")
          ? "2026-12-01"
          : uniqDates[Math.max(0, endIdx - 6)];
        setBatchStart(defStart);
        setBatchEnd(defEnd);
      }
      if (list.length > 0 && autoPreview) {
        const merged = buildMergedDays(list, siteFilter);
        // 在瘙痒分析视图下，如果 URL 本身未锁定某天（且没有待打开的视频 seq），保持未锁定状态，不强塞默认日期
        if ((calModeRef.current === "itch" || calModeRef.current === "care") && !selectedDate && pendingSeqRef.current == null) {
          // keep selectedDate === ""
        } else {
          const pref =
            (selectedDate ? merged.find((x) => x.date === selectedDate) : undefined) ??
            merged.find((x) => x.cached_dogs > 0) ??
            merged.find((x) => x.date === "2026-12-07") ??
            merged[0];
          if (pref) {
            setSelectedDate(pref.date);
            setSelectedDogs(pref.dogs.map((d) => d.key));
            if (pref.cached_dogs > 0) {
              const cachedKeys = pref.dogs.filter((d) => d.cached).map((d) => d.key);
              void runGenerateFor(pref, cachedKeys, false, true);
            }
          }
        }
      }
    } catch (e) {
      if (reqId === loadDaysReqRef.current) {
        message.error(`加载日期列表失败：${errMsg(e)}`);
      }
    } finally {
      if (reqId === loadDaysReqRef.current) {
        setLoadingDays(false);
      }
    }
  };

  const fetchBatchStatus = async () => {
    try {
      const st = await request.get<never, BatchStatus>("/app-delivery/batch-status");
      setBatchStatus(st);
      if (prevBatchRunningRef.current && !st.running) {
        if (st.status === "done") {
          message.success(st.current || "批量端侧推理已完成");
          void loadDays(false);
        } else if (st.status === "error") {
          message.error(st.current || "批量推理异常");
        }
      }
      prevBatchRunningRef.current = !!st.running;
    } catch {
      // ignore transient poll error
    }
  };

  // 人工复核确认状态（当日详情 + 日历总览进度 + 弹窗右侧编辑草稿）
  const [dateReviews, setDateReviews] = useState<DateReviewsPayload>({ date: "", updated_at: "", items: {}, dogs_done: {} });
  const [reviewsSummary, setReviewsSummary] = useState<ReviewsSummaryPayload>({ by_date: {} });
  const [revVerdict, setRevVerdict] = useState<"" | ReviewVerdict>("");
  const [revTags, setRevTags] = useState<string[]>([]);
  const [revNote, setRevNote] = useState<string>("");
  const [revSaving, setRevSaving] = useState<boolean>(false);
  const [customTags, setCustomTags] = useState<Partial<Record<ReviewVerdict, string[]>>>({});
  const [addingTag, setAddingTag] = useState<boolean>(false);
  const [newTagInput, setNewTagInput] = useState<string>("");

  const getTagPoolFor = (v: "" | ReviewVerdict, evObj?: DeliveryEvent | null) => {
    const key: ReviewVerdict = v || defaultDraftVerdictForEvent(evObj ?? vidModal.ev);
    const builtIn = BUILTIN_TAGS_BY_VERDICT[key] ?? NOT_SCRATCH_QUICK_TAGS;
    const extra = customTags[key] ?? [];
    return Array.from(new Set([...builtIn, ...extra]));
  };

  const normalizeCustomTags = (raw: Record<string, unknown> | null | undefined): Partial<Record<ReviewVerdict, string[]>> => {
    const out: Partial<Record<ReviewVerdict, string[]>> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const k of Object.keys(BUILTIN_TAGS_BY_VERDICT) as ReviewVerdict[]) {
      if (Array.isArray(raw[k])) out[k] = raw[k] as string[];
    }
    return out;
  };

  const loadCustomTags = async () => {
    try {
      const res = await request.get<never, Record<string, unknown>>(
        "/app-delivery/reviews/custom-tags",
        { silent: true } as never,
      );
      if (res && typeof res === "object") {
        setCustomTags(normalizeCustomTags(res));
      }
    } catch {
      // ignore
    }
  };

  const handleAddCustomTag = async () => {
    const clean = newTagInput.trim();
    if (!clean) {
      setAddingTag(false);
      return;
    }
    const targetVerdict: ReviewVerdict = revVerdict || defaultDraftVerdictForEvent(vidModal.ev);
    try {
      const updated = await request.post<never, Record<string, unknown>>(
        "/app-delivery/reviews/custom-tags",
        { verdict: targetVerdict, tag: clean, action: "add" },
      );
      if (updated) setCustomTags(normalizeCustomTags(updated));
      setNewTagInput("");
      setAddingTag(false);
      const nextTags = revTags.includes(clean) ? revTags : [...revTags, clean];
      const trimmedNote = revNote.trim();
      const nextNote = trimmedNote.includes(clean)
        ? revNote
        : (trimmedNote ? `${trimmedNote}；${clean}` : clean);
      setRevVerdict(targetVerdict);
      setRevTags(nextTags);
      setRevNote(nextNote);
      void saveModalReview(targetVerdict, nextTags, nextNote, false);
      message.success(`已添加并填入说明：「${clean}」`);
    } catch (e) {
      message.error(`添加标签失败：${errMsg(e)}`);
    }
  };

  const handleRemoveCustomTag = async (verdictKey: ReviewVerdict, tg: string) => {
    try {
      const updated = await request.post<never, Record<string, unknown>>(
        "/app-delivery/reviews/custom-tags",
        { verdict: verdictKey, tag: tg, action: "remove" },
      );
      if (updated) setCustomTags(normalizeCustomTags(updated));
    } catch (e) {
      message.error(`删除标签失败：${errMsg(e)}`);
    }
  };

  const loadDateReviews = async (dt: string) => {
    if (!dt) return;
    try {
      const res = await request.get<never, DateReviewsPayload>("/app-delivery/reviews", { params: { date: dt }, silent: true } as never);
      setDateReviews(res || { date: dt, updated_at: "", items: {}, dogs_done: {} });
    } catch {
      // ignore
    }
  };

  const loadReviewsSummary = async (modelOverride?: string, gapOverride?: string, ckptOverride?: boolean) => {
    try {
      const res = await request.get<never, ReviewsSummaryPayload>("/app-delivery/reviews/summary", {
        params: {
          model: modelOverride ?? edgeModel,
          gap_mode: gapOverride ?? gapMode,
          slice_checkpoints: ckptOverride ?? sliceCkpt,
        },
        silent: true,
      } as never);
      if (res?.by_date) setReviewsSummary(res);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const dt = data?.date || selectedDate;
    if (dt) void loadDateReviews(dt);
  }, [data?.date, selectedDate]);

  useEffect(() => {
    void loadReviewsSummary(edgeModel, gapMode, sliceCkpt);
  }, [edgeModel, gapMode, sliceCkpt]);

  // 按 "site::dog_name" 聚合当日已保存的复核条目，供列表/时间轴/弹窗毫秒级匹配
  const dogReviewsMap = useMemo(() => {
    const mp = new Map<string, EventReviewItem[]>();
    for (const it of Object.values(dateReviews.items || {})) {
      if (!it || !it.verdict) continue;
      const k = `${it.site}::${it.dog_name}`;
      const arr = mp.get(k) ?? [];
      arr.push(it);
      mp.set(k, arr);
    }
    return mp;
  }, [dateReviews]);

  const getDogReviewStat = (dogObj: DogDelivery, fallbackSite?: string) => {
    const st = dogObj.site || fallbackSite || data?.site || "";
    const dKey = `${st}::${dogObj.dog_name}`;
    const dItems = dogReviewsMap.get(dKey) ?? [];
    const scEvs = (dogObj.events || []).filter((e) => e.class_id === 3);
    let revCnt = 0, trueCnt = 0, falseCnt = 0, unsureCnt = 0;
    for (const ev of scEvs) {
      const m = matchEventReview(ev, dItems);
      if (m) {
        revCnt++;
        if (m.verdict === "scratch") trueCnt++;
        else if (m.verdict === "not_scratch") falseCnt++;
        else if (m.verdict === "unsure") unsureCnt++;
      }
    }
    const explicitDone = Boolean(dateReviews.dogs_done?.[dKey]?.done || dateReviews.dogs_done?.[`${dKey}::${edgeModel}`]?.done);
    const done = (scEvs.length > 0 && revCnt >= scEvs.length) || explicitDone;
    return {
      dKey,
      site: st,
      totalScratches: scEvs.length,
      reviewedScratches: revCnt,
      trueScratches: trueCnt,
      falseScratches: falseCnt,
      unsureScratches: unsureCnt,
      explicitDone,
      done,
    };
  };

  // 打开或切换视频弹窗中的片段时，自动回填该片段已有的复核标志与解释说明
  useEffect(() => {
    if (!vidModal.open || !vidModal.dog || !vidModal.ev) return;
    const st = vidModal.dog.site || data?.site || "";
    const dItems = dogReviewsMap.get(`${st}::${vidModal.dog.dog_name}`) ?? [];
    const hit = matchEventReview(vidModal.ev, dItems);
    setRevVerdict(hit?.verdict ?? "");
    setRevTags(hit?.tags ? [...hit.tags] : []);
    setRevNote(hit?.note ?? "");
  }, [vidModal.open, vidModal.dog?.dog_name, vidModal.dog?.site, vidModal.ev?.seq, vidModal.ev?.start_ts, dogReviewsMap]);

  const saveModalReview = async (
    nextVerdict: "" | ReviewVerdict,
    nextTags: string[],
    nextNote: string,
    advanceNext = false,
  ) => {
    if (!data || !vidModal.dog || !vidModal.ev) return;
    const dogObj = vidModal.dog;
    const evObj = vidModal.ev;
    const st = dogObj.site || data.site || "";
    const evDate = evObj.start_time?.slice(0, 10) || data.date;
    setRevSaving(true);
    try {
      const updated = await request.post<never, DateReviewsPayload>("/app-delivery/reviews", {
        date: evDate,
        site: st,
        dog_name: dogObj.dog_name,
        start_ts: evObj.start_ts,
        start_time: evObj.start_time,
        duration_s: evObj.duration_s,
        source_imu: evObj.source_imu || "",
        pred_class_id: evObj.class_id,
        pred_class_name: evObj.class_name,
        pred_confidence: evObj.confidence,
        seq: evObj.seq,
        model: data.model || edgeModel,
        verdict: nextVerdict,
        tags: nextTags,
        note: nextNote,
      });
      if (updated) setDateReviews(updated);
      void loadReviewsSummary();

      if (advanceNext && vidModal.list.length > 0) {
        const latestItems: EventReviewItem[] = Object.values(updated?.items || {}).filter(
          (x) => x && x.verdict && x.site === st && x.dog_name === dogObj.dog_name,
        );
        // 优先跳到当前列表后面第一条尚未确认的片段；若后面都已确认则找前面未确认的，全确认则提示完成！
        let nextIdx = -1;
        for (let i = vidModal.idx + 1; i < vidModal.list.length; i++) {
          if (!matchEventReview(vidModal.list[i], latestItems)) {
            nextIdx = i;
            break;
          }
        }
        if (nextIdx < 0) {
          for (let i = 0; i < vidModal.idx; i++) {
            if (!matchEventReview(vidModal.list[i], latestItems)) {
              nextIdx = i;
              break;
            }
          }
        }
        if (nextIdx >= 0) {
          void openVideoFor(dogObj, vidModal.list[nextIdx], vidModal.list);
        } else {
          message.success(`✅ ${dogObj.dog_name} 当前列表 ${vidModal.list.length} 条已全部确认完毕！`);
          if (vidModal.idx + 1 < vidModal.list.length) {
            void openVideoFor(dogObj, vidModal.list[vidModal.idx + 1], vidModal.list);
          }
        }
      }
    } catch (e) {
      message.error(`保存复核失败：${errMsg(e)}`);
    } finally {
      setRevSaving(false);
    }
  };

  const toggleDogExplicitDone = async (site: string, dogName: string, done: boolean, note = "") => {
    const dt = data?.date || selectedDate;
    if (!dt) return;
    try {
      const updated = await request.post<never, DateReviewsPayload>("/app-delivery/reviews/dog-done", {
        date: dt,
        site,
        dog_name: dogName,
        model: data?.model || edgeModel,
        done,
        note,
      });
      if (updated) setDateReviews(updated);
      void loadReviewsSummary();
      message.success(done ? `✅ 已标记「${dogName}」完全确认` : `已取消「${dogName}」手动确认标记`);
    } catch (e) {
      message.error(`更新确认状态失败：${errMsg(e)}`);
    }
  };

  // 非「仅本段」模式下：实时联动视频顶部居中 HUD 铭牌与下方三段卡片高亮，一眼分清当前播在「前序 / ★当前段 / 后序」
  useEffect(() => {
    if (!vidModal.open || triCtxMode === "off") return;
    let raf = 0;
    let lastPhase = "";
    const tick = () => {
      const v = videoRef.current;
      const hud = segHudRef.current;
      const meta = curSegMetaRef.current;
      const wrap = videoWrapRef.current;
      if (v && hud && meta) {
        const rel = v.currentTime + meta.videoT0 - meta.evStartTs;
        const dur = Math.max(0.1, meta.evDurS);
        let phase: "pre" | "cur" | "post";
        if (rel < -0.05) {
          phase = "pre";
          hud.textContent = `⏪ 前序参考（距当前段 #${meta.seq} 还有 ${Math.abs(rel).toFixed(1)}s）`;
        } else if (rel <= dur + 0.05) {
          phase = "cur";
          const clamped = Math.max(0, Math.min(dur, rel));
          hud.textContent = `★ 正在播放：当前段 #${meta.seq} · ${meta.label}（${clamped.toFixed(1)}s / ${dur.toFixed(1)}s）`;
        } else {
          phase = "post";
          hud.textContent = `⏩ 后序参考（当前段 #${meta.seq} 已播完 +${(rel - dur).toFixed(1)}s）`;
        }
        if (phase !== lastPhase) {
          lastPhase = phase;
          if (phase === "cur") {
            hud.style.background = "#fadb14";
            hud.style.color = "#141414";
            hud.style.border = "1.5px solid #fff1b8";
            hud.style.boxShadow = "0 0 14px rgba(250, 219, 20, 0.75)";
            hud.style.fontWeight = "800";
            if (wrap) wrap.style.boxShadow = "inset 0 0 0 2px #fadb14";
          } else {
            hud.style.background = "rgba(0, 0, 0, 0.68)";
            hud.style.color = "rgba(255, 255, 255, 0.88)";
            hud.style.border = "1px solid rgba(255, 255, 255, 0.22)";
            hud.style.boxShadow = "0 2px 8px rgba(0, 0, 0, 0.35)";
            hud.style.fontWeight = "600";
            if (wrap) wrap.style.boxShadow = "none";
          }
          if (stageCard1Ref.current) {
            stageCard1Ref.current.style.outline = phase === "pre" ? "1.5px solid #d3adf7" : "none";
          }
          if (stageCard2Ref.current) {
            stageCard2Ref.current.style.outline = phase === "cur" ? "2px solid #fadb14" : "1px solid rgba(250, 219, 20, 0.38)";
            stageCard2Ref.current.style.boxShadow = phase === "cur" ? "0 0 10px rgba(250, 219, 20, 0.35)" : "none";
          }
          if (stageCard3Ref.current) {
            stageCard3Ref.current.style.outline = phase === "post" ? "1.5px solid #ffd666" : "none";
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      if (videoWrapRef.current) videoWrapRef.current.style.boxShadow = "none";
    };
  }, [vidModal.open, vidModal.ev?.seq, triCtxMode]);

  // 视频弹窗快捷键：1 / 2 / 3 自动对应当前片段所属行为类别的三个复核选项（如静止/睡眠/不确定 或 抓挠/非抓挠/不确定）
  useEffect(() => {
    if (!vidModal.open || !vidModal.ev) return;
    const opts = verdictOptionsForEvent(vidModal.ev);
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "textarea" || tag === "input") return;
      const chosen: ReviewVerdict | null = e.key === "1" ? opts[0] : e.key === "2" ? opts[1] : e.key === "3" ? opts[2] : null;
      if (chosen) {
        e.preventDefault();
        setRevVerdict(chosen);
        const pool = getTagPoolFor(chosen, vidModal.ev);
        const keepTags = revTags.filter((t) => pool.includes(t));
        setRevTags(keepTags);
        void saveModalReview(chosen, keepTags, revNote, false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [vidModal.open, vidModal.dog, vidModal.ev, revTags, revNote, customTags]);

  const fetchAutoDaily = async () => {
    try {
      const res = await request.get<never, AutoDailyStatus>("/app-delivery/auto-daily");
      setAutoDaily(res);
      if (prevAutoDailyRunningRef.current && !res.running) {
        void loadDays(false);
        if (res.last_status === "done" || res.last_status === "partial") {
          message.success(res.last_summary || "全部模型自动补跑完成");
        } else if (res.last_status === "empty") {
          message.info(res.last_summary || "暂无可跑数据");
        }
      }
      prevAutoDailyRunningRef.current = !!res.running;
    } catch { /* ignore */ }
  };

  const toggleAutoDaily = async (checked: boolean) => {
    setAutoDailySaving(true);
    try {
      const res = await request.post<never, AutoDailyStatus>("/app-delivery/auto-daily", { enabled: checked });
      setAutoDaily(res);
      const hh = String(res.run_hour ?? 4).padStart(2, "0");
      const mm = String(res.run_minute ?? 30).padStart(2, "0");
      message.success(checked ? `已开启：每天 ${hh}:${mm} 自动跑前一天全部 ${res.total_models} 个模型` : "已关闭每日自动跑");
    } catch (e) {
      message.error(errMsg(e));
    } finally {
      setAutoDailySaving(false);
    }
  };

  const triggerAutoDailyNow = async () => {
    try {
      const res = await request.post<never, AutoDailyStatus>("/app-delivery/auto-daily/run-now", {});
      setAutoDaily(res);
      prevAutoDailyRunningRef.current = !!res.running;
      message.info(`已启动后台跑昨天（${res.default_target_date || "最新"}）全部 ${res.total_models} 个模型`);
    } catch (e) {
      message.error(errMsg(e));
    }
  };

  const triggerAutoDailyMonth = async () => {
    const ym = activeMonth || new Date().toISOString().slice(0, 7);
    const monthDates = Array.from(new Set(days.map((d) => d.date).filter((dt) => dt.startsWith(ym + "-")))).sort();
    if (monthDates.length === 0) {
      message.warning(`${ym} 暂无可用原始数据`);
      return;
    }
    try {
      const res = await request.post<never, AutoDailyStatus>("/app-delivery/auto-daily/run-now", { dates: monthDates });
      setAutoDaily(res);
      prevAutoDailyRunningRef.current = !!res.running;
      message.success(`已启动后台补跑 ${ym}（${monthDates.length}天）全部 ${res.total_models} 个模型（已缓存自动跳过）`);
    } catch (e) {
      message.error(errMsg(e));
    }
  };

  useEffect(() => {
    void loadDays(Boolean(selectedDate));
    void fetchBatchStatus();
    void fetchAutoDaily();
    void request.get<never, { by_date: typeof pendingByModel }>("/app-delivery/reviews/pending-by-model").then((r) => setPendingByModel(r?.by_date || {})).catch(() => {});
    void loadCustomTags();
  }, []);

  useEffect(() => {
    if (!autoDaily?.running) return;
    const t = window.setInterval(() => { void fetchAutoDaily(); }, 5000);
    return () => window.clearInterval(t);
  }, [autoDaily?.running]);

  useEffect(() => {
    if (!batchStatus?.running) return;
    const t = window.setInterval(() => { void fetchBatchStatus(); }, 2000);
    return () => window.clearInterval(t);
  }, [batchStatus?.running]);

  const startBatchGenerate = async (overrideStart?: string, overrideEnd?: string, overrideDates?: string[], forceOverwrite = false) => {
    const cleanDates = overrideDates && overrideDates.length > 0 ? [...overrideDates].sort() : undefined;
    const sDate = cleanDates ? cleanDates[0] : (overrideStart ?? batchStart);
    const eDate = cleanDates ? cleanDates[cleanDates.length - 1] : (overrideEnd ?? batchEnd);
    if (!sDate || !eDate) {
      message.warning("请先选择开始日期和结束日期");
      return;
    }
    if (sDate > eDate) {
      message.warning("开始日期不能晚于结束日期");
      return;
    }
    if (cleanDates || overrideStart) setBatchStart(sDate);
    if (cleanDates || overrideEnd) setBatchEnd(eDate);
    try {
      const res = await request.post<never, BatchStatus>("/app-delivery/batch-generate", {
        start_date: sDate,
        end_date: eDate,
        dates: cleanDates,
        site: siteFilter,
        model: edgeModel,
        gap_mode: gapMode,
        slice_checkpoints: sliceCkpt,
        force: Boolean(forceOverwrite && isTestModel),
      });
      prevBatchRunningRef.current = true;
      setBatchStatus(res);
      const desc = cleanDates ? `已选 ${cleanDates.length} 天（${sDate} ～ ${eDate}）` : `${sDate} 到 ${eDate}`;
      message.info(forceOverwrite && isTestModel ? `已启动强制覆盖重跑（${desc}），所选日期将全部重新推理` : `已启动后台批量端侧推理（${desc}），已缓存的狗会自动跳过`);
    } catch (e) {
      message.error(`启动批量推理失败：${errMsg(e)}`);
    }
  };

  const runBatchExport = async (fmt: "json" | "csv") => {
    if (!batchStart || !batchEnd) {
      message.warning("请先选择开始日期和结束日期");
      return;
    }
    if (batchStart > batchEnd) {
      message.warning("开始日期不能晚于结束日期");
      return;
    }
    setBatchExporting(true);
    try {
      const res = await request.post<never, {
        filename: string;
        payload?: unknown;
        content?: string;
        missing_days: string[];
        included_days: number;
      }>(
        `/app-delivery/batch-export?fmt=${fmt}`,
        {
          start_date: batchStart,
          end_date: batchEnd,
          site: siteFilter,
          model: edgeModel,
          gap_mode: gapMode,
          slice_checkpoints: sliceCkpt,
          force: false,
        },
        { timeout: 120_000 },
      );
      if (res.missing_days?.length > 0) {
        message.warning(`已导出 ${res.included_days} 个已推理的日期/场地；另有 ${res.missing_days.length} 个未推理（${res.missing_days.slice(0, 4).join("、")}${res.missing_days.length > 4 ? "…" : ""}），可先点「批量端侧推理」补齐`);
      } else {
        message.success(`已批量导出 ${res.included_days} 个日期/场地的 ${fmt.toUpperCase()} 文件`);
      }
      const blob = fmt === "csv"
        ? new Blob(["\ufeff" + (res.content ?? "")], { type: "text/csv;charset=utf-8" })
        : new Blob([JSON.stringify(res.payload ?? {}, null, 2)], { type: "application/json;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = res.filename || `app_events_${batchStart}_to_${batchEnd}.${fmt}`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      message.error(`批量导出失败：${errMsg(e)}`);
    } finally {
      setBatchExporting(false);
    }
  };

  const siteOptions = useMemo(() => {
    const ss = Array.from(new Set(days.map((d) => d.site))).filter((s) => s !== "onecam" && s !== "raw").sort((a, b) => (SITE_ORDER[a] ?? 9) - (SITE_ORDER[b] ?? 9));
    return [
      { label: "全部场地", value: "__all" },
      ...ss.map((s) => ({ label: SITE_LABEL[s] ? `${SITE_LABEL[s]} (${s})` : s, value: s })),
    ];
  }, [days]);

  const handleSiteChange = (v: string) => {
    setSiteFilter(v);
    setVidModal((o) => ({ ...o, open: false }));
    const nextCards = buildMergedDays(days, v);
    const match = nextCards.find((x) => x.date === selectedDate) ?? nextCards[0];
    if (match) {
      setSelectedDate(match.date);
      setSelectedDogs(match.dogs.map((x) => x.key));
      if (match.cached_dogs > 0) {
        const cachedKeys = match.dogs.filter((x) => x.cached).map((x) => x.key);
        void runGenerateFor(match, cachedKeys, false, true);
      } else {
        setData(null);
      }
    }
  };

  const pickDay = (d: MergedDayCard) => {
    setSelectedDate(d.date);
    setSelectedDogs(d.dogs.map((x) => x.key));
    setVidModal((o) => ({ ...o, open: false }));
    if (d.cached_dogs > 0) {
      const cachedKeys = d.dogs.filter((x) => x.cached).map((x) => x.key);
      void runGenerateFor(d, cachedKeys, false, true);
    } else {
      setData(null);
    }
  };

  const openClipFromItch = async (
    dt: string,
    dogKey: string,
    opts?: { seq?: number; filterSeqs?: number[]; triStage?: boolean },
  ) => {
    const card = calData.byDate.get(dt);
    if (!card) {
      message.warning(`未找到 ${dt} 的日历数据`);
      return;
    }
    setSelectedDate(dt);
    setActiveDog(dogKey);
    let payload: DeliveryPayload | null = data && data.date === dt ? data : null;
    const findDog = (pl: DeliveryPayload | null) =>
      pl?.dogs.find((d) => `${d.site || pl.site}::${d.dog_name}` === dogKey) ?? null;
    let dog = findDog(payload);
    if (!dog) {
      const hide = message.loading(`正在加载 ${dt} 抓挠片段视频...`, 0);
      try {
        const cachedKeys = card.dogs.filter((x) => x.cached).map((x) => x.key);
        payload = (await runGenerateFor(card, cachedKeys.length > 0 ? cachedKeys : [dogKey], false, true)) ?? null;
        dog = findDog(payload);
      } finally {
        hide();
      }
    }
    if (!dog) {
      message.warning(`未在 ${dt} 缓存中找到该犬数据`);
      return;
    }
    const scList = dog.events.filter((e) => e.class_id === 3);
    if (scList.length === 0) {
      message.info(`${dog.dog_name} 在 ${dt} 无抓挠片段（0 次）`);
      return;
    }
    const subList =
      opts?.filterSeqs && opts.filterSeqs.length > 0
        ? scList.filter((e) => opts.filterSeqs!.includes(e.seq))
        : [];
    const playPool = subList.length > 0 ? subList : scList;
    if (opts?.filterSeqs && opts.filterSeqs.length === 0 && !opts?.seq) {
      message.info(`${dog.dog_name} 在 ${dt} 无睡眠被痒醒记录（0 次），为您打开当日最长抓挠片段`);
    }
    const exactEv = opts?.seq != null ? scList.find((e) => e.seq === opts.seq) : undefined;
    const targetEv =
      exactEv ?? playPool.reduce((best, cur) => (cur.duration_s > best.duration_s ? cur : best), playPool[0]);
    void openVideoFor(dog, targetEv, playPool, true, opts?.triStage ? "std" : "off");
  };

  const openClipFromCare = async (
    dt: string,
    dogKey: string,
    opts?: { seq?: number; filterSeqs?: number[]; triStage?: boolean },
  ) => {
    const card = calData.byDate.get(dt);
    if (!card) {
      message.warning(`未找到 ${dt} 的日历数据`);
      return;
    }
    setSelectedDate(dt);
    setActiveDog(dogKey);
    let payload: DeliveryPayload | null = data && data.date === dt ? data : null;
    const findDog = (pl: DeliveryPayload | null) =>
      pl?.dogs.find((d) => `${d.site || pl.site}::${d.dog_name}` === dogKey) ?? null;
    let dog = findDog(payload);
    if (!dog) {
      const hide = message.loading(`正在加载 ${dt} 护理序列视频与波形...`, 0);
      try {
        const cachedKeys = card.dogs.filter((x) => x.cached).map((x) => x.key);
        payload = (await runGenerateFor(card, cachedKeys.length > 0 ? cachedKeys : [dogKey], false, true)) ?? null;
        dog = findDog(payload);
      } finally {
        hide();
      }
    }
    if (!dog || !dog.events || dog.events.length === 0) {
      message.warning(`未在 ${dt} 缓存中找到该犬事件流`);
      return;
    }
    const allEvs = dog.events;
    const subList =
      opts?.filterSeqs && opts.filterSeqs.length > 0
        ? allEvs.filter((e) => opts.filterSeqs!.includes(e.seq))
        : [];
    const exactEv = opts?.seq != null ? allEvs.find((e) => e.seq === opts.seq) : undefined;
    const playPool = subList.length > 0 ? subList : exactEv ? [exactEv] : allEvs.slice(0, 30);
    const targetEv = exactEv ?? playPool[0];
    void openVideoFor(dog, targetEv, playPool, true, opts?.triStage ? "std" : "off");
  };

  // 热力日历数据：按月（标准 7 列月历） / 全部（所有有数据的日期紧凑方块）
  const calData = useMemo(() => {
    const byDate = new Map<string, MergedDayCard>();
    const byMonth = new Map<string, string[]>();
    const sortedCards = [...visibleDays].sort((a, b) => a.date.localeCompare(b.date));
    for (const card of sortedCards) {
      byDate.set(card.date, card);
      const ym = card.date.slice(0, 7);
      const arr = byMonth.get(ym) ?? [];
      arr.push(card.date);
      byMonth.set(ym, arr);
    }
    const months = Array.from(byMonth.keys()).sort();
    const curMonth = activeMonth && byMonth.has(activeMonth) ? activeMonth : (months[months.length - 1] || "");

    // 按月模式构建周一到周日的标准月历网格
    const monthGrid: (string | null)[] = [];
    if (curMonth) {
      const [yStr, mStr] = curMonth.split("-");
      const y = Number(yStr);
      const m = Number(mStr);
      const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sun..6=Sat
      const padStart = (firstDow + 6) % 7; // Mon=0..Sun=6
      const daysInMonth = new Date(y, m, 0).getDate();
      for (let i = 0; i < padStart; i++) monthGrid.push(null);
      for (let d = 1; d <= daysInMonth; d++) {
        monthGrid.push(`${curMonth}-${String(d).padStart(2, "0")}`);
      }
      while (monthGrid.length % 7 !== 0) monthGrid.push(null);
    }
    const allDatesDesc = [...visibleDays].sort((a, b) => b.date.localeCompare(a.date)).map((c) => c.date);
    return { byDate, months, curMonth, monthGrid, allDatesDesc };
  }, [visibleDays, activeMonth]);

  const downloadExport = (fmt: "json" | "csv", dogKey?: string) => {
    if (!data) return;
    const targetDogs = dogKey
      ? data.dogs.filter((d) => `${d.site || data.site}::${d.dog_name}` === dogKey)
      : data.dogs;
    let blob: Blob;
    if (fmt === "csv") {
      const header = ["date", "site", "device_id", "dog_name", "seq", "start_ts", "start_time", "duration_s", "class_id", "class_name", "confidence", "flags", "interpolated", "source_imu"];
      const esc = (v: unknown) => {
        const str = String(v ?? "");
        return str.includes(",") || str.includes('"') || str.includes("\n") ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const lines = [header.join(",")];
      for (const d of targetDogs) {
        const st = d.site || data.site;
        for (const ev of d.events) {
          lines.push([
            data.date, st, d.device_id, d.dog_name,
            ev.seq, ev.start_ts, ev.start_time, ev.duration_s,
            ev.class_id, ev.class_name, ev.confidence, ev.flags,
            ev.interpolated, ev.source_imu,
          ].map(esc).join(","));
        }
      }
      blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    } else {
      const out = { ...data, dogs: targetDogs };
      blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json;charset=utf-8" });
    }
    const labelName = dogKey ? (targetDogs[0]?.dog_name || "dog") : "all";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `app_events_${data.date}_${data.site}_${labelName}.${fmt}`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const sampleJsonStr = useMemo(() => {
    if (!data || !data.dogs.length) return "";
    const first = data.dogs[0];
    const { per_imu: _omitPerImu, ...restFirst } = first as typeof first & { per_imu?: unknown };
    void _omitPerImu;
    return JSON.stringify(
      {
        schema_version: data.schema_version,
        date: data.date,
        site: first.site || data.site,
        model: data.model,
        dogs: [{ ...restFirst, events: first.events.slice(0, 5) }],
      },
      null,
      2,
    );
  }, [data]);

  const modalPoolDays = useMemo(() => {
    if (backfillForce && isTestModel) {
      return visibleDays.filter((d) => d.dogs.length > 0).sort((a, b) => a.date.localeCompare(b.date));
    }
    return pendingSummary.days;
  }, [backfillForce, isTestModel, visibleDays, pendingSummary]);

  const pendingByMonth = useMemo(() => {
    const mp = new Map<string, typeof pendingSummary.days>();
    for (const d of modalPoolDays) {
      const ym = d.date.slice(0, 7);
      const arr = mp.get(ym) ?? [];
      arr.push(d);
      mp.set(ym, arr);
    }
    return Array.from(mp.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([month, list]) => ({
        month,
        days: list,
        dogDays: list.reduce((s, d) => s + (backfillForce && isTestModel ? d.dogs.length : Math.max(0, d.dogs.length - d.cached_dogs)), 0),
      }));
  }, [modalPoolDays, backfillForce, isTestModel]);

  const curMonthPending = useMemo(() => {
    const curM = calData.curMonth;
    const hit = pendingByMonth.find((g) => g.month === curM);
    return hit ?? { month: curM, days: [], dogDays: 0 };
  }, [pendingByMonth, calData.curMonth]);

  const pickedStats = useMemo(() => {
    const set = new Set(pickedDates);
    const chosen = modalPoolDays.filter((d) => set.has(d.date));
    return {
      count: chosen.length,
      dogDays: chosen.reduce((s, d) => s + (backfillForce && isTestModel ? d.dogs.length : Math.max(0, d.dogs.length - d.cached_dogs)), 0),
      dates: chosen.map((d) => d.date),
    };
  }, [pickedDates, modalPoolDays, backfillForce, isTestModel]);

  const openBackfillModal = () => {
    const defDates =
      curMonthPending.days.length > 0
        ? curMonthPending.days.map((d) => d.date)
        : pendingSummary.days.map((d) => d.date);
    setPickedDates(defDates);
    setBackfillModalOpen(true);
  };

  return (
    <div style={{ margin: "-14px -14px", height: "calc(100vh - 86px)", display: "flex", flexDirection: "column", gap: 8, overflow: "hidden" }}>
      {/* 顶部统一导航与全局控制栏（一级导航：4个独立视图互不干扰） */}
      <div
        style={{
          flex: "none",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
          padding: "6px 12px",
          borderRadius: 8,
          background: token.colorBgContainer,
          border: `1px solid ${token.colorBorderSecondary}`,
        }}
      >
        <Space size={8} wrap align="center">
          <Text strong style={{ fontSize: 14, whiteSpace: "nowrap" }}>App 交付</Text>
          <Segmented
            size="small"
            value={calMode === "all" ? "month" : calMode}
            onChange={(v) => {
              const nv = v as "month" | "accuracy" | "itch" | "care";
              calModeRef.current = nv;
              setCalMode(nv);
              if (nv !== "itch" && nv !== "care" && visibleDays.length > 0) {
                if (selectedDate) {
                  if (!data || data.date !== selectedDate) {
                    const target = visibleDays.find((x) => x.date === selectedDate);
                    if (target) pickDay(target);
                  }
                } else {
                  const fallback = visibleDays.find((x) => x.cached_dogs > 0) ?? visibleDays[visibleDays.length - 1];
                  if (fallback) pickDay(fallback);
                }
              }
            }}
            options={[
              { label: "日历复核", value: "month" },
              { label: "准确率", value: "accuracy" },
              { label: "瘙痒分析", value: "itch" },
              { label: "日常护理", value: "care" },
            ]}
          />
          <Tooltip
            title={
              isTestModel
                ? "测试隔离模式：推理结果按测试模型名独立缓存，绝不覆盖正式交付 (v11_micro_kd61_b045) 数据"
                : "正式交付模式：端侧板端现网模型 (v11_micro_kd61_b045)"
            }
          >
            <Tag color={isTestModel ? "orange" : "green"} style={{ margin: 0, cursor: "help" }}>
              {isTestModel ? "测试" : "正式"}
            </Tag>
          </Tooltip>
          <Select
            size="small"
            style={{ width: 320 }}
              popupMatchSelectWidth={false}
              value={edgeModel}
              onChange={(v) => {
                setEdgeModel(v);
                setData(null);
                setCmpOpen({});
                setCmpProdDog({});
                void loadDays(true, v);
              }}
              options={[
                {
                  label: "🔒 正式交付（已锁缓存，勿覆盖）",
                  options: [
                    { value: "v11_micro_kd61_b045", label: "🔒 正式 · 端侧 v11_micro_kd61_b045（3轴 25Hz · 板端现网，交付用）" },
                  ],
                },
                {
                  label: "🧪 测试候选（已精简，仅保留最新 13 套盲测 SSL-v5 主力）",
                  options: [
                    {
                      value: "srv:edge_m2m_16s_3ax_mlgate_d48@viterbi_strict",
                      label: "⚡ 端侧级联 · LightGBM(15树·3.2KB)+SSL-v5-d48（3轴 50Hz · 47KB · 12h活动: 常规0.13~0.39 / 重度≤0.9mAh）",
                      desc: "LightGBM回归浅树哨兵(15棵树×深度4·345节点·44维时频特征·0.64s步长) + SSL-v5-d48 按需唤醒：盲测77.2%/73.7%(#33行走0/100)。12h活动实测：常规犬0.13~0.39mAh/天，重度抓挠极值犬(27m/228次) 0.35~0.90mAh/天！",
                    },
                    {
                      value: "srv:edge_m2m_16s_3ax_mlgate_d32@viterbi_strict",
                      label: "⚡ 端侧极小级联 · LightGBM(15树·3.2KB)+SSL-v5-d32（3轴 50Hz · 25.4KB · 12h活动: 常规0.08~0.21 / 重度≤0.35mAh）",
                      desc: "LightGBM回归浅树哨兵(15棵树×深度4·345节点·thr=0.10) + SSL-v5-d32：主盲测77.0%/73.0%(TP=212/212 0掉召回)。12h活动实测：常规犬0.08~0.21mAh/天，重度抓挠极值犬(27m/228次) 仅0.17~0.35mAh/天！",
                    },
                    {
                      value: "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict",
                      label: "👑 端侧主力 · SSL-v5-d48（3轴 50Hz · 39.7KB · 0陀螺仪 · 行走误报0/100）",
                      desc: "13套盲测(814 CSV)零泄漏SSL-v5+快步小跑抑制+低谷切分：主盲测78.3%/73.7%(#23小狗86.3% #24大狗74.4%)，9套防误报集97→76(#33行走16→0/100、#35静止0/80、#36快步扒笼8→1/71)，12-19端侧误报拦14/15！",
                    },
                    {
                      value: "srv:edge_m2m_16s_3ax_ssl_d32@viterbi_strict",
                      label: "🚀 端侧极小 · SSL-v5-d32（3轴 50Hz · 20.6KB · 0陀螺仪 · 9套防误报72/746）",
                      desc: "仅20.6KB int8 / 9KB RAM / 0陀螺仪！13套零泄漏SSL-v5主盲测76.6%/72.3%(#23=84.7%)，9套防误报集仅72/746(#33行走0/100、#34舔啃1/80、#35静止0/80、#36快步扒笼1/71)，12-19端侧误报拦14/15！",
                    },
                    {
                      value: "srv:srv_m2m_16s_6ax_mstcnpp@viterbi_strict",
                      label: "🏆 服务端单模 · SSL-v5-MSTCN++（6轴 50Hz · 盲测85.2%/81.0% · 行走误报1/100）",
                      desc: "13套盲测零泄漏SSL-v5单模：主盲测跃升至85.2%/81.0%(+1.1pp, TP 236→244不掉反涨, FP仅26! #24中大犬84.4%)，#33行走18→1/100、#34舔啃0/80、#35静止0/80、#36快步扒笼0/71，12-19行走误报8/8全灭！",
                    },
                    {
                      value: "srv:srv_m2m_16s_6ax_ens@viterbi_strict",
                      label: "👑 服务端融合 · SSL-v5-Ens4（6轴 50Hz · 四模融合 · 84.9%/81.1%新高 · 快步扒笼0/71）",
                      desc: "13套盲测(814 CSV)零泄漏四模融合SSL-v5：IoU≥0.5刷新历史最高81.1%(F1=84.9%, TP=245, FP=29)，9套防误报集降至72/746(#33行走18→1/100、#34舔啃0/80、#35静止0/80、#36快步扒笼0/71)，12-19行走误报100%清零+长段粘连精准切分！",
                    },
                  ],
                },
              ]}
            />
        </Space>
        <Space size={6} wrap align="center">
            <Segmented size="small" value={siteFilter} onChange={(v) => handleSiteChange(String(v))} options={siteOptions} />
            {autoDaily?.running && (
              <Tooltip
                title={
                  <div style={{ width: 260, fontSize: 12 }}>
                    <div>后台自动跑全部模型（{autoDaily.target_date || autoDaily.default_target_date}）</div>
                    <div style={{ opacity: 0.8 }}>{autoDaily.current_detail}</div>
                    <Progress size="small" percent={Math.round((autoDaily.done_models / Math.max(1, autoDaily.total_models)) * 100)} status="active" />
                  </div>
                }
              >
                <Tag color="processing" style={{ margin: 0, cursor: "default" }}>
                  全模型 {autoDaily.done_models}/{autoDaily.total_models}
                </Tag>
              </Tooltip>
            )}
            {batchStatus?.running && (
              <Tooltip
                title={
                  <div style={{ width: 260, fontSize: 12 }}>
                    <div>{batchStatus.current || "批量补增中"}</div>
                    <Progress size="small" percent={batchStatus.total > 0 ? Math.round((batchStatus.done / batchStatus.total) * 100) : 0} status="active" />
                  </div>
                }
              >
                <Tag color="processing" style={{ margin: 0, cursor: "default" }}>
                  补增 {batchStatus.done}/{batchStatus.total}
                </Tag>
              </Tooltip>
            )}
            {!batchStatus?.running && !autoDaily?.running && pendingSummary.days.length > 0 && (
              <Popover
                trigger="hover"
                placement="bottomRight"
                content={
                  <Space direction="vertical" size={8} style={{ maxWidth: 320 }}>
                    <Text style={{ fontSize: 12 }}>
                      {pendingSummary.days.length} 天共 {pendingSummary.dogDays} 只狗次有新数据（{pendingSummary.label}），已缓存的狗自动跳过
                    </Text>
                    <Space size={6} wrap>
                      {curMonthPending.days.length > 0 && (
                        <Button
                          size="small"
                          type="primary"
                          icon={<ThunderboltOutlined />}
                          onClick={() => void startBatchGenerate(undefined, undefined, curMonthPending.days.map((d) => d.date))}
                        >
                          补本月 {curMonthPending.days.length} 天
                        </Button>
                      )}
                      <Button size="small" onClick={openBackfillModal}>勾选日期补增</Button>
                    </Space>
                  </Space>
                }
              >
                <Tag color="gold" style={{ margin: 0, cursor: "pointer" }}>
                  可补增 {pendingSummary.days.length} 天
                </Tag>
              </Popover>
            )}
            <Badge dot={!!(autoDaily?.running || batchStatus?.running)} offset={[-2, 2]}>
              <Button
                size="small"
                icon={<SettingOutlined />}
                onClick={() => setToolsDrawerOpen(true)}
              >
                工具与批量
              </Button>
            </Badge>
            <Tooltip title="刷新日期列表">
              <Button size="small" icon={<ReloadOutlined />} loading={loadingDays} onClick={() => void loadDays(false)} />
            </Tooltip>
        </Space>
      </div>

      {/* 二级工作区：瘙痒分析 / 准确率 / 日历复核 各自独立，绝不混叠 */}
      <div
        style={{
          flex: (calMode === "itch" || calMode === "care" || calMode === "accuracy" || !data) ? 1 : "none",
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          padding: "8px 12px",
          borderRadius: 8,
          background: token.colorBgContainer,
          border: `1px solid ${token.colorBorderSecondary}`,
          overflow: (calMode === "itch" || calMode === "care" || calMode === "accuracy") ? "hidden" : "visible",
        }}
      >
        <div style={{ display: (calMode === "itch" || calMode === "care" || calMode === "accuracy") ? "none" : "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: (calMode === "month" && !!data && !calExpanded) ? 0 : 6 }}>
          <Space size={6} wrap>
            {(calMode === "month" || calMode === "all") && calData.months.length > 0 && (() => {
              const mIdx = calData.months.indexOf(calData.curMonth);
              return (
                <>
                  <Button
                    size="small"
                    disabled={calMode === "all" || mIdx <= 0}
                    onClick={() => {
                      calModeRef.current = "month";
                      setCalMode("month");
                      setActiveMonth(calData.months[mIdx - 1]);
                    }}
                  >
                    ‹
                  </Button>
                  {calData.months.map((m) => (
                    <Button
                      key={m}
                      size="small"
                      type={calMode === "month" && m === calData.curMonth ? "primary" : "default"}
                      onClick={() => {
                        calModeRef.current = "month";
                        setCalMode("month");
                        setActiveMonth(m);
                      }}
                    >
                      {m}
                    </Button>
                  ))}
                  <Button
                    size="small"
                    disabled={calMode === "all" || mIdx < 0 || mIdx >= calData.months.length - 1}
                    onClick={() => {
                      calModeRef.current = "month";
                      setCalMode("month");
                      setActiveMonth(calData.months[mIdx + 1]);
                    }}
                  >
                    ›
                  </Button>
                  <Button
                    size="small"
                    type={calMode === "all" ? "primary" : "default"}
                    onClick={() => {
                      const next = calMode === "all" ? "month" : "all";
                      calModeRef.current = next;
                      setCalMode(next);
                    }}
                  >
                    全部 ({visibleDays.length}天)
                  </Button>
                  {calMode === "month" && !!data && (
                    <Button
                      size="small"
                      type="text"
                      style={{ fontSize: 12, padding: "0 6px" }}
                      onClick={() => setCalExpanded((v) => !v)}
                    >
                      {calExpanded ? "收起月历 ▲" : "展开月历 ▼"}
                    </Button>
                  )}
                </>
              );
            })()}
            {calMode === "accuracy" && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                准确率 = 真抓挠 ÷ (真抓挠 + 误报)，不含「不确定」片段；点击任意日期行可跳转查看明细
              </Text>
            )}
            {calMode === "itch" && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                基于全部已缓存日期汇总每犬每日抓挠次数、时长、频次与个体/群体基线（点击数据点或「看明细」可跳回当日视频）
              </Text>
            )}
          </Space>
          <Space size={8} wrap style={{ fontSize: 12 }}>
            <Tooltip
              title={
                <div style={{ fontSize: 12, lineHeight: 1.9 }}>
                  <div><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 2, background: "rgba(82,196,26,0.35)", border: "1px solid #52c41a", marginRight: 6 }} />全部已推理</div>
                  <div><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 2, background: "rgba(250,173,20,0.32)", border: "1px solid #faad14", marginRight: 6 }} />部分已推理</div>
                  <div><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 2, background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.15)", marginRight: 6 }} />待推理</div>
                  <div>🏅 全确认 = 当前所选类别片段已全部人工核对</div>
                  <div>悬停日期格可看复核进度与各模型待核明细</div>
                </div>
              }
            >
              <Text type="secondary" style={{ fontSize: 12, cursor: "help" }}>图例 ⓘ</Text>
            </Tooltip>
            {(() => {
              const clsLbl = clsFilter === -1 ? "全部" : clsFilter === 3 ? "抓挠" : clsFilter === 2 ? "活动" : clsFilter === 1 ? "静止" : clsFilter === SLEEP_FILTER ? "睡眠" : clsFilter === 0 ? "未佩戴" : "无数据";
              const clsKey = clsFilter === -1 ? "all" : clsFilter === SLEEP_FILTER ? "sleep" : clsFilter === NODATA_FILTER ? null : String(clsFilter);
              if (!clsKey) {
                return <Tag style={{ marginInlineEnd: 0, fontSize: 11.5 }}>无数据段（无需核对）</Tag>;
              }
              const targetDates = calMode === "month"
                ? calData.allDatesDesc.filter((dt) => dt.startsWith((calData.curMonth || "") + "-"))
                : calData.allDatesDesc;
              let pendingTot = 0;
              let pendingDays = 0;
              let allTot = 0;
              let revTot = 0;
              for (const dt of targetDates) {
                const c = calData.byDate.get(dt);
                if (!c) continue;
                const dObj = reviewsSummary.by_date?.[dt]?.dogs ?? {};
                let dRem = 0;
                for (const dg of c.dogs) {
                  let t = 0, r = 0;
                  const liveDog = data?.date === dt ? data.dogs.find((x) => `${x.site || data.site}::${x.dog_name}` === dg.key) : undefined;
                  if (liveDog) {
                    const evs = liveDog.events.filter((ev) => clsFilter === -1 ? true : clsFilter === SLEEP_FILTER ? !!ev.sleep : ev.class_id === clsFilter);
                    t = evs.length;
                    const dItems = dogReviewsMap.get(dg.key) ?? [];
                    for (const ev of evs) if (matchEventReview(ev, dItems)) r++;
                  } else {
                    const st = dObj[dg.key];
                    if (st) {
                      if (clsFilter === 3) {
                        t = st.total_scratches;
                        r = st.reviewed_scratches;
                      } else if (st.by_cls?.[clsKey]) {
                        [t, r] = st.by_cls[clsKey];
                      }
                    }
                  }
                  allTot += t;
                  revTot += r;
                  if (t > r) dRem += (t - r);
                }
                if (dRem > 0) { pendingTot += dRem; pendingDays++; }
              }
              if (clsFilter !== 3 && allTot === 0) {
                return (
                  <Tag style={{ marginInlineEnd: 0, fontSize: 11.5 }}>
                    当前范围无{clsLbl}片段
                  </Tag>
                );
              }
              if (pendingTot <= 0) return (
                <Tag color="success" style={{ marginInlineEnd: 0, fontSize: 11.5 }}>
                  当前范围全部{clsLbl}已核对{clsFilter !== 3 && allTot > 0 ? `（${allTot} 条）` : ""}
                </Tag>
              );
              return (
                <Tag color={clsFilter === 3 ? "volcano" : "warning"} style={{ marginInlineEnd: 0, fontSize: 11.5, fontWeight: 600 }}>
                  待核{clsLbl}：{pendingTot} 条（{pendingDays} 天{clsFilter !== 3 && revTot > 0 ? ` · 已核 ${revTot}` : ""}）
                </Tag>
              );
            })()}
          </Space>
        </div>

        {(() => {
          const renderTile = (dt: string | null, idx: number, showMonthPrefix: boolean, mini = false) => {
            if (!dt) {
              return mini ? null : <div key={`empty-${idx}`} style={{ height: 44, borderRadius: 6, background: "transparent" }} />;
            }
            const card = calData.byDate.get(dt);
            if (!card) {
              if (mini) return null;
              return (
                <div
                  key={dt}
                  style={{
                    height: 44,
                    borderRadius: 6,
                    padding: "5px 8px",
                    background: token.colorFillQuaternary,
                    opacity: 0.28,
                    fontSize: 12,
                    color: token.colorTextTertiary,
                  }}
                >
                  {dt.slice(8)}
                </div>
              );
            }
            const totalN = card.dogs.length;
            const cachedN = card.cached_dogs;
            const isAll = totalN > 0 && cachedN >= totalN;
            const isPartial = cachedN > 0 && cachedN < totalN;
            const isSel = curDay?.date === dt;

            // 计算该日（在当前场地筛选与当前所选行为类别范围内）的人工复核进度与确认标志
            const isScratchCal = clsFilter === 3;
            const calClsLbl = clsFilter === -1 ? "全部" : clsFilter === 3 ? "抓挠" : clsFilter === 2 ? "活动" : clsFilter === 1 ? "静止" : clsFilter === SLEEP_FILTER ? "睡眠" : clsFilter === 0 ? "未佩戴" : "无数据";
            const calClsKey = clsFilter === -1 ? "all" : clsFilter === SLEEP_FILTER ? "sleep" : clsFilter === NODATA_FILTER ? null : String(clsFilter);
            const dayRevObj = reviewsSummary.by_date?.[dt]?.dogs ?? {};
            let revDogsDone = 0;
            let revScDone = 0;
            let revScTot = 0;
            let revTrue = 0;
            let revFalse = 0;
            let revUnsure = 0;
            let hasAnyRev = false;
            let clsDayTot = 0;
            let clsDayRev = 0;
            const perDogClsPair: Record<string, [number, number]> = {};
            for (const dg of card.dogs) {
              const st = dayRevObj[dg.key];
              if (st) {
                revScTot += st.total_scratches;
                revScDone += st.reviewed_scratches;
                revTrue += st.true_scratches;
                revFalse += st.false_scratches;
                revUnsure += st.unsure_scratches ?? 0;
                if (st.done) revDogsDone++;
                if (st.reviewed_scratches > 0 || st.explicit_done) hasAnyRev = true;
              }
              if (!isScratchCal && calClsKey) {
                let dtot = 0, drev = 0;
                const liveDog = data?.date === dt ? data.dogs.find((x) => `${x.site || data.site}::${x.dog_name}` === dg.key) : undefined;
                if (liveDog) {
                  const evs = liveDog.events.filter((ev) => clsFilter === -1 ? true : clsFilter === SLEEP_FILTER ? !!ev.sleep : ev.class_id === clsFilter);
                  dtot = evs.length;
                  const dItems = dogReviewsMap.get(dg.key) ?? [];
                  for (const ev of evs) if (matchEventReview(ev, dItems)) drev++;
                } else if (st?.by_cls?.[calClsKey]) {
                  [dtot, drev] = st.by_cls[calClsKey];
                }
                perDogClsPair[dg.key] = [dtot, drev];
                clsDayTot += dtot;
                clsDayRev += drev;
              }
            }
            const clsDayPend = Math.max(0, clsDayTot - clsDayRev);
            const isScratchFullyConfirmed = isAll && totalN > 0 && (revDogsDone >= totalN || (revScTot > 0 && revScDone >= revScTot));
            const isAllScratchesConfirmed = isAll && revScTot > 0 && revScDone >= revScTot;
            const isClsFullyConfirmed = isAll && totalN > 0 && !!calClsKey && clsDayTot > 0 && clsDayPend === 0;
            const isDayFullyConfirmed = isScratchCal ? isScratchFullyConfirmed : isClsFullyConfirmed;

            const bg = isDayFullyConfirmed
              ? "rgba(82,196,26,0.30)"
              : isAll
                ? "rgba(82,196,26,0.16)"
                : isPartial
                  ? "rgba(250,173,20,0.20)"
                  : token.colorBgContainer;
            const borderColor = isSel
              ? token.colorPrimary
              : isDayFullyConfirmed
                ? "#73d13d"
                : isAll
                  ? "rgba(82,196,26,0.65)"
                  : isPartial
                    ? "#faad14"
                    : token.colorBorderSecondary;

            const _FALLBACK_SZ: Record<string, string> = {
              bibi: "小", 小满: "小",
              平安: "中", 久久: "中", 小白1: "中", 富贵: "中", 小黄: "中", 大黑: "中", lulu: "中",
              奥迪: "大", 小七: "大", 旺财1: "大", 小七1: "大", 巴利: "大",
            };
            const _szOf = (dn: string) => reviewsSummary.dog_sizes?.[dn] || _FALLBACK_SZ[dn] || "中";
            const _fmtAcc = (t: number, f: number) => (t + f > 0 ? `${((t / (t + f)) * 100).toFixed(1)}%` : "—");
            const _colAcc = (t: number, f: number) => {
              if (t + f === 0) return "#8c8c8c";
              const v = (t / (t + f)) * 100;
              return v >= 90 ? "#95de64" : v >= 80 ? "#ffd666" : "#ff7875";
            };
            let bT = 0, bF = 0, yT = 0, yF = 0, sT = 0, sF = 0, mT = 0, mF = 0;
            for (const dg of card.dogs) {
              const rs = dayRevObj[dg.key];
              if (!rs) continue;
              if (dg.site === "bolangwang") { bT += rs.true_scratches; bF += rs.false_scratches; }
              else if (dg.site === "yingpeng") { yT += rs.true_scratches; yF += rs.false_scratches; }
              if (_szOf(dg.dog_name) === "小") { sT += rs.true_scratches; sF += rs.false_scratches; }
              else { mT += rs.true_scratches; mF += rs.false_scratches; }
            }

            const tipLines = card.sites.map((st) => {
              const names = card.dogs
                .filter((dg) => dg.site === st)
                .map((dg) => {
                  if (!isScratchCal && calClsKey) {
                    const [dtot, drev] = perDogClsPair[dg.key] ?? [0, 0];
                    const mark = dtot > 0 && drev >= dtot ? "🏅" : drev > 0 ? `(${drev}/${dtot})` : dtot > 0 ? `(待${dtot})` : "(0)";
                    return `${dg.dog_name}${mark}`;
                  }
                  const rs = dayRevObj[dg.key];
                  const revMark = rs?.done ? "🏅" : (rs && rs.reviewed_scratches > 0 ? `(${rs.reviewed_scratches}/${rs.total_scratches})` : (dg.cached ? "✓" : ""));
                  const dAcc = rs && (rs.true_scratches + rs.false_scratches > 0)
                    ? ` ${Math.round((rs.true_scratches / (rs.true_scratches + rs.false_scratches)) * 100)}%`
                    : "";
                  return `${revMark}${dg.dog_name}${dAcc}`;
                })
                .join("、");
              const stName = st === "bolangwang" ? "佛山狗场-博朗旺" : (SITE_LABEL[st] ?? st);
              return `${stName}：${names}`;
            });

            return (
              <Tooltip
                key={dt}
                title={
                  <div style={{ fontSize: 12, lineHeight: 1.55 }}>
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>
                      {dt} · 共 {totalN} 只狗（已推理 {cachedN}/{totalN}）· {card.csv_count} 文件
                    </div>
                    {!isScratchCal && calClsKey && (
                      <div style={{ color: clsDayPend === 0 && clsDayTot > 0 ? "#95de64" : "#ffd591", fontWeight: 600, marginBottom: 3 }}>
                        当天「{calClsLbl}」进度：已核 {clsDayRev}/{clsDayTot} 条{clsDayPend > 0 ? `（待核 ${clsDayPend} 条）` : ""}
                      </div>
                    )}
                    {isScratchCal && hasAnyRev && (
                      <>
                        <div style={{ color: _colAcc(revTrue, revFalse), fontWeight: 600 }}>
                          当天准确率：{_fmtAcc(revTrue, revFalse)}（真 {revTrue} / 误 {revFalse}{revUnsure > 0 ? ` · 不确定 ${revUnsure}` : ""} · 已核 {revScDone}/{revScTot}）
                        </div>
                        <div style={{ fontSize: 11, marginBottom: 3 }}>
                          <span style={{ color: _colAcc(bT, bF) }}>博朗旺 {_fmtAcc(bT, bF)}</span>
                          <span style={{ color: "#8c8c8c" }}> | </span>
                          <span style={{ color: _colAcc(yT, yF) }}>影棚 {_fmtAcc(yT, yF)}</span>
                          <span style={{ color: "#8c8c8c" }}> | </span>
                          <span style={{ color: _colAcc(sT, sF) }}>小狗 {_fmtAcc(sT, sF)}</span>
                          <span style={{ color: "#8c8c8c" }}> | </span>
                          <span style={{ color: _colAcc(mT, mF) }}>中大狗 {_fmtAcc(mT, mF)}</span>
                        </div>
                      </>
                    )}
                    {tipLines.map((ln, i) => <div key={i}>{ln}</div>)}
                    {isAll && (() => {
                      const list = pendingByModel[dt] || [];
                      if (list.length === 0) {
                        return (
                          <div style={{ marginTop: 4, paddingTop: 4, borderTop: "1px solid rgba(255,255,255,0.16)", color: "#95de64" }}>
                            全部已推理模型均已核完 ✓
                          </div>
                        );
                      }
                      return (
                        <div style={{ marginTop: 4, paddingTop: 4, borderTop: "1px solid rgba(255,255,255,0.16)", color: "#ffd591" }}>
                          待核模型（{list.length}）：{list.map((m) => `${m.label}(剩${m.pending})`).join("、")}
                        </div>
                      );
                    })()}
                  </div>
                }
              >
                {mini ? (
                  <div
                    onClick={() => pickDay(card)}
                    style={{
                      cursor: "pointer",
                      height: 24,
                      minWidth: 28,
                      padding: "0 5px",
                      borderRadius: 4,
                      background: bg,
                      border: isSel ? `2px solid ${token.colorPrimary}` : `1px solid ${borderColor}`,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 3,
                      fontSize: 11.5,
                      fontWeight: isSel ? 700 : 500,
                    }}
                  >
                    <span>{dt.slice(8)}</span>
                    {!isDayFullyConfirmed && (isScratchCal ? revScTot > revScDone : clsDayPend > 0) && (
                      <span style={{ width: 5, height: 5, borderRadius: "50%", background: "#faad14", display: "inline-block" }} />
                    )}
                  </div>
                ) : (
                <div
                  onClick={() => pickDay(card)}
                  style={{
                    cursor: "pointer",
                    height: 44,
                    borderRadius: 6,
                    padding: "3px 8px",
                    background: bg,
                    border: isSel ? `2px solid ${borderColor}` : `1px solid ${borderColor}`,
                    boxShadow: isDayFullyConfirmed ? "inset 0 0 0 1px rgba(115,209,61,0.45)" : undefined,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    transition: "all 0.12s",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <Text strong style={{ fontSize: 12 }}>{showMonthPrefix ? dt.slice(5) : dt.slice(8)}</Text>
                    {isAll ? (
                      <span style={{ fontSize: 11, fontWeight: 600, color: "#52c41a" }}>✓ {cachedN}/{totalN}</span>
                    ) : isPartial ? (
                      <span style={{ fontSize: 11, fontWeight: 600, color: "#faad14" }}>{cachedN}/{totalN}</span>
                    ) : null}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                    <span style={{ fontSize: 11, color: token.colorTextSecondary }}>{totalN} 只狗</span>
                    {isScratchCal ? (
                      isDayFullyConfirmed ? (
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: "#fff", background: "#389e0d", padding: "0 5px", borderRadius: 3, lineHeight: "16px" }}>
                          🏅全确认
                        </span>
                      ) : isAllScratchesConfirmed ? (
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: "#b7eb8f", background: "rgba(56,158,13,0.45)", border: "1px solid #52c41a", padding: "0 4px", borderRadius: 3, lineHeight: "15px" }}>
                          ✓抓挠全核
                        </span>
                      ) : hasAnyRev ? (
                        <span style={{ fontSize: 10.5, fontWeight: 600, color: "#ffd666", background: "rgba(250,173,20,0.22)", border: "1px solid rgba(250,173,20,0.55)", padding: "0 4px", borderRadius: 3, lineHeight: "15px" }}>
                          已核{revScDone}/{revScTot || totalN}
                        </span>
                      ) : revScTot > 0 ? (
                        <span style={{ fontSize: 10.5, fontWeight: 600, color: "#ffbb96", background: "rgba(250,84,28,0.16)", border: "1px solid rgba(250,84,28,0.45)", padding: "0 4px", borderRadius: 3, lineHeight: "15px" }}>
                          待核{revScTot}条
                        </span>
                      ) : null
                    ) : !calClsKey || cachedN === 0 ? null : clsDayTot === 0 ? (
                      <span style={{ fontSize: 10.5, color: token.colorTextTertiary, background: "rgba(140,140,140,0.15)", padding: "0 5px", borderRadius: 3, lineHeight: "15px" }}>
                        {calClsLbl}0
                      </span>
                    ) : isClsFullyConfirmed ? (
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: "#fff", background: "#389e0d", padding: "0 5px", borderRadius: 3, lineHeight: "16px" }}>
                        🏅{calClsLbl}全核
                      </span>
                    ) : clsDayRev > 0 ? (
                      <span style={{ fontSize: 10.5, fontWeight: 600, color: "#ffd666", background: "rgba(250,173,20,0.22)", border: "1px solid rgba(250,173,20,0.55)", padding: "0 4px", borderRadius: 3, lineHeight: "15px" }}>
                        已核{clsDayRev}/{clsDayTot}
                      </span>
                    ) : (
                      <span style={{ fontSize: 10.5, fontWeight: 600, color: "#ffd591", background: "rgba(250,140,22,0.18)", border: "1px solid rgba(250,140,22,0.48)", padding: "0 4px", borderRadius: 3, lineHeight: "15px" }}>
                        待核{clsDayPend}
                      </span>
                    )}
                  </div>
                </div>
                )}
              </Tooltip>
            );
          };

          if (calMode === "care") {
            return (
              <CareAnalyticsPanel
                model={edgeModel}
                siteFilter={siteFilter}
                selectedDogKey={activeDog}
                categoryProp={careCategory}
                engineProp={careEngine}
                refreshSeq={analyticsRefreshSeq}
                onSelectDog={(dk) => setActiveDog(dk)}
                onChangeCategory={(c) => setCareCategory(c)}
                onChangeEngine={(eg) => setCareEngine(eg)}
                onPreviewClip={(dt, dogKey, opts) => {
                  void openClipFromCare(dt, dogKey, opts);
                }}
                onJumpDayDog={(dt, dogKey) => {
                  const card = calData.byDate.get(dt);
                  calModeRef.current = "month";
                  setCalMode("month");
                  setActiveMonth(dt.slice(0, 7));
                  if (card) pickDay(card);
                  window.setTimeout(() => setActiveDog(dogKey), 0);
                }}
              />
            );
          }
          if (calMode === "itch") {
            return (
              <ItchAnalyticsPanel
                model={edgeModel}
                siteFilter={siteFilter}
                selectedDogKey={activeDog}
                selectedDateKey={selectedDate}
                metricProp={itchMetric}
                barScopeProp={itchBarScope}
                linesProp={itchLines}
                refreshSeq={analyticsRefreshSeq}
                onSelectDog={(dk) => setActiveDog(dk)}
                onSelectDate={(dt) => { setSelectedDate(dt); if (dt) setActiveMonth(dt.slice(0, 7)); }}
                onChangeMetric={(m) => setItchMetric(m)}
                onChangeBarScope={(sc) => setItchBarScope(sc)}
                onChangeLines={(ln) => setItchLines(ln)}
                onPreviewClip={(dt, dogKey, opts) => {
                  void openClipFromItch(dt, dogKey, opts);
                }}
                onJumpDayDog={(dt, dogKey) => {
                  const card = calData.byDate.get(dt);
                  setCalMode("month");
                  setActiveMonth(dt.slice(0, 7));
                  if (card) pickDay(card);
                  window.setTimeout(() => setActiveDog(dogKey), 0);
                }}
              />
            );
          }
          if (calMode === "accuracy") {
            const FALLBACK_SIZE: Record<string, string> = {
              bibi: "小", 小满: "小",
              平安: "中", 久久: "中", 小白1: "中", 富贵: "中", 小黄: "中", 大黑: "中", lulu: "中",
              奥迪: "大", 小七: "大", 旺财1: "大", 小七1: "大", 巴利: "大",
            };
            const sizeOf = (dn: string) => reviewsSummary.dog_sizes?.[dn] || FALLBACK_SIZE[dn] || "中";
            type Acc = { t: number; f: number; u: number; rev: number; tot: number; dogs: number; dogsDone: number };
            const mk = (): Acc => ({ t: 0, f: 0, u: 0, rev: 0, tot: 0, dogs: 0, dogsDone: 0 });
            const add = (a: Acc, st: { true_scratches?: number; false_scratches?: number; unsure_scratches?: number; reviewed_scratches?: number; total_scratches?: number; done?: boolean }) => {
              a.t += st.true_scratches || 0;
              a.f += st.false_scratches || 0;
              a.u += st.unsure_scratches || 0;
              a.rev += st.reviewed_scratches || 0;
              a.tot += st.total_scratches || 0;
              a.dogs += 1;
              if (st.done) a.dogsDone += 1;
            };
            const pctStr = (a: Acc) => {
              const denom = a.t + a.f;
              return denom > 0 ? `${((a.t / denom) * 100).toFixed(1)}%` : "—";
            };
            const pctNum = (a: Acc) => {
              const denom = a.t + a.f;
              return denom > 0 ? (a.t / denom) * 100 : null;
            };
            const pctColor = (v: number | null) =>
              v == null ? token.colorTextTertiary : v >= 90 ? "#52c41a" : v >= 80 ? "#faad14" : "#ff4d4f";

            const gAll = mk(), gBlw = mk(), gYp = mk(), gSmall = mk(), gMidLarge = mk(), gMid = mk(), gLarge = mk();
            const dayRows: {
              date: string; all: Acc; blw: Acc; yp: Acc; small: Acc; midLarge: Acc;
            }[] = [];

            const revDates = Object.keys(reviewsSummary.by_date || {}).sort((a, b) => (a < b ? 1 : -1));
            for (const dt of revDates) {
              const dogsObj = reviewsSummary.by_date[dt]?.dogs || {};
              const dAll = mk(), dBlw = mk(), dYp = mk(), dSmall = mk(), dMidLarge = mk();
              for (const st of Object.values(dogsObj)) {
                if (siteFilter !== "__all" && st.site !== siteFilter) continue;
                if ((st.reviewed_scratches || 0) === 0 && (st.total_scratches || 0) === 0 && !st.done) continue;
                add(dAll, st);
                add(gAll, st);
                if (st.site === "bolangwang") { add(dBlw, st); add(gBlw, st); }
                else if (st.site === "yingpeng") { add(dYp, st); add(gYp, st); }
                const sz = sizeOf(st.dog_name);
                if (sz === "小") { add(dSmall, st); add(gSmall, st); }
                else {
                  add(dMidLarge, st); add(gMidLarge, st);
                  if (sz === "中") add(gMid, st);
                  else add(gLarge, st);
                }
              }
              if (dAll.rev > 0 || dAll.dogsDone > 0) {
                dayRows.push({ date: dt, all: dAll, blw: dBlw, yp: dYp, small: dSmall, midLarge: dMidLarge });
              }
            }

            const renderCell = (a: Acc, compact = false) => {
              const v = pctNum(a);
              if (a.t + a.f === 0) {
                return a.u > 0
                  ? <span style={{ fontSize: 11, color: token.colorTextTertiary }}>全不确定 ({a.u})</span>
                  : <span style={{ fontSize: 11, color: token.colorTextTertiary }}>—</span>;
              }
              return (
                <div style={{ lineHeight: 1.25 }}>
                  <span style={{ fontWeight: 700, fontSize: compact ? 13 : 14, color: pctColor(v) }}>{pctStr(a)}</span>
                  <div style={{ fontSize: 11, color: token.colorTextSecondary }}>
                    真 {a.t} / 误 {a.f}{a.u > 0 ? ` · 不确定 ${a.u}` : ""}
                  </div>
                </div>
              );
            };

            const cardBox = (title: string, a: Acc, extra?: string) => (
              <div style={{
                padding: "10px 12px",
                borderRadius: 8,
                border: `1px solid ${token.colorBorderSecondary}`,
                background: "rgba(255,255,255,0.02)",
                flex: "1 1 180px",
                minWidth: 165,
              }}>
                <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 4 }}>{title}</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: pctColor(pctNum(a)), lineHeight: 1.2 }}>
                  {pctStr(a)}
                </div>
                <div style={{ fontSize: 11, color: token.colorTextSecondary, marginTop: 4 }}>
                  真 {a.t} / 误 {a.f}（共 {a.t + a.f}）{a.u > 0 ? ` · 不确定 ${a.u}` : ""}
                </div>
                {extra && <div style={{ fontSize: 11, color: token.colorTextTertiary, marginTop: 2 }}>{extra}</div>}
              </div>
            );

            return (
              <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
                <div style={{ flex: "none", display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                  {cardBox("整体准确率", gAll, `已核对 ${dayRows.length} 天 · 完成 ${gAll.dogsDone}/${gAll.dogs} 狗次`)}
                  {cardBox("佛山狗场-博朗旺", gBlw, "含奥迪 / 小七 / 小黄 / 大黑 / 平安 / 富贵 / 旺财1 / 小白1")}
                  {cardBox("公司影棚", gYp, "含 bibi / 巴利 / lulu / 小满")}
                  {cardBox("小型犬（小）", gSmall, "bibi / 小满")}
                  {cardBox("中大型犬（中 / 大）", gMidLarge, `中 ${pctStr(gMid)} (${gMid.t}/${gMid.t + gMid.f}) · 大 ${pctStr(gLarge)} (${gLarge.t}/${gLarge.t + gLarge.f})`)}
                </div>
                {dayRows.length === 0 ? (
                  <div style={{ padding: "24px 0", textAlign: "center", color: token.colorTextSecondary }}>
                    当前模型下暂无人工复核记录
                  </div>
                ) : (
                  <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
                  <Table
                    size="small"
                    sticky
                    rowKey="date"
                    pagination={false}
                    scroll={{ x: 760 }}
                    dataSource={dayRows}
                    columns={[
                      {
                        title: "日期",
                        dataIndex: "date",
                        width: 110,
                        render: (dt: string) => (
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, fontWeight: 600 }}
                            onClick={() => {
                              const card = calData.byDate.get(dt);
                              setCalMode("month");
                              setActiveMonth(dt.slice(0, 7));
                              if (card) pickDay(card);
                            }}
                          >
                            {dt}
                          </Button>
                        ),
                      },
                      {
                        title: "核对进度",
                        key: "prog",
                        width: 110,
                        render: (_: unknown, r) => (
                          <span style={{ fontSize: 12 }}>
                            {r.all.rev}/{r.all.tot} 条
                            <div style={{ fontSize: 11, color: token.colorTextTertiary }}>{r.all.dogsDone}/{r.all.dogs} 狗完成</div>
                          </span>
                        ),
                      },
                      { title: "当天整体", key: "all", width: 140, render: (_: unknown, r) => renderCell(r.all) },
                      { title: "佛山狗场-博朗旺", key: "blw", width: 150, render: (_: unknown, r) => renderCell(r.blw, true) },
                      { title: "影棚", key: "yp", width: 140, render: (_: unknown, r) => renderCell(r.yp, true) },
                      { title: "小型犬", key: "sm", width: 135, render: (_: unknown, r) => renderCell(r.small, true) },
                      { title: "中大狗", key: "ml", width: 135, render: (_: unknown, r) => renderCell(r.midLarge, true) },
                    ]}
                  />
                  </div>
                )}
              </div>
            );
          }

          if (calMode === "month") {
            if (!!data && !calExpanded) {
              const monthDays = calData.monthGrid.filter((x): x is string => typeof x === "string" && calData.byDate.has(x));
              return (
                <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
                  {monthDays.map((dt, idx) => renderTile(dt, idx, false, true))}
                </div>
              );
            }
            return (
              <div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, marginBottom: 3 }}>
                  {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((w) => (
                    <div key={w} style={{ textAlign: "center", fontSize: 11, color: token.colorTextTertiary }}>{w}</div>
                  ))}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4 }}>
                  {calData.monthGrid.map((dt, idx) => renderTile(dt, idx, false))}
                </div>
              </div>
            );
          }

          return (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))",
                gap: 6,
                maxHeight: 240,
                overflowY: "auto",
                padding: 2,
              }}
            >
              {calData.allDatesDesc.map((dt, idx) => renderTile(dt, idx, true))}
            </div>
          );
        })()}
      </div>

      {/* 3. 当日复核工作台（仅在日历/全部模式下展示，一屏自适应内部滚动） */}
      {calMode !== "itch" && calMode !== "care" && calMode !== "accuracy" && (!data ? (
        <div style={{ marginTop: 8, textAlign: "center", padding: "10px 0", fontSize: 12, opacity: 0.55 }}>
          点击日历任意日期开始复核
        </div>
      ) : (
        <>
          {/* 单狗切换栏：想看哪只点哪只，一次只展示一只狗，每只狗带复核进度与完全确认标志 */}
          {(() => {
            const isScratchMode = clsFilter === 3;
            const clsNameOf = (c: number) =>
              c === -1 ? "全部" : c === 3 ? "抓挠" : c === 2 ? "活动" : c === 1 ? "静止" : c === SLEEP_FILTER ? "睡眠" : c === 0 ? "未佩戴" : "无数据";
            const activeClsName = clsNameOf(clsFilter);
            const perDogStats = data.dogs.map((d) => {
              const stat = getDogReviewStat(d, data.site);
              const clsEvs = clsFilter === NODATA_FILTER
                ? []
                : d.events.filter((ev) =>
                    clsFilter === -1
                      ? true
                      : clsFilter === SLEEP_FILTER
                        ? !!ev.sleep
                        : ev.class_id === clsFilter,
                  );
              const dRevItems = dogReviewsMap.get(stat.dKey) ?? [];
              let clsRev = 0;
              for (const ev of clsEvs) {
                if (matchEventReview(ev, dRevItems)) clsRev++;
              }
              return { dog: d, stat, clsTotal: clsEvs.length, clsRev, clsPending: Math.max(0, clsEvs.length - clsRev) };
            });
            const totDogs = perDogStats.length;
            const doneDogs = perDogStats.filter((x) => x.stat.done || x.stat.totalScratches === 0).length;
            const totSc = perDogStats.reduce((s, x) => s + x.stat.totalScratches, 0);
            const revSc = perDogStats.reduce((s, x) => s + x.stat.reviewedScratches, 0);
            const trueSc = perDogStats.reduce((s, x) => s + x.stat.trueScratches, 0);
            const falseSc = perDogStats.reduce((s, x) => s + x.stat.falseScratches, 0);
            const unsureSc = perDogStats.reduce((s, x) => s + x.stat.unsureScratches, 0);
            const allDayConfirmed = totDogs > 0 && doneDogs >= totDogs;
            const totClsAll = perDogStats.reduce((s, x) => s + x.clsTotal, 0);
            const totClsRev = perDogStats.reduce((s, x) => s + x.clsRev, 0);
            const totClsPending = Math.max(0, totClsAll - totClsRev);
            const renderDogBtn = ({ dog: d, stat, clsTotal, clsRev, clsPending }: typeof perDogStats[number]) => {
              const dKey = stat.dKey;
              const isAct = dKey === (activeDog || `${data.dogs[0]?.site || data.site}::${data.dogs[0]?.dog_name}`);
              const cage = bolangwangCageNum(d.site || data.site, d.source_imus);
              const clsDone = isScratchMode ? stat.done : (clsTotal > 0 && clsPending === 0);
              return (
                <Tooltip
                  key={dKey}
                  title={
                    isScratchMode
                      ? stat.done
                        ? `✅ 已完全确认：抓挠 ${stat.reviewedScratches}/${stat.totalScratches}（真抓挠 ${stat.trueScratches} · 非抓挠 ${stat.falseScratches}${stat.unsureScratches > 0 ? ` · 不确定 ${stat.unsureScratches}` : ""}）`
                        : `抓挠待确认 ${Math.max(0, stat.totalScratches - stat.reviewedScratches)} 条（已核 ${stat.reviewedScratches}/${stat.totalScratches}）`
                      : `${activeClsName} 共 ${clsTotal} 条 · 已核 ${clsRev} · 待核 ${clsPending}`
                  }
                >
                  <Button
                    size="small"
                    type={isAct ? "primary" : "default"}
                    style={!isAct && clsDone ? { borderColor: "#52c41a", background: "rgba(82,196,26,0.10)" } : undefined}
                    onClick={() => setActiveDog(dKey)}
                  >
                    <Space size={4}>
                      <SitePill site={d.site || data.site} />
                      {cage !== null && <span style={{ fontSize: 11, opacity: 0.85 }}>cam{cage}</span>}
                      <span>{d.dog_name}</span>
                      {isScratchMode ? (
                        <>
                          <span style={{ fontSize: 11, opacity: 0.85 }}>抓挠 {d.summary.scratch_count}次</span>
                          {stat.done ? (
                            <span style={{ fontSize: 10.5, fontWeight: 700, color: isAct ? "#d9f7be" : "#52c41a", marginLeft: 2 }}>
                              ✓全确认
                            </span>
                          ) : stat.reviewedScratches > 0 ? (
                            <span style={{ fontSize: 10.5, fontWeight: 600, color: "#ffd666", marginLeft: 2 }}>
                              ({stat.reviewedScratches}/{stat.totalScratches})
                            </span>
                          ) : stat.totalScratches > 0 ? (
                            <span style={{ fontSize: 10, opacity: 0.65, marginLeft: 1 }}>⏳</span>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <span style={{ fontSize: 11, opacity: 0.85 }}>{activeClsName} {clsTotal}</span>
                          {clsDone ? (
                            <span style={{ fontSize: 10.5, fontWeight: 700, color: isAct ? "#d9f7be" : "#52c41a", marginLeft: 2 }}>
                              ✓已核
                            </span>
                          ) : clsPending > 0 ? (
                            <span style={{ fontSize: 10.5, fontWeight: 600, color: isAct ? "#fff1b8" : "#faad14", marginLeft: 1 }}>
                              待{clsPending}
                            </span>
                          ) : null}
                        </>
                      )}
                    </Space>
                  </Button>
                </Tooltip>
              );
            };
            const blwDogs = perDogStats.filter((x) => (x.dog.site || data.site) === "bolangwang");
            const ypDogs = perDogStats.filter((x) => (x.dog.site || data.site) === "yingpeng");
            const otherDogs = perDogStats.filter((x) => {
              const s = x.dog.site || data.site;
              return s !== "bolangwang" && s !== "yingpeng";
            });
            const daySummaryBadge = isScratchMode ? (
              allDayConfirmed ? (
                <Tag color="success" style={{ margin: 0, fontWeight: 600, fontSize: 11.5 }}>
                  🏅 {data.date.slice(5)} 已全确认（真 {trueSc} · 非 {falseSc}{unsureSc > 0 ? ` · ?${unsureSc}` : ""}）
                </Tag>
              ) : (
                <Tag color="warning" style={{ margin: 0, fontSize: 11.5 }}>
                  {data.date.slice(5)} 抓挠已核 {revSc}/{totSc} 条 · 确认 {doneDogs}/{totDogs} 犬
                </Tag>
              )
            ) : clsFilter === NODATA_FILTER ? (
              <Tag style={{ margin: 0, fontSize: 11.5 }}>{data.date.slice(5)} 无数据段无需复核</Tag>
            ) : totClsPending === 0 && totClsAll > 0 ? (
              <Tag color="success" style={{ margin: 0, fontWeight: 600, fontSize: 11.5 }}>
                ✓ {data.date.slice(5)} {activeClsName}已核完（{totClsRev}/{totClsAll}）
              </Tag>
            ) : (
              <Tag color="warning" style={{ margin: 0, fontSize: 11.5 }}>
                {data.date.slice(5)} {activeClsName}待核 {totClsPending} 条（已核 {totClsRev}/{totClsAll}）
              </Tag>
            );
            return (
              <div
                style={{
                  flex: "none",
                  padding: "6px 10px",
                  borderRadius: 8,
                  background: token.colorBgContainer,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                }}
              >
                {blwDogs.length > 0 ? (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Space size={5} wrap align="center">
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: "#69b1ff", borderLeft: "3px solid #1677ff", paddingLeft: 6, minWidth: 96, display: "inline-block" }}>
                        佛山狗场-博朗旺
                      </span>
                      {blwDogs.map(renderDogBtn)}
                    </Space>
                    {ypDogs.length === 0 && daySummaryBadge}
                  </div>
                ) : (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Space size={5} wrap align="center">
                      <Text strong style={{ fontSize: 12.5 }}>狗狗：</Text>
                      {perDogStats.map(renderDogBtn)}
                    </Space>
                    {daySummaryBadge}
                  </div>
                )}
                {blwDogs.length > 0 && ypDogs.length > 0 && (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Space size={5} wrap align="center">
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: "#b37feb", borderLeft: "3px solid #722ed1", paddingLeft: 6, minWidth: 96, display: "inline-block" }}>
                        影棚
                      </span>
                      {ypDogs.map(renderDogBtn)}
                      {otherDogs.map(renderDogBtn)}
                    </Space>
                    {daySummaryBadge}
                  </div>
                )}
              </div>
            );
          })()}

          {(() => {
            const dogFused = data.dogs.find((d) => `${d.site || data.site}::${d.dog_name}` === activeDog) ?? data.dogs[0];
            if (!dogFused) return null;
            const dKey = `${dogFused.site || data.site}::${dogFused.dog_name}`;
            // 视图：融合（默认，交付出去的就是这个）/ 只看某一个项圈（不融合、断档不补）
            const imuView = imuViewMap[dKey] ?? "";
            const one = imuView && imuView !== CMP_VIEW && dogFused.per_imu ? dogFused.per_imu[imuView] : undefined;
            const dog: DogDelivery = one ? { ...dogFused, ...one, source_imus: [imuView] } : dogFused;
            const cf = clsFilter;
            const md = minDurFilter[dKey] ?? 0;
            const counts = { 0: 0, 1: 0, 2: 0, 3: 0 } as Record<number, number>;
            for (const ev of dog.events) counts[ev.class_id] = (counts[ev.class_id] ?? 0) + 1;
            const sleepCnt = dog.events.filter((ev) => ev.sleep).length;
            // cf = SLEEP_FILTER：只看标了睡眠的休息段
            const [hFrom, hTo] = hourRange[dKey] ?? [0, 24];
            // 当天 0 点（北京时间）的 Unix 秒：片段 [start, end) 跟 [hFrom, hTo) 有重叠就留
            const day0 = Date.parse(`${data.date}T00:00:00+08:00`) / 1000;
            const inHours = (ev: DeliveryEvent) =>
              (hFrom === 0 && hTo === 24) ||
              (ev.start_ts < day0 + hTo * 3600 && ev.start_ts + ev.duration_s > day0 + hFrom * 3600);
            // 没采到数据的时间段（时段筛选范围内）
            const gapsInRange = gapEvents(dog.events, day0 + hFrom * 3600, day0 + hTo * 3600, imuView && imuView !== CMP_VIEW ? imuView : "")
              .filter((g) => g.duration_s >= md);
            const gapsAll = gapEvents(dog.events, day0, day0 + 86400, "");
            const curDogRevItems = dogReviewsMap.get(dKey) ?? [];
            const reviewOfEv = (ev: DeliveryEvent) => matchEventReview(ev, curDogRevItems);
            const curDogStat = getDogReviewStat(dog, data.site);
            const baseFiltered = cf === NODATA_FILTER
              ? gapsInRange
              : dog.events.filter((ev) => {
                  if (!(cf === -1 || (cf === SLEEP_FILTER ? !!ev.sleep : ev.class_id === cf)) || ev.duration_s < md || !inHours(ev)) return false;
                  if (!isSuper && curDay?.date && findHiddenMatch(curDay.date, dog.site || data.site || "", ev.start_ts, ev.duration_s)) return false;
                  return true;
                });
            const revCounts = (() => {
              const byV: Record<ReviewVerdict, number> = {
                scratch: 0, not_scratch: 0, rest: 0, sleep: 0, active: 0, not_active: 0, unworn: 0, worn: 0, unsure: 0,
              };
              let pending = 0;
              let reviewed = 0;
              for (const ev of baseFiltered) {
                if (ev.class_id === NODATA_CLS) continue;
                const rv = reviewOfEv(ev);
                if (!rv) pending++;
                else {
                  reviewed++;
                  if (byV[rv.verdict] !== undefined) byV[rv.verdict]++;
                }
              }
              return { pending, reviewed, byV, sc: byV.scratch, nsc: byV.not_scratch, un: byV.unsure };
            })();
            const filtered = revFilter === "all"
              ? baseFiltered
              : baseFiltered.filter((ev) => {
                  if (ev.class_id === NODATA_CLS) return false;
                  const rv = reviewOfEv(ev);
                  if (revFilter === "pending") return !rv;
                  if (revFilter === "reviewed") return !!rv;
                  return rv?.verdict === revFilter;
                });
            // 看「全部」时，无数据的时间段也按时间顺序插在表里（灰色「无数据」行）
            const tableRows = (cf === -1 && revFilter === "all")
              ? [...filtered, ...gapsInRange].sort((a, b) => a.start_ts - b.start_ts)
              : filtered;
            const videoList = filtered.filter((ev) => ev.class_id !== NODATA_CLS);
            const curHighlightKey = highlightKeyMap[dKey] ?? "";
            const curPage = tablePageMap[dKey] ?? 1;
            const jumpToEvent = (ev: DeliveryEvent, switchImuView?: string) => {
              const targetKey = `${ev.seq}:${ev.start_ts}`;
              setHighlightKeyMap((o) => ({ ...o, [dKey]: targetKey }));

              // 如果是在「对比」模式下点了某个单 IMU 的时间轴，切换到对应视图方便查看它的事件列表
              const nextView = switchImuView !== undefined ? switchImuView : imuView;
              if (switchImuView !== undefined && switchImuView !== imuView) {
                setImuViewMap((o) => ({ ...o, [dKey]: switchImuView }));
              }

              const targetDog: DogDelivery =
                nextView && nextView !== CMP_VIEW && dogFused.per_imu?.[nextView]
                  ? { ...dogFused, ...dogFused.per_imu[nextView], source_imus: [nextView] }
                  : dogFused;

              const canReuseCurList = switchImuView === undefined || switchImuView === imuView;
              let idx = canReuseCurList
                ? tableRows.findIndex((r) => r.seq === ev.seq && r.start_ts === ev.start_ts)
                : -1;

              if (idx < 0) {
                // 当前筛选条件过滤掉了该事件（或切换了 IMU 视图），自动放开筛选以便精准定位
                updateClsFilter(-1);
                setMinDurFilter((o) => ({ ...o, [dKey]: 0 }));
                setHourRange((o) => ({ ...o, [dKey]: [0, 24] }));
                const fullGaps = gapEvents(targetDog.events, day0, day0 + 86400, nextView && nextView !== CMP_VIEW ? nextView : "");
                const fullRows = [...targetDog.events, ...fullGaps].sort((a, b) => a.start_ts - b.start_ts);
                idx = fullRows.findIndex((r) => r.seq === ev.seq && r.start_ts === ev.start_ts);
              }

              const targetPage = idx >= 0 ? Math.floor(idx / tablePageSize) + 1 : 1;
              setTablePageMap((o) => ({ ...o, [dKey]: targetPage }));

              window.setTimeout(() => {
                const rowEl = tableWrapRef.current?.querySelector(".ad-highlight-row") as HTMLElement | null;
                rowEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }, 60);
            };
            return (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  padding: "8px 12px",
                  borderRadius: 8,
                  background: token.colorBgContainer,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  overflow: "hidden",
                }}
              >
                {/* 单犬核心指标 + 操作（一行紧凑展示，低频项收入「更多」悬浮窗） */}
                <div style={{ flex: "none", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Space size={8} wrap align="center">
                    <SitePill site={dog.site || data.site} />
                    {(() => {
                      const cage = bolangwangCageNum(dog.site || data.site, dog.source_imus);
                      return cage !== null ? <Tag color="geekblue" style={{ margin: 0 }}>{cage}号笼</Tag> : null;
                    })()}
                    <Text strong style={{ fontSize: 15 }}>{dog.dog_name}</Text>
                    {(() => {
                      const jumpCls = (targetCls: number) => {
                        const next = cf === targetCls ? -1 : targetCls;
                        updateClsFilter(next);
                        setRevFilter("all");
                        setTablePageMap((o) => ({ ...o, [dKey]: 1 }));
                      };
                      return (
                        <>
                          <Tooltip title="点击查看全部类别片段">
                            <Tag
                              color={cf === -1 ? "blue" : undefined}
                              onClick={() => {
                                updateClsFilter(-1);
                                setRevFilter("all");
                                setTablePageMap((o) => ({ ...o, [dKey]: 1 }));
                              }}
                              style={{
                                margin: 0,
                                cursor: "pointer",
                                fontWeight: cf === -1 ? 700 : 500,
                              }}
                            >
                              全部 {dog.events.length}
                            </Tag>
                          </Tooltip>
                          <Tooltip title="点击切换到「抓挠」片段列表（再次点击回到全部）">
                            <Tag
                              color="#c44e52"
                              onClick={() => jumpCls(3)}
                              style={{
                                margin: 0,
                                fontWeight: 600,
                                cursor: "pointer",
                                outline: cf === 3 ? "2px solid #ff7875" : undefined,
                                outlineOffset: 1,
                              }}
                            >
                              抓挠 {dog.summary.scratch_count} 次 · {dog.summary.scratch_s}s
                            </Tag>
                          </Tooltip>
                          <Tooltip title="点击切换到「活动」片段列表进行复核">
                            <span
                              onClick={() => jumpCls(2)}
                              style={{
                                fontSize: 12,
                                color: "#73d13d",
                                cursor: "pointer",
                                padding: "1px 6px",
                                borderRadius: 4,
                                fontWeight: cf === 2 ? 700 : 500,
                                background: cf === 2 ? "rgba(82,196,26,0.18)" : undefined,
                                border: cf === 2 ? "1px solid #52c41a" : "1px solid transparent",
                              }}
                            >
                              活动 {fmtDur(dog.summary.active_s)}
                            </span>
                          </Tooltip>
                          <Tooltip title="点击切换到「静止/休息」片段列表进行复核">
                            <span
                              onClick={() => jumpCls(1)}
                              style={{
                                fontSize: 12,
                                color: "#69b1ff",
                                cursor: "pointer",
                                padding: "1px 6px",
                                borderRadius: 4,
                                fontWeight: cf === 1 ? 700 : 500,
                                background: cf === 1 ? "rgba(22,119,255,0.18)" : undefined,
                                border: cf === 1 ? "1px solid #1677ff" : "1px solid transparent",
                              }}
                            >
                              静止 {fmtDur(dog.summary.rest_s)}
                            </span>
                          </Tooltip>
                          {dog.summary.sleep_s != null && (
                            <Tooltip title="点击切换到「睡眠」片段列表进行复核">
                              <span
                                onClick={() => jumpCls(SLEEP_FILTER)}
                                style={{
                                  cursor: "pointer",
                                  display: "inline-flex",
                                  borderRadius: 5,
                                  outline: cf === SLEEP_FILTER ? "2px solid #b37feb" : undefined,
                                  outlineOffset: 1,
                                }}
                              >
                                <SleepTag text={`睡眠 ${fmtDur(dog.summary.sleep_s)}`} />
                              </span>
                            </Tooltip>
                          )}
                        </>
                      );
                    })()}
                    <Tooltip
                      title={
                        <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                          <div>原始覆盖率：{dog.coverage.raw_coverage_pct}%（断档 {dog.coverage.gap_count} 次）</div>
                          <div>未佩戴：{fmtDur(dog.summary.unworn_s)} · 0x09 事件：{dog.summary.event_count} 条</div>
                          <div>项圈来源：{dog.source_imus.join(" + ")}（{dog.device_id}）</div>
                        </div>
                      }
                    >
                      <Text type="secondary" style={{ fontSize: 11.5, cursor: "help" }}>
                        覆盖 {dog.coverage.raw_coverage_pct}% ⓘ
                      </Text>
                    </Tooltip>
                    {renderImuBindingPopover(
                      data.date,
                      dog.site || data.site || "",
                      dog.source_imus[0],
                      <Tooltip title="查看或调整当日该场地各 IMU 项圈与狗狗的关联关系（与样本页双向同步）">
                        <Button size="small" style={{ fontSize: 11.5, height: 22, padding: "0 7px" }}>
                          🐕 项圈关联 ({dog.source_imus.join("+")}) ▾
                        </Button>
                      </Tooltip>,
                    )}
                    {imuView !== "" && (
                      <Tag color="blue" closable onClose={() => setImuViewMap((o) => ({ ...o, [dKey]: "" }))} style={{ margin: 0 }}>
                        视角：{imuView === CMP_VIEW ? "双项圈对比" : `只看 ${imuView}`}
                      </Tag>
                    )}
                  </Space>
                  <Space size={6} wrap align="center">
                    {cf !== 3 ? (
                      <Space size={6}>
                        {cf === NODATA_FILTER ? (
                          <Tag style={{ margin: 0 }}>无数据 {gapsInRange.length} 段</Tag>
                        ) : revCounts.pending === 0 && videoList.length > 0 ? (
                          <Tag color="success" icon={<CheckCircleFilled />} style={{ margin: 0 }}>
                            {cf === -1 ? "全部" : cf === 2 ? "活动" : cf === 1 ? "静止" : cf === SLEEP_FILTER ? "睡眠" : "未佩戴"}已核完 ({videoList.length - revCounts.pending}/{videoList.length})
                          </Tag>
                        ) : (
                          <Tag color="warning" style={{ margin: 0 }}>
                            {cf === -1 ? "全部" : cf === 2 ? "活动" : cf === 1 ? "静止" : cf === SLEEP_FILTER ? "睡眠" : "未佩戴"}待核 {revCounts.pending} 条
                          </Tag>
                        )}
                        {videoList.length > 0 && (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            icon={<PlayCircleOutlined />}
                            onClick={() => {
                              const firstPending = videoList.find((e) => !reviewOfEv(e)) ?? videoList[0];
                              if (firstPending) void openVideoFor(dog, firstPending, videoList);
                            }}
                          >
                            复核当前类 ({revCounts.pending > 0 ? `待${revCounts.pending}` : videoList.length})
                          </Button>
                        )}
                      </Space>
                    ) : curDogStat.done || curDogStat.totalScratches === 0 ? (
                      <Tag color="success" icon={<CheckCircleFilled />} style={{ margin: 0 }}>
                        {curDogStat.totalScratches > 0
                          ? `抓挠已核完 ${curDogStat.reviewedScratches}/${curDogStat.totalScratches}（真${curDogStat.trueScratches}/非${curDogStat.falseScratches}）`
                          : "0 抓挠"}
                      </Tag>
                    ) : (
                      <>
                        <Tag color="warning" style={{ margin: 0 }}>
                          抓挠待核 {curDogStat.totalScratches - curDogStat.reviewedScratches} 条
                        </Tag>
                        <Button
                          size="small"
                          type="primary"
                          ghost
                          icon={<PlayCircleOutlined />}
                          onClick={() => {
                            const scList = dog.events.filter((e) => e.class_id === 3);
                            const firstPending = scList.find((e) => !reviewOfEv(e)) ?? scList[0];
                            if (firstPending) void openVideoFor(dog, firstPending, scList);
                          }}
                        >
                          续看未确认
                        </Button>
                      </>
                    )}
                    <Popover
                      trigger="hover"
                      placement="bottomRight"
                      content={
                        <Space direction="vertical" size={8} style={{ minWidth: 240 }}>
                          {dogFused.per_imu && (
                            <div>
                              <div style={{ fontSize: 11.5, opacity: 0.7, marginBottom: 4 }}>项圈视角切换</div>
                              <Segmented
                                size="small"
                                value={imuView}
                                onChange={(v) => setImuViewMap((o) => ({ ...o, [dKey]: String(v) }))}
                                options={[
                                  { label: "融合", value: "" },
                                  ...dogFused.source_imus.map((im) => ({ label: im, value: im })),
                                  { label: "双轴对比", value: CMP_VIEW },
                                ]}
                              />
                            </div>
                          )}
                          {isTestModel && (
                            <Button
                              size="small"
                              block
                              type={cmpOpen[dKey] ? "primary" : "default"}
                              loading={!!cmpLoading[dKey]}
                              onClick={() => void loadProdForCompare(dKey, dog)}
                            >
                              {cmpOpen[dKey] ? "收起正式版对比" : "⚔️ 对比正式版 (v11_micro)"}
                            </Button>
                          )}
                          <Space size={6}>
                            <Button size="small" icon={<CloudDownloadOutlined />} onClick={() => downloadExport("json", dKey)}>
                              导出 JSON
                            </Button>
                            <Button size="small" icon={<CloudDownloadOutlined />} onClick={() => downloadExport("csv", dKey)}>
                              导出 CSV
                            </Button>
                          </Space>
                        </Space>
                      }
                    >
                      <Button size="small" type={imuView !== "" || cmpOpen[dKey] ? "primary" : "default"} ghost={imuView !== "" || !!cmpOpen[dKey]}>
                        更多 ▾
                      </Button>
                    </Popover>
                  </Space>
                </div>
                {isTestModel && cmpOpen[dKey] && (() => {
                  const prodDog = cmpProdDog[dKey];
                  if (cmpLoading[dKey]) {
                    return <Alert type="info" showIcon message="正在读取正式版 (v11_micro_kd61_b045) 当日缓存进行逐段对比..." style={{ marginBottom: 12 }} />;
                  }
                  if (!prodDog) {
                    return <Alert type="warning" showIcon message="未找到该狗当日的正式版缓存（请确认正式版当天已推理）" style={{ marginBottom: 12 }} />;
                  }
                  const pSc = (prodDog.events || []).filter((e) => e.class_id === 3);
                  const tSc = (dog.events || []).filter((e) => e.class_id === 3);
                  const iouOf = (a: DeliveryEvent, b: DeliveryEvent) => {
                    const a0 = a.start_ts, a1 = a.start_ts + a.duration_s;
                    const b0 = b.start_ts, b1 = b.start_ts + b.duration_s;
                    const inter = Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
                    const uni = Math.max(a1, b1) - Math.min(a0, b0);
                    return uni > 0 ? inter / uni : 0;
                  };
                  const pairs: Array<{ iou: number; pi: number; ti: number }> = [];
                  pSc.forEach((pe, pi) => tSc.forEach((te, ti) => {
                    const v = iouOf(pe, te);
                    if (v >= 0.15) pairs.push({ iou: v, pi, ti });
                  }));
                  pairs.sort((a, b) => b.iou - a.iou);
                  const usedP = new Set<number>(), usedT = new Set<number>();
                  const matched: Array<{ p: DeliveryEvent; t: DeliveryEvent; iou: number; ds: number; de: number }> = [];
                  for (const pr of pairs) {
                    if (!usedP.has(pr.pi) && !usedT.has(pr.ti)) {
                      usedP.add(pr.pi); usedT.add(pr.ti);
                      const pe = pSc[pr.pi], te = tSc[pr.ti];
                      matched.push({
                        p: pe, t: te, iou: pr.iou,
                        ds: te.start_ts - pe.start_ts,
                        de: (te.start_ts + te.duration_s) - (pe.start_ts + pe.duration_s),
                      });
                    }
                  }
                  const dropped = pSc.filter((_, i) => !usedP.has(i));
                  const added = tSc.filter((_, i) => !usedT.has(i));
                  const pDur = pSc.reduce((s, e) => s + e.duration_s, 0);
                  const tDur = tSc.reduce((s, e) => s + e.duration_s, 0);
                  const avgIou = matched.length ? matched.reduce((s, m) => s + m.iou, 0) / matched.length : 0;
                  const fmtT = (ts: number) => new Date(ts * 1000).toTimeString().slice(0, 8);
                  const curTab = cmpTab[dKey] || (dropped.length ? "dropped" : added.length ? "added" : "matched");
                  return (
                    <Card
                      size="small"
                      style={{ marginBottom: 12, borderColor: "rgba(24,144,255,0.4)", background: "rgba(24,144,255,0.04)" }}
                      title={
                        <Space size={8} wrap>
                          <span>⚔️ 抓挠逐段对比：正式版 (v11_micro) vs 当前测试版</span>
                          <Tag>正式：{pSc.length} 段 ({pDur.toFixed(0)}s)</Tag>
                          <Tag color="blue">测试：{tSc.length} 段 ({tDur.toFixed(0)}s)</Tag>
                          <Tag color="gold">共有：{matched.length} 段{matched.length ? ` · 均 IoU ${(avgIou * 100).toFixed(0)}%` : ""}</Tag>
                          <Tag color="green">测试去掉：{dropped.length} 段</Tag>
                          <Tag color="cyan">测试新增：{added.length} 段</Tag>
                        </Space>
                      }
                      extra={
                        <Segmented
                          size="small"
                          value={curTab}
                          onChange={(v) => setCmpTab((o) => ({ ...o, [dKey]: v as "dropped" | "added" | "matched" }))}
                          options={[
                            { value: "dropped", label: `🟢 测试去掉 (${dropped.length})` },
                            { value: "added", label: `🔵 测试新增 (${added.length})` },
                            { value: "matched", label: `🟡 双方共有 (${matched.length})` },
                          ]}
                        />
                      }
                    >
                      {curTab === "dropped" && (
                        dropped.length === 0 ? <Text type="secondary">测试版没有去掉任何正式版抓挠段</Text> : (
                          <div style={{ maxHeight: 240, overflowY: "auto" }}>
                            <Space direction="vertical" size={4} style={{ width: "100%" }}>
                              {dropped.map((ev, i) => (
                                <div key={i} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, padding: "3px 8px", borderRadius: 4, background: "rgba(255,255,255,0.03)" }}>
                                  <span>
                                    <Tag color="green" style={{ marginRight: 6 }}>正式有 · 测试无</Tag>
                                    <b>{fmtT(ev.start_ts)} ~ {fmtT(ev.start_ts + ev.duration_s)}</b>
                                    <span style={{ color: "#999", marginLeft: 8 }}>时长 {ev.duration_s.toFixed(1)}s · 置信 {(ev.confidence * 100).toFixed(0)}%</span>
                                  </span>
                                  <Button size="small" type="link" onClick={() => void openVideoFor(prodDog, ev, dropped)}>🎬 看视频核对</Button>
                                </div>
                              ))}
                            </Space>
                          </div>
                        )
                      )}
                      {curTab === "added" && (
                        added.length === 0 ? <Text type="secondary">测试版没有新增任何抓挠段</Text> : (
                          <div style={{ maxHeight: 240, overflowY: "auto" }}>
                            <Space direction="vertical" size={4} style={{ width: "100%" }}>
                              {added.map((ev, i) => (
                                <div key={i} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, padding: "3px 8px", borderRadius: 4, background: "rgba(255,255,255,0.03)" }}>
                                  <span>
                                    <Tag color="cyan" style={{ marginRight: 6 }}>测试新增</Tag>
                                    <b>{fmtT(ev.start_ts)} ~ {fmtT(ev.start_ts + ev.duration_s)}</b>
                                    <span style={{ color: "#999", marginLeft: 8 }}>时长 {ev.duration_s.toFixed(1)}s · 置信 {(ev.confidence * 100).toFixed(0)}%</span>
                                  </span>
                                  <Button size="small" type="link" onClick={() => void openVideoFor(dog, ev, added)}>🎬 看视频核对</Button>
                                </div>
                              ))}
                            </Space>
                          </div>
                        )
                      )}
                      {curTab === "matched" && (
                        matched.length === 0 ? <Text type="secondary">无重叠抓挠段</Text> : (
                          <div style={{ maxHeight: 240, overflowY: "auto" }}>
                            <Space direction="vertical" size={4} style={{ width: "100%" }}>
                              {matched.map((m, i) => (
                                <div key={i} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12, padding: "3px 8px", borderRadius: 4, background: "rgba(255,255,255,0.03)" }}>
                                  <span>
                                    <Tag color="gold" style={{ marginRight: 6 }}>IoU {(m.iou * 100).toFixed(0)}%</Tag>
                                    正式 {fmtT(m.p.start_ts)}~{fmtT(m.p.start_ts + m.p.duration_s)} ({m.p.duration_s.toFixed(1)}s)
                                    <span style={{ margin: "0 6px", color: "#666" }}>vs</span>
                                    <b>测试 {fmtT(m.t.start_ts)}~{fmtT(m.t.start_ts + m.t.duration_s)} ({m.t.duration_s.toFixed(1)}s)</b>
                                    <span style={{ color: "#999", marginLeft: 8 }}>起 {m.ds >= 0 ? `+${m.ds.toFixed(1)}s` : `${m.ds.toFixed(1)}s`} / 止 {m.de >= 0 ? `+${m.de.toFixed(1)}s` : `${m.de.toFixed(1)}s`}</span>
                                  </span>
                                  <Button size="small" type="link" onClick={() => void openVideoFor(dog, m.t, matched.map((x) => x.t))}>🎬 看视频核对起止</Button>
                                </div>
                              ))}
                            </Space>
                          </div>
                        )
                      )}
                    </Card>
                  );
                })()}
                <div style={{ flex: "none" }}>
                {imuView === CMP_VIEW && dogFused.per_imu ? (
                  // 对比：融合结果和每个项圈各自的结果上下对齐，看融合有没有吃掉/拼错片段
                  <Space direction="vertical" size={6} style={{ width: "100%" }}>
                    <Timeline24h
                      dateStr={data.date}
                      events={dogFused.events}
                      activeKey={curHighlightKey}
                      filterSpec={{ cls: cf, minDur: md, hFrom, hTo }}
                      label={<Text strong>融合（交付）</Text>}
                      onPick={(ev) => jumpToEvent(ev, "")}
                      reviewOf={reviewOfEv}
                    />
                    {dogFused.source_imus.map((im) => {
                      const o = dogFused.per_imu?.[im];
                      if (!o) return null;
                      const s = o.summary;
                      return (
                        <Timeline24h
                          key={im}
                          dateStr={data.date}
                          events={o.events}
                          activeKey={curHighlightKey}
                          filterSpec={{ cls: cf, minDur: md, hFrom, hTo }}
                          label={
                            <Tooltip title={`只看 ${im}（不融合、断档不补）：活动 ${fmtDur(s.active_s)} · 休息 ${fmtDur(s.rest_s)} · 未佩戴 ${fmtDur(s.unworn_s)} · 抓挠 ${s.scratch_count} 次 · 覆盖 ${o.coverage.raw_coverage_pct}%`}>
                              <span>只看 <ImuTag imu={im} /> <Text type="secondary" style={{ fontSize: 11 }}>覆盖 {o.coverage.raw_coverage_pct}%</Text></span>
                            </Tooltip>
                          }
                          onPick={(ev) => jumpToEvent(ev, im)}
                          reviewOf={reviewOfEv}
                        />
                      );
                    })}
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      对齐看同一时刻：融合按「戴着的状态优先于未佩戴」逐秒合成；某个项圈深色斜纹 = 那段它没数据。点击色块自动跳到下方列表对应页并高亮（如需播放请点该行「看视频」）
                    </Text>
                  </Space>
                ) : (
                  <Timeline24h
                    dateStr={data.date}
                    events={dog.events}
                    activeKey={curHighlightKey}
                    filterSpec={{ cls: cf, minDur: md, hFrom, hTo }}
                    onPick={(ev) => jumpToEvent(ev)}
                    reviewOf={reviewOfEv}
                  />
                )}

                </div>
                <div ref={tableWrapRef} style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", marginTop: 6 }}>
                  <style>{`
                    .ad-highlight-row > td {
                      background: rgba(250, 173, 20, 0.20) !important;
                      transition: background 0.25s ease;
                    }
                    .ad-highlight-row:hover > td {
                      background: rgba(250, 173, 20, 0.28) !important;
                    }
                    .ad-highlight-row > td:first-child {
                      box-shadow: inset 3px 0 0 #faad14;
                    }
                  `}</style>
                  <div style={{ flex: "none", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                    <Segmented
                      size="small"
                      value={cf}
                      onChange={(v) => {
                        updateClsFilter(Number(v));
                        setRevFilter("all");
                        setTablePageMap((o) => ({ ...o, [dKey]: 1 }));
                      }}
                      options={[
                        { label: `全部 (${dog.events.length})`, value: -1 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[3] }} /><span>抓挠 ({counts[3]})</span></Space>, value: 3 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[2] }} /><span>活动 ({counts[2]})</span></Space>, value: 2 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[1] }} /><span>静止/休息 ({counts[1]})</span></Space>, value: 1 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: SLEEP_COLOR }} /><span>睡眠 ({sleepCnt})</span></Space>, value: SLEEP_FILTER },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[0] }} /><span>未佩戴 ({counts[0]})</span></Space>, value: 0 },
                        {
                          label: (
                            <Tooltip title="没采到项圈数据的时间段（没开机/没连上/断连）。时间轴上深色斜纹那段。不做识别，也不算进上面各类时长">
                              <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: NODATA_COLOR, border: "1px solid #595959" }} /><span>无数据 ({gapsAll.length})</span></Space>
                            </Tooltip>
                          ),
                          value: NODATA_FILTER,
                        },
                      ]}
                    />
                    <Space size={6}>
                      <Segmented
                        size="small"
                        value={revFilter}
                        onChange={(v) => {
                          setRevFilter(v as ReviewFilterKey);
                          setTablePageMap((o) => ({ ...o, [dKey]: 1 }));
                        }}
                        options={
                          cf === 1 || cf === SLEEP_FILTER
                            ? [
                                { label: "全部状态", value: "all" },
                                { label: `⏳ 待确认 (${revCounts.pending})`, value: "pending" },
                                { label: `🛋️ 静止 (${revCounts.byV.rest})`, value: "rest" },
                                { label: `😴 睡眠 (${revCounts.byV.sleep})`, value: "sleep" },
                                { label: `? 不确定 (${revCounts.un})`, value: "unsure" },
                              ]
                            : cf === 2
                              ? [
                                  { label: "全部状态", value: "all" },
                                  { label: `⏳ 待确认 (${revCounts.pending})`, value: "pending" },
                                  { label: `✓ 活动 (${revCounts.byV.active})`, value: "active" },
                                  { label: `✗ 非活动 (${revCounts.byV.not_active})`, value: "not_active" },
                                  { label: `? 不确定 (${revCounts.un})`, value: "unsure" },
                                ]
                              : cf === 0
                                ? [
                                    { label: "全部状态", value: "all" },
                                    { label: `⏳ 待确认 (${revCounts.pending})`, value: "pending" },
                                    { label: `✓ 未佩戴 (${revCounts.byV.unworn})`, value: "unworn" },
                                    { label: `✗ 已佩戴 (${revCounts.byV.worn})`, value: "worn" },
                                    { label: `? 不确定 (${revCounts.un})`, value: "unsure" },
                                  ]
                                : cf === -1
                                  ? [
                                      { label: "全部状态", value: "all" },
                                      { label: `⏳ 待确认 (${revCounts.pending})`, value: "pending" },
                                      { label: `✓ 已核对 (${revCounts.reviewed})`, value: "reviewed" },
                                      { label: `? 不确定 (${revCounts.un})`, value: "unsure" },
                                    ]
                                  : [
                                      { label: "全部状态", value: "all" },
                                      { label: `⏳ 待确认 (${revCounts.pending})`, value: "pending" },
                                      { label: `✓ 抓挠 (${revCounts.sc})`, value: "scratch" },
                                      { label: `✗ 非抓挠 (${revCounts.nsc})`, value: "not_scratch" },
                                      { label: `? 不确定 (${revCounts.un})`, value: "unsure" },
                                    ]
                        }
                      />
                      <Popover
                        trigger="hover"
                        placement="bottomRight"
                        content={
                          <Space direction="vertical" size={8}>
                            <Space size={6}>
                              <Text style={{ fontSize: 12 }}>时长：</Text>
                              <Select
                                size="small"
                                style={{ width: 115 }}
                                value={md}
                                onChange={(v) => setMinDurFilter((o) => ({ ...o, [dKey]: Number(v) }))}
                                options={[
                                  { label: "全部时长", value: 0 },
                                  { label: "时长 ≥ 3s", value: 3 },
                                  { label: "时长 ≥ 5s", value: 5 },
                                  { label: "时长 ≥ 10s", value: 10 },
                                ]}
                              />
                            </Space>
                            <Space size={4}>
                              <Text style={{ fontSize: 12 }}>时段：</Text>
                              <Select
                                size="small"
                                style={{ width: 82 }}
                                value={hFrom}
                                onChange={(v) => setHourRange((o) => ({ ...o, [dKey]: [Number(v), Math.max(Number(v) + 1, hTo)] }))}
                                options={Array.from({ length: 24 }, (_, h) => ({ label: `${String(h).padStart(2, "0")}:00`, value: h }))}
                              />
                              <span>–</span>
                              <Select
                                size="small"
                                style={{ width: 82 }}
                                value={hTo}
                                onChange={(v) => setHourRange((o) => ({ ...o, [dKey]: [Math.min(hFrom, Number(v) - 1), Number(v)] }))}
                                options={Array.from({ length: 24 }, (_, h) => ({ label: `${String(h + 1).padStart(2, "0")}:00`, value: h + 1 }))}
                              />
                              {(hFrom !== 0 || hTo !== 24 || md > 0) && (
                                <Button
                                  size="small"
                                  type="link"
                                  style={{ padding: 0 }}
                                  onClick={() => {
                                    setHourRange((o) => ({ ...o, [dKey]: [0, 24] }));
                                    setMinDurFilter((o) => ({ ...o, [dKey]: 0 }));
                                  }}
                                >
                                  重置
                                </Button>
                              )}
                            </Space>
                          </Space>
                        }
                      >
                        <Button size="small" type={md > 0 || hFrom !== 0 || hTo !== 24 ? "primary" : "default"} ghost={md > 0 || hFrom !== 0 || hTo !== 24}>
                          筛选{md > 0 || hFrom !== 0 || hTo !== 24 ? "●" : ""} ▾
                        </Button>
                      </Popover>
                      <Text type="secondary" style={{ fontSize: 12 }}>共 {filtered.length} 条</Text>
                    </Space>
                  </div>
                  <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
                  <Table
                    sticky
                    size="small"
                    rowKey={(r) => `${r.seq}:${r.start_ts}`}
                    dataSource={tableRows}
                    rowClassName={(r) => {
                      const cls: string[] = [];
                      if (r.class_id === NODATA_CLS) cls.push("ad-nodata-row");
                      if (`${r.seq}:${r.start_ts}` === curHighlightKey) cls.push("ad-highlight-row");
                      return cls.join(" ");
                    }}
                    pagination={{
                      current: curPage,
                      pageSize: tablePageSize,
                      size: "small",
                      onChange: (p, ps) => {
                        setTablePageMap((o) => ({ ...o, [dKey]: p }));
                        if (ps && ps !== tablePageSize) setTablePageSize(ps);
                      },
                    }}
                    columns={[
                      { title: "#", dataIndex: "seq", width: 56 },
                      {
                        title: "开始时间",
                        dataIndex: "start_time",
                        width: 165,
                        render: (v: string, r) => (
                          <Tooltip title={`Unix 秒: ${r.start_ts}`}>
                            <span>{v.replace("T", " ").slice(0, 19)}</span>
                          </Tooltip>
                        ),
                      },
                      { title: "时长", dataIndex: "duration_s", width: 76, render: (v: number) => `${v}s` },
                      {
                        // 表头放色块图例，行里只显示名称（0x09 类别号放在图例的悬停提示里）
                        title: (
                          <span>
                            行为
                            <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 400, color: "#8c8c8c", display: "inline-flex", gap: 10, verticalAlign: "middle" }}>
                              {([[0, "未佩戴"], [1, "静止/休息"], [2, "活动"], [3, "抓挠"]] as const).map(([id, name]) => (
                                <Tooltip key={id} title={`0x09 类别号 ${id}`}>
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                    <span style={{ width: 10, height: 10, borderRadius: 2, background: CLS_COLORS[id], display: "inline-block" }} />
                                    {id} {name}
                                  </span>
                                </Tooltip>
                              ))}
                            </span>
                          </span>
                        ),
                        dataIndex: "class_name", width: 330,
                        render: (v: string, r) => (
                          r.class_id === NODATA_CLS ? (
                            <Tag style={{ margin: 0, borderStyle: "dashed", color: "#8c8c8c", background: "transparent" }}>无数据（没采到项圈数据）</Tag>
                          ) : <Space size={4}>
                            <Tag color={CLS_COLORS[r.class_id]} style={{ margin: 0 }}>{v}</Tag>
                            {isSuper && curDay?.date && findHiddenMatch(curDay.date, dog.site || data.site || "", r.start_ts, r.duration_s) && (
                              <Tooltip title="该片段已被屏蔽：普通账号不可见/不可播放；点击右侧「看视频」可预览或取消屏蔽">
                                <Tag color="error" style={{ margin: 0 }}>已屏蔽</Tag>
                              </Tooltip>
                            )}
                            {r.sleep && (
                              <Tooltip title="连续休息 ≥3 分钟（两段休息之间动了合计 ≤90 s、又趴回去的算没醒），且 70% 以上时间只剩呼吸起伏、头不动（波动 ≤0.010g、每 10 秒朝向变化 ≤1.5°；只用加速度，板子上也能算）">
                                <span><SleepTag text="睡眠" /></span>
                              </Tooltip>
                            )}
                          </Space>
                        ),
                      },
                      { title: "置信度", dataIndex: "confidence", width: 72, render: (v: number, r) => (r.class_id === NODATA_CLS ? "—" : `${v}%`) },
                      {
                        title: "来源",
                        dataIndex: "source_imu",
                        width: 102,
                        render: (v: string, r) =>
                          r.interpolated ? (
                            <Tag color="orange">断档桥接</Tag>
                          ) : (
                            renderImuBindingPopover(
                              data.date,
                              dog.site || data.site || "",
                              v,
                              <Tooltip title="点击查看或调整该项圈当日关联的狗狗">
                                <span><ImuTag imu={v} interactive /></span>
                              </Tooltip>,
                            )
                          ),
                      },
                      {
                        title: "人工复核 / 解释说明", key: "rev", width: 260,
                        render: (_: unknown, r) => {
                          if (r.class_id === NODATA_CLS) return null;
                          const rv = reviewOfEv(r);
                          if (!rv) {
                            return r.class_id === 3 ? (
                              <Tag
                                style={{ margin: 0, borderStyle: "dashed", cursor: "pointer", color: "#faad14", borderColor: "rgba(250,173,20,0.45)" }}
                                onClick={() => void openVideoFor(dog, r, videoList)}
                              >
                                ⏳ 待确认（点此复核）
                              </Tag>
                            ) : (
                              <Button
                                size="small"
                                type="text"
                                style={{ padding: "0 4px", fontSize: 11, color: "#8c8c8c", height: 20 }}
                                onClick={() => void openVideoFor(dog, r, videoList)}
                              >
                                + 标记
                              </Button>
                            );
                          }
                          const vm = VERDICT_META[rv.verdict] ?? VERDICT_META.unsure;
                          const detailStr = [rv.tags?.join("、"), rv.note].filter(Boolean).join(" · ");
                          return (
                            <Tooltip title={`${vm.tip}${detailStr ? ` — ${detailStr}` : ""}（点击修改）`}>
                              <div
                                onClick={() => void openVideoFor(dog, r, videoList)}
                                style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: 245, cursor: "pointer" }}
                              >
                                <Tag
                                  color={vm.tagColor}
                                  icon={vm.kind === "unsure" ? <QuestionCircleFilled /> : vm.kind === "neg" ? <CloseCircleFilled /> : <CheckCircleFilled />}
                                  style={{ margin: 0, fontWeight: 600 }}
                                >
                                  {vm.label}
                                </Tag>
                                {detailStr && (
                                  <span style={{ fontSize: 12, color: token.colorTextSecondary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {detailStr}
                                  </span>
                                )}
                              </div>
                            </Tooltip>
                          );
                        },
                      },
                      {
                        title: "视频复核", key: "vid", width: 120,
                        render: (_: unknown, r) => {
                          if (r.class_id === NODATA_CLS) return null;
                          const iss = videoIssueOf(dog.site || data.site || "", r.source_imu, r.start_ts, dog.source_imus);
                          return (
                            <Space size={4}>
                              <Button size="small" type="link" icon={<VideoCameraOutlined />} style={{ padding: 0 }}
                                onClick={() => void openVideoFor(dog, r, videoList)}>
                                看视频
                              </Button>
                              {iss && (
                                <Tooltip title={
                                  iss.verdict === "missing"
                                    ? `该时段确实没有录制到视频（${iss.real_cam || "未知机位"}）`
                                    : iss.verdict === "blank"
                                    ? `已录制但画面全黑/断联（采样 ${iss.dark_frames ?? "?"}/${iss.sampled ?? "?"} 帧全黑）：${iss.filename}`
                                    : iss.verdict === "partial"
                                    ? `该小时部分黑屏（采样 ${iss.dark_frames ?? "?"}/${iss.sampled ?? "?"} 帧全黑）：${iss.filename}`
                                    : `文件损坏（${iss.error || "无法解码"}）：${iss.filename}`
                                }>
                                  <Tag
                                    color={iss.verdict === "missing" ? "default" : iss.verdict === "partial" ? "warning" : iss.verdict === "broken" ? "magenta" : "error"}
                                    style={{ margin: 0, fontSize: 10, lineHeight: "16px", padding: "0 4px", cursor: "pointer" }}
                                    onClick={() => void openVideoFor(dog, r, videoList)}
                                  >
                                    {iss.verdict === "missing" ? "未录制" : iss.verdict === "partial" ? "部分黑" : iss.verdict === "broken" ? "损坏" : "黑屏"}
                                  </Tag>
                                </Tooltip>
                              )}
                            </Space>
                          );
                        },
                      },
                    ]}
                  />
                  </div>
                </div>
              </div>
            );
          })()}

        </>
      ))}

      <Drawer
        title="工具与批量运维"
        open={toolsDrawerOpen}
        onClose={() => setToolsDrawerOpen(false)}
        width={680}
        destroyOnClose={false}
      >
        <Space direction="vertical" size={14} style={{ width: "100%" }}>
          <Card size="small" title="自动化（全部 7 个模型）">
            <Space size={10} wrap>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "2px 10px",
                  borderRadius: 6,
                  border: `1px solid ${autoDaily?.enabled ? "rgba(82,196,26,0.5)" : "rgba(255,255,255,0.18)"}`,
                  background: autoDaily?.enabled ? "rgba(82,196,26,0.1)" : "transparent",
                  fontSize: 12.5,
                }}
              >
                <Switch
                  size="small"
                  loading={autoDailySaving}
                  checked={!!autoDaily?.enabled}
                  onChange={(v) => void toggleAutoDaily(v)}
                />
                <span>
                  每日 {String(autoDaily?.run_hour ?? 4).padStart(2, "0")}:{String(autoDaily?.run_minute ?? 30).padStart(2, "0")} 自动跑前一天全模型
                </span>
              </span>
              <Button
                size="small"
                icon={<ThunderboltOutlined />}
                loading={!!autoDaily?.running}
                onClick={() => void triggerAutoDailyNow()}
              >
                {autoDaily?.running
                  ? `全模型跑中 ${autoDaily.done_models}/${autoDaily.total_models}`
                  : "立即跑昨天"}
              </Button>
              <Button
                size="small"
                type="primary"
                ghost
                disabled={!!autoDaily?.running}
                onClick={() => void triggerAutoDailyMonth()}
              >
                {`跑${(activeMonth || "本月").slice(5)}月全模型`}
              </Button>
            </Space>
            {autoDaily?.last_run_at && (
              <div style={{ marginTop: 8, fontSize: 12, opacity: 0.78 }}>
                上次：{autoDaily.last_run_at} · {autoDaily.last_summary || autoDaily.last_status}
              </div>
            )}
          </Card>

          {isSuper && (
            <Card size="small" title="内容屏蔽管理（仅超管）">
              <Button
                danger={hiddenClips.length > 0}
                onClick={() => setHiddenModalOpen(true)}
              >
                🚫 查看 / 恢复已屏蔽片段 ({hiddenClips.length})
              </Button>
            </Card>
          )}

      {/* 1.5 多日批量推理 & 批量导出（默认折叠，节省空间） */}
      <Card size="small" style={{ marginTop: 8 }} styles={{ body: { padding: "4px 8px" } }}>
        <Collapse
          size="small"
          ghost
          items={[{
            key: "batch",
            label: (
              <Space size={8} wrap>
                <ThunderboltOutlined style={{ color: "#faad14" }} />
                <Text strong style={{ fontSize: 12.5 }}>多日批量推理 & 批量导出（后端联调）</Text>
                <Tag color={siteFilter === "__all" ? "geekblue" : "blue"} style={{ marginInlineEnd: 0 }}>
                  {SITE_LABEL[siteFilter] ?? siteFilter}
                </Tag>
                {batchStatus?.running && (
                  <Tag color="processing" style={{ marginInlineEnd: 0 }}>
                    运行中 {batchStatus.done}/{batchStatus.total}
                  </Tag>
                )}
                {!batchStatus?.running && batchStatus && batchStatus.status !== "idle" && (
                  <Text type="secondary" style={{ fontSize: 12 }}>{batchStatus.current}</Text>
                )}
              </Space>
            ),
            children: (
              <div>
        <Space size={10} wrap align="center">
          <Space size={6}>
            <Text style={{ fontSize: 12 }}>日期区间：</Text>
            <Select
              size="small"
              style={{ width: 130 }}
              value={batchStart || undefined}
              onChange={setBatchStart}
              placeholder="开始日期"
              options={allUniqueDates.map((dt) => ({ label: dt, value: dt }))}
            />
            <Text type="secondary">至</Text>
            <Select
              size="small"
              style={{ width: 130 }}
              value={batchEnd || undefined}
              onChange={setBatchEnd}
              placeholder="结束日期"
              options={allUniqueDates.map((dt) => ({ label: dt, value: dt }))}
            />
          </Space>
          <Button
            size="small"
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={!!batchStatus?.running}
            disabled={!batchStart || !batchEnd}
            onClick={() => void startBatchGenerate()}
          >
            {batchStatus?.running ? "批量推理中..." : "批量端侧推理"}
          </Button>
          <Button
            size="small"
            icon={<CloudDownloadOutlined />}
            loading={batchExporting}
            disabled={!batchStart || !batchEnd}
            onClick={() => void runBatchExport("json")}
          >
            批量导出 JSON
          </Button>
          <Button
            size="small"
            icon={<CloudDownloadOutlined />}
            loading={batchExporting}
            disabled={!batchStart || !batchEnd}
            onClick={() => void runBatchExport("csv")}
          >
            批量导出 CSV
          </Button>
          <Text type="secondary" style={{ fontSize: 12 }}>
            （先点「批量端侧推理」后台逐天生成并缓存，已缓存的狗自动 0 秒跳过；完成后一键导出整个区间）
          </Text>
        </Space>
        {batchStatus && batchStatus.status !== "idle" && (
          <div style={{ marginTop: 8 }}>
            <Space size={10} wrap style={{ width: "100%", justifyContent: "space-between" }}>
              <Text style={{ fontSize: 12 }} type={batchStatus.status === "error" ? "danger" : undefined}>
                {batchStatus.current}
              </Text>
              {batchStatus.total > 0 && (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  进度：{batchStatus.done} / {batchStatus.total}
                  {batchStatus.errors?.length ? `（失败 ${batchStatus.errors.length}）` : ""}
                </Text>
              )}
            </Space>
            {batchStatus.total > 0 && (
              <Progress
                size="small"
                percent={Math.round((batchStatus.done / batchStatus.total) * 100)}
                status={batchStatus.running ? "active" : batchStatus.status === "error" ? "exception" : "success"}
                style={{ marginTop: 4, marginBottom: 0 }}
              />
            )}
          </div>
        )}
              </div>
            ),
          }]}
        />
      </Card>

      {/* 2. 单日精确选狗 & 参数控制（默认折叠，节省空间） */}
      {curDay && (
        <Card size="small" style={{ marginTop: 8 }} styles={{ body: { padding: "4px 8px" } }}>
          <Collapse
            size="small"
            ghost
            items={[{
              key: "day-cfg",
              label: (
                <Space size={8} wrap>
                  <Text strong style={{ fontSize: 12.5 }}>已选日期：</Text>
                  <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                    {curDay.date} · {SITE_LABEL[curDay.site] ?? curDay.site}（已选 {selectedDogs.length}/{curDay.dogs.length} 只狗）
                  </Tag>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    展开可勾选狗狗、调整断档/切段参数、强制重算或导出当日 JSON/CSV
                  </Text>
                </Space>
              ),
              extra: isSuper ? (
                <Button
                  size="small"
                  danger={hiddenClips.length > 0}
                  onClick={(e) => { e.stopPropagation(); setHiddenModalOpen(true); }}
                >
                  🚫 已屏蔽 ({hiddenClips.length})
                </Button>
              ) : undefined,
              children: (
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <Space size={8} wrap>
                <Text strong>已选日期：</Text>
                <Tag color="blue" style={{ fontSize: 13, padding: "2px 8px" }}>
                  {curDay.date} · {SITE_LABEL[curDay.site] ?? curDay.site}
                </Tag>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  （勾选要生成的狗，单只狗仅需 ~10–15 秒，已缓存的狗 0 秒复用）
                </Text>
              </Space>
              <Space size={6}>
                <Button size="small" onClick={() => setSelectedDogs(curDay.dogs.map((d) => d.key))}>全选</Button>
                <Button size="small" onClick={() => setSelectedDogs(curDay.dogs.length ? [curDay.dogs[0].key] : [])}>只选第 1 只</Button>
                <Button size="small" onClick={() => setSelectedDogs([])}>清空</Button>
              </Space>
            </div>

            <Checkbox.Group
              value={selectedDogs}
              onChange={(vals) => setSelectedDogs(vals as string[])}
              style={{ width: "100%" }}
            >
              {curDay.site === "__all" ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
                  {curDay.sites.map((st) => {
                    const sDogs = curDay.dogs.filter((dg) => dg.site === st);
                    if (!sDogs.length) return null;
                    return (
                      <div
                        key={st}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "6px 14px",
                          paddingLeft: 8,
                          borderLeft: `3px solid ${SITE_COLOR[st] ?? "#666"}`,
                        }}
                      >
                        <Text strong style={{ fontSize: 12, color: SITE_COLOR[st], minWidth: 42 }}>
                          {SITE_LABEL[st] ?? st}
                        </Text>
                        {sDogs.map((dg) => {
                          const cage = bolangwangCageNum(dg.site, dg.imus);
                          return (
                            <Checkbox key={dg.key} value={dg.key}>
                              <Space size={4}>
                                {cage !== null && (
                                  <Tag color="geekblue" style={{ margin: 0, fontSize: 11, lineHeight: "16px", padding: "0 4px" }}>
                                    cam{cage}
                                  </Tag>
                                )}
                                <Text strong>{dg.dog_name}</Text>
                                <Text type="secondary" style={{ fontSize: 11 }}>({dg.imus.join("+")} · {dg.csv_count ?? "?"}文件)</Text>
                                {dg.cached && <CheckCircleFilled style={{ color: "#52c41a", fontSize: 12 }} />}
                              </Space>
                            </Checkbox>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
                  {curDay.dogs.map((dg) => {
                    const cage = bolangwangCageNum(dg.site, dg.imus);
                    return (
                      <Checkbox key={dg.key} value={dg.key}>
                        <Space size={4}>
                          {cage !== null && (
                            <Tag color="geekblue" style={{ margin: 0, fontSize: 11, lineHeight: "16px", padding: "0 4px" }}>
                              cam{cage}
                            </Tag>
                          )}
                          <Text strong>{dg.dog_name}</Text>
                          <Text type="secondary" style={{ fontSize: 11 }}>({dg.imus.join("+")} · {dg.csv_count ?? "?"}文件)</Text>
                          {dg.cached && <CheckCircleFilled style={{ color: "#52c41a", fontSize: 12 }} />}
                        </Space>
                      </Checkbox>
                    );
                  })}
                </div>
              )}
            </Checkbox.Group>

            <Space size={12} wrap>
              <Space size={6}>
                <Text style={{ fontSize: 12 }}>蓝牙断档模拟：</Text>
                <Select
                  size="small"
                  style={{ width: 210 }}
                  value={gapMode}
                  onChange={(v) => setGapMode(v)}
                  options={[
                    { value: "bridge_short", label: "桥接 ≤5 分钟短断档（推荐）" },
                    { value: "strict", label: "严格真实（不补任何断档）" },
                    { value: "smooth_demo", label: "演示平滑（桥接稳态断档）" },
                  ]}
                />
              </Space>
              <Tooltip title="开启后按 GR5515 固件 0x09 协议切段：未佩戴首段 2 分钟、之后每 10 分钟一条；静止/休息每 30 分钟一条">
                <Space size={6}>
                  <Text style={{ fontSize: 12 }}>0x09 协议切段：</Text>
                  <Switch size="small" checked={sliceCkpt} onChange={setSliceCkpt} />
                </Space>
              </Tooltip>
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                loading={busy}
                disabled={selectedDogs.length === 0}
                onClick={() => void runGenerateFor(curDay, selectedDogs, false, false)}
              >
                {selectedDogs.length === curDay.dogs.length
                  ? `生成全天 ${selectedDogs.length} 只狗`
                  : `仅生成所选 ${selectedDogs.length} 只狗`}
              </Button>
              {data && (
                <>
                  <Button icon={<ReloadOutlined />} loading={busy} onClick={() => void runGenerateFor(curDay, selectedDogs, true, false)}>
                    强制重算
                  </Button>
                  <Button icon={<CloudDownloadOutlined />} onClick={() => downloadExport("json")}>
                    导出当日 JSON
                  </Button>
                  <Button icon={<CloudDownloadOutlined />} onClick={() => downloadExport("csv")}>
                    导出当日 CSV
                  </Button>
                </>
              )}
              {isSuper && (
                <Button
                  danger={hiddenClips.length > 0}
                  onClick={() => setHiddenModalOpen(true)}
                >
                  🚫 已屏蔽 ({hiddenClips.length})
                </Button>
              )}
            </Space>
          </Space>
              ),
            }]}
          />
        </Card>
      )}

      {dayHealth && (dayHealth.counts.blank > 0 || dayHealth.counts.partial > 0 || dayHealth.counts.broken > 0) && (
        <Alert
          type="warning"
          showIcon
          style={{ marginTop: 12 }}
          message={
            <span>
              当日录像异常预检（来自 <code>video_checks</code>）：
              {dayHealth.counts.blank > 0 && <Tag color="error" style={{ marginLeft: 6 }}>全黑/断联 {dayHealth.counts.blank} 段</Tag>}
              {dayHealth.counts.partial > 0 && <Tag color="warning" style={{ marginLeft: 4 }}>部分黑屏 {dayHealth.counts.partial} 段</Tag>}
              {dayHealth.counts.broken > 0 && <Tag color="magenta" style={{ marginLeft: 4 }}>损坏 {dayHealth.counts.broken} 段</Tag>}
              <span style={{ fontSize: 12, marginLeft: 6, color: token.colorTextSecondary }}>
                （正常 {dayHealth.counts.ok} 段；点进异常片段时会给出具体提示）
              </span>
            </span>
          }
        />
      )}


          {data && (
          <Card size="small" style={{ marginTop: 12 }}>
            <Collapse
              size="small"
              ghost
              items={[
                {
                  key: "schema",
                  label: "预览交付 JSON 格式（前 5 条事件示例，可直接复制发给 App 后端核对）",
                  extra: (
                    <Button
                      size="small"
                      icon={<CopyOutlined />}
                      onClick={(e) => {
                        e.stopPropagation();
                        void navigator.clipboard.writeText(sampleJsonStr).then(() => message.success("已复制示例 JSON"));
                      }}
                    >
                      复制示例 JSON
                    </Button>
                  ),
                  children: (
                    <pre style={{ margin: 0, maxHeight: 320, overflow: "auto", fontSize: 12 }}>
                      {sampleJsonStr}
                    </pre>
                  ),
                },
              ]}
            />
          </Card>
          )}
        </Space>
      </Drawer>

      <Modal
        open={vidModal.open}
        width={1260}
        style={{ top: 10, paddingBottom: 0 }}
        styles={{ content: { padding: "10px 14px 12px" }, header: { marginBottom: 6 }, body: { padding: 0 } }}
        destroyOnClose
        footer={null}
        onCancel={() => { pendingSeqRef.current = null; pendingCamRef.current = ""; setVidModal((o) => ({ ...o, open: false })); }}
        title={
          vidModal.dog && vidModal.ev ? (
            <Space size={8} wrap>
              <VideoCameraOutlined />
              <SitePill site={vidModal.dog.site || data?.site} />
              <span>{vidModal.dog.dog_name}</span>
              <Tag color={CLS_COLORS[vidModal.ev.class_id]} style={{ margin: 0 }}>
                {vidModal.ev.class_name} {vidModal.ev.confidence}%
              </Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>
                #{vidModal.ev.seq} · {vidModal.ev.start_time.replace("T", " ").slice(0, 19)} · 时长 {vidModal.ev.duration_s}s
              </Text>
              <Button
                size="small"
                type="default"
                style={{ fontSize: 11, height: 22, padding: "0 8px" }}
                onClick={() => copyClipUrl(vidModal.ev!.seq)}
              >
                🔗 复制片段链接
              </Button>
              {(() => {
                const modalDt = vidModal.ev!.start_time?.slice(0, 10) || curDay?.date || data?.date || "";
                const modalSt = vidModal.dog!.site || data?.site || "";
                const modalImu = vidModal.ev!.source_imu || vidModal.info?.imu || vidModal.dog!.source_imus?.[0] || "";
                const isUnbound = vidModal.dog!.dog_name.startsWith("未关联");
                return renderImuBindingPopover(
                  modalDt,
                  modalSt,
                  modalImu,
                  <Tooltip title="发现未关联或关联错了？点此顺手调整当日该项圈关联的狗狗（与样本列表页实时同步）">
                    <Button
                      size="small"
                      type={isUnbound ? "primary" : "default"}
                      danger={isUnbound}
                      style={{ fontSize: 11, height: 22, padding: "0 8px" }}
                    >
                      🐕 {modalImu ? `${modalImu} → ${vidModal.dog!.dog_name}` : "项圈关联"} ▾
                    </Button>
                  </Tooltip>,
                );
              })()}
              {isSuper && (() => {
                const stSite = vidModal.dog!.site || data?.site || "";
                const hit = findHiddenMatch(curDay?.date || data?.date || "", stSite, vidModal.ev!.start_ts, vidModal.ev!.duration_s);
                return (
                  <Button
                    size="small"
                    danger={!hit}
                    type={hit ? "default" : "primary"}
                    style={{ fontSize: 11, height: 22, padding: "0 8px" }}
                    onClick={() => toggleHideClip(vidModal.ev!, vidModal.dog!.dog_name, stSite, Boolean(hit))}
                  >
                    {hit ? "已屏蔽 · 点击取消" : "🚫 屏蔽此片段"}
                  </Button>
                );
              })()}
              {canCalibrateCam && vidModal.info && (() => {
                const cams = vidModal.info.cameras && vidModal.info.cameras.length > 0 ? vidModal.info.cameras : [vidModal.info];
                const curC = (cams.find((x) => x.camera === vidModal.activeCam) || cams[0]) as { session_key?: string; raw_cam?: string; cam_map?: Record<string, number> } | undefined;
                if (!curC?.session_key) return null;
                return (
                  <Tooltip title="如果当前画面不是这只狗的笼位，点此直接校准本小时场次的机位映射（写入全局机位核对表，立即生效）">
                    <Button
                      size="small"
                      style={{ fontSize: 11, height: 22, padding: "0 8px" }}
                      onClick={() => openCamCalFor(curC)}
                    >
                      🎯 校准机位
                    </Button>
                  </Tooltip>
                );
              })()}
            </Space>
          ) : "视频复核"
        }
      >
        {vidModal.loading ? (
          <div style={{ textAlign: "center", padding: 48 }}><Spin tip="正在定位对应录像..." /></div>
        ) : vidModal.err ? (
          <Alert type="warning" showIcon message="无法播放该片段视频" description={vidModal.err} />
        ) : vidModal.info ? (() => {
          const cams = vidModal.info.cameras && vidModal.info.cameras.length > 0 ? vidModal.info.cameras : [vidModal.info];
          const curCam = cams.find((c) => c.camera === vidModal.activeCam) ?? vidModal.info;
          const triCtx =
            triCtxMode !== "off" && vidModal.dog && vidModal.ev
              ? buildTriStageContext(vidModal.dog.events || [], vidModal.ev, triCtxMode)
              : null;
          const rawVideoT0 = vidModal.ev ? vidModal.ev.start_ts - curCam.event_offset_s : 0;
          // 普通模式严格按事件起止；睡眠痒醒三段联看模式合并「①睡前状态 → ②抓挠打断 → ③挠后去向」连续播放
          const segStart = triCtx
            ? Math.max(0, triCtx.winStartTs - rawVideoT0)
            : Math.max(0, curCam.event_offset_s);
          const segEnd = triCtx
            ? Math.max(segStart + 2, triCtx.winEndTs - rawVideoT0)
            : vidModal.ev
              ? curCam.event_offset_s + vidModal.ev.duration_s
              : curCam.end_offset_s;
          const enhActive = !triCtx && enhMode !== "orig" && Boolean(enhInfo?.video_url) && enhInfo?.mode === enhMode;
          const activeSegStart = enhActive ? 0 : segStart;
          const activeSegEnd = enhActive ? Math.max(1, segEnd - segStart) : segEnd;
          const activeVideoSrc = enhActive ? enhInfo!.video_url : (blobUrlRef.current.get(curCam.video_url) || curCam.video_url);
          segRef.current = { s: activeSegStart, e: activeSegEnd };
          curSegMetaRef.current = triCtx && vidModal.ev
            ? {
                videoT0: rawVideoT0,
                evStartTs: vidModal.ev.start_ts,
                evDurS: vidModal.ev.duration_s,
                seq: vidModal.ev.seq,
                label: vidModal.ev.sleep ? "睡眠" : vidModal.ev.class_name,
              }
            : null;
          const modalDogStat = vidModal.dog ? getDogReviewStat(vidModal.dog, data?.site) : null;
          const modalSavedRev = (vidModal.dog && vidModal.ev)
            ? matchEventReview(vidModal.ev, dogReviewsMap.get(`${vidModal.dog.site || data?.site || ""}::${vidModal.dog.dog_name}`) ?? [])
            : null;
          const modalVerdictOpts = verdictOptionsForEvent(vidModal.ev);
          const quickTagPool = getTagPoolFor(revVerdict, vidModal.ev);
          const curVerdictKey: ReviewVerdict = revVerdict || defaultDraftVerdictForEvent(vidModal.ev);
          const curCustomSet = new Set(customTags[curVerdictKey] ?? []);
          return (
          <div style={{ display: "flex", gap: 16, alignItems: "stretch", flexWrap: "wrap" }}>
              {(() => {
                const _c = cams.find((x) => x.camera === vidModal.activeCam) || cams[0];
                const _h = (_c as { health?: { verdict: string; dark_frames?: number; sampled?: number; error?: string | null } | null } | undefined)?.health;
                if (!_h || _h.verdict === "ok") return null;
                const _fn = _c?.filename || "";
                return (
                  <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 8 }}
                    message={
                      _h.verdict === "blank"
                        ? `⚠️ 该小时录像已检测为全黑/断联（采样 ${_h.dark_frames ?? "?"}/${_h.sampled ?? "?"} 帧全黑）：${_fn}`
                        : _h.verdict === "partial"
                        ? `⚠️ 该小时录像部分时段黑屏/断联（采样 ${_h.dark_frames ?? "?"}/${_h.sampled ?? "?"} 帧全黑）：${_fn}`
                        : `⚠️ 该小时录像文件已损坏（${_h.error || "无法解码"}）：${_fn}`
                    }
                  />
                );
              })()}
          <div style={{ flex: "1 1 740px", minWidth: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 5, marginBottom: 6 }}>
              <Space size={8} wrap>
                {cams.length > 1 ? (
                  <Space size={4}>
                    <Text type="secondary" style={{ fontSize: 12 }}>视角：</Text>
                    <Segmented
                      size="small"
                      value={curCam.camera}
                      onChange={(v) => {
                        const cam = String(v);
                        const siteKey = vidModal.dog?.site || "";
                        const dogKey = `${siteKey}:${vidModal.dog?.dog_name || ""}`;
                        localStorage.setItem(`app_delivery_cam_dog:${dogKey}`, cam);
                        localStorage.setItem(`app_delivery_cam_site:${siteKey}`, cam);
                        setVidModal((o) => ({ ...o, activeCam: cam }));
                      }}
                      options={cams.map((c) => ({
                        label: c.label || (c.camera === vidModal.info?.camera ? `${c.camera} (主)` : c.camera),
                        value: c.camera,
                      }))}
                    />
                  </Space>
                ) : (
                  <Tag color="blue">{curCam.label || curCam.camera || "cam"}</Tag>
                )}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  文件：{curCam.filename}{(curCam.stitched_files || 1) > 1 ? ` +${(curCam.stitched_files || 1) - 1}段跨整点续接` : ""}（{(segStart + (curCam.clip_base_s || 0)).toFixed(1)}s – {(segEnd + (curCam.clip_base_s || 0)).toFixed(1)}s）
                </Text>
              </Space>
              {vidModal.dog && vidModal.list.length > 1 && (
                <Space size={4}>
                  <Button
                    size="small"
                    icon={<StepBackwardOutlined />}
                    disabled={vidModal.idx <= 0}
                    onClick={() => void openVideoFor(vidModal.dog!, vidModal.list[vidModal.idx - 1], vidModal.list)}
                  >
                    上一条
                  </Button>
                  <Button
                    size="small"
                    icon={<StepForwardOutlined />}
                    disabled={vidModal.idx < 0 || vidModal.idx >= vidModal.list.length - 1}
                    onClick={() => void openVideoFor(vidModal.dog!, vidModal.list[vidModal.idx + 1], vidModal.list)}
                  >
                    下一条
                  </Button>
                </Space>
              )}
              <Space size={[5, 4]} wrap align="center" style={{ width: "100%" }}>
                <Segmented
                  size="small"
                  value={playRate}
                  onChange={(v) => { const r = Number(v); setPlayRate(r); localStorage.setItem(RATE_KEY, String(r)); }}
                  options={[0.5, 1, 2, 4, 8, 16].map((r) => ({ label: `${r}×`, value: r }))}
                />
                <Checkbox
                  style={{ whiteSpace: "nowrap", marginInlineEnd: 2 }}
                  checked={loopSeg}
                  onChange={(e) => { setLoopSeg(e.target.checked); localStorage.setItem(LOOP_KEY, e.target.checked ? "1" : "0"); }}
                >
                  循环
                </Checkbox>
                <Button size="small" onClick={() => { if (videoRef.current) { videoRef.current.currentTime = activeSegStart; void videoRef.current.play(); } }}>
                  重播
                </Button>
                <Button size="small" onClick={() => { if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 5); }}>
                  -5s
                </Button>
                <Button size="small" onClick={() => { if (videoRef.current) videoRef.current.currentTime += 5; }}>
                  +5s
                </Button>
                <Tooltip title="拼接前后片段连续播放：查起止边界误差与附近模型漏识别的抓挠（选择会自动记住）">
                  <Segmented
                    size="small"
                    value={triCtxMode}
                    onChange={(v) => {
                      const nextM = v as "off" | "pad" | "std" | "wide";
                      updateTriCtxMode(nextM, true);
                      if (vidModal.dog && vidModal.ev) {
                        void openVideoFor(vidModal.dog, vidModal.ev, vidModal.list, true, nextM);
                      }
                    }}
                    options={[
                      { label: "仅本段", value: "off" },
                      { label: "前后15s", value: "pad" },
                      { label: "🛌三段联看", value: "std" },
                      { label: "前后60s", value: "wide" },
                    ]}
                  />
                </Tooltip>
                <Tooltip title="针对夜间/昏暗/黑狗毛发画面，实时用伽马曲线提亮暗部细节且不爆白亮处">
                  <Segmented
                    size="small"
                    value={darkBoost}
                    onChange={(v) => setDarkBoost(v as "off" | "mid" | "high")}
                    options={[
                      { label: "原画", value: "off" },
                      { label: "🌙 提亮", value: "mid" },
                      { label: "☀ 强提亮", value: "high" },
                    ]}
                  />
                </Tooltip>
                <Tooltip title="实时边缘锐化（不脑补假细节），配合 3× 放大更容易看清动作轮廓">
                  <Checkbox
                    style={{ whiteSpace: "nowrap" }}
                    checked={sharpenOn}
                    onChange={(e) => setSharpenOn(e.target.checked)}
                  >
                    锐化
                  </Checkbox>
                </Tooltip>
                <Tooltip title="对当前事件短片做后端处理并缓存：物理增强（hqdn3d降噪+CLAHE，零脑补）vs AI 超分（Real-ESRGAN GPU，更锐利但需与原片/物理增强对照防误判）">
                  <Space size={4} style={{ display: "inline-flex", alignItems: "center" }}>
                    <Segmented
                      size="small"
                      disabled={enhLoading}
                      value={enhMode}
                      onChange={(v) => void requestEnhance(v as EnhMode, curCam, segStart, segEnd)}
                      options={[
                        { label: "原片", value: "orig" },
                        { label: "✨ 物理增强", value: "phys" },
                        { label: "🤖 AI 超分", value: "sr" },
                      ]}
                    />
                    {enhLoading && <Spin size="small" />}
                    {!enhLoading && enhActive && enhInfo && (
                      <Tag color={enhInfo.mode === "phys" ? "cyan" : "purple"} style={{ margin: 0, fontSize: 10.5, whiteSpace: "nowrap" }}>
                        {enhInfo.roi ? "局部 · " : ""}
                        {enhInfo.mode === "phys" ? "零脑补" : `${enhInfo.width ?? ""}×${enhInfo.height ?? ""}`}
                        {enhInfo.cached ? " · 缓存" : ` · ${enhInfo.elapsed_s}s`}
                      </Tag>
                    )}
                  </Space>
                </Tooltip>

              </Space>
            </div>
            <div
              ref={videoWrapRef}
              style={{
                position: "relative",
                width: "100%",
                maxHeight: triCtx ? "calc(100vh - 345px)" : "calc(100vh - 295px)",
                background: "#000",
                borderRadius: 6,
                overflow: "hidden",
                userSelect: "none",
              }}
            >
              {/* 隐藏 SVG 伽马暗部增强滤镜：只抬升暗部像素，保护亮部不过曝 */}
              <svg width="0" height="0" style={{ position: "absolute", pointerEvents: "none" }} aria-hidden="true">
                <defs>
                  <filter id="ad-gamma-mid" colorInterpolationFilters="sRGB">
                    <feComponentTransfer>
                      <feFuncR type="gamma" amplitude="1.15" exponent="0.58" offset="0.02" />
                      <feFuncG type="gamma" amplitude="1.15" exponent="0.58" offset="0.02" />
                      <feFuncB type="gamma" amplitude="1.15" exponent="0.58" offset="0.02" />
                    </feComponentTransfer>
                  </filter>
                  <filter id="ad-gamma-high" colorInterpolationFilters="sRGB">
                    <feComponentTransfer>
                      <feFuncR type="gamma" amplitude="1.32" exponent="0.40" offset="0.04" />
                      <feFuncG type="gamma" amplitude="1.32" exponent="0.40" offset="0.04" />
                      <feFuncB type="gamma" amplitude="1.32" exponent="0.40" offset="0.04" />
                    </feComponentTransfer>
                  </filter>
                  <filter id="ad-sharpen" colorInterpolationFilters="sRGB">
                    <feConvolveMatrix
                      order="3"
                      preserveAlpha="true"
                      kernelMatrix="0 -0.8 0 -0.8 4.2 -0.8 0 -0.8 0"
                    />
                  </filter>
                </defs>
              </svg>
              <video
                ref={videoRef}
                key={`${activeVideoSrc}#${enhMode}#${activeSegStart}`}
                src={activeVideoSrc}
                controls
                autoPlay
                loop={loopSeg && enhActive}
                style={{
                  width: "100%",
                  maxHeight: triCtx ? "calc(100vh - 345px)" : "calc(100vh - 295px)",
                  display: "block",
                  background: "#000",
                  transformOrigin: "center center",
                  filter: [
                    darkBoost === "high"
                      ? "url(#ad-gamma-high) contrast(1.16) saturate(1.1)"
                      : darkBoost === "mid"
                        ? "url(#ad-gamma-mid) contrast(1.08)"
                        : "",
                    sharpenOn ? "url(#ad-sharpen)" : "",
                  ].filter(Boolean).join(" ") || undefined,
                }}
                onLoadedMetadata={(e) => {
                  e.currentTarget.playbackRate = playRate;
                  const relSeek = pendingSeekRelRef.current;
                  pendingSeekRelRef.current = null;
                  const targetT = relSeek !== null
                    ? Math.max(activeSegStart, Math.min(activeSegEnd, activeSegStart + relSeek))
                    : activeSegStart;
                  e.currentTarget.currentTime = targetT;
                  void e.currentTarget.play().catch(() => {});
                }}
              />
              {triCtx && vidModal.ev && (
                <div
                  ref={segHudRef}
                  style={{
                    position: "absolute",
                    top: 8,
                    left: "50%",
                    transform: "translateX(-50%)",
                    pointerEvents: "none",
                    background: "rgba(0, 0, 0, 0.68)",
                    color: "rgba(255, 255, 255, 0.88)",
                    fontSize: 12,
                    padding: "3px 12px",
                    borderRadius: 12,
                    whiteSpace: "nowrap",
                    zIndex: 5,
                    backdropFilter: "blur(3px)",
                    border: "1px solid rgba(255, 255, 255, 0.22)",
                  }}
                >
                  ★ 当前段 #{vidModal.ev.seq}
                </div>
              )}
              <div
                style={{
                  position: "absolute",
                  top: 8,
                  right: 10,
                  pointerEvents: "none",
                  background: "rgba(0,0,0,0.58)",
                  color: vidZoom > 1.05 ? "#ffd666" : "rgba(255,255,255,0.85)",
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 10,
                  backdropFilter: "blur(2px)",
                }}
              >
                {vidZoom > 1.05
                  ? `🔍 ${vidZoom.toFixed(1)}× · 拖动平移 · 滚轮缩放 · 点击还原`
                  : "🔍 点击画面任意处局部放大 3×"}
              </div>
            </div>
            {triCtx && (
              <div
                style={{
                  marginTop: 5,
                  padding: "4px 6px",
                  borderRadius: 6,
                  background: "rgba(255,255,255,0.03)",
                  border: "1px solid rgba(255,133,192,0.28)",
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr 1fr",
                  gap: 6,
                }}
              >
                <div
                  ref={stageCard1Ref}
                  onClick={() => {
                    if (videoRef.current) {
                      videoRef.current.currentTime = Math.max(0, triCtx.stage1StartTs - rawVideoT0);
                      void videoRef.current.play().catch(() => {});
                    }
                  }}
                  style={{
                    cursor: "pointer",
                    padding: "4px 8px",
                    borderRadius: 5,
                    background: "rgba(146,84,222,0.16)",
                    borderLeft: "3px solid #b37feb",
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: "#efdbff" }}>{triCtx.stage1Title}</div>
                  <div style={{ fontSize: 10.5, opacity: 0.78 }}>{triCtx.stage1Sub} · {triCtx.stage1Hint}</div>
                </div>
                <div
                  ref={stageCard2Ref}
                  onClick={() => {
                    if (videoRef.current) {
                      videoRef.current.currentTime = Math.max(0, triCtx.stage2StartTs - rawVideoT0);
                      void videoRef.current.play().catch(() => {});
                    }
                  }}
                  style={{
                    cursor: "pointer",
                    padding: "4px 8px",
                    borderRadius: 5,
                    background: "rgba(250, 219, 20, 0.16)",
                    borderLeft: "4px solid #fadb14",
                    outline: "1px solid rgba(250, 219, 20, 0.38)",
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 800, color: "#fff1b8" }}>{triCtx.stage2Title}</div>
                  <div style={{ fontSize: 10.5, color: "#ffe58f" }}>{triCtx.stage2Sub} · {triCtx.stage2Hint}</div>
                </div>
                <div
                  ref={stageCard3Ref}
                  onClick={() => {
                    if (videoRef.current) {
                      videoRef.current.currentTime = Math.max(0, triCtx.stage3StartTs - rawVideoT0);
                      void videoRef.current.play().catch(() => {});
                    }
                  }}
                  style={{
                    cursor: "pointer",
                    padding: "4px 8px",
                    borderRadius: 5,
                    background: "rgba(255,255,255,0.05)",
                    borderLeft: `3px solid ${triCtx.stage3Color}`,
                  }}
                >
                  <div style={{ fontSize: 11.5, fontWeight: 700, color: triCtx.stage3Color }}>{triCtx.stage3Title}</div>
                  <div style={{ fontSize: 10.5, opacity: 0.82 }}>{triCtx.stage3Sub} · {triCtx.stage3Hint}</div>
                </div>
              </div>
            )}
            {vidModal.ev && (() => {
              // 视频时间 -> unix 秒：普通模式只画事件本身；三段联看模式同步展开「前序睡眠 → 抓挠打断 → 挠后去向」完整波形并分区着色
              const t0 = vidModal.ev.start_ts - (enhActive ? 0 : curCam.event_offset_s);
              const clipMaxEndTs = curCam.clip_len_s ? rawVideoT0 + curCam.clip_len_s : wsFallback();
              function wsFallback() { return (triCtx ? Math.max(rawVideoT0, triCtx.winStartTs) : vidModal.ev!.start_ts) + 1800; }
              const ws = triCtx ? Math.max(rawVideoT0, triCtx.winStartTs) : vidModal.ev.start_ts;
              const we = triCtx
                ? Math.min(triCtx.winEndTs, clipMaxEndTs, ws + 1800)
                : Math.min(ws + vidModal.ev.duration_s, clipMaxEndTs, ws + 1800);
              const waveDt = vidModal.ev.start_time?.slice(0, 10) || data?.date || "";
              const waveSt = vidModal.dog?.site || data?.site || "";
              const waveImu = vidModal.ev.source_imu || curCam.imu;
              return (
                <DeliveryImuWave
                  date={waveDt}
                  site={waveSt}
                  imu={waveImu}
                  imuNode={renderImuBindingPopover(
                    waveDt,
                    waveSt,
                    waveImu,
                    <Tooltip title="点击顺手调整该项圈当日关联的狗狗（同步更新样本列表并重算）">
                      <span><ImuTag imu={waveImu} interactive /></span>
                    </Tooltip>,
                  )}
                  winStartTs={ws}
                  winEndTs={we}
                  evStartTs={vidModal.ev.start_ts}
                  evDurS={vidModal.ev.duration_s}
                  evSeq={vidModal.ev.seq}
                  evLabel={vidModal.ev.sleep ? "睡眠" : vidModal.ev.class_name}
                  videoT0={t0}
                  videoRef={videoRef}
                  color={CLS_COLORS[vidModal.ev.class_id]}
                  zones={triCtx?.zones}
                />
              );
            })()}
          </div>

          {/* 右侧人工复核确认面板：抓挠 / 非抓挠 + 快捷原因 + 自由解释说明 */}
          <div
            style={{
              flex: "0 0 336px",
              width: 336,
              background: token.colorFillQuaternary,
              border: `1px solid ${modalSavedRev ? (VERDICT_META[modalSavedRev.verdict]?.borderHex ?? "#52c41a") : token.colorBorderSecondary}`,
              borderRadius: 8,
              padding: 12,
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <Text strong style={{ fontSize: 13.5 }}>📝 人工复核确认</Text>
                {modalSavedRev ? (
                  <Tag color={VERDICT_META[modalSavedRev.verdict]?.tagColor ?? "processing"} style={{ margin: 0, fontWeight: 700 }}>
                    {VERDICT_META[modalSavedRev.verdict]?.full ?? modalSavedRev.verdict}
                  </Tag>
                ) : (
                  <Tag color="warning" style={{ margin: 0 }}>⏳ 待确认</Tag>
                )}
              </div>

              {modalDogStat && (() => {
                const isScEv = (vidModal.ev?.class_id ?? 3) === 3 && clsFilter === 3;
                if (isScEv) {
                  return (
                    <div
                      style={{
                        fontSize: 12,
                        padding: "5px 8px",
                        borderRadius: 6,
                        background: modalDogStat.done ? "rgba(82,196,26,0.16)" : "rgba(255,255,255,0.04)",
                        border: `1px solid ${modalDogStat.done ? "rgba(82,196,26,0.5)" : token.colorBorderSecondary}`,
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <span>
                        {vidModal.dog?.dog_name} 抓挠进度：
                        <b style={{ marginLeft: 4, color: modalDogStat.done ? "#73d13d" : "#ffd666" }}>
                          {modalDogStat.reviewedScratches} / {modalDogStat.totalScratches}
                        </b>
                      </span>
                      <span style={{ fontSize: 11, color: token.colorTextSecondary }}>
                        {modalDogStat.done ? "🏅 本犬抓挠已全确认" : `真${modalDogStat.trueScratches} · 非${modalDogStat.falseScratches}${modalDogStat.unsureScratches > 0 ? ` · 不确定${modalDogStat.unsureScratches}` : ""}`}
                      </span>
                    </div>
                  );
                }
                const listItems = vidModal.list.length > 0 ? vidModal.list : (vidModal.dog?.events ?? []);
                const dItems = dogReviewsMap.get(modalDogStat.dKey) ?? [];
                let revN = 0;
                const vCount: Record<string, number> = {};
                for (const e of listItems) {
                  const m = matchEventReview(e, dItems);
                  if (m) {
                    revN++;
                    vCount[m.verdict] = (vCount[m.verdict] ?? 0) + 1;
                  }
                }
                const totN = listItems.length;
                const allDone = totN > 0 && revN >= totN;
                const scopeLbl = clsFilter === SLEEP_FILTER ? "睡眠" : clsFilter === 1 ? "静止" : clsFilter === 2 ? "活动" : clsFilter === 0 ? "未佩戴" : clsFilter === -1 ? "全部" : (vidModal.ev?.class_name ?? "当前列表");
                const breakdown = modalVerdictOpts
                  .filter((vk) => (vCount[vk] ?? 0) > 0)
                  .map((vk) => `${VERDICT_META[vk].label}${vCount[vk]}`)
                  .join(" · ");
                return (
                  <div
                    style={{
                      fontSize: 12,
                      padding: "5px 8px",
                      borderRadius: 6,
                      background: allDone ? "rgba(82,196,26,0.16)" : "rgba(255,255,255,0.04)",
                      border: `1px solid ${allDone ? "rgba(82,196,26,0.5)" : token.colorBorderSecondary}`,
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <span>
                      {vidModal.dog?.dog_name} {scopeLbl}进度：
                      <b style={{ marginLeft: 4, color: allDone ? "#73d13d" : "#ffd666" }}>
                        {revN} / {totN}
                      </b>
                    </span>
                    <span style={{ fontSize: 11, color: token.colorTextSecondary }}>
                      {allDone ? `🏅 本犬${scopeLbl}已全核` : (breakdown || `待核 ${Math.max(0, totN - revN)} 条`)}
                    </span>
                  </div>
                );
              })()}

              <div>
                <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 6 }}>
                  1. 选择结论（点击即保存，快捷键{" "}
                  {modalVerdictOpts.map((vk, idx) => (
                    <span key={vk}>
                      {idx > 0 ? " / " : ""}
                      <Tag style={{ margin: 0, fontSize: 11 }}>{idx + 1}</Tag> {VERDICT_META[vk].label}
                    </span>
                  ))}
                  ）：
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                  {modalVerdictOpts.map((vk) => {
                    const vm = VERDICT_META[vk];
                    const active = revVerdict === vk;
                    const icon = vm.kind === "unsure"
                      ? <QuestionCircleFilled />
                      : vm.kind === "neg"
                        ? <CloseCircleFilled />
                        : <CheckCircleFilled />;
                    return (
                      <Button
                        key={vk}
                        size="middle"
                        loading={revSaving && active}
                        icon={icon}
                        style={
                          active
                            ? { background: vm.activeBg, borderColor: vm.activeBorder, color: "#fff", fontWeight: 700, height: 38, padding: "0 6px" }
                            : { borderColor: vm.idleBorder, color: vm.idleText, height: 38, padding: "0 6px" }
                        }
                        onClick={() => {
                          const pool = getTagPoolFor(vk, vidModal.ev);
                          const keep = revTags.filter((t) => pool.includes(t));
                          setRevVerdict(vk);
                          setRevTags(keep);
                          void saveModalReview(vk, keep, revNote, false);
                        }}
                      >
                        {vm.label}
                      </Button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 6 }}>
                  2. 快捷标签（可多选，没有对应项可在下方写说明）：
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                  {quickTagPool.map((tg) => {
                    const on = revTags.includes(tg);
                    const isCustom = curCustomSet.has(tg);
                    const autoVerdict: ReviewVerdict = revVerdict || (() => {
                      for (const vk of modalVerdictOpts) {
                        if ((BUILTIN_TAGS_BY_VERDICT[vk] ?? []).includes(tg)) return vk;
                      }
                      return curVerdictKey;
                    })();
                    return (
                      <Tag
                        key={tg}
                        closable={isCustom}
                        onClose={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          void handleRemoveCustomTag(curVerdictKey, tg);
                        }}
                        color={on ? (VERDICT_META[autoVerdict]?.tagColor ?? "processing") : undefined}
                        style={{
                          margin: 0,
                          cursor: "pointer",
                          userSelect: "none",
                          fontSize: 11.5,
                          padding: "2px 6px",
                          borderStyle: on ? "solid" : "dashed",
                          whiteSpace: isCustom ? "normal" : "nowrap",
                          lineHeight: 1.35,
                          maxWidth: "100%",
                        }}
                        onClick={() => {
                          const nextT = on ? revTags.filter((x) => x !== tg) : [...revTags, tg];
                          let nextNote = revNote;
                          if (isCustom) {
                            const cur = revNote.trim();
                            if (!on) {
                              if (!cur.includes(tg)) {
                                nextNote = cur ? `${cur}；${tg}` : tg;
                              }
                            } else {
                              // 取消勾选自定义标签时，顺便从解释说明中移除该段文字
                              const parts = cur
                                .split(/[；;]+/)
                                .map((s) => s.trim())
                                .filter((s) => s && s !== tg);
                              nextNote = parts.join("；");
                            }
                            setRevNote(nextNote);
                          }
                          setRevVerdict(autoVerdict);
                          setRevTags(nextT);
                          void saveModalReview(autoVerdict, nextT, nextNote, false);
                        }}
                      >
                        {on ? `✓ ${tg}` : tg}
                      </Tag>
                    );
                  })}
                  {addingTag ? (
                    <Space size={4} style={{ display: "inline-flex", alignItems: "center" }}>
                      <Input
                        size="small"
                        autoFocus
                        value={newTagInput}
                        maxLength={80}
                        placeholder="输入自定义标签/常用说明回车"
                        style={{ width: 190, height: 24, fontSize: 11.5 }}
                        onChange={(e) => setNewTagInput(e.target.value)}
                        onPressEnter={() => void handleAddCustomTag()}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setAddingTag(false);
                            setNewTagInput("");
                          }
                        }}
                      />
                      <Button size="small" type="primary" style={{ height: 22, padding: "0 6px", fontSize: 11 }} onClick={() => void handleAddCustomTag()}>
                        确定
                      </Button>
                      <Button size="small" style={{ height: 22, padding: "0 6px", fontSize: 11 }} onClick={() => { setAddingTag(false); setNewTagInput(""); }}>
                        取消
                      </Button>
                    </Space>
                  ) : (
                    <Tag
                      style={{
                        margin: 0,
                        cursor: "pointer",
                        userSelect: "none",
                        fontSize: 11.5,
                        padding: "1px 7px",
                        borderStyle: "dashed",
                        color: "#69b1ff",
                        borderColor: "rgba(105,177,255,0.55)",
                        background: "rgba(22,119,255,0.08)",
                      }}
                      onClick={() => { setAddingTag(true); setNewTagInput(""); }}
                    >
                      + 添加标签
                    </Tag>
                  )}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 4 }}>
                  3. 解释说明（复杂动作、起止问题或无对应类别请直接描述）：
                </div>
                <Input.TextArea
                  rows={4}
                  value={revNote}
                  onChange={(e) => setRevNote(e.target.value)}
                  onBlur={() => {
                    if (revVerdict && revNote !== (modalSavedRev?.note ?? "")) {
                      void saveModalReview(revVerdict, revTags, revNote, false);
                    }
                  }}
                  placeholder={
                    (vidModal.ev?.class_id ?? 3) === 1
                      ? "例如：前2分钟趴着睁眼张望，后面才闭眼熟睡；或呼吸平稳偶有抽动..."
                      : (vidModal.ev?.class_id ?? 3) === 2
                        ? "例如：正在走动进食，中间夹杂了2s后腿抓挠但未单独切出..."
                        : "例如：前面9s蹲坐摇头张望，后面4s才是真抓挠；或抱着狗狗拍它、趴着蹭垫子等复杂情况..."
                  }
                  style={{ fontSize: 12.5 }}
                />
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
              <Button
                type="primary"
                block
                loading={revSaving}
                disabled={!revVerdict}
                icon={<StepForwardOutlined />}
                onClick={() => {
                  if (!revVerdict) {
                    message.warning(`请先选择「${modalVerdictOpts.map((k) => VERDICT_META[k].label).join("」、「")}」`);
                    return;
                  }
                  void saveModalReview(revVerdict, revTags, revNote, true);
                }}
              >
                保存并跳到下一条待确认
              </Button>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <Button
                  size="small"
                  block
                  disabled={!revVerdict}
                  loading={revSaving}
                  onClick={() => {
                    if (revVerdict) void saveModalReview(revVerdict, revTags, revNote, false);
                  }}
                >
                  保存说明
                </Button>
                {modalSavedRev && (
                  <Button
                    size="small"
                    danger
                    ghost
                    onClick={() => {
                      setRevVerdict("");
                      setRevTags([]);
                      setRevNote("");
                      void saveModalReview("", [], "", false);
                    }}
                  >
                    撤销确认
                  </Button>
                )}
              </div>
              {modalSavedRev?.updated_at && (
                <Text type="secondary" style={{ fontSize: 11, textAlign: "right" }}>
                  已保存于 {modalSavedRev.updated_at}
                </Text>
              )}
            </div>
          </div>
          </div>
          );
        })() : null}
      </Modal>

      <Modal
        title="勾选要补增的待处理日期"
        open={backfillModalOpen}
        onCancel={() => setBackfillModalOpen(false)}
        width={680}
        okText={backfillForce && isTestModel
          ? `强制覆盖重跑所选（${pickedStats.count} 天 · ${pickedStats.dogDays} 只狗次）`
          : `开始补增所选（${pickedStats.count} 天 · ${pickedStats.dogDays} 只狗次）`}
        okButtonProps={{
          icon: <ThunderboltOutlined />,
          danger: Boolean(backfillForce && isTestModel),
          disabled: pickedStats.count === 0 || !!batchStatus?.running,
        }}
        onOk={() => {
          if (pickedStats.dates.length === 0) return;
          const doForce = Boolean(backfillForce && isTestModel);
          setBackfillModalOpen(false);
          void startBatchGenerate(undefined, undefined, pickedStats.dates, doForce);
        }}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Space size={6} wrap>
              {curMonthPending.days.length > 0 && (
                <Button
                  size="small"
                  onClick={() => setPickedDates(curMonthPending.days.map((d) => d.date))}
                >
                  仅选当前月（{curMonthPending.month} · {curMonthPending.days.length}天）
                </Button>
              )}
              <Button
                size="small"
                onClick={() => setPickedDates(modalPoolDays.map((d) => d.date))}
              >
                全选全部（{modalPoolDays.length}天）
              </Button>
              <Button size="small" onClick={() => setPickedDates([])}>
                清空
              </Button>
              {isTestModel && (
                <Checkbox
                  checked={backfillForce}
                  onChange={(e) => setBackfillForce(e.target.checked)}
                >
                  <Text style={{ fontSize: 12, color: backfillForce ? "#ff7875" : "#faad14" }}>
                    显示已缓存日期（强制覆盖重跑）
                  </Text>
                </Checkbox>
              )}
            </Space>
            <Text type="secondary" style={{ fontSize: 12 }}>
              已选 <Text strong>{pickedStats.count}</Text> 天 / {backfillForce && isTestModel ? "重跑" : "待补"} <Text strong>{pickedStats.dogDays}</Text> 只狗次
              {backfillForce && isTestModel ? "（将强制覆盖测试缓存）" : "（已缓存的狗自动 0 秒跳过）"}
            </Text>
          </div>

          <div style={{ maxHeight: 420, overflowY: "auto", paddingRight: 4 }}>
            <Space direction="vertical" size={10} style={{ width: "100%" }}>
              {pendingByMonth.map((grp) => {
                const grpDates = grp.days.map((d) => d.date);
                const pickedInGrp = grpDates.filter((dt) => pickedDates.includes(dt)).length;
                const allChecked = pickedInGrp === grpDates.length && grpDates.length > 0;
                const indeterminate = pickedInGrp > 0 && pickedInGrp < grpDates.length;
                return (
                  <Card
                    key={grp.month}
                    size="small"
                    styles={{ body: { padding: "8px 12px" } }}
                    title={
                      <Space size={8}>
                        <Checkbox
                          checked={allChecked}
                          indeterminate={indeterminate}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setPickedDates((prev) => Array.from(new Set([...prev, ...grpDates])));
                            } else {
                              const rm = new Set(grpDates);
                              setPickedDates((prev) => prev.filter((dt) => !rm.has(dt)));
                            }
                          }}
                        >
                          <Text strong>{grp.month}</Text>
                        </Checkbox>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          共 {grp.days.length} 天待补 · {grp.dogDays} 只狗次（已选 {pickedInGrp}/{grp.days.length}）
                        </Text>
                      </Space>
                    }
                  >
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(136px, 1fr))", gap: 6 }}>
                      {grp.days.map((d) => {
                        const checked = pickedDates.includes(d.date);
                        const isPartial = d.cached_dogs > 0;
                        return (
                          <div
                            key={d.date}
                            onClick={() =>
                              setPickedDates((prev) =>
                                prev.includes(d.date) ? prev.filter((x) => x !== d.date) : [...prev, d.date],
                              )
                            }
                            style={{
                              padding: "4px 8px",
                              borderRadius: 6,
                              cursor: "pointer",
                              border: `1px solid ${checked ? token.colorPrimary : token.colorBorderSecondary}`,
                              background: checked ? "rgba(114,46,209,0.14)" : token.colorFillQuaternary,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 4,
                            }}
                          >
                            <Checkbox checked={checked} style={{ pointerEvents: "none" }}>
                              <span style={{ fontSize: 12 }}>{d.date.slice(5)}</span>
                            </Checkbox>
                            <Tag
                              color={isPartial ? "gold" : "default"}
                              style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: "16px", padding: "0 4px" }}
                            >
                              {d.cached_dogs}/{d.dogs.length}
                            </Tag>
                          </div>
                        );
                      })}
                    </div>
                  </Card>
                );
              })}
            </Space>
          </div>
        </Space>
      </Modal>

      {/* 超级管理员：已屏蔽片段总览与恢复 */}
      <Modal
        title={`已屏蔽片段管理（${hiddenClips.length} 条 · 仅超级管理员可见）`}
        open={hiddenModalOpen}
        onCancel={() => setHiddenModalOpen(false)}
        footer={null}
        width={820}
      >
        {hiddenClips.length === 0 ? (
          <div style={{ padding: "24px 0", textAlign: "center", color: token.colorTextSecondary }}>
            暂无已屏蔽的片段
          </div>
        ) : (
          <Table
            size="small"
            rowKey="key"
            pagination={{ pageSize: 10, showSizeChanger: false }}
            dataSource={hiddenClips}
            columns={[
              { title: "日期", dataIndex: "date", width: 105 },
              { title: "场地", dataIndex: "site", width: 95 },
              { title: "狗狗", dataIndex: "dog_name", width: 90 },
              {
                title: "开始时间",
                key: "st",
                width: 155,
                render: (_: unknown, h) => h.start_time ? h.start_time.replace("T", " ").slice(0, 19) : String(h.start_ts),
              },
              { title: "时长", dataIndex: "duration_s", width: 65, render: (v: number) => `${v}s` },
              { title: "原因", dataIndex: "reason", ellipsis: true },
              {
                title: "操作",
                key: "op",
                width: 105,
                render: (_: unknown, h) => (
                  <Button size="small" type="primary" ghost onClick={() => void unhideByItem(h)}>
                    取消屏蔽
                  </Button>
                ),
              },
            ]}
          />
        )}
      </Modal>
      {/* 全局机位核对校准（作用于当前小时场次，写入 session_cam_maps） */}
      <Modal
        title={`机位核对校准（全局生效 · 看画面点选对应狗狗即可）`}
        open={camCal.open}
        onCancel={() => { pauseAllCamCal(); setCamCal((o) => ({ ...o, open: false })); }}
        onOk={() => { pauseAllCamCal(); void saveCamCal(); }}
        okText="保存并刷新画面"
        confirmLoading={camCal.saving}
        width={980}
      >
        {(() => {
          const targetRoom = currentRoomOfDog(vidModal.ev?.source_imu);
          const dogName = vidModal.dog?.dog_name || "当前狗";
          return (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
                <div style={{ fontSize: 12, color: token.colorTextSecondary }}>
                  场次：<code>{camCal.sessionKey}</code>
                  {vidModal.dog && vidModal.ev && (
                    <> · 正在核对：<b>{dogName}</b>{targetRoom ? `（${targetRoom}号笼）` : ""} · <code>{vidModal.ev.source_imu}</code> · {vidModal.ev.start_time.replace("T", " ").slice(11, 19)} · {vidModal.ev.duration_s}s</>
                  )}
                  <br />
                  👉 只需找到画面动作和 IMU 波形对得上的那一路，点击它下面的 <b>「选这路为 {dogName}」</b>（系统会自动对调），再点右下角 <b>「保存并刷新画面」</b> 即可。
                </div>
                <Space size={6}>
                  <Button size="small" type="primary" onClick={playAllCamCal}>▶ 全部同时播放</Button>
                  <Button size="small" onClick={pauseAllCamCal}>⏸ 全部暂停</Button>
                  <Segmented
                    size="small"
                    value={camCalSpeed}
                    onChange={(v) => applyCamCalSpeed(Number(v))}
                    options={[
                      { label: "0.5×", value: 0.5 },
                      { label: "1×", value: 1 },
                      { label: "2×", value: 2 },
                      { label: "3×", value: 3 },
                    ]}
                  />
                </Space>
              </div>
              {camCal.loading ? (
                <div style={{ padding: "36px 0", textAlign: "center" }}><Spin tip="正在加载三路同刻画面..." /></div>
              ) : (
                <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(3, Math.max(1, camCal.groupCams.length))}, 1fr)`, gap: 12 }}>
                  {camCal.groupCams.map((c) => {
                    const pv = camCal.previews.find((x) => x.raw_cam === `cam${c}`);
                    const mappedRoom = camCal.mapping[String(c)] ?? c;
                    const isSelectedForDog = targetRoom != null && mappedRoom === targetRoom;
                    return (
                      <div
                        key={c}
                        style={{
                          border: isSelectedForDog ? "2px solid #52c41a" : `1px solid ${token.colorBorderSecondary}`,
                          borderRadius: 8,
                          padding: 8,
                          background: isSelectedForDog ? "rgba(82,196,26,0.08)" : "rgba(0,0,0,0.22)",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6, fontSize: 12 }}>
                          <span>
                            文件名 <code>cam{c}</code>
                            {isSelectedForDog && <Tag color="success" style={{ marginLeft: 6, fontSize: 11 }}>当前已选为 {dogName}</Tag>}
                          </span>
                          {pv?.health && pv.health.verdict !== "ok" && (
                            <Tag color="error" style={{ margin: 0, fontSize: 11 }}>
                              {pv.health.verdict === "blank" ? "全黑/断联" : pv.health.verdict === "partial" ? "部分黑屏" : "损坏"}
                            </Tag>
                          )}
                        </div>
                        {pv ? (
                          <video
                            ref={(el) => {
                              camCalRefs.current[c] = el;
                              if (el && (isSelectedForDog || !camCalWaveRef.current)) {
                                camCalWaveRef.current = el;
                              }
                            }}
                            key={pv.video_url}
                            src={pv.video_url}
                            muted
                            loop
                            preload="auto"
                            playsInline
                            style={{ width: "100%", height: 185, objectFit: "cover", borderRadius: 4, background: "#000", display: "block", cursor: "pointer" }}
                            onClick={() => {
                              const anyPlaying = camCal.groupCams.some((gc) => {
                                const gel = camCalRefs.current[gc];
                                return gel && !gel.paused;
                              });
                              if (anyPlaying) pauseAllCamCal();
                              else playAllCamCal();
                            }}
                            onLoadedMetadata={(e) => {
                              const el = e.currentTarget;
                              el.playbackRate = camCalSpeed;
                              const _s0 = pv.event_offset_s;
                              if (_s0 > 0 && Number.isFinite(el.duration) && _s0 < el.duration) {
                                el.currentTime = _s0;
                              }
                            }}
                            onTimeUpdate={(e) => {
                              const el = e.currentTarget;
                              const _s0 = pv.event_offset_s;
                              const _s1 = _s0 + Math.max(2, vidModal.ev?.duration_s || 0);
                              if (_s1 > _s0 && el.currentTime >= _s1) {
                                el.currentTime = _s0;
                              }
                              if (isSelectedForDog) {
                                // 拖动波形播放头时，同步另外两路画面到同一相对时刻
                                const rel = el.currentTime - _s0;
                                for (const oc of camCal.groupCams) {
                                  if (oc === c) continue;
                                  const oel = camCalRefs.current[oc];
                                  const opv = camCal.previews.find((x) => x.raw_cam === `cam${oc}`);
                                  if (oel && opv && Number.isFinite(oel.duration)) {
                                    const targetT = Math.max(0, Math.min(oel.duration - 0.1, opv.event_offset_s + rel));
                                    if (Math.abs(oel.currentTime - targetT) > 0.35) {
                                      oel.currentTime = targetT;
                                    }
                                  }
                                }
                              }
                            }}
                          />
                        ) : (
                          <div style={{ width: "100%", height: 185, borderRadius: 4, background: "#111", display: "flex", alignItems: "center", justifyContent: "center", color: "#888", fontSize: 12 }}>
                            该时刻未找到 cam{c} 录像
                          </div>
                        )}
                        {targetRoom != null && (
                          <Button
                            size="small"
                            block
                            type={isSelectedForDog ? "primary" : "default"}
                            style={{ marginTop: 8, ...(isSelectedForDog ? { background: "#52c41a", borderColor: "#52c41a" } : {}) }}
                            onClick={() => pickCamForCurrentDog(c, targetRoom)}
                          >
                            {isSelectedForDog ? `✅ 已绑定为 ${dogName}（${targetRoom}号笼）` : `选这路为 ${dogName}（${targetRoom}号笼）`}
                          </Button>
                        )}
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6, gap: 8 }}>
                          <span style={{ fontSize: 11, color: token.colorTextSecondary }}>微调对应笼位：</span>
                          <Select
                            size="small"
                            style={{ width: 150 }}
                            value={mappedRoom}
                            onChange={(v) => setCamCal((o) => ({ ...o, mapping: { ...o.mapping, [String(c)]: v } }))}
                            options={camCal.groupCams.map((r) => ({ value: r, label: CAGE_LABEL[r] || `${r} 号笼` }))}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {vidModal.ev && vidModal.dog && (() => {
                const _selKey = targetRoom != null
                  ? Object.keys(camCal.mapping).find((k) => camCal.mapping[k] === targetRoom)
                  : undefined;
                const _pv = (_selKey ? camCal.previews.find((x) => x.raw_cam === `cam${_selKey}`) : undefined) || camCal.previews[0];
                const _evT0 = vidModal.ev.start_ts;
                const _evDur = vidModal.ev.duration_s;
                const _ws = _pv ? Math.max(_evT0 - 3, _evT0 - _pv.event_offset_s) : _evT0 - 3;
                const _we = _pv ? _evT0 + _evDur + 3 : _evT0 + _evDur + 3;
                const _t0 = _pv ? _evT0 - _pv.event_offset_s : _evT0 - 3;
                if (_selKey && camCalRefs.current[Number(_selKey)]) {
                  camCalWaveRef.current = camCalRefs.current[Number(_selKey)];
                } else if (_pv) {
                  const _n = Number(_pv.raw_cam.replace("cam", ""));
                  camCalWaveRef.current = camCalRefs.current[_n] || null;
                }
                return (
                  <div style={{ marginTop: 12, paddingTop: 10, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
                    <DeliveryImuWave
                      date={vidModal.ev.start_time?.slice(0, 10) || data?.date || ""}
                      site={vidModal.dog.site || data?.site || ""}
                      imu={vidModal.ev.source_imu || ""}
                      winStartTs={_ws}
                      winEndTs={_we}
                      evStartTs={_evT0}
                      evDurS={_evDur}
                      videoT0={_t0}
                      videoRef={camCalWaveRef}
                      color={CLS_COLORS[vidModal.ev.class_id]}
                    />
                  </div>
                );
              })()}
            </>
          );
        })()}
      </Modal>
    </div>
  );
}
