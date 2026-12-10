import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert, Badge, Button, Card, Checkbox, Col, Collapse, Empty, Modal, Progress, Row, Segmented, Select, Space, Spin, Statistic, Switch, Table, Tag, Tooltip, Typography, message, theme,
} from "antd";
import { CalendarOutlined, CheckCircleFilled, CloudDownloadOutlined, CopyOutlined, PlayCircleOutlined, ReloadOutlined, StepBackwardOutlined, StepForwardOutlined, ThunderboltOutlined, VideoCameraOutlined } from "@ant-design/icons";
import request, { errMsg } from "@/utils/request";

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
  };
  events: DeliveryEvent[];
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

const CLS_COLORS: Record<number, string> = {
  0: "#8c8c8c",
  1: "#4c72b0",
  2: "#55a868",
  3: "#c44e52",
};

const SITE_LABEL: Record<string, string> = { bolangwang: "博朗旺", yingpeng: "影棚", __all: "全部场地（双场地）" };
const SITE_SHORT: Record<string, string> = { bolangwang: "博", yingpeng: "影" };
const SITE_COLOR: Record<string, string> = { bolangwang: "#1677ff", yingpeng: "#9254de" };
const SITE_ORDER: Record<string, number> = { bolangwang: 0, yingpeng: 1 };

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

function Timeline24h({ dateStr, events, onPick }: { dateStr: string; events: DeliveryEvent[]; onPick?: (ev: DeliveryEvent) => void }) {
  const { token } = theme.useToken();
  const dayStart = useMemo(() => new Date(`${dateStr}T00:00:00+08:00`).getTime() / 1000, [dateStr]);
  return (
    <div>
      <div style={{ position: "relative", height: 26, background: token.colorFillQuaternary, borderRadius: 4, overflow: "hidden" }}>
        {events.map((ev) => {
          const left = Math.max(0, ((ev.start_ts - dayStart) / 86400) * 100);
          const width = Math.min(100 - left, Math.max(0.18, (ev.duration_s / 86400) * 100));
          return (
            <Tooltip
              key={ev.seq}
              title={`#${ev.seq} ${ev.class_name} ${ev.confidence}% · ${ev.start_time.slice(11, 19)} (${ev.duration_s}s)${ev.interpolated ? " [断档桥接]" : ""}`}
            >
              <div
                onClick={() => onPick?.(ev)}
                style={{
                  position: "absolute",
                  left: `${left}%`,
                  width: `${width}%`,
                  top: 2,
                  bottom: 2,
                  cursor: onPick ? "pointer" : undefined,
                  background: CLS_COLORS[ev.class_id] ?? "#dd8452",
                  opacity: ev.interpolated ? 0.45 : 0.9,
                  borderRight: ev.class_id === 3 ? "1px solid #fff" : undefined,
                }}
              />
            </Tooltip>
          );
        })}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: token.colorTextTertiary, marginTop: 2 }}>
        <span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span>
      </div>
    </div>
  );
}

export default function AppDelivery() {
  const { token } = theme.useToken();
  const [days, setDays] = useState<DayOption[]>([]);
  const [loadingDays, setLoadingDays] = useState(false);
  const [siteFilter, setSiteFilter] = useState<string>("__all");
  const [selectedDate, setSelectedDate] = useState<string>("");
  const [selectedDogs, setSelectedDogs] = useState<string[]>([]); // `${site}::${dog_name}`
  const [gapMode, setGapMode] = useState<"strict" | "bridge_short" | "smooth_demo">("bridge_short");
  const [edgeModel, setEdgeModel] = useState<string>("v11_micro_kd61_b045");
  const [sliceCkpt, setSliceCkpt] = useState(true);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<DeliveryPayload | null>(null);
  const [clsFilter, setClsFilter] = useState<Record<string, number>>({});
  const [activeDog, setActiveDog] = useState<string>(""); // `${site}::${dog_name}`
  const [minDurFilter, setMinDurFilter] = useState<Record<string, number>>({});

  // 热力日历视图模式：按月 | 全部
  const [calMode, setCalMode] = useState<"month" | "all">("month");
  const [activeMonth, setActiveMonth] = useState<string>("");

  // 批量推理 & 批量导出状态
  const [batchStart, setBatchStart] = useState<string>("");
  const [batchEnd, setBatchEnd] = useState<string>("");
  const [batchStatus, setBatchStatus] = useState<BatchStatus | null>(null);
  const [batchExporting, setBatchExporting] = useState<boolean>(false);
  const prevBatchRunningRef = useRef<boolean>(false);

  const [vidModal, setVidModal] = useState<{
    open: boolean;
    loading: boolean;
    dog: DogDelivery | null;
    ev: DeliveryEvent | null;
    list: DeliveryEvent[];
    idx: number;
    activeCam: string;
    info: {
      video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number;
      cameras?: Array<{ video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number }>;
    } | null;
    err: string | null;
  }>({ open: false, loading: false, dog: null, ev: null, list: [], idx: -1, activeCam: "", info: null, err: null });
  const videoRef = useRef<HTMLVideoElement | null>(null);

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

  const openVideoFor = async (dog: DogDelivery, ev: DeliveryEvent, filteredList: DeliveryEvent[]) => {
    if (!data) return;
    const idx = filteredList.findIndex((x) => x.seq === ev.seq);
    const sameDogOpen = vidModal.open && vidModal.dog?.dog_name === dog.dog_name && (vidModal.dog?.site || "") === (dog.site || "");
    setVidModal((old) => ({ open: true, loading: true, dog, ev, list: filteredList, idx, activeCam: sameDogOpen ? old.activeCam : "", info: null, err: null }));
    try {
      const info = await request.get<never, {
        video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number;
        cameras?: Array<{ video_url: string; filename: string; camera: string; label?: string; imu: string; offset_s: number; event_offset_s: number; end_offset_s: number }>;
      }>("/app-delivery/video-locate", {
        params: {
          date: data.date,
          site: dog.site || data.site,
          start_ts: ev.start_ts,
          duration_s: ev.duration_s,
          imu: ev.source_imu || "",
          fallback_imus: dog.source_imus.join(","),
        },
      });
      setVidModal((old) => {
        const keepCam = sameDogOpen && old.activeCam && info.cameras?.some((c) => c.camera === old.activeCam) ? old.activeCam : info.camera;
        return { ...old, loading: false, activeCam: keepCam, info, err: null };
      });
    } catch (e) {
      setVidModal((old) => ({ ...old, loading: false, info: null, err: errMsg(e) }));
    }
  };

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
      setActiveDog((prev) => (mergedDogs.some((d) => `${d.site || merged.site}::${d.dog_name}` === prev) ? prev : firstKey));
      if (!silent) {
        message.success(
          merged.elapsed_s <= 0.15
            ? `已从缓存秒开 ${merged.date}（${merged.dogs.length} 只狗）`
            : `已用板端同款 C 模型生成 ${merged.dogs.length} 只狗的事件流（耗时 ${merged.elapsed_s}s）`,
        );
        void loadDays(false);
      }
    } catch (e) {
      if (!silent) message.error(`生成失败：${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const loadDays = async (autoPreview = false, modelOverride?: string) => {
    setLoadingDays(true);
    try {
      const m = modelOverride ?? edgeModel;
      const list = await request.get<never, DayOption[]>("/app-delivery/days", { params: { limit: 90, model: m } });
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
      if (list.length > 0 && !selectedDate && autoPreview) {
        const merged = buildMergedDays(list, siteFilter);
        const pref =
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
    } catch (e) {
      message.error(`加载日期列表失败：${errMsg(e)}`);
    } finally {
      setLoadingDays(false);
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

  useEffect(() => {
    void loadDays(false);
    void fetchBatchStatus();
  }, []);

  useEffect(() => {
    if (!batchStatus?.running) return;
    const t = window.setInterval(() => { void fetchBatchStatus(); }, 2000);
    return () => window.clearInterval(t);
  }, [batchStatus?.running]);

  const startBatchGenerate = async () => {
    if (!batchStart || !batchEnd) {
      message.warning("请先选择开始日期和结束日期");
      return;
    }
    if (batchStart > batchEnd) {
      message.warning("开始日期不能晚于结束日期");
      return;
    }
    try {
      const res = await request.post<never, BatchStatus>("/app-delivery/batch-generate", {
        start_date: batchStart,
        end_date: batchEnd,
        site: siteFilter,
        model: edgeModel,
        gap_mode: gapMode,
        slice_checkpoints: sliceCkpt,
        force: false,
      });
      prevBatchRunningRef.current = true;
      setBatchStatus(res);
      message.info(`已启动后台批量端侧推理（${batchStart} 到 ${batchEnd}），已缓存的狗会自动跳过`);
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
    const ss = Array.from(new Set(days.map((d) => d.site))).sort((a, b) => (SITE_ORDER[a] ?? 9) - (SITE_ORDER[b] ?? 9));
    return [
      { label: "全部场地", value: "__all" },
      ...ss.map((s) => ({ label: SITE_LABEL[s] ? `${SITE_LABEL[s]} (${s})` : s, value: s })),
    ];
  }, [days]);

  const handleSiteChange = (v: string) => {
    setSiteFilter(v);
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
    if (d.cached_dogs > 0) {
      const cachedKeys = d.dogs.filter((x) => x.cached).map((x) => x.key);
      void runGenerateFor(d, cachedKeys, false, true);
    } else {
      setData(null);
    }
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
    return JSON.stringify(
      {
        schema_version: data.schema_version,
        date: data.date,
        site: first.site || data.site,
        model: data.model,
        dogs: [{ ...first, events: first.events.slice(0, 5) }],
      },
      null,
      2,
    );
  }, [data]);

  return (
    <div style={{ padding: 16 }}>
      {/* 1. 日历总览（按月 / 全部 两个模式） */}
      <Card
        size="small"
        title={
          <Space size={8} wrap>
            <CalendarOutlined />
            <Title level={5} style={{ margin: 0 }}>App 真实行为事件交付 · 日历总览</Title>
            <Select
              size="small"
              style={{ width: 235 }}
              value={edgeModel}
              onChange={(v) => {
                setEdgeModel(v);
                setData(null);
                void loadDays(false, v);
              }}
              options={[
                { value: "v11_micro_kd61_b045", label: "edge:v11_micro_kd61_b045（新版·板端同款）" },
                { value: "train82", label: "edge:train82（旧版对照）" },
              ]}
            />
            <Tag color="cyan">双项圈自动合成为单虚拟项圈</Tag>
          </Space>
        }
        extra={
          <Space size={8} wrap>
            <Segmented
              size="small"
              value={calMode}
              onChange={(v) => setCalMode(v as "month" | "all")}
              options={[
                { label: "按月", value: "month" },
                { label: `全部 (${visibleDays.length}天)`, value: "all" },
              ]}
            />
            <Segmented size="small" value={siteFilter} onChange={(v) => handleSiteChange(String(v))} options={siteOptions} />
            <Button size="small" icon={<ReloadOutlined />} loading={loadingDays} onClick={() => void loadDays(false)}>
              刷新
            </Button>
          </Space>
        }
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
          <Space size={6} wrap>
            {calMode === "month" && calData.months.length > 0 && (() => {
              const mIdx = calData.months.indexOf(calData.curMonth);
              return (
                <>
                  <Button size="small" disabled={mIdx <= 0} onClick={() => setActiveMonth(calData.months[mIdx - 1])}>
                    ‹ 上一月
                  </Button>
                  {calData.months.map((m) => (
                    <Button
                      key={m}
                      size="small"
                      type={m === calData.curMonth ? "primary" : "default"}
                      onClick={() => setActiveMonth(m)}
                    >
                      {m}
                    </Button>
                  ))}
                  <Button size="small" disabled={mIdx < 0 || mIdx >= calData.months.length - 1} onClick={() => setActiveMonth(calData.months[mIdx + 1])}>
                    下一月 ›
                  </Button>
                </>
              );
            })()}
            {calMode === "all" && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                全部 {calData.allDatesDesc.length} 天（点击任意日期展开选狗与预览）
              </Text>
            )}
          </Space>
          <Space size={12} wrap style={{ fontSize: 12 }}>
            <Space size={4}>
              <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: "rgba(82,196,26,0.35)", border: "1px solid #52c41a" }} />
              <Text type="secondary" style={{ fontSize: 12 }}>全部已推理</Text>
            </Space>
            <Space size={4}>
              <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: "rgba(250,173,20,0.32)", border: "1px solid #faad14" }} />
              <Text type="secondary" style={{ fontSize: 12 }}>部分已推理</Text>
            </Space>
            <Space size={4}>
              <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: token.colorFillQuaternary, border: `1px solid ${token.colorBorderSecondary}` }} />
              <Text type="secondary" style={{ fontSize: 12 }}>待推理</Text>
            </Space>
          </Space>
        </div>

        {(() => {
          const renderTile = (dt: string | null, idx: number, showMonthPrefix: boolean) => {
            if (!dt) {
              return <div key={`empty-${idx}`} style={{ height: 50, borderRadius: 6, background: "transparent" }} />;
            }
            const card = calData.byDate.get(dt);
            if (!card) {
              return (
                <div
                  key={dt}
                  style={{
                    height: 50,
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

            const bg = isAll
              ? "rgba(82,196,26,0.20)"
              : isPartial
                ? "rgba(250,173,20,0.20)"
                : token.colorBgContainer;
            const borderColor = isSel
              ? token.colorPrimary
              : isAll
                ? "#52c41a"
                : isPartial
                  ? "#faad14"
                  : token.colorBorderSecondary;

            const tipLines = card.sites.map((st) => {
              const names = card.dogs
                .filter((dg) => dg.site === st)
                .map((dg) => `${dg.cached ? "✓" : ""}${dg.dog_name}`)
                .join("、");
              return `${SITE_LABEL[st] ?? st}：${names}`;
            });

            return (
              <Tooltip
                key={dt}
                title={
                  <div style={{ fontSize: 12 }}>
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>
                      {dt} · 共 {totalN} 只狗（已推理 {cachedN}/{totalN}）· {card.csv_count} 文件
                    </div>
                    {tipLines.map((ln, i) => <div key={i}>{ln}</div>)}
                  </div>
                }
              >
                <div
                  onClick={() => pickDay(card)}
                  style={{
                    cursor: "pointer",
                    height: 50,
                    borderRadius: 6,
                    padding: "5px 8px",
                    background: bg,
                    border: isSel ? `2px solid ${borderColor}` : `1px solid ${borderColor}`,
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
                  <div style={{ fontSize: 11, color: token.colorTextSecondary }}>
                    {totalN} 只狗
                  </div>
                </div>
              </Tooltip>
            );
          };

          if (calMode === "month") {
            return (
              <div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6, marginBottom: 4 }}>
                  {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((w) => (
                    <div key={w} style={{ textAlign: "center", fontSize: 11, color: token.colorTextTertiary }}>{w}</div>
                  ))}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6 }}>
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
      </Card>

      {/* 1.5 多日批量推理 & 批量导出（供后端多天联调） */}
      <Card
        size="small"
        style={{ marginTop: 12 }}
        title={
          <Space size={8} wrap>
            <ThunderboltOutlined style={{ color: "#faad14" }} />
            <Text strong>多日批量推理 & 批量导出（后端联调）</Text>
            <Tag color={siteFilter === "__all" ? "geekblue" : "blue"}>
              当前范围：{SITE_LABEL[siteFilter] ?? siteFilter}
            </Tag>
          </Space>
        }
      >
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
      </Card>

      {/* 2. 单日精确选狗 & 参数控制 */}
      {curDay && (
        <Card size="small" style={{ marginTop: 12 }}>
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
            </Space>
          </Space>
        </Card>
      )}

      {/* 3. 预览结果 */}
      {!data ? (
        <Card size="small" style={{ marginTop: 12 }}>
          <Empty description="在上方日历点选日期，并勾选 1 只或多只狗后点击生成（带绿标的日期已缓存，点击直接秒开预览）" />
        </Card>
      ) : (
        <>
          <Card size="small" style={{ marginTop: 12 }}>
            <Space size={12} wrap>
              <Badge status="success" text={`${data.date} · ${SITE_LABEL[data.site] ?? data.site}`} />
              <Tag color="purple">模型：{data.model}</Tag>
              <Tag>已加载 {data.dogs.length} 只狗</Tag>
              <Tag>耗时：{data.elapsed_s}s</Tag>
              <Space size={6}>
                <span style={{ fontSize: 12 }}>图例：</span>
                <Tag color="#8c8c8c">未佩戴 (0)</Tag>
                <Tag color="#4c72b0">静止/休息 (1)</Tag>
                <Tag color="#55a868">活动 (2)</Tag>
                <Tag color="#c44e52">抓挠 (3)</Tag>
              </Space>
            </Space>
          </Card>

          {/* 单狗切换栏：想看哪只点哪只，一次只展示一只狗 */}
          <Card size="small" style={{ marginTop: 12 }}>
            <Space size={8} wrap>
              <Text strong style={{ fontSize: 13 }}>切换查看狗狗：</Text>
              {data.dogs.map((d) => {
                const dKey = `${d.site || data.site}::${d.dog_name}`;
                const isAct = dKey === (activeDog || `${data.dogs[0]?.site || data.site}::${data.dogs[0]?.dog_name}`);
                const cage = bolangwangCageNum(d.site || data.site, d.source_imus);
                return (
                  <Button
                    key={dKey}
                    size="small"
                    type={isAct ? "primary" : "default"}
                    onClick={() => setActiveDog(dKey)}
                  >
                    <Space size={4}>
                      <SitePill site={d.site || data.site} />
                      {cage !== null && <span style={{ fontSize: 11, opacity: 0.85 }}>cam{cage}</span>}
                      <span>{d.dog_name}</span>
                      <span style={{ fontSize: 11, opacity: 0.85 }}>抓挠 {d.summary.scratch_count}次</span>
                    </Space>
                  </Button>
                );
              })}
            </Space>
          </Card>

          {(() => {
            const dog = data.dogs.find((d) => `${d.site || data.site}::${d.dog_name}` === activeDog) ?? data.dogs[0];
            if (!dog) return null;
            const dKey = `${dog.site || data.site}::${dog.dog_name}`;
            const cf = clsFilter[dKey] ?? -1;
            const md = minDurFilter[dKey] ?? 0;
            const counts = { 0: 0, 1: 0, 2: 0, 3: 0 } as Record<number, number>;
            for (const ev of dog.events) counts[ev.class_id] = (counts[ev.class_id] ?? 0) + 1;
            const filtered = dog.events.filter((ev) => (cf === -1 || ev.class_id === cf) && ev.duration_s >= md);
            return (
              <Card
                size="small"
                style={{ marginTop: 12 }}
                title={
                  <Space size={8} wrap>
                    <SitePill site={dog.site || data.site} />
                    {(() => {
                      const cage = bolangwangCageNum(dog.site || data.site, dog.source_imus);
                      return cage !== null ? <Tag color="geekblue" style={{ margin: 0 }}>{cage}号单间 · cam{cage}</Tag> : null;
                    })()}
                    <Text strong style={{ fontSize: 16 }}>{dog.dog_name}</Text>
                    <Tag>{dog.device_id}</Tag>
                    <Tag color="cyan">融合来源：{dog.source_imus.join(" + ")}</Tag>
                    <Tag color={dog.coverage.raw_coverage_pct >= 90 ? "success" : dog.coverage.raw_coverage_pct >= 70 ? "warning" : "error"}>
                      原始覆盖率 {dog.coverage.raw_coverage_pct}%（断档 {dog.coverage.gap_count} 次）
                    </Tag>
                  </Space>
                }
                extra={
                  <Space size={8}>
                    <Button size="small" icon={<CloudDownloadOutlined />} onClick={() => downloadExport("json", dKey)}>
                      导出 {dog.dog_name} JSON
                    </Button>
                    <Button size="small" icon={<CloudDownloadOutlined />} onClick={() => downloadExport("csv", dKey)}>
                      导出 {dog.dog_name} CSV
                    </Button>
                  </Space>
                }
              >
                <Row gutter={[12, 8]} style={{ marginBottom: 10 }}>
                  <Col xs={12} sm={4}><Statistic title="抓挠次数" value={dog.summary.scratch_count} suffix="次" valueStyle={{ color: "#c44e52", fontSize: 18 }} /></Col>
                  <Col xs={12} sm={4}><Statistic title="抓挠总时长" value={dog.summary.scratch_s} suffix="s" valueStyle={{ fontSize: 18 }} /></Col>
                  <Col xs={12} sm={4}><Statistic title="活动时长" value={fmtDur(dog.summary.active_s)} valueStyle={{ color: "#55a868", fontSize: 18 }} /></Col>
                  <Col xs={12} sm={4}><Statistic title="静止/休息" value={fmtDur(dog.summary.rest_s)} valueStyle={{ color: "#4c72b0", fontSize: 18 }} /></Col>
                  <Col xs={12} sm={4}><Statistic title="未佩戴" value={fmtDur(dog.summary.unworn_s)} valueStyle={{ fontSize: 18 }} /></Col>
                  <Col xs={12} sm={4}><Statistic title="0x09 事件数" value={dog.summary.event_count} suffix="条" valueStyle={{ fontSize: 18 }} /></Col>
                </Row>

                <Timeline24h dateStr={data.date} events={dog.events} onPick={(ev) => void openVideoFor(dog, ev, filtered.length ? filtered : dog.events)} />

                <div style={{ marginTop: 12 }}>
                  <Space size={10} wrap style={{ marginBottom: 8 }}>
                    <Segmented
                      size="small"
                      value={cf}
                      onChange={(v) => setClsFilter((o) => ({ ...o, [dKey]: Number(v) }))}
                      options={[
                        { label: `全部 (${dog.events.length})`, value: -1 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[3] }} /><span>抓挠 ({counts[3]})</span></Space>, value: 3 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[2] }} /><span>活动 ({counts[2]})</span></Space>, value: 2 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[1] }} /><span>静止/休息 ({counts[1]})</span></Space>, value: 1 },
                        { label: <Space size={5}><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: CLS_COLORS[0] }} /><span>未佩戴 ({counts[0]})</span></Space>, value: 0 },
                      ]}
                    />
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
                  <Table
                    size="small"
                    rowKey="seq"
                    dataSource={filtered}
                    pagination={{ pageSize: 12, size: "small" }}
                    columns={[
                      { title: "seq", dataIndex: "seq", width: 64 },
                      { title: "开始时间", dataIndex: "start_time", width: 175, render: (v: string) => v.replace("T", " ").slice(0, 19) },
                      { title: "Unix 秒", dataIndex: "start_ts", width: 110 },
                      { title: "时长", dataIndex: "duration_s", width: 76, render: (v: number) => `${v}s` },
                      {
                        title: "行为 (cls)", dataIndex: "class_name", width: 110,
                        render: (v: string, r) => (
                          <Tag color={CLS_COLORS[r.class_id]} style={{ margin: 0 }}>{v} ({r.class_id})</Tag>
                        ),
                      },
                      { title: "置信度", dataIndex: "confidence", width: 72, render: (v: number) => `${v}%` },
                      { title: "来源", dataIndex: "source_imu", width: 88, render: (v: string, r) => r.interpolated ? <Tag color="orange">断档桥接</Tag> : v },
                      {
                        title: "视频复核", key: "vid", width: 96,
                        render: (_: unknown, r) => (
                          <Button size="small" type="link" icon={<VideoCameraOutlined />} style={{ padding: 0 }}
                            onClick={() => void openVideoFor(dog, r, filtered)}>
                            看视频
                          </Button>
                        ),
                      },
                    ]}
                  />
                </div>
              </Card>
            );
          })()}

          {/* 4. JSON 格式预览（方便发给 App 后端核对字段） */}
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
        </>
      )}

      <Modal
        open={vidModal.open}
        width={820}
        destroyOnClose
        footer={null}
        onCancel={() => setVidModal((o) => ({ ...o, open: false }))}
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
          return (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <Space size={8} wrap>
                {cams.length > 1 ? (
                  <Space size={4}>
                    <Text type="secondary" style={{ fontSize: 12 }}>视角：</Text>
                    <Segmented
                      size="small"
                      value={curCam.camera}
                      onChange={(v) => setVidModal((o) => ({ ...o, activeCam: String(v) }))}
                      options={cams.map((c) => ({
                        label: c.label || (c.camera === vidModal.info?.camera ? `${c.camera} (主)` : c.camera),
                        value: c.camera,
                      }))}
                    />
                  </Space>
                ) : (
                  <Tag color="blue">{curCam.camera || "cam"} / {curCam.imu}</Tag>
                )}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  文件：{curCam.filename}（已自动定位到事件前 3s：{curCam.offset_s}s 处）
                </Text>
              </Space>
              <Space size={6}>
                <Button size="small" onClick={() => { if (videoRef.current) { videoRef.current.currentTime = curCam.offset_s; void videoRef.current.play(); } }}>
                  重播本段 (-3s)
                </Button>
                <Button size="small" onClick={() => { if (videoRef.current) videoRef.current.currentTime = Math.max(0, videoRef.current.currentTime - 5); }}>
                  -5s
                </Button>
                <Button size="small" onClick={() => { if (videoRef.current) videoRef.current.currentTime += 5; }}>
                  +5s
                </Button>
                {vidModal.dog && vidModal.list.length > 1 && (
                  <>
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
                  </>
                )}
              </Space>
            </div>
            <video
              ref={videoRef}
              key={curCam.video_url + "#" + curCam.offset_s}
              src={curCam.video_url}
              controls
              autoPlay
              style={{ width: "100%", maxHeight: 460, background: "#000", borderRadius: 6 }}
              onLoadedMetadata={(e) => {
                e.currentTarget.currentTime = curCam.offset_s;
                void e.currentTarget.play().catch(() => {});
              }}
            />
          </div>
          );
        })() : null}
      </Modal>
    </div>
  );
}
