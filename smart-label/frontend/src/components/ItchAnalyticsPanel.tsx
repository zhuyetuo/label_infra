import { useEffect, useMemo, useRef, useState } from "react";
import { Checkbox, Empty, Popover, Segmented, Space, Spin, Table, Tag, Tooltip, Typography } from "antd";
import request from "@/utils/request";
import { useThemeStore } from "@/stores/themeStore";

const { Text } = Typography;

export interface ItchDailyRow {
  date: string;
  site: string;
  dog_name: string;
  dog_key: string;
  scratch_count: number;
  scratch_duration_s: number;
  max_scratch_duration_s: number;
  night_count: number;
  cluster_count?: number;
  sleep_hours?: number;
  sleep_interrupt_count?: number;
  sleep_interrupt_bouts?: number;
  deep_night_interrupt_count?: number;
  hourly_sleep_interrupt_counts?: number[];
  sleep_spans?: [number, number][];
  sleep_interrupt_marks?: [number, number, number, number, number?, number?, number?][];
  sleep_interrupt_seqs?: number[];
  hourly_counts?: number[];
  dur_buckets?: [number, number, number];
  wear_hours: number;
  raw_wear_hours?: number;
  desk_idle_hours?: number;
  desk_idle_tag?: string;
  wear_status?: "ok" | "short" | "unworn";
  suspect_level?: string;
  rate_per_hour: number | null;
  dynamic_baseline_rate?: number;
  dynamic_baseline_count?: number;
  dynamic_baseline_duration_s?: number;
  ema3_rate_per_hour?: number;
  green_days_30d?: number;
  total_green_days?: number;
  baseline_phase?: number;
  baseline_phase_label?: string;
  quality_tier?: "green" | "yellow" | "red";
  ratio_vs_self?: number | null;
  ratio_vs_group?: number | null;
  norm_24h_duration_s?: number;
  whistle_tier?: string;
  c_ref_level?: string;
}

export interface ItchDogBaseline {
  dog_key: string;
  site: string;
  dog_name: string;
  days: number;
  valid_days: number;
  green_days?: number;
  baseline_phase?: number;
  baseline_phase_label?: string;
  initial_baseline_rate?: number;
  median_rate_per_hour: number;
  current_baseline_count_24h?: number;
  mean_rate_per_hour: number;
  avg_daily_count: number;
  avg_daily_duration_s: number;
  max_single_duration_s: number;
  latest_date: string;
  latest_count: number;
  latest_duration_s: number;
  latest_norm_24h_duration_s?: number;
  latest_rate_per_hour: number;
  latest_whistle_tier?: string;
  latest_c_level?: string;
  ratio_vs_self: number | null;
  ratio_vs_group: number;
  hourly_counts?: number[];
  hourly_sleep_interrupt_counts?: number[];
  dur_buckets?: [number, number, number];
  burst_pct?: number;
  night_pct?: number;
  total_sleep_interrupts?: number;
  total_sleep_interrupt_bouts?: number;
  deep_night_interrupts?: number;
  avg_daily_sleep_interrupts?: number;
  avg_daily_sleep_hours?: number;
  sleep_interrupt_pct?: number;
  latest_sleep_interrupt_count?: number;
  latest_sleep_hours?: number;
  last_day_date?: string;
  last_day_wear_status?: "ok" | "short" | "unworn";
  last_day_wear_hours?: number;
  ok_days?: number;
  short_days?: number;
  unworn_days?: number;
}

export interface ItchAnalyticsResp {
  model: string;
  group_baseline: {
    healthy_ref_rate_per_hour: number;
    healthy_ref_count_24h?: number;
    healthy_ref_duration_s_24h?: number;
    cohort_median_rate_per_hour: number;
    cohort_mean_rate_per_hour: number;
    cohort_p75_rate_per_hour: number;
    valid_dog_days: number;
  };
  dog_baselines: ItchDogBaseline[];
  daily_rows: ItchDailyRow[];
}

export type ItchMetricKey = "rate_per_hour" | "scratch_count" | "scratch_duration_s" | "max_scratch_duration_s" | "sleep_interrupt_count";
type MetricKey = ItchMetricKey;

const wearStatusOf = (r: ItchDailyRow): "ok" | "short" | "unworn" =>
  r.wear_status ?? (r.wear_hours < 4 ? "unworn" : r.wear_hours < 12 ? "short" : "ok");

const SITE_SHORT: Record<string, string> = {
  bolangwang: "博朗旺",
  yingpeng: "影棚",
  gouchang: "深圳狗场",
};

const SITE_FULL: Record<string, string> = {
  bolangwang: "佛山狗场 · 博朗旺",
  yingpeng: "公司影棚",
  gouchang: "深圳狗场 · 雷诺",
};

const SITE_ORDER: Record<string, number> = {
  bolangwang: 0,
  yingpeng: 1,
  gouchang: 2,
};

const C_COLOR_DARK: Record<string, { fg: string; bg: string; bd: string }> = {
  C0: { fg: "#73d13d", bg: "rgba(82,196,26,0.16)", bd: "rgba(115,209,61,0.5)" },
  C1: { fg: "#ffc53d", bg: "rgba(250,173,20,0.18)", bd: "rgba(255,197,61,0.55)" },
  C2: { fg: "#ff7875", bg: "rgba(255,77,79,0.20)", bd: "rgba(255,120,117,0.6)" },
};
const C_COLOR_LIGHT: Record<string, { fg: string; bg: string; bd: string }> = {
  C0: { fg: "#389e0d", bg: "#f6ffed", bd: "#b7eb8f" },
  C1: { fg: "#d46b08", bg: "#fffbe6", bd: "#ffe58f" },
  C2: { fg: "#cf1322", bg: "#fff1f0", bd: "#ffa39e" },
};

// Whistle 百万犬 4 档 ↔ 我方 C0/C1/C2 全单位阈值体系
const METRIC_THRESHOLDS: Record<
  MetricKey,
  {
    label: string;
    unit: string;
    lineColor: string;
    popLine: number;
    popLabel: string;
    popShort: string;
    c1Line: number;
    c2Line: number;
    c0Text: string;
    c1Text: string;
    c2Text: string;
  }
> = {
  rate_per_hour: {
    label: "抓挠频率",
    unit: "次/h",
    lineColor: "#4096ff",
    popLine: 0.65,
    popLabel: "Whistle健康参考线 0.65次/h (≈113s/天)",
    popShort: "Whistle健康阈值 0.65/h",
    c1Line: 1.0,
    c2Line: 1.8,
    c0Text: "C0 正常区间 <1.0/h",
    c1Text: "C1 轻度区间 1.0~1.8/h",
    c2Text: "C2 异常区间 ≥1.8/h",
  },
  scratch_count: {
    label: "每日次数",
    unit: "次",
    lineColor: "#36cfc9",
    popLine: 15.6,
    popLabel: "Whistle健康参考线 ≈16次/天 (113s/天)",
    popShort: "Whistle健康阈值 16次/天",
    c1Line: 24,
    c2Line: 43,
    c0Text: "C0 正常区间 <24次",
    c1Text: "C1 轻度区间 24~43次",
    c2Text: "C2 异常区间 ≥43次",
  },
  scratch_duration_s: {
    label: "抓挠总时长",
    unit: "s",
    lineColor: "#faad14",
    popLine: 113,
    popLabel: "Whistle健康参考线 113s/天 (纯爪抓挠)",
    popShort: "Whistle健康阈值 113s/天",
    c1Line: 114,
    c2Line: 315,
    c0Text: "C0 正常区间 ≤113s",
    c1Text: "C1 轻度区间 114~315s",
    c2Text: "C2 异常区间 >315s",
  },
  max_scratch_duration_s: {
    label: "最长单次",
    unit: "s",
    lineColor: "#b37feb",
    popLine: 12,
    popLabel: "常规短挠参考线 12s",
    popShort: "常规短挠参考线 12s",
    c1Line: 18,
    c2Line: 60,
    c0Text: "C0 常规区间 <18s",
    c1Text: "C1 偏长区间 18~60s",
    c2Text: "C2 红旗区间 ≥60s",
  },
  sleep_interrupt_count: {
    label: "睡眠被痒醒",
    unit: "次",
    lineColor: "#ff85c0",
    popLine: 1,
    popLabel: "健康安睡参考线 ≤1次/天",
    popShort: "健康安睡参考线 ≤1次",
    c1Line: 2,
    c2Line: 5,
    c0Text: "C0 安睡区间 0~1次",
    c1Text: "C1 偶醒区间 2~4次",
    c2Text: "C2 频醒区间 ≥5次",
  },
};

export default function ItchAnalyticsPanel({
  model,
  siteFilter,
  selectedDogKey,
  selectedDateKey,
  metricProp,
  barScopeProp,
  linesProp,
  refreshSeq,
  onSelectDog,
  onSelectDate,
  onChangeMetric,
  onChangeBarScope,
  onChangeLines,
  onPreviewClip,
  onJumpDayDog,
}: {
  model: string;
  siteFilter: string;
  selectedDogKey?: string;
  selectedDateKey?: string;
  metricProp?: ItchMetricKey;
  barScopeProp?: "day" | "all";
  linesProp?: { self: boolean; pop: boolean; ema3: boolean };
  refreshSeq?: number;
  onSelectDog?: (dogKey: string) => void;
  onSelectDate?: (date: string) => void;
  onChangeMetric?: (m: ItchMetricKey) => void;
  onChangeBarScope?: (s: "day" | "all") => void;
  onChangeLines?: (l: { self: boolean; pop: boolean; ema3: boolean }) => void;
  onPreviewClip?: (date: string, dogKey: string, opts?: { seq?: number; filterSeqs?: number[]; triStage?: boolean }) => void;
  onJumpDayDog?: (date: string, dogKey: string) => void;
}) {
  const isDark = useThemeStore((s) => s.mode === "dark");
  const C_COLOR = isDark ? C_COLOR_DARK : C_COLOR_LIGHT;
  const pal = isDark
    ? {
        surface: "rgba(255,255,255,0.02)",
        surfaceAlt: "rgba(255,255,255,0.015)",
        surfaceTop: "rgba(255,255,255,0.025)",
        surfaceTrack: "rgba(255,255,255,0.04)",
        border: "rgba(255,255,255,0.09)",
        borderSoft: "rgba(255,255,255,0.06)",
        borderSel: "rgba(255,255,255,0.15)",
        grid: "rgba(255,255,255,0.07)",
        text: "rgba(255,255,255,0.92)",
        textSub: "rgba(255,255,255,0.68)",
        textMute: "rgba(255,255,255,0.55)",
        textTitle: "#e6f4ff",
        green: "#95de64",
        greenSoft: "#b7eb8f",
        amber: "#ffd666",
        orange: "#ff9c6e",
        red: "#ff7875",
        blue: "#69b1ff",
        blueSoft: "#91caff",
        cyan: "#5cdbd3",
        purple: "#b37feb",
        peach: "#ffc069",
        pink: "#ff85c0",
        pinkChipFg: "#ffd6e7",
        pinkChipStrongFg: "#ffccc7",
        pinkChipBg: "rgba(255,133,192,0.14)",
        pinkChipStrongBg: "rgba(255,77,79,0.22)",
        pinkRowBg: "rgba(255,133,192,0.12)",
        selBg: "rgba(22,119,255,0.20)",
        cardBg: "rgba(18,18,18,0.94)",
        cardBd: "rgba(255,255,255,0.22)",
        dotStroke: "#141414",
        halo: "rgba(18,19,22,0.96)",
        badgePopBg: "rgba(12,24,27,0.92)",
        badgeC2Bg: "rgba(24,14,15,0.90)",
        badgeC1Bg: "rgba(24,20,12,0.90)",
        badgeC0Bg: "rgba(14,23,14,0.90)",
        barEmpty: "rgba(255,255,255,0.06)",
        w1Bg: "rgba(82,196,26,0.22)",
        w2Bg: "rgba(82,196,26,0.34)",
        w3Bg: "rgba(250,173,20,0.25)",
        w4Bg: "rgba(255,77,79,0.26)",
        sleepCardBd: "rgba(255,133,192,0.24)",
        sleepCardBg: "rgba(255,133,192,0.035)",
        sleepNightBg: "rgba(114,46,209,0.08)",
      }
    : {
        surface: "#fafafa",
        surfaceAlt: "#ffffff",
        surfaceTop: "#f7f9fc",
        surfaceTrack: "#f0f2f5",
        border: "#e5e7eb",
        borderSoft: "#eceff3",
        borderSel: "#d9d9d9",
        grid: "rgba(0,0,0,0.06)",
        text: "#1f2937",
        textSub: "#4b5563",
        textMute: "#6b7280",
        textTitle: "#0f172a",
        green: "#237804",
        greenSoft: "#135200",
        amber: "#ad6800",
        orange: "#d4380d",
        red: "#cf1322",
        blue: "#0958d9",
        blueSoft: "#1677ff",
        cyan: "#006d75",
        purple: "#531dab",
        peach: "#d46b08",
        pink: "#c41d7f",
        pinkChipFg: "#9e1068",
        pinkChipStrongFg: "#a8071a",
        pinkChipBg: "#fff0f6",
        pinkChipStrongBg: "#fff1f0",
        pinkRowBg: "#fff0f6",
        selBg: "#e6f4ff",
        cardBg: "rgba(255,255,255,0.98)",
        cardBd: "#d9d9d9",
        dotStroke: "#ffffff",
        halo: "rgba(255,255,255,0.96)",
        badgePopBg: "#e6fffb",
        badgeC2Bg: "#fff1f0",
        badgeC1Bg: "#fffbe6",
        badgeC0Bg: "#f6ffed",
        barEmpty: "rgba(0,0,0,0.05)",
        w1Bg: "#f6ffed",
        w2Bg: "#d9f7be",
        w3Bg: "#fff7e6",
        w4Bg: "#fff1f0",
        sleepCardBd: "#ffadd2",
        sleepCardBg: "#fff7fa",
        sleepNightBg: "rgba(114,46,209,0.07)",
      };
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ItchAnalyticsResp | null>(null);
  const [selectedDog, setSelectedDog] = useState<string>(() => selectedDogKey || "");
  const [pinnedDate, setPinnedDate] = useState<string>(() => selectedDateKey || "");
  const [barScope, setBarScopeState] = useState<"day" | "all">(() => barScopeProp || "day");
  const [metric, setMetricState] = useState<MetricKey>(() => metricProp || "rate_per_hour");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [showSelfBase, setShowSelfBaseState] = useState<boolean>(() => linesProp?.self ?? true);
  const [showPopBase, setShowPopBaseState] = useState<boolean>(() => linesProp?.pop ?? true);
  const [showEma3, setShowEma3State] = useState<boolean>(() => linesProp?.ema3 ?? true);
  const [prefSpan, setPrefSpan] = useState<number>(42); // 默认展示 ~42 天跨月滑动视窗（0 表示全部）
  const [viewWin, setViewWin] = useState<{ dogKey: string; v0: number; v1: number } | null>(null);
  const [isDraggingView, setIsDraggingView] = useState<boolean>(false);
  const panDragRef = useRef<{
    mode: "chart" | "thumb" | "left" | "right";
    startX: number;
    trackW: number;
    initV0: number;
    initV1: number;
    maxIdx: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef<boolean>(false);
  const minimapRef = useRef<HTMLDivElement | null>(null);

  const setMetric = (m: MetricKey) => {
    setMetricState(m);
    onChangeMetric?.(m);
  };
  const setBarScope = (s: "day" | "all") => {
    setBarScopeState(s);
    onChangeBarScope?.(s);
  };
  const setShowSelfBase = (v: boolean) => {
    setShowSelfBaseState(v);
    onChangeLines?.({ self: v, pop: showPopBase, ema3: showEma3 });
  };
  const setShowPopBase = (v: boolean) => {
    setShowPopBaseState(v);
    onChangeLines?.({ self: showSelfBase, pop: v, ema3: showEma3 });
  };
  const setShowEma3 = (v: boolean) => {
    setShowEma3State(v);
    onChangeLines?.({ self: showSelfBase, pop: showPopBase, ema3: v });
  };

  useEffect(() => {
    if (selectedDogKey !== undefined && selectedDogKey !== selectedDog) {
      setSelectedDog(selectedDogKey);
    }
  }, [selectedDogKey]);
  useEffect(() => {
    if (selectedDateKey !== undefined && selectedDateKey !== pinnedDate) {
      setPinnedDate(selectedDateKey);
    }
  }, [selectedDateKey]);
  useEffect(() => {
    if (metricProp && metricProp !== metric) setMetricState(metricProp);
  }, [metricProp]);
  useEffect(() => {
    if (barScopeProp && barScopeProp !== barScope) setBarScopeState(barScopeProp);
  }, [barScopeProp]);

  const chartBoxRef = useRef<HTMLDivElement | null>(null);
  const [chartSize, setChartSize] = useState<{ w: number; h: number }>({ w: 860, h: 280 });

  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 120 && r.height > 120) {
        setChartSize({ w: Math.round(r.width), h: Math.round(r.height) });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data, selectedDog]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    request
      .get<never, ItchAnalyticsResp>("/app-delivery/itch-analytics", {
        params: { model, gap_mode: "bridge_short", slice_checkpoints: true },
      })
      .then((res) => {
        if (!alive) return;
        setData(res);
      })
      .catch(() => {
        if (!alive) return;
        setData(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [model, refreshSeq]);

  const filteredDogs = useMemo(() => {
    const list = data?.dog_baselines ?? [];
    const sub = siteFilter === "__all" ? [...list] : list.filter((d) => d.site === siteFilter);
    sub.sort((a, b) => {
      const sa = SITE_ORDER[a.site] ?? 99;
      const sb = SITE_ORDER[b.site] ?? 99;
      if (sa !== sb) return sa - sb;
      if (a.site !== b.site) return a.site.localeCompare(b.site);
      const ra = a.latest_rate_per_hour ?? 0;
      const rb = b.latest_rate_per_hour ?? 0;
      if (rb !== ra) return rb - ra;
      return (b.median_rate_per_hour ?? 0) - (a.median_rate_per_hour ?? 0);
    });
    return sub;
  }, [data, siteFilter]);

  const groupedDogsBySite = useMemo(() => {
    const groups: Array<{ site: string; label: string; dogs: ItchDogBaseline[]; c2: number; c1: number }> = [];
    const map = new Map<string, { site: string; label: string; dogs: ItchDogBaseline[]; c2: number; c1: number }>();
    for (const d of filteredDogs) {
      let g = map.get(d.site);
      if (!g) {
        g = { site: d.site, label: SITE_FULL[d.site] ?? SITE_SHORT[d.site] ?? d.site, dogs: [], c2: 0, c1: 0 };
        map.set(d.site, g);
        groups.push(g);
      }
      g.dogs.push(d);
      if (d.latest_c_level === "C2") g.c2 += 1;
      else if (d.latest_c_level === "C1") g.c1 += 1;
    }
    return groups;
  }, [filteredDogs]);

  const activeDogKey = useMemo(() => {
    if (selectedDog && filteredDogs.some((d) => d.dog_key === selectedDog)) return selectedDog;
    if (selectedDogKey && filteredDogs.some((d) => d.dog_key === selectedDogKey)) return selectedDogKey;
    return filteredDogs[0]?.dog_key ?? "";
  }, [filteredDogs, selectedDog, selectedDogKey]);

  const activeBaseline = useMemo(
    () => filteredDogs.find((d) => d.dog_key === activeDogKey) ?? null,
    [filteredDogs, activeDogKey],
  );

  const dogRows = useMemo(() => {
    if (!data || !activeDogKey) return [];
    return data.daily_rows
      .filter((r) => r.dog_key === activeDogKey)
      .sort((a, b) => a.date.localeCompare(b.date));
  }, [data, activeDogKey]);

  const maxRowIdx = Math.max(0, dogRows.length - 1);
  const resolvedView = useMemo((): [number, number] => {
    if (dogRows.length <= 1) return [0, 0];
    if (viewWin && viewWin.dogKey === activeDogKey) {
      const minSpan = Math.min(maxRowIdx, 6);
      let b = Math.min(maxRowIdx, Math.max(0, viewWin.v1));
      let a = Math.max(0, Math.min(b, viewWin.v0));
      if (b - a < minSpan) {
        if (b + (minSpan - (b - a)) <= maxRowIdx) b = a + minSpan;
        else a = Math.max(0, b - minSpan);
      }
      return [a, b];
    }
    if (prefSpan <= 0 || dogRows.length <= prefSpan) return [0, maxRowIdx];
    return [Math.max(0, maxRowIdx - (prefSpan - 1)), maxRowIdx];
  }, [dogRows.length, maxRowIdx, viewWin, activeDogKey, prefSpan]);

  // 外部或底部明细表点击锁定某天时，若该天在当前滑动视窗外，自动平滑移窗到该天附近
  useEffect(() => {
    if (!pinnedDate || dogRows.length <= 1) return;
    const pIdx = dogRows.findIndex((r) => r.date === pinnedDate);
    if (pIdx < 0) return;
    const [cur0, cur1] = resolvedView;
    if (pIdx >= cur0 - 0.2 && pIdx <= cur1 + 0.2) return;
    const span = Math.max(6, cur1 - cur0);
    let nv0 = pIdx - span * 0.5;
    let nv1 = nv0 + span;
    if (nv0 < 0) {
      nv0 = 0;
      nv1 = Math.min(maxRowIdx, span);
    } else if (nv1 > maxRowIdx) {
      nv1 = maxRowIdx;
      nv0 = Math.max(0, maxRowIdx - span);
    }
    setViewWin({ dogKey: activeDogKey, v0: nv0, v1: nv1 });
  }, [pinnedDate, activeDogKey, dogRows.length]);

  const viewRef = useRef<{ dogKey: string; v0: number; v1: number; maxIdx: number; plotW: number; pl: number }>({
    dogKey: "",
    v0: 0,
    v1: 0,
    maxIdx: 0,
    plotW: 600,
    pl: 44,
  });

  // 主图鼠标滚轮丝滑缩放时间跨度（以鼠标所在日期为锚点缩放，阻止页面外层误滚）
  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      const st = viewRef.current;
      if (st.maxIdx <= 12) return;
      ev.preventDefault();
      const rect = el.getBoundingClientRect();
      const relX = ev.clientX - rect.left - (st.pl + 18);
      const frac = Math.max(0, Math.min(1, st.plotW > 0 ? relX / st.plotW : 0.85));
      const curSpan = Math.max(6, st.v1 - st.v0);
      const factor = ev.deltaY > 0 ? 1.18 : 1 / 1.18;
      const nextSpan = Math.max(Math.min(10, st.maxIdx), Math.min(st.maxIdx, curSpan * factor));
      const anchor = st.v0 + frac * curSpan;
      let nv0 = anchor - frac * nextSpan;
      let nv1 = nv0 + nextSpan;
      if (nv0 < 0) {
        nv1 -= nv0;
        nv0 = 0;
      }
      if (nv1 > st.maxIdx) {
        nv0 -= nv1 - st.maxIdx;
        nv1 = st.maxIdx;
      }
      nv0 = Math.max(0, nv0);
      setViewWin({ dogKey: st.dogKey, v0: nv0, v1: nv1 });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [data, activeDogKey]);

  // 全局指针拖拽监听（支持主图直接左右拖拽平移 + 底部缩略滑块平移与左右拉伸）
  useEffect(() => {
    const onMove = (ev: PointerEvent) => {
      const dr = panDragRef.current;
      if (!dr || dr.maxIdx <= 1) return;
      const dx = ev.clientX - dr.startX;
      if (!dr.moved && Math.abs(dx) > 4) {
        dr.moved = true;
        if (dr.mode === "chart") suppressClickRef.current = true;
      }
      const span = dr.initV1 - dr.initV0;
      const minSpan = Math.min(dr.maxIdx, 8);
      if (dr.mode === "chart") {
        // 往右拖画面 = 看更早的月份（v0 减小）
        const deltaIdx = -(dx / Math.max(80, dr.trackW)) * span;
        let nv0 = dr.initV0 + deltaIdx;
        let nv1 = nv0 + span;
        if (nv0 < 0) {
          nv0 = 0;
          nv1 = span;
        } else if (nv1 > dr.maxIdx) {
          nv1 = dr.maxIdx;
          nv0 = Math.max(0, dr.maxIdx - span);
        }
        setViewWin({ dogKey: viewRef.current.dogKey, v0: nv0, v1: nv1 });
      } else if (dr.mode === "thumb") {
        const deltaIdx = (dx / Math.max(80, dr.trackW)) * dr.maxIdx;
        let nv0 = dr.initV0 + deltaIdx;
        let nv1 = nv0 + span;
        if (nv0 < 0) {
          nv0 = 0;
          nv1 = span;
        } else if (nv1 > dr.maxIdx) {
          nv1 = dr.maxIdx;
          nv0 = Math.max(0, dr.maxIdx - span);
        }
        setViewWin({ dogKey: viewRef.current.dogKey, v0: nv0, v1: nv1 });
      } else if (dr.mode === "left") {
        const deltaIdx = (dx / Math.max(80, dr.trackW)) * dr.maxIdx;
        const nv0 = Math.max(0, Math.min(dr.initV1 - minSpan, dr.initV0 + deltaIdx));
        setViewWin({ dogKey: viewRef.current.dogKey, v0: nv0, v1: dr.initV1 });
      } else if (dr.mode === "right") {
        const deltaIdx = (dx / Math.max(80, dr.trackW)) * dr.maxIdx;
        const nv1 = Math.min(dr.maxIdx, Math.max(dr.initV0 + minSpan, dr.initV1 + deltaIdx));
        setViewWin({ dogKey: viewRef.current.dogKey, v0: dr.initV0, v1: nv1 });
      }
    };
    const onUp = () => {
      if (panDragRef.current) {
        panDragRef.current = null;
        setIsDraggingView(false);
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 60);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const levelCounts = useMemo(() => {
    let c0 = 0, c1 = 0, c2 = 0, na = 0;
    for (const d of filteredDogs) {
      if (d.latest_c_level === "C2") c2++;
      else if (d.latest_c_level === "C1") c1++;
      else if (d.latest_c_level === "C0") c0++;
      else na++;
    }
    return { c0, c1, c2, na };
  }, [filteredDogs]);

  if (loading && !data) {
    return (
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <Spin tip="正在计算逐日动态个体基线与 Whistle / C0-C2 分布..." />
      </div>
    );
  }
  if (!data || filteredDogs.length === 0) {
    return <Empty description="当前模型与场地筛选下暂无已缓存的瘙痒数据" style={{ margin: "auto" }} />;
  }

  const gb = data.group_baseline;
  const th = METRIC_THRESHOLDS[metric];
  const pinnedIdx = pinnedDate ? dogRows.findIndex((r) => r.date === pinnedDate) : -1;
  const activeIdx = hoverIdx !== null && dogRows[hoverIdx] ? hoverIdx : pinnedIdx >= 0 ? pinnedIdx : dogRows.length - 1;
  const focusRow: ItchDailyRow | null = activeIdx >= 0 && dogRows[activeIdx] ? dogRows[activeIdx] : null;
  const pinnedRow: ItchDailyRow | null = pinnedIdx >= 0 ? dogRows[pinnedIdx] : null;

  // ── SVG 主趋势图坐标与跨月连续滑动视窗 [v0, v1] ──
  const showMinimap = dogRows.length > 20;
  const MINIMAP_H = showMinimap ? 30 : 0;
  const W = Math.max(460, chartSize.w);
  const H = Math.max(185, chartSize.h - MINIMAP_H);
  const PL = 44;
  const PR = 12;
  const PT = 22;
  const PB = 24;
  const cw = Math.max(240, W - PL - PR);
  const ch = H - PT - PB;
  const PAD_X = 18;
  const plotW = Math.max(160, cw - PAD_X * 2);

  const [v0, v1] = resolvedView;
  const visSpan = Math.max(1, v1 - v0);
  const visLo = Math.max(0, Math.floor(v0));
  const visHi = Math.min(maxRowIdx, Math.ceil(v1));
  const visCount = Math.max(1, visHi - visLo + 1);
  viewRef.current = { dogKey: activeDogKey, v0, v1, maxIdx: maxRowIdx, plotW, pl: PL };

  const applySpanPreset = (days: number) => {
    setPrefSpan(days);
    if (dogRows.length <= 1 || days <= 0 || dogRows.length <= days) {
      setViewWin({ dogKey: activeDogKey, v0: 0, v1: maxRowIdx });
      return;
    }
    const span = days - 1;
    if (pinnedIdx >= 0 && (pinnedIdx < v1 - span || pinnedIdx > v1)) {
      let nv0 = Math.max(0, pinnedIdx - Math.floor(span / 2));
      let nv1 = Math.min(maxRowIdx, nv0 + span);
      nv0 = Math.max(0, nv1 - span);
      setViewWin({ dogKey: activeDogKey, v0: nv0, v1: nv1 });
    } else {
      const nv1 = Math.min(maxRowIdx, Math.max(span, Math.round(v1)));
      const nv0 = Math.max(0, nv1 - span);
      setViewWin({ dogKey: activeDogKey, v0: nv0, v1: nv1 });
    }
  };

  const wsArr = dogRows.map((r) => wearStatusOf(r));
  const isUnworn = (i: number) => wsArr[i] === "unworn";
  const vals = dogRows.map((r, i) => {
    if (wsArr[i] === "unworn") return 0;
    const v = r[metric];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  });
  const dynSelfVals = dogRows.map((r) => {
    if (metric === "rate_per_hour") return r.dynamic_baseline_rate ?? gb.healthy_ref_rate_per_hour;
    if (metric === "scratch_count") return r.dynamic_baseline_count ?? (r.dynamic_baseline_rate ?? 0.65) * Math.max(r.wear_hours, 12);
    if (metric === "scratch_duration_s") return r.dynamic_baseline_duration_s ?? 113;
    return 0;
  });
  const emaVals = dogRows.map((r) => r.ema3_rate_per_hour ?? r.rate_per_hour ?? 0);

  const hasSelfCurve = metric !== "max_scratch_duration_s" && metric !== "sleep_interrupt_count";
  const ySliceLo = Math.max(0, visLo - 1);
  const ySliceHi = Math.min(dogRows.length, visHi + 2);
  const visVals = vals.slice(ySliceLo, ySliceHi);
  const visSelfVals = dynSelfVals.slice(ySliceLo, ySliceHi);
  const yMax = Math.max(
    th.c2Line * 1.15,
    ...(visVals.length ? visVals : [0]),
    ...(showSelfBase && hasSelfCurve && visSelfVals.length ? visSelfVals : [0]),
    showPopBase ? th.popLine * 1.2 : 0,
  ) * 1.14;

  const xAt = (i: number) =>
    dogRows.length <= 1 ? PL + cw / 2 : PL + PAD_X + ((i - v0) / visSpan) * plotW;
  const isInPlotX = (x: number) => x >= PL + 3 && x <= PL + cw - 3;
  const yAt = (v: number) => PT + ch - (Math.max(0, Math.min(v, yMax)) / yMax) * ch;

  // 未佩戴日不把折线拽到 0：实测线只连有佩戴数据的日子；跨过未佩戴日的那一段（含首尾未戴延伸段）改成浅灰虚线，× 沿着虚线走
  const drawnIdx = dogRows.map((_, i) => i).filter((i) => !isUnworn(i));
  const pointYs: number[] = (() => {
    if (drawnIdx.length === 0) return dogRows.map(() => PT + ch - 5);
    const ys = new Array<number>(dogRows.length);
    const firstValid = drawnIdx[0];
    const lastValid = drawnIdx[drawnIdx.length - 1];
    for (let i = 0; i <= firstValid; i++) ys[i] = yAt(vals[firstValid]);
    for (let k = 0; k < drawnIdx.length - 1; k++) {
      const a = drawnIdx[k];
      const b = drawnIdx[k + 1];
      const ya = yAt(vals[a]);
      const yb = yAt(vals[b]);
      ys[a] = ya;
      for (let i = a + 1; i < b; i++) {
        const t = (i - a) / (b - a);
        ys[i] = ya + (yb - ya) * t;
      }
    }
    ys[lastValid] = yAt(vals[lastValid]);
    for (let i = lastValid + 1; i < dogRows.length; i++) ys[i] = yAt(vals[lastValid]);
    return ys;
  })();

  let mainPath = "";
  let gapPath = "";
  if (drawnIdx.length > 0 && drawnIdx[0] > 0) {
    const f = drawnIdx[0];
    gapPath += `M${xAt(0).toFixed(1)},${pointYs[0].toFixed(1)} L${xAt(f).toFixed(1)},${pointYs[f].toFixed(1)} `;
  }
  for (let k = 0; k < drawnIdx.length; k++) {
    const i = drawnIdx[k];
    const pt = `${xAt(i).toFixed(1)},${pointYs[i].toFixed(1)}`;
    if (k === 0) {
      mainPath += `M${pt}`;
      continue;
    }
    const prev = drawnIdx[k - 1];
    if (i - prev > 1) {
      gapPath += `M${xAt(prev).toFixed(1)},${pointYs[prev].toFixed(1)} L${pt} `;
      mainPath += ` M${pt}`;
    } else {
      mainPath += ` L${pt}`;
    }
  }
  if (drawnIdx.length > 0 && drawnIdx[drawnIdx.length - 1] < dogRows.length - 1) {
    const l = drawnIdx[drawnIdx.length - 1];
    const end = dogRows.length - 1;
    gapPath += `M${xAt(l).toFixed(1)},${pointYs[l].toFixed(1)} L${xAt(end).toFixed(1)},${pointYs[end].toFixed(1)} `;
  }
  const areaPath =
    drawnIdx.length > 1
      ? `M${xAt(drawnIdx[0]).toFixed(1)},${(PT + ch).toFixed(1)} ` +
        drawnIdx.map((i) => `L${xAt(i).toFixed(1)},${yAt(vals[i]).toFixed(1)}`).join(" ") +
        ` L${xAt(drawnIdx[drawnIdx.length - 1]).toFixed(1)},${(PT + ch).toFixed(1)} Z`
      : "";
  const selfPath = dogRows.map((_, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(dynSelfVals[i]).toFixed(1)}`).join(" ");
  const emaPath = dogRows.map((_, i) => `${i === 0 ? "M" : "L"}${xAt(i).toFixed(1)},${yAt(emaVals[i]).toFixed(1)}`).join(" ");

  const greyCol = isDark ? "rgba(255,255,255,0.38)" : "#9ca3af";
  const pointColor = (r: ItchDailyRow) => {
    const ws = wearStatusOf(r);
    if (ws === "unworn") return greyCol;
    if (ws === "short") return r.suspect_level ? (C_COLOR[r.suspect_level]?.fg || greyCol) : greyCol;
    return C_COLOR[r.c_ref_level || ""]?.fg || greyCol;
  };

  // ── 全局几何避障引擎：对所有可见折线（主线 / 动态个体基线 / 3日平滑线）按 4px 步长密集采样整条线段，
  //    再为数据点数值（上/下方向）与分区徽标（全宽 36 个横坐标 × 多高度空档）自动搜索真正零穿线的最大空白区！ ──
  const sampledObstacles = (() => {
    const samples: Array<{ x: number; y: number }> = [];
    const addPolyline = (ys: number[]) => {
      if (ys.length === 0) return;
      if (ys.length === 1) {
        samples.push({ x: xAt(0), y: ys[0] });
        return;
      }
      for (let i = Math.max(0, visLo - 1); i < Math.min(ys.length - 1, visHi + 1); i++) {
        const x0 = xAt(i), y0 = ys[i];
        const x1 = xAt(i + 1), y1 = ys[i + 1];
        if (Math.max(x0, x1) < PL - 24 || Math.min(x0, x1) > PL + cw + 24) continue;
        const steps = Math.max(2, Math.ceil(Math.abs(x1 - x0) / 4));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          samples.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t });
        }
      }
    };
    // 采样整条主路径（含跨未佩戴日的虚线过渡段），避免文字或分区徽标压到虚线上的 ×
    addPolyline(pointYs);
    if (showSelfBase && hasSelfCurve) {
      addPolyline(dogRows.map((_, i) => yAt(dynSelfVals[i])));
    }
    if (showEma3 && metric === "rate_per_hour") {
      addPolyline(dogRows.map((_, i) => yAt(emaVals[i])));
    }
    return samples;
  })();

  // 为每个数据点智能选择标签放在圆点上方还是下方（检测端点斜率、相邻折线段、基线、平滑线与群体线）
  const pointLabelLayouts = (() => {
    const layouts: Array<{ show: boolean; placeBelow: boolean; yPrimary: number; ySub: number; boxW: number; boxTop: number; boxBot: number }> = [];
    const yPop = showPopBase && th.popLine <= yMax ? yAt(th.popLine) : -999;
    for (let i = 0; i < dogRows.length; i++) {
      const isHov = hoverIdx === i;
      const isPin = pinnedIdx === i;
      const x = xAt(i);
      const y = yAt(vals[i]);
      const inView = i >= visLo && i <= visHi && isInPlotX(x);
      const show =
        inView &&
        !isUnworn(i) &&
        (visCount <= 18 || isHov || isPin || i === visHi || (i - visLo) % Math.max(1, Math.ceil(visCount / 10)) === 0);
      const hasTwoLines = visCount <= 15;
      const aboveCenterY = hasTwoLines ? Math.max(PT + 14, y - 12) : Math.max(PT + 9, y - 10);
      const belowCenterY = hasTwoLines ? Math.min(PT + ch - 10, y + 18) : Math.min(PT + ch - 5, y + 13);

      const scoreCandidate = (cy: number, isBelow: boolean) => {
        if (!isBelow && y - 11 < PT + 2) return -999;
        if (isBelow && y + (hasTwoLines ? 26 : 16) > PT + ch - 1) return -999;
        let minClear = 999;
        for (const sp of sampledObstacles) {
          const dx = Math.abs(sp.x - x);
          // 排除紧挨当前圆点自身半径 4px 内的折线起点
          if (dx < 4 && Math.abs(sp.y - y) < 4) continue;
          if (dx <= 22) {
            minClear = Math.min(minClear, Math.abs(sp.y - cy));
          }
        }
        if (yPop > 0) {
          minClear = Math.min(minClear, Math.abs(yPop - cy) + 2);
        }
        // 轻微偏好放圆点上方（波峰常规习惯），但一旦上方有线穿过立刻切到下方空档
        return minClear + (isBelow ? 0 : 2.5);
      };

      const scAbove = scoreCandidate(aboveCenterY, false);
      const scBelow = scoreCandidate(belowCenterY, true);
      const placeBelow = scBelow > scAbove;
      const yPrimary = placeBelow
        ? Math.min(PT + ch - 4, y + 15)
        : Math.max(PT + 11, y - (hasTwoLines ? 15 : 9));
      const ySub = placeBelow
        ? Math.min(PT + ch - 2, y + 26)
        : Math.max(PT + 21, y - 5);
      layouts.push({
        show,
        placeBelow,
        yPrimary,
        ySub,
        boxW: 46,
        boxTop: (placeBelow ? yPrimary - 10 : yPrimary - 10),
        boxBot: (hasTwoLines ? ySub + 3 : yPrimary + 3),
      });
    }
    return layouts;
  })();

  // 智能 2D 寻空档微徽标：在全图 36 个横坐标 × 分区内部多高度候选位中，避开所有折线段与数值标签，找最空旷位置停靠！
  const smartBandBadges = (() => {
    const specs: Array<{ key: string; yCands: number[]; text: string; fg: string; bg: string; bd: string }> = [];
    const yC2 = yAt(Math.min(yMax, th.c2Line));
    const yC1 = yAt(Math.min(yMax, th.c1Line));
    // 先放 Whistle 基线徽标（紧贴基线上下空档，优先级最高）
    if (showPopBase && th.popLine <= yMax) {
      const yp = yAt(th.popLine);
      const cands = [yp - 9, yp + 10, yp].filter((v) => v >= PT + 9 && v <= PT + ch - 7);
      specs.push({
        key: "pop",
        yCands: cands.length ? cands : [yp],
        text: th.popShort,
        fg: pal.cyan,
        bg: pal.badgePopBg,
        bd: isDark ? "rgba(92,219,211,0.55)" : "#87e8de",
      });
    }
    if (yMax > th.c2Line && yC2 - PT >= 16) {
      const topY = PT + 11;
      const midY = (PT + yC2) / 2;
      const botY = Math.max(topY, yC2 - 10);
      specs.push({
        key: "c2",
        yCands: [topY, midY, botY],
        text: th.c2Text,
        fg: pal.orange,
        bg: pal.badgeC2Bg,
        bd: isDark ? "rgba(255,120,117,0.40)" : "#ffa39e",
      });
    }
    if (yMax > th.c1Line && yC1 - yC2 >= 16) {
      const topY = yC2 + 11;
      const midY = (yC2 + yC1) / 2;
      const botY = Math.max(topY, yC1 - 10);
      specs.push({
        key: "c1",
        yCands: [midY, topY, botY],
        text: th.c1Text,
        fg: pal.amber,
        bg: pal.badgeC1Bg,
        bd: isDark ? "rgba(255,197,61,0.40)" : "#ffe58f",
      });
    }
    if (PT + ch - yC1 >= 16) {
      const botY = PT + ch - 10;
      const midY = (yC1 + PT + ch) / 2;
      const topY = Math.min(botY, yC1 + 11);
      specs.push({
        key: "c0",
        yCands: [botY, midY, topY],
        text: th.c0Text,
        fg: pal.green,
        bg: pal.badgeC0Bg,
        bd: isDark ? "rgba(149,222,100,0.38)" : "#b7eb8f",
      });
    }

    const placed: Array<{ key: string; cx: number; y: number; w: number; text: string; fg: string; bg: string; bd: string }> = [];
    for (const sp of specs) {
      const bw = Math.round(Array.from(sp.text).reduce((s, ch) => s + (ch.charCodeAt(0) > 127 ? 10.6 : 6.0), 0) + 14);
      const halfW = bw / 2;
      const minX = PL + halfW + 6;
      const maxX = PL + cw - halfW - 6;
      const nSteps = 32;
      let bestCx = maxX;
      let bestCy = sp.yCands[0];
      let bestScore = -1e9;

      for (let xi = 0; xi <= nSteps; xi++) {
        const cx = maxX <= minX ? (minX + maxX) / 2 : minX + (xi / nSteps) * (maxX - minX);
        for (let yi = 0; yi < sp.yCands.length; yi++) {
          const cy = sp.yCands[yi];
          // 计算该候选矩形盒 [cx-halfW-8, cx+halfW+8] × [cy-10, cy+10] 到所有采样折线点与数值文字盒的净空距离！
          let minClear = 120;
          for (const obs of sampledObstacles) {
            const dx = Math.max(0, Math.abs(obs.x - cx) - (halfW + 6));
            const dy = Math.max(0, Math.abs(obs.y - cy) - 9);
            const dist = Math.hypot(dx, dy);
            if (dist < minClear) minClear = dist;
          }
          // 避开视窗内每个数据点（含虚线上的未佩戴 ×）与已排好的点数值文字盒
          for (let pi = visLo; pi <= visHi; pi++) {
            const px = xAt(pi);
            if (!isInPlotX(px)) continue;
            const py = pointYs[pi];
            const dDot = Math.hypot(Math.max(0, Math.abs(px - cx) - (halfW + 5)), Math.max(0, Math.abs(py - cy) - 9));
            if (dDot < minClear) minClear = dDot;
            const pl = pointLabelLayouts[pi];
            if (pl && pl.show) {
              const lCy = (pl.boxTop + pl.boxBot) / 2;
              const lHalfH = (pl.boxBot - pl.boxTop) / 2;
              const dxL = Math.max(0, Math.abs(px - cx) - (halfW + pl.boxW / 2 + 4));
              const dyL = Math.max(0, Math.abs(lCy - cy) - (9 + lHalfH));
              const dLbl = Math.hypot(dxL, dyL);
              if (dLbl < minClear) minClear = dLbl;
            }
          }
          // 绝对禁止与已放置的其他徽标重叠
          let collidePrev = false;
          for (const prev of placed) {
            if (Math.abs(prev.cx - cx) < (prev.w / 2 + halfW + 8) && Math.abs(prev.y - cy) < 18) {
              collidePrev = true;
              break;
            }
          }
          if (collidePrev) continue;

          // 在同样彻底空旷（minClear >= 28px）的前提下，轻微优先选第一个候选高度与靠右/靠左整齐位
          const cappedClear = Math.min(minClear, 38);
          const edgeBonus = (xi === nSteps || xi === 0) ? 1.5 : 0;
          const yOrderBonus = -yi * 0.6;
          const score = cappedClear * 10 + minClear * 0.2 + edgeBonus + yOrderBonus;
          if (score > bestScore) {
            bestScore = score;
            bestCx = cx;
            bestCy = cy;
          }
        }
      }
      placed.push({ key: sp.key, cx: bestCx, y: bestCy, w: bw, text: sp.text, fg: sp.fg, bg: sp.bg, bd: sp.bd });
    }
    return placed;
  })();

  // Whistle 4 档标尺定位（按 Whistle 原生 24h 累计纯抓挠秒数分段映射）
  const focusNormSec = focusRow
    ? (focusRow.norm_24h_duration_s ?? Math.round((focusRow.rate_per_hour ?? 0) * 24 * 7.2))
    : 0;
  const focusAvgBoutSec =
    focusRow && focusRow.scratch_count > 0
      ? Number((focusRow.scratch_duration_s / focusRow.scratch_count).toFixed(1))
      : null;
  const dogTotalScratchCnt = dogRows.reduce((s, r) => s + (r.scratch_count || 0), 0);
  const dogTotalScratchDur = dogRows.reduce((s, r) => s + (r.scratch_duration_s || 0), 0);
  const dogAvgBoutSec = dogTotalScratchCnt > 0 ? Number((dogTotalScratchDur / dogTotalScratchCnt).toFixed(1)) : null;
  const whistlePtrPct = (() => {
    const s = Math.max(0, focusNormSec);
    if (s <= 52) return (s / 52) * 22;
    if (s <= 113) return 22 + ((s - 52) / (113 - 52)) * 24;
    if (s <= 315) return 46 + ((s - 113) / (315 - 113)) * 30;
    return Math.min(98, 76 + ((Math.min(s, 900) - 315) / (900 - 315)) * 22);
  })();

  // 24h 柱状图与时长结构数据：悬停某天或已点击锁定某天(且barScope==='day')时展示该天，切到'all'或未锁定时可看全周期累计
  const dayScopedRow =
    hoverIdx !== null && dogRows[hoverIdx]
      ? dogRows[hoverIdx]
      : barScope === "day" && pinnedRow
        ? pinnedRow
        : null;
  const hourlyArr =
    dayScopedRow?.hourly_counts ||
    activeBaseline?.hourly_counts ||
    new Array<number>(24).fill(0);
  const hourlyIntrArr =
    dayScopedRow?.hourly_sleep_interrupt_counts ||
    activeBaseline?.hourly_sleep_interrupt_counts ||
    new Array<number>(24).fill(0);
  const maxHrCnt = Math.max(1, ...hourlyArr);
  const fmtMinClock = (m: number) => {
    const tot = Math.max(0, Math.min(1440, Math.round(m)));
    const hh = String(Math.floor(tot / 60)).padStart(2, "0");
    const mm = String(tot % 60).padStart(2, "0");
    return `${hh}:${mm}`;
  };

  const buckets: [number, number, number] =
    dayScopedRow?.dur_buckets ||
    activeBaseline?.dur_buckets ||
    [0, 0, 0];
  const bucketTot = Math.max(1, buckets[0] + buckets[1] + buckets[2]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%", minHeight: 0, flex: 1 }}>
      {/* 顶部一行（单行自适应不换行）：Whistle 百万犬 4 档 ↔ C0/C1/C2 换算总览 */}
      <div
        style={{
          flex: "none",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          flexWrap: "nowrap",
          whiteSpace: "nowrap",
          overflowX: "auto",
          scrollbarWidth: "none",
          padding: "4px 10px",
          borderRadius: 6,
          background: pal.surfaceTop,
          border: `1px solid ${pal.borderSoft}`,
          fontSize: 11.5,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "nowrap", minWidth: 0 }}>
          <Text strong style={{ fontSize: 11.5, color: pal.textTitle, flexShrink: 0 }}>📏 Whistle原生↔C档：</Text>
          <Tag color="cyan" style={{ margin: 0, fontWeight: 600, fontSize: 11 }}>
            纯爪抓挠(不含舔啃蹭)
          </Tag>
          <Tag color="success" style={{ margin: 0, fontSize: 11 }}>
            C0 ≤113s/天 (①&lt;52·②53~113s｜≤0.65/h·≤16次)
          </Tag>
          <Tag color="warning" style={{ margin: 0, fontSize: 11 }}>
            C1 114~315s/天 (③｜0.65~1.8/h·16~43次)
          </Tag>
          <Tag color="error" style={{ margin: 0, fontSize: 11 }}>
            C2 &gt;315s/天 (④｜&gt;1.8/h·&gt;43次)
          </Tag>
          <Popover
            trigger={["hover", "click"]}
            placement="bottomLeft"
            overlayStyle={{ maxWidth: 520 }}
            content={
              <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                <div style={{ fontWeight: 700, marginBottom: 4, color: pal.blue }}>
                  ① 行为范围 1:1 对齐：为什么只是「纯爪子抓挠」而不含舔舐/啃咬/磨蹭？
                </div>
                <div style={{ marginBottom: 8, opacity: 0.92 }}>
                  • <b>Whistle 官方口径</b>：将瘙痒拆为两个完全独立的指标——<b>Scratching（后爪高频抓挠，原生按「秒/天」分 4 档：&lt;52s / 53~113s / 114~315s / &gt;315s）</b>；而 <b>Licking（舔毛/啃咬）</b> 单独按「分钟/天」统计（正常犬日常理毛可达十余分钟，若混入秒数档会直接爆表）。<br />
                  • <b>我方 0x09 6分类模型</b>：显式将 <b>舔/啃/蹭、甩头/吠叫、进食/饮水</b> 独立建类竞争抑制，输出 <code>class 3 抓挠</code> <b>仅统计纯爪抓挠</b>，与 Whistle Scratching 物理口径严格一致。
                </div>
                <div style={{ fontWeight: 700, marginBottom: 4, color: pal.green }}>
                  ② 原生「秒/天」→「次/天」→「次/h」换算公式验算
                </div>
                <div style={{ marginBottom: 6, opacity: 0.92 }}>
                  按犬群单次抓挠平均持续时长 <b>≈ 7.2 秒/次</b> 桥接（{activeBaseline ? `${activeBaseline.dog_name} 实测均长 ${dogAvgBoutSec ?? "-"}s/次` : "可在下方实时核对每只狗的单次均长"}）：<br />
                  • <b>W① 极少 &lt;52s/天</b> ÷ 7.2s ≈ <b>&lt;7.2 次/天</b> ÷ 24h ≈ <b>&lt;0.30 次/h</b> → <b>C0</b><br />
                  • <b>W② 偶尔 53~113s/天</b> ÷ 7.2s ≈ <b>7~15.7 次/天</b> ÷ 24h ≈ <b>0.30~0.65 次/h</b>（健康上界） → <b>C0</b><br />
                  • <b>W③ 偏高 114~315s/天</b> ÷ 7.2s ≈ <b>16~43.8 次/天</b> ÷ 24h ≈ <b>0.65~1.82 次/h</b> → <b>C1</b><br />
                  • <b>W④ 重度 &gt;315s/天</b> ÷ 7.2s ≈ <b>&gt;43.8 次/天</b> ÷ 24h ≈ <b>&gt;1.82 次/h</b> → <b>C2</b>
                </div>
                <div style={{ fontSize: 11, opacity: 0.75, marginBottom: 8 }}>
                  注：当日佩戴不满 24h 时，按 <code>Whistle 24h折算秒数 = 实测抓挠总秒数 × (24h ÷ 有效佩戴小时)</code> 对标 Whistle 原生每日总秒数。
                </div>
                <div style={{ borderTop: `1px dashed ${pal.border}`, paddingTop: 6, fontSize: 11.5 }}>
                  <div style={{ fontWeight: 700, marginBottom: 3, color: pal.blue }}>③ Whistle 原始论文直达</div>
                  <div>
                    • <b>4档每日抓挠秒数临床分级</b>（Carson et al., <i>Front. Vet. Sci.</i> 2023）：{" "}
                    <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC10445133/" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue, fontWeight: 600 }}>
                      PMC10445133 全文 ↗
                    </a>
                    {" ｜ "}
                    <a href="https://doi.org/10.3389/fvets.2023.1123266" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue }}>
                      DOI ↗
                    </a>
                  </div>
                  <div>
                    • <b>Whistle 单项圈 50Hz 抓挠识别算法验证</b>（Chambers et al., <i>Animals</i> 2021）：{" "}
                    <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC8228965/" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue, fontWeight: 600 }}>
                      PMC8228965 全文 ↗
                    </a>
                  </div>
                </div>
              </div>
            }
          >
            <Tag color="processing" style={{ margin: 0, cursor: "pointer", fontSize: 11 }}>
              验算 ⓘ
            </Tag>
          </Popover>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "nowrap", flexShrink: 0 }}>
          <Tooltip title={`本群实测 ${gb.valid_dog_days} 有效狗天：中位 ${gb.cohort_median_rate_per_hour} 次/h · 均值 ${gb.cohort_mean_rate_per_hour} 次/h · P75 ${gb.cohort_p75_rate_per_hour} 次/h`}>
            <Tag style={{ margin: 0, cursor: "help", fontSize: 11 }}>
              群中位 {gb.cohort_median_rate_per_hour}/h
            </Tag>
          </Tooltip>
          {levelCounts.c2 > 0 && <Tag color="error" style={{ margin: 0, fontWeight: 600, fontSize: 11 }}>C2 {levelCounts.c2}只</Tag>}
          {levelCounts.c1 > 0 && <Tag color="warning" style={{ margin: 0, fontWeight: 600, fontSize: 11 }}>C1 {levelCounts.c1}只</Tag>}
          <Tag color="success" style={{ margin: 0, fontSize: 11 }}>C0 {levelCounts.c0}只</Tag>
          {levelCounts.na > 0 && <Tag style={{ margin: 0, fontSize: 11 }}>未评级 {levelCounts.na}只</Tag>}
          <Tooltip title="佩戴三档：≥12h 实心点正式评级｜4~12h 虚线空心点“佩戴不足”不评级｜<4h 或项圈静置桌面 判“未佩戴”不评级（沿过渡虚线标灰×）。后两档都不计入个体基线与3日平滑。">
            <Tag style={{ margin: 0, fontSize: 11, cursor: "help" }}>● 满戴 ◌ 不足 × 未戴</Tag>
          </Tooltip>
        </div>
      </div>

      {/* 主体左右双栏 */}
      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: "242px 1fr", gap: 10 }}>
        {/* 左栏：先按场地分组，再按各场内瘙痒频次高低排序 */}
        <div style={{ overflowY: "auto", border: `1px solid ${pal.border}`, background: pal.surfaceAlt, borderRadius: 8, padding: 6 }}>
          {groupedDogsBySite.map((grp, gIdx) => {
            const accent = grp.site === "bolangwang" ? pal.blue : grp.site === "gouchang" ? "#13c2c2" : pal.purple;
            return (
              <div key={grp.site} style={{ marginTop: gIdx > 0 ? 10 : 0 }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "4px 7px",
                    marginBottom: 5,
                    borderRadius: 5,
                    background: grp.site === "bolangwang" ? "rgba(22,119,255,0.10)" : grp.site === "gouchang" ? "rgba(19,194,194,0.11)" : "rgba(114,46,209,0.11)",
                    borderLeft: `3px solid ${accent}`,
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 700, color: accent }}>
                    {grp.label}（{grp.dogs.length}）
                  </span>
                  <span style={{ fontSize: 10.5, color: pal.textMute }}>
                    {grp.c2 > 0 ? `C2:${grp.c2} ` : ""}{grp.c1 > 0 ? `C1:${grp.c1}` : grp.c2 === 0 ? "全C0" : ""}
                  </span>
                </div>
                {grp.dogs.map((d) => {
                  const isSel = d.dog_key === activeDogKey;
                  const cl = d.latest_c_level && C_COLOR[d.latest_c_level] ? d.latest_c_level : "未评级";
                  const cc = C_COLOR[cl] || { fg: greyCol, bg: "transparent", bd: greyCol };
                  const lastWs = d.last_day_wear_status;
                  const lastStale = !!d.last_day_date && d.last_day_date !== d.latest_date && !!lastWs && lastWs !== "ok";
                  return (
                    <div
                      key={d.dog_key}
                      onClick={() => { setSelectedDog(d.dog_key); onSelectDog?.(d.dog_key); setHoverIdx(null); }}
                      style={{
                        cursor: "pointer",
                        padding: "6px 8px",
                        marginBottom: 4,
                        borderRadius: 6,
                        background: isSel ? pal.selBg : pal.surface,
                        border: isSel ? "1px solid #1677ff" : `1px solid ${pal.borderSoft}`,
                        borderLeft: `3px solid ${isSel ? "#1677ff" : cc.fg}`,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
                        <Space size={5}>
                          <span style={{ fontSize: 10.5, color: accent }}>
                            {SITE_SHORT[d.site] ?? d.site}
                          </span>
                          <Text strong style={{ fontSize: 13 }}>{d.dog_name}</Text>
                        </Space>
                        <span
                          style={{
                            fontSize: 10.5,
                            fontWeight: 700,
                            padding: "0 5px",
                            borderRadius: 4,
                            color: cc.fg,
                            background: cc.bg,
                            border: `1px solid ${cc.bd}`,
                          }}
                        >
                          {cl}
                        </span>
                      </div>
                      <div style={{ marginTop: 3, display: "flex", justifyContent: "space-between", fontSize: 11.5 }}>
                        <span style={{ color: cc.fg, fontWeight: 600 }}>
                          {d.latest_rate_per_hour}/h · {d.latest_count}次 · {Math.round(d.latest_duration_s)}s
                        </span>
                        <span style={{ color: pal.textMute, fontSize: 11 }}>
                          基线 {d.median_rate_per_hour}/h
                        </span>
                      </div>
                      {(lastStale || cl === "未评级") && (
                        <div style={{ marginTop: 2, fontSize: 10.5, color: lastWs === "unworn" ? greyCol : pal.amber }}>
                          {lastStale
                            ? `${d.last_day_date!.slice(5)} ${lastWs === "unworn" ? "未佩戴" : `佩戴不足 ${d.last_day_wear_hours}h`} · 上方为 ${d.latest_date.slice(5)} 满戴数据`
                            : "暂无满 12h 佩戴日，未正式评级"}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* 右栏：数据可视化主舞台（占 ~78% 高度） + 底部紧凑明细表（占 ~22% 高度） */}
        {activeBaseline ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, minHeight: 0, overflow: "hidden" }}>
            {/* 可视化第一层：双标尺定位仪表（左：Whistle 原生4档总秒数×C0/C1/C2 游标尺；右：逐日动态个体基线演进卡） */}
            <div style={{ flex: "none", display: "grid", gridTemplateColumns: "1.38fr 1fr", gap: 8 }}>
              {/* 尺子① Whistle 4 档彩色定位尺（原生秒/天 + 换算频次/次数双行直标） */}
              <div
                style={{
                  padding: "6px 12px",
                  borderRadius: 8,
                  border: `1px solid ${pal.border}`,
                  background: pal.surfaceAlt,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, marginBottom: 4, gap: 6, flexWrap: "nowrap", whiteSpace: "nowrap", overflow: "hidden" }}>
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                    <b>尺子① </b>
                    <Popover
                      trigger={["hover"]}
                      placement="bottomLeft"
                      overlayStyle={{ maxWidth: 460 }}
                      content={
                        <div style={{ fontSize: 12, lineHeight: 1.65 }}>
                          <div style={{ fontWeight: 700, marginBottom: 4, color: pal.blue }}>
                            📄 Whistle FIT® 每日抓挠总秒数 4 档分级论文出处
                          </div>
                          <div style={{ marginBottom: 6 }}>
                            <b>1. 临床 4 档时长分级与瘙痒预警</b>（Carson et al., <i>Frontiers in Veterinary Science</i>, 2023）<br />
                            <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC10445133/" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue, fontWeight: 600 }}>
                              打开 PMC10445133 免费全文 ↗
                            </a>
                            {" ｜ "}
                            <a href="https://doi.org/10.3389/fvets.2023.1123266" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue }}>
                              Frontiers DOI: 10.3389/fvets.2023.1123266 ↗
                            </a>
                          </div>
                          <div>
                            <b>2. Whistle 项圈 3轴 50Hz 抓挠深度学习识别验证</b>（Chambers et al., <i>Animals</i> 11:1549, 2021）<br />
                            <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC8228965/" target="_blank" rel="noopener noreferrer" style={{ color: pal.blue, fontWeight: 600 }}>
                              打开 PMC8228965 免费全文 ↗
                            </a>
                          </div>
                        </div>
                      }
                    >
                      <a
                        href="https://pmc.ncbi.nlm.nih.gov/articles/PMC10445133/"
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          color: pal.textTitle,
                          fontWeight: 700,
                          textDecoration: "underline",
                          textDecorationStyle: "dotted",
                          textUnderlineOffset: 3,
                        }}
                      >
                        Whistle 原生总时长定位
                      </a>
                      <a
                        href="https://pmc.ncbi.nlm.nih.gov/articles/PMC10445133/"
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          marginLeft: 5,
                          padding: "0 5px",
                          borderRadius: 4,
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: pal.blue,
                          border: `1px solid ${pal.blue}55`,
                          background: `${pal.blue}14`,
                          textDecoration: "none",
                          verticalAlign: "baseline",
                        }}
                      >
                        论文↗
                      </a>
                    </Popover>
                    {focusRow && (
                      <span style={{ marginLeft: 6, opacity: 0.9 }}>
                        （{focusRow.date.slice(5)}：实测 <b style={{ color: pal.amber }}>{Math.round(focusRow.scratch_duration_s)}s</b>
                        {Math.abs(Math.round(focusNormSec) - Math.round(focusRow.scratch_duration_s)) >= 2
                          ? ` [佩戴${focusRow.wear_hours}h→折24h ${Math.round(focusNormSec)}s/天]`
                          : ` [24h折算 ${Math.round(focusNormSec)}s/天]`}
                        {" · "}
                        <b>{focusRow.scratch_count}次</b>
                        {focusAvgBoutSec !== null ? <span style={{ opacity: 0.72 }}> (均{focusAvgBoutSec}s)</span> : null}
                        {" · "}
                        <b>{focusRow.rate_per_hour ?? 0}次/h</b>）
                      </span>
                    )}
                  </span>
                  {focusRow && (
                    <span style={{ fontWeight: 700, color: pointColor(focusRow) }}>
                      {wearStatusOf(focusRow) === "ok" ? `${focusRow.whistle_tier} → ${focusRow.c_ref_level}` : `${focusRow.whistle_tier} · 不评级`}
                    </span>
                  )}
                </div>
                <div style={{ position: "relative", paddingTop: 7 }}>
                  {/* 游标指针 */}
                  <div
                    style={{
                      position: "absolute",
                      left: `${whistlePtrPct}%`,
                      top: 0,
                      transform: "translateX(-50%)",
                      transition: "left 0.18s ease",
                      color: focusRow ? pointColor(focusRow) : pal.text,
                      fontSize: 11,
                      lineHeight: 1,
                      fontWeight: 900,
                    }}
                  >
                    ▼
                  </div>
                  <div style={{ display: "flex", height: 30, borderRadius: 5, overflow: "hidden", lineHeight: 1.2 }}>
                    <div style={{ width: "22%", background: pal.w1Bg, borderRight: `1px solid ${pal.borderSel}`, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: pal.green }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>W①极少 &lt;52s/天</span>
                      <span style={{ fontSize: 9.5, opacity: 0.85 }}>C0 · &lt;0.30/h (&lt;7次)</span>
                    </div>
                    <div style={{ width: "24%", background: pal.w2Bg, borderRight: "2px dashed #13c2c2", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: pal.greenSoft }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>W②偶尔 53~113s/天</span>
                      <span style={{ fontSize: 9.5, opacity: 0.9 }}>C0 · ≤0.65/h (7~16次)</span>
                    </div>
                    <div style={{ width: "30%", background: pal.w3Bg, borderRight: `1px solid ${pal.borderSel}`, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: pal.amber }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>W③偏高 114~315s/天</span>
                      <span style={{ fontSize: 9.5, opacity: 0.9 }}>C1 · 0.65~1.8/h (16~43次)</span>
                    </div>
                    <div style={{ width: "24%", background: pal.w4Bg, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: pal.orange }}>
                      <span style={{ fontSize: 10.5, fontWeight: 700 }}>W④重度 &gt;315s/天</span>
                      <span style={{ fontSize: 9.5, opacity: 0.9 }}>C2 · &gt;1.8/h (&gt;43次)</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* 尺子② 动态个体基线实时演进 */}
              <div
                style={{
                  padding: "7px 12px",
                  borderRadius: 8,
                  border: `1px solid ${pal.border}`,
                  background: pal.surfaceAlt,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5 }}>
                  <span><b>尺子② 动态个体基线</b>（随每日绿灯≥12h贝叶斯/30天滑动更新）</span>
                  <Tag color="blue" style={{ margin: 0, fontSize: 10.5 }}>
                    {focusRow?.baseline_phase_label || activeBaseline.baseline_phase_label}
                  </Tag>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 4, fontSize: 12 }}>
                  <span>
                    演进：<span style={{ opacity: 0.7 }}>首日 {activeBaseline.initial_baseline_rate ?? 0.65}/h</span>
                    {" → "}
                    <b style={{ color: pal.blue, fontSize: 14 }}>
                      {focusRow?.dynamic_baseline_rate ?? activeBaseline.median_rate_per_hour} 次/h
                    </b>
                    <span style={{ opacity: 0.75, fontSize: 11 }}>
                      （约 {focusRow?.dynamic_baseline_count ?? activeBaseline.current_baseline_count_24h ?? "-"} 次/天）
                    </span>
                  </span>
                  {focusRow && (
                    <span style={{ fontSize: 11.5 }}>
                      相对自身 <b style={{ color: (focusRow.ratio_vs_self ?? 1) >= 1.8 ? pal.red : pal.green }}>{focusRow.ratio_vs_self ?? "-"}×</b>
                      {" · "}
                      群体 <b style={{ color: (focusRow.ratio_vs_group ?? 1) >= 2.0 ? pal.peach : pal.green }}>{focusRow.ratio_vs_group ?? "-"}×</b>
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* 可视化第二层（主视觉核心，flex:1 占满主空间）：左侧全宽动态趋势大图 + 右侧睡眠痒醒剖面 & 24h节律副图 */}
            <div style={{ flex: 1, minHeight: 245, display: "grid", gridTemplateColumns: "1fr 284px", gap: 8 }}>
              {/* 主趋势大图 */}
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  borderRadius: 8,
                  border: `1px solid ${pal.border}`,
                  background: pal.surfaceAlt,
                  padding: "6px 10px",
                  minWidth: 0,
                  minHeight: 0,
                }}
              >
                <div
                  style={{
                    flex: "none",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "nowrap",
                    whiteSpace: "nowrap",
                    marginBottom: 4,
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "nowrap", minWidth: 0, overflow: "hidden" }}>
                    <Text strong style={{ fontSize: 13.5, flexShrink: 0 }}>{activeBaseline.dog_name}</Text>
                    <span style={{ fontSize: 11.5, color: th.lineColor, fontWeight: 600, flexShrink: 0 }}>● {th.label}</span>
                    {pinnedRow && (
                      <Tag
                        color="magenta"
                        closable
                        onClose={() => {
                          setPinnedDate("");
                          onSelectDate?.("");
                        }}
                        style={{ margin: 0, fontWeight: 600, fontSize: 11, paddingInline: 5, flexShrink: 0 }}
                      >
                        📌{pinnedRow.date.slice(5)}
                        <a
                          style={{ marginLeft: 5, color: pal.amber }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onPreviewClip?.(
                              pinnedRow.date,
                              pinnedRow.dog_key,
                              metric === "sleep_interrupt_count"
                                ? { filterSeqs: pinnedRow.sleep_interrupt_seqs, triStage: true }
                                : undefined,
                            );
                          }}
                        >
                          ▶视频
                        </a>
                      </Tag>
                    )}
                    {hasSelfCurve && (
                      <Tooltip title="逐日实时演进动态个体基线（30天绿灯滑动 / 贝叶斯先验收缩）">
                        <Checkbox checked={showSelfBase} onChange={(e) => setShowSelfBase(e.target.checked)} style={{ fontSize: 11.5, marginInlineStart: 0 }}>
                          <span style={{ color: pal.blueSoft }}>━个体基线</span>
                        </Checkbox>
                      </Tooltip>
                    )}
                    {metric === "rate_per_hour" && (
                      <Tooltip title="3日指数加权移动平滑趋势线">
                        <Checkbox checked={showEma3} onChange={(e) => setShowEma3(e.target.checked)} style={{ fontSize: 11.5, marginInlineStart: 0 }}>
                          <span style={{ color: pal.peach }}>┄3日平滑</span>
                        </Checkbox>
                      </Tooltip>
                    )}
                    <Tooltip title={th.popLabel}>
                      <Checkbox checked={showPopBase} onChange={(e) => setShowPopBase(e.target.checked)} style={{ fontSize: 11.5, marginInlineStart: 0 }}>
                        <span style={{ color: pal.cyan }}>┈{th.popShort}</span>
                      </Checkbox>
                    </Tooltip>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {showMinimap && (
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 2,
                          padding: "1px 3px",
                          borderRadius: 5,
                          background: pal.surfaceTrack,
                          border: `1px solid ${pal.borderSoft}`,
                          fontSize: 11,
                        }}
                      >
                        {[
                          { label: "30天", val: 30 },
                          { label: "45天", val: 42 },
                          { label: "90天", val: 90 },
                          { label: "全部", val: 0 },
                        ].map((opt) => {
                          const isAll = opt.val === 0 && visLo === 0 && visHi === maxRowIdx;
                          const isMatch =
                            opt.val === 0
                              ? isAll
                              : !isAll && Math.abs(visSpan + 1 - opt.val) <= 6;
                          return (
                            <span
                              key={opt.label}
                              onClick={() => applySpanPreset(opt.val)}
                              style={{
                                cursor: "pointer",
                                padding: "1px 6px",
                                borderRadius: 4,
                                fontWeight: isMatch ? 700 : 400,
                                color: isMatch ? pal.blue : pal.textSub,
                                background: isMatch ? pal.selBg : "transparent",
                              }}
                            >
                              {opt.label}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    <Segmented
                      size="small"
                      style={{ flexShrink: 0 }}
                      value={metric}
                      onChange={(v) => setMetric(v as MetricKey)}
                      options={[
                        { label: "频率(次/h)", value: "rate_per_hour" },
                        { label: "次数", value: "scratch_count" },
                        { label: "总时长(秒)", value: "scratch_duration_s" },
                        { label: "最长单次", value: "max_scratch_duration_s" },
                        { label: "🛌睡眠打断", value: "sleep_interrupt_count" },
                      ]}
                    />
                  </div>
                </div>

                <div
                  ref={chartBoxRef}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    position: "relative",
                    width: "100%",
                    display: "flex",
                    flexDirection: "column",
                    userSelect: "none",
                  }}
                >
                  <svg
                    width={W}
                    height={H}
                    viewBox={`0 0 ${W} ${H}`}
                    style={{
                      width: "100%",
                      height: H,
                      display: "block",
                      cursor: showMinimap ? (isDraggingView ? "grabbing" : "grab") : "default",
                    }}
                    onPointerDown={(e) => {
                      if (!showMinimap || e.button !== 0) return;
                      panDragRef.current = {
                        mode: "chart",
                        startX: e.clientX,
                        trackW: plotW,
                        initV0: v0,
                        initV1: v1,
                        maxIdx: maxRowIdx,
                        moved: false,
                      };
                      setIsDraggingView(true);
                    }}
                  >
                    <defs>
                      <linearGradient id="itchAreaGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={th.lineColor} stopOpacity={0.30} />
                        <stop offset="100%" stopColor={th.lineColor} stopOpacity={0.02} />
                      </linearGradient>
                      <clipPath id="itchPlotClip">
                        <rect x={PL} y={PT - 2} width={cw} height={ch + 4} />
                      </clipPath>
                    </defs>

                    {/* C2 / C1 / C0 高辨识度绿·橙·红分区色带 + 左侧色条 + 清晰阈值分界虚线 */}
                    {yMax > th.c2Line && (
                      <>
                        <rect
                          x={PL}
                          y={PT}
                          width={cw}
                          height={Math.max(0, yAt(th.c2Line) - PT)}
                          fill={isDark ? "rgba(255,77,79,0.14)" : "rgba(255,77,79,0.10)"}
                        />
                        <rect
                          x={PL}
                          y={PT}
                          width={3.5}
                          height={Math.max(0, yAt(th.c2Line) - PT)}
                          fill={isDark ? "rgba(255,120,117,0.85)" : "#f5222d"}
                        />
                        <line
                          x1={PL}
                          y1={yAt(th.c2Line)}
                          x2={PL + cw}
                          y2={yAt(th.c2Line)}
                          stroke={isDark ? "rgba(255,120,117,0.60)" : "rgba(207,19,34,0.45)"}
                          strokeWidth={1.1}
                          strokeDasharray="4,3"
                        />
                      </>
                    )}
                    {yMax > th.c1Line && (
                      <>
                        <rect
                          x={PL}
                          y={yAt(Math.min(yMax, th.c2Line))}
                          width={cw}
                          height={Math.max(0, yAt(th.c1Line) - yAt(Math.min(yMax, th.c2Line)))}
                          fill={isDark ? "rgba(250,173,20,0.15)" : "rgba(250,173,20,0.14)"}
                        />
                        <rect
                          x={PL}
                          y={yAt(Math.min(yMax, th.c2Line))}
                          width={3.5}
                          height={Math.max(0, yAt(th.c1Line) - yAt(Math.min(yMax, th.c2Line)))}
                          fill={isDark ? "rgba(255,197,61,0.85)" : "#fa8c16"}
                        />
                        <line
                          x1={PL}
                          y1={yAt(th.c1Line)}
                          x2={PL + cw}
                          y2={yAt(th.c1Line)}
                          stroke={isDark ? "rgba(255,197,61,0.60)" : "rgba(212,107,8,0.45)"}
                          strokeWidth={1.1}
                          strokeDasharray="4,3"
                        />
                      </>
                    )}
                    <rect
                      x={PL}
                      y={yAt(Math.min(yMax, th.c1Line))}
                      width={cw}
                      height={Math.max(0, PT + ch - yAt(Math.min(yMax, th.c1Line)))}
                      fill={isDark ? "rgba(82,196,26,0.13)" : "rgba(82,196,26,0.12)"}
                    />
                    <rect
                      x={PL}
                      y={yAt(Math.min(yMax, th.c1Line))}
                      width={3.5}
                      height={Math.max(0, PT + ch - yAt(Math.min(yMax, th.c1Line)))}
                      fill={isDark ? "rgba(115,209,61,0.85)" : "#52c41a"}
                    />

                    {/* Y 轴网格线 + 右侧分区边界线 */}
                    {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                      const y = PT + ch - frac * ch;
                      const val = yMax * frac;
                      return (
                        <g key={frac}>
                          <line x1={PL} y1={y} x2={PL + cw} y2={y} stroke={pal.grid} />
                          <text x={PL - 7} y={y + 4} textAnchor="end" fontSize={11} fill={pal.textSub}>
                            {metric === "rate_per_hour" ? val.toFixed(1) : Math.round(val)}
                          </text>
                        </g>
                      );
                    })}
                    {/* Whistle 群体健康基线虚线 */}
                    {showPopBase && th.popLine <= yMax && (
                      <line
                        x1={PL}
                        y1={yAt(th.popLine)}
                        x2={PL + cw}
                        y2={yAt(th.popLine)}
                        stroke={isDark ? "#36cfc9" : "#08979c"}
                        strokeWidth={1.7}
                        strokeDasharray="5,4"
                      />
                    )}



                    {/* 跨月分界竖虚线与月份微标（滑动跨月时一眼识别月份衔接） */}
                    {dogRows.map((r, i) => {
                      if (i <= 0 || i < visLo || i > visHi) return null;
                      const ym = r.date.slice(0, 7);
                      if (ym === dogRows[i - 1].date.slice(0, 7)) return null;
                      const mx = xAt(i);
                      if (mx < PL + 16 || mx > PL + cw - 16) return null;
                      const mLabel = `${Number(ym.slice(5))}月`;
                      return (
                        <g key={`msep-${ym}-${i}`} pointerEvents="none">
                          <line
                            x1={mx}
                            y1={PT}
                            x2={mx}
                            y2={PT + ch}
                            stroke={isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.13)"}
                            strokeWidth={1}
                            strokeDasharray="3,3"
                          />
                          <text x={mx + 3} y={PT + 10} fontSize={10} fontWeight={600} fill={pal.textMute}>
                            {mLabel}
                          </text>
                        </g>
                      );
                    })}

                    {/* 裁剪在绘图区内的曲线层（左右拖拽跨月时平滑进出视窗边界，绝不越界压住Y轴） */}
                    <g clipPath="url(#itchPlotClip)">
                      {/* 逐日实时演进的动态个体基线曲线 */}
                      {showSelfBase && hasSelfCurve && dogRows.length > 0 && (
                        <g>
                          {dogRows.length > 1 && (
                            <path d={selfPath} fill="none" stroke={pal.blueSoft} strokeWidth={1.8} strokeDasharray="6,3" />
                          )}
                          {dogRows.map((r, i) => {
                            if (i < visLo - 1 || i > visHi + 1) return null;
                            return (
                              <circle
                                key={`sb-${r.date}`}
                                cx={xAt(i)}
                                cy={yAt(dynSelfVals[i])}
                                r={2.5}
                                fill={pal.dotStroke}
                                stroke={pal.blueSoft}
                                strokeWidth={1.5}
                              />
                            );
                          })}
                        </g>
                      )}

                      {/* 3 日指数平滑线 */}
                      {showEma3 && metric === "rate_per_hour" && dogRows.length > 1 && (
                        <path d={emaPath} fill="none" stroke={pal.peach} strokeWidth={1.5} strokeDasharray="3,3" />
                      )}

                      {/* 当日实测主面积 + 主折线（跨未佩戴日用浅灰虚线衔接） */}
                      {areaPath && <path d={areaPath} fill="url(#itchAreaGrad)" />}
                      {gapPath && <path d={gapPath} fill="none" stroke={greyCol} strokeWidth={1.2} strokeDasharray="3,4" />}
                      {drawnIdx.length > 1 && <path d={mainPath} fill="none" stroke={th.lineColor} strokeWidth={2.5} />}
                    </g>

                    {/* 实测圆点与点击锁定/播放热区层（单击锁定日期以查看右侧24h详情，再次单击已锁定点或双击直接播视频） */}
                    {dogRows.map((r, i) => {
                      if (i < visLo || i > visHi) return null;
                      const x = xAt(i);
                      if (!isInPlotX(x)) return null;
                      const y = yAt(vals[i]);
                      const pCol = pointColor(r);
                      const isHov = hoverIdx === i;
                      const isPin = pinnedIdx === i;
                      const showDate =
                        isPin ||
                        isHov ||
                        visCount <= 18 ||
                        (i - visLo) % Math.max(1, Math.ceil(visCount / 12)) === 0 ||
                        i === visHi;
                      const fireVideo = () =>
                        onPreviewClip
                          ? onPreviewClip(
                              r.date,
                              r.dog_key,
                              metric === "sleep_interrupt_count"
                                ? { filterSeqs: r.sleep_interrupt_seqs, triStage: true }
                                : undefined,
                            )
                          : onJumpDayDog?.(r.date, r.dog_key);
                      const hitHalfW = Math.max(4, Math.min(16, plotW / Math.max(2, visCount * 2)));
                      return (
                        <g
                          key={r.date}
                          style={{ cursor: "pointer" }}
                          onMouseEnter={() => setHoverIdx(i)}
                          onMouseLeave={() => setHoverIdx(null)}
                          onClick={() => {
                            if (suppressClickRef.current) return;
                            if (pinnedDate === r.date) {
                              fireVideo();
                            } else {
                              setPinnedDate(r.date);
                              setBarScope("day");
                              onSelectDate?.(r.date);
                            }
                          }}
                          onDoubleClick={() => {
                            if (suppressClickRef.current) return;
                            setPinnedDate(r.date);
                            onSelectDate?.(r.date);
                            fireVideo();
                          }}
                        >
                          {(isHov || isPin) && (
                            <line
                              x1={x}
                              y1={PT}
                              x2={x}
                              y2={PT + ch}
                              stroke={isPin ? "rgba(255,133,192,0.65)" : pal.borderSel}
                              strokeWidth={isPin ? 1.6 : 1}
                              strokeDasharray={isPin ? "4,2" : "2,2"}
                            />
                          )}
                          <rect x={x - hitHalfW} y={PT} width={hitHalfW * 2} height={ch} fill="transparent" />
                          {(() => {
                            const ws = wsArr[i];
                            if (ws === "unworn") {
                              // 未佩戴：灰 × 直接沿着跨接虚线走，一眼对应到具体缺失段
                              const by = pointYs[i];
                              const s = isHov || isPin ? 3.8 : 2.9;
                              return (
                                <g>
                                  {isPin && <circle cx={x} cy={by} r={8} fill="rgba(255,133,192,0.20)" stroke="#ff85c0" strokeWidth={1.5} />}
                                  <circle cx={x} cy={by} r={s + 1.4} fill={pal.dotStroke} fillOpacity={0.82} />
                                  <path
                                    d={`M${(x - s).toFixed(1)},${(by - s).toFixed(1)} L${(x + s).toFixed(1)},${(by + s).toFixed(1)} M${(x + s).toFixed(1)},${(by - s).toFixed(1)} L${(x - s).toFixed(1)},${(by + s).toFixed(1)}`}
                                    stroke={isHov || isPin ? pal.text : greyCol}
                                    strokeWidth={isHov || isPin ? 1.8 : 1.45}
                                    strokeLinecap="round"
                                  />
                                </g>
                              );
                            }
                            const rr = isHov || isPin ? 6 : 4.2;
                            return (
                              <g>
                                {isPin && <circle cx={x} cy={y} r={9} fill="rgba(255,133,192,0.20)" stroke="#ff85c0" strokeWidth={1.5} />}
                                {ws === "short" ? (
                                  <circle cx={x} cy={y} r={rr} fill={pal.dotStroke} stroke={pCol} strokeWidth={1.8} strokeDasharray="2,1.5" />
                                ) : (
                                  <circle cx={x} cy={y} r={rr} fill={pCol} stroke={pal.dotStroke} strokeWidth={1.6} />
                                )}
                              </g>
                            );
                          })()}
                          {showDate && (
                            <text
                              x={x}
                              y={H - 8}
                              textAnchor="middle"
                              fontSize={10.5}
                              fontWeight={isPin ? 700 : 400}
                              fill={isPin ? pal.pink : isHov ? pal.text : pal.textMute}
                            >
                              {r.date.slice(5)}
                            </text>
                          )}
                        </g>
                      );
                    })}

                    {/* 顶层分区与基线微徽标（2D 全线段寻空档停靠 + 位于折线上层，绝不被任何线穿过） */}
                    <g pointerEvents="none">
                      {smartBandBadges.map((lb) => (
                        <g key={lb.key}>
                          <rect
                            x={lb.cx - lb.w / 2}
                            y={lb.y - 8}
                            width={lb.w}
                            height={15.5}
                            rx={4}
                            fill={lb.bg}
                            stroke={lb.bd}
                            strokeWidth={0.9}
                          />
                          <text
                            x={lb.cx}
                            y={lb.y + 3.5}
                            textAnchor="middle"
                            fontSize={10.5}
                            fontWeight={600}
                            fill={lb.fg}
                          >
                            {lb.text}
                          </text>
                        </g>
                      ))}
                    </g>

                    {/* 最顶层数值标签层（全线段采样上下自动寻空 + 深色描边光晕，连首尾端点与平滑线都自动避开） */}
                    <g pointerEvents="none">
                      {dogRows.map((r, i) => {
                        const pl = pointLabelLayouts[i];
                        if (!pl || !pl.show) return null;
                        const x = xAt(i);
                        const y = yAt(vals[i]);
                        const pCol = pointColor(r);
                        const { placeBelow, yPrimary, ySub } = pl;
                        const primaryTxt =
                          metric === "rate_per_hour"
                            ? `${(r.rate_per_hour ?? 0).toFixed(2)}/h`
                            : metric === "scratch_count"
                              ? `${r.scratch_count}次`
                              : metric === "sleep_interrupt_count"
                                ? `${r.sleep_interrupt_count ?? 0}次`
                                : `${Math.round(vals[i])}s`;
                        const subTxt =
                          metric === "rate_per_hour"
                            ? `${r.scratch_count}次·${Math.round(r.scratch_duration_s)}s`
                            : metric === "scratch_count"
                              ? `${Math.round(r.scratch_duration_s)}s·${(r.rate_per_hour ?? 0).toFixed(1)}/h`
                              : metric === "sleep_interrupt_count"
                                ? (r.sleep_interrupt_bouts ?? 0) > (r.sleep_interrupt_count ?? 0)
                                  ? `连挠${r.sleep_interrupt_bouts}段`
                                  : `睡${(r.sleep_hours ?? 0).toFixed(1)}h`
                                : `${r.scratch_count}次`;
                        const haloStyle = {
                          paintOrder: "stroke" as const,
                          stroke: pal.halo,
                          strokeWidth: 4.5,
                          strokeLinejoin: "round" as const,
                        };
                        return (
                          <g key={`lbl-${r.date}`}>
                            <text
                              x={x}
                              y={yPrimary}
                              textAnchor="middle"
                              fontSize={11}
                              fontWeight={700}
                              fill={pCol}
                              style={haloStyle}
                            >
                              {primaryTxt}
                            </text>
                            {visCount <= 15 && (!placeBelow || y + 27 <= PT + ch) && (
                              <text
                                x={x}
                                y={ySub}
                                textAnchor="middle"
                                fontSize={9.5}
                                fill={pal.textSub}
                                style={haloStyle}
                              >
                                ({subTxt})
                              </text>
                            )}
                          </g>
                        );
                      })}
                    </g>
                  </svg>

                  {/* 底部全周期跨月缩略导航滑轨（Minimap Slider：支持拖滑块跨月巡航、拉两端手柄缩放天数、点任意月份直接跳过去） */}
                  {showMinimap && (() => {
                    const mH = 26;
                    const miniMax = Math.max(th.c2Line, ...vals, 0.5) * 1.08;
                    const mxAt = (i: number) => (maxRowIdx <= 0 ? cw / 2 : (i / maxRowIdx) * cw);
                    const myAt = (v: number) => mH - 3 - (Math.max(0, Math.min(v, miniMax)) / miniMax) * (mH - 7);
                    const miniPts = drawnIdx.map((i) => `${mxAt(i).toFixed(1)},${myAt(vals[i]).toFixed(1)}`);
                    const miniLine = miniPts.length > 1 ? `M${miniPts.join(" L")}` : "";
                    const miniArea =
                      miniPts.length > 1
                        ? `M${mxAt(drawnIdx[0]).toFixed(1)},${mH - 2} L${miniPts.join(" L")} L${mxAt(drawnIdx[drawnIdx.length - 1]).toFixed(1)},${mH - 2} Z`
                        : "";
                    const tx0 = Math.max(0, Math.min(cw - 12, (v0 / Math.max(1, maxRowIdx)) * cw));
                    const tx1 = Math.max(tx0 + 14, Math.min(cw, (v1 / Math.max(1, maxRowIdx)) * cw));
                    const tw = Math.max(14, tx1 - tx0);
                    const monthMarks: Array<{ ym: string; x: number; label: string }> = [];
                    for (let i = 0; i < dogRows.length; i++) {
                      const ym = dogRows[i].date.slice(0, 7);
                      if (i === 0 || ym !== dogRows[i - 1].date.slice(0, 7)) {
                        monthMarks.push({ ym, x: mxAt(i), label: `${ym.slice(2, 4)}.${ym.slice(5)}` });
                      }
                    }
                    const dStartStr = dogRows[visLo]?.date.slice(5) ?? "";
                    const dEndStr = dogRows[visHi]?.date.slice(5) ?? "";
                    return (
                      <div
                        ref={minimapRef}
                        style={{
                          marginLeft: PL,
                          marginRight: PR,
                          height: mH,
                          marginTop: 2,
                          position: "relative",
                          borderRadius: 5,
                          background: pal.surfaceTrack,
                          border: `1px solid ${pal.border}`,
                          overflow: "hidden",
                        }}
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const clickX = e.clientX - rect.left;
                          const span = v1 - v0;
                          const centerIdx = (clickX / Math.max(80, rect.width)) * maxRowIdx;
                          let nv0 = centerIdx - span * 0.5;
                          let nv1 = nv0 + span;
                          if (nv0 < 0) {
                            nv0 = 0;
                            nv1 = Math.min(maxRowIdx, span);
                          } else if (nv1 > maxRowIdx) {
                            nv1 = maxRowIdx;
                            nv0 = Math.max(0, maxRowIdx - span);
                          }
                          setViewWin({ dogKey: activeDogKey, v0: nv0, v1: nv1 });
                          panDragRef.current = {
                            mode: "thumb",
                            startX: e.clientX,
                            trackW: rect.width,
                            initV0: nv0,
                            initV1: nv1,
                            maxIdx: maxRowIdx,
                            moved: true,
                          };
                          setIsDraggingView(true);
                        }}
                      >
                        <svg width={cw} height={mH} viewBox={`0 0 ${cw} ${mH}`} style={{ width: "100%", height: "100%", display: "block" }}>
                          {miniArea && <path d={miniArea} fill={th.lineColor} fillOpacity={0.16} />}
                          {miniLine && <path d={miniLine} fill="none" stroke={th.lineColor} strokeWidth={1.2} strokeOpacity={0.8} />}
                          {/* 全局 C1/C2 异常高发日微红/黄刻度提示 */}
                          {dogRows.map((r, i) => {
                            if (wearStatusOf(r) !== "ok") return null;
                            if (r.c_ref_level !== "C2" && r.c_ref_level !== "C1") return null;
                            const col = r.c_ref_level === "C2" ? "#ff4d4f" : "#faad14";
                            const x = mxAt(i);
                            return <line key={`mk-${i}`} x1={x} y1={mH - 5} x2={x} y2={mH} stroke={col} strokeWidth={1.6} strokeOpacity={0.85} />;
                          })}
                          {/* 月份刻度分割线与月份名 */}
                          {monthMarks.map((mm, idx) => (
                            <g key={mm.ym}>
                              {idx > 0 && (
                                <line
                                  x1={mm.x}
                                  y1={0}
                                  x2={mm.x}
                                  y2={mH}
                                  stroke={isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.18)"}
                                  strokeDasharray="2,2"
                                />
                              )}
                              <text
                                x={mm.x + 4}
                                y={10}
                                fontSize={9.5}
                                fontWeight={600}
                                fill={pal.textSub}
                                style={{ pointerEvents: "none" }}
                              >
                                {mm.label}
                              </text>
                            </g>
                          ))}
                          {/* 视窗左右遮罩帘 */}
                          {tx0 > 0 && (
                            <rect x={0} y={0} width={tx0} height={mH} fill={isDark ? "rgba(0,0,0,0.46)" : "rgba(15,23,42,0.12)"} />
                          )}
                          {tx1 < cw && (
                            <rect x={tx1} y={0} width={cw - tx1} height={mH} fill={isDark ? "rgba(0,0,0,0.46)" : "rgba(15,23,42,0.12)"} />
                          )}
                        </svg>

                        {/* 可平滑拖拽平移与左右拉伸的视窗滑块 */}
                        <div
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            if (e.button !== 0) return;
                            const trackW = minimapRef.current?.getBoundingClientRect().width || cw;
                            panDragRef.current = {
                              mode: "thumb",
                              startX: e.clientX,
                              trackW,
                              initV0: v0,
                              initV1: v1,
                              maxIdx: maxRowIdx,
                              moved: false,
                            };
                            setIsDraggingView(true);
                          }}
                          title={`当前视窗：${dStartStr} ~ ${dEndStr}（共 ${visCount}/${dogRows.length} 天 · 左右拖动看前后月，滚轮或拉边缘调跨度）`}
                          style={{
                            position: "absolute",
                            left: `${(tx0 / cw) * 100}%`,
                            width: `${(tw / cw) * 100}%`,
                            top: 0,
                            bottom: 0,
                            border: `1.5px solid ${pal.blue}`,
                            background: isDark ? "rgba(22,119,255,0.15)" : "rgba(22,119,255,0.10)",
                            borderRadius: 4,
                            cursor: isDraggingView ? "grabbing" : "grab",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            boxSizing: "border-box",
                          }}
                        >
                          {/* 左拉伸手柄 */}
                          <div
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              if (e.button !== 0) return;
                              const trackW = minimapRef.current?.getBoundingClientRect().width || cw;
                              panDragRef.current = {
                                mode: "left",
                                startX: e.clientX,
                                trackW,
                                initV0: v0,
                                initV1: v1,
                                maxIdx: maxRowIdx,
                                moved: false,
                              };
                              setIsDraggingView(true);
                            }}
                            style={{
                              width: 7,
                              height: "100%",
                              cursor: "ew-resize",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              background: isDark ? "rgba(105,177,255,0.28)" : "rgba(22,119,255,0.22)",
                            }}
                          >
                            <div style={{ width: 1.5, height: 10, borderRadius: 1, background: pal.blue }} />
                          </div>

                          {tw >= 92 && (
                            <span
                              style={{
                                fontSize: 9.5,
                                fontWeight: 700,
                                color: pal.blue,
                                background: isDark ? "rgba(15,23,42,0.72)" : "rgba(255,255,255,0.82)",
                                padding: "0 5px",
                                borderRadius: 3,
                                lineHeight: "14px",
                                pointerEvents: "none",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {dStartStr} ~ {dEndStr} ({visCount}天)
                            </span>
                          )}

                          {/* 右拉伸手柄 */}
                          <div
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              if (e.button !== 0) return;
                              const trackW = minimapRef.current?.getBoundingClientRect().width || cw;
                              panDragRef.current = {
                                mode: "right",
                                startX: e.clientX,
                                trackW,
                                initV0: v0,
                                initV1: v1,
                                maxIdx: maxRowIdx,
                                moved: false,
                              };
                              setIsDraggingView(true);
                            }}
                            style={{
                              width: 7,
                              height: "100%",
                              cursor: "ew-resize",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              background: isDark ? "rgba(105,177,255,0.28)" : "rgba(22,119,255,0.22)",
                            }}
                          >
                            <div style={{ width: 1.5, height: 10, borderRadius: 1, background: pal.blue }} />
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {/* 悬停浮窗详情（悬停左半区时自动靠右停靠，绝不遮挡当前鼠标悬停点） */}
                  {hoverIdx !== null && dogRows[hoverIdx] && (() => {
                    const hr = dogRows[hoverIdx];
                    const onLeftHalf = xAt(hoverIdx) < PL + cw * 0.48;
                    return (
                      <div
                        style={{
                          position: "absolute",
                          top: 6,
                          left: onLeftHalf ? undefined : PL + 10,
                          right: onLeftHalf ? PR + 10 : undefined,
                          zIndex: 10,
                          background: pal.cardBg,
                          border: `1px solid ${pal.cardBd}`,
                          color: pal.text,
                          boxShadow: isDark ? "0 6px 20px rgba(0,0,0,0.45)" : "0 6px 20px rgba(0,0,0,0.12)",
                          borderRadius: 6,
                          padding: "6px 10px",
                          fontSize: 11.5,
                          lineHeight: 1.65,
                          pointerEvents: "none",
                        }}
                      >
                        <div style={{ fontWeight: 700, color: pointColor(hr) }}>
                          {hr.date} · {wearStatusOf(hr) === "ok" ? `${hr.whistle_tier} → ${hr.c_ref_level}` : `${hr.whistle_tier} · 不评级`}
                          <span style={{ fontWeight: 400, opacity: 0.85, marginLeft: 6 }}>
                            {pinnedDate === hr.date
                              ? "（📌 已固定该天 · 再点一下直接播视频）"
                              : "（单击固定该天看右侧详情 · 双击直接播视频）"}
                          </span>
                        </div>
                        <div>
                          纯爪抓挠实测：<b>{hr.rate_per_hour ?? "-"} 次/h</b> ｜ <b>{hr.scratch_count} 次</b>
                          {hr.scratch_count > 0 ? `（均 ${(hr.scratch_duration_s / hr.scratch_count).toFixed(1)}s/次 · 最长 ${hr.max_scratch_duration_s}s）` : ""}
                          {" ｜ "}实测总时长 <b style={{ color: pal.amber }}>{Math.round(hr.scratch_duration_s)}s</b>（Whistle 24h折算 <b>{Math.round(hr.norm_24h_duration_s ?? hr.scratch_duration_s)}s/天</b>）
                        </div>
                        <div style={{ color: pal.blueSoft }}>
                          当日动态个体基线：<b>{hr.dynamic_baseline_rate} 次/h</b>（约 {hr.dynamic_baseline_count} 次/天 · 自身 {hr.ratio_vs_self ?? "-"}× · 群体 {hr.ratio_vs_group ?? "-"}×）
                        </div>
                        <div style={{ color: (hr.sleep_interrupt_count ?? 0) >= 2 ? pal.pink : pal.textSub }}>
                          🛌 睡眠 <b>{hr.sleep_hours ?? 0}h</b> · 被痒醒 <b>{hr.sleep_interrupt_count ?? 0} 次</b>
                          {(hr.sleep_interrupt_bouts ?? 0) > (hr.sleep_interrupt_count ?? 0) ? `（醒后连挠 ${hr.sleep_interrupt_bouts} 段）` : ""}
                          {" · "}深睡0-5h <b>{hr.deep_night_interrupt_count ?? 0} 次</b>
                        </div>
                        {wearStatusOf(hr) !== "ok" && (
                          <div style={{ color: pal.amber }}>
                            {wearStatusOf(hr) === "unworn"
                              ? `⚠ 未佩戴：有效佩戴 ${hr.wear_hours}h${(hr.desk_idle_hours ?? 0) > 0 ? `（另有 ${hr.desk_idle_hours}h 疑似项圈静置在桌面/充电）` : ""}，当天不评级、不计入基线`
                              : `⚠ 佩戴不足 12h：仅 ${hr.wear_hours}h，漏掉部分时段（如夜间），不给正式等级、不计入基线${hr.suspect_level ? `；已折算到 ${hr.suspect_level} 水平，建议补戴复核` : ""}`}
                          </div>
                        )}
                        <div style={{ opacity: 0.72 }}>
                          有效佩戴 {hr.wear_hours}h{(hr.desk_idle_hours ?? 0) > 0 && wearStatusOf(hr) !== "unworn" ? `（已扣除桌面静置 ${hr.desk_idle_hours}h）` : ""}（累计 {hr.total_green_days} 绿灯天）· 夜间 {hr.night_count} 次 · 10min簇发 {hr.cluster_count ?? 0} 次
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* 右侧行为结构副图（睡眠被痒醒24h剖面 + 24h昼夜/痒醒时段分布 + 单次时长簇发结构） */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 0 }}>
                {/* 副图 0：24h 睡眠剖面与瘙痒打断条带（点击任一红色打断针直接弹窗看痒醒视频！） */}
                <div
                  style={{
                    flex: "none",
                    padding: "6px 10px",
                    borderRadius: 8,
                    border: `1px solid ${pal.sleepCardBd}`,
                    background: pal.sleepCardBg,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, marginBottom: 4, whiteSpace: "nowrap" }}>
                    <Tooltip title="同一段≥5min真睡眠被抓挠痒醒记为 1 次痒醒（若醒后90s内连续狂挠多段，自动归入该次痒醒簇，红针数与痒醒次数 1:1 严格一致）。点击任一红针或下方时刻标签可直接看三段合并视频！">
                      <Text strong style={{ fontSize: 12, cursor: "help" }}>
                        🛌 睡眠被痒醒
                      </Text>
                    </Tooltip>
                    {focusRow && (
                      <span style={{ fontSize: 10.5 }}>
                        <span style={{ opacity: 0.7 }}>{focusRow.date.slice(5)} 睡{(focusRow.sleep_hours ?? 0).toFixed(1)}h · </span>
                        <b style={{ color: (focusRow.sleep_interrupt_count ?? 0) >= 5 ? pal.red : (focusRow.sleep_interrupt_count ?? 0) >= 2 ? pal.amber : pal.green }}>
                          痒醒 {focusRow.sleep_interrupt_count ?? 0}次
                        </b>
                        {(focusRow.sleep_interrupt_bouts ?? 0) > (focusRow.sleep_interrupt_count ?? 0) && (
                          <span style={{ opacity: 0.75 }}> ({focusRow.sleep_interrupt_bouts}段)</span>
                        )}
                      </span>
                    )}
                  </div>

                  {/* 24h 睡眠块 + 红色闪电痒醒针条带（红针数与痒醒次数 1:1 对应） */}
                  <div
                    style={{
                      position: "relative",
                      height: 22,
                      borderRadius: 4,
                      background: pal.surfaceTrack,
                      border: `1px solid ${pal.border}`,
                      overflow: "visible",
                    }}
                  >
                    <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: "25%", background: pal.sleepNightBg, borderRadius: "4px 0 0 4px" }} />
                    <div style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: "8.33%", background: pal.sleepNightBg, borderRadius: "0 4px 4px 0" }} />

                    {(focusRow?.sleep_spans ?? []).map(([m0, m1], idx) => (
                      <Tooltip key={`sl-${idx}`} title={`睡眠时段 ${fmtMinClock(m0)}–${fmtMinClock(m1)}（连续睡 ${Math.round(m1 - m0)} 分钟）`}>
                        <div
                          style={{
                            position: "absolute",
                            left: `${(m0 / 1440) * 100}%`,
                            width: `${Math.max(0.6, ((m1 - m0) / 1440) * 100)}%`,
                            top: 3,
                            bottom: 3,
                            borderRadius: 2,
                            background: "rgba(146,84,222,0.52)",
                            borderTop: "1.5px solid #b37feb",
                          }}
                        />
                      </Tooltip>
                    ))}

                    {(focusRow?.sleep_interrupt_marks ?? []).map(([mAt, durS, seq, preMin, postResumed, boutCnt], idx) => {
                      const bc = boutCnt ?? 1;
                      return (
                        <Tooltip
                          key={`intr-${seq}-${idx}`}
                          title={`${fmtMinClock(mAt)} 三段联看：①睡前连睡 ${preMin}min → ②${bc > 1 ? `连续狂挠 ${bc} 段共 ${durS}s` : `抓挠 ${durS}s`} (#${seq}) → ③${postResumed ? "挠后恢复入睡" : "挠后醒来活动"}（点击看合并视频）`}
                        >
                          <div
                            onClick={() =>
                              focusRow &&
                              onPreviewClip?.(focusRow.date, focusRow.dog_key, {
                                seq,
                                filterSeqs: focusRow.sleep_interrupt_seqs,
                                triStage: true,
                              })
                            }
                            style={{
                              position: "absolute",
                              left: `${(mAt / 1440) * 100}%`,
                              top: -2,
                              bottom: -2,
                              width: 8,
                              transform: "translateX(-50%)",
                              cursor: "pointer",
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "center",
                              zIndex: 4,
                            }}
                          >
                            <div style={{ width: bc > 1 ? 6 : 4.5, height: bc > 1 ? 6 : 4.5, borderRadius: "50%", background: "#ff4d4f", boxShadow: "0 0 5px #ff4d4f" }} />
                            <div style={{ width: bc > 1 ? 2.6 : 1.8, flex: 1, background: "#ff4d4f" }} />
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>

                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, opacity: 0.46, marginTop: 1 }}>
                    <span>00h</span>
                    <span>06h</span>
                    <span>12h</span>
                    <span>18h</span>
                    <span>24h</span>
                  </div>

                  {/* 当日每次痒醒的独立可点标签列表（即使时间靠得很近也能逐个看清、逐个点开三段视频！） */}
                  {(focusRow?.sleep_interrupt_marks?.length ?? 0) > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: 4,
                        marginTop: 4,
                        maxHeight: 46,
                        overflowY: "auto",
                      }}
                    >
                      {(focusRow?.sleep_interrupt_marks ?? []).map(([mAt, durS, seq, preMin, postResumed, boutCnt], idx) => {
                        const bc = boutCnt ?? 1;
                        return (
                          <Tooltip
                            key={`chip-${seq}-${idx}`}
                            title={`睡 ${preMin}min 后痒醒 → ${bc > 1 ? `连挠${bc}段(${durS}s)` : `挠${durS}s`} → ${postResumed ? "复睡" : "醒来活动"}（点击看三段合并视频）`}
                          >
                            <span
                              onClick={() =>
                                focusRow &&
                                onPreviewClip?.(focusRow.date, focusRow.dog_key, {
                                  seq,
                                  filterSeqs: focusRow.sleep_interrupt_seqs,
                                  triStage: true,
                                })
                              }
                              style={{
                                cursor: "pointer",
                                fontSize: 10,
                                lineHeight: "17px",
                                padding: "0 5px",
                                borderRadius: 4,
                                background: bc >= 3 ? pal.pinkChipStrongBg : pal.pinkChipBg,
                                border: `1px solid ${bc >= 3 ? "rgba(255,120,117,0.5)" : "rgba(255,133,192,0.32)"}`,
                                color: bc >= 3 ? pal.pinkChipStrongFg : pal.pinkChipFg,
                                whiteSpace: "nowrap",
                              }}
                            >
                              ▶{fmtMinClock(mAt)}{bc > 1 ? ` ×${bc}` : ` ${Math.round(durS)}s`}
                            </span>
                          </Tooltip>
                        );
                      })}
                    </div>
                  )}

                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, marginTop: 3, opacity: 0.82 }}>
                    <span>
                      <span style={{ color: pal.purple }}>■睡眠</span>{" "}
                      <span style={{ color: pal.red, fontWeight: 600 }}>┃痒醒</span>
                    </span>
                    <span>
                      累计 <b style={{ color: pal.pink }}>{activeBaseline.total_sleep_interrupts ?? 0}次</b>
                      {(activeBaseline.total_sleep_interrupt_bouts ?? 0) > (activeBaseline.total_sleep_interrupts ?? 0)
                        ? `(${activeBaseline.total_sleep_interrupt_bouts}段)`
                        : ""}
                      {" · "}深睡{activeBaseline.deep_night_interrupts ?? 0}次
                    </span>
                  </div>
                </div>

                {/* 副图 1：24 小时昼夜与痒醒时段堆叠分布 */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 0,
                    padding: "6px 10px",
                    borderRadius: 8,
                    border: `1px solid ${pal.border}`,
                    background: pal.surfaceAlt,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, marginBottom: 2 }}>
                    <Text strong style={{ fontSize: 12 }}>
                      🌙 24h 昼夜与痒醒分布
                    </Text>
                    {pinnedRow && hoverIdx === null ? (
                      <span style={{ fontSize: 10.5 }}>
                        <a
                          style={{ fontWeight: barScope === "day" ? 700 : 400, color: barScope === "day" ? pal.pink : pal.textMute }}
                          onClick={() => setBarScope("day")}
                        >
                          📌{pinnedRow.date.slice(5)}
                        </a>
                        <span style={{ opacity: 0.35, margin: "0 4px" }}>|</span>
                        <a
                          style={{ fontWeight: barScope === "all" ? 700 : 400, color: barScope === "all" ? pal.blue : pal.textMute }}
                          onClick={() => setBarScope("all")}
                        >
                          累计{activeBaseline.days}天
                        </a>
                      </span>
                    ) : (
                      <span style={{ opacity: 0.65, fontSize: 10.5 }}>
                        {dayScopedRow ? dayScopedRow.date.slice(5) : `累计 ${activeBaseline.days} 天`}
                      </span>
                    )}
                  </div>
                  <div style={{ flex: 1, display: "flex", alignItems: "flex-end", gap: 2, paddingTop: 4, minHeight: 54 }}>
                    {hourlyArr.map((cnt, h) => {
                      const isNight = h >= 22 || h < 6;
                      const intrCnt = Math.min(cnt, hourlyIntrArr[h] || 0);
                      const pct = cnt > 0 ? Math.max(11, Math.round((cnt / maxHrCnt) * 100)) : 4;
                      const intrSharePct = cnt > 0 ? Math.round((intrCnt / cnt) * 100) : 0;
                      const baseCol = isNight ? "#9254de" : "#4096ff";
                      return (
                        <Tooltip
                          key={h}
                          title={`${String(h).padStart(2, "0")}:00–${String(h + 1).padStart(2, "0")}:00：共 ${cnt} 次抓挠${intrCnt > 0 ? `（其中睡眠被痒醒 ${intrCnt} 次）` : ""}`}
                        >
                          <div style={{ flex: 1, height: "100%", display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center" }}>
                            <div
                              style={{
                                width: "100%",
                                height: `${pct}%`,
                                borderRadius: "2px 2px 0 0",
                                overflow: "hidden",
                                display: "flex",
                                flexDirection: "column",
                                background: cnt === 0 ? pal.barEmpty : baseCol,
                                transition: "height 0.15s ease",
                              }}
                            >
                              {intrCnt > 0 && (
                                <div style={{ width: "100%", height: `${intrSharePct}%`, minHeight: 3, background: "#ff4d4f" }} />
                              )}
                            </div>
                          </div>
                        </Tooltip>
                      );
                    })}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, opacity: 0.5, marginTop: 2 }}>
                    <span>00h</span>
                    <span>06h</span>
                    <span>12h</span>
                    <span>18h</span>
                    <span>23h</span>
                  </div>
                  <div style={{ fontSize: 10.5, opacity: 0.78, marginTop: 1 }}>
                    <span style={{ color: pal.red }}>■ 痒醒</span>
                    {" · "}
                    <span style={{ color: pal.purple }}>■ 夜间 {activeBaseline.night_pct ?? 0}%</span>
                    {" · "}
                    <span style={{ color: pal.blue }}>■ 白天 {(100 - (activeBaseline.night_pct ?? 0)).toFixed(1)}%</span>
                  </div>
                </div>

                {/* 副图 2：单次时长分布 & 簇发占比 */}
                <div
                  style={{
                    flex: "none",
                    padding: "7px 10px",
                    borderRadius: 8,
                    border: `1px solid ${pal.border}`,
                    background: pal.surfaceAlt,
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, marginBottom: 5 }}>
                    <Text strong style={{ fontSize: 12 }}>⚡ 抓挠强度与簇发结构</Text>
                    <span style={{ fontSize: 11, color: (activeBaseline.burst_pct ?? 0) >= 35 ? pal.peach : pal.textSub }}>
                      连续簇发 {activeBaseline.burst_pct ?? 0}%
                    </span>
                  </div>
                  <div style={{ display: "flex", height: 14, borderRadius: 4, overflow: "hidden", marginBottom: 5 }}>
                    <Tooltip title={`轻短抓挠 (<5s)：${buckets[0]} 次`}>
                      <div style={{ width: `${(buckets[0] / bucketTot) * 100}%`, background: "#52c41a" }} />
                    </Tooltip>
                    <Tooltip title={`中度抓挠 (5~15s)：${buckets[1]} 次`}>
                      <div style={{ width: `${(buckets[1] / bucketTot) * 100}%`, background: "#faad14" }} />
                    </Tooltip>
                    <Tooltip title={`长段狂挠 (≥15s)：${buckets[2]} 次`}>
                      <div style={{ width: `${(buckets[2] / bucketTot) * 100}%`, background: "#ff4d4f" }} />
                    </Tooltip>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, opacity: 0.78 }}>
                    <span style={{ color: pal.green }}>&lt;5s {buckets[0]}次</span>
                    <span style={{ color: pal.amber }}>5~15s {buckets[1]}次</span>
                    <span style={{ color: pal.red }}>≥15s {buckets[2]}次</span>
                  </div>
                </div>
              </div>
            </div>

            {/* 底部紧凑每日数据表（缩小至 ~145px 高度，退居辅助查阅角色） */}
            <div style={{ flex: "none", height: 145, overflow: "auto", border: `1px solid ${pal.border}`, borderRadius: 8 }}>
              <Table
                size="small"
                sticky
                rowKey={(r) => `${r.date}_${r.dog_key}`}
                dataSource={[...dogRows].reverse()}
                pagination={false}
                onRow={(r) => ({
                  onClick: () => {
                    setPinnedDate(r.date);
                    setBarScope("day");
                    onSelectDate?.(r.date);
                  },
                  onDoubleClick: () =>
                    onPreviewClip
                      ? onPreviewClip(
                          r.date,
                          r.dog_key,
                          metric === "sleep_interrupt_count"
                            ? { filterSeqs: r.sleep_interrupt_seqs, triStage: true }
                            : undefined,
                        )
                      : onJumpDayDog?.(r.date, r.dog_key),
                  style: {
                    cursor: "pointer",
                    background: pinnedDate === r.date ? pal.pinkRowBg : undefined,
                  },
                })}
                columns={[
                  { title: "日期", dataIndex: "date", width: 72, render: (v: string) => v.slice(5) },
                  {
                    title: "Whistle / C档",
                    key: "wc",
                    width: 128,
                    render: (_: unknown, r: ItchDailyRow) => {
                      const ws = wearStatusOf(r);
                      if (ws === "unworn") {
                        return <span style={{ color: greyCol, fontSize: 11.5 }}>未佩戴 · 不评级</span>;
                      }
                      if (ws === "short") {
                        const sc = r.suspect_level ? C_COLOR[r.suspect_level] : null;
                        return (
                          <span style={{ fontSize: 11.5, color: sc ? sc.fg : greyCol, border: `1px dashed ${sc ? sc.bd : greyCol}`, borderRadius: 4, padding: "0 4px" }}>
                            佩戴不足{r.suspect_level ? ` · 疑似${r.suspect_level}` : ""}
                          </span>
                        );
                      }
                      const cl = r.c_ref_level || "C0";
                      const cc = C_COLOR[cl];
                      return cc ? (
                        <span style={{ color: cc.fg, fontWeight: 600, fontSize: 11.5 }}>
                          {cl} · {r.whistle_tier?.replace("Whistle", "W")}
                        </span>
                      ) : (
                        <Text type="secondary" style={{ fontSize: 11 }}>{r.whistle_tier}</Text>
                      );
                    },
                  },
                  {
                    title: "频率 (次/h)",
                    dataIndex: "rate_per_hour",
                    width: 92,
                    sorter: (a, b) => (a.rate_per_hour ?? -1) - (b.rate_per_hour ?? -1),
                    render: (v: number | null, r: ItchDailyRow) =>
                      wearStatusOf(r) === "unworn" ? (
                        <span style={{ color: greyCol }}>-</span>
                      ) : (
                        <span style={{ color: pointColor(r), fontWeight: wearStatusOf(r) === "ok" ? 700 : 400 }}>{v ?? "-"}</span>
                      ),
                  },
                  {
                    title: "次数",
                    dataIndex: "scratch_count",
                    width: 68,
                    sorter: (a, b) => a.scratch_count - b.scratch_count,
                    render: (v: number) => <b>{v}次</b>,
                  },
                  {
                    title: "动态个体基线",
                    dataIndex: "dynamic_baseline_rate",
                    width: 118,
                    render: (v: number | undefined, r: ItchDailyRow) => (
                      <span style={{ color: pal.blue, fontSize: 11.5 }}>
                        {v ?? "-"}/h <span style={{ opacity: 0.65 }}>({r.ratio_vs_self ?? "-"}×)</span>
                      </span>
                    ),
                  },
                  {
                    title: "总时长 (Whistle秒/天)",
                    dataIndex: "scratch_duration_s",
                    width: 132,
                    sorter: (a, b) => a.scratch_duration_s - b.scratch_duration_s,
                    render: (v: number, r: ItchDailyRow) => {
                      const rawS = Math.round(v);
                      const normS = Math.round(r.norm_24h_duration_s ?? v);
                      const avgS = r.scratch_count > 0 ? (v / r.scratch_count).toFixed(1) : "-";
                      return (
                        <Tooltip title={`实测纯爪抓挠总时长 ${rawS}s（佩戴 ${r.wear_hours}h → Whistle 24h折算 ${normS}s/天 · 单次均长 ${avgS}s）`}>
                          <span>
                            <b>{rawS}s</b>
                            {Math.abs(normS - rawS) >= 2 ? (
                              <span style={{ opacity: 0.68, fontSize: 11 }}> (折{normS}s)</span>
                            ) : null}
                          </span>
                        </Tooltip>
                      );
                    },
                  },
                  {
                    title: "最长单次",
                    dataIndex: "max_scratch_duration_s",
                    width: 86,
                    sorter: (a, b) => a.max_scratch_duration_s - b.max_scratch_duration_s,
                    render: (v: number, r: ItchDailyRow) =>
                      r.scratch_count > 0 ? (
                        <Tooltip title="点击直接弹窗播放该天单次最长的抓挠视频">
                          <a style={{ fontWeight: 600 }} onClick={() => onPreviewClip?.(r.date, r.dog_key)}>
                            ▶ {v}s
                          </a>
                        </Tooltip>
                      ) : (
                        <span>0s</span>
                      ),
                  },
                  {
                    title: "🛌 睡眠痒醒",
                    dataIndex: "sleep_interrupt_count",
                    width: 112,
                    sorter: (a, b) => (a.sleep_interrupt_count ?? 0) - (b.sleep_interrupt_count ?? 0),
                    render: (v: number | undefined, r: ItchDailyRow) => {
                      const ic = v ?? 0;
                      const sh = (r.sleep_hours ?? 0).toFixed(1);
                      const col = ic >= 5 ? pal.red : ic >= 2 ? pal.amber : pal.textSub;
                      return ic > 0 ? (
                        <Tooltip title={`当日睡眠 ${sh}h，被抓挠打断 ${ic} 次（凌晨深睡0-5h ${r.deep_night_interrupt_count ?? 0} 次）。点击直接播放痒醒片段！`}>
                          <a
                            style={{ color: col, fontWeight: 700 }}
                            onClick={(e) => { e.stopPropagation(); setPinnedDate(r.date); onSelectDate?.(r.date); onPreviewClip?.(r.date, r.dog_key, { filterSeqs: r.sleep_interrupt_seqs, triStage: true }); }}
                          >
                            ▶ {ic}次{(r.sleep_interrupt_bouts ?? 0) > ic ? `(${r.sleep_interrupt_bouts}段)` : ""} <span style={{ opacity: 0.65, fontWeight: 400, fontSize: 10.5 }}>{sh}h</span>
                          </a>
                        </Tooltip>
                      ) : (
                        <span style={{ opacity: 0.6, fontSize: 11.5 }}>0次 ({sh}h)</span>
                      );
                    },
                  },
                  { title: "夜间", dataIndex: "night_count", width: 56 },
                  {
                    title: "佩戴",
                    dataIndex: "wear_hours",
                    width: 74,
                    render: (v: number, r: ItchDailyRow) => {
                      const ws = wearStatusOf(r);
                      const col = ws === "ok" ? undefined : ws === "short" ? pal.amber : greyCol;
                      const desk = r.desk_idle_hours ?? 0;
                      return (
                        <Tooltip title={desk > 0 ? `原始 ${r.raw_wear_hours ?? v}h，其中 ${desk}h 全程无动作，判为项圈静置桌面/充电，已扣除` : undefined}>
                          <span style={{ color: col }}>{v}h{desk > 0 ? "*" : ""}</span>
                        </Tooltip>
                      );
                    },
                  },
                  {
                    title: "",
                    width: 54,
                    render: (_: unknown, r: ItchDailyRow) => <Tooltip title="切换到日历复核页查看该天完整24h时间轴"><a onClick={() => onJumpDayDog?.(r.date, r.dog_key)}>日历</a></Tooltip>,
                  },
                ]}
              />
            </div>
          </div>
        ) : (
          <Empty />
        )}
      </div>
    </div>
  );
}

